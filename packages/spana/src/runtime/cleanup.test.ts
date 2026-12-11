import { describe, expect, test } from "bun:test";
import { cleanupOnce } from "./cleanup.js";

describe("cleanupOnce", () => {
  test("runs finalizers once in registration order", async () => {
    const order: string[] = [];
    const cleanup = cleanupOnce(
      () => void order.push("first"),
      () => void order.push("second"),
      () => void order.push("third"),
    );
    await cleanup();
    await cleanup();
    expect(order).toEqual(["first", "second", "third"]);
  });

  test("keeps going when a finalizer throws", async () => {
    const order: string[] = [];
    const cleanup = cleanupOnce(
      () => void order.push("first"),
      () => {
        throw new Error("boom");
      },
      () => void order.push("third"),
    );
    await cleanup();
    expect(order).toEqual(["first", "third"]);
  });

  test("runs once for concurrent calls", async () => {
    let runs = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cleanup = cleanupOnce(async () => {
      runs += 1;
      await gate;
    });
    const first = cleanup();
    const second = cleanup();
    release();
    await Promise.all([first, second]);
    expect(runs).toBe(1);
  });

  test("skips missing finalizers", async () => {
    let runs = 0;
    const cleanup = cleanupOnce(undefined, () => void (runs += 1), undefined);
    await cleanup();
    expect(runs).toBe(1);
  });
});
