import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { createPromiseApp, type PromiseApp } from "./app.js";
import { createPromiseExpect } from "./expect.js";
import type { FlowContext } from "./flow.js";
import { effectFlow, effectify } from "./effect-flow.js";

function createStubDriver(): RawDriverService {
  const unsupported = () => Effect.fail(new DriverError({ message: "not implemented" }));
  return {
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
        platform: "web",
        deviceId: "test",
        name: "Test",
        isEmulator: false,
        screenWidth: 1280,
        screenHeight: 720,
        driverType: "playwright",
      }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: () => Effect.void,
    evaluate: unsupported,
  };
}

function fakeContext(overrides: Partial<PromiseApp>): FlowContext {
  const driver = createStubDriver();
  const parse = () => ({
    id: "root",
    bounds: { x: 0, y: 0, width: 1280, height: 720 },
    visible: true,
    enabled: true,
    children: [],
  });
  const app: PromiseApp = {
    ...createPromiseApp(driver, "http://localhost", { parse }),
    ...overrides,
  };
  function skipImpl(reason?: string): never;
  function skipImpl(condition: boolean, reason?: string): void;
  function skipImpl(conditionOrReason?: boolean | string): void {
    if (typeof conditionOrReason === "boolean") return;
    throw new Error(conditionOrReason ?? "skipped");
  }
  return {
    app,
    expect: createPromiseExpect(driver, { parse }),
    platform: "web",
    sessions: {
      open: async () => {
        throw new Error("not implemented");
      },
    },
    workerIndex: 0,
    parallelIndex: 0,
    skip: skipImpl,
  };
}

describe("effectify", () => {
  test("turns promise methods into Effects, recursively", async () => {
    const calls: string[] = [];
    const app = effectify({
      tap: async (id: string) => void calls.push(`tap:${id}`),
      mouse: { click: async (x: number, y: number) => void calls.push(`click:${x},${y}`) },
      version: "1",
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* app.tap("login");
        yield* app.mouse.click(3, 4);
      }),
    );
    expect(calls).toEqual(["tap:login", "click:3,4"]);
    expect(app.version).toBe("1");
  });

  test("maps rejections to DriverError", async () => {
    const app = effectify({
      tap: async () => {
        throw new Error("device gone");
      },
    });
    const error = await Effect.runPromise(app.tap().pipe(Effect.flip));
    expect(error).toBeInstanceOf(DriverError);
    expect(error.message).toBe("device gone");
  });
});

describe("effectFlow", () => {
  test("runs the Effect body with the Effectified app", async () => {
    const calls: string[] = [];
    const definition = effectFlow("effect flow", (ctx) =>
      Effect.gen(function* () {
        yield* ctx.app.tap({ testID: "one" });
        yield* ctx.app.mouse.click(1, 2);
      }),
    );
    const baseCtx = fakeContext({});
    await definition.fn({
      ...baseCtx,
      app: {
        ...baseCtx.app,
        tap: async (selector) => void calls.push(JSON.stringify(selector)),
        mouse: {
          ...baseCtx.app.mouse,
          click: async (x: number, y: number) => void calls.push(`${x}:${y}`),
        },
      },
    });
    expect(calls).toEqual(['{"testID":"one"}', "1:2"]);
  });

  test("keeps the flow config", () => {
    const definition = effectFlow("configured", { tags: ["smoke"] }, () => Effect.void);
    expect(definition.config.tags).toEqual(["smoke"]);
  });
});
