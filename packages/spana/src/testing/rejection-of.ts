import { Predicate } from "effect";
/**
 * The message `promise` rejects with; fails the test when it resolves instead.
 *
 * Use this instead of bun's `expect(promise).rejects`: bun settles that matcher by spinning a
 * nested, blocking event loop inside the test's own frame (it returns only once the promise has
 * settled), which can starve a promise that waits on real I/O — a CDP WebSocket, a child process,
 * a server — until the test times out. Plain promise chaining never blocks.
 */
export async function rejectionOf(promise: Promise<unknown>): Promise<string> {
  let resolved = false;
  const message = await promise.then(
    () => {
      resolved = true;
      return "";
    },
    (e: unknown) => (Predicate.isError(e) ? e.message : String(e)),
  );
  if (resolved) throw new Error("Expected the promise to reject, but it resolved");
  return message;
}
