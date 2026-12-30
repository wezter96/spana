import { runEffectPromise, runEffectSync } from "../effect/runtime.js";
import { Effect, Exit, Schema, Scope, Predicate } from "effect";

/**
 * Promise facade over an Effect `Scope` for imperative driver lifecycles.
 *
 * Finalizers run LIFO when the scope closes, every finalizer runs even when an
 * earlier one fails, and closing twice is a no-op. A finalizer added after close
 * runs immediately in the background, matching `Scope` semantics.
 */
class FinalizerFailure extends Schema.TaggedError<
  FinalizerFailure,
  { readonly brand: unique symbol }
>()("FinalizerFailure", {
  message: Schema.String,
}) {}

export interface FinalizerScope {
  add(finalizer: () => Promise<void> | void): void;
  close(): Promise<void>;
}

export function createFinalizerScope(): FinalizerScope {
  const scope = Scope.makeUnsafe();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const asFinalizer = (finalizer: () => Promise<void> | void) =>
    Effect.tryPromise({
      try: async () => finalizer(),
      catch: (error) =>
        new FinalizerFailure({
          message: Predicate.isError(error) ? error.message : String(error),
        }),
    }).pipe(
      Effect.catchTag("FinalizerFailure", (error) =>
        Effect.logWarning(`FinalizerScope: finalizer failed: ${error.message}`),
      ),
    );

  return {
    add(finalizer) {
      const effect = asFinalizer(finalizer);
      if (closed) {
        void runEffectPromise(effect);
        return;
      }
      runEffectSync(Scope.addFinalizer(scope, effect));
    },
    close() {
      closePromise ??= runEffectPromise(Scope.close(scope, Exit.void));
      closed = true;
      return closePromise;
    },
  };
}
