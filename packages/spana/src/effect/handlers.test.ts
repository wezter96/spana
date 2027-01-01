import { describe, expect, test } from "bun:test";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Predicate,
  References,
  Schema,
  Scope,
  Tracer,
} from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import { FlowSkippedError, type FlowContext } from "../api/flow.js";
import { registerNativeFlowRuntime } from "../api/native-runtime.js";
import { resolveArtifactConfig } from "../core/artifacts.js";
import { createStepRecorder } from "../core/step-recorder.js";
import type {
  BrowserDialogHandler,
  BrowserDialogInfo,
  BrowserResponseInfo,
  BrowserRoute,
  BrowserRouteHandler,
  BrowserRouteMatcher,
  RawDriverService,
} from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { Element } from "../schemas/element.js";
import * as Spana from "./index.js";
import { runEffectPromise, runEffectPromiseExit } from "./runtime.js";

const parse = (raw: string): Element => uncheckedCast<Element>(JSON.parse(raw));
const page: Element = {
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  visible: true,
  children: [
    {
      id: "login",
      text: "Log in",
      bounds: { x: 10, y: 20, width: 30, height: 40 },
      visible: true,
      clickable: true,
      children: [],
    },
  ],
};
const coordinator = { parse, defaults: { timeout: 60, pollInterval: 10 } };

interface RequestSpec {
  readonly method?: string;
  readonly requestThrows?: boolean;
  readonly response?: BrowserResponseInfo;
}

const routeMatcherKey = (m: BrowserRouteMatcher) => (typeof m === "string" ? m : m.source);
const noopDialogHandler = () => Effect.void;

function skip(reason?: string): never;
function skip(condition: boolean, reason?: string): void;
function skip(): void {
  throw new FlowSkippedError("unused");
}

function flowContext(driver: RawDriverService): FlowContext {
  const ctx: FlowContext = {
    app: createPromiseApp(driver, "https://app.test", coordinator),
    expect: createPromiseExpect(driver, coordinator),
    platform: "web",
    sessions: { open: () => Promise.reject(new Error("unused")) },
    workerIndex: 0,
    parallelIndex: 0,
    skip,
  };
  registerNativeFlowRuntime(ctx, {
    driver,
    appId: "https://app.test",
    platform: "web",
    coordinatorConfig: coordinator,
  });
  return ctx;
}

/**
 * A web driver fake with the route and dialog contract of the real drivers: an event is resolved
 * once; an event the handler leaves unresolved is resolved by the driver's fallback afterwards
 * (route: continue, dialog: dismiss).
 */
function handlerDriver(options: { failRouteAt?: number; mutateThenFail?: boolean } = {}) {
  const events: string[] = [];
  const routes: { matcher: BrowserRouteMatcher; handler: BrowserRouteHandler }[] = [];
  const dialogSets: string[] = [];
  let dialogHandler: BrowserDialogHandler | null = null;
  const everRegistered: BrowserRouteHandler[] = [];
  let routeCalls = 0;
  let requestReads = 0;

  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(JSON.stringify(page)),
    tapAtCoordinate: (x, y) => Effect.sync(() => void events.push(`tap:${x},${y}`)),
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1])),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "fake",
      name: "Fake",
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
    evaluate: () => Effect.sync(() => uncheckedCast({ count: "three" })),
    route: (matcher, handler) =>
      Effect.suspend(() => {
        routeCalls += 1;
        everRegistered.push(handler);
        events.push(`route:${routeMatcherKey(matcher)}`);
        if (routeCalls === options.failRouteAt) {
          if (options.mutateThenFail) routes.push({ matcher, handler });
          return Effect.fail(new DriverError({ message: "route apply failed" }));
        }
        routes.push({ matcher, handler });
        return Effect.void;
      }),
    unroute: (matcher, handler) =>
      Effect.sync(() => {
        events.push(`unroute:${routeMatcherKey(matcher)}:${handler ? "exact" : "all"}`);
        for (let i = routes.length - 1; i >= 0; i--) {
          const entry = routes[i];
          if (
            entry &&
            routeMatcherKey(entry.matcher) === routeMatcherKey(matcher) &&
            (!handler || entry.handler === handler)
          ) {
            routes.splice(i, 1);
          }
        }
      }),
    setDialogHandler: (handler) =>
      Effect.sync(() => {
        dialogHandler = handler;
        dialogSets.push(handler ? "handler" : "null");
      }),
  };

  /** Send one request through the most recently registered route for `matcher`. */
  async function request(matcher: string, spec: RequestSpec = {}): Promise<string[]> {
    const resolved: string[] = [];
    const entry = routes.findLast((r) => routeMatcherKey(r.matcher) === matcher);
    if (!entry) return ["network"];
    const state = { handled: false };
    const once = (what: string) => async () => {
      if (state.handled) return;
      state.handled = true;
      resolved.push(what);
    };
    const browserRoute: BrowserRoute = {
      request: () => {
        requestReads += 1;
        if (spec.requestThrows) throw new Error("request detached");
        return {
          url: `https://app.test/${matcher}`,
          method: spec.method ?? "GET",
          headers: { accept: "application/json" },
          resourceType: "fetch",
          postData: () => '{"q":1}',
          postDataJSON: () => null,
        };
      },
      continue: once("continue"),
      fallback: once("fallback"),
      abort: once("abort"),
      fulfill: async (response) => {
        if (state.handled) return;
        state.handled = true;
        resolved.push(`fulfill:${response.status ?? 200}:${response.body ?? ""}`);
      },
      fetch: async () =>
        spec.response ?? {
          url: "https://app.test/real",
          status: 200,
          statusText: "OK",
          headers: {},
          body: async () => '{"n":1}',
        },
    };
    try {
      await entry.handler(browserRoute);
    } finally {
      if (!state.handled) {
        state.handled = true;
        resolved.push("continue(fallback)");
      }
    }
    return resolved;
  }

  async function dialog(type: BrowserDialogInfo["type"] = "confirm"): Promise<string[]> {
    const resolved: string[] = [];
    const handler = dialogHandler;
    if (!handler) return ["default"];
    const state = { handled: false };
    await handler({
      type,
      message: "Sure?",
      defaultValue: "",
      accept: async (text) => {
        if (state.handled) return;
        state.handled = true;
        resolved.push(`accept:${text ?? ""}`);
      },
      dismiss: async () => {
        if (state.handled) return;
        state.handled = true;
        resolved.push("dismiss");
      },
    });
    if (!state.handled) resolved.push("dismiss(fallback)");
    return resolved;
  }

  return {
    driver,
    events,
    dialogSets,
    request,
    dialog,
    routeCount: () => routes.length,
    lastRegistered: () => everRegistered.at(-1),
    requestReads: () => requestReads,
  };
}

const sessionOptions = { appId: "https://app.test", platform: "web" as const, coordinator };

const withDriver =
  (driver: RawDriverService, extra: Partial<Spana.AppSessionOptions> = {}) =>
  <A, E>(effect: Effect.Effect<A, E, Spana.AppSession>): Effect.Effect<A, E> =>
    Effect.provideServiceEffect(
      effect,
      Spana.AppSession,
      Spana.makeAppSession(driver, { ...sessionOptions, ...extra }),
    );

const run = <A, E>(effect: Effect.Effect<A, E, Spana.AppSession>, driver: RawDriverService) =>
  runEffectPromise(withDriver(driver)(effect));

const send = (fake: ReturnType<typeof handlerDriver>, matcher: string, spec?: RequestSpec) =>
  Effect.promise(() => fake.request(matcher, spec));

class Fixtures extends Context.Service<Fixtures, { readonly body: string }>()("test/Fixtures") {}

describe("spana-test/effect route handlers", () => {
  test("handlers see injected services, use the request methods and are removed exactly", async () => {
    const fake = handlerDriver();
    const seen: string[] = [];
    const resolved = await run(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Spana.route("api/*", (req) =>
            Effect.gen(function* () {
              const fixtures = yield* Fixtures;
              const res = yield* req.fetch();
              seen.push(req.request.method, String(req.request.postData()), yield* res.text);
              seen.push(JSON.stringify(yield* res.json));
              yield* req.fulfill({ status: 201, body: fixtures.body });
            }),
          );
          return yield* send(fake, "api/*", { method: "POST" });
        }),
      ).pipe(Effect.provideService(Fixtures, { body: "mocked" })),
      fake.driver,
    );
    expect(resolved).toEqual(["fulfill:201:mocked"]);
    expect(seen).toEqual(["POST", '{"q":1}', '{"n":1}', '{"n":1}']);
    expect(fake.events).toEqual(["route:api/*", "unroute:api/*:exact"]);
    expect(fake.routeCount()).toBe(0);
  });

  test("response methods keep their receiver", async () => {
    const fake = handlerDriver();
    class Res implements BrowserResponseInfo {
      url = "https://app.test/x";
      status = 200;
      statusText = "OK";
      headers = {};
      private readonly payload = '{"ok":true}';
      async body(this: Res) {
        return this.payload;
      }
    }
    const texts: unknown[] = [];
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Spana.route("x", (req) =>
            Effect.gen(function* () {
              const res = yield* req.fetch();
              texts.push(yield* res.text, yield* res.json);
            }),
          );
          yield* send(fake, "x", { response: new Res() });
        }),
      ),
      fake.driver,
    );
    expect(texts).toEqual(['{"ok":true}', { ok: true }]);
  });

  test("regex matchers use their exact stringification in reported failures", async () => {
    const fake = handlerDriver();
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route(/api/, () => Effect.fail("regex boom"));
          yield* send(fake, "api");
          return yield* Effect.flip(registration.failures);
        }),
      ),
      fake.driver,
    );

    expect(outcome.matcher).toBe("/api/");
    expect(outcome.message).toBe("Route handler for /api/ failed: regex boom");
  });

  test("missing response body methods fail explicitly", async () => {
    const fake = handlerDriver();
    const seen: string[] = [];
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Spana.route("api", (req) =>
            Effect.gen(function* () {
              const response = yield* req.fetch();
              const textMessage = yield* Effect.match(response.text, {
                onFailure: (error) => error.message,
                onSuccess: () => "unexpected text success",
              });
              const jsonMessage = yield* Effect.match(response.json, {
                onFailure: (error) => error.message,
                onSuccess: () => "unexpected json success",
              });
              seen.push(textMessage, jsonMessage);
              yield* req.continue();
            }),
          );
          yield* send(fake, "api", {
            response: {
              url: "https://app.test/empty",
              status: 204,
              statusText: "No Content",
              headers: {},
            },
          });
        }),
      ),
      fake.driver,
    );

    expect(seen).toEqual(["Response body unavailable", "Response body unavailable"]);
  });

  test("route requires both registration and removal support", async () => {
    const fake = handlerDriver();
    const { unroute: _unroute, ...withoutRemoval } = fake.driver;
    const missingRemoval = await run(
      Effect.flip(Effect.scoped(Spana.route("x", () => Effect.void))),
      withoutRemoval,
    );
    expect(missingRemoval.message).toBe(
      "route() is not supported on web with the current driver (web only)",
    );

    const { route: _route, ...withoutRegistration } = fake.driver;
    const missingRegistration = await run(
      Effect.flip(Effect.scoped(Spana.route("x", () => Effect.void))),
      withoutRegistration,
    );
    expect(missingRegistration.message).toBe(
      "route() is not supported on web with the current driver (web only)",
    );
  });

  test("typed failures, throws, defects and rejections resolve the request and report the cause", async () => {
    const original = new Error("boom");
    const handlers: ((req: Spana.RouteRequest) => Effect.Effect<void, unknown>)[] = [
      () => Effect.fail(original),
      () => {
        throw original;
      },
      () => Effect.die(original),
      () => Effect.promise(() => Promise.reject(original)),
    ];
    await Promise.all(
      handlers.map(async (handler) => {
        const fake = handlerDriver();
        const outcome = await run(
          Effect.scoped(
            Effect.gen(function* () {
              const registration = yield* Spana.route("api", handler);
              const resolved = yield* send(fake, "api", { method: "POST" });
              const error = yield* Effect.flip(registration.failures);
              return { resolved, error };
            }),
          ),
          fake.driver,
        );
        expect(outcome.resolved).toEqual(["continue(fallback)"]);
        expect(outcome.error).toBeInstanceOf(Spana.RouteHandlerError);
        expect(outcome.error.method).toBe("POST");
        expect(outcome.error.matcher).toBe("api");
        expect(outcome.error.message).toBe("Route handler for api failed: boom");
        expect(outcome.error.cause).toBe(original);
      }),
    );
  });

  test("a resolved request is not rolled back when the handler fails afterwards", async () => {
    const fake = handlerDriver();
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route("api", (req) =>
            Effect.andThen(req.fulfill({ status: 200, body: "ok" }), Effect.fail("after")),
          );
          const resolved = yield* send(fake, "api");
          return { resolved, error: yield* Effect.flip(registration.failures) };
        }),
      ),
      fake.driver,
    );
    expect(outcome.resolved).toEqual(["fulfill:200:ok"]);
    expect(outcome.error.message).toBe("Route handler for api failed: after");
  });

  test("a throwing request() getter fails promptly, once, with method unknown", async () => {
    const fake = handlerDriver();
    let ran = false;
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route("api", () => Effect.sync(() => (ran = true)));
          const resolved = yield* send(fake, "api", { requestThrows: true });
          return { resolved, error: yield* Effect.flip(registration.failures) };
        }),
      ),
      fake.driver,
    );
    expect(ran).toBe(false);
    expect(outcome.resolved).toEqual(["continue(fallback)"]);
    expect(outcome.error.method).toBe("unknown");
    expect(outcome.error.message).toBe(
      "Route handler for api failed: request() failed: request detached",
    );
    expect(fake.requestReads()).toBe(1);
  });

  test("timeouts are reported; closing the scope interrupts runs without failing", async () => {
    const fake = handlerDriver();
    const timedOut = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route("slow", () => Effect.never, { timeoutMs: 20 });
          const resolved = yield* send(fake, "slow");
          return { resolved, error: yield* Effect.flip(registration.failures) };
        }),
      ),
      fake.driver,
    );
    expect(timedOut.resolved).toEqual(["continue(fallback)"]);
    expect(timedOut.error.message).toBe("Route handler for slow timed out after 20ms");
    expect(timedOut.error.cause).toBeUndefined();

    const closing = handlerDriver();
    let finalized = false;
    let lateRuns = 0;
    let leaked: BrowserRouteHandler | undefined;
    const result = await run(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const registration = yield* Scope.provide(scope)(
          Spana.route("hang", () =>
            Effect.suspend(() => {
              lateRuns += 1;
              return Effect.never;
            }).pipe(Effect.ensuring(Effect.sync(() => (finalized = true)))),
          ),
        );
        const pending = closing.request("hang");
        yield* Effect.sleep(Duration.millis(5));
        // Keep the raw callback, as a driver racing the removal could.
        leaked = closing.lastRegistered();
        yield* Scope.close(scope, Exit.void);
        const resolved = yield* Effect.promise(() => pending);
        const failures = yield* Effect.exit(registration.failures);
        return { resolved, failures };
      }),
      closing.driver,
    );
    expect(result.resolved).toEqual(["continue(fallback)"]);
    expect(Exit.isSuccess(result.failures)).toBe(true);
    expect(finalized).toBe(true);
    expect(closing.events).toEqual(["route:hang", "unroute:hang:exact"]);
    // A late event after close returns at once (the driver then falls back) without a run.
    await leaked?.({
      request: () => ({
        url: "",
        method: "GET",
        headers: {},
        postData: () => null,
        postDataJSON: () => null,
      }),
      continue: async () => undefined,
      fallback: async () => undefined,
      abort: async () => undefined,
      fulfill: async () => undefined,
      fetch: async () => ({ url: "", status: 200, statusText: "", headers: {} }),
    });
    expect(leaked).toBeDefined();
    expect(lateRuns).toBe(1);
  });

  test("a timeout waits for an uninterruptible region, then falls back", async () => {
    const fake = handlerDriver();
    let regionDone = false;
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route(
            "api",
            (req) =>
              Effect.andThen(
                Effect.uninterruptible(
                  Effect.andThen(
                    Effect.sleep(Duration.millis(50)),
                    Effect.sync(() => (regionDone = true)),
                  ),
                ),
                req.continue(),
              ),
            { timeoutMs: 10 },
          );
          const started = Date.now();
          const resolved = yield* send(fake, "api");
          const elapsed = Date.now() - started;
          return { resolved, elapsed, error: yield* Effect.flip(registration.failures) };
        }),
      ),
      fake.driver,
    );
    expect(regionDone).toBe(true);
    expect(outcome.elapsed).toBeGreaterThanOrEqual(45);
    expect(outcome.resolved).toEqual(["continue(fallback)"]);
    expect(outcome.error.message).toBe("Route handler for api timed out after 10ms");
  });

  test("queued time counts toward the timeout (concurrency 1)", async () => {
    const fake = handlerDriver();
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route(
            "api",
            (req) => Effect.andThen(Effect.sleep(Duration.millis(40)), req.continue()),
            { concurrency: 1, timeoutMs: 60 },
          );
          const both = yield* Effect.all([send(fake, "api"), send(fake, "api")], {
            concurrency: 2,
          });
          return { both, error: yield* Effect.flip(registration.failures) };
        }),
      ),
      fake.driver,
    );
    // The first runs for 40ms; the second waits 40ms for the slot, then exceeds 60ms in total.
    expect(outcome.both).toEqual([["continue"], ["continue(fallback)"]]);
    expect(outcome.error.message).toBe("Route handler for api timed out after 60ms");
  });

  test("bounds active runs; invalid options are defects", async () => {
    const fake = handlerDriver();
    let active = 0;
    let max = 0;
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Spana.route(
            "api",
            () =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  active += 1;
                  max = Math.max(max, active);
                }),
                () => Effect.sleep(Duration.millis(10)),
                () => Effect.sync(() => (active -= 1)),
              ),
            { concurrency: 2 },
          );
          yield* Effect.all(
            Array.from({ length: 5 }, () => send(fake, "api")),
            { concurrency: "unbounded" },
          );
        }),
      ),
      fake.driver,
    );
    expect(max).toBe(2);
    await Promise.all(
      [
        { options: { concurrency: 0 }, expected: "concurrency must be a positive integer, got 0" },
        {
          options: { concurrency: -1 },
          expected: "concurrency must be a positive integer, got -1",
        },
        {
          options: { concurrency: 1.5 },
          expected: "concurrency must be a positive integer, got 1.5",
        },
        {
          options: { concurrency: Number.MAX_SAFE_INTEGER + 1 },
          expected: "concurrency must be a positive integer, got 9007199254740992",
        },
        {
          options: { timeoutMs: 0 },
          expected: "timeoutMs must be a positive finite number, got 0",
        },
        {
          options: { timeoutMs: -1 },
          expected: "timeoutMs must be a positive finite number, got -1",
        },
        {
          options: { timeoutMs: Number.NaN },
          expected: "timeoutMs must be a positive finite number, got NaN",
        },
        {
          options: { timeoutMs: Infinity },
          expected: "timeoutMs must be a positive finite number, got Infinity",
        },
      ].map(async ({ options, expected }) => {
        const exit = await runEffectPromiseExit(
          withDriver(fake.driver)(Effect.scoped(Spana.route("api", () => Effect.void, options))),
        );
        expect(Exit.isFailure(exit) && String(exit.cause)).toContain(expected);
      }),
    );
  });

  test("route method rejections are wrapped with the failing command and original cause", async () => {
    const fake = handlerDriver();
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route("api", (req) => req.continue());
          const raw = fake.lastRegistered();
          if (!raw) return yield* Effect.die(new Error("route was not registered"));
          yield* Effect.promise(async () => {
            await raw({
              request: () => ({
                url: "https://app.test/api",
                method: "POST",
                headers: {},
                resourceType: "fetch",
                postData: () => null,
                postDataJSON: () => null,
              }),
              continue: () => Promise.reject("raw string failure"),
              fallback: async () => undefined,
              abort: async () => undefined,
              fulfill: async () => undefined,
              fetch: async () => ({
                url: "https://app.test/api",
                status: 500,
                statusText: "error",
                headers: {},
              }),
            });
          });
          return yield* Effect.flip(registration.failures);
        }),
      ),
      fake.driver,
    );

    expect(outcome.message).toBe(
      "Route handler for api failed: route.continue failed: raw string failure",
    );
    expect(outcome.method).toBe("POST");
    expect(outcome.cause).toBeInstanceOf(DriverError);
    expect(uncheckedCast<{ message: string; cause: unknown }>(outcome.cause).cause).toBe(
      "raw string failure",
    );
  });

  test("a failed registration removes only what it added and keeps the original error", async () => {
    const fake = handlerDriver({ failRouteAt: 2, mutateThenFail: true });
    const error = await run(
      Effect.flip(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Spana.route("a", () => Effect.void);
            yield* Spana.route("b", () => Effect.void);
          }),
        ),
      ),
      fake.driver,
    );
    expect(error.message).toBe("route apply failed");
    expect(fake.events).toEqual(["route:a", "route:b", "unroute:b:exact", "unroute:a:exact"]);
    expect(fake.routeCount()).toBe(0);
  });

  test("native operations fail fast inside a handler", async () => {
    const fake = handlerDriver();
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.route("api", () => Spana.tap({ testID: "login" }));
          yield* send(fake, "api");
          return yield* Effect.flip(registration.failures);
        }),
      ),
      fake.driver,
    );
    expect(outcome.message).toContain("tap cannot run inside a route or dialog handler");
    expect(fake.events.some((e) => e.startsWith("tap:"))).toBe(false);
  });

  test("unsupported drivers fail with a DriverError naming the platform", async () => {
    const {
      route: _route,
      unroute: _unroute,
      setDialogHandler: _set,
      ...bare
    } = handlerDriver().driver;
    const routeError = await run(
      Effect.flip(Effect.scoped(Spana.route("x", () => Effect.void))),
      bare,
    );
    expect(routeError.message).toBe(
      "route() is not supported on web with the current driver (web only)",
    );
    const dialogError = await run(
      Effect.flip(Effect.scoped(Spana.onDialog(() => Effect.void))),
      bare,
    );
    expect(dialogError.message).toContain("onDialog() is not supported");
  });

  test("registrations are report steps and handler runs are traced", async () => {
    const fake = handlerDriver();
    const recorder = createStepRecorder(
      fake.driver,
      resolveArtifactConfig({ captureSteps: false, screenshot: false }),
      "flow",
      "web",
    );
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    await runEffectPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Spana.route("api", (req) => req.continue());
          yield* Spana.onDialog((d) => d.dismiss);
          yield* send(fake, "api");
          yield* Effect.promise(() => fake.dialog());
        }),
      ).pipe(withDriver(fake.driver, { recorder }), Effect.provideService(Tracer.Tracer, tracer)),
    );
    expect(recorder.getSteps().map((s) => [s.command, s.status, s.selector])).toEqual([
      ["route", "passed", { matcher: "api" }],
      ["onDialog", "passed", undefined],
    ]);
    const handlerSpans = spans.filter((s) => s.attributes.get("spana.service") === "Handler");
    expect(handlerSpans.map((s) => s.name).toSorted()).toEqual(["Spana.onDialog", "Spana.route"]);
  });
});

describe("spana-test/effect dialog handlers", () => {
  test("one scoped dialog handler per session; the slot is freed on close", async () => {
    const fake = handlerDriver();
    const outcome = await run(
      Effect.gen(function* () {
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Spana.onDialog((d) => d.accept("yes"));
            const resolved = yield* Effect.promise(() => fake.dialog("prompt"));
            const second = yield* Effect.flip(Spana.onDialog(() => Effect.void));
            return { resolved, second: second.message };
          }),
        );
        const reused = yield* Effect.scoped(
          Effect.andThen(
            Spana.onDialog(() => Effect.void),
            Effect.succeed("ok"),
          ),
        );
        return { ...first, reused };
      }),
      fake.driver,
    );
    expect(outcome.resolved).toEqual(["accept:yes"]);
    expect(outcome.second).toBe("onDialog(): this session already has a scoped dialog handler");
    expect(outcome.reused).toBe("ok");
    expect(fake.dialogSets).toEqual(["handler", "null", "handler", "null"]);
  });

  test("concurrent first registrations claim the dialog slot exactly once", async () => {
    const fake = handlerDriver();
    const outcomes = await run(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const attempts = Array.from({ length: 2 }, () =>
          Effect.exit(Scope.provide(scope)(Spana.onDialog(noopDialogHandler))),
        );
        const exits = yield* Effect.all(attempts, { concurrency: 2 });
        yield* Scope.close(scope, Exit.void);
        return exits;
      }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
      fake.driver,
    );

    expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1);
    const failures = outcomes.filter(Exit.isFailure);
    expect(failures).toHaveLength(1);
    expect(String(failures[0]?.cause)).toContain(
      "onDialog(): this session already has a scoped dialog handler",
    );
    expect(fake.dialogSets).toEqual(["handler", "null"]);
  });

  test("a failed dialog registration resets the handler and frees the slot", async () => {
    const fake = handlerDriver();
    const baseSetDialogHandler = fake.driver.setDialogHandler;
    if (!baseSetDialogHandler) throw new Error("expected setDialogHandler");
    let sets = 0;
    const failing: RawDriverService = {
      ...fake.driver,
      setDialogHandler: (handler) =>
        Effect.suspend(() => {
          sets += 1;
          return sets === 1
            ? Effect.fail(new DriverError({ message: "set failed" }))
            : baseSetDialogHandler(handler);
        }),
    };
    const error = await run(Effect.flip(Effect.scoped(Spana.onDialog(() => Effect.void))), failing);
    expect(error.message).toBe("set failed");
    expect(fake.dialogSets).toEqual(["null"]);
    await run(Effect.scoped(Spana.onDialog(() => Effect.void)), failing);
    expect(fake.dialogSets).toEqual(["null", "handler", "null"]);
  });

  test("the slot stays held until a pending reset settles, so it cannot clobber a newer handler", async () => {
    const fake = handlerDriver();
    const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
    let current: BrowserDialogHandler | null = null;
    let gated = true;
    const slow: RawDriverService = {
      ...fake.driver,
      setDialogHandler: (handler) =>
        Effect.andThen(
          handler === null && gated ? Effect.promise(() => gate) : Effect.void,
          Effect.sync(() => {
            current = handler;
            fake.dialogSets.push(handler ? "handler" : "null");
          }),
        ),
    };
    const outcome = await run(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        yield* Scope.provide(scope)(Spana.onDialog(() => Effect.void));
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* Effect.sleep(Duration.millis(5));
        const whilePending = yield* Effect.flip(Effect.scoped(Spana.onDialog(noopDialogHandler)));
        gated = false;
        openGate();
        yield* Fiber.join(closing);
        const after = yield* Effect.scoped(
          Effect.andThen(
            Spana.onDialog(noopDialogHandler),
            Effect.sync(() => current !== null),
          ),
        );
        return { whilePending: whilePending.message, after };
      }),
      slow,
    );
    expect(outcome.whilePending).toBe(
      "onDialog(): this session already has a scoped dialog handler",
    );
    expect(outcome.after).toBe(true);
    expect(fake.dialogSets).toEqual(["handler", "null", "handler", "null"]);
  });

  test("interrupting a registration at any point never strands the slot", async () => {
    const fake = handlerDriver();
    let current: BrowserDialogHandler | null = null;
    const tracking: RawDriverService = {
      ...fake.driver,
      setDialogHandler: (handler) => Effect.sync(() => void (current = handler)),
    };
    const outcomes = await run(
      Effect.forEach(
        Array.from({ length: 60 }, (_, i) => i),
        (yields) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              Effect.scoped(
                Effect.andThen(
                  Spana.onDialog(() => Effect.void),
                  Effect.never,
                ),
              ),
            );
            yield* Effect.forEach(Array.from({ length: yields }), () => Effect.yieldNow);
            yield* Fiber.interrupt(fiber);
            const stranded = current !== null;
            const reusable = yield* Effect.exit(Effect.scoped(Spana.onDialog(() => Effect.void)));
            return !stranded && Exit.isSuccess(reusable) && current === null;
          }),
        { concurrency: 1 },
      ).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
      tracking,
    );
    expect(outcomes.every(Boolean)).toBe(true);
  });

  test("a failed reset leaves the slot stuck instead of racing a late null", async () => {
    const fake = handlerDriver();
    const baseSetDialogHandler = fake.driver.setDialogHandler;
    if (!baseSetDialogHandler) throw new Error("expected setDialogHandler");
    const failingReset: RawDriverService = {
      ...fake.driver,
      setDialogHandler: (handler) =>
        handler === null
          ? Effect.fail(new DriverError({ message: "reset failed" }))
          : baseSetDialogHandler(handler),
    };
    await run(Effect.scoped(Spana.onDialog(() => Effect.void)), failingReset);
    const error = await run(
      Effect.flip(Effect.scoped(Spana.onDialog(() => Effect.void))),
      failingReset,
    );
    expect(error.message).toContain("dialog slot is no longer usable");
  });

  test("an accepted dialog stays accepted when the handler then fails", async () => {
    const fake = handlerDriver();
    const outcome = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const registration = yield* Spana.onDialog((d) =>
            Effect.andThen(d.accept(), Effect.fail("late")),
          );
          const resolved = yield* Effect.promise(() => fake.dialog("alert"));
          return { resolved, error: yield* Effect.flip(registration.failures) };
        }),
      ),
      fake.driver,
    );
    expect(outcome.resolved).toEqual(["accept:"]);
    expect(outcome.error).toBeInstanceOf(Spana.DialogHandlerError);
    expect(outcome.error.dialogType).toBe("alert");
    expect(outcome.error.message).toBe("Dialog handler (alert) failed: late");
  });
});

describe("spana-test/effect handlers in native flows", () => {
  test("a failing handler fails the flow with its error and the handler is removed", async () => {
    const fake = handlerDriver();
    const original = new Error("dialog broke");
    let interrupted = false;
    const definition = Spana.flow(
      "dialogs",
      Effect.gen(function* () {
        yield* Spana.onDialog(() => Effect.fail(original));
        yield* Effect.forkChild(Effect.promise(() => fake.dialog()));
        return yield* Effect.never.pipe(
          Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
        );
      }),
    );
    let error: unknown;
    try {
      await definition.fn(flowContext(fake.driver));
    } catch (e) {
      error = e;
    }
    expect(Schema.is(Spana.DialogHandlerError)(error)).toBe(true);
    expect(Schema.is(Spana.DialogHandlerError)(error) ? error.cause : undefined).toBe(original);
    expect(interrupted).toBe(true);
    expect(fake.dialogSets).toEqual(["handler", "null"]);
  });
});

describe("spana-test/effect evaluateSchema reporting", () => {
  test("a decode mismatch is the recorded step's failure, pointing at the call site", async () => {
    const fake = handlerDriver();
    const recorder = createStepRecorder(
      fake.driver,
      resolveArtifactConfig({ captureSteps: false, screenshot: false }),
      "flow",
      "web",
    );
    const Count = Schema.Struct({ count: Schema.Finite });
    const error = await runEffectPromise(
      Effect.flip(Spana.evaluateSchema(Count, "count()")).pipe(
        withDriver(fake.driver, { recorder }),
      ),
    );
    expect(Predicate.isTagged(error, "SchemaError")).toBe(true);
    const [step] = recorder.getSteps();
    expect(step?.status).toBe("failed");
    expect(step?.command).toBe("evaluate(count())");
    expect(step?.error).toContain("Expected");
    expect(recorder.getLastFailureStack?.()).toContain("handlers.test.ts");
  });
});
