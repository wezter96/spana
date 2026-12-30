import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type { FlowDefinition } from "../api/flow.js";
import { suite } from "../api/suite.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import { runParallel } from "./parallel.js";

function createDriver(label: string): RawDriverService {
  const deviceInfo: DeviceInfo = {
    platform: "android",
    deviceId: label,
    name: label,
    isEmulator: true,
    screenWidth: 100,
    screenHeight: 200,
    driverType: "uiautomator2",
  };

  return {
    dumpHierarchy: Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "not implemented" })),
  };
}

function createFlow(name: string, shouldFail = false): FlowDefinition {
  return {
    name,
    config: {},
    fn: async ({ app }) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (shouldFail) {
        throw new Error(`${name} failed`);
      }
      await app.inputText(name);
    },
  };
}

describe("runParallel", () => {
  test("distributes flows across workers and aggregates results", async () => {
    const completed: Array<{ flow: string; workerName: string }> = [];

    const result = await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Pixel 8",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
        {
          id: "worker-b",
          name: "iPhone 15",
          driver: createDriver("worker-b"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows: [
        createFlow("alpha"),
        createFlow("beta"),
        createFlow("gamma-fail", true),
        createFlow("delta"),
      ],
      onFlowComplete: (flowResult, workerName) => {
        completed.push({ flow: flowResult.name, workerName });
      },
    });

    expect(result.results).toHaveLength(4);
    expect(result.passed).toBe(3);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(completed).toHaveLength(4);
    expect(new Set(completed.map((entry) => entry.workerName))).toEqual(
      new Set(["Pixel 8", "iPhone 15"]),
    );

    const workerA = result.workerStats.get("worker-a");
    const workerB = result.workerStats.get("worker-b");

    expect((workerA?.flowCount ?? 0) + (workerB?.flowCount ?? 0)).toBe(4);
    expect(workerA?.flowCount).toBeGreaterThan(0);
    expect(workerB?.flowCount).toBeGreaterThan(0);
  });

  test("retries failed flows on the same worker and marks flaky", async () => {
    let callCount = 0;
    const flakyFlow: FlowDefinition = {
      name: "flaky-flow",
      config: {},
      fn: async ({ app }) => {
        callCount++;
        if (callCount === 1) {
          throw new Error("transient failure");
        }
        await app.inputText("ok");
      },
    };

    const result = await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Pixel 8",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows: [flakyFlow],
      retries: 2,
    });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.status).toBe("passed");
    expect(result.results[0]?.flaky).toBe(true);
    expect(result.results[0]?.attempts).toBe(2);
    expect(result.flaky).toBe(1);
    expect(result.passed).toBe(1);
    expect(result.failed).toBe(0);
  });

  test("bail stops workers from picking up new flows", async () => {
    const result = await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Pixel 8",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows: [createFlow("fail-1", true), createFlow("should-skip-1"), createFlow("should-skip-2")],
      bail: 1,
    });

    expect(result.bailedOut).toBe(true);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    // The first flow fails, remaining should be skipped
    const skippedResults = result.results.filter((r) => r.status === "skipped");
    expect(skippedResults.length).toBeGreaterThanOrEqual(1);
  });

  test("onFlowStart is called before each flow", async () => {
    const starts: Array<{ name: string; workerName: string }> = [];

    await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Pixel 8",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows: [createFlow("alpha"), createFlow("beta")],
      onFlowStart: (name, workerName) => {
        starts.push({ name, workerName });
      },
    });

    expect(starts).toEqual([
      { name: "alpha", workerName: "Pixel 8" },
      { name: "beta", workerName: "Pixel 8" },
    ]);
  });

  test("retryDelay adds delay between retry attempts", async () => {
    let callCount = 0;
    const timestamps: number[] = [];
    const flakyFlow: FlowDefinition = {
      name: "delayed-retry",
      config: {},
      fn: async ({ app }) => {
        timestamps.push(Date.now());
        callCount++;
        if (callCount === 1) {
          throw new Error("transient failure");
        }
        await app.inputText("ok");
      },
    };

    await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Pixel 8",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows: [flakyFlow],
      retries: 1,
      retryDelay: 50,
    });

    expect(timestamps).toHaveLength(2);
    const [t0, t1] = timestamps;
    if (t0 === undefined || t1 === undefined) throw new Error("expected timestamps");
    const gap = t1 - t0;
    expect(gap).toBeGreaterThanOrEqual(45); // allow small timing variance
  });

  test("orderFlowsLongestFirst schedules known slow flows before fast flows", async () => {
    const { orderFlowsLongestFirst } = await import("./parallel.js");
    const flows = [
      createFlow("fast"),
      createFlow("medium"),
      createFlow("slow"),
      createFlow("unknown"),
    ];
    const ordered = orderFlowsLongestFirst(flows, {
      fast: 120,
      medium: 850,
      slow: 4200,
    });
    expect(ordered.map((f) => f.name)).toEqual(["slow", "medium", "fast", "unknown"]);

    const startOrder: string[] = [];
    await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Single",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows,
      durationHintsMs: { fast: 120, medium: 850, slow: 4200 },
      onFlowStart: (name) => startOrder.push(name),
    });
    expect(startOrder).toEqual(["slow", "medium", "fast", "unknown"]);
  });
  test("defers suite afterAll until after retries settle in parallel mode", async () => {
    const events: string[] = [];
    let fixtureOpen = false;
    let lastFlowAttempts = 0;

    const flows = suite("Parallel retry keeps fixture", (s) => {
      s.beforeAll(async () => {
        fixtureOpen = true;
        events.push("beforeAll");
      });
      s.afterEach(async () => {
        events.push(`afterEach:open=${fixtureOpen}`);
      });
      s.afterAll(async () => {
        fixtureOpen = false;
        events.push("afterAll");
      });
      s.flow("stable", async () => {
        events.push(`stable:open=${fixtureOpen}`);
        if (!fixtureOpen) throw new Error("fixture closed early");
      });
      s.flow("flaky-last", async () => {
        lastFlowAttempts += 1;
        events.push(`flaky:${lastFlowAttempts}:open=${fixtureOpen}`);
        if (!fixtureOpen) throw new Error("fixture closed early");
        if (lastFlowAttempts === 1) throw new Error("transient failure");
      });
    });

    const result = await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "A",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
        {
          id: "worker-b",
          name: "B",
          driver: createDriver("worker-b"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows,
      retries: 1,
    });

    expect(result.passed).toBe(2);
    expect(result.flaky).toBe(1);
    expect(events.filter((e) => e === "beforeAll")).toHaveLength(1);
    expect(events.filter((e) => e === "afterAll")).toHaveLength(1);
    expect(events.at(-1)).toBe("afterAll");
    expect(events.filter((e) => e.startsWith("afterEach:"))).toHaveLength(3);
  });

  test("orderFlowsLongestFirst treats invalid negative duration hints as unknown", async () => {
    const { orderFlowsLongestFirst } = await import("./parallel.js");
    const flows = [createFlow("corrupt-negative"), createFlow("unknown")];
    const ordered = orderFlowsLongestFirst(flows, { "corrupt-negative": -1000 });
    expect(ordered.map((f) => f.name)).toEqual(["corrupt-negative", "unknown"]);

    const startOrder: string[] = [];
    await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Single",
          driver: createDriver("worker-a"),
          engineConfig: {
            appId: "com.example.app",
            platform: "android",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
            },
          },
        },
      ],
      flows,
      durationHintsMs: { "corrupt-negative": -1000 },
      onFlowStart: (name) => startOrder.push(name),
    });
    expect(startOrder).toEqual(["corrupt-negative", "unknown"]);
  });
});
