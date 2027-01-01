import { runEffectPromise } from "../effect/runtime.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import {
  buildObscuraSpawnEnv,
  findObscuraBinary,
  installObscura,
  launchObscura,
  obscuraInstallDir,
} from "./obscura.js";
import { buildEngineConfig, getWebLaunchGroupKey } from "../runtime/local.js";
import { resolveCdpWarmBrowser, resolveWebEngine } from "../runtime/web-prelaunch.js";
import type { ProvConfig } from "../schemas/config.js";
import { createCoordinator, resetObscuraAxeWarningForTest } from "../smart/coordinator.js";
import type { DomChannel, DomWaitForSelectorOptions } from "../channels/dom-channel.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "./raw-driver.js";
import { rejectionOf } from "../testing/rejection-of.js";

function actionStableFramesFor(config: ProvConfig): number | undefined {
  return buildEngineConfig("", "web", JSON.parse, config).coordinatorConfig.defaults
    ?.actionStableFrames;
}

function createObscuraTestDriver(overrides: Partial<RawDriverService>): RawDriverService {
  return {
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
    back: Effect.void,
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

  test("a non-OK release download rejects with its exact HTTP status", async () => {
    const fetchFn: typeof fetch = Object.assign(
      async () => new Response("missing", { status: 418 }),
      { preconnect: fetch.preconnect },
    );
    expect(await rejectionOf(installObscura({ fetchFn }))).toMatch(/obscura download: HTTP 418/);
    expect(readdirSync(dir).filter((name) => name.startsWith(".install-"))).toEqual([]);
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

  function writeExecutable(name: string, script: string): string {
    const file = join(dir, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
    return file;
  }

  function writeReadyFake(name: string, fields: string): string {
    return writeExecutable(
      name,
      `#!/bin/sh
[ "$1" = "serve" ] || exit 1
[ "$2" = "--port" ] || exit 1
[ "$3" = "0" ] || exit 1
[ "$4" = "--host" ] || exit 1
[ "$5" = "127.0.0.1" ] || exit 1
[ "$6" = "--allow-private-network" ] || exit 1
[ "$7" = "--ready-file" ] || exit 1
printf '%s' '{"pid":'"$$"',${fields}}' > "$8"
printf '%s' "$8" > "$0.ready-path"
exec sleep 5
`,
    );
  }

  test("a valid ready record returns exact loopback endpoints and close stops the process", async () => {
    if (process.platform === "win32") return;
    const fake = writeReadyFake(
      "valid-obscura",
      '"host":"127.0.0.1","port":65535,"websocket_path":"/devtools/browser"',
    );
    const handle = await launchObscura({ executablePath: fake, launchTimeout: 1_000 });
    expect(handle.httpEndpoint).toBe("http://127.0.0.1:65535");
    expect(handle.browserWsUrl).toBe("ws://127.0.0.1:65535/devtools/browser");
    expect(handle.reused).toBe(false);
    expect(typeof handle.pid).toBe("number");
    const pid = handle.pid;
    if (pid === undefined) throw new Error("expected an obscura pid");
    const readyFile = readFileSync(`${fake}.ready-path`, "utf8");
    await handle.close();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(dirname(readyFile))).toBe(false);
  });

  test("malformed ready records reject wrong hosts, ports, and websocket paths", async () => {
    if (process.platform === "win32") return;
    const cases = [
      '"host":"0.0.0.0","port":12345,"websocket_path":"/devtools/browser"',
      '"host":"127.0.0.1","port":0,"websocket_path":"/devtools/browser"',
      '"host":"127.0.0.1","port":65536,"websocket_path":"/devtools/browser"',
      '"host":"127.0.0.1","port":12345.5,"websocket_path":"/devtools/browser"',
      '"host":"127.0.0.1","port":12345,"websocket_path":"devtools/browser"',
      '"host":"127.0.0.1","port":12345,"websocket_path":"/bad path"',
    ];
    for (const [index, fields] of cases.entries()) {
      const fake = writeReadyFake(`bad-obscura-${index}`, fields);
      expect(
        await rejectionOf(launchObscura({ executablePath: fake, launchTimeout: 1_000 })),
      ).toMatch(/unexpected ready record/);
    }
  });

  test("startup failures prefer stderr and distinguish exit from timeout", async () => {
    if (process.platform === "win32") return;
    const failing = writeExecutable(
      "failing-obscura",
      "#!/bin/sh\necho exact-startup-failure >&2\nexit 1\n",
    );
    expect(
      await rejectionOf(launchObscura({ executablePath: failing, launchTimeout: 1_000 })),
    ).toMatch(/exact-startup-failure/);
    const quiet = writeExecutable("quiet-obscura", "#!/bin/sh\nexit 1\n");
    expect(
      await rejectionOf(launchObscura({ executablePath: quiet, launchTimeout: 1_000 })),
    ).toMatch(/obscura exited/);
    const noisyTail = writeExecutable(
      "noisy-tail-obscura",
      `#!/bin/sh\nprintf '%s' 'y${"x".repeat(2_100)}' >&2\nexit 1\n`,
    );
    expect(
      await rejectionOf(launchObscura({ executablePath: noisyTail, launchTimeout: 1_000 })),
    ).toContain("x".repeat(2_000));
    const silent = writeExecutable("silent-obscura", "#!/bin/sh\nexec sleep 5\n");
    expect(
      await rejectionOf(launchObscura({ executablePath: silent, launchTimeout: 2 })),
    ).toContain("no ready file after 2 ms");
  });

  test("invalid launch timeouts fail before process discovery", async () => {
    for (const timeout of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      expect(
        await rejectionOf(
          launchObscura({ executablePath: join(dir, "missing"), launchTimeout: timeout }),
        ),
      ).toBe(`launchTimeout must be a finite positive number, got ${timeout}`);
    }
  });

  test("browser discovery requires files, prefers the installed copy, and then searches PATH", () => {
    const exe = process.platform === "win32" ? "obscura.exe" : "obscura";
    const installed = join(obscuraInstallDir(), exe);
    mkdirSync(obscuraInstallDir(), { recursive: true });
    process.env["PATH"] = dir;

    expect(findObscuraBinary()).toBeUndefined();
    writeFileSync(join(dir, exe), "path-copy");
    expect(findObscuraBinary()).toBe(join(dir, exe));
    mkdirSync(installed, { recursive: true });
    expect(findObscuraBinary()).toBe(join(dir, exe));
    rmSync(installed, { recursive: true, force: true });
    writeFileSync(installed, "installed-copy");
    expect(findObscuraBinary()).toBe(installed);
  });

  test("an existing regular installed binary short-circuits without fetching", async () => {
    const exe = join(obscuraInstallDir(), process.platform === "win32" ? "obscura.exe" : "obscura");
    mkdirSync(obscuraInstallDir(), { recursive: true });
    writeFileSync(exe, "already here");
    const fetchFn: typeof fetch = Object.assign(
      async () => {
        throw new Error("must not fetch");
      },
      { preconnect: fetch.preconnect },
    );
    expect(await installObscura({ fetchFn })).toEqual({
      version: "0.2.8",
      executablePath: exe,
      alreadyInstalled: true,
    });
  });

  test("runs on the Direct CDP path, never warm, in its own launch group", () => {
    const obscura: ProvConfig = { execution: { web: { engine: "obscura", warmBrowser: true } } };
    const chromium: ProvConfig = { execution: { web: { engine: "cdp", warmBrowser: false } } };
    expect(resolveWebEngine(obscura)).toBe("cdp");
    expect(resolveCdpWarmBrowser(obscura)).toBe(false);
    expect(getWebLaunchGroupKey(obscura)).not.toBe(getWebLaunchGroupKey(chromium));
  });

  test("taps skip the animation-frame wait on obscura unless the config or env sets it", () => {
    const savedFrames = process.env["SPANA_ACTION_STABLE_FRAMES"];
    delete process.env["SPANA_ACTION_STABLE_FRAMES"];
    try {
      const obscura: ProvConfig = { execution: { web: { engine: "obscura" } } };
      expect(actionStableFramesFor(obscura)).toBe(0);
      expect(actionStableFramesFor({ execution: { web: { engine: "cdp" } } })).toBeUndefined();
      expect(actionStableFramesFor({ ...obscura, defaults: { actionStableFrames: 2 } })).toBe(2);
      process.env["SPANA_ACTION_STABLE_FRAMES"] = "1";
      expect(actionStableFramesFor(obscura)).toBeUndefined();
    } finally {
      if (savedFrames === undefined) delete process.env["SPANA_ACTION_STABLE_FRAMES"];
      else process.env["SPANA_ACTION_STABLE_FRAMES"] = savedFrames;
    }
  });

  test("obscura defaults checkHitTest: false and webEngine: 'obscura', and forwards caCertPath via SSL_CERT_FILE", () => {
    const obscura: ProvConfig = {
      execution: { web: { engine: "obscura", caCertPath: "/tmp/dev-ca.pem" } },
    };
    const chromium: ProvConfig = { execution: { web: { engine: "cdp" } } };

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

    const obscuraNoCa: ProvConfig = { execution: { web: { engine: "obscura" } } };
    expect(getWebLaunchGroupKey(obscura)).not.toBe(getWebLaunchGroupKey(obscuraNoCa));
  });

  test("coordinator skips elementFromPoint hit-test and post-tap guard when checkHitTest is false", async () => {
    const waitOptsSeen: DomWaitForSelectorOptions[] = [];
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

    await runEffectPromise(coord.tap({ testID: "continue" }));
    expect(tapCalls).toBe(1);
    expect(checkTapGuardCalls).toBe(0);
    expect(waitOptsSeen).toHaveLength(1);
    expect(waitOptsSeen[0]?.checkHitTest).toBe(false);
    expect(waitOptsSeen[0]?.armTapGuard).toBeUndefined();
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
        evaluate: async () => uncheckedCast([]),
      };
      const fakeDriver = createObscuraTestDriver({
        domChannel,
      });

      const obsCoord = createCoordinator(fakeDriver, {
        parse: JSON.parse,
        platform: "web",
        webEngine: "obscura",
      });
      await runEffectPromise(obsCoord.runAccessibilityAudit("web"));
      await runEffectPromise(obsCoord.runAccessibilityAudit("web"));
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toMatch(
        /obscura.*DOM\/ARIA.*color-contrast/i,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
