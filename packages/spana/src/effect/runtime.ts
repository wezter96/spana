import { type Effect, type Exit, type Fiber, Layer, ManagedRuntime } from "effect";

const boundaryRuntime = ManagedRuntime.make(Layer.empty);

/** Run an Effect at a Promise-facing API, CLI, test, or runtime adapter boundary. */
export function runEffectPromise<A, E>(
  effect: Effect.Effect<A, E>,
  options?: { readonly signal?: AbortSignal },
): Promise<A> {
  return boundaryRuntime.runPromise(effect, options);
}

/** Run an Effect and resolve with its typed Exit at a Promise-facing boundary. */
export function runEffectPromiseExit<A, E>(
  effect: Effect.Effect<A, E>,
  options?: { readonly signal?: AbortSignal },
): Promise<Exit.Exit<A, E>> {
  return boundaryRuntime.runPromiseExit(effect, options);
}

/** Fork an Effect on the shared boundary runtime. */
export function runEffectFork<A, E>(effect: Effect.Effect<A, E>): Fiber.Fiber<A, E> {
  return boundaryRuntime.runFork(effect);
}

/** Run a synchronous Effect at an imperative boundary (such as scope finalizer registration). */
export function runEffectSync<A, E>(effect: Effect.Effect<A, E>): A {
  return boundaryRuntime.runSync(effect);
}
