import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { CdpSessionHandle } from "../drivers/raw-driver.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  createAppProfiler,
  defaultProfilerSource,
  profilerOptions,
  shouldUsePageEvaluateForIdle,
  type AppProfilerContext,
} from "./app-profiler.js";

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

  test("releases a failed stop so a fresh capture can replace it", async () => {
    let evaluateCalls = 0;
    const profiler = createAppProfiler(
      context(async () => {
        evaluateCalls++;
        if (evaluateCalls === 2) throw new Error("stop failed");
        return "{}";
      }),
    );

    await profiler.start();
    expect(await rejectionOf(profiler.stop())).toContain("stop failed");
    await profiler.start();
    await profiler.stop();
    expect(evaluateCalls).toBe(4);
    expect(await rejectionOf(profiler.stop())).toContain("no profile is running");
  });

  test("does not stop the same profile twice", async () => {
    let evaluateCalls = 0;
    let releaseStop = () => {};
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const profiler = createAppProfiler(
      context(async () => {
        evaluateCalls++;
        if (evaluateCalls === 2) return stopGate.then(() => "{}");
        return "{}";
      }),
    );

    await profiler.start();
    const firstStop = profiler.stop();
    expect(await rejectionOf(profiler.stop())).toContain("no profile is running");
    releaseStop();
    await firstStop;
    expect(evaluateCalls).toBe(2);
  });

  test("cleanup stops an active profile and is inert after a manual stop", async () => {
    let evaluateCalls = 0;
    const cleanups: Array<() => Promise<void>> = [];
    const ctx: AppProfilerContext = {
      ...context(async () => {
        evaluateCalls++;
        return "{}";
      }),
      registerCleanup: (fn) => cleanups.push(fn),
    };
    const profiler = createAppProfiler(ctx);

    await profiler.start();
    expect(cleanups).toHaveLength(1);
    await cleanups[0]?.();
    expect(evaluateCalls).toBe(2);
    expect(await rejectionOf(profiler.stop())).toContain("no profile is running");

    await profiler.start();
    await profiler.stop();
    const callsAfterManualStop = evaluateCalls;
    await cleanups[1]?.();
    expect(evaluateCalls).toBe(callsAfterManualStop);
  });

  test("cleanup ignores profiler stop failures", async () => {
    let evaluateCalls = 0;
    const cleanups: Array<() => Promise<void>> = [];
    const ctx: AppProfilerContext = {
      ...context(async () => {
        evaluateCalls++;
        if (evaluateCalls === 2) throw new Error("cleanup stop failed");
        return "{}";
      }),
      registerCleanup: (fn) => cleanups.push(fn),
    };
    const profiler = createAppProfiler(ctx);

    await profiler.start();
    await cleanups[0]?.();
    expect(evaluateCalls).toBe(2);
  });

  test("idle overrides do not require device lookup", async () => {
    const snapshot = {
      timers: 0,
      frames: 0,
      fetches: 0,
      xhrs: 0,
      interactions: 0,
      interactionManager: true,
      idleForMs: 100,
    };
    const ctx = context(async () => snapshot);
    ctx.device = async () => {
      throw new Error("device lookup failed");
    };
    const profiler = createAppProfiler(ctx);

    await profiler.waitForIdle({ evaluate: async () => snapshot, timeoutMs: 10 });
  });

  test("web idle waits inject the app evaluator only when no override is supplied", async () => {
    const snapshot = {
      timers: 0,
      frames: 0,
      fetches: 0,
      xhrs: 0,
      interactions: 0,
      interactionManager: true,
      idleForMs: 100,
    };
    const appEvaluations: string[] = [];
    const profiler = createAppProfiler(
      context(async (expression) => {
        appEvaluations.push(expression);
        return snapshot;
      }),
    );

    await profiler.waitForIdle({ timeoutMs: 10 });
    expect(appEvaluations).toHaveLength(1);

    const overrideEvaluations: string[] = [];
    await profiler.waitForIdle({
      timeoutMs: 10,
      evaluate: async (expression) => {
        overrideEvaluations.push(expression);
        return snapshot;
      },
    });
    expect(overrideEvaluations).toHaveLength(1);
    expect(appEvaluations).toHaveLength(1);
  });

  test("maps profiler sources to exact platform options", () => {
    const evaluate = async () => ({});
    const cdp = uncheckedCast<CdpSessionHandle>({ send: async () => ({}) });
    const ctx: AppProfilerContext = {
      appId: "app.test",
      device: async () => ({ platform: "web", deviceId: "device-1" }),
      evaluate,
      cdp: () => cdp,
    };

    expect(profilerOptions("cdp", {}, ctx, "web", "device-1")).toEqual({
      source: "cdp",
      evaluate,
      cdp,
      platform: "web",
    });
    expect(
      profilerOptions("hermes", { metroUrl: "http://metro" }, ctx, "android", "device-1"),
    ).toEqual({ source: "hermes", metroUrl: "http://metro" });
    expect(
      profilerOptions(
        "instruments",
        { attach: "com.custom", template: "Allocations", outputPath: "trace" },
        ctx,
        "ios",
        "udid-1",
      ),
    ).toEqual({
      source: "instruments",
      udid: "udid-1",
      attach: "com.custom",
      template: "Allocations",
      outputPath: "trace",
    });
    expect(
      profilerOptions("perfetto", { outputPath: "trace" }, ctx, "android", "serial-1"),
    ).toEqual({
      source: "perfetto",
      serial: "serial-1",
      packageName: "app.test",
      outputPath: "trace",
    });
    expect(() => profilerOptions("o-negative", {}, ctx, "android", "serial-1")).toThrow(
      "O-negative frame profiling is exposed directly via driver.getNativeFrameProfile().",
    );
  });

  test("uses page evaluation for idle waits only on web without explicit overrides", () => {
    const evaluate = async () => undefined;
    expect(shouldUsePageEvaluateForIdle({}, "web")).toBe(true);
    expect(shouldUsePageEvaluateForIdle({}, "android")).toBe(false);
    expect(shouldUsePageEvaluateForIdle({ evaluate }, "web")).toBe(false);
    expect(shouldUsePageEvaluateForIdle({ metroUrl: "http://metro" }, "web")).toBe(false);
  });

  test("uses platform-specific default profiler sources", () => {
    expect(defaultProfilerSource("android")).toBe("gfxinfo");
    expect(defaultProfilerSource("ios")).toBe("instruments");
    expect(defaultProfilerSource("web")).toBe("cdp");
    expect(defaultProfilerSource("linux")).toBe("cdp");
  });
});
