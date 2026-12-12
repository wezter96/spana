import { describe, expect, test } from "bun:test";
import { createFlowWithFixtures, defineSetup, extractDestructuredParamNames } from "./fixtures.js";
import { Effect } from "effect";
import { createPromiseApp } from "./app.js";
import { createPromiseExpect } from "./expect.js";
import type { FlowContext } from "./flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import { rejectionOf } from "../testing/rejection-of.js";

function makeFakeContext(log: string[]): FlowContext {
  const stubDriver: RawDriverService = {
    dumpHierarchy: () => Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: () => Effect.void,
    takeScreenshot: () => Effect.succeed(new Uint8Array()),
    getDeviceInfo: () =>
      Effect.succeed({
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
    back: () => Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
  };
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
});
