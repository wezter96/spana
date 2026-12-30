import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../testing/rejection-of.js";
import { createAppProfiler } from "./app-profiler.js";

function context(evaluate: (expression: string) => Promise<unknown>) {
  return {
    appId: "app.test",
    device: async () => ({ platform: "web", deviceId: "device-1" }),
    evaluate,
    cdp: () => undefined,
  };
}

describe("createAppProfiler", () => {
  test("rejects concurrent starts instead of leaking the first profile", async () => {
    let evaluateCalls = 0;
    const profiler = createAppProfiler(
      context(async () => {
        evaluateCalls++;
        return "{}";
      }),
    );

    const first = profiler.start();
    expect(await rejectionOf(profiler.start())).toContain("a profile is already running");
    await first;
    expect(evaluateCalls).toBe(1);
    await profiler.stop();
  });

  test("allows a retry when profiler startup fails", async () => {
    let evaluateCalls = 0;
    const profiler = createAppProfiler(
      context(async () => {
        evaluateCalls++;
        if (evaluateCalls === 1) throw new Error("page not ready");
        return "{}";
      }),
    );

    expect(await rejectionOf(profiler.start())).toContain("page not ready");
    await profiler.start();
    await profiler.stop();
    expect(evaluateCalls).toBe(3);
  });

  test("allows a new profile after stop", async () => {
    let evaluateCalls = 0;
    const profiler = createAppProfiler(
      context(async () => {
        evaluateCalls++;
        return "{}";
      }),
    );

    await profiler.start();
    await profiler.stop();
    await profiler.start();
    await profiler.stop();
    expect(evaluateCalls).toBe(4);
  });
});
