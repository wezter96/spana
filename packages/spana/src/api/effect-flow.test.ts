import { ifDefined } from "../core/compact.js";
import { runEffectPromise, runEffectPromiseExit } from "../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Duration,
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Schema,
  Scope,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";
import { waitForTruthy } from "../smart/wait-for-function.js";
import { resolveArtifactConfig } from "../core/artifacts.js";
import { executeFlow, type EngineConfig } from "../core/engine.js";
import { createStepRecorder } from "../core/step-recorder.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import * as Spana from "../effect/index.js";
import {
  DriverError,
  ElementNotFoundError,
  TextMismatchError,
  WaitTimeoutError,
} from "../errors.js";
import type { DeviceInfo } from "../schemas/device.js";
import { parseAndroidAgentHierarchy } from "../drivers/android-agent/driver.js";
import type { Element } from "../schemas/element.js";
import { createPromiseApp, type PromiseApp } from "./app.js";
import { createPromiseExpect } from "./expect.js";
import { FlowSkippedError, type FlowContext } from "./flow.js";
import { effectFlow, effectify } from "./effect-flow.js";
import { registerNativeFlowRuntime } from "./native-runtime.js";

const unsupported = () => Effect.fail(new DriverError({ message: "not implemented" }));

const parseFakeRoot = () => ({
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
  throw new Error(conditionOrReason ?? "skipped");
}

function skipFlowUnused(reason?: string): never;
function skipFlowUnused(condition: boolean, reason?: string): void;
function skipFlowUnused(): void {
  throw new FlowSkippedError("unused");
}

const settle = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );

function createStubDriver(): RawDriverService {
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
    evaluate: unsupported,
  };
}

function fakeContext(
  overrides: Partial<PromiseApp>,
  driverOverrides: Partial<RawDriverService> = {},
): FlowContext {
  const driver = { ...createStubDriver(), ...driverOverrides };
  const app: PromiseApp = {
    ...createPromiseApp(driver, "http://localhost", { parse: parseFakeRoot }),
    ...overrides,
  };
  return {
    app,
    expect: createPromiseExpect(driver, { parse: parseFakeRoot }),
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

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return runEffectPromise(
    Effect.scoped(Effect.provideServiceEffect(effect, Clock.Clock, TestClock.make())),
  );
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
    await runEffectPromise(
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
    const error = await runEffectPromise(app.tap().pipe(Effect.flip));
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
    expect(await runEffectPromise(next)).toBe(1);
    expect(await runEffectPromise(next)).toBe(2);
    const error = await runEffectPromise(Effect.flip(failure));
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
    expect(await runEffectPromise(Effect.flip(target.fail()))).toBe(original);
    const primitive = await runEffectPromise(Effect.flip(target.primitive()));
    expect(primitive.cause).toBe("offline");
    expect(primitive.message).toBe("offline");
    const missing = await runEffectPromise(Effect.flip(target.missing()));
    expect(missing.cause).toBeInstanceOf(ElementNotFoundError);
  });

  test("does not confuse contracts or invoke then; handles frozen nested namespaces", async () => {
    const nested = Object.freeze({ get: () => Promise.resolve(7) });
    const target = { nested, read: () => 1 };
    const contract = { nested: { get: "async" }, read: "sync" } as const;
    const app = effectify(target, contract);
    expect(effectify(target, contract)).toBe(app);
    const firstNested = app.nested;
    const secondNested = app.nested;
    expect(secondNested).toBe(firstNested);
    const firstGet = firstNested.get;
    const secondGet = secondNested.get;
    expect(secondGet).toBe(firstGet);
    expect(await runEffectPromise(app.nested.get())).toBe(7);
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
      const response = await runEffectPromise(
        app.request.get<{ id: number }>(server.url.toString()),
      );
      const body: { id: number } = await response.json();
      expect(body.id).toBe(1);
      await Promise.all(
        (["post", "put", "patch"] as const).map(async (method) => {
          const written = await runEffectPromise(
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
    expect(await runEffectPromise(result)).toBe(42);
    expect(await runEffectPromise(waited)).toBe("ready");
    expect(page).toBe(raw);
    expect(app.lastNavigationStatus()).toBe(200);
    const unsubscribe = app.onRequest(() => {});
    expect(listening).toBe(true);
    unsubscribe();
    expect(listening).toBe(false);
    await runEffectPromise(app.mouse.click(1, 2));
    await runEffectPromise(app.mouse.down({ button: "right" }));
    await runEffectPromise(app.mouse.down(1, 2));
    await runEffectPromise(app.mouse.up());
    await runEffectPromise(app.mouse.up(1, 2, { button: "left" }));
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

// ---- spana-test/effect (native operations over the shared coordinator) ----

const deviceInfo: DeviceInfo = {
  platform: "web",
  deviceId: "fake",
  name: "Fake",
  isEmulator: false,
  screenWidth: 1280,
  screenHeight: 720,
  driverType: "playwright",
};

function element(overrides: Partial<Element>): Element {
  return {
    bounds: { x: 10, y: 20, width: 30, height: 40 },
    children: [],
    visible: true,
    clickable: true,
    ...overrides,
  };
}

const page = element({
  children: [
    element({ id: "login", text: "Log in" }),
    element({ id: "title", text: "Welcome", bounds: { x: 0, y: 0, width: 100, height: 20 } }),
  ],
});

interface FakeDriver {
  readonly driver: RawDriverService;
  readonly events: string[];
  readonly maxInFlight: () => number;
}

function fakeDriver(options: { tapDelayMs?: number; extra?: Partial<RawDriverService> } = {}) {
  const events: string[] = [];
  let inFlight = 0;
  let max = 0;
  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(JSON.stringify(page)),
    tapAtCoordinate: (x, y) =>
      Effect.gen(function* () {
        inFlight += 1;
        max = Math.max(max, inFlight);
        events.push(`tap:${x},${y}`);
        yield* Effect.sleep(options.tapDelayMs ?? 0).pipe(
          Effect.ensuring(Effect.sync(() => (inFlight -= 1))),
        );
      }),
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: (text) => Effect.sync(() => void events.push(`input:${text}`)),
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1])),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: (url) => Effect.sync(() => void events.push(`open:${url}`)),
    back: Effect.void,
    // JSON round trip: the page returns untyped JSON, as a real driver does.
    evaluate: <T>(script: string | ((...args: never[]) => T)): Effect.Effect<T, DriverError> =>
      Schema.decodeUnknownEffect(Schema.declare((_input): _input is T => true))(
        typeof script === "string" && script.includes("count") ? { count: 3 } : "x",
      ).pipe(Effect.mapError((cause) => new DriverError({ message: String(cause) }))),
    ...options.extra,
  };
  const fake: FakeDriver = { driver, events, maxInFlight: () => max };
  return fake;
}

const quick = { timeout: 60, pollInterval: 10, initialPollInterval: 10 };
const coordinator = { parse: parseAndroidAgentHierarchy, defaults: quick };

/** Provide a session over `driver` (tests are their own composition root). */
const withDriver =
  (driver: RawDriverService, extra: Partial<Spana.AppSessionOptions> = {}) =>
  <A, E>(effect: Effect.Effect<A, E, Spana.AppSession>): Effect.Effect<A, E> =>
    Effect.provideServiceEffect(
      effect,
      Spana.AppSession,
      Spana.makeAppSession(driver, {
        appId: "https://app.test",
        platform: "web",
        coordinator,
        ...extra,
      }),
    );

const run = <A, E>(effect: Effect.Effect<A, E, Spana.AppSession>, driver: RawDriverService) =>
  runEffectPromise(withDriver(driver)(effect));

function recorderFor(driver: RawDriverService) {
  return createStepRecorder(
    driver,
    resolveArtifactConfig({ captureSteps: false, screenshot: false }),
    "flow",
    "web",
  );
}

describe("spana-test/effect operations", () => {
  test("navigate, locate, act and assert over the shared coordinator", async () => {
    const { driver, events } = fakeDriver();
    const login = Spana.locator({ testID: "login" });
    const text = await run(
      Effect.gen(function* () {
        yield* Spana.navigate("/start");
        yield* login.expectVisible();
        yield* login.tap();
        yield* Spana.expectText({ testID: "title" }, "Welcome");
        return yield* Spana.getText({ testID: "title" });
      }),
      driver,
    );
    expect(text).toBe("Welcome");
    // Like the Promise app, only a flow `baseUrl` resolves relative URLs.
    expect(events).toEqual(["open:/start", "tap:25,40"]);
  });

  test("assertions fail with the precise tagged errors of the coordinator", async () => {
    const { driver } = fakeDriver();
    const missing = await run(Effect.flip(Spana.expectVisible({ testID: "nope" }, quick)), driver);
    expect(Schema.is(ElementNotFoundError)(missing) || Schema.is(WaitTimeoutError)(missing)).toBe(
      true,
    );
    const mismatch = await run(Effect.flip(Spana.expectText({ testID: "title" }, "Bye")), driver);
    expect(mismatch).toBeInstanceOf(TextMismatchError);
    expect(await run(Spana.isVisible({ testID: "nope" }), driver)).toBe(false);
    expect(await run(Spana.isVisible({ testID: "login" }), driver)).toBe(true);
  });

  test("evaluateSchema decodes the page result instead of asserting its type", async () => {
    const { driver } = fakeDriver();
    const Count = Schema.Struct({ count: Schema.Finite });
    expect(await run(Spana.evaluateSchema(Count, "count()"), driver)).toEqual({ count: 3 });
    const error = await run(Effect.flip(Spana.evaluateSchema(Count, "other()")), driver);
    expect(Predicate.isTagged(error, "SchemaError")).toBe(true);
  });

  test("records the same report steps as the Promise app", async () => {
    const promiseSide = fakeDriver();
    const promiseRecorder = recorderFor(promiseSide.driver);
    const app = createPromiseApp(
      promiseSide.driver,
      "https://app.test",
      coordinator,
      promiseRecorder,
    );
    await app.tap({ testID: "login" });
    await app.getText({ testID: "title" });
    await app.tap({ testID: "nope" }, quick).catch(() => undefined);

    const nativeSide = fakeDriver();
    const nativeRecorder = recorderFor(nativeSide.driver);
    await runEffectPromise(
      Effect.gen(function* () {
        yield* Spana.tap({ testID: "login" });
        yield* Spana.getText({ testID: "title" });
        yield* Effect.ignore(Spana.tap({ testID: "nope" }, quick));
      }).pipe(withDriver(nativeSide.driver, { recorder: nativeRecorder })),
    );
    const shape = (steps: ReturnType<typeof promiseRecorder.getSteps>) =>
      steps.map(({ command, status, selector, error }) => ({
        command,
        status,
        selector,
        // The remaining wait in the message depends on scheduling, not on the API.
        error: error?.replace(/within \d+ms/, "within Nms"),
      }));
    expect(shape(nativeRecorder.getSteps())).toEqual(shape(promiseRecorder.getSteps()));
    expect(nativeRecorder.getSteps().map((s) => s.status)).toEqual(["passed", "passed", "failed"]);
    expect(nativeRecorder.getSteps()[0]?.timings?.attempts).toBe(1);
    expect(nativeRecorder.getLastFailureStack?.()).toContain("effect-flow.test.ts");
  });

  test("emits the same driver spans as the Promise app, nested in the caller's span", async () => {
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const { driver } = fakeDriver();
    await runEffectPromise(
      Spana.tap({ testID: "login" }).pipe(
        Effect.withSpan("user-flow"),
        withDriver(driver),
        Effect.provideService(Tracer.Tracer, tracer),
      ),
    );
    const tap = spans.find((span) => span.name === "Spana.tap");
    expect(tap?.attributes.get("spana.service")).toBe("App");
    const parent = spans.find((span) => span.name === "user-flow");
    const parentId = tap ? Option.getOrUndefined(tap.parent)?.spanId : undefined;
    expect(parentId).toBe(parent?.spanId);
  });

  test("bounds concurrent operations per session", async () => {
    const serial = fakeDriver({ tapDelayMs: 20 });
    await run(
      Effect.all(
        [
          Spana.tap({ testID: "login" }),
          Spana.tap({ testID: "login" }),
          Spana.tap({ testID: "login" }),
        ],
        {
          concurrency: "unbounded",
        },
      ),
      serial.driver,
    );
    expect(serial.maxInFlight()).toBe(1);

    const wide = fakeDriver({ tapDelayMs: 20 });
    await runEffectPromise(
      Effect.all(
        [
          Spana.tap({ testID: "login" }),
          Spana.tap({ testID: "login" }),
          Spana.tap({ testID: "login" }),
        ],
        {
          concurrency: "unbounded",
        },
      ).pipe(withDriver(wide.driver, { maxConcurrentActions: 2 })),
    );
    expect(wide.maxInFlight()).toBe(2);
  });

  test("records an interrupted step and releases the slot", async () => {
    const slow = fakeDriver({ tapDelayMs: 10_000 });
    const recorder = recorderFor(slow.driver);
    await runEffectPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Spana.tap({ testID: "login" }));
        yield* Effect.sleep(Duration.millis(30));
        yield* Fiber.interrupt(fiber);
        yield* Spana.inputText("next");
      }).pipe(withDriver(slow.driver, { recorder })),
    );
    expect(recorder.getSteps().map((s) => [s.command, s.status, s.error])).toEqual([
      ["tap", "failed", "interrupted"],
      ["inputText", "passed", undefined],
    ]);
  });
});

function contextDriver(failOn: number[] = []) {
  const parent = fakeDriver();
  const closed: number[] = [];
  let created = 0;
  const createIsolatedContext: RawDriverService["createIsolatedContext"] = () =>
    Effect.suspend(() => {
      created += 1;
      const id = created;
      if (failOn.includes(id)) {
        return Effect.fail(new DriverError({ message: `context ${id} failed` }));
      }
      return Effect.succeed({
        driver: fakeDriver().driver,
        close: async () => {
          closed.push(id);
        },
      });
    });
  const driver: RawDriverService = { ...parent.driver, createIsolatedContext };
  return { driver, closed };
}

describe("spana-test/effect scoped sessions", () => {
  test("closes isolated contexts with the scope and rejects later use", async () => {
    const { driver, closed } = contextDriver();
    const leaked = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const ctx = yield* Spana.isolatedContext();
          yield* Spana.tap({ testID: "login" }).pipe(Spana.withSession(ctx));
          return ctx;
        }),
      ),
      driver,
    );
    expect(closed).toEqual([1]);
    const error = await runEffectPromise(
      Effect.flip(Spana.tap({ testID: "login" }).pipe(Spana.withSession(leaked))),
    );
    expect(error).toBeInstanceOf(DriverError);
    expect(error.message).toBe("Session closed");
    const nested = await runEffectPromise(
      Effect.flip(Effect.scoped(Spana.isolatedContext()).pipe(Spana.withSession(leaked))),
    );
    expect(nested.message).toBe("Session closed");
  });

  test("an operation queued for a permit does not run after its session closed", async () => {
    const { driver, closed } = contextDriver();
    const slowChild = fakeDriver({ tapDelayMs: 40 });
    const withSlowChild: RawDriverService = {
      ...driver,
      createIsolatedContext: () =>
        Effect.succeed({ driver: slowChild.driver, close: async () => void closed.push(9) }),
    };
    const queued = await run(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const ctx = yield* Scope.provide(scope)(Spana.isolatedContext());
        const first = yield* Effect.forkChild(
          Spana.tap({ testID: "login" }).pipe(Spana.withSession(ctx)),
        );
        yield* Effect.sleep(Duration.millis(5));
        const second = yield* Effect.forkChild(
          Spana.tap({ testID: "login" }).pipe(Spana.withSession(ctx)),
        );
        yield* Effect.sleep(Duration.millis(5));
        yield* Scope.close(scope, Exit.void);
        yield* Fiber.join(first);
        return yield* Effect.flip(Fiber.join(second));
      }),
      withSlowChild,
    );
    expect(queued.message).toBe("Session closed");
    expect(slowChild.events).toEqual(["tap:25,40"]);
  });

  test("releases what was acquired when a later acquisition or setup step fails", async () => {
    const { driver, closed } = contextDriver([2]);
    const error = await run(
      Effect.flip(Effect.scoped(Effect.all([Spana.isolatedContext(), Spana.isolatedContext()]))),
      driver,
    );
    expect(error.message).toBe("context 2 failed");
    expect(closed).toEqual([1]);

    const setup = contextDriver();
    const setupError = await run(
      Effect.flip(
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Spana.isolatedContext();
            // Setup after acquisition fails: the element does not exist in the new context.
            yield* Spana.expectVisible({ testID: "nope" }, quick).pipe(Spana.withSession(ctx));
          }),
        ),
      ),
      setup.driver,
    );
    expect(
      Schema.is(ElementNotFoundError)(setupError) || Schema.is(WaitTimeoutError)(setupError),
    ).toBe(true);
    expect(setup.closed).toEqual([1]);
  });

  test("releases on body failure and on interruption", async () => {
    const { driver, closed } = contextDriver();
    const failed = await runEffectPromiseExit(
      withDriver(driver)(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Spana.isolatedContext();
            return yield* new DriverError({ message: "body" });
          }),
        ),
      ),
    );
    expect(Exit.isFailure(failed)).toBe(true);
    expect(closed).toEqual([1]);

    await run(
      Effect.gen(function* () {
        const acquired = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              yield* Spana.isolatedContext();
              yield* Deferred.succeed(acquired, undefined);
              return yield* Effect.never;
            }),
          ),
        );
        yield* Deferred.await(acquired);
        yield* Fiber.interrupt(fiber);
      }),
      driver,
    );
    expect(closed).toEqual([1, 2]);
  });

  test("a failing or hanging close is bounded and never masks the scope's result", async () => {
    const options = { appId: "x", platform: "web" as const, coordinator, releaseTimeoutMs: 20 };
    const failing = await runEffectPromiseExit(
      Effect.scoped(
        Spana.scopedAppSession(
          Effect.succeed({
            driver: fakeDriver().driver,
            close: Effect.fail(new DriverError({ message: "close failed" })),
          }),
          options,
        ),
      ),
    );
    expect(Exit.isSuccess(failing)).toBe(true);
    const hanging = await runEffectPromiseExit(
      Effect.scoped(
        Spana.scopedAppSession(
          Effect.succeed({ driver: fakeDriver().driver, close: Effect.never }),
          options,
        ),
      ),
    );
    expect(Exit.isSuccess(hanging)).toBe(true);
  });

  test("isolated contexts fail explicitly where the driver has none", async () => {
    const { driver } = fakeDriver();
    const error = await run(Effect.flip(Effect.scoped(Spana.isolatedContext())), driver);
    expect(error.message).toContain("not supported on web");
  });

  test("rejects an invalid concurrency bound", async () => {
    const { driver } = fakeDriver();
    const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
    for (const bad of invalid) {
      expect(() => Spana.flow("bad", { maxConcurrentActions: bad }, Effect.void)).toThrow(
        RangeError,
      );
    }
    const exits = await Promise.all(
      invalid.map((bad) =>
        runEffectPromiseExit(
          Spana.makeAppSession(driver, {
            appId: "x",
            platform: "web",
            coordinator,
            maxConcurrentActions: bad,
          }),
        ),
      ),
    );
    for (const exit of exits) {
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    }
  });
});

function flowContext(driver: RawDriverService, signal?: AbortSignal): FlowContext {
  const ctx: FlowContext = {
    app: createPromiseApp(driver, "https://app.test", coordinator),
    expect: createPromiseExpect(driver, coordinator),
    platform: "web",
    sessions: { open: () => Promise.reject(new Error("unused")) },
    workerIndex: 2,
    parallelIndex: 1,
    skip: skipFlowUnused,
    ...ifDefined(signal, (value) => ({ signal: value })),
  };
  registerNativeFlowRuntime(ctx, {
    driver,
    appId: "https://app.test",
    platform: "web",
    coordinatorConfig: coordinator,
    flowBaseUrl: "https://base.test/app/",
  });
  return ctx;
}

describe("spana-test/effect flow", () => {
  class Greeter extends Context.Service<Greeter, { readonly target: Spana.Locator }>()(
    "test/Greeter",
  ) {}

  test("provides the session, flow info and injected services", async () => {
    const { driver, events } = fakeDriver();
    let info: Spana.FlowInfoShape | undefined;
    const definition = Spana.flow(
      "native",
      { tags: ["smoke"] },
      Effect.gen(function* () {
        info = yield* Spana.FlowInfo;
        yield* Spana.navigate("next");
        const greeter = yield* Greeter;
        yield* greeter.target.tap();
      }).pipe(Effect.provideService(Greeter, { target: Spana.locator({ testID: "login" }) })),
    );
    expect(definition.config.tags).toEqual(["smoke"]);
    await definition.fn(flowContext(driver));
    expect(events).toEqual(["open:https://base.test/app/next", "tap:25,40"]);
    expect(info?.workerIndex).toBe(2);
  });

  test("aborting the flow signal interrupts the body and runs its finalizers", async () => {
    const { driver } = fakeDriver();
    const controller = new AbortController();
    let finalized = false;
    const definition = Spana.flow(
      "aborted",
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => (finalized = true)));
        return yield* Effect.never;
      }),
    );
    const running = settle(definition.fn(flowContext(driver, controller.signal)));
    setTimeout(() => controller.abort(new Error("timeout")), 20);
    expect(await running).toBeDefined();
    expect(finalized).toBe(true);
  });

  test("skipFlow reports a runtime skip and a missing runner context is explicit", async () => {
    const { driver } = fakeDriver();
    expect(
      await settle(Spana.flow("skipped", Spana.skipFlow("later")).fn(flowContext(driver))),
    ).toBeInstanceOf(FlowSkippedError);
    const ctx = flowContext(driver);
    const bare = await settle(Spana.flow("bare", Effect.void).fn({ ...ctx }));
    expect(String(bare)).toContain("flow runner");
  });
});

const engineConfig = (outputDir: string): EngineConfig => ({
  appId: "https://app.test",
  platform: "web",
  coordinatorConfig: coordinator,
  autoLaunch: false,
  flowTimeout: 40,
  artifactConfig: {
    outputDir,
    captureOnFailure: false,
    captureOnSuccess: false,
    captureSteps: false,
  },
});

describe("flow runner timeout with Effect bodies", () => {
  test("waits for the interrupted body's finalizers before reporting, then runs the next flow", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "spana-effect-timeout-"));
    try {
      const { driver, events } = fakeDriver();
      const order: string[] = [];
      const slow = Spana.flow(
        "slow",
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sleep(Duration.millis(60)).pipe(
              Effect.andThen(Effect.sync(() => order.push("finalized"))),
            ),
          );
          yield* Spana.tap({ testID: "login" });
          return yield* Effect.never;
        }),
      );
      const result = await executeFlow(slow, driver, engineConfig(outputDir));
      order.push("reported");
      expect(result.status).toBe("failed");
      expect(result.error?.message).toContain("timed out after 40ms");
      expect(order).toEqual(["finalized", "reported"]);
      expect(result.steps?.map((step) => [step.command, step.status])).toEqual([["tap", "passed"]]);

      const next = await executeFlow(
        Spana.flow("next", Spana.tap({ testID: "login" })),
        driver,
        engineConfig(outputDir),
      );
      expect(next.status).toBe("passed");
      expect(events).toEqual(["tap:25,40", "tap:25,40"]);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  test("still abandons an uncooperative Promise body at the timeout", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "spana-effect-timeout-"));
    try {
      const { driver } = fakeDriver();
      const result = await executeFlow(
        { name: "promise", config: {}, fn: () => new Promise<void>(() => undefined) },
        driver,
        engineConfig(outputDir),
      );
      expect(result.error?.message).toContain("timed out after 40ms");
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });
});

describe("shared waitForFunction polling", () => {
  test("adaptive fast probes use the Effect clock and rerun lazily", async () => {
    const seen: number[] = [];
    const value = await runWithTestClock(
      Effect.gen(function* () {
        const waiting = waitForTruthy(
          () =>
            Effect.gen(function* () {
              seen.push(yield* Clock.currentTimeMillis);
              return seen.length === 4 ? "ready" : "";
            }),
          { timeout: 500 },
        );
        expect(seen).toHaveLength(0);
        const fiber = yield* Effect.forkChild(waiting);
        yield* TestClock.adjust(100);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(value).toBe("ready");
    expect(seen).toEqual([0, 25, 50, 75]);
  });

  test("adaptive long waits bound extra startup probes and do not accumulate evaluation drift", async () => {
    const seen: number[] = [];
    const value = await runWithTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          waitForTruthy(
            () =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                seen.push(now);
                yield* Effect.sleep(Duration.millis(5));
                return now >= 750 ? "long-ready" : "";
              }),
            { timeout: 1000 },
          ),
        );
        yield* TestClock.adjust(900);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(value).toBe("long-ready");
    expect(seen).toEqual([0, 25, 50, 75, 100, 200, 300, 400, 500, 600, 700, 800]);
  });

  test("an explicit fixed interval is unchanged and never overlaps async evaluations", async () => {
    const seen: number[] = [];
    const value = await runWithTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          waitForTruthy(
            () =>
              Effect.gen(function* () {
                seen.push(yield* Clock.currentTimeMillis);
                yield* Effect.sleep(Duration.millis(5));
                return seen.length === 3 ? 42 : 0;
              }),
            { timeout: 500, pollInterval: 10 },
          ),
        );
        yield* TestClock.adjust(100);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(value).toBe(42);
    expect(seen).toEqual([0, 15, 30]);
  });

  test("retries navigation failures and preserves timeout causes; other failures are immediate", async () => {
    const navigation = new DriverError({ message: "Execution context was destroyed" });
    const original = new DriverError({
      message: "predicate exploded",
      cause: new Error("original"),
    });
    const errors = await runWithTestClock(
      Effect.gen(function* () {
        let calls = 0;
        const transient = yield* Effect.forkChild(
          Effect.flip(
            waitForTruthy(
              () => {
                calls += 1;
                return Effect.fail(navigation);
              },
              { timeout: 60 },
            ),
          ),
        );
        yield* TestClock.adjust(60);
        const timedOut = yield* Fiber.join(transient);
        const failure = yield* Effect.flip(waitForTruthy(() => Effect.fail(original)));
        let attempts = 0;
        const success = yield* Effect.forkChild(
          waitForTruthy(() =>
            ++attempts === 1 ? Effect.fail(navigation) : Effect.succeed("recovered"),
          ),
        );
        yield* TestClock.adjust(25);
        return { timedOut, failure, calls, value: yield* Fiber.join(success) };
      }),
    );
    expect(errors.timedOut.cause).toBe(navigation);
    expect(errors.timedOut.message).toContain("timed out after 60ms");
    expect(errors.failure).toBe(original);
    expect(errors.calls).toBe(3);
    expect(errors.value).toBe("recovered");
  });

  test("bounds a hanging evaluation and interruption stops future probes", async () => {
    let calls = 0;
    await runWithTestClock(
      Effect.gen(function* () {
        const hang = yield* Effect.forkChild(
          Effect.flip(waitForTruthy(() => Effect.never, { timeout: 50 })),
        );
        yield* TestClock.adjust(50);
        expect((yield* Fiber.join(hang)).message).toContain("timed out after 50ms");
        const started = yield* Deferred.make<void>();
        const pending = yield* Effect.forkChild(
          waitForTruthy(
            () =>
              Effect.gen(function* () {
                calls += 1;
                yield* Deferred.succeed(started, undefined);
                return false;
              }),
            { timeout: 1000 },
          ),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(pending);
        yield* TestClock.adjust(1000);
      }),
    );
    expect(calls).toBe(1);
  });

  test("invalid timings fail lazily, and zero timeout performs no evaluation", async () => {
    let calls = 0;
    const evaluate = () => Effect.sync(() => ++calls);
    const errors = await runEffectPromise(
      Effect.all([
        Effect.flip(waitForTruthy(evaluate, { timeout: 0 })),
        Effect.flip(waitForTruthy(evaluate, { timeout: NaN })),
        Effect.flip(waitForTruthy(evaluate, { pollInterval: 0 })),
      ]),
    );
    expect(calls).toBe(0);
    expect(errors.every((error) => Schema.is(DriverError)(error))).toBe(true);
  });

  test("Promise and native APIs share truthy-value, argument and report semantics", async () => {
    const args: unknown[][] = [];
    const { driver } = fakeDriver({
      extra: {
        evaluate: <T>(
          _script: string | ((...args: never[]) => T),
          ...passed: unknown[]
        ): Effect.Effect<T, DriverError> =>
          Effect.suspend(() => {
            args.push(passed);
            return Schema.decodeUnknownEffect(Schema.declare((_input): _input is T => true))({
              ready: true,
            });
          }).pipe(Effect.mapError((cause) => new DriverError({ message: String(cause) }))),
      },
    });
    const app = createPromiseApp(driver, "https://app.test", coordinator);
    const a = await app.waitForFunction<{ ready: boolean }>("expression", { input: 1 });
    const b = await run(Spana.waitForFunction("expression", { input: 1 }), driver);
    expect(a).toEqual({ ready: true });
    expect(b).toEqual(a);
    expect(args).toEqual([[{ input: 1 }], [{ input: 1 }]]);
  });
});
