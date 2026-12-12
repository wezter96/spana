import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  buildObscuraSpawnEnv,
  installObscura,
  launchObscura,
  obscuraInstallDir,
} from "./obscura.js";
import {
  buildEngineConfig,
  getWebLaunchGroupKey,
  resolveCdpWarmBrowser,
  resolveWebEngine,
} from "../runtime/local.js";
import type { ProvConfig } from "../schemas/config.js";
import { createCoordinator, resetObscuraAxeWarningForTest } from "../smart/coordinator.js";
import type { DomChannel } from "../channels/dom-channel.js";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "./raw-driver.js";
import { rejectionOf } from "../testing/rejection-of.js";

function createObscuraTestDriver(overrides: Partial<RawDriverService>): RawDriverService {
  return {
    dumpHierarchy: () => Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: () => Effect.void,
    takeScreenshot: () => Effect.succeed(new Uint8Array()),
    getDeviceInfo: () =>
      Effect.succeed({
        platform: "web",
        deviceId: "obscura-test",
        name: "Obscura",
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
    back: () => Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "not implemented" })),
    ...overrides,
  };
}

describe('engine "obscura"', () => {
  let dir: string;
  const saved = { browsers: process.env["SPANA_BROWSERS_PATH"], path: process.env["PATH"] };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "spana-obscura-test-"));
    process.env["SPANA_BROWSERS_PATH"] = dir;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved.browsers === undefined) delete process.env["SPANA_BROWSERS_PATH"];
    else process.env["SPANA_BROWSERS_PATH"] = saved.browsers;
    process.env["PATH"] = saved.path;
  });

  test("a download whose checksum does not match is refused and leaves nothing in the cache", async () => {
    const fetchFn: typeof fetch = Object.assign(
      async () => new Response("not the release archive"),
      { preconnect: fetch.preconnect },
    );
    const supported = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64"];
    if (!supported.includes(`${process.platform}-${process.arch}`)) return;
    expect(await rejectionOf(installObscura({ fetchFn }))).toMatch(/refusing to install/);
    expect(existsSync(obscuraInstallDir())).toBe(false);
    expect(readdirSync(dir).filter((n) => n.startsWith(".install-"))).toEqual([]);
  });

  test("a ready file from another process (wrong pid) is refused", async () => {
    if (process.platform === "win32") return;
    // A fake obscura that publishes a ready record naming pid 1 instead of itself.
    const fake = join(dir, "fake-obscura");
    writeFileSync(
      fake,
      `#!/bin/sh
while [ "$1" != "--ready-file" ]; do shift; done
printf '{"pid":1,"host":"127.0.0.1","port":9,"websocket_path":"/devtools/browser"}' > "$2"
sleep 5
`,
    );
    chmodSync(fake, 0o755);
    expect(
      await rejectionOf(launchObscura({ executablePath: fake, launchTimeout: 3_000 })),
    ).toMatch(/unexpected ready record/);
  });

  test("a missing binary is an error that names spana install obscura (no Chromium fallback)", async () => {
    process.env["PATH"] = dir;
    expect(await rejectionOf(launchObscura())).toMatch(/spana install obscura/);
  });

  test("runs on the Direct CDP path, never warm, in its own launch group", () => {
    const obscura = { execution: { web: { engine: "obscura", warmBrowser: true } } } as ProvConfig;
    const chromium = { execution: { web: { engine: "cdp", warmBrowser: false } } } as ProvConfig;
    expect(resolveWebEngine(obscura)).toBe("cdp");
    expect(resolveCdpWarmBrowser(obscura)).toBe(false);
    expect(getWebLaunchGroupKey(obscura)).not.toBe(getWebLaunchGroupKey(chromium));
  });

  test("taps skip the animation-frame wait on obscura unless the config or env sets it", () => {
    const savedFrames = process.env["SPANA_ACTION_STABLE_FRAMES"];
    delete process.env["SPANA_ACTION_STABLE_FRAMES"];
    try {
      const frames = (config: ProvConfig) =>
        buildEngineConfig("", "web", JSON.parse, config).coordinatorConfig.defaults
          ?.actionStableFrames;
      const obscura = { execution: { web: { engine: "obscura" } } } as ProvConfig;
      expect(frames(obscura)).toBe(0);
      expect(frames({ execution: { web: { engine: "cdp" } } })).toBeUndefined();
      expect(frames({ ...obscura, defaults: { actionStableFrames: 2 } })).toBe(2);
      process.env["SPANA_ACTION_STABLE_FRAMES"] = "1";
      expect(frames(obscura)).toBeUndefined();
    } finally {
      if (savedFrames === undefined) delete process.env["SPANA_ACTION_STABLE_FRAMES"];
      else process.env["SPANA_ACTION_STABLE_FRAMES"] = savedFrames;
    }
  });

  test("obscura defaults checkHitTest: false and webEngine: 'obscura', and forwards caCertPath via SSL_CERT_FILE", () => {
    const obscura = {
      execution: { web: { engine: "obscura", caCertPath: "/tmp/dev-ca.pem" } },
    } as ProvConfig;
    const chromium = { execution: { web: { engine: "cdp" } } } as ProvConfig;

    const obsCfg = buildEngineConfig("", "web", JSON.parse, obscura).coordinatorConfig;
    const chrCfg = buildEngineConfig("", "web", JSON.parse, chromium).coordinatorConfig;
    expect(obsCfg.defaults?.checkHitTest).toBe(false);
    expect(obsCfg.webEngine).toBe("obscura");
    expect(chrCfg.defaults?.checkHitTest).toBeUndefined();
    expect(chrCfg.webEngine).toBeUndefined();

    const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const envWithCa = buildObscuraSpawnEnv("/tmp/dev-ca.pem", baseEnv);
    expect(envWithCa["SSL_CERT_FILE"]).toBe("/tmp/dev-ca.pem");
    expect(baseEnv["SSL_CERT_FILE"]).toBeUndefined();
    expect(buildObscuraSpawnEnv(undefined, baseEnv)).toBe(baseEnv);

    const obscuraNoCa = { execution: { web: { engine: "obscura" } } } as ProvConfig;
    expect(getWebLaunchGroupKey(obscura)).not.toBe(getWebLaunchGroupKey(obscuraNoCa));
  });

  test("coordinator skips elementFromPoint hit-test and post-tap guard when checkHitTest is false", async () => {
    const waitOptsSeen: Array<Record<string, unknown>> = [];
    let checkTapGuardCalls = 0;
    let tapCalls = 0;

    const domChannel: DomChannel = {
      kind: "cdp",
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      query: async () => [],
      tapDom: async () => false,
      supportsInlineTapGuard: () => true,
      checkTapGuard: async () => {
        checkTapGuardCalls += 1;
        return false;
      },
      waitForSelector: async (_sel, opts) => {
        waitOptsSeen.push(opts ? { ...opts } : {});
        return [
          {
            rect: { x: 10, y: 10, width: 80, height: 30 },
            clickPoint: { x: 50, y: 25 },
            scrollX: 0,
            scrollY: 0,
            devicePixelRatio: 1,
            viewportWidth: 1280,
            viewportHeight: 720,
            text: "Continue",
            role: "button",
            visible: true,
            enabled: true,
            clickable: true,
          },
        ];
      },
      evaluate: async () => {
        throw new Error("not implemented");
      },
    };
    const fakeDriver = createObscuraTestDriver({
      tapAtCoordinate: () =>
        Effect.sync(() => {
          tapCalls += 1;
        }),
      domChannel,
    });

    const coord = createCoordinator(fakeDriver, {
      parse: JSON.parse,
      platform: "web",
      webEngine: "obscura",
      defaults: { platform: "web", actionStableFrames: 0, checkHitTest: false },
    });

    await Effect.runPromise(coord.tap({ testID: "continue" }));
    expect(tapCalls).toBe(1);
    expect(checkTapGuardCalls).toBe(0);
    expect(waitOptsSeen).toHaveLength(1);
    expect(waitOptsSeen[0]?.["checkHitTest"]).toBe(false);
    expect(waitOptsSeen[0]?.["armTapGuard"]).toBeUndefined();
  });

  test("runAccessibilityAudit warns once on engine 'obscura' that layout-dependent axe rules cannot be trusted", async () => {
    resetObscuraAxeWarningForTest();
    const warnSpy = spyOn(console, "warn");

    try {
      const domChannel: DomChannel = {
        kind: "cdp",
        isConnected: () => true,
        connect: async () => {},
        disconnect: async () => {},
        query: async () => [],
        tapDom: async () => false,
        evaluate: async <T = unknown>() => [] as unknown as T,
      };
      const fakeDriver = createObscuraTestDriver({
        domChannel,
      });

      const obsCoord = createCoordinator(fakeDriver, {
        parse: JSON.parse,
        platform: "web",
        webEngine: "obscura",
      });
      await Effect.runPromise(obsCoord.runAccessibilityAudit("web"));
      await Effect.runPromise(obsCoord.runAccessibilityAudit("web"));
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toMatch(
        /obscura.*DOM\/ARIA.*color-contrast/i,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
