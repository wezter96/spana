import { runEffectFork, runEffectPromise } from "../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { Fiber, Stream } from "effect";
import { fromListener } from "./event-stream.js";

describe("fromListener", () => {
  test("emits listener values and unsubscribes when the stream ends", async () => {
    const listeners = new Set<(value: number) => void>();
    const values = await runEffectPromise(
      fromListener<number>((emit) => {
        const listener = (value: number) => emit(value);
        listeners.add(listener);
        emit(1);
        emit(2);
        emit(3);
        return () => listeners.delete(listener);
      }).pipe(Stream.take(2), Stream.runCollect),
    );
    expect(Array.from(values)).toEqual([1, 2]);
    expect(listeners.size).toBe(0);
  });

  test("unsubscribes when the consumer is interrupted", async () => {
    const listeners = new Set<(value: number) => void>();
    const fiber = runEffectFork(
      fromListener<number>((emit) => {
        const listener = (value: number) => emit(value);
        listeners.add(listener);
        return () => listeners.delete(listener);
      }).pipe(Stream.runDrain),
    );
    expect(listeners.size).toBe(1);
    await runEffectPromise(Fiber.interrupt(fiber));
    expect(listeners.size).toBe(0);
  });
});
