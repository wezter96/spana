/**
 * Per-step phase timings (1.33): the action pipeline adds how long each phase took to the step
 * that runs it, and the step recorder reports them as `StepResult.timings`. Scoped per step with
 * AsyncLocalStorage, so parallel workers in one process do not mix their numbers.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Effect } from "effect";

const store = new AsyncLocalStorage<Record<string, number>>();

/** Run `action` with a fresh timing record; returns the result and the phases it recorded. */
export async function withStepTimings<A>(
  action: () => Promise<A>,
  timings: Record<string, number> = {},
): Promise<{ result: A; timings: Record<string, number> }> {
  // The caller may pass its own record, to keep the phases of a step that throws (3.38).
  const result = await store.run(timings, action);
  return { result, timings };
}

/** Add `ms` to `phase` of the running step (no-op outside a step). */
export function addStepTiming(phase: string, ms: number): void {
  const timings = store.getStore();
  if (timings) timings[phase] = Math.round(((timings[phase] ?? 0) + ms) * 10) / 10;
}

/** Time an Effect into a phase of the running step. */
export function timedPhase<A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) {
  return Effect.suspend(() => {
    const started = performance.now();
    return effect.pipe(
      Effect.ensuring(Effect.sync(() => addStepTiming(phase, performance.now() - started))),
    );
  });
}
