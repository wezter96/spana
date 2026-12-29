import { runEffectFork, runEffectPromise } from "../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { Fiber } from "effect";
import { rejectionOf } from "../testing/rejection-of.js";
import { firstEvent } from "./first-event.js";

function emitter() {
  const listeners = new Set<(value: number) => void>();
  return {
    listeners,
    subscribe: (emit: (value: number) => void) => {
      listeners.add(emit);
      return () => {
        listeners.delete(emit);
      };
    },
    push: (value: number) => {
      for (const listener of listeners) listener(value);
    },
  };
}

describe("firstEvent", () => {
  test("returns the first matching value and unsubscribes", async () => {
    const { listeners, subscribe, push } = emitter();
    const wait = runEffectPromise(firstEvent(subscribe, (value) => value > 1));
    for (const value of [1, 2, 3]) push(value);
    expect(await wait).toBe(2);
    expect(listeners.size).toBe(0);
  });

  test("accepts a value emitted while subscribing", async () => {
    const { listeners, subscribe } = emitter();
    const wait = firstEvent<number>(
      (emit) => {
        const off = subscribe(emit);
        emit(7);
        return off;
      },
      () => true,
    );
    expect(await runEffectPromise(wait)).toBe(7);
    expect(listeners.size).toBe(0);
  });

  test("fails and unsubscribes when the matcher throws, without breaking the emitter", async () => {
    const { listeners, subscribe, push } = emitter();
    const wait = runEffectPromise(
      firstEvent(subscribe, () => {
        throw new Error("bad matcher");
      }),
    );
    push(1);
    expect(await rejectionOf(wait)).toContain("bad matcher");
    expect(listeners.size).toBe(0);
  });

  test("unsubscribes when interrupted", async () => {
    const { listeners, subscribe } = emitter();
    const fiber = runEffectFork(firstEvent(subscribe, () => true));
    expect(listeners.size).toBe(1);
    await runEffectPromise(Fiber.interrupt(fiber));
    expect(listeners.size).toBe(0);
  });
});
