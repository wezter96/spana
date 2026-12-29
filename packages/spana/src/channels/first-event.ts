import { Effect } from "effect";

/**
 * Wait for the first value a listener-style emitter pushes that satisfies `matches`.
 *
 * The listener is removed when a value matches, when `matches` throws (a defect, as in any Effect
 * callback) and when the wait is interrupted, so a caller never leaks one.
 */
export function firstEvent<A>(
  subscribe: (emit: (value: A) => void) => () => void,
  matches: (value: A) => boolean,
): Effect.Effect<A> {
  return Effect.suspend(() => {
    let unsubscribe = () => {};
    return Effect.callback<A>((resume) => {
      unsubscribe = subscribe((value) => {
        try {
          if (matches(value)) resume(Effect.succeed(value));
        } catch (error) {
          resume(Effect.die(error));
        }
      });
    }).pipe(Effect.ensuring(Effect.sync(() => unsubscribe())));
  });
}
