import { Effect } from "effect";

/**
 * Build an idempotent cleanup for a runtime resource.
 *
 * Finalizers run once, in registration order, even when one of them fails.
 * Repeated or concurrent calls share the first run.
 */
export function cleanupOnce(
  ...finalizers: Array<(() => unknown) | undefined>
): () => Promise<void> {
  let cleanup: Promise<void> | undefined;
  return () => {
    cleanup ??= Effect.runPromise(
      Effect.promise(async () => {
        for (const finalizer of finalizers) {
          if (!finalizer) continue;
          try {
            await finalizer();
          } catch {
            /* best effort: one failed finalizer must not strand the rest */
          }
        }
      }),
    );
    return cleanup;
  };
}
