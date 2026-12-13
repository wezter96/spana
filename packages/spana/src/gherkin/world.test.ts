import { describe, test, expect, beforeEach } from "bun:test";
import { Effect } from "effect";
import { defineWorld, getWorldFactory, clearWorldFactory } from "./world.js";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import type { FlowContext } from "../api/flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";

const stubDriver: RawDriverService = {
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
  back: Effect.void,
  evaluate: () => Effect.fail(new DriverError({ message: "not implemented" })),
};
const stubParse = () => ({
  id: "root",
  bounds: { x: 0, y: 0, width: 1280, height: 720 },
  visible: true,
  enabled: true,
  children: [],
});
function skipImpl(reason?: string): never;
function skipImpl(condition: boolean, reason?: string): void;
function skipImpl(conditionOrReason?: boolean | string): void {
  if (typeof conditionOrReason === "boolean") return;
  throw new Error(conditionOrReason ?? "skip");
}
const mockFlowCtx: FlowContext = {
  app: createPromiseApp(stubDriver, "http://localhost", { parse: stubParse }),
  expect: createPromiseExpect(stubDriver, { parse: stubParse }),
  platform: "web",
  workerIndex: 0,
  parallelIndex: 0,
  sessions: {
    open: async () => {
      throw new Error("not implemented");
    },
  },
  skip: skipImpl,
};

beforeEach(() => {
  clearWorldFactory();
});

describe("defineWorld", () => {
  test("creates world with typed state", () => {
    const factory = defineWorld({
      create: () => {
        const cart: string[] = [];
        return { currentUser: "", cart };
      },
    });

    expect(getWorldFactory()).toBe(factory);

    const world = factory.instantiate(mockFlowCtx, new Map());
    expect(world.currentUser).toBe("");
    expect(world.cart).toEqual([]);
  });

  test("state is mutable within a scenario", () => {
    const factory = defineWorld({
      create: () => ({ count: 0 }),
    });

    expect(getWorldFactory()).toBe(factory);
    const world = factory.instantiate(mockFlowCtx, new Map());
    world.count = 5;
    expect(world.count).toBe(5);
  });

  test("each instantiation gets fresh state", () => {
    const factory = defineWorld({
      create: () => {
        const items: string[] = [];
        return { items };
      },
    });

    expect(getWorldFactory()).toBe(factory);
    const world1 = factory.instantiate(mockFlowCtx, new Map());
    world1.items.push("a");

    const world2 = factory.instantiate(mockFlowCtx, new Map());
    expect(world2.items).toEqual([]);
  });

  test("creates world with methods", () => {
    const factory = defineWorld({
      create: () => ({ loggedIn: false }),
      methods: (ctx) => ({
        login() {
          ctx.loggedIn = true;
        },
      }),
    });

    expect(getWorldFactory()).toBe(factory);
    const world = factory.instantiate(mockFlowCtx, new Map());
    expect(world.loggedIn).toBe(false);
    world.login();
    expect(world.loggedIn).toBe(true);
  });

  test("methods have access to flow context", () => {
    let capturedPlatform: string | undefined;

    const factory = defineWorld({
      create: () => ({}),
      methods: (ctx) => ({
        getPlatform() {
          capturedPlatform = ctx.platform;
        },
      }),
    });

    expect(getWorldFactory()).toBe(factory);
    const world = factory.instantiate(mockFlowCtx, new Map());
    world.getPlatform();
    expect(capturedPlatform).toBe("web");
  });

  test("methods have access to state map", () => {
    let capturedState: Map<string, unknown> | undefined;

    const factory = defineWorld({
      create: () => ({}),
      methods: (ctx) => ({
        getState() {
          capturedState = ctx.state;
        },
      }),
    });

    expect(getWorldFactory()).toBe(factory);
    const state = new Map<string, unknown>([["key", "value"]]);
    const world = factory.instantiate(mockFlowCtx, state);
    world.getState();
    expect(capturedState).toBe(state);
    expect(capturedState?.get("key")).toBe("value");
  });

  test("clearWorldFactory removes the factory", () => {
    defineWorld({ create: () => ({}) });
    expect(getWorldFactory()).toBeDefined();
    clearWorldFactory();
    expect(getWorldFactory()).toBeUndefined();
  });

  test("latest defineWorld wins", () => {
    defineWorld({ create: () => ({ version: 1 }) });
    const factory = defineWorld({ create: () => ({ version: 2 }) });

    expect(getWorldFactory()).toBe(factory);
    const world = factory.instantiate(mockFlowCtx, new Map());
    expect(world.version).toBe(2);
  });
});
