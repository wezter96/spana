import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { FlowDefinition } from "../api/flow.js";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { orchestrate, type PlatformConfig } from "./orchestrator.js";
import { ScheduleLocks } from "./scheduling.js";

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

function createPlatform(hooks?: PlatformConfig["engineConfig"]["hooks"]): PlatformConfig {
  return {
    platform: "android",
    driver: createDriver("android"),
    engineConfig: {
      appId: "com.example",
      platform: "android",
      autoLaunch: false,
      coordinatorConfig: {
        parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
      },
      ...(hooks ? { hooks } : {}),
    },
  };
}

function createFlow(name: string): FlowDefinition {
  return { name, config: {}, fn: async () => {} };
}

describe("orchestrator adversarial contracts", () => {
  it("preserves flow annotations when beforeAll fails", async () => {
    const flow: FlowDefinition = {
      name: "annotated",
      config: { annotations: [{ type: "issue", description: "BOL-123" }] },
      fn: async () => {},
    };
    const result = await orchestrate(
      [flow],
      [
        createPlatform({
          beforeAll: async () => {
            throw new Error("setup failed");
          },
        }),
      ],
    );
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.status).toBe("failed");
    expect(result.results[0]?.annotations).toEqual([{ type: "issue", description: "BOL-123" }]);
  });

  it("does not let throwing reporter callbacks stop the run", async () => {
    const result = await orchestrate([createFlow("passing")], [createPlatform()], {
      onFlowStart: () => {
        throw new Error("start reporter exploded");
      },
      onResult: () => {
        throw new Error("result reporter exploded");
      },
    });
    expect(result.passed).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.results[0]?.status).toBe("passed");
  });

  it("releases the final remote work unit when bail stops the claim loop", async () => {
    const failing: FlowDefinition = {
      name: "remote-failing",
      config: {},
      fn: async () => {
        throw new Error("boom");
      },
    };
    const released: string[][] = [];
    let claims = 0;
    const result = await orchestrate([failing], [createPlatform()], {
      bail: 1,
      claimNextWorkUnit: async () => {
        claims++;
        return [failing];
      },
      releaseWorkUnit: async (unit) => {
        released.push(unit.map((flow) => flow.name));
      },
    });
    expect(claims).toBe(1);
    expect(released).toEqual([["remote-failing"]]);
    expect(result.failed).toBe(1);
    expect(result.bailedOut).toBe(true);
  });

  it("drains unclaimed scheduled work as bail skips", async () => {
    const failing: FlowDefinition = {
      name: "scheduled-failing",
      config: {},
      fn: async () => {
        throw new Error("boom");
      },
    };
    const waiting = createFlow("scheduled-waiting");
    const result = await orchestrate([failing, waiting], [createPlatform()], {
      bail: 1,
      scheduleLocks: new ScheduleLocks(),
    });
    expect(result.bailedOut).toBe(true);
    expect(result.results.map((entry) => [entry.name, entry.status])).toEqual([
      ["scheduled-failing", "failed"],
      ["scheduled-waiting", "skipped"],
    ]);
    expect(result.results[1]?.skipReason).toBe("Skipped due to bail limit");
  });

  it("treats an empty additionalWorkers array as the serial path", async () => {
    const platform = { ...createPlatform(), additionalWorkers: [] };
    const result = await orchestrate([createFlow("serial")], [platform]);
    expect(result.passed).toBe(1);
    expect(result.workerStats).toBeUndefined();
  });

  it("rejects a run with no platforms instead of silently dropping every flow", async () => {
    const message = await rejectionOf(orchestrate([createFlow("lost")], []));
    expect(message).toContain("at least one platform");
  });
});
