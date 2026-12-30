import { describe, expect, test } from "bun:test";
import type { SpanaBridgeChannel } from "../channels/bridge-server.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { validateConfig, type ProvConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  buildEngineConfig,
  disconnectBridgeQuietly,
  disconnectBridgeSafe,
  getWebDriverReuseKey,
  maybeStartBridge,
  resolveOptionalPath,
} from "./local.js";

function fakeBridge(disconnect: () => Promise<void>): SpanaBridgeChannel {
  return uncheckedCast<SpanaBridgeChannel>({ disconnect });
}

describe("local runtime helpers", () => {
  test("resolveOptionalPath resolves only defined non-empty paths", () => {
    const seen: string[] = [];
    const resolve = (path: string) => {
      seen.push(path);
      return `/config/${path}`;
    };
    expect(resolveOptionalPath("artifact.bin", resolve)).toBe("/config/artifact.bin");
    expect(resolveOptionalPath("", resolve)).toBeUndefined();
    expect(resolveOptionalPath(undefined, resolve)).toBeUndefined();
    expect(seen).toEqual(["artifact.bin"]);
  });

  test("disconnectBridgeSafe propagates failures while disconnectBridgeQuietly swallows them", async () => {
    const calls: string[] = [];
    const failing = fakeBridge(async () => {
      calls.push("failing");
      throw new Error("disconnect failed");
    });
    const missing = undefined;

    expect(await rejectionOf(disconnectBridgeSafe(failing))).toBe("disconnect failed");
    await disconnectBridgeQuietly(failing);
    await disconnectBridgeSafe(missing);
    await disconnectBridgeQuietly(missing);
    expect(calls).toEqual(["failing", "failing"]);
  });

  test("maybeStartBridge is omitted by default and an app-level disabled bridge overrides global config", async () => {
    expect(await maybeStartBridge()).toBeUndefined();
    expect(await maybeStartBridge(undefined, { enabled: false })).toBeUndefined();
    expect(await maybeStartBridge({ enabled: false }, { enabled: true })).toBeUndefined();
  });

  test("validateConfig accepts explicit bridge port zero for ephemeral loopback listeners", () => {
    const config = validateConfig({ execution: { bridge: { port: 0 } } });
    expect(config.execution?.bridge?.port).toBe(0);
  });

  test("maybeStartBridge treats explicit port zero as configured and starts on an ephemeral loopback port", async () => {
    const originalToken = process.env["SPANA_BRIDGE_TOKEN"];
    delete process.env["SPANA_BRIDGE_TOKEN"];
    let channel: SpanaBridgeChannel | undefined;
    try {
      channel = await maybeStartBridge({ port: 0 });
      expect(channel).toBeDefined();
      expect(channel?.port).not.toBe(0);
      expect(channel?.port).toBeGreaterThan(0);
      expect(channel?.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/?$/);
    } finally {
      await channel?.disconnect();
      if (originalToken === undefined) delete process.env["SPANA_BRIDGE_TOKEN"];
      else process.env["SPANA_BRIDGE_TOKEN"] = originalToken;
    }
  });
});

describe("buildEngineConfig", () => {
  test("maps exact timeout, coordinator, artifact, hook, and platform config fields", () => {
    const artifacts = { screenshots: true, trace: false };
    const launchOptions = { clearState: true };
    const hooks = { beforeAll: async () => {} };
    const visualRegression = { threshold: 0.1 };
    const replayCache = { mode: "read-write" as const };
    const networkCassette = { mode: "replay" as const, match: "**/api/**" };
    const agent = { model: "gpt-test" };
    const storybook = { url: "http://localhost:6006" };
    const config = uncheckedCast<ProvConfig>({
      defaults: {
        waitTimeout: 1_200,
        pollInterval: 15,
        settleTimeout: 35,
        initialPollInterval: 5,
        tapMode: "fast",
        failFastWhenIdle: true,
        idleQuietMs: 22,
        idleStreams: ["network"],
        fillVerifyMs: 7,
        waitForIdleTimeout: 100,
        typingDelay: 3,
        hierarchyCacheTtl: 9,
      },
      execution: {
        web: { autoLaunch: false, storybook, networkCassette },
      },
      artifacts,
      launchOptions,
      hooks,
      visualRegression,
      replayCache,
      agent,
    });

    const engine = buildEngineConfig("app-id", "web", JSON.parse, config, {
      width: 640,
      height: 480,
    });

    expect(engine.appId).toBe("app-id");
    expect(engine.platform).toBe("web");
    expect(engine.autoLaunch).toBe(false);
    expect(engine.flowTimeout).toBe(12_000);
    expect(engine.artifactConfig).toBe(artifacts);
    expect(engine.launchOptions).toBe(launchOptions);
    expect(engine.hooks).toBe(hooks);
    expect(engine.storybook).toBe(storybook);
    expect(engine.visualRegression).toBe(visualRegression);
    expect(engine.replayCache).toBe(replayCache);
    expect(engine.networkCassette).toBe(networkCassette);
    expect(engine.agent).toBe(agent);
    expect(engine.coordinatorConfig.waitForIdleTimeout).toBe(100);
    expect(engine.coordinatorConfig.typingDelay).toBe(3);
    expect(engine.coordinatorConfig.hierarchyCacheTtl).toBe(9);
    expect(engine.coordinatorConfig.screenWidth).toBe(640);
    expect(engine.coordinatorConfig.screenHeight).toBe(480);
    expect(engine.coordinatorConfig.defaults).toMatchObject({
      timeout: 1_200,
      pollInterval: 15,
      settleTimeout: 35,
      initialPollInterval: 5,
      tapMode: "fast",
      failFastWhenIdle: true,
      idleQuietMs: 22,
      idleStreams: ["network"],
      fillVerifyMs: 7,
      platform: "web",
    });
  });
});

describe("getWebDriverReuseKey", () => {
  test("includes exact context-affecting values and preserves false/null distinction", () => {
    const config = uncheckedCast<ProvConfig>({
      apps: {
        web: {
          url: ({ workerIndex, parallelIndex }: { workerIndex: number; parallelIndex: number }) =>
            `http://worker-${workerIndex}-parallel-${parallelIndex}.test`,
        },
      },
      defaults: {
        locale: "sv-SE",
        disableAnimations: true,
      },
      execution: {
        web: {
          viewport: { width: 320, height: 240, deviceScaleFactor: 3 },
          device: {
            viewport: { width: 800, height: 600 },
            mobile: true,
            hasTouch: true,
            userAgent: "device-agent",
          },
          mobile: false,
          hasTouch: false,
          instantAnimations: false,
          httpCredentials: { username: "u", password: "p" },
          colorScheme: "dark",
        },
      },
      artifacts: { trace: true },
    });

    const parsed: unknown = JSON.parse(getWebDriverReuseKey(config, 3));
    expect(parsed).toMatchObject({
      baseUrl: "http://worker-3-parallel-3.test",
      viewport: { width: 320, height: 240 },
      deviceScaleFactor: 3,
      mobile: false,
      isMobile: false,
      hasTouch: false,
      userAgent: "device-agent",
      httpCredentials: { username: "u", password: "p" },
      locale: "sv-SE",
      colorScheme: "dark",
      instantAnimations: false,
      navigationTimeout: 30_000,
      recordHar: { content: "omit" },
    });
  });

  test("uses the default base URL and emits stable keys for unchanged reuse inputs", () => {
    const base = uncheckedCast<ProvConfig>({ execution: { web: { engine: "cdp" } } });
    const mobile = uncheckedCast<ProvConfig>({
      execution: { web: { engine: "cdp", mobile: true } },
    });

    const baseKey = getWebDriverReuseKey(base, 0);
    expect(JSON.parse(baseKey)).toMatchObject({ baseUrl: "http://localhost:3000" });
    expect(getWebDriverReuseKey(base, 0)).toBe(baseKey);
    expect(getWebDriverReuseKey(base, 1)).toBe(baseKey);
    expect(getWebDriverReuseKey(mobile, 0)).not.toBe(baseKey);
  });
});
