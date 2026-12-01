/**
 * Labeled waits (0.30.1): waits the flow knows about and names (a shared lock, a backend job),
 * reported as their own categories in the time-sink report instead of as fixed sleeps.
 *
 * Kept apart from flow-timing.ts so importing `waitUntil` does not install the timer tracking; the
 * running flow's scope is read from globalThis (set by flow-timing.ts).
 */
import type { AsyncLocalStorage } from "node:async_hooks";

interface LabeledTimer {
  labeled<A>(label: string, fn: () => A | Promise<A>): Promise<A>;
}

function currentTimer(): LabeledTimer | undefined {
  const scopes = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("spana.timeSinks.scopes")
  ] as { userScope?: AsyncLocalStorage<LabeledTimer> } | undefined;
  return scopes?.userScope?.getStore();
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
  const interval = Math.max(1, options.interval ?? 200);
  return await timeSink.scope(label, async () => {
    const deadline = performance.now() + timeout;
    let lastError: unknown;
    for (;;) {
      try {
        const value = await fn();
        if (value) return value as NonNullable<A>;
      } catch (error) {
        lastError = error;
      }
      const left = deadline - performance.now();
      if (left <= 0) {
        throw new Error(`waitUntil(${JSON.stringify(label)}) timed out after ${timeout}ms`, {
          cause: lastError,
        });
      }
      await new Promise((r) => setTimeout(r, Math.min(interval, left)));
    }
  });
}
