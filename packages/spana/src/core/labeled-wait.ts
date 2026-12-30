/**
 * Labeled waits (0.30.1): waits the flow knows about and names (a shared lock, a backend job),
 * reported as their own categories in the time-sink report instead of as fixed sleeps.
 *
 * Kept apart from flow-timing.ts so importing `waitUntil` does not install the timer tracking; the
 * running flow's scope is read from globalThis (set by flow-timing.ts).
 */
import { isRecord } from "./type-guards.js";

interface LabeledTimer {
  labeled<A>(label: string, fn: () => A | Promise<A>): Promise<A>;
}

function isLabeledTimer(value: unknown): value is LabeledTimer {
  return isRecord(value) && typeof value["labeled"] === "function";
}

function currentTimer(): LabeledTimer | undefined {
  const scopes: unknown = Reflect.get(globalThis, Symbol.for("spana.timeSinks.scopes"));
  if (!isRecord(scopes)) return undefined;
  const userScope = scopes["userScope"];
  if (!isRecord(userScope) || typeof userScope["getStore"] !== "function") return undefined;
  const store: unknown = userScope["getStore"]();
  return isLabeledTimer(store) ? store : undefined;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function setLongTimeout(callback: () => void, timeoutMs: number): () => void {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const schedule = (remainingMs: number) => {
    const chunkMs = Math.min(remainingMs, MAX_TIMEOUT_MS);
    handle = setTimeout(() => {
      if (chunkMs === remainingMs) callback();
      else schedule(remainingMs - chunkMs);
    }, chunkMs);
  };
  schedule(timeoutMs);
  return () => {
    if (handle) clearTimeout(handle);
  };
}

export interface TimeSinkApi {
  /**
   * Attribute everything inside `fn` to the wait `label` in the time-sink report: its sleeps
   * (a lock poll's `sleep(200)`), its `app` / `expect` calls, all of its time. Use it for waits
   * you cannot replace with an expect: a shared lock, a backend job, a rate limit.
   *
   * ```ts
   * await timeSink.scope("lock", () => acquireLock(name));
   * ```
   *
   * Outside a flow it just runs `fn`.
   */
  scope<A>(label: string, fn: () => A | Promise<A>): Promise<A>;
}

export const timeSink: TimeSinkApi = {
  async scope(label, fn) {
    const timer = currentTimer();
    return timer ? await timer.labeled(label, fn) : await fn();
  },
};

export interface WaitUntilOptions {
  /** Give up after this long, in ms (default 30000). */
  timeout?: number;
  /** Time between attempts, in ms (default 200). */
  interval?: number;
}

/**
 * Poll `fn` until it returns a truthy value (which is returned), as the labeled wait `label`
 * (see `timeSink.scope`). A throw from `fn` counts as "not yet"; the last one is the timeout
 * error's cause.
 *
 * ```ts
 * await waitUntil("backend job", async () => (await api.job(id)).state === "done", {
 *   timeout: 60_000,
 * });
 * ```
 */
export async function waitUntil<A>(
  label: string,
  fn: () => A | Promise<A>,
  options: WaitUntilOptions = {},
): Promise<NonNullable<A>> {
  const timeout = options.timeout ?? 30_000;
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new Error("waitUntil timeout must be a finite non-negative number of milliseconds");
  }
  const rawInterval = options.interval ?? 200;
  if (!Number.isFinite(rawInterval) || rawInterval <= 0) {
    throw new Error("waitUntil interval must be a finite positive number of milliseconds");
  }
  const interval = Math.max(1, rawInterval);
  return await timeSink.scope(label, async () => {
    const timedOut = Symbol("timedOut");
    const startedAt = performance.now();
    const timeoutPromise = Promise.withResolvers<typeof timedOut>();
    const timeoutReached = timeoutPromise.promise;
    let timeoutFired = false;
    const cancelTimeout = setLongTimeout(() => {
      timeoutFired = true;
      timeoutPromise.resolve(timedOut);
    }, timeout);
    const timeoutError = (lastError: unknown) =>
      new Error(`waitUntil(${JSON.stringify(label)}) timed out after ${timeout}ms`, {
        cause: lastError,
      });
    const slept = Symbol("slept");
    const interruptibleSleep = async (ms: number) => {
      const sleepPromise = Promise.withResolvers<typeof slept>();
      const sleepReached = sleepPromise.promise;
      const cancelSleep = setLongTimeout(() => sleepPromise.resolve(slept), ms);
      try {
        return await Promise.race([sleepReached, timeoutReached]);
      } finally {
        cancelSleep();
      }
    };
    try {
      let lastError: unknown;
      let firstAttempt = true;
      for (;;) {
        if (!firstAttempt && (timeoutFired || performance.now() - startedAt >= timeout)) {
          throw timeoutError(lastError);
        }
        firstAttempt = false;
        let attempt: Promise<A>;
        try {
          attempt = Promise.resolve(fn());
        } catch (error) {
          attempt = Promise.reject(error);
        }
        const outcome = await Promise.race([
          attempt.then(
            (value) => ({ kind: "value" as const, value }),
            (error: unknown) => ({ kind: "error" as const, error }),
          ),
          timeoutReached,
        ]);
        if (outcome === timedOut) throw timeoutError(lastError);
        if (outcome.kind === "error") lastError = outcome.error;
        else if (outcome.value) return outcome.value;
        if ((await interruptibleSleep(interval)) === timedOut) throw timeoutError(lastError);
      }
    } finally {
      cancelTimeout();
    }
  });
}
