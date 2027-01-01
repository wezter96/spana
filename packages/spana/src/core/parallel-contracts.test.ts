import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import fc from "fast-check";
import type { FlowDefinition } from "../api/flow.js";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { buildOrderedWorkUnits, orderFlowsLongestFirst, runParallel } from "./parallel.js";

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

function createWorker(id: string) {
  return {
    id,
    name: id,
    driver: createDriver(id),
    engineConfig: {
      appId: "com.example.app",
      platform: "android" as const,
      autoLaunch: false,
      coordinatorConfig: {
        parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
      },
    },
  };
}

describe("parallel runner adversarial contracts", () => {
  it("keeps serial groups contiguous, internally ordered, and duration-descending", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            duration: fc.integer({ min: 1, max: 5000 }),
            group: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
          }),
          { maxLength: 14 },
        ),
        (specs) => {
          const flows: FlowDefinition[] = specs.map((spec, index) => ({
            name: `flow-${index}`,
            config: spec.group === undefined ? {} : { serialGroup: `group-${spec.group}` },
            fn: async () => {},
          }));
          const hints = Object.fromEntries(
            specs.map((spec, index) => [`flow-${index}`, spec.duration]),
          );
          const units = buildOrderedWorkUnits(flows, hints);
          const flat = units.flat();
          const flatNames = flat.map((flow) => flow.name).toSorted();

          expect(flatNames).toEqual(flows.map((flow) => flow.name).toSorted());
          expect(
            units.every((unit) => {
              const groups = new Set(unit.map((flow) => flow.config.serialGroup));
              return unit.length === 1
                ? groups.size === 1
                : groups.size === 1 && !groups.has(undefined);
            }),
          ).toBe(true);

          const inputGroups = [
            ...new Set(
              flows.flatMap((flow) =>
                flow.config.serialGroup === undefined ? [] : [flow.config.serialGroup],
              ),
            ),
          ];
          expect(
            inputGroups.every((group) => {
              const inputOrder = flows
                .filter((flow) => flow.config.serialGroup === group)
                .map((flow) => flow.name);
              const outputOrder = flat
                .filter((flow) => flow.config.serialGroup === group)
                .map((flow) => flow.name);
              const containingUnits = units.filter(
                (unit) => unit[0]?.config.serialGroup === group,
              ).length;
              return inputOrder.join("\0") === outputOrder.join("\0") && containingUnits === 1;
            }),
          ).toBe(true);

          const totals = units.map((unit) =>
            unit.reduce((sum, flow) => sum + (hints[flow.name] ?? 0), 0),
          );
          expect(totals.slice(1).every((total, index) => (totals[index] ?? 0) >= total)).toBe(true);
        },
      ),
    );
  });

  it("sorts corrupt negative hints as unknown rather than as fast negative durations", () => {
    const flows: FlowDefinition[] = [
      { name: "corrupt", config: {}, fn: async () => {} },
      { name: "known", config: {}, fn: async () => {} },
      { name: "unknown", config: {}, fn: async () => {} },
    ];
    const ordered = orderFlowsLongestFirst(flows, { corrupt: -10, known: 10 });
    expect(ordered.map((flow) => flow.name)).toEqual(["known", "corrupt", "unknown"]);
  });

  it("treats an empty remote work-unit claim as queue exhaustion", async () => {
    let claims = 0;
    const result = await runParallel({
      workers: [createWorker("remote-worker")],
      flows: [],
      claimNextWorkUnit: async () => {
        claims++;
        return [];
      },
    });
    expect(claims).toBe(1);
    expect(result.results).toEqual([]);
    expect(result.passed).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
  });

  it("emits exact bail-skip results with zero duration and attempts", async () => {
    const failing: FlowDefinition = {
      name: "failing",
      config: {},
      fn: async () => {
        throw new Error("boom");
      },
    };
    const waiting: FlowDefinition = {
      name: "waiting",
      config: { tags: ["smoke"] },
      fn: async () => {},
    };
    const result = await runParallel({
      workers: [createWorker("bail-worker")],
      flows: [failing, waiting],
      bail: 1,
    });
    expect(result.bailedOut).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(result.results[1]).toEqual({
      name: "waiting",
      platform: "android",
      status: "skipped",
      skipReason: "Skipped due to bail limit",
      durationMs: 0,
      attempts: 0,
      tags: ["smoke"],
    });
  });

  it("rejects a run with no workers instead of silently dropping every flow", async () => {
    const message = await rejectionOf(
      runParallel({
        workers: [],
        flows: [{ name: "lost", config: {}, fn: async () => {} }],
      }),
    );
    expect(message).toContain("at least one worker");
  });
});
