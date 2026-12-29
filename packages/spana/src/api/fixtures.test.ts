import { describe, expect, test } from "bun:test";
import { createFlowWithFixtures, defineSetup, extractDestructuredParamNames } from "./fixtures.js";
import { Effect } from "effect";
import { createPromiseApp } from "./app.js";
import { createPromiseExpect } from "./expect.js";
import type { FlowContext } from "./flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { runParallel } from "../core/parallel.js";
import { selectShardFlows } from "../cli/shard-plan.js";

function makeStubDriver(): RawDriverService {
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
    getDeviceInfo: Effect.succeed({
      platform: "ios",
      deviceId: "stub",
      name: "stub",
      isEmulator: true,
      screenWidth: 100,
      screenHeight: 100,
      driverType: "wda",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
  };
}

function makeFakeContext(log: string[]): FlowContext {
  const stubDriver = makeStubDriver();
  const coordCfg = {
    parse: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [] }),
  };
  const baseApp = createPromiseApp(stubDriver, "stub", coordCfg, undefined, { platform: "ios" });
  const app = {
    ...baseApp,
    clearStorage: async () => {
      log.push("app.clearStorage");
    },
    setStorage: async (entries: unknown) => {
      log.push(`app.setStorage:${JSON.stringify(entries)}`);
    },
    resetFast: async () => {
      log.push("app.resetFast");
    },
    openLink: async (url: string) => {
      log.push(`app.openLink:${url}`);
    },
    loadAuthState: async (path: string) => {
      log.push(`app.loadAuthState:${path}`);
    },
  };

  return {
    app,
    expect: createPromiseExpect(stubDriver, coordCfg),
    platform: "ios",
    workerIndex: 0,
    parallelIndex: 0,
    sessions: { open: () => Promise.reject(new Error("unused")) },
    skip: () => {
      throw new Error("skip");
    },
  };
}

function makeParallelEngineConfig() {
  return {
    appId: "com.example.app",
    platform: "ios" as const,
    autoLaunch: false,
    coordinatorConfig: {
      parse: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [] }),
    },
  };
}

async function sampleDestructuredFn({
  app,
  project: p,
  task = "default",
  ...rest
}: {
  app: unknown;
  project: string;
  task?: string;
}) {
  return { app, p, task, rest };
}

describe("Composable lazy fixtures & named setups", () => {
  test("extractDestructuredParamNames parses aliases, defaults, and ignores rest params", () => {
    expect(extractDestructuredParamNames(sampleDestructuredFn)).toEqual(["app", "project", "task"]);
  });

  test("only initializes destructured fixtures, chains dependencies, and tears down in LIFO order even on throw", async () => {
    const events: string[] = [];

    const adminSetup = defineSetup("admin", {
      storage: { localStorage: { auth_token: "admin-jwt" } },
      navigateTo: "/dashboard",
    });

    const appFlow = createFlowWithFixtures<
      { autoReset: void; project: string; task: string; unusedExpensive: string },
      "admin"
    >({
      setups: { admin: adminSetup },
      fixtures: {
        autoReset: {
          auto: true,
          setup: async (_ctx, use) => {
            events.push("auto:setup");
            await use(undefined);
            events.push("auto:teardown");
          },
        },
        project: async (_ctx, use) => {
          events.push("project:setup");
          await use("proj-1");
          events.push("project:teardown");
        },
        task: async ({ project }, use) => {
          events.push(`task:setup(${project})`);
          await use(`${project}/task-9`);
          events.push("task:teardown");
        },
        unusedExpensive: async (_ctx, use) => {
          events.push("unused:setup");
          await use("never");
          events.push("unused:teardown");
        },
      },
    });

    const def = appFlow("creates task", { session: "admin" }, async ({ task }) => {
      events.push(`flow:run(${task})`);
      throw new Error("boom");
    });

    expect(await rejectionOf(def.fn(makeFakeContext(events)))).toContain("boom");

    expect(events).toEqual([
      "app.clearStorage",
      'app.setStorage:{"localStorage":{"auth_token":"admin-jwt"}}',
      "app.openLink:/dashboard",
      "auto:setup",
      "project:setup",
      "task:setup(proj-1)",
      "flow:run(proj-1/task-9)",
      "task:teardown",
      "project:teardown",
      "auto:teardown",
    ]);
  });

  test("detects circular fixture dependencies", async () => {
    const cyclicFlow = createFlowWithFixtures<{ a: string; b: string }>({
      fixtures: {
        a: async ({ b }, use) => {
          await use(`a:${b}`);
        },
        b: async ({ a }, use) => {
          await use(`b:${a}`);
        },
      },
    });

    const def = cyclicFlow("cycle", async ({ a }) => {
      expect(a).toBeDefined();
    });

    expect(await rejectionOf(def.fn(makeFakeContext([])))).toContain("Circular fixture dependency");
  });

  test("initializes diamond dependencies once and unwinds them in strict LIFO order", async () => {
    const events: string[] = [];
    const diamondFlow = createFlowWithFixtures<{
      base: string;
      left: string;
      right: string;
      top: string;
    }>({
      fixtures: {
        base: async (_ctx, use) => {
          events.push("base:setup");
          await use("base");
          events.push("base:teardown");
        },
        left: async ({ base }, use) => {
          events.push(`left:setup(${base})`);
          await use("left");
          events.push("left:teardown");
        },
        right: async ({ base }, use) => {
          events.push(`right:setup(${base})`);
          await use("right");
          events.push("right:teardown");
        },
        top: async ({ left, right }, use) => {
          events.push(`top:setup(${left},${right})`);
          await use("top");
          events.push("top:teardown");
        },
      },
    });

    const def = diamondFlow("diamond", async ({ top }) => {
      events.push(`flow:run(${top})`);
    });

    await def.fn(makeFakeContext(events));
    expect(events).toEqual([
      "base:setup",
      "left:setup(base)",
      "right:setup(base)",
      "top:setup(left,right)",
      "flow:run(top)",
      "top:teardown",
      "right:teardown",
      "left:teardown",
      "base:teardown",
    ]);
  });

  test("runs teardown for already initialized fixtures when a later nested fixture throws", async () => {
    const events: string[] = [];
    const nestedFailureFlow = createFlowWithFixtures<{ outer: string; inner: string }>({
      fixtures: {
        outer: async (_ctx, use) => {
          events.push("outer:setup");
          try {
            await use("outer");
          } finally {
            events.push("outer:teardown");
          }
        },
        inner: async (_ctx, _use) => {
          events.push("inner:setup");
          throw new Error("inner setup failed");
        },
      },
    });

    const def = nestedFailureFlow("nested failure", async ({ outer, inner }) => {
      events.push(`flow:${outer}${inner}`);
    });

    expect(await rejectionOf(def.fn(makeFakeContext(events)))).toContain("inner setup failed");
    expect(events).toEqual(["outer:setup", "inner:setup", "outer:teardown"]);
  });

  test("isolates fixture instances across parallel workers", async () => {
    const events: string[] = [];
    const seen: Array<{ flow: string; id: number; workerIndex: number }> = [];
    let nextId = 0;
    const parallelFlow = createFlowWithFixtures<{
      resource: { id: number; workerIndex: number };
    }>({
      fixtures: {
        resource: async (ctx, use) => {
          const resource = { id: ++nextId, workerIndex: ctx.workerIndex };
          events.push(`resource:setup:${resource.id}`);
          await use(resource);
          events.push(`resource:teardown:${resource.id}`);
        },
      },
    });
    const flows = ["alpha", "beta", "gamma", "delta"].map((flowName) =>
      parallelFlow(flowName, async ({ resource }) => {
        seen.push({ flow: flowName, id: resource.id, workerIndex: resource.workerIndex });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }),
    );

    const result = await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Worker A",
          driver: makeStubDriver(),
          engineConfig: makeParallelEngineConfig(),
        },
        {
          id: "worker-b",
          name: "Worker B",
          driver: makeStubDriver(),
          engineConfig: makeParallelEngineConfig(),
        },
      ],
      flows,
    });

    expect(result.failed).toBe(0);
    expect(result.passed).toBe(4);
    expect(seen).toHaveLength(4);
    expect(new Set(seen.map((entry) => entry.id)).size).toBe(4);
    expect(seen.every((entry) => entry.workerIndex === 0 || entry.workerIndex === 1)).toBe(true);
    expect(events.filter((event) => event.startsWith("resource:setup"))).toHaveLength(4);
    expect(events.filter((event) => event.startsWith("resource:teardown"))).toHaveLength(4);
  });

  test("tears down the failed flow fixture and does not initialize fixtures for bailed flows", async () => {
    const events: string[] = [];
    const bailingFlow = createFlowWithFixtures<{ resource: string }>({
      fixtures: {
        resource: async (_ctx, use) => {
          events.push("resource:setup");
          try {
            await use("resource");
          } finally {
            events.push("resource:teardown");
          }
        },
      },
    });
    const flows = [
      bailingFlow("fails first", async ({ resource }) => {
        expect(resource).toBe("resource");
        throw new Error("flow failure");
      }),
      bailingFlow("bailed one", async () => {}),
      bailingFlow("bailed two", async () => {}),
    ];

    const result = await runParallel({
      workers: [
        {
          id: "worker-a",
          name: "Worker A",
          driver: makeStubDriver(),
          engineConfig: makeParallelEngineConfig(),
        },
      ],
      flows,
      bail: 1,
    });

    expect(result.bailedOut).toBe(true);
    expect(result.failed).toBe(1);
    expect(
      result.results.filter((entry) => entry.status === "skipped").length,
    ).toBeGreaterThanOrEqual(1);
    expect(events).toEqual(["resource:setup", "resource:teardown"]);
  });

  test("keeps fixture-backed flow identities exactly once across shard plans", async () => {
    const shardedFlow = createFlowWithFixtures<{ resource: string }>({
      fixtures: {
        resource: async (_ctx, use) => {
          await use("resource");
        },
      },
    });
    const flows = ["one", "two", "three", "four", "five"].map((flowName) =>
      shardedFlow(flowName, async () => {}),
    );
    const options = { getName: (flow: (typeof flows)[number]) => flow.name };

    const first = await selectShardFlows(flows, { current: 1, total: 2 }, options);
    const second = await selectShardFlows(flows, { current: 2, total: 2 }, options);
    const names = [...first.selected, ...second.selected].map((flow) => flow.name).toSorted();

    expect(first.planId).toBe(second.planId);
    expect(names).toEqual(["five", "four", "one", "three", "two"]);
    expect(new Set(names).size).toBe(5);
  });
});
