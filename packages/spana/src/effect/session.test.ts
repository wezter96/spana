import { describe, expect, test } from "bun:test";
import { Context, Effect, Layer, Logger, Semaphore, type Scope } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  AppSession,
  appSessionLayer,
  driverSessionLayer,
  isolatedContext,
  makeAppSession,
  scopedAppSession,
  validateMaxConcurrentActions,
  withSession,
  type AppSessionShape,
} from "./session.js";
import { runEffectPromise } from "./runtime.js";

const coordinator = uncheckedCast<CoordinatorConfig>({});
const driver = uncheckedCast<RawDriverService>({ marker: "driver" });

function options(extra: Record<string, unknown> = {}) {
  return uncheckedCast<Parameters<typeof makeAppSession>[1]>({
    appId: "com.example.app",
    platform: "web",
    coordinator,
    baseUrl: "https://example.test/app/",
    ...extra,
  });
}

describe("session construction", () => {
  test("uses the stable service key and validates exact permit boundaries", () => {
    expect(AppSession.key).toBe("spana-test/effect/AppSession");
    expect(validateMaxConcurrentActions(undefined)).toBe(1);
    expect(validateMaxConcurrentActions(1)).toBe(1);
    expect(validateMaxConcurrentActions(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    for (const value of [0, -1, 1.5, Number.NaN, Infinity, -Infinity]) {
      expect(() => validateMaxConcurrentActions(value)).toThrow(RangeError);
    }
    expect(() => validateMaxConcurrentActions(0)).toThrow(
      "maxConcurrentActions must be a positive integer, got 0",
    );
  });

  test("preserves exact session fields for an externally owned driver", async () => {
    const recorder = { marker: "recorder" };
    const onActiveDriver = () => undefined;
    const session = await runEffectPromise(
      makeAppSession(
        driver,
        options({
          recorder,
          maxConcurrentActions: 3,
          onActiveDriver,
        }),
      ),
    );

    expect(session.driver).toBe(driver);
    expect(session.coordinatorConfig).toBe(coordinator);
    expect(session.appId).toBe("com.example.app");
    expect(session.platform).toBe("web");
    expect(session.baseUrl).toBe("https://example.test/app/");
    expect(uncheckedCast<unknown>(session.recorder)).toBe(recorder);
    expect(session.onActiveDriver).toBe(onActiveDriver);
    expect(session.isOpen()).toBe(true);
  });

  test("rejects invalid permit counts before constructing a session", async () => {
    const message = await rejectionOf(
      runEffectPromise(makeAppSession(driver, options({ maxConcurrentActions: 0 }))),
    );
    expect(message).toContain("maxConcurrentActions must be a positive integer");
  });
});

describe("scoped sessions", () => {
  test("closes exactly once and closes the session state when the scope ends", async () => {
    let closed = 0;
    const scopedDriver = uncheckedCast<RawDriverService>({ marker: "scoped" });
    const result = await runEffectPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* scopedAppSession(
            Effect.succeed({
              driver: scopedDriver,
              close: Effect.sync(() => {
                closed += 1;
              }),
            }),
            options(),
          );
          return { session, openInside: session.isOpen() };
        }),
      ),
    );

    expect(result.openInside).toBe(true);
    expect(result.session.driver).toBe(scopedDriver);
    expect(result.session.isOpen()).toBe(false);
    expect(closed).toBe(1);
  });

  test("close failures are logged without replacing the scope result", async () => {
    const value = await runEffectPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* scopedAppSession(
            Effect.succeed({
              driver,
              close: Effect.fail(new DriverError({ message: "close exploded" })),
            }),
            options(),
          );
          return "scope result";
        }),
      ),
    );

    expect(value).toBe("scope result");
  });

  test("a zero close timeout abandons a close that never settles", async () => {
    const value = await runEffectPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* scopedAppSession(
            Effect.succeed({
              driver,
              close: uncheckedCast<Effect.Effect<void, DriverError>>(Effect.never),
            }),
            options({ releaseTimeoutMs: 0 }),
          );
          return "released";
        }),
      ),
    );

    expect(value).toBe("released");
  });

  test("acquisition failures propagate without inventing a close", async () => {
    const message = await rejectionOf(
      runEffectPromise(
        Effect.scoped(
          scopedAppSession(
            Effect.fail(new DriverError({ message: "acquire exploded" })),
            options(),
          ),
        ),
      ),
    );

    expect(message).toContain("acquire exploded");
  });
});

describe("session layers and overriding", () => {
  test("driverSessionLayer provides the exact externally owned session", async () => {
    const seen = await runEffectPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(driverSessionLayer(driver, options()));
          return Context.get(context, AppSession);
        }),
      ),
    );

    expect(seen.driver).toBe(driver);
    expect(seen.isOpen()).toBe(true);
  });

  test("appSessionLayer acquires and releases scoped drivers", async () => {
    let closed = 0;
    const seen = await runEffectPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            appSessionLayer(
              Effect.succeed({
                driver,
                close: Effect.sync(() => {
                  closed += 1;
                }),
              }),
              options(),
            ),
          );
          return Context.get(context, AppSession);
        }),
      ),
    );

    expect(seen.driver).toBe(driver);
    expect(closed).toBe(1);
  });

  test("withSession provides the exact replacement session", async () => {
    const replacement = uncheckedCast<AppSessionShape>({ marker: "replacement" });
    const seen = await runEffectPromise(withSession(replacement)(AppSession));

    expect(seen).toBe(replacement);
  });
});

describe("isolatedContext", () => {
  function parentSession(extra: Record<string, unknown> = {}) {
    return uncheckedCast<AppSessionShape>({
      driver,
      appId: "parent-app",
      platform: "web",
      coordinatorConfig: coordinator,
      recorder: uncheckedCast({ parent: "recorder" }),
      baseUrl: "https://parent.test/",
      actions: uncheckedCast<Semaphore.Semaphore>({}),
      isOpen: () => true,
      onActiveDriver: () => undefined,
      ...extra,
    });
  }

  function provideParent<A, E>(
    parent: AppSessionShape,
    effect: Effect.Effect<A, E, AppSession | Scope.Scope>,
  ) {
    return runEffectPromise(Effect.scoped(effect.pipe(Effect.provideService(AppSession, parent))));
  }

  test("rejects closed parents before asking the driver for a context", async () => {
    let created = 0;
    const parent = parentSession({
      isOpen: () => false,
      driver: uncheckedCast<RawDriverService>({
        createIsolatedContext: () => {
          created += 1;
          return Effect.void;
        },
      }),
    });

    const message = await rejectionOf(provideParent(parent, isolatedContext()));
    expect(message).toBe("Session closed");
    expect(created).toBe(0);
  });

  test("rejects drivers without isolated-context support using the parent platform", async () => {
    const parent = parentSession({ platform: "ios" });

    const message = await rejectionOf(provideParent(parent, isolatedContext()));
    expect(message).toBe(
      "isolatedContext() is not supported on ios with the current driver (web only)",
    );
  });

  test("passes browser options exactly, strips concurrency, inherits metadata, and closes scoped contexts", async () => {
    const childDriver = uncheckedCast<RawDriverService>({ marker: "child" });
    let seenOptions: unknown;
    let closed = 0;
    const parent = parentSession({
      driver: uncheckedCast<RawDriverService>({
        createIsolatedContext: (contextOptions: unknown) =>
          Effect.sync(() => {
            seenOptions = contextOptions;
            return {
              driver: childDriver,
              close: async () => {
                closed += 1;
              },
            };
          }),
      }),
    });
    const viewport = { width: 800, height: 600, deviceScaleFactor: 2 };

    const result = await provideParent(
      parent,
      Effect.gen(function* () {
        const child = yield* isolatedContext({
          url: "https://child.test/start",
          locale: "sv-SE",
          userAgent: "agent",
          viewport,
          maxConcurrentActions: 2,
        });
        return { child, openInside: child.isOpen() };
      }),
    );

    expect(seenOptions).toEqual({
      url: "https://child.test/start",
      locale: "sv-SE",
      userAgent: "agent",
      viewport,
    });
    expect(result.openInside).toBe(true);
    expect(result.child.driver).toBe(childDriver);
    expect(result.child.appId).toBe("parent-app");
    expect(result.child.platform).toBe("web");
    expect(result.child.coordinatorConfig).toBe(coordinator);
    expect(result.child.baseUrl).toBe("https://parent.test/");
    expect(uncheckedCast<unknown>(result.child.recorder)).toEqual({ parent: "recorder" });
    expect(result.child.isOpen()).toBe(false);
    expect(closed).toBe(1);
  });

  test("wraps close promise rejections before logging them without failing the scope", async () => {
    const childDriver = uncheckedCast<RawDriverService>({ marker: "rejecting-child" });
    const logs: Array<{ message: unknown; cause: unknown }> = [];
    const logger = Logger.make((logOptions) => {
      logs.push({ message: logOptions.message, cause: logOptions.cause });
    });
    const parent = parentSession({
      driver: uncheckedCast<RawDriverService>({
        createIsolatedContext: () =>
          Effect.succeed({
            driver: childDriver,
            close: () => Promise.reject(new Error("browser close exploded")),
          }),
      }),
    });

    const value = await runEffectPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* isolatedContext();
          return "scope survived";
        }).pipe(
          Effect.provideService(AppSession, parent),
          Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
        ),
      ),
    );

    expect(value).toBe("scope survived");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.message).toEqual(["spana-test/effect: closing a session failed"]);
    const reasons = uncheckedCast<{ reasons: Array<{ error: { message: string } }> }>(
      logs[0]?.cause,
    ).reasons;
    expect(reasons[0]?.error.message).toBe("Closing the isolated context failed");
  });
});
