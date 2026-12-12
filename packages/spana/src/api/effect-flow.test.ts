import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DriverError, ElementNotFoundError } from "../errors.js";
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

function fakeContext(
  overrides: Partial<PromiseApp>,
  driverOverrides: Partial<RawDriverService> = {},
): FlowContext {
  const driver = { ...createStubDriver(), ...driverOverrides };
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
    const app = effectify(
      {
        tap: async (id: string) => void calls.push(`tap:${id}`),
        mouse: { click: async (x: number, y: number) => void calls.push(`click:${x},${y}`) },
        version: "1",
      },
      { tap: "async", mouse: { click: "async" }, version: "value" },
    );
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
    const app = effectify(
      {
        tap: async () => {
          throw new Error("device gone");
        },
      },
      { tap: "async" },
    );
    const error = await Effect.runPromise(app.tap().pipe(Effect.flip));
    expect(error).toBeInstanceOf(DriverError);
    expect(error.message).toBe("device gone");
  });
  test("ordinary Promise functions stay lazy and reusable, including synchronous throws", async () => {
    let calls = 0;
    const cause = new Error("sync before promise");
    const app = effectify(
      {
        next() {
          calls += 1;
          return Promise.resolve(calls);
        },
        fail(): Promise<never> {
          throw cause;
        },
      },
      { next: "async", fail: "async" },
    );
    const next = app.next();
    const failure = app.fail();
    expect(calls).toBe(0);
    expect(await Effect.runPromise(next)).toBe(1);
    expect(await Effect.runPromise(next)).toBe(2);
    const error = await Effect.runPromise(Effect.flip(failure));
    expect(error.cause).toBe(cause);
  });

  test("preserves synchronous helpers, receiver, generic identity, factory values and unsubscribe handles", () => {
    const cause = new Error("synchronous failure");
    let subscribed = false;
    const scoped = { tap: async () => "frame" };
    const target = {
      status: 204,
      lastNavigationStatus() {
        return this.status;
      },
      frame: () => scoped,
      identity: <A>(value: A): A => value,
      fail() {
        throw cause;
      },
      onRequest() {
        subscribed = true;
        return () => {
          subscribed = false;
        };
      },
    };
    const app = effectify(target, {
      status: "value",
      lastNavigationStatus: "sync",
      frame: "sync",
      identity: "sync",
      fail: "sync",
      onRequest: "sync",
    });
    const status: number = app.lastNavigationStatus();
    const literal: "literal" = app.identity("literal");
    expect(status).toBe(204);
    expect(literal).toBe("literal");
    expect(app.frame()).toBe(scoped);
    const unsubscribe: () => void = app.onRequest();
    expect(subscribed).toBe(true);
    unsubscribe();
    expect(subscribed).toBe(false);
    expect(() => app.fail()).toThrow(cause);
  });

  test("preserves DriverError identity and other original rejection causes", async () => {
    const original = new DriverError({ message: "gone", command: "tap" });
    const target = effectify(
      {
        fail: () => Promise.reject(original),
        primitive: () => Promise.reject("offline"),
        missing: () =>
          Promise.reject(
            new ElementNotFoundError({ message: "missing", selector: { testID: "absent" } }),
          ),
      },
      { fail: "async", primitive: "async", missing: "async" },
    );
    expect(await Effect.runPromise(Effect.flip(target.fail()))).toBe(original);
    const primitive = await Effect.runPromise(Effect.flip(target.primitive()));
    expect(primitive.cause).toBe("offline");
    expect(primitive.message).toBe("offline");
    const missing = await Effect.runPromise(Effect.flip(target.missing()));
    expect(missing.cause).toBeInstanceOf(ElementNotFoundError);
  });

  test("does not confuse contracts or invoke then; handles frozen nested namespaces", async () => {
    const nested = Object.freeze({ get: () => Promise.resolve(7) });
    const target = { nested, read: () => 1 };
    const contract = { nested: { get: "async" }, read: "sync" } as const;
    const app = effectify(target, contract);
    expect(effectify(target, contract)).toBe(app);
    expect(app.nested).toBe(app.nested);
    expect(app.nested.get).toBe(app.nested.get);
    expect(await Effect.runPromise(app.nested.get())).toBe(7);
    expect(await Promise.resolve(app)).toBe(app);
    const other = effectify(target, { nested: { get: "async" }, read: "sync" });
    expect(other).not.toBe(app);
  });

  test("PromiseApp compatibility contract retains generic evaluate/request and synchronous escapes", async () => {
    const raw = { marker: "page" };
    let listening = false;
    const promiseApp = fakeContext(
      {
        evaluate: <Result>(fn: string | ((...args: unknown[]) => Result | Promise<Result>)) =>
          typeof fn === "function"
            ? Promise.resolve(fn())
            : Promise.reject(new Error("fixture only accepts functions")),
        waitForFunction: <Result>(
          fn: string | ((...args: unknown[]) => Result | Promise<Result>),
        ) =>
          typeof fn === "function"
            ? Promise.resolve(fn())
            : Promise.reject(new Error("fixture only accepts functions")),
        lastNavigationStatus: () => 200,
        onRequest: () => {
          listening = true;
          return () => {
            listening = false;
          };
        },
        mouse: {
          ...fakeContext({}).app.mouse,
          click: () => Promise.resolve(),
          down: () => Promise.resolve(),
          up: () => Promise.resolve(),
        },
      },
      { getRawPage: () => raw, getCookies: () => Effect.succeed([]) },
    ).app;
    const app = effectify(promiseApp);
    const page: typeof raw = app.getPage<typeof raw>();
    const result: Effect.Effect<number, DriverError> = app.evaluate(async () => 42);
    const waited: Effect.Effect<string, DriverError> = app.waitForFunction(() => "ready");
    const server = Bun.serve({
      port: 0,
      fetch: async (req) =>
        Response.json(
          req.method === "GET"
            ? { id: 1 }
            : { body: await req.json(), header: req.headers.get("x-spana") },
        ),
    });
    try {
      const response = await Effect.runPromise(
        app.request.get<{ id: number }>(server.url.toString()),
      );
      const body: { id: number } = await response.json();
      expect(body.id).toBe(1);
      await Promise.all(
        (["post", "put", "patch"] as const).map(async (method) => {
          const written = await Effect.runPromise(
            app.request[method]<{ body: { id: number }; header: string }>(
              server.url.toString(),
              { id: 2 },
              { headers: { "x-spana": "checked" } },
            ),
          );
          expect(await written.json()).toEqual({ body: { id: 2 }, header: "checked" });
        }),
      );
    } finally {
      await server.stop(true);
    }
    expect(await Effect.runPromise(result)).toBe(42);
    expect(await Effect.runPromise(waited)).toBe("ready");
    expect(page).toBe(raw);
    expect(app.lastNavigationStatus()).toBe(200);
    const unsubscribe = app.onRequest(() => {});
    expect(listening).toBe(true);
    unsubscribe();
    expect(listening).toBe(false);
    await Effect.runPromise(app.mouse.click(1, 2));
    await Effect.runPromise(app.mouse.down({ button: "right" }));
    await Effect.runPromise(app.mouse.down(1, 2));
    await Effect.runPromise(app.mouse.up());
    await Effect.runPromise(app.mouse.up(1, 2, { button: "left" }));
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
