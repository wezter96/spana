import { describe, expect, test } from "bun:test";
import { ChildProcess } from "node:child_process";
import { Effect } from "effect";
import { flow, type FlowDefinition } from "../api/flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { Element } from "../schemas/element.js";
import type { EngineConfig, TestResult } from "./engine.js";
import { runParallel, type DeviceWorkerConfig } from "./parallel.js";
import { orchestrate } from "./orchestrator.js";
import { runMultiProcessPool, startSharedFlowQueueServer } from "./worker-pool.js";
import { executeFlowSafely, missingResults, notifySafely } from "./result-invariant.js";

// A driver whose artifact path throws once a flow has failed: executeFlow then rejects
// instead of returning a failed result (the shape of "engine threw outside the flow body").
function makeDriver(): RawDriverService {
  const root: Element = {
    bounds: { x: 0, y: 0, width: 1280, height: 720 },
    children: [],
  };
  return {
    dumpHierarchy: Effect.succeed(JSON.stringify(root)),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "stub",
      name: "Stub",
      isEmulator: true,
      screenWidth: 1280,
      screenHeight: 720,
      driverType: "playwright",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
    domChannel: {
      kind: "cdp",
      isConnected: () => {
        throw new Error("browser connection lost");
      },
      connect: async () => {},
      disconnect: async () => {},
      evaluate: () => Promise.reject(new Error("unused")),
      query: async () => [],
      tapDom: async () => false,
    },
  };
}

const engineConfig = (): EngineConfig => ({
  appId: "about:blank",
  platform: "web",
  autoLaunch: false,
  coordinatorConfig: {
    parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 } }),
  },
  artifactConfig: {
    captureOnFailure: false,
    captureOnSuccess: false,
  },
});

function makeFlows(n: number, failing: Set<string>): FlowDefinition[] {
  return Array.from({ length: n }, (_, i) => {
    const name = `f${i}`;
    return flow(name, async () => {
      if (failing.has(name)) throw new Error(`${name} failed`);
    });
  });
}

function workers(n: number): DeviceWorkerConfig[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `w${i}`,
    name: `w${i}`,
    driver: makeDriver(),
    engineConfig: engineConfig(),
  }));
}

describe("a run never reports fewer flows than it ran", () => {
  test("runParallel: an engine exception fails that flow and the worker keeps going", async () => {
    const flows = makeFlows(8, new Set(["f1"]));
    const res = await runParallel({ workers: workers(2), flows });
    expect(res.results.map((r) => r.name).toSorted()).toEqual(flows.map((f) => f.name).toSorted());
    const f1 = res.results.find((r) => r.name === "f1");
    if (!f1) throw new Error("expected f1 result");
    expect(f1.status).toBe("failed");
    expect(f1.error?.message).toContain("browser connection lost");
    expect(res.failed).toBe(1);
  });

  test("runParallel: a reporter that throws does not drop flows", async () => {
    const flows = makeFlows(6, new Set());
    const seen: string[] = [];
    const res = await runParallel({
      workers: workers(2),
      flows,
      onFlowComplete: (r) => {
        seen.push(r.name);
        if (r.name === "f0") throw new Error("reporter blew up");
      },
    });
    expect(res.results).toHaveLength(6);
    expect(seen.toSorted()).toEqual(flows.map((f) => f.name).toSorted());
  });

  test("runParallel: bail inside a serial group reports the rest of the group as skipped", async () => {
    const flows = [
      flow("a", { serialGroup: "g" }, async () => {
        throw new Error("a failed");
      }),
      flow("b", { serialGroup: "g" }, async () => {}),
      flow("c", async () => {}),
    ];
    const res = await runParallel({ workers: workers(1), flows, bail: 1 });
    expect(res.results.map((r) => r.name).toSorted()).toEqual(["a", "b", "c"]);
  });

  test("orchestrate (one worker): an engine exception fails that flow, the run goes on", async () => {
    const flows = makeFlows(5, new Set(["f2"]));
    const results: TestResult[] = [];
    const res = await orchestrate(
      flows,
      [{ platform: "web", driver: makeDriver(), engineConfig: engineConfig() }],
      { onResult: (r) => results.push(r) },
    );
    expect(res.results).toHaveLength(5);
    expect(results).toHaveLength(5);
    expect(res.failed).toBe(1);
  });

  test("orchestrate with a claim queue: claimed flows always get a result", async () => {
    const flows = makeFlows(4, new Set(["f0"]));
    const queue = [...flows];
    const res = await orchestrate(
      flows,
      [{ platform: "web", driver: makeDriver(), engineConfig: engineConfig() }],
      {
        claimNextWorkUnit: async () => {
          const next = queue.shift();
          return next ? [next] : null;
        },
      },
    );
    expect(res.results.map((r) => r.name).toSorted()).toEqual(["f0", "f1", "f2", "f3"]);
  });

  test("multi-process pool: flows claimed by a worker process that died are reported failed", async () => {
    const names = ["p1", "p2", "p3", "p4"];
    const queue = await startSharedFlowQueueServer(names);
    try {
      const outcome = await runMultiProcessPool({
        totalWorkers: 2,
        processes: 2,
        queue,
        expectedFlowNames: names,
        platform: "web",
        cleanupReportFiles: false,
        buildShardCommand: (shardIndex) => ({
          command: "x",
          args: [String(shardIndex)],
          env: { SPANA_QUEUE_URL: queue.url },
          reportJsonPath: `/tmp/spana-missing-${shardIndex}.json`,
        }),
        spawnFn: (_cmd, args, opts) => {
          const ee = new ChildProcess();
          const shard = Number(args[0]);
          const claimant = opts.env?.["SPANA_QUEUE_CLAIMANT"] ?? "";
          void (async () => {
            // Each process claims two flows; process 2 "crashes" with no report.
            for (let i = 0; i < 2; i++) {
              await fetch(`${queue.url}/claim`, {
                method: "POST",
                headers: { "x-spana-claimant": claimant },
              });
            }
            ee.emit("close", shard === 2 ? 1 : 0);
          })();
          return ee;
        },
        readReportFn: async (path) =>
          path.endsWith("-1.json")
            ? queue.claims(1).map((n) => ({
                name: n,
                platform: "web",
                status: "passed",
                durationMs: 1,
              }))
            : [],
      });
      expect(outcome.results.map((r) => r.name).toSorted()).toEqual(names);
      const lost = outcome.results.filter((r) => r.status === "failed");
      expect(lost).toHaveLength(2);
      for (const r of lost) {
        expect(r.error?.message).toContain("worker process 2 exited with code 1");
      }
      expect(outcome.failed).toBe(2);
    } finally {
      await queue.close();
    }
  });
});

describe("executeFlowSafely unit contracts", () => {
  const unitFlow: FlowDefinition = {
    name: "checkout",
    fn: async () => {},
    config: { tags: ["critical"] },
  };

  test("passes through an engine result with its original inputs", async () => {
    const driver = makeDriver();
    const config = engineConfig();
    const engineResult: TestResult = {
      name: "checkout",
      platform: "web",
      status: "passed",
      durationMs: 12,
      attempts: 1,
    };
    const seen: unknown[] = [];
    const result = await executeFlowSafely(unitFlow, driver, config, async (f, d, c) => {
      seen.push(f, d, c);
      return engineResult;
    });

    expect(result).toBe(engineResult);
    expect(seen).toEqual([unitFlow, driver, config]);
  });

  test("converts engine escape failures into failed flow results with stack and tags", async () => {
    const boom = new Error("artifact recorder exploded");
    boom.stack = "synthetic stack";
    const result = await executeFlowSafely(unitFlow, makeDriver(), engineConfig(), async () => {
      throw boom;
    });

    expect(result).toMatchObject({
      name: "checkout",
      platform: "web",
      status: "failed",
      attempts: 0,
      tags: ["critical"],
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.error?.category).toBe("driver-error");
    expect(result.error?.message).toContain("the flow engine threw outside the flow body");
    expect(result.error?.message).toContain("artifact recorder exploded");
    expect(result.error?.stack).toBe("synthetic stack");
  });

  test("stringifies non-Error engine escapes", async () => {
    const result = await executeFlowSafely(unitFlow, makeDriver(), engineConfig(), async () => {
      throw "plain failure";
    });
    expect(result.error?.message).toContain("plain failure");
    expect(result.error?.stack).toBeUndefined();
  });
});

describe("missingResults unit contracts", () => {
  test("matches expected flows and results as a name/platform multiset", () => {
    const checkout: FlowDefinition = {
      name: "checkout",
      fn: async () => {},
      config: { tags: ["critical"] },
    };
    const expected = [
      { flow: checkout, platform: "web" as const },
      { flow: checkout, platform: "web" as const },
      { flow: checkout, platform: "android" as const },
      {
        flow: { name: "inventory", config: { tags: ["slow"] } },
        platform: "web" as const,
      },
    ];
    const missing = missingResults(
      expected,
      [{ name: "checkout", platform: "web" }],
      (_flow, platform) => `worker stopped on ${platform}`,
    );

    expect(missing).toHaveLength(3);
    expect(missing[0]).toMatchObject({ name: "checkout", platform: "web" });
    expect(missing[1]).toMatchObject({ name: "checkout", platform: "android" });
    expect(missing[2]).toMatchObject({
      name: "inventory",
      platform: "web",
      tags: ["slow"],
    });
    expect(missing[0]?.error?.message).toContain("worker stopped on web");
    expect(missing[1]?.error?.message).toContain("worker stopped on android");
  });
});

describe("notifySafely unit contracts", () => {
  test("runs callbacks and isolates their failures", () => {
    let called = false;
    notifySafely("reporter", () => {
      called = true;
    });
    expect(called).toBe(true);
    expect(() =>
      notifySafely("reporter", () => {
        throw new Error("reporter exploded");
      }),
    ).not.toThrow();
  });
});
