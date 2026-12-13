import { ifTruthy } from "../core/compact.js";
import { Clock, Effect, Result } from "effect";
import { DriverError } from "../errors.js";

/** Shared by the Promise adapter and the native Effect API. */
export interface FunctionWaitOptions {
  readonly timeout?: number;
  /** Fixed interval when supplied; otherwise probes every 25 ms for 100 ms, then every 100 ms. */
  readonly pollInterval?: number;
}

const TRANSIENT_CONTEXT_ERROR_RE =
  /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i;

function isTransientNavigationError(error: DriverError): boolean {
  return TRANSIENT_CONTEXT_ERROR_RE.test(error.message);
}

/**
 * Fast startup catches common short UI transitions. Then align probes to 100 ms
 * boundaries rather than adding protocol round-trip time to every interval. Three
 * extra startup slots, not a continuing ramp. Track the scheduled slot so an early
 * timer wakeup cannot schedule a duplicate probe at the same boundary.
 */
function advanceProbeSlot(currentSlot: number, elapsed: number): number {
  const step = currentSlot < 100 ? 25 : 100;
  const nextSlot = currentSlot + step;
  if (nextSlot > elapsed) return nextSlot;
  const cadence = elapsed < 100 ? 25 : 100;
  return (Math.floor(elapsed / cadence) + 1) * cadence;
}

function validateWaitOptions(timeout: number, fixed: number | undefined): DriverError | undefined {
  if (
    !Number.isFinite(timeout) ||
    timeout < 0 ||
    (fixed !== undefined && (!Number.isFinite(fixed) || fixed <= 0))
  ) {
    return new DriverError({
      message:
        "waitForFunction() needs a finite nonnegative timeout and a positive finite pollInterval",
      command: "waitForFunction",
    });
  }
  return undefined;
}

/**
 * Serial, interruptible host polling. Never starts a second evaluation before the first finishes.
 * Uses a monotonic clock, preserves non-navigation failures and retains the last transient cause.
 * No browser-side timers survive interruption; Promise-backed driver calls remain non-cancellable.
 */
export function waitForTruthy<A, R>(
  evaluate: () => Effect.Effect<A, DriverError, R>,
  options: FunctionWaitOptions = {},
): Effect.Effect<A, DriverError, R> {
  return Effect.suspend(() => {
    const timeout = options.timeout ?? 5000;
    const fixed = options.pollInterval;
    const invalid = validateWaitOptions(timeout, fixed);
    if (invalid) return Effect.fail(invalid);

    let lastTransient: DriverError | undefined;
    const timedOut = () =>
      new DriverError({
        message: `waitForFunction() timed out after ${timeout}ms${lastTransient ? ` (${lastTransient.message})` : ""}`,
        command: "waitForFunction",
        ...ifTruthy(lastTransient, (val) => ({ cause: val })),
      });
    if (timeout === 0) return Effect.fail(timedOut());

    const polling = Effect.gen(function* () {
      const start = yield* Clock.monotonicTimeNanos;
      let nextProbe = 0;
      let elapsed = 0;
      while (elapsed < timeout) {
        const result = yield* Effect.result(Effect.suspend(evaluate));
        if (Result.isSuccess(result)) {
          lastTransient = undefined;
          if (result.success) return result.success;
        } else {
          if (!isTransientNavigationError(result.failure)) return yield* result.failure;
          lastTransient = result.failure;
        }
        elapsed = Number((yield* Clock.monotonicTimeNanos) - start) / 1_000_000;
        if (elapsed >= timeout) break;
        nextProbe = advanceProbeSlot(nextProbe, elapsed);
        const interval = fixed ?? Math.max(1, nextProbe - elapsed);
        yield* Effect.sleep(Math.min(interval, timeout - elapsed));
      }
      return yield* timedOut();
    });
    return polling.pipe(
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(timedOut()) }),
    );
  }).pipe(Effect.withSpan("Spana.waitForTruthy"));
}
