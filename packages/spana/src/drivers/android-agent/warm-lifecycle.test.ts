import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { DriverError } from "../../errors.js";
import type { LaunchOptions, RawDriverService } from "../raw-driver.js";
import type { FlowConfig, FlowDefinition } from "../../api/flow.js";
import { buildEngineConfig } from "../../runtime/local.js";
import { validateConfig } from "../../schemas/config.js";
import { executeFlow, type EngineConfig } from "../../core/engine.js";
import {
  adbAppState,
  adbForegroundPackage,
  adbKeyboardShown,
  hiddenApiPolicyCommand,
  setAndroidAnimations,
} from "../../device/android.js";
import { registerWarmDaemon } from "../../runtime/daemon-manager.js";
import { isRecord } from "../../core/type-guards.js";
import { setupAndroidAgent } from "./installer.js";

const PKG = "dev.apksim.composeapp";
const tempDir = mkdtempSync(join(tmpdir(), "spana-warm-lifecycle-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

type AppState = "foreground" | "background" | "not_running";

function createDriver(appState: AppState | "fails") {
  const events: string[] = [];
  const log = (name: string) => () => {
    events.push(name);
    return Effect.void;
  };
  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(
      JSON.stringify({ bounds: { x: 0, y: 0, width: 100, height: 40 }, children: [] }),
    ),
    tapAtCoordinate: log("tap"),
    doubleTapAtCoordinate: log("doubleTap"),
    longPressAtCoordinate: log("longPress"),
    swipe: log("swipe"),
    inputText: log("inputText"),
    pressKey: log("pressKey"),
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1])),
    getDeviceInfo: Effect.succeed({
      platform: "android",
      deviceId: "emulator-5554",
      name: "AVD",
      isEmulator: true,
      screenWidth: 1080,
      screenHeight: 2400,
      driverType: "android-agent",
    }),
    launchApp: (_bundleId: string, _opts?: LaunchOptions) => {
      events.push("launchApp");
      return Effect.void;
    },
    stopApp: log("stopApp"),
    killApp: log("killApp"),
    clearAppState: log("clearAppState"),
    openLink: log("openLink"),
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "stub evaluate" })),
    getAppState: (bundleId) => {
      events.push(`getAppState:${bundleId ?? ""}`);
      return appState === "fails"
        ? Effect.fail(new DriverError({ message: "adb offline" }))
        : Effect.succeed(appState);
    },
  };
  return { driver, events };
}

function androidEngineConfig(overrides: Partial<EngineConfig> = {}): EngineConfig {
  return {
    appId: PKG,
    platform: "android",
    coordinatorConfig: { parse: (raw) => JSON.parse(raw) },
    artifactConfig: {
      outputDir: tempDir,
      captureOnFailure: false,
      captureOnSuccess: false,
      captureSteps: false,
    },
    ...overrides,
  };
}

async function runFlow(
  appState: AppState | "fails",
  engine: Partial<EngineConfig>,
  config: FlowConfig = {},
  body?: FlowDefinition["fn"],
) {
  const { driver, events } = createDriver(appState);
  const definition: FlowDefinition = { name: "warm", config, fn: body ?? (async () => {}) };
  const result = await executeFlow(definition, driver, androidEngineConfig(engine));
  expect(result.status).toBe("passed");
  return events;
}

describe("reuseRunningApp", () => {
  const reuse = { reuseRunningApp: true };

  test("skips the auto-launch when the app is already in the foreground", async () => {
    expect(await runFlow("foreground", reuse)).toEqual([`getAppState:${PKG}`]);
  });

  test.each(["background", "not_running", "fails"] as const)(
    "launches when the app state is %s",
    async (state) => {
      expect(await runFlow(state, reuse)).toEqual([`getAppState:${PKG}`, "launchApp"]);
    },
  );

  test.each([
    ["clearState", { clearState: true }],
    ["deepLink", { deepLink: "compose://home" }],
    ["launchArguments", { launchArguments: { seed: 1 } }],
    ["deviceState", { deviceState: { locale: "sv_SE" } }],
  ] as const)("still launches, without probing, when the flow sets %s", async (_name, opts) => {
    expect(await runFlow("foreground", reuse, { launchOptions: opts })).toEqual(["launchApp"]);
  });

  test("a project-wide clearState also forces the launch", async () => {
    const events = await runFlow("foreground", { ...reuse, launchOptions: { clearState: true } });
    expect(events).toEqual(["launchApp"]);
  });

  test("off by default: every flow launches without probing", async () => {
    expect(await runFlow("foreground", {})).toEqual(["launchApp"]);
  });

  test("an explicit app.launch() in the body still launches", async () => {
    const events = await runFlow("foreground", reuse, {}, async ({ app }) => {
      await app.launch();
    });
    expect(events).toEqual([`getAppState:${PKG}`, "launchApp"]);
  });

  test("apps.android.reuseRunningApp reaches the Android EngineConfig only", () => {
    const config = validateConfig({
      apps: { android: { packageName: PKG, reuseRunningApp: true } },
    });
    expect(buildEngineConfig(PKG, "android", JSON.parse, config).reuseRunningApp).toBe(true);
    expect(buildEngineConfig(PKG, "ios", JSON.parse, config).reuseRunningApp).toBeUndefined();
    const plain = validateConfig({ apps: { android: { packageName: PKG } } });
    expect(buildEngineConfig(PKG, "android", JSON.parse, plain).reuseRunningApp).toBeUndefined();
  });
});

describe("execution.android.autoLaunch", () => {
  test("false skips the launch on Android and leaves web untouched", async () => {
    const config = validateConfig({ execution: { android: { autoLaunch: false } } });
    const engine = buildEngineConfig(PKG, "android", JSON.parse, config);
    expect(engine.autoLaunch).toBe(false);
    expect(buildEngineConfig("http://x.test", "web", JSON.parse, config).autoLaunch).toBe(true);
    expect(await runFlow("not_running", { autoLaunch: engine.autoLaunch })).toEqual([]);
  });

  test("defaults to true", () => {
    expect(buildEngineConfig(PKG, "android", JSON.parse, validateConfig({})).autoLaunch).toBe(true);
  });

  test("a flow's own deepLink still launches", async () => {
    const events = await runFlow(
      "not_running",
      { autoLaunch: false },
      { launchOptions: { deepLink: "compose://home" } },
    );
    expect(events).toEqual(["launchApp"]);
  });
});

function fakeAdb(...outputs: string[]) {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      adbPath: () => "adb",
      command: (_file: string, args: string[]) => {
        calls.push(args);
        return outputs[Math.min(calls.length - 1, outputs.length - 1)] ?? "";
      },
    },
  };
}

describe("batched adb calls", () => {
  test("setAndroidAnimations sets all three scales in one adb shell call", () => {
    const { calls, deps } = fakeAdb("");
    setAndroidAnimations("emulator-5554", false, deps);
    expect(calls).toHaveLength(1);
    const [args] = calls;
    expect(args?.slice(0, 3)).toEqual(["-s", "emulator-5554", "shell"]);
    for (const key of [
      "window_animation_scale",
      "transition_animation_scale",
      "animator_duration_scale",
    ]) {
      expect(args?.[3]).toContain(`settings put global ${key} 0`);
    }
  });

  test("setAndroidAnimations swallows adb failures", () => {
    expect(() =>
      setAndroidAnimations("emulator-5554", true, {
        adbPath: () => "adb",
        command: () => {
          throw new Error("settings: permission denied");
        },
      }),
    ).not.toThrow();
  });

  test("hiddenApiPolicyCommand covers every key and keeps going past a failing one", () => {
    const put = hiddenApiPolicyCommand("put");
    expect(put.split("; ")).toEqual([
      "settings put global hidden_api_policy 1",
      "settings put global hidden_api_policy_pre_p_apps 1",
      "settings put global hidden_api_policy_p_apps 1",
    ]);
    expect(hiddenApiPolicyCommand("delete")).not.toContain("put");
  });

  test.each([
    ["mCurrentFocus=Window{1 u0 dev.apksim.composeapp/.MainActivity}\n__running\n", "foreground"],
    ["mCurrentFocus=Window{1 u0 com.android.launcher3/.Launcher}\n__running\n", "background"],
    ["mFocusedApp=ActivityRecord{1 u0 dev.apksim.composeappx/.Main}\n__running\n", "background"],
    ["__not_running\n", "not_running"],
    ["__not_installed\n", "not_installed"],
  ] as const)("adbAppState parses %j as %s in one call", (output, expected) => {
    const { calls, deps } = fakeAdb(output);
    expect(adbAppState("emulator-5554", PKG, deps)).toBe(expected);
    expect(calls).toHaveLength(1);
  });

  test("adbForegroundPackage reads the current focus that follows a stale LAST ANR block", () => {
    const dump =
      "  mCurrentFocus=null\n" +
      "  mFocusedApp=ActivityRecord{992d6cb u0 com.google.android.apps.nexuslauncher/.NexusLauncherActivity} t8}\n" +
      "  mCurrentFocus=Window{eeb69bf u0 Application Not Responding: com.google.android.apps.nexuslauncher}\n" +
      "  mFocusedApp=ActivityRecord{8a9ebdf u0 com.wezter96.spana.testapp/.MainActivity} t18}\n";
    const { calls, deps } = fakeAdb(dump);
    expect(adbForegroundPackage("emulator-5554", deps)).toBe("android");
    expect(calls).toHaveLength(1);
    const state = fakeAdb(`${dump}__running\n`);
    expect(adbAppState("emulator-5554", PKG, state.deps)).toBe("background");
  });

  test("a current null focus stays empty even when mFocusedApp names the app", () => {
    const dump =
      `  mCurrentFocus=Window{1 u0 ${PKG}/.MainActivity}\n` +
      `  mFocusedApp=ActivityRecord{1 u0 ${PKG}/.MainActivity}\n` +
      "  mCurrentFocus=null\n" +
      `  mFocusedApp=ActivityRecord{1 u0 ${PKG}/.MainActivity}\n`;
    const { deps } = fakeAdb(dump);
    expect(adbForegroundPackage("emulator-5554", deps)).toBe("");
  });

  test.each([
    [
      `Input Method List:\n  mInputMethodTarget=12abc ${PKG}/.MainActivity\n  mInputShown=true\n`,
      true,
    ],
    [
      "Input Method List:\n  mInputTarget=InputTarget{12abc com.android.systemui/.StatusBar}\n  mInputShown=true\n",
      false,
    ],
    ["Input Method List:\n  mInputShown=false\n", false],
  ] as const)(
    "adbKeyboardShown parses focused-app visibility from one dumpsys call",
    (output, expected) => {
      const { calls, deps } = fakeAdb(output);
      expect(adbKeyboardShown("emulator-5554", PKG, deps)).toBe(expected);
      expect(calls).toEqual([["-s", "emulator-5554", "shell", "dumpsys", "input_method"]]);
    },
  );

  test("adbKeyboardShown reads Android 13 inline flags and window-focus ownership", () => {
    const inputMethod =
      "  mShowRequested=true mShowExplicitlyRequested=true mShowForced=false mInputShown=true\n";
    const focused = fakeAdb(inputMethod, `  mCurrentFocus=Window{12abc u0 ${PKG}/.MainActivity}\n`);
    expect(adbKeyboardShown("emulator-5554", PKG, focused.deps)).toBe(true);
    expect(focused.calls).toEqual([
      ["-s", "emulator-5554", "shell", "dumpsys", "input_method"],
      [
        "-s",
        "emulator-5554",
        "shell",
        "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'; true",
      ],
    ]);

    const otherApp = fakeAdb(
      inputMethod,
      "  mFocusedApp=AppWindowToken{1 token=Token{2 ActivityRecord{3 u0 com.android.systemui/.StatusBar}}}\n",
    );
    expect(adbKeyboardShown("emulator-5554", PKG, otherApp.deps)).toBe(false);

    const currentFocusWins = fakeAdb(
      inputMethod,
      `  mCurrentFocus=Window{12abc u0 com.android.systemui/.StatusBar}\n  mFocusedApp=AppWindowToken{1 token=Token{2 ActivityRecord{3 u0 ${PKG}/.MainActivity}}}\n`,
    );
    expect(adbKeyboardShown("emulator-5554", PKG, currentFocusWins.deps)).toBe(false);

    const editablePopup = fakeAdb(
      inputMethod,
      `  mCurrentFocus=Window{12abc u0 PopupWindow:deadbeef}\n  mFocusedApp=AppWindowToken{1 token=Token{2 ActivityRecord{3 u0 ${PKG}/.MainActivity}}}\n`,
    );
    expect(adbKeyboardShown("emulator-5554", PKG, editablePopup.deps)).toBe(true);

    for (const overlay of [
      "Window{12abc u0 NotificationShade}",
      "Window{12abc u0 StatusBar}",
      "Window{12abc u0 NavigationBar0}",
      "Window{12abc u0 com.android.systemui}",
      "null",
    ]) {
      const overlayFocus = fakeAdb(
        inputMethod,
        `  mCurrentFocus=${overlay}\n  mFocusedApp=AppWindowToken{1 token=Token{2 ActivityRecord{3 u0 ${PKG}/.MainActivity}}}\n`,
      );
      expect(adbKeyboardShown("emulator-5554", PKG, overlayFocus.deps)).toBe(false);
    }

    const titledAppDialog = fakeAdb(
      inputMethod,
      `  mCurrentFocus=Window{12abc u0 Search}\n  mFocusedApp=AppWindowToken{1 token=Token{2 ActivityRecord{3 u0 ${PKG}/.MainActivity}}}\n`,
      `  Window #7 Window{12abc u0 Search}:\n    mOwnerUid=10142 package=${PKG} appop=NONE\n  Window #8 Window{34def u0 Other}:\n    mOwnerUid=10143 package=com.other.app appop=NONE\n`,
    );
    expect(adbKeyboardShown("emulator-5554", PKG, titledAppDialog.deps)).toBe(true);
    expect(titledAppDialog.calls).toEqual([
      ["-s", "emulator-5554", "shell", "dumpsys", "input_method"],
      [
        "-s",
        "emulator-5554",
        "shell",
        "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'; true",
      ],
      ["-s", "emulator-5554", "shell", "dumpsys", "window", "windows"],
    ]);

    const titledOtherDialog = fakeAdb(
      inputMethod,
      `  mCurrentFocus=Window{12abc u0 Search}\n  mFocusedApp=AppWindowToken{1 token=Token{2 ActivityRecord{3 u0 ${PKG}/.MainActivity}}}\n`,
      `  Window #7 Window{12abc u0 Search}:\n    mOwnerUid=10143 package=com.other.app appop=NONE\n`,
    );
    expect(adbKeyboardShown("emulator-5554", PKG, titledOtherDialog.deps)).toBe(false);

    const titledImeTarget = fakeAdb(
      inputMethod,
      `  mCurrentFocus=Window{12abc u0 Search}\n`,
      `  mImeInputTarget=Window{12abc u0 ${PKG}/.MainActivity}\n`,
    );
    expect(adbKeyboardShown("emulator-5554", PKG, titledImeTarget.deps)).toBe(true);

    const titledUnresolvable = fakeAdb(
      inputMethod,
      `  mCurrentFocus=Window{12abc u0 Search}\n  mFocusedApp=AppWindowToken{1 token=Token{2 ActivityRecord{3 u0 ${PKG}/.MainActivity}}}\n`,
      "  Window #8 Window{34def u0 Other}:\n    mOwnerUid=10143 package=com.other.app appop=NONE\n",
    );
    expect(() => adbKeyboardShown("emulator-5554", PKG, titledUnresolvable.deps)).toThrow(
      "focused window",
    );
  });

  test("adbKeyboardShown rejects ambiguous, missing, or failing dumpsys keyboard state", () => {
    const missingShown = fakeAdb("Input Method List:\n  mShowExplicitlyRequested=false\n");
    expect(() => adbKeyboardShown("emulator-5554", PKG, missingShown.deps)).toThrow("mInputShown");

    const malformedShown = fakeAdb("  mInputShown=maybe\n");
    expect(() => adbKeyboardShown("emulator-5554", PKG, malformedShown.deps)).toThrow(
      "mInputShown",
    );

    const missingTarget = fakeAdb(`mInputMethodTarget=1 ${PKG}/.Main\n  mInputShown=true\n`);
    expect(() => adbKeyboardShown("emulator-5554", PKG, missingTarget.deps)).not.toThrow();

    const ambiguous = fakeAdb("mInputShown=true\n");
    expect(() => adbKeyboardShown("emulator-5554", PKG, ambiguous.deps)).toThrow("focused window");

    const emptyPkg = fakeAdb("mInputShown=true\n");
    expect(() => adbKeyboardShown("emulator-5554", "", emptyPkg.deps)).toThrow(
      "Invalid Android package name",
    );

    expect(() =>
      adbKeyboardShown("emulator-5554", PKG, {
        adbPath: () => "adb",
        command: () => {
          throw new Error("device offline");
        },
      }),
    ).toThrow("device offline");
  });

  test("adbAppState rejects a package name that could inject shell", () => {
    const { calls, deps } = fakeAdb("");
    expect(() => adbAppState("emulator-5554", "a.b; rm -rf /", deps)).toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("warm on-device agent", () => {
  test("a healthy registered daemon is reused without adb push or app_process", async () => {
    const methods: string[] = [];
    const server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf-8");
        for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
          const parsed: unknown = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (!isRecord(parsed) || typeof parsed["method"] !== "string") continue;
          methods.push(parsed["method"]);
          socket.write(`${JSON.stringify({ id: parsed["id"], result: { ok: true } })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");

    const daemonStateFile = join(tempDir, "daemons.json");
    // A serial no adb knows: any push, pkill or app_process spawn would fail the setup.
    const serial = "warm-test-no-such-device";
    registerWarmDaemon(
      {
        kind: "android-agent",
        deviceId: serial,
        host: "127.0.0.1",
        port: addr.port,
        startedAt: new Date().toISOString(),
      },
      daemonStateFile,
    );
    try {
      const conn = await setupAndroidAgent(serial, undefined, { warm: true, daemonStateFile });
      expect(conn).toMatchObject({ host: "127.0.0.1", port: addr.port, reusedWarmDaemon: true });
      await conn.cleanup();
      expect(methods).toEqual(["ping"]);
    } finally {
      server.close();
    }
  });
});
