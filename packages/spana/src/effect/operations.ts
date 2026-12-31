import { ifDefined } from "../core/compact.js";
import { Effect, Schema } from "effect";
import { resolveBatchOps, type BatchInput } from "../api/batch.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { formatEvaluateCommand, resolveFlowUrl } from "../api/app.js";
import { withDriverSpan } from "../drivers/driver-tracing.js";
import {
  DriverError,
  type ElementNotFoundError,
  type TextMismatchError,
  type WaitTimeoutError,
} from "../errors.js";
import type { ExtendedSelector } from "../schemas/selector.js";
import { waitForTruthy, type FunctionWaitOptions } from "../smart/wait-for-function.js";
import type { WaitOptions } from "../smart/auto-wait.js";
import { InHandler } from "./handler-context.js";
import { AppSession, type AppSessionShape } from "./session.js";

/** Errors of an operation that locates an element. */
export type LocateError = ElementNotFoundError | WaitTimeoutError | DriverError;

interface StepOptions {
  readonly selector?: unknown;
  readonly captureScreenshot?: boolean;
  readonly service?: "App" | "Expect";
}

/**
 * One native operation: resolved against the current `AppSession`, bounded by its action
 * semaphore, traced like the Promise app (`Spana.<method>` span) and recorded as a report step.
 * The call site is captured when the operation is built, so failures point at user code; its
 * stack text is only formatted when a recorded step fails.
 */
export function operation<A, E, R = never>(
  command: string,
  run: (session: AppSessionShape) => Effect.Effect<A, E, R>,
  opts: StepOptions = {},
): Effect.Effect<A, E | DriverError, AppSession | R> {
  const callSite = new Error("call site");
  return Effect.gen(function* () {
    if (yield* InHandler) {
      return yield* new DriverError({
        message: `${command} cannot run inside a route or dialog handler: the paused page action holds the session's action permit. Use the RouteRequest/DialogRequest methods instead`,
        command,
      });
    }
    const session = yield* AppSession;
    if (!session.isOpen()) {
      return yield* new DriverError({ message: "Session closed", command });
    }
    const traced = withDriverSpan(
      Effect.suspend((): Effect.Effect<A, E | DriverError, R> => {
        // Re-checked under the permit: an operation queued behind others may find it closed.
        if (!session.isOpen()) {
          return Effect.fail(new DriverError({ message: "Session closed", command }));
        }
        session.onActiveDriver?.(session.driver);
        return run(session);
      }),
      { service: opts.service ?? "App", method: command.split("(")[0] ?? command },
    );
    const recorded = session.recorder?.recordEffect
      ? session.recorder.recordEffect(command, traced, {
          selector: opts.selector,
          ...ifDefined(opts.captureScreenshot, (defined) => ({ captureScreenshot: defined })),
          callSite,
        })
      : traced;
    return yield* session.actions.withPermits(1)(recorded);
  });
}

// ---- navigation ----

/** Open a URL (relative URLs resolve against the session's base URL). */
export const navigate = (url: string): Effect.Effect<void, DriverError, AppSession> =>
  operation("openLink", (s) => s.driver.openLink(resolveFlowUrl(url, s.baseUrl)), {
    selector: { url },
    captureScreenshot: true,
  });

/** The current page URL (web-capable drivers). */
export const currentUrl: Effect.Effect<string, DriverError, AppSession> = operation("url", (s) =>
  s.driver.getUrl
    ? s.driver.getUrl()
    : Effect.map(s.driver.evaluate("String(globalThis.location?.href ?? '')"), String),
);

// ---- actions ----

export const tap = (
  selector: ExtendedSelector,
  opts?: WaitOptions,
): Effect.Effect<void, LocateError, AppSession> =>
  operation("tap", (s) => s.coordinator.tap(selector, opts), { selector, captureScreenshot: true });

export const doubleTap = (
  selector: ExtendedSelector,
  opts?: WaitOptions,
): Effect.Effect<void, LocateError, AppSession> =>
  operation("doubleTap", (s) => s.coordinator.doubleTap(selector, opts), {
    selector,
    captureScreenshot: true,
  });

export const fill = (
  selector: ExtendedSelector,
  value: string,
  opts?: WaitOptions,
): Effect.Effect<void, LocateError, AppSession> =>
  operation("fill", (s) => s.coordinator.fill(selector, value, opts), {
    selector,
    captureScreenshot: true,
  });

export const clear = (
  selector: ExtendedSelector,
  opts?: WaitOptions,
): Effect.Effect<void, LocateError, AppSession> =>
  operation("clear", (s) => s.coordinator.fill(selector, "", opts), {
    selector,
    captureScreenshot: true,
  });

/** Type into the focused element. */
export const inputText = (text: string): Effect.Effect<void, DriverError, AppSession> =>
  operation("inputText", (s) => s.coordinator.inputText(text), { captureScreenshot: true });

export const pressKey = (key: string): Effect.Effect<void, DriverError, AppSession> =>
  operation("pressKey", (s) => s.coordinator.pressKey(key), { captureScreenshot: true });

// ---- reads ----

export const getText = (
  selector: ExtendedSelector,
  opts?: WaitOptions,
): Effect.Effect<string, LocateError, AppSession> =>
  operation("getText", (s) => s.coordinator.getText(selector, opts), { selector });

/** Whether the element is visible within `opts.timeout` (default: a single check). */
export const isVisible = (
  selector: ExtendedSelector,
  opts?: { timeout?: number },
): Effect.Effect<boolean, DriverError, AppSession> =>
  operation(
    "isVisible",
    (s) =>
      s.coordinator.assertVisible(selector, { timeout: opts?.timeout ?? 0 }).pipe(
        Effect.as(true),
        Effect.catchTags({
          ElementNotFoundError: () => Effect.succeed(false),
          WaitTimeoutError: () => Effect.succeed(false),
        }),
      ),
    { selector },
  );

/**
 * Evaluate a script in the page (web, hybrid webviews). The result is `unknown`: decode it with
 * `evaluateSchema` instead of asserting its type.
 */
export const evaluate = (
  script: ((...args: any[]) => unknown) | string,
  ...args: unknown[]
): Effect.Effect<unknown, DriverError, AppSession> =>
  operation(formatEvaluateCommand(script), (s) => s.driver.evaluate(script, ...args));

/** Wait for a truthy page value using the shared interruptible adaptive waiter. */
export const waitForFunction = (
  script: ((...args: any[]) => unknown) | string,
  arg?: unknown,
  options: FunctionWaitOptions = {},
): Effect.Effect<unknown, DriverError, AppSession> =>
  operation("waitForFunction", (s) =>
    waitForTruthy(
      () => (arg === undefined ? s.driver.evaluate(script) : s.driver.evaluate(script, arg)),
      {
        timeout: options.timeout ?? s.coordinatorConfig.defaults?.timeout ?? 5000,
        ...ifDefined(options.pollInterval, (defined) => ({ pollInterval: defined })),
      },
    ),
  );

/**
 * Evaluate a script and decode its result with `schema` (fails with `Schema.SchemaError`). The
 * decode runs inside the recorded step, so a mismatch is reported as that step's failure.
 */
export const evaluateSchema = <S extends Schema.Top>(
  schema: S,
  script: ((...args: any[]) => unknown) | string,
  ...args: unknown[]
): Effect.Effect<S["Type"], DriverError | Schema.SchemaError, S["DecodingServices"] | AppSession> =>
  operation(formatEvaluateCommand(script), (s) =>
    Effect.flatMap(s.driver.evaluate(script, ...args), (value) =>
      Schema.decodeUnknownEffect(schema)(value),
    ),
  ).pipe(Effect.withSpan("Spana.evaluateSchema"));

export const takeScreenshot: Effect.Effect<Uint8Array, DriverError, AppSession> = operation(
  "takeScreenshot",
  (s) => s.driver.takeScreenshot,
);

// ---- assertions (precise tagged errors from the shared coordinator) ----

export const expectVisible = (
  selector: ExtendedSelector,
  opts?: WaitOptions,
): Effect.Effect<void, LocateError, AppSession> =>
  operation(
    "expect.toBeVisible",
    (s) => Effect.asVoid(s.coordinator.assertVisible(selector, opts)),
    {
      selector,
      service: "Expect",
    },
  );

export const expectHidden = (
  selector: ExtendedSelector,
  opts?: WaitOptions,
): Effect.Effect<void, WaitTimeoutError | DriverError, AppSession> =>
  operation("expect.not.toBeVisible", (s) => s.coordinator.assertHidden(selector, opts), {
    selector,
    service: "Expect",
  });

export const expectText = (
  selector: ExtendedSelector,
  expected: string | RegExp,
  opts?: WaitOptions,
): Effect.Effect<void, LocateError | TextMismatchError, AppSession> =>
  operation("expect.toHaveText", (s) => s.coordinator.assertText(selector, expected, opts), {
    selector,
    service: "Expect",
  });

// ---- reusable selectors ----

/** Execute a compiled batch of actions & assertions in 1 round-trip when the driver supports `runBatch`. */
export const batch = (
  input: BatchInput,
  opts?: { timeout?: number },
): Effect.Effect<void, LocateError | TextMismatchError, AppSession> => {
  const ops = resolveBatchOps(input);
  if (ops.length === 0) return Effect.void;
  const timeout = opts?.timeout ?? 5_000;
  return operation(
    "batch",
    (s) =>
      Effect.gen(function* () {
        const domCh = s.driver.domChannel;
        const batchStartedAt = Date.now();
        const batchRes =
          domCh?.isConnected() && domCh.runBatch
            ? yield* Effect.tryPromise({
                try: () => domCh.runBatch!(ops, timeout),
                catch: (e) => new DriverError({ message: `batch failed: ${String(e)}` }),
              })
            : s.driver.runBatch
              ? yield* s.driver.runBatch(ops, timeout)
              : undefined;
        if (batchRes) {
          s.recorder?.recordBatchSteps?.(
            batchRes.steps.map((st) => ({
              command: st.command,
              selector: st.selector,
              status: st.status,
              durationMs: st.durationMs,
              ...ifDefined(st.error, (defined) => ({ error: defined })),
            })),
            batchStartedAt,
          );
          if (!batchRes.ok) {
            const indexed =
              batchRes.failedIndex !== undefined ? batchRes.steps[batchRes.failedIndex] : undefined;
            const hasFailedIndex = indexed?.status === "failed";
            const failed = hasFailedIndex
              ? indexed
              : batchRes.steps.find((step) => step.status === "failed");
            const cmd = failed?.command ?? "batch";
            const idxLabel = hasFailedIndex ? `#${batchRes.failedIndex} ` : "";
            return yield* new DriverError({
              message: `batch step ${idxLabel}(${cmd}) failed: ${batchRes.error ?? failed?.error ?? "unknown error"}`,
            });
          }
          return undefined;
        }
        for (const item of ops) {
          const stepTimeout =
            "timeoutMs" in item && item.timeoutMs !== undefined ? item.timeoutMs : timeout;
          switch (item.op) {
            case "evaluate":
              yield* s.driver.evaluate(item.expr);
              break;
            case "tap":
              yield* s.coordinator.tap(item.selector, { timeout: stepTimeout });
              break;
            case "fill":
              yield* s.coordinator.fill(item.selector, item.text, { timeout: stepTimeout });
              break;
            case "pressKey":
              if (item.selector) {
                yield* s.coordinator.focus(item.selector, { timeout: stepTimeout });
              }
              yield* s.driver.pressKey(item.key);
              break;
            case "expectVisible":
              yield* Effect.asVoid(
                s.coordinator.assertVisible(item.selector, { timeout: stepTimeout }),
              );
              break;
            case "expectHidden":
              yield* s.coordinator.assertHidden(item.selector, { timeout: stepTimeout });
              break;
            case "expectText":
              yield* s.coordinator.assertText(
                item.selector,
                item.exact
                  ? item.text
                  : new RegExp(item.text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")),
                { timeout: stepTimeout },
              );
              break;
            case "expectEnabled":
              yield* s.coordinator.assertEnabled(item.selector, { timeout: stepTimeout });
              break;
            case "expectDisabled":
              yield* s.coordinator.assertDisabled(item.selector, { timeout: stepTimeout });
              break;
            case "expectValue":
              yield* s.coordinator.assertValue(item.selector, item.value, { timeout: stepTimeout });
              break;
            case "expectCount":
              yield* s.coordinator.assertCount(item.selector, item.count, { timeout: stepTimeout });
              break;
            default:
              return yield* new DriverError({
                message: `Unsupported fallback batch op in effect API: ${uncheckedCast<{ op: string }>(item).op}`,
              });
          }
        }
        return undefined;
      }),
    { captureScreenshot: false },
  );
};

/** A selector bound to the native operations, reusable across flows and sessions. */
export interface Locator {
  readonly selector: ExtendedSelector;
  readonly tap: (opts?: WaitOptions) => Effect.Effect<void, LocateError, AppSession>;
  readonly doubleTap: (opts?: WaitOptions) => Effect.Effect<void, LocateError, AppSession>;
  readonly fill: (
    value: string,
    opts?: WaitOptions,
  ) => Effect.Effect<void, LocateError, AppSession>;
  readonly clear: (opts?: WaitOptions) => Effect.Effect<void, LocateError, AppSession>;
  readonly text: (opts?: WaitOptions) => Effect.Effect<string, LocateError, AppSession>;
  readonly isVisible: (opts?: {
    timeout?: number;
  }) => Effect.Effect<boolean, DriverError, AppSession>;
  readonly expectVisible: (opts?: WaitOptions) => Effect.Effect<void, LocateError, AppSession>;
  readonly expectHidden: (
    opts?: WaitOptions,
  ) => Effect.Effect<void, WaitTimeoutError | DriverError, AppSession>;
  readonly expectText: (
    expected: string | RegExp,
    opts?: WaitOptions,
  ) => Effect.Effect<void, LocateError | TextMismatchError, AppSession>;
}

export function locator(selector: ExtendedSelector): Locator {
  return {
    selector,
    tap: (opts) => tap(selector, opts),
    doubleTap: (opts) => doubleTap(selector, opts),
    fill: (value, opts) => fill(selector, value, opts),
    clear: (opts) => clear(selector, opts),
    text: (opts) => getText(selector, opts),
    isVisible: (opts) => isVisible(selector, opts),
    expectVisible: (opts) => expectVisible(selector, opts),
    expectHidden: (opts) => expectHidden(selector, opts),
    expectText: (expected, opts) => expectText(selector, expected, opts),
  };
}
