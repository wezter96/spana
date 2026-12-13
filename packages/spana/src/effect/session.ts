import { Context, Effect, Layer, Semaphore, type Scope } from "effect";
import type { StepRecorder } from "../core/step-recorder.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { Platform } from "../schemas/selector.js";
import { createCoordinator, type CoordinatorConfig } from "../smart/coordinator.js";

/** One driver session (an app, browser page or isolated browser context) for native operations. */
export interface AppSessionShape {
  readonly driver: RawDriverService;
  /** Shared smart coordinator (auto-wait, selectors, hierarchy cache) of this session. */
  readonly coordinator: ReturnType<typeof createCoordinator>;
  readonly coordinatorConfig: CoordinatorConfig;
  readonly appId: string;
  readonly platform: Platform;
  /** Relative `navigate()` URLs resolve against this. */
  readonly baseUrl: string | undefined;
  /** Report recorder: native steps are recorded exactly like Promise app steps. */
  readonly recorder: StepRecorder | undefined;
  /** Bounds how many operations run against this session at once (default 1). */
  readonly actions: Semaphore.Semaphore;
  /** `false` once the session's scope has closed; later operations fail. */
  readonly isOpen: () => boolean;
  readonly onActiveDriver: ((driver: RawDriverService) => void) | undefined;
}

export class AppSession extends Context.Service<AppSession, AppSessionShape>()(
  "spana-test/effect/AppSession",
) {
  /**
   * Build a session: over a driver whose lifecycle someone else owns (the flow runner), or over a
   * scoped driver acquisition (see `scopedAppSession`).
   */
  /** Layer form of `make`: scoped to the layer when given a driver acquisition. */
  static readonly layer = <E = never, R = never>(
    source: RawDriverService | Effect.Effect<DriverResource, E, R>,
    options: AppSessionOptions,
  ): Layer.Layer<AppSession, E, R> => Layer.effect(this, this.make(source, options));

  static make(driver: RawDriverService, options: AppSessionOptions): Effect.Effect<AppSessionShape>;
  static make<E, R>(
    acquire: Effect.Effect<DriverResource, E, R>,
    options: AppSessionOptions,
  ): Effect.Effect<AppSessionShape, E, R | Scope.Scope>;
  static make<E, R>(
    source: RawDriverService | Effect.Effect<DriverResource, E, R>,
    options: AppSessionOptions,
  ): Effect.Effect<AppSessionShape, E, R | Scope.Scope>;
  static make<E, R>(
    source: RawDriverService | Effect.Effect<DriverResource, E, R>,
    options: AppSessionOptions,
  ): Effect.Effect<AppSessionShape, E, R | Scope.Scope> {
    return Effect.isEffect(source)
      ? scopedAppSession(source, options)
      : makeAppSession(source, options);
  }
}

export interface AppSessionOptions {
  readonly appId: string;
  readonly platform: Platform;
  readonly coordinator: CoordinatorConfig;
  readonly recorder?: StepRecorder;
  readonly baseUrl?: string;
  /** Operations allowed to run at once against this session: a positive integer, default 1. */
  readonly maxConcurrentActions?: number;
  readonly onActiveDriver?: (driver: RawDriverService) => void;
  /**
   * How long closing a scoped session may take before it is abandoned (logged): a positive finite
   * number of milliseconds, default 5000. Abandoning stops waiting; a Promise-backed close that
   * is already running is not cancelled.
   */
  readonly releaseTimeoutMs?: number;
}

/** Validate a permit count: a positive safe integer (programmer error otherwise). */
export function validateMaxConcurrentActions(value: number | undefined): number {
  const permits = value ?? 1;
  if (!Number.isSafeInteger(permits) || permits < 1) {
    throw new RangeError(`maxConcurrentActions must be a positive integer, got ${String(value)}`);
  }
  return permits;
}

const RELEASE_TIMEOUT_MS = 5_000;

/** Validate a release timeout: a positive finite number (programmer error otherwise). */
function validateReleaseTimeoutMs(value: number | undefined): number {
  const ms = value ?? RELEASE_TIMEOUT_MS;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError(`releaseTimeoutMs must be a positive finite number, got ${String(value)}`);
  }
  return ms;
}

/** A driver plus how to close it, for scoped acquisition. */
export interface DriverResource {
  readonly driver: RawDriverService;
  readonly close: Effect.Effect<void, DriverError>;
}

function build(
  driver: RawDriverService,
  options: AppSessionOptions,
  state: { open: boolean },
): Effect.Effect<AppSessionShape> {
  return Effect.gen(function* () {
    // An invalid permit count is a programmer error (defect), like a malformed selector type.
    const permits = yield* Effect.sync(() =>
      validateMaxConcurrentActions(options.maxConcurrentActions),
    );
    const actions = yield* Semaphore.make(permits);
    return {
      driver,
      coordinator: createCoordinator(driver, options.coordinator),
      coordinatorConfig: options.coordinator,
      appId: options.appId,
      platform: options.platform,
      baseUrl: options.baseUrl,
      recorder: options.recorder,
      actions,
      isOpen: () => state.open,
      onActiveDriver: options.onActiveDriver,
    };
  });
}

/** A session over a driver whose lifecycle someone else owns (for example the flow runner). */
export function makeAppSession(
  driver: RawDriverService,
  options: AppSessionOptions,
): Effect.Effect<AppSessionShape> {
  return build(driver, options, { open: true });
}

/**
 * Acquire a driver for the current scope and wrap it in a session. Once `acquire` succeeds, the
 * driver is closed when the scope closes (success, failure, interruption, or a later setup step
 * failing); `acquire` itself runs uninterruptibly, so an interruption cannot strand a driver it
 * returns. The flip side: an interruption (a flow timeout, say) waits for a hanging `acquire` to
 * finish, and an `Effect.timeout` inside `acquire` does not help (it cannot interrupt an
 * uninterruptible region). Bound slow acquisitions with a deadline the transport itself enforces
 * (a connect or launch timeout), or make the slow part explicitly interruptible and clean up
 * your own partial result. `acquire` must clean up after its own partial failures: a driver it half-creates
 * before failing is not known here. Closing is interruptible, bounded by `releaseTimeoutMs` and
 * logged on failure, never replacing the scope's own result. After release the session rejects
 * further operations, including ones already queued for a permit.
 */
export function scopedAppSession<E, R>(
  acquire: Effect.Effect<DriverResource, E, R>,
  options: AppSessionOptions,
): Effect.Effect<AppSessionShape, E, R | Scope.Scope> {
  return Effect.gen(function* () {
    const releaseTimeoutMs = yield* Effect.sync(() =>
      validateReleaseTimeoutMs(options.releaseTimeoutMs),
    );
    const state = { open: true };
    const resource = yield* Effect.acquireRelease(acquire, (res) =>
      Effect.suspend(() => {
        state.open = false;
        // Finalizers run uninterruptibly; the close must be interruptible for the timeout to bite.
        return Effect.interruptible(res.close).pipe(
          Effect.timeout(releaseTimeoutMs),
          Effect.catchCause((cause) =>
            Effect.logWarning("spana-test/effect: closing a session failed", cause),
          ),
        );
      }),
    );
    return yield* build(resource.driver, options, state);
  }).pipe(Effect.withSpan("Spana.scopedAppSession"));
}

/** Layer providing `AppSession` over a driver whose lifecycle someone else owns (the flow runner). */
export function driverSessionLayer(
  driver: RawDriverService,
  options: AppSessionOptions,
): Layer.Layer<AppSession> {
  return AppSession.layer(driver, options);
}

/** Layer providing `AppSession` from a scoped driver acquisition (custom runners, tests). */
export function appSessionLayer<E, R>(
  acquire: Effect.Effect<DriverResource, E, R>,
  options: AppSessionOptions,
): Layer.Layer<AppSession, E, R> {
  return AppSession.layer(acquire, options);
}

/** Run `effect` against `session` instead of the surrounding one. */
export const withSession =
  (session: AppSessionShape) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, AppSession>> =>
    Effect.provideService(effect, AppSession, session);

export interface IsolatedContextOptions {
  readonly url?: string;
  readonly locale?: string;
  readonly userAgent?: string;
  readonly viewport?: { width: number; height: number; deviceScaleFactor?: number };
  /** Operations allowed at once in the new context. Default 1. */
  readonly maxConcurrentActions?: number;
}

/**
 * A second isolated browser context (own cookies/storage) for the current scope, closed when the
 * scope closes. Web drivers with isolated-context support only; elsewhere it fails with a
 * `DriverError` naming the platform.
 */
export function isolatedContext(
  opts: IsolatedContextOptions = {},
): Effect.Effect<AppSessionShape, DriverError, AppSession | Scope.Scope> {
  return Effect.gen(function* () {
    const parent = yield* AppSession;
    if (!parent.isOpen()) {
      return yield* new DriverError({ message: "Session closed", command: "isolatedContext" });
    }
    const create = parent.driver.createIsolatedContext;
    if (!create) {
      return yield* new DriverError({
        message: `isolatedContext() is not supported on ${parent.platform} with the current driver (web only)`,
        command: "isolatedContext",
      });
    }
    const { maxConcurrentActions, ...contextOpts } = opts;
    return yield* scopedAppSession(
      Effect.map(create(contextOpts), (created) => ({
        driver: created.driver,
        close: Effect.tryPromise({
          try: () => created.close(),
          catch: (cause) =>
            new DriverError({ message: "Closing the isolated context failed", cause }),
        }),
      })),
      {
        appId: parent.appId,
        platform: parent.platform,
        coordinator: parent.coordinatorConfig,
        recorder: parent.recorder,
        baseUrl: parent.baseUrl,
        maxConcurrentActions,
        onActiveDriver: parent.onActiveDriver,
      },
    );
  }).pipe(Effect.withSpan("Spana.isolatedContext"));
}
