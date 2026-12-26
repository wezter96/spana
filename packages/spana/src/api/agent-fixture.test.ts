import { describe, expect, it, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { createPromiseApp, type PromiseApp } from "./app.js";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import * as fc from "fast-check";
import { ProviderUnavailableError } from "../core/replay-cache.js";
import {
  createFlowAgent,
  formatActionsAsFlowCode,
  isSecretValue,
  runExploreSession,
  secret,
  unique,
} from "./agent-fixture.js";
import {
  clearReplayCache,
  formatCacheInspectTable,
  inspectReplayCache,
} from "../cli/cache-command.js";
import { buildReplayCacheKey, ReplayCacheStore } from "../core/replay-cache.js";

function makeStubApp(calls: string[]): PromiseApp {
  const driver: RawDriverService = {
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
    evaluate: () => Effect.fail(new DriverError({ message: "evaluate not implemented in stub" })),
  };
  const base = createPromiseApp(driver, "stub", {
    parse: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 720 } }),
    platform: "web",
  });
  return {
    ...base,
    tap: async (sel) => {
      calls.push(`tap:${JSON.stringify(sel)}`);
    },
    inputText: async (text: string) => {
      calls.push(`input:${text}`);
    },
    url: async () => "http://localhost:3000/login",
  };
}

test("only verified input is reusable, with fresh bindings even after an outage", async () => {
  await fc.assert(
    fc.asyncProperty(fc.uuid(), fc.uuid(), fc.boolean(), async (password, replacement, verify) => {
      const cacheDir = mkdtempSync(join(tmpdir(), "spana-replay-law-"));
      try {
        const calls: string[] = [];
        const options = { flowName: "sign up", platform: "web", app: makeStubApp(calls), cacheDir };
        const id = unique("name");
        const agent = createFlowAgent({
          ...options,
          executor: {
            async act() {
              return { actions: [{ kind: "inputText", text: id + " " + password }] };
            },
          },
        });
        await agent.act("register " + id, { secrets: { password } });
        if (verify) agent.markVerified();
        agent.finalize(true);
        const files = readdirSync(cacheDir);
        expect(files).toHaveLength(Number(verify));
        if (!verify) return;
        const path = join(cacheDir, files[0] ?? "");
        const raw = readFileSync(path, "utf8");
        expect(raw).not.toContain(id);
        expect(raw).not.toContain(password);
        const replay = createFlowAgent(options);
        const next = unique("name");
        await replay.act("register " + next, { secrets: { password: replacement } });
        expect(calls).toEqual(["input:" + next + " " + replacement]);
        replay.finalize(
          false,
          new Error("wrapped", { cause: new ProviderUnavailableError("offline") }),
        );
        expect(readFileSync(path, "utf8")).toBe(raw);
      } finally {
        rmSync(cacheDir, { recursive: true, force: true });
      }
    }),
    { numRuns: 30 },
  );
});

describe("first-class agent fixture, secrets, explore & cache CLI", () => {
  it("masks secret() values in toString/JSON and generates unique() slugs", () => {
    const pw = secret("super-secret-password");
    expect(isSecretValue(pw)).toBe(true);
    expect(String(pw)).toBe("***REDACTED***");
    expect(JSON.stringify({ pw })).toBe('{"pw":"***REDACTED***"}');
    expect(pw.reveal()).toBe("super-secret-password");

    const u1 = unique("user", { domain: "example.com" });
    const u2 = unique("user", { domain: "example.com" });
    expect(u1).toMatch(/^user-[a-z0-9]+-[a-f0-9]+@example\.com$/);
    expect(u1).not.toBe(u2);
  });

  it("caches verified agent.act() actions on pass and replays with 0 LLM calls on next run", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "spana-agent-cache-"));
    try {
      const calls1: string[] = [];
      let llmCalls = 0;
      const agent1 = createFlowAgent({
        flowName: "checkout",
        platform: "web",
        app: makeStubApp(calls1),
        cacheDir,
        executor: {
          async act({ app }) {
            llmCalls += 1;
            await app.tap({ testID: "pay-btn" });
            return { actions: [{ kind: "tap", selector: { testID: "pay-btn" } }] };
          },
        },
        askFn: async ({ kind }) =>
          kind === "verify" ? { passed: true, reason: "Order confirmed" } : { total: 42 },
      });

      const outcome1 = await agent1.act("click pay button");
      expect(outcome1.status).toBe("missed");
      expect(llmCalls).toBe(1);

      const v = await agent1.verify("order confirmation is shown");
      expect(v.passed).toBe(true);
      const data = await agent1.extract<{ total: number }>("order total");
      expect(data.total).toBe(42);
      agent1.finalize(true);

      // Inspect & verify cache on disk
      const inspected = inspectReplayCache(cacheDir);
      expect(inspected.entryCount).toBe(1);
      expect(formatCacheInspectTable(inspected)).toContain("click pay button");

      // Second run in strict mode replays deterministically with ZERO LLM calls
      const calls2: string[] = [];
      const agent2 = createFlowAgent({
        flowName: "checkout",
        platform: "web",
        app: makeStubApp(calls2),
        cacheDir,
        cacheMode: "strict",
      });
      const outcome2 = await agent2.act("click pay button");
      expect(outcome2.status).toBe("replayed");
      expect(calls2).toEqual(['tap:{"testID":"pay-btn"}']);

      // Clear cache via CLI helper
      const cleared = clearReplayCache(cacheDir, { match: "checkout" });
      expect(cleared.removedCount).toBe(1);
      expect(inspectReplayCache(cacheDir).entryCount).toBe(0);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("reuses a generated goal with new input and keeps secrets out of the goal and verification metadata", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "spana-generated-"));
    try {
      const calls: string[] = [];
      const options = { flowName: "register", platform: "web", app: makeStubApp(calls), cacheDir };
      const first = unique("user", { domain: "example.com" });
      const pw = secret("some-private-value");
      const agent = createFlowAgent({
        ...options,
        executor: {
          async act({ goal }) {
            expect(goal).toContain(first);
            return { actions: [{ kind: "inputText", text: first + " " + pw.reveal() }] };
          },
        },
        askFn: async () => ({ passed: true }),
      });
      await agent.act("register " + first + " " + pw.reveal(), { secrets: { password: pw } });
      await agent.assert("registered " + pw.reveal());
      const next = unique("user", { domain: "example.com" });
      const replay = createFlowAgent({ ...options, cacheMode: "strict" });
      await replay.act("register " + next + " updated-value", {
        secrets: { password: "updated-value" },
      });
      expect(calls).toEqual(["input:" + next + " updated-value"]);
      const files = readdirSync(cacheDir);
      expect(files).toHaveLength(1);
      const json = readFileSync(join(cacheDir, files[0] ?? ""), "utf8");
      expect(json).not.toContain(first);
      expect(json).not.toContain(pw.reveal());
      expect(json).toContain("{{secret:unique:");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("stores secrets as {{secret:name}} and types the real value on replay", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "spana-agent-secret-"));
    try {
      const pw = secret("hunter2-long");
      let seenNames: readonly string[] | undefined = ["unset"];
      const calls1: string[] = [];
      const agent1 = createFlowAgent({
        flowName: "login",
        platform: "web",
        app: makeStubApp(calls1),
        cacheDir,
        executor: {
          // A custom executor types the raw value; the second text is what a prompt-injected
          // model would write without being told the secret names.
          async act({ app, secretNames }) {
            seenNames = secretNames;
            await app.inputText("hunter2-long");
            await app.inputText("{{secret:password}}");
            return {
              actions: [
                { kind: "inputText", text: "hunter2-long" },
                { kind: "inputText", text: "{{secret:password}}" },
              ],
            };
          },
        },
      });
      await agent1.act("log in", { secrets: { password: pw } });
      agent1.markVerified("checked input");
      agent1.finalize(true);
      expect(seenNames).toBeUndefined();
      expect(calls1).toEqual(["input:hunter2-long", "input:{{secret:password}}"]);
      const onDisk = readdirSync(cacheDir)
        .map((f) => readFileSync(join(cacheDir, f), "utf-8"))
        .join("\n");
      expect(onDisk).toContain("{{secret:password}}");
      expect(onDisk).not.toContain("hunter2-long");

      const calls2: string[] = [];
      const agent2 = createFlowAgent({
        flowName: "login",
        platform: "web",
        app: makeStubApp(calls2),
        cacheDir,
        cacheMode: "strict",
      });
      const outcome = await agent2.act("log in", { secrets: { password: pw } });
      expect(outcome.status).toBe("replayed");
      // Only the value Spana masked is filled in; the model's placeholder stays literal.
      expect(calls2).toEqual(["input:hunter2-long", "input:{{secret:password}}"]);

      // Without the secret, replay must fail rather than type the placeholder.
      const calls3: string[] = [];
      const agent3 = createFlowAgent({
        flowName: "login",
        platform: "web",
        app: makeStubApp(calls3),
        cacheDir,
        cacheMode: "strict",
      });
      const missing = await agent3.act("log in").then(
        () => "",
        (err: unknown) => String(err),
      );
      expect(missing).toMatch(/password/);
      expect(calls3).toEqual([]);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("with exposeSecretNamesToModel, the model's {{secret:name}} is filled in live and on replay", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "spana-agent-expose-"));
    try {
      let seenNames: readonly string[] | undefined;
      const calls1: string[] = [];
      const agent1 = createFlowAgent({
        flowName: "login",
        platform: "web",
        app: makeStubApp(calls1),
        cacheDir,
        executor: {
          async act({ app, secretNames }) {
            seenNames = secretNames;
            await app.inputText("{{secret:password}}");
            return { actions: [{ kind: "inputText", text: "{{secret:password}}" }] };
          },
        },
      });
      const opts = { secrets: { password: "hunter2-long" }, exposeSecretNamesToModel: true };
      await agent1.act("log in", opts);
      agent1.markVerified("checked input");
      agent1.finalize(true);
      expect(seenNames).toEqual(["password"]);
      expect(calls1).toEqual(["input:hunter2-long"]);

      const calls2: string[] = [];
      const agent2 = createFlowAgent({
        flowName: "login",
        platform: "web",
        app: makeStubApp(calls2),
        cacheDir,
        cacheMode: "strict",
      });
      await agent2.act("log in", { secrets: { password: "hunter2-long" } });
      expect(calls2).toEqual(["input:hunter2-long"]);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("re-records a legacy entry that stored ***REDACTED*** instead of typing it", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "spana-agent-legacy-"));
    try {
      const store = new ReplayCacheStore(cacheDir);
      const key = buildReplayCacheKey("login", "web", "log in");
      store.set({
        schemaVersion: 1,
        key,
        goal: "log in",
        flowName: "login",
        platform: "web",
        actions: [{ kind: "inputText", text: "***REDACTED***" }],
        recordedAt: new Date().toISOString(),
        verifiedBy: "flow-passed",
      });
      const calls: string[] = [];
      let llmCalls = 0;
      const agent = createFlowAgent({
        flowName: "login",
        platform: "web",
        app: makeStubApp(calls),
        store,
        executor: {
          async act({ app }) {
            llmCalls += 1;
            await app.inputText("{{secret:password}}");
            return { actions: [{ kind: "inputText", text: "{{secret:password}}" }] };
          },
        },
      });
      const outcome = await agent.act("log in", {
        secrets: { password: "hunter2-long" },
        exposeSecretNamesToModel: true,
      });
      expect(outcome.status).toBe("handed-off");
      expect(llmCalls).toBe(1);
      expect(calls).toEqual(["input:hunter2-long"]);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("runExploreSession emits runnable TypeScript .flow.ts code", async () => {
    const calls: string[] = [];
    const res = await runExploreSession({
      goal: "Sign in as demo user",
      app: makeStubApp(calls),
      executor: {
        async act({ app }) {
          await app.tap({ testID: "email" });
          await app.inputText("demo@example.com");
          return {
            actions: [
              { kind: "tap", selector: { testID: "email" } },
              { kind: "inputText", text: "demo@example.com" },
            ],
          };
        },
      },
    });
    expect(res.actions).toHaveLength(2);
    expect(res.flowCode).toContain('import { flow } from "spana-test";');
    expect(res.flowCode).toContain('await app.tap({"testID":"email"});');
    expect(formatActionsAsFlowCode("x", res.actions)).toContain(
      'await app.inputText("demo@example.com");',
    );
  });
});
