import { describe, expect, test } from "bun:test";
import { createFinalizerScope } from "./finalizer-scope.js";

describe("createFinalizerScope", () => {
  test("runs finalizers in LIFO order", async () => {
    const scope = createFinalizerScope();
    const order: string[] = [];
    scope.add(() => void order.push("first"));
    scope.add(() => void order.push("second"));
    scope.add(() => void order.push("third"));
    await scope.close();
    expect(order).toEqual(["third", "second", "first"]);
  });

  test("runs every finalizer even when one throws", async () => {
    const scope = createFinalizerScope();
    const order: string[] = [];
    scope.add(() => void order.push("first"));
    scope.add(() => {
      throw new Error("boom");
    });
    scope.add(() => void order.push("third"));
    await scope.close();
    expect(order).toEqual(["third", "first"]);
  });

  test("closes only once", async () => {
    const scope = createFinalizerScope();
    let runs = 0;
    scope.add(() => void (runs += 1));
    await scope.close();
    await scope.close();
    expect(runs).toBe(1);
  });

  test("runs a finalizer added after close immediately", async () => {
    const scope = createFinalizerScope();
    await scope.close();
    let runs = 0;
    let signal = () => {};
    const done = new Promise<void>((resolve) => {
      signal = resolve;
    });
    scope.add(() => {
      runs += 1;
      signal();
    });
    await done;
    expect(runs).toBe(1);
  });
});
