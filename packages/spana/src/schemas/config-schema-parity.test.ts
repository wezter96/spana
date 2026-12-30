import { describe, expect, test } from "bun:test";
import { validateConfig, type AppConfig, type ProvConfig } from "./config.js";

describe("config schema parity with TypeScript types", () => {
  test("accepts every AppConfig and defaults key exported in ProvConfig", () => {
    // Exhaustive `satisfies Required<...>` guarantees any future TS key added to
    // AppConfig or ProvConfig["defaults"] must also be added here and in the config schema.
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
      apksimBinaryPath: "/usr/local/bin/apksim",
      apksimControlPort: 7001,
      apksimHeadless: true,
      slim: false,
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
      reuseRunningApp: true,
      warmAgent: true,
      warmApksim: false,
      oNegative: { reuseRunningApp: true },
      nativeBridge: { port: 48200, reuseRunningApp: true },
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
      virtualClock: {
        time: "2026-01-01T00:00:00Z",
        autoAdvanceDebouncesMs: 2000,
        autoAdvanceOnWaitForIdle: false,
      },
    } satisfies Required<NonNullable<ProvConfig["defaults"]>>;

    const parsed = validateConfig({
      defaults: fullDefaults,
      apps: {
        android: fullAndroid,
        ios: fullIos,
      },
    });

    expect(parsed.defaults?.disableAnimations).toBe(true);
    expect(parsed.defaults?.virtualClock).toEqual(fullDefaults.virtualClock);
    expect(parsed.apps?.android?.agentJarPath).toBe("/tmp/spana-android-agent.jar");
    expect(parsed.apps?.android?.reuseRunningApp).toBe(true);
    expect(parsed.apps?.android?.warmAgent).toBe(true);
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

  test("accepts apksim, simslim and hydrated web execution keys", () => {
    const parsed = validateConfig({
      apps: {
        android: { packageName: "com.example.app", engine: "apksim", apksimHeadless: false },
        ios: { bundleId: "com.example.ios", slim: true },
      },
      execution: {
        web: {
          contextIsolation: "hydrated",
          hydratedResetScript: "window.__spanaReset?.()",
          autoLaunch: false,
        },
        android: { autoLaunch: false },
      },
    });
    expect(parsed.apps?.android?.engine).toBe("apksim");
    expect(parsed.apps?.ios?.slim).toBe(true);
    expect(parsed.execution?.web?.contextIsolation).toBe("hydrated");
    expect(parsed.execution?.web?.autoLaunch).toBe(false);
    expect(parsed.execution?.android?.autoLaunch).toBe(false);
    expect(() => validateConfig({ execution: { android: { launch: false } } })).toThrow();
  });

  test("accepts execution.ftlc config options and rejects invalid values", () => {
    const autoCfg = validateConfig({
      execution: {
        ftlc: { enabled: "auto", binaryPath: "/tmp/spana-ftlc", browsers: 2 },
      },
    });
    expect(autoCfg.execution?.ftlc).toEqual({
      enabled: "auto",
      binaryPath: "/tmp/spana-ftlc",
      browsers: 2,
    });
    expect(
      validateConfig({ execution: { ftlc: { enabled: true } } }).execution?.ftlc?.enabled,
    ).toBe(true);
    expect(
      validateConfig({ execution: { ftlc: { enabled: false } } }).execution?.ftlc?.enabled,
    ).toBe(false);
    expect(() => validateConfig({ execution: { ftlc: { enabled: "maybe" } } })).toThrow();
    expect(() => validateConfig({ execution: { ftlc: { browsers: 0 } } })).toThrow();
  });

  test("accepts web execution engine: bidi", () => {
    const parsed = validateConfig({
      execution: {
        web: {
          browser: "firefox",
          engine: "bidi",
          contextIsolation: "hot-cache",
          wsEndpoint: "ws://127.0.0.1:9222/session",
        },
      },
    });
    expect(parsed.execution?.web?.engine).toBe("bidi");
    expect(parsed.execution?.web?.browser).toBe("firefox");
    expect(parsed.execution?.web?.contextIsolation).toBe("hot-cache");
  });

  test("accepts web execution engine: blood-browser", () => {
    const parsed = validateConfig({
      execution: {
        web: {
          engine: "blood-browser",
          headless: true,
        },
      },
    });
    expect(parsed.execution?.web?.engine).toBe("blood-browser");
  });

  test("accepts every replayCache key and mode, rejects unknown ones", () => {
    const replayCache = {
      mode: "refresh" as const,
      dir: "./.spana/agent-cache",
    } satisfies Required<NonNullable<ProvConfig["replayCache"]>>;
    expect(validateConfig({ replayCache }).replayCache).toEqual(replayCache);
    for (const mode of ["read-write", "strict", "refresh", "off"] as const) {
      expect(validateConfig({ replayCache: { mode } }).replayCache?.mode).toBe(mode);
    }
    expect(() => validateConfig({ replayCache: { mode: "lenient" } })).toThrow();
    expect(() => validateConfig({ replayCache: { strict: true } })).toThrow();
  });

  test("accepts safari browser and safaridriver engine", () => {
    const parsed = validateConfig({
      platforms: ["web"],
      execution: {
        web: {
          browser: "safari",
          engine: "safaridriver",
          contextIsolation: "hot-cache",
        },
      },
      projects: [{ name: "safari", browser: "safari" }],
    });
    expect(parsed.execution?.web?.browser).toBe("safari");
    expect(parsed.execution?.web?.engine).toBe("safaridriver");
    expect(parsed.projects?.[0]?.browser).toBe("safari");
  });

  test("accepts macos, windows, android-tv, and tvos apps and platform entries", () => {
    const parsed = validateConfig({
      platforms: ["macos", "windows", "android-tv", "tvos"],
      apps: {
        macos: {
          bundleId: "com.apple.Calculator",
          appName: "Calculator",
          appPath: "/System/Applications/Calculator.app",
          engine: "background",
          computerUsePath: "./tools/computer-use",
        },
        windows: {
          appPath: "C:\\Windows\\notepad.exe",
          windowTitle: "Notepad",
          engine: "uia",
        },
        "android-tv": {
          packageName: "com.example.tv",
          activity: ".MainActivity",
          deviceId: "emulator-5554",
          engine: "agent",
        },
        tvos: {
          bundleId: "com.example.tvos",
          udid: "TV-SIM-1",
          wdaUrl: "http://127.0.0.1:8100",
          engine: "wda",
        },
      },
    });
    expect(parsed.platforms).toEqual(["macos", "windows", "android-tv", "tvos"]);
    expect(parsed.apps?.macos?.engine).toBe("background");
    expect(parsed.apps?.windows?.engine).toBe("uia");
    expect(parsed.apps?.["android-tv"]?.packageName).toBe("com.example.tv");
    expect(parsed.apps?.tvos?.engine).toBe("wda");
  });
});
