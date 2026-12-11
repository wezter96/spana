import { Effect, Queue, Stream } from "effect";

/**
 * A Stream of values pushed by a listener-style emitter.
 *
 * The subscription is acquired when the stream starts and released when it
 * ends, fails or is interrupted, so a consumer never leaks a listener.
 */
export function fromListener<A>(
  subscribe: (emit: (value: A) => void) => () => void,
): Stream.Stream<A> {
  return Stream.callback<A>((queue) => {
    const unsubscribe = subscribe((value) => Queue.offerUnsafe(queue, value));
    return Effect.acquireRelease(Effect.succeed(unsubscribe), (off) => Effect.sync(() => off()));
  });
}
