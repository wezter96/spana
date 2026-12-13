/**
 * Scoped, Effect-native route and dialog handlers (web drivers). A handler is an Effect program
 * that runs with the services of the fiber that registered it; it is registered for the current
 * scope and removed when the scope closes.
 *
 * Resolution rules (both handlers):
 * - Exactly one of the request methods resolves an event (`continue`, `fallback`, `abort`,
 *   `fulfill`; `accept`, `dismiss`). Later calls are ignored by the driver.
 * - When a handler fails, times out, or is interrupted before resolving its event, the driver
 *   resolves it with its usual fallback (route: continue to the network; dialog: dismiss).
 * - An event the handler already resolved is never rolled back: a handler that fulfills and then
 *   fails has still fulfilled the request. Only the failure is reported.
 * - A failure is a `RouteHandlerError` / `DialogHandlerError`. Inside a native flow it fails the
 *   flow; elsewhere it is available from the registration's `failures`.
 * - Native operations (`tap`, `navigate`, ...) fail fast inside a handler, on every session, not
 *   only the one that paused: the page action that triggered the event holds its session's
 *   action permit until the event is resolved, and a handler should only resolve its event.
 */
import { Cause, Data, Deferred, Effect, FiberSet, Schema, Semaphore, type Scope } from "effect";
import { StepTimings } from "../core/step-timing.js";
import { withDriverSpan } from "../drivers/driver-tracing.js";
import type {
  BrowserDialogInfo,
  BrowserMockResponse,
  BrowserResponseInfo,
  BrowserRoute,
  BrowserRouteMatcher,
  RawDriverService,
} from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import { HandlerFailures, InHandler, type HandlerError } from "./handler-context.js";
import { operation } from "./operations.js";
import { AppSession, type AppSessionShape } from "./session.js";

// ---- errors ----

/** A scoped route handler failed or timed out (the request itself was resolved by the driver). */
export class RouteHandlerError extends Schema.TaggedError<
  RouteHandlerError,
  { readonly brand: unique symbol }
>()("RouteHandlerError", {
  message: Schema.String,
  matcher: Schema.String,
  /** The request method, or `"unknown"` when the driver could not provide the request. */
  method: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A scoped dialog handler failed or timed out (the dialog itself was resolved by the driver). */
export class DialogHandlerError extends Schema.TaggedError<
  DialogHandlerError,
  { readonly brand: unique symbol }
>()("DialogHandlerError", {
  message: Schema.String,
  dialogType: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

// ---- types ----

export interface RouteOverrides {
  readonly url?: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly postData?: string;
}

/** The intercepted request, read once when the handler starts. */
export interface RouteRequestInfo {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly resourceType: string | undefined;
  readonly postData: () => string | null;
}

/** A response fetched with `RouteRequest.fetch`. */
export interface RouteResponse {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly text: Effect.Effect<string, DriverError>;
  readonly json: Effect.Effect<unknown, DriverError>;
}

export interface RouteRequest {
  readonly request: RouteRequestInfo;
  readonly continue: (overrides?: RouteOverrides) => Effect.Effect<void, DriverError>;
  /** Pass the request to the next matching route handler (or the network). */
  readonly fallback: (overrides?: RouteOverrides) => Effect.Effect<void, DriverError>;
  readonly abort: (errorCode?: string) => Effect.Effect<void, DriverError>;
  readonly fulfill: (response: BrowserMockResponse) => Effect.Effect<void, DriverError>;
  /** Perform the request (optionally changed) and return the response, without resolving it. */
  readonly fetch: (overrides?: RouteOverrides) => Effect.Effect<RouteResponse, DriverError>;
}

export interface DialogRequest {
  readonly type: BrowserDialogInfo["type"];
  readonly message: string;
  readonly defaultValue: string | undefined;
  readonly accept: (promptText?: string) => Effect.Effect<void, DriverError>;
  readonly dismiss: Effect.Effect<void, DriverError>;
}

export interface HandlerOptions {
  /**
   * Handler runs allowed at once (a positive integer). Default: no limit. Events beyond the limit
   * wait (in memory, one waiting fiber per paused browser event) for a slot; that wait counts
   * toward `timeoutMs`.
   */
  readonly concurrency?: number;
  /**
   * Time budget per event, from its arrival through any wait for a concurrency slot to the end of
   * the handler (a positive finite number of milliseconds). Default: route 30000, dialog 10000.
   * When it runs out the handler is interrupted, the timeout is reported as a handler failure and
   * the driver resolves the event with its fallback if it is still unresolved. Interruption only
   * takes effect at interruptible points: an `Effect.uninterruptible` region (or finalizer) in
   * the handler runs to completion first, and a request method already dispatched to the browser
   * (a Promise) is abandoned rather than cancelled, so the driver may still see it complete.
   */
  readonly timeoutMs?: number;
}

/** A registered handler; it stays registered until the scope that registered it closes. */
export interface HandlerRegistration<E> {
  /** Fails with the first handler failure; succeeds once the registration's scope has closed. */
  readonly failures: Effect.Effect<void, E>;
}

// ---- helpers ----

const ROUTE_TIMEOUT_MS = 30_000;
const DIALOG_TIMEOUT_MS = 10_000;
const RELEASE_TIMEOUT_MS = 5_000;

function validateOptions(options: HandlerOptions | undefined, defaultTimeoutMs: number) {
  const concurrency = options?.concurrency;
  if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
    throw new RangeError(`concurrency must be a positive integer, got ${String(concurrency)}`);
  }
  const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, got ${String(timeoutMs)}`);
  }
  return { concurrency, timeoutMs };
}

function describeMatcher(matcher: BrowserRouteMatcher): string {
  return typeof matcher === "string" ? matcher : matcher.toString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function driverCall<A>(command: string, run: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new DriverError({ message: `${command} failed: ${errorMessage(cause)}`, command, cause }),
  });
}

function unsupported(session: AppSessionShape, command: string): DriverError {
  return new DriverError({
    message: `${command}() is not supported on ${session.platform} with the current driver (web only)`,
    command,
  });
}

/**
 * Undo a registration: bounded and logged, never replacing the scope's own result. Succeeds with
 * whether the driver confirmed the undo. A timed-out Promise-backed driver call is abandoned,
 * not cancelled: it may still complete later.
 */
function release(effect: Effect.Effect<void, DriverError>): Effect.Effect<boolean> {
  return Effect.interruptible(effect).pipe(
    Effect.timeout(RELEASE_TIMEOUT_MS),
    Effect.as(true),
    Effect.catchCause((cause) =>
      Effect.as(Effect.logWarning("spana-test/effect: removing a handler failed", cause), false),
    ),
  );
}

/** One prepared run: the handler body plus how to describe its failure. */
interface HandlerRun<E, HE, R> {
  readonly body: Effect.Effect<void, E, R>;
  readonly toError: (message: string, cause: unknown) => HE;
}

/** Marks our own timeout, so a handler's own `TimeoutError` is not mistaken for it. */
class HandlerTimeout extends Data.TaggedError("HandlerTimeout") {}

/** The driver could not provide the intercepted request (its `request()` threw). */
class RouteRequestUnavailable extends Data.TaggedError("RouteRequestUnavailable")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/**
 * The runtime behind one registration: a `raw` callback for the driver that never rejects, and
 * the registration's failures. Runs are forked into a scope-owned `FiberSet`, so closing the
 * scope interrupts in-flight runs (their events fall back to the driver) and later events find
 * the set closed and resolve immediately.
 */
function handlerRuntime<Raw, E, HE extends HandlerError, R>(
  name: "route" | "onDialog",
  prepare: (raw: Raw) => HandlerRun<E, HE, R>,
  options: HandlerOptions | undefined,
  defaultTimeoutMs: number,
) {
  return Effect.gen(function* () {
    const { concurrency, timeoutMs } = yield* Effect.sync(() =>
      validateOptions(options, defaultTimeoutMs),
    );
    const permits = concurrency === undefined ? undefined : yield* Semaphore.make(concurrency);
    const channel = yield* HandlerFailures;
    const set = yield* FiberSet.make<void, HE>();
    const runPromise = yield* FiberSet.runtimePromise(set)<R>();
    const timedOut = new HandlerTimeout();

    const invoke = (raw: Raw): Effect.Effect<void, HE, R> =>
      Effect.suspend(() => {
        const { body, toError } = prepare(raw);
        const bounded = permits ? permits.withPermits(1)(body) : body;
        // The timeout wraps the permit wait too: a queued event is bounded like a running one.
        const timed = Effect.timeoutOrElse(bounded, {
          duration: timeoutMs,
          orElse: () => Effect.fail(timedOut),
        });
        const reported = Effect.catchCause(timed, (cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          const original = Cause.squash(cause);
          const error =
            original === timedOut
              ? toError(`timed out after ${timeoutMs}ms`, undefined)
              : original instanceof RouteRequestUnavailable
                ? toError(`failed: ${original.message}`, original.cause)
                : toError(`failed: ${errorMessage(original)}`, original);
          return Effect.andThen(
            channel ? Deferred.fail(channel, error) : Effect.void,
            Effect.fail(error),
          );
        });
        return withDriverSpan(reported, { service: "Handler", method: name }).pipe(
          Effect.provideService(InHandler, true),
          Effect.provideService(StepTimings, undefined),
        );
      });

    const raw = (input: Raw): Promise<void> =>
      runPromise(invoke(input)).then(
        () => undefined,
        () => undefined,
      );
    return { raw, failures: FiberSet.join(set) };
  });
}

// ---- route ----

function routeResponse(res: BrowserResponseInfo): RouteResponse {
  const body = res.body;
  const json = res.json;
  return {
    url: res.url,
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    // Called with the response as receiver: custom drivers may implement these as methods.
    text: body
      ? driverCall("route.fetch().text", () => body.call(res))
      : Effect.fail(new DriverError({ message: "Response body unavailable", command: "route" })),
    json: json
      ? driverCall("route.fetch().json", () => json.call(res))
      : body
        ? driverCall("route.fetch().json", async () => JSON.parse(await body.call(res)))
        : Effect.fail(new DriverError({ message: "Response body unavailable", command: "route" })),
  };
}

function routeRequest(browserRoute: BrowserRoute, info: RouteRequestInfo): RouteRequest {
  return {
    request: info,
    continue: (overrides) => driverCall("route.continue", () => browserRoute.continue(overrides)),
    fallback: (overrides) => driverCall("route.fallback", () => browserRoute.fallback(overrides)),
    abort: (errorCode) => driverCall("route.abort", () => browserRoute.abort(errorCode)),
    fulfill: (response) => driverCall("route.fulfill", () => browserRoute.fulfill(response)),
    fetch: (overrides) =>
      Effect.map(
        driverCall("route.fetch", () => browserRoute.fetch(overrides)),
        routeResponse,
      ),
  };
}

/**
 * Intercept requests matching `matcher` with an Effect handler for the current scope (web
 * drivers). Each request is resolved exactly once: by the handler, or by the driver's fallback
 * (continue) when the handler does not, fails, times out or is interrupted. A resolved request is
 * not rolled back when the handler fails afterwards. On a failed registration nothing stays
 * registered and the original error is kept.
 */
export function route<E, R>(
  matcher: BrowserRouteMatcher,
  handler: (request: RouteRequest) => Effect.Effect<void, E, R>,
  options?: HandlerOptions,
): Effect.Effect<
  HandlerRegistration<RouteHandlerError>,
  DriverError,
  AppSession | Scope.Scope | R
> {
  return Effect.gen(function* () {
    const session = yield* AppSession;
    const addRoute = session.driver.route;
    const removeRoute = session.driver.unroute;
    if (!addRoute || !removeRoute) return yield* unsupported(session, "route");
    const described = describeMatcher(matcher);
    const runtime = yield* handlerRuntime<
      BrowserRoute,
      E | RouteRequestUnavailable,
      RouteHandlerError,
      R
    >(
      "route",
      (browserRoute) => {
        // The request is read exactly once: a throwing getter is reported, never re-invoked.
        let method = "unknown";
        let body: Effect.Effect<void, E | RouteRequestUnavailable, R>;
        try {
          const request = browserRoute.request();
          method = request.method;
          const info: RouteRequestInfo = {
            url: request.url,
            method,
            headers: request.headers,
            resourceType: request.resourceType,
            postData: () => request.postData(),
          };
          body = Effect.suspend(() => handler(routeRequest(browserRoute, info)));
        } catch (cause) {
          body = Effect.fail(
            new RouteRequestUnavailable({
              message: `request() failed: ${errorMessage(cause)}`,
              cause,
            }),
          );
        }
        return {
          body,
          toError: (message, cause) =>
            new RouteHandlerError({
              message: `Route handler for ${described} ${message}`,
              matcher: described,
              method,
              cause,
            }),
        };
      },
      options,
      ROUTE_TIMEOUT_MS,
    );
    let removed = false;
    const remove = Effect.suspend(() => {
      if (removed || !session.isOpen()) return Effect.void;
      removed = true;
      // Removes exactly this registration, never other handlers on the same matcher.
      return Effect.asVoid(release(removeRoute(matcher, runtime.raw)));
    });
    yield* Effect.addFinalizer(() => remove);
    // Waiting for the permit stays interruptible; once dispatched, the driver call completes
    // before any rollback, so a rollback cannot race a registration still in flight.
    yield* operation("route", () => Effect.uninterruptible(addRoute(matcher, runtime.raw)), {
      selector: { matcher: described },
    }).pipe(Effect.onError(() => remove));
    const registration: HandlerRegistration<RouteHandlerError> = { failures: runtime.failures };
    return registration;
  }).pipe(Effect.withSpan("Spana.route"));
}

// ---- dialog ----

/**
 * The single dialog handler slot of each driver, while a scoped handler holds it. The slot stays
 * held until the driver confirms the reset to `null`, so a pending reset cannot clobber a newer
 * handler. A reset that fails or times out leaves the slot `"stuck"`: the late `null` could still
 * land, so later scoped registrations on that session are refused instead of racing it.
 */
const dialogSlots = new WeakMap<RawDriverService, "held" | "stuck">();

export function onDialog<E, R>(
  handler: (dialog: DialogRequest) => Effect.Effect<void, E, R>,
  options?: HandlerOptions,
): Effect.Effect<
  HandlerRegistration<DialogHandlerError>,
  DriverError,
  AppSession | Scope.Scope | R
> {
  return Effect.gen(function* () {
    const session = yield* AppSession;
    const driver = session.driver;
    const setHandler = driver.setDialogHandler;
    if (!setHandler) return yield* unsupported(session, "onDialog");
    const taken = () =>
      new DriverError({
        message:
          dialogSlots.get(driver) === "stuck"
            ? "onDialog(): resetting this session's previous dialog handler failed or timed out, so its dialog slot is no longer usable"
            : "onDialog(): this session already has a scoped dialog handler",
        command: "onDialog",
      });
    if (dialogSlots.has(driver)) return yield* taken();
    const runtime = yield* handlerRuntime<BrowserDialogInfo, E, DialogHandlerError, R>(
      "onDialog",
      (dialog) => ({
        body: Effect.suspend(() =>
          handler({
            type: dialog.type,
            message: dialog.message,
            defaultValue: dialog.defaultValue,
            accept: (promptText) => driverCall("dialog.accept", () => dialog.accept(promptText)),
            dismiss: driverCall("dialog.dismiss", () => dialog.dismiss()),
          }),
        ),
        toError: (message, cause) =>
          new DialogHandlerError({
            message: `Dialog handler (${dialog.type}) ${message}`,
            dialogType: dialog.type,
            cause,
          }),
      }),
      options,
      DIALOG_TIMEOUT_MS,
    );
    let released = false;
    let dispatched = false;
    const reset = Effect.suspend(() => {
      if (released) return Effect.void;
      released = true;
      // Never set (interrupted while waiting for the permit): nothing to reset on the driver.
      if (!dispatched || !session.isOpen()) {
        dialogSlots.delete(driver);
        return Effect.void;
      }
      return Effect.flatMap(release(setHandler(null)), (confirmed) =>
        Effect.sync(() => {
          if (confirmed) dialogSlots.delete(driver);
          else dialogSlots.set(driver, "stuck");
        }),
      );
    });
    // Claiming the slot and installing its reset are one uninterruptible step, so an
    // interruption cannot leave a claimed slot without a reset. Re-checked here: another fiber
    // may have claimed the slot during the yields above.
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (dialogSlots.has(driver)) return Effect.fail(taken());
        dialogSlots.set(driver, "held");
        return Effect.void;
      }),
      () => reset,
    );
    yield* operation("onDialog", () =>
      Effect.uninterruptible(
        Effect.suspend(() => {
          dispatched = true;
          return setHandler(runtime.raw);
        }),
      ),
    ).pipe(Effect.onError(() => reset));
    const registration: HandlerRegistration<DialogHandlerError> = { failures: runtime.failures };
    return registration;
  }).pipe(Effect.withSpan("Spana.onDialog"));
}
