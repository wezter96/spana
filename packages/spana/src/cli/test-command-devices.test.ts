import { describe, expect, test } from "bun:test";
import type { CloudProvider } from "../cloud/provider.js";
import type { DiscoveredDevice } from "../device/discover.js";
import type { RuntimeHandle } from "../runtime/types.js";
import type { Platform } from "../schemas/selector.js";
import {
  reportToCloudProvider,
  resolveAppiumSessionSetup,
  resolveTargetDevice,
} from "./test-command-devices.js";

function device(platform: Platform, id: string): DiscoveredDevice {
  return { platform, id, name: id, type: "device", state: "available" };
}

function runtime(metadata: RuntimeHandle["metadata"]): Pick<RuntimeHandle, "metadata"> {
  return { metadata };
}

function appiumRuntime(
  sessionId: string,
  sessionCaps?: Record<string, unknown>,
): Pick<RuntimeHandle, "metadata"> {
  return runtime({
    platform: "android",
    mode: "appium",
    provider: "fake-cloud",
    sessionId,
    ...(sessionCaps === undefined ? {} : { sessionCaps }),
  });
}

function passingCloudHelper(cleanup: () => void) {
  return {
    prepareCapabilities: async (_platform: Platform, caps: Record<string, unknown>) => caps,
    cleanup: async () => cleanup(),
  };
}

function recordingProvider(events: string[], fail = false): CloudProvider {
  return {
    name: () => "Fake Cloud",
    createHelper: () => {
      throw new Error("not used");
    },
    extractMeta: (sessionId, caps, meta) => {
      events.push(`extract:${sessionId}:${String(caps["marker"])}`);
      meta["session"] = sessionId;
    },
    reportResult: async (appiumUrl, meta, result) => {
      if (fail) throw new Error("report unavailable");
      events.push(`report:${appiumUrl}:${meta["session"]}:${result.passed}:${result.name}`);
    },
  };
}

describe("resolveTargetDevice", () => {
  test("uses the discovered platform when no CLI platform was supplied", async () => {
    const target = device("android", "android-1");
    const result = await resolveTargetDevice("android-1", [], [], {
      findDevice: (id) => (id === target.id ? target : null),
    });

    if (!result.ok) throw new Error("expected target device resolution to succeed");
    expect(result.device).toBe(target);
    expect(result.platforms).toEqual(["android"]);
  });

  test("rejects a device outside the explicitly selected platforms", async () => {
    const lines: string[] = [];
    const result = await resolveTargetDevice("ios-1", ["android", "web"], ["android"], {
      findDevice: () => device("ios", "ios-1"),
      log: (line) => lines.push(line),
    });

    expect(result).toEqual({ ok: false, success: false });
    expect(lines).toEqual(['Device "ios-1" is ios, but --platform android,web was specified.']);
  });

  test("lists exactly the injected available devices when the target is absent", async () => {
    const lines: string[] = [];
    const available = [device("web", "web-1"), device("android", "android-1")];
    const discoveries: Platform[][] = [];
    const result = await resolveTargetDevice("missing", [], [], {
      findDevice: () => null,
      discoverDevices: (platforms) => {
        discoveries.push([...platforms]);
        return available;
      },
      log: (line) => lines.push(line),
    });

    expect(result).toEqual({ ok: false, success: false });
    expect(discoveries).toEqual([["web", "android", "ios"]]);
    expect(lines).toEqual([
      'Device "missing" not found. Available devices:',
      `  ${"web-1".padEnd(30)} ${"web".padEnd(8)} device`,
      `  ${"android-1".padEnd(30)} ${"android".padEnd(8)} device`,
    ]);
  });
});

describe("reportToCloudProvider", () => {
  test("reports each appium provider session with the aggregate result", async () => {
    const events: string[] = [];
    const provider = recordingProvider(events);
    await reportToCloudProvider(
      [
        appiumRuntime("one", { marker: "first" }),
        runtime({ platform: "android", mode: "local", provider: "fake-cloud", sessionId: "local" }),
        runtime({ platform: "android", mode: "appium", sessionId: "missing-provider" }),
        runtime({ platform: "android", mode: "appium", provider: "fake-cloud" }),
        appiumRuntime("two", { marker: "second" }),
      ],
      "https://cloud.example/wd/hub",
      { failed: 2 },
      ["android", "ios"],
      { detectProvider: () => provider },
    );

    expect(events.toSorted()).toEqual([
      "extract:one:first",
      "extract:two:second",
      "report:https://cloud.example/wd/hub:one:false:spana android,ios",
      "report:https://cloud.example/wd/hub:two:false:spana android,ios",
    ]);
  });

  test("does nothing when the appium URL has no supported provider", async () => {
    const lines: string[] = [];
    await reportToCloudProvider(
      [appiumRuntime("one")],
      "http://127.0.0.1:4723",
      { failed: 0 },
      ["android"],
      { log: (line) => lines.push(line) },
    );
    expect(lines).toEqual([]);
  });

  test("continues after a provider reporting failure and logs only its message", async () => {
    const events: string[] = [];
    const lines: string[] = [];
    await reportToCloudProvider(
      [appiumRuntime("one")],
      "https://cloud.example/wd/hub",
      { failed: 0 },
      ["android"],
      {
        detectProvider: () => recordingProvider(events, true),
        log: (line) => lines.push(line),
      },
    );

    expect(events).toEqual(["extract:one:undefined"]);
    expect(lines).toEqual(["Warning: Failed to report to fake-cloud: report unavailable"]);
  });
});

describe("resolveAppiumSessionSetup", () => {
  test("uses CLI, environment and config URL precedence without auto-starting", async () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    const setup = await resolveAppiumSessionSetup(
      { appiumUrl: "http://cli" },
      { execution: { appium: { serverUrl: "http://config" } } },
      "appium",
      (fn) => cleanups.push(fn),
      {
        env: { SPANA_APPIUM_URL: "http://env" },
        createCloudHelper: async () => passingCloudHelper(() => {}),
      },
    );

    expect(setup.appiumUrl).toBe("http://cli");
    expect(cleanups).toHaveLength(1);
  });

  test("auto-start ignores configured URLs, forwards launch options, and registers stop", async () => {
    const lines: string[] = [];
    const starts: unknown[] = [];
    let stopped = 0;
    const cleanups: Array<() => Promise<void> | void> = [];
    const setup = await resolveAppiumSessionSetup(
      { appiumAutoStart: true },
      {
        execution: {
          appium: {
            serverUrl: "http://configured",
            autoStartBinary: "appium-custom",
            autoStartArgs: ["--relaxed-security"],
          },
        },
      },
      "appium",
      (fn) => cleanups.push(fn),
      {
        env: { SPANA_APPIUM_URL: "http://env" },
        log: (line) => lines.push(line),
        startAppium: async (opts) => {
          starts.push({ binary: opts.binary, extraArgs: opts.extraArgs });
          opts.log?.("server-line");
          return {
            url: "http://started",
            stop: async () => {
              stopped += 1;
            },
          };
        },
        createCloudHelper: async () => passingCloudHelper(() => {}),
      },
    );

    expect(setup.appiumUrl).toBe("http://started");
    expect(starts).toEqual([{ binary: "appium-custom", extraArgs: ["--relaxed-security"] }]);
    expect(lines).toEqual([
      "Appium auto-start is enabled; ignoring --appium-url / SPANA_APPIUM_URL / execution.appium.serverUrl.",
      "server-line",
    ]);
    for (const cleanup of cleanups) await cleanup();
    expect(stopped).toBe(1);
  });

  test("an explicit false CLI auto-start wins over config", async () => {
    const setup = await resolveAppiumSessionSetup(
      { appiumAutoStart: false },
      { execution: { appium: { autoStart: true, serverUrl: "http://configured" } } },
      "appium",
      () => {},
      { env: {}, createCloudHelper: async () => passingCloudHelper(() => {}) },
    );

    expect(setup.appiumUrl).toBe("http://configured");
  });

  test("creates and cleans up a provider helper only for appium sessions with a URL", async () => {
    const helperCleanups: string[] = [];
    const createdFor: string[] = [];
    const cleanups: Array<() => Promise<void> | void> = [];
    const helper = passingCloudHelper(() => helperCleanups.push("cleanup"));
    const deps = {
      env: {},
      startAppium: async () => {
        throw new Error("local execution must not start Appium");
      },
      createCloudHelper: async (appiumUrl: string) => {
        createdFor.push(appiumUrl);
        return helper;
      },
    };
    const setup = await resolveAppiumSessionSetup(
      {},
      { execution: { appium: { serverUrl: "http://configured" } } },
      "appium",
      (fn) => cleanups.push(fn),
      deps,
    );
    const local = await resolveAppiumSessionSetup(
      {},
      { execution: { appium: { serverUrl: "http://configured", autoStart: true } } },
      "local",
      (fn) => cleanups.push(fn),
      deps,
    );

    expect(setup.cloudHelper).toBe(helper);
    expect(local.appiumUrl).toBe("http://configured");
    expect(local.cloudHelper).toBeUndefined();
    expect(createdFor).toEqual(["http://configured"]);
    for (const cleanup of cleanups) await cleanup();
    expect(helperCleanups).toEqual(["cleanup"]);
  });

  test("provider reporting flags preserve CLI and config overrides", async () => {
    const deps = { env: {} };
    const enabled = await resolveAppiumSessionSetup({}, {}, "local", () => {}, deps);
    const cliDisabled = await resolveAppiumSessionSetup(
      { noProviderReporting: true },
      {},
      "local",
      () => {},
      deps,
    );
    const configDisabled = await resolveAppiumSessionSetup(
      {},
      { execution: { appium: { reportToProvider: false } } },
      "local",
      () => {},
      deps,
    );

    expect(enabled.shouldReportToProvider).toBe(true);
    expect(cliDisabled.shouldReportToProvider).toBe(false);
    expect(configDisabled.shouldReportToProvider).toBe(false);
  });
});
