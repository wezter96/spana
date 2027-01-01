/**
 * Per-step phase timings (1.33): the action pipeline adds how long each phase took to the step
 * that runs it, and the step recorder reports them as `StepResult.timings`. Scoped per step with
 * AsyncLocalStorage, so parallel workers in one process do not mix their numbers.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Context, Effect } from "effect";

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

/**
 * The timing record of the step running in the current fiber (Effect-native steps). Fibers do not
 * carry AsyncLocalStorage reliably, so native steps provide their record here instead.
 */
export const StepTimings: Context.Reference<Record<string, number> | undefined> = Context.Reference<
  Record<string, number> | undefined
>("spana/StepTimings", {
  defaultValue: () => undefined,
});

function addTo(timings: Record<string, number> | undefined, phase: string, ms: number): void {
  if (!timings || !Number.isFinite(ms) || ms < 0) return;
  const existing = Object.hasOwn(timings, phase) ? timings[phase] : 0;
  const current =
    typeof existing === "number" && Number.isFinite(existing) && existing >= 0 ? existing : 0;
  Object.defineProperty(timings, phase, {
    value: Math.round((current + ms) * 10) / 10,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Add `ms` to `phase` of the running step (no-op outside a step). */
export function addStepTiming(phase: string, ms: number): void {
  addTo(store.getStore(), phase, ms);
}

/** Add `ms` to `phase` of the running step: the fiber's native step first, else the Promise step. */
export function addStepTimingEffect(phase: string, ms: number): Effect.Effect<void> {
  return Effect.withFiber((fiber) => {
    addTo(fiber.getRef(StepTimings) ?? store.getStore(), phase, ms);
    return Effect.void;
  }).pipe(Effect.withSpan("Spana.addStepTiming"));
}

/** Time an Effect into a phase of the running step. */
export function timedPhase<A, E, R>(phase: string, effect: Effect.Effect<A, E, R>) {
  return Effect.suspend(() => {
    const started = performance.now();
    return effect.pipe(
      Effect.ensuring(
        Effect.suspend(() => addStepTimingEffect(phase, performance.now() - started)),
      ),
    );
  }).pipe(Effect.withSpan("Spana.timedPhase"));
}
