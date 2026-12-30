import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ReplayCacheStore,
  ReplaySession,
  buildReplayCacheKey,
  type AgentActExecutor,
  type RecordedAction,
} from "./replay-cache.js";
import { rejectionOf } from "../testing/rejection-of.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeTempStore(): ReplayCacheStore {
  const dir = mkdtempSync(join(tmpdir(), "spana-replay-cache-"));
  tempDirs.push(dir);
  return new ReplayCacheStore(dir);
}

import { Effect } from "effect";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";

function validEntry(key: string, goal = "submit payment") {
  return {
    schemaVersion: 1 as const,
    key,
    goal,
    flowName: "checkout",
    platform: "ios",
    actions: [{ kind: "tap" as const, selector: { testID: "pay-btn" } }],
    recordedAt: new Date().toISOString(),
    verifiedBy: "toBeVisible",
  };
}

function writeRawCacheJson(store: ReplayCacheStore, key: string, value: unknown): void {
  writeFileSync(join(store.cacheDir, `${key}.json`), JSON.stringify(value), "utf-8");
}

function makeFakePromiseApp(overrides: Partial<PromiseApp>): PromiseApp {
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
      deviceId: "stub",
      name: "stub",
      isEmulator: false,
      screenWidth: 100,
      screenHeight: 100,
      driverType: "playwright",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
  };
  const base = createPromiseApp(
    stubDriver,
    "stub",
    { parse: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [] }) },
    undefined,
    { platform: "web" },
  );
  return { ...base, ...overrides };
}

describe("buildReplayCacheKey", () => {
  test("keeps hostile platform names inside the cache directory", () => {
    const key = buildReplayCacheKey("checkout", "../../outside", "submit payment");

    expect(key).not.toContain("/");
    expect(key).not.toContain("\\");
  });

  test("preserves existing safe custom platform filenames", () => {
    expect(buildReplayCacheKey("checkout", "web_staging", "submit payment")).toContain(
      "-web_staging-",
    );
  });

  test("rejects direct cache keys outside the cache directory", () => {
    const store = makeTempStore();

    expect(() => store.set(validEntry("../escape"))).toThrow("outside the replay cache directory");
  });
});

describe("Verified Replay Cache (.spana/cache) & --strict-cache", () => {
  test("saves recording only after markVerified(), then replays with zero executor calls", async () => {
    const store = makeTempStore();
    const tapped: unknown[] = [];
    let executorCalls = 0;

    const fakeApp = makeFakePromiseApp({
      tap: async (sel) => {
        tapped.push(sel);
      },
    });

    const executor: AgentActExecutor = {
      async act({ app }) {
        executorCalls++;
        await app.tap({ testID: "upgrade-pro" });
        return { actions: [{ kind: "tap", selector: { testID: "upgrade-pro" } }] };
      },
    };

    // Run 1: miss -> unconfirmed until markVerified()
    const run1 = new ReplaySession({
      flowName: "upgrade to pro",
      platform: "web",
      app: fakeApp,
      store,
      mode: "read-write",
      executor,
    });
    const out1 = await run1.act("upgrade workspace to Pro");
    expect(out1.status).toBe("missed");
    expect(out1.writeStatus).toBe("unconfirmed");

    const key = buildReplayCacheKey("upgrade to pro", "web", "upgrade workspace to Pro");
    expect(store.get(key)).toBeNull(); // not saved before verification!

    expect(run1.markVerified("toBeVisible")).toBe(1);
    expect(store.get(key)?.actions).toHaveLength(1);
    expect(executorCalls).toBe(1);

    // Run 2 (strict CI mode, no executor): replays deterministically with 0 LLM calls
    const run2 = new ReplaySession({
      flowName: "upgrade to pro",
      platform: "web",
      app: fakeApp,
      store,
      mode: "strict",
    });
    const out2 = await run2.act("upgrade workspace to Pro");
    expect(out2.status).toBe("replayed");
    expect(executorCalls).toBe(1);
    expect(tapped).toEqual([{ testID: "upgrade-pro" }, { testID: "upgrade-pro" }]);
  });

  test("strict mode fails deterministically on mismatch; read-write mode self-heals and evicts on failure", async () => {
    const store = makeTempStore();
    const key = buildReplayCacheKey("checkout", "ios", "submit payment");
    store.set({
      schemaVersion: 1,
      key,
      goal: "submit payment",
      flowName: "checkout",
      platform: "ios",
      actions: [{ kind: "tap", selector: { testID: "old-pay-btn" } }],
      recordedAt: new Date().toISOString(),
      verifiedBy: "toBeVisible",
    });

    const failingOldBtnApp = makeFakePromiseApp({
      tap: async (sel) => {
        if (
          typeof sel === "object" &&
          sel !== null &&
          "testID" in sel &&
          sel.testID === "old-pay-btn"
        ) {
          throw new Error("Element not found: old-pay-btn");
        }
      },
    });

    // Strict mode throws without invoking any LLM
    const strictRun = new ReplaySession({
      flowName: "checkout",
      platform: "ios",
      app: failingOldBtnApp,
      store,
      mode: "strict",
    });
    expect(await rejectionOf(strictRun.act("submit payment"))).toContain(
      "Strict replay cache mismatch",
    );

    // Read-write mode hands off to executor, heals, and updates cache on markVerified()
    const healRun = new ReplaySession({
      flowName: "checkout",
      platform: "ios",
      app: failingOldBtnApp,
      store,
      mode: "read-write",
      executor: {
        async act({ app, handoffReason }) {
          expect(handoffReason).toContain("old-pay-btn");
          await app.tap({ testID: "new-pay-btn" });
          return { actions: [{ kind: "tap", selector: { testID: "new-pay-btn" } }] };
        },
      },
    });
    const healed = await healRun.act("submit payment");
    expect(healed.status).toBe("handed-off");
    healRun.markVerified("toContainText");
    expect(store.get(key)?.actions).toEqual([{ kind: "tap", selector: { testID: "new-pay-btn" } }]);

    // If a subsequent replay fails downstream assertion, markFailed() evicts the stale entry
    const brokenRun = new ReplaySession({
      flowName: "checkout",
      platform: "ios",
      app: failingOldBtnApp,
      store,
      mode: "read-write",
    });
    await brokenRun.act("submit payment");
    expect(brokenRun.markFailed()).toBe(1);
    expect(store.get(key)).toBeNull();
  });

  test("treats partial writes, schema mismatches, malformed actions, and key mismatches as cache misses", () => {
    const store = makeTempStore();
    const partialKey = buildReplayCacheKey("checkout", "ios", "partial write");
    writeFileSync(join(store.cacheDir, `${partialKey}.json`), '{"schemaVersion":1', "utf-8");
    expect(store.get(partialKey)).toBeNull();

    const schemaKey = buildReplayCacheKey("checkout", "ios", "schema mismatch");
    writeRawCacheJson(store, schemaKey, { ...validEntry(schemaKey), schemaVersion: 2 });
    expect(store.get(schemaKey)).toBeNull();

    const actionKey = buildReplayCacheKey("checkout", "ios", "bad action");
    writeRawCacheJson(store, actionKey, { ...validEntry(actionKey), actions: [{}] });
    expect(store.get(actionKey)).toBeNull();

    const mismatchKey = buildReplayCacheKey("checkout", "ios", "wrong embedded key");
    writeRawCacheJson(store, mismatchKey, validEntry("embedded-other-key"));
    expect(store.get(mismatchKey)).toBeNull();
  });

  test("rejects malformed variants of every recorded action kind", () => {
    const store = makeTempStore();
    const malformedActions = [
      { kind: "tap" },
      { kind: "doubleTap", selector: { testID: 42 } },
      { kind: "doubleTap", selector: { testID: "pay-btn", css: "#pay" } },
      { kind: "longPress", selector: null },
      { kind: "scrollUntilVisible", selector: { anyOf: [{ testID: "ok" }, {}] } },
      { kind: "inputText", text: 42 },
      { kind: "inputText", text: "secret", secretRefs: "TOKEN" },
      { kind: "pressKey" },
      { kind: "scroll", direction: "diagonal" },
      { kind: "openLink", url: 42 },
      { kind: "explode", selector: { testID: "pay-btn" } },
    ];

    for (const [index, action] of malformedActions.entries()) {
      const key = buildReplayCacheKey("checkout", "ios", `malformed action ${index}`);
      writeRawCacheJson(store, key, { ...validEntry(key), actions: [action] });
      expect(store.get(key)).toBeNull();
    }
  });

  test("accepts every serializable recorded action kind and rejects deep selector bombs", () => {
    const store = makeTempStore();
    const validActions: RecordedAction[] = [
      { kind: "tap", selector: { testID: "pay-btn" } },
      { kind: "doubleTap", selector: "Pay" },
      { kind: "longPress", selector: { role: "button", name: "Pay" } },
      { kind: "scrollUntilVisible", selector: { anyOf: [{ testID: "pay-btn" }, { text: "Pay" }] } },
      { kind: "inputText", text: "{{secret:TOKEN}}", secretRefs: ["TOKEN"] },
      { kind: "pressKey", key: "Enter" },
      { kind: "scroll", direction: "down" },
      { kind: "openLink", url: "https://example.com" },
    ];

    for (const [index, action] of validActions.entries()) {
      const key = buildReplayCacheKey("checkout", "ios", `valid action ${index}`);
      writeRawCacheJson(store, key, { ...validEntry(key), actions: [action] });
      expect(store.get(key)?.actions).toEqual([action]);
    }

    let selectorBomb: Record<string, unknown> = { testID: "leaf" };
    for (let depth = 0; depth < 80; depth++) selectorBomb = { anyOf: [selectorBomb] };
    const bombKey = buildReplayCacheKey("checkout", "ios", "selector bomb");
    writeRawCacheJson(store, bombKey, {
      ...validEntry(bombKey),
      actions: [{ kind: "tap", selector: selectorBomb }],
    });
    expect(store.get(bombKey)).toBeNull();
  });

  test("strict mode misses rather than replaying a recording for a different goal or flow", async () => {
    const store = makeTempStore();
    const key = buildReplayCacheKey("checkout", "ios", "submit payment");
    store.set({ ...validEntry(key), goal: "cancel payment" });

    const app = makeFakePromiseApp({
      tap: async () => {
        throw new Error("replay must not run for a tuple mismatch");
      },
    });
    const strictRun = new ReplaySession({
      flowName: "checkout",
      platform: "ios",
      app,
      store,
      mode: "strict",
    });

    expect(await rejectionOf(strictRun.act("submit payment"))).toContain(
      "Strict replay cache miss",
    );
  });

  test("replays when only surrounding goal whitespace changes", async () => {
    const store = makeTempStore();
    const key = buildReplayCacheKey("checkout", "ios", "submit payment");
    store.set(validEntry(key));
    const app = makeFakePromiseApp({
      tap: async () => {},
    });
    const strictRun = new ReplaySession({
      flowName: "checkout",
      platform: "ios",
      app,
      store,
      mode: "strict",
    });

    const outcome = await strictRun.act("  submit payment  ");
    expect(outcome.status).toBe("replayed");
  });

  test("markFailed discards an unverified live recording instead of persisting it", async () => {
    const store = makeTempStore();
    const app = makeFakePromiseApp({});
    const run = new ReplaySession({
      flowName: "checkout",
      platform: "ios",
      app,
      store,
      mode: "read-write",
      executor: {
        async act() {
          return { actions: [{ kind: "tap", selector: { testID: "pay-btn" } }] };
        },
      },
    });

    const outcome = await run.act("submit payment");
    expect(outcome.writeStatus).toBe("unconfirmed");
    const key = buildReplayCacheKey("checkout", "ios", "submit payment");
    expect(store.get(key)).toBeNull();

    run.markFailed(new Error("post-action assertion failed"));
    expect(store.get(key)).toBeNull();
  });
});
