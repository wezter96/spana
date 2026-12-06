import { describe, expect, test } from "bun:test";
import { validateConfig, type AppConfig, type ProvConfig } from "./config.js";

describe("config schema parity with TypeScript types", () => {
  test("accepts every AppConfig and defaults key exported in ProvConfig", () => {
    // Exhaustive `satisfies Required<...>` guarantees any future TS key added to
    // AppConfig or ProvConfig["defaults"] must also be added here and in Zod.
    const fullAndroid = {
      url: "http://localhost:3000",
      packageName: "com.example.app",
      bundleId: "com.example.app",
      appPath: "./app.apk",
      signing: { teamId: "TEAM123" },
      webkitInspectorUrl: "http://127.0.0.1:9221",
      webkitInspectorPort: 9221,
      cdpPort: 9222,
      locale: "en_US",
      engine: "auto" as const,
      inputEngine: "auto" as const,
      tapStrategy: "actions" as const,
      agentSimDevice: "p",
      reduceMotion: true,
      disableAnimations: true,
      agentJarPath: "/tmp/spana-android-agent.jar",
      hidBinaryPath: "/tmp/spana-ios-hid",
      hidSourcePath: "/tmp/SpanaIosHid.swift",
      abilityName: "EntryAbility",
      webDebuggingPort: 9222,
      hdcTarget: "127.0.0.1:5555",
      syncInput: false,
      screenshotFormat: "jpeg" as const,
      screenshotQuality: 80,
      bridge: { enabled: true },
    } satisfies Required<AppConfig>;

    const fullIos: AppConfig = {
      bundleId: "com.example.ios",
      engine: "agent-sim",
      inputEngine: "wda",
      tapStrategy: "wda",
      agentSimDevice: "pool1",
      reduceMotion: true,
      disableAnimations: true,
      screenshotFormat: "png",
    };

    const fullDefaults = {
      waitTimeout: 30_000,
      pollInterval: 200,
      settleTimeout: 300,
      retries: 0,
      waitForIdleTimeout: 0,
      typingDelay: 0,
      typingFrequency: 30,
      initialPollInterval: 50,
      hierarchyCacheTtl: 100,
      snapshotMaxDepth: 100,
      retryDelay: 0,
      workers: 4,
      processes: 1,
      maxWorkersPerProcess: 8,
      tapMode: "native" as const,
      locale: "en_US",
      disableAnimations: true,
      failFastWhenIdle: false,
      idleQuietMs: 250,
      idleStreams: "busy" as const,
      actionStableFrames: 1,
      fillVerifyMs: 12,
      timingsFile: "./timings.json",
      toPassTimeout: 5000,
    } satisfies Required<NonNullable<ProvConfig["defaults"]>>;

    const parsed = validateConfig({
      defaults: fullDefaults,
      apps: {
        android: fullAndroid,
        ios: fullIos,
      },
    });

    expect(parsed.defaults?.disableAnimations).toBe(true);
    expect(parsed.apps?.android?.agentJarPath).toBe("/tmp/spana-android-agent.jar");
    expect(parsed.apps?.ios?.engine).toBe("agent-sim");
    expect(parsed.apps?.ios?.inputEngine).toBe("wda");
    expect(parsed.apps?.ios?.reduceMotion).toBe(true);
  });

  test("accepts ios engine: wda as well", () => {
    const parsed = validateConfig({
      apps: { ios: { bundleId: "com.example.ios", engine: "wda", inputEngine: "hid" } },
    });
    expect(parsed.apps?.ios?.engine).toBe("wda");
    expect(parsed.apps?.ios?.inputEngine).toBe("hid");
  });
});
