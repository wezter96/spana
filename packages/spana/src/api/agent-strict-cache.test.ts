import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { executeFlow, type EngineConfig } from "../core/engine.js";
import { ReplayCacheError } from "../core/replay-cache.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { parseAndroidAgentHierarchy } from "../drivers/android-agent/driver.js";
import { DriverError } from "../errors.js";
import type { Element } from "../schemas/element.js";
import type { ProvConfig } from "../schemas/config.js";
import { createPromiseApp } from "./app.js";
import { createFlowAgent, type FlowAgent } from "./agent-fixture.js";
import { flow, type FlowContext } from "./flow.js";
import { readReplayCacheFlag, type ReplayCacheFlags } from "../cli/replay-cache-flags.js";
import { applyReplayCacheOverrides, validateOptions } from "../cli/test-command-types.js";
import { buildWorkerCliArgs } from "../cli/test-command-multiprocess.js";
import { formatCacheInspectTable, inspectReplayCache } from "../cli/cache-command.js";
import { rejectionOf } from "../testing/rejection-of.js";

function element(overrides: Partial<Element>): Element {
  return {
    bounds: { x: 10, y: 20, width: 30, height: 40 },
    children: [],
    visible: true,
    clickable: true,
    ...overrides,
  };
}

const withLogin = element({
  children: [element({ id: "login", text: "Log in" }), element({ id: "title", text: "Welcome" })],
});
// The UI changed: the recorded `login` button is gone.
const withoutLogin = element({ children: [element({ id: "title", text: "Welcome" })] });

function fakeDriver(page: Element) {
  const taps: string[] = [];
  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(JSON.stringify(page)),
    tapAtCoordinate: (x, y) => Effect.sync(() => void taps.push(`${x},${y}`)),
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
    evaluate: () => Effect.fail(new DriverError({ message: "no DOM in fake driver" })),
  };
  return { driver, taps };
}

/** An OpenAI-compatible model that always plans `tap({ testID: "login" })`, counting its calls. */
function mockModel() {
  const model = { calls: 0 };
  const fetchFn = Object.assign(
    async () => {
      model.calls += 1;
      const content = JSON.stringify({
        actions: [{ kind: "tap", selector: { testID: "login" } }],
      });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
    },
    { preconnect: fetch.preconnect },
  );
  return { model, agent: { apiKey: "test-key", fetchFn } };
}

const quick = { timeout: 60, pollInterval: 10, initialPollInterval: 10 };

function engineConfig(extra: Partial<EngineConfig>): EngineConfig {
  return {
    appId: "https://app.test",
    platform: "web",
    coordinatorConfig: { parse: parseAndroidAgentHierarchy, defaults: quick },
    autoLaunch: false,
    flowTimeout: 5000,
    artifactConfig: {
      outputDir: join(tmpdir(), "spana-agent-strict-artifacts"),
      captureOnFailure: false,
      captureOnSuccess: false,
      captureSteps: false,
    },
    ...extra,
  };
}

function needAgent(ctx: FlowContext): FlowAgent {
  if (!ctx.agent) throw new Error("the engine should provide ctx.agent");
  return ctx.agent;
}

/** Run `agent.act(goal)` in a flow and keep whatever it threw. */
async function runAgentFlow(page: Element, config: Partial<EngineConfig>, goal = "log in") {
  const { driver, taps } = fakeDriver(page);
  let thrown: unknown;
  const result = await executeFlow(
    flow("login", async (ctx) => {
      try {
        await needAgent(ctx).act(goal);
      } catch (error) {
        thrown = error;
        throw error;
      }
      await ctx.expect({ testID: "title" }).toBeVisible();
    }),
    driver,
    engineConfig(config),
  );
  return { result, taps, thrown };
}

function snapshotDir(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir).map((file) => [file, readFileSync(join(dir, file), "utf8")]),
  );
}

function expectReplayError(thrown: unknown, code: ReplayCacheError["code"]): ReplayCacheError {
  expect(thrown).toBeInstanceOf(ReplayCacheError);
  if (!(thrown instanceof ReplayCacheError)) throw new Error("expected a ReplayCacheError");
  expect(thrown.code).toBe(code);
  expect(thrown.goal).toBeTruthy();
  expect(thrown.key).toMatch(/^login-web-[0-9a-f]{16}$/);
  expect(thrown.hint).toContain("without --strict-cache");
  return thrown;
}

describe("agent.act through the flow runner with the replay cache", () => {
  let cacheDir: string;
  const savedEnv = {
    SPANA_AGENT_API_KEY: process.env["SPANA_AGENT_API_KEY"],
    OPENAI_API_KEY: process.env["OPENAI_API_KEY"],
  };

  beforeEach(() => {
    cacheDir = join(mkdtempSync(join(tmpdir(), "spana-agent-strict-")), "cache");
    // Without a key a stray model call would fail the flow, so passing proves zero calls.
    delete process.env["SPANA_AGENT_API_KEY"];
    delete process.env["OPENAI_API_KEY"];
  });

  afterEach(() => {
    rmSync(join(cacheDir, ".."), { recursive: true, force: true });
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function record() {
    const { model, agent } = mockModel();
    const run = await runAgentFlow(withLogin, { replayCache: { dir: cacheDir }, agent });
    expect(run.result.status).toBe("passed");
    expect(model.calls).toBe(1);
    return run;
  }

  test("ctx.agent records the model's actions once the flow's assertion passes", async () => {
    const { taps } = await record();
    expect(taps).toEqual(["25,40"]);
    const inspected = inspectReplayCache(cacheDir);
    expect(inspected.entries).toHaveLength(1);
    expect(inspected.entries[0]).toMatchObject({ goal: "log in", verified: true });
    const [file] = Object.values(snapshotDir(cacheDir));
    expect(JSON.parse(file ?? "{}")).toMatchObject({
      actions: [{ kind: "tap", selector: { testID: "login" } }],
      verifiedBy: "expect.toBeVisible",
    });
  });

  test("successful completion alone never saves, including a check before act", async () => {
    const { driver } = fakeDriver(withLogin);
    const { agent, model } = mockModel();
    const result = await executeFlow(
      flow("unchecked", async (ctx) => {
        await ctx.expect({ testID: "title" }).toBeVisible();
        await needAgent(ctx).act("log in");
      }),
      driver,
      engineConfig({ replayCache: { dir: cacheDir }, agent }),
    );
    expect(result.status).toBe("passed");
    expect(model.calls).toBe(1);
    expect(snapshotDir(cacheDir)).toEqual({});
  });

  test("successful explicit wait verifies a pending recording", async () => {
    const { driver } = fakeDriver(withLogin);
    const result = await executeFlow(
      flow("wait", async (ctx) => {
        await needAgent(ctx).act("log in");
        await ctx.app.waitForURL("https://app.test/home");
      }),
      { ...driver, getUrl: () => Effect.succeed("https://app.test/home") },
      engineConfig({ replayCache: { dir: cacheDir }, agent: mockModel().agent }),
    );
    expect(result.status).toBe("passed");
    expect(Object.values(snapshotDir(cacheDir))[0]).toContain('"verifiedBy": "waitForURL"');
  });

  test.each([0, 429, 502, 400])("provider failure %i after a replay", async (status) => {
    await record();
    const before = snapshotDir(cacheDir);
    const { driver } = fakeDriver(withLogin);
    const fetchFn = Object.assign(
      async () => {
        if (!status) throw new TypeError("fetch failed");
        return new Response("down", { status });
      },
      { preconnect: fetch.preconnect },
    );
    const result = await executeFlow(
      flow("login", async (ctx) => {
        await needAgent(ctx).act("log in");
        await needAgent(ctx).assert("welcome");
      }),
      driver,
      engineConfig({ replayCache: { dir: cacheDir }, agent: { apiKey: "test-key", fetchFn } }),
    );
    expect(result.status).toBe("failed");
    expect(Object.keys(snapshotDir(cacheDir))).toHaveLength(Number(status !== 400));
    for (const [file, entry] of Object.entries(snapshotDir(cacheDir)))
      expect(before[file]).toBe(entry);
  });

  test("a second run replays with no model configured at all", async () => {
    await record();
    const { result, taps } = await runAgentFlow(withLogin, { replayCache: { dir: cacheDir } });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("passed");
    expect(taps).toEqual(["25,40"]);
  });

  test("--strict-cache passes on a valid recording with zero model calls", async () => {
    await record();
    const { model, agent } = mockModel();
    const { result } = await runAgentFlow(withLogin, {
      replayCache: { dir: cacheDir },
      strictCache: true,
      agent,
    });
    expect(result.status).toBe("passed");
    expect(model.calls).toBe(0);
  });

  test("--strict-cache fails with REPLAY_CACHE_MISS without calling the model or writing", async () => {
    const { model, agent } = mockModel();
    const { result, thrown, taps } = await runAgentFlow(withLogin, {
      replayCache: { dir: cacheDir, mode: "strict" },
      agent,
    });
    expect(result.status).toBe("failed");
    expect(expectReplayError(thrown, "REPLAY_CACHE_MISS").cacheDir).toBe(cacheDir);
    expect(model.calls).toBe(0);
    expect(taps).toEqual([]);
    expect(existsSync(cacheDir)).toBe(false);
  });

  test("--strict-cache fails with REPLAY_STALE when the UI changed, keeping the recording", async () => {
    await record();
    const before = snapshotDir(cacheDir);
    const { model, agent } = mockModel();
    const { result, thrown } = await runAgentFlow(withoutLogin, {
      replayCache: { dir: cacheDir },
      strictCache: true,
      agent,
    });
    expect(result.status).toBe("failed");
    expectReplayError(thrown, "REPLAY_STALE");
    expect(model.calls).toBe(0);
    expect(snapshotDir(cacheDir)).toEqual(before);
  });

  test("--no-cache ignores a valid recording, calls the model and records again", async () => {
    await record();
    const before = snapshotDir(cacheDir);
    const config: ProvConfig = { replayCache: { dir: cacheDir } };
    applyReplayCacheOverrides(config, { platforms: [], noCache: true });
    const { model, agent } = mockModel();
    const { result } = await runAgentFlow(withLogin, { replayCache: config.replayCache, agent });
    expect(result.status).toBe("passed");
    expect(model.calls).toBe(1);
    expect(Object.keys(snapshotDir(cacheDir))).toEqual(Object.keys(before));
  });

  test("createFlowAgent() inside a flow inherits the run's strict mode and cache dir", async () => {
    const { model, agent } = mockModel();
    const { driver } = fakeDriver(withLogin);
    let thrown: unknown;
    const result = await executeFlow(
      flow("login", async ({ app, platform }) => {
        // An explicit read-write mode must not let a strict run reach the model.
        const own = createFlowAgent({
          flowName: "login",
          platform,
          app,
          cacheMode: "read-write",
          provider: agent,
        });
        await own.act("log in").catch((error: unknown) => {
          thrown = error;
          throw error;
        });
      }),
      driver,
      engineConfig({ replayCache: { dir: cacheDir }, strictCache: true }),
    );
    expect(result.status).toBe("failed");
    expect(expectReplayError(thrown, "REPLAY_CACHE_MISS").cacheDir).toBe(cacheDir);
    expect(model.calls).toBe(0);
  });

  test("a flow that never touches ctx.agent writes nothing", async () => {
    const { driver } = fakeDriver(withLogin);
    const result = await executeFlow(
      flow("no agent", async ({ expect: e }) => e({ testID: "title" }).toBeVisible()),
      driver,
      engineConfig({ replayCache: { dir: cacheDir } }),
    );
    expect(result.status).toBe("passed");
    expect(existsSync(cacheDir)).toBe(false);
  });
});

describe("agent.assert and agent.extract(prompt, schema)", () => {
  const app = createPromiseApp(fakeDriver(withLogin).driver, "https://app.test", {
    parse: parseAndroidAgentHierarchy,
    defaults: quick,
  });

  function agentWith(answer: object): FlowAgent {
    return createFlowAgent({
      flowName: "extract",
      platform: "web",
      app,
      executor: { act: async () => ({ actions: [] }) },
      askFn: async () => answer,
    });
  }

  test("assert passes or throws like verify", async () => {
    expect(await agentWith({ passed: true, reason: "ok" }).assert("logged in")).toEqual({
      passed: true,
      reason: "ok",
    });
    expect(await rejectionOf(agentWith({ passed: false, reason: "no" }).assert("logged in"))).toBe(
      'agent.verify("logged in") failed: no',
    );
  });

  test("extract decodes with the schema and rejects a mismatch", async () => {
    const Order = Schema.Struct({ total: Schema.Finite });
    expect(await agentWith({ total: 42 }).extract("order total", Order)).toEqual({ total: 42 });
    expect(await rejectionOf(agentWith({ total: "42" }).extract("order total", Order))).toContain(
      "total",
    );
  });
});

describe("spana test replay-cache flags", () => {
  function parse(args: string[]): { flags: ReplayCacheFlags; rest: string[] } {
    const flags: ReplayCacheFlags = {};
    const rest: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      const used = readReplayCacheFlag(arg, args[i + 1], flags);
      if (used > 0) i += used - 1;
      else rest.push(arg);
    }
    return { flags, rest };
  }

  test("parses --strict-cache --no-cache --cache-dir and keeps the flow path", () => {
    const { flags, rest } = parse([
      "--strict-cache",
      "--no-cache",
      "--cache-dir",
      "/tmp/agent-cache",
      "flows/login.flow.ts",
    ]);
    expect(flags).toEqual({ strictCache: true, noCache: true, cacheDir: "/tmp/agent-cache" });
    expect(rest).toEqual(["flows/login.flow.ts"]);
    expect(validateOptions({ platforms: [], ...flags })).toContain(
      "Cannot use --strict-cache with --no-cache",
    );
  });

  test("maps flags onto replayCache, keeping config values they do not set", () => {
    const strict: ProvConfig = { replayCache: { dir: "from-config" } };
    applyReplayCacheOverrides(strict, { platforms: [], strictCache: true });
    expect(strict.replayCache).toEqual({ dir: "from-config", mode: "strict" });

    const refresh: ProvConfig = { replayCache: { mode: "off" } };
    applyReplayCacheOverrides(refresh, { platforms: [], noCache: true, cacheDir: "elsewhere" });
    expect(refresh.replayCache).toEqual({ mode: "refresh", dir: "elsewhere" });

    const untouched: ProvConfig = {};
    applyReplayCacheOverrides(untouched, { platforms: [] });
    expect(untouched.replayCache).toBeUndefined();
  });

  test("forwards the flags to worker processes with an absolute cache dir", () => {
    const args = buildWorkerCliArgs({
      cliEntrypoint: "spana.js",
      flowPaths: [],
      platforms: ["web"],
      workerCount: 1,
      strictCache: true,
      cacheDir: "rel/cache",
    });
    expect(args).toContain("--strict-cache");
    expect(args).not.toContain("--no-cache");
    expect(args[args.indexOf("--cache-dir") + 1]).toBe(join(process.cwd(), "rel/cache"));
  });

  test("spana cache ls marks unverified recordings and unreadable files", () => {
    const table = formatCacheInspectTable({
      cacheDir: "/c",
      exists: true,
      entryCount: 1,
      entries: [
        {
          key: "k",
          filePath: "/c/k.json",
          flowName: "login",
          platform: "web",
          goal: "log in",
          actionCount: 1,
          recordedAt: "2026-12-21T00:00:00.000Z",
          verifiedBy: "",
          verified: false,
        },
      ],
      unreadable: ["/c/broken.json"],
    });
    expect(table).toContain("1 entries (0 verified)");
    expect(table).toContain("⚠ unverified");
    expect(table).toContain("✗ /c/broken.json");
  });
});
