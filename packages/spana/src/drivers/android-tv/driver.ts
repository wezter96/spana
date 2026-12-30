import { execFile } from "node:child_process";
import { Effect } from "effect";
import { ANDROID_HARDWARE_KEY_MAP, adbPressHardwareKey, findADB } from "../../device/android.js";
import { DriverError, formatError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import {
  focusUntilMatch,
  navigateFocusAndSelect,
  type DpadDirection,
} from "../common/dpad-focus.js";
import type { HardwareKey } from "../device-controls.js";
import type { RawDriverService } from "../raw-driver.js";
import { parseAndroidHierarchy } from "../uiautomator2/pagesource.js";

export type AndroidTvAdbRunner = (file: string, args: string[], input?: string) => string;

export interface AndroidTvDriverOptions {
  /** ADB device serial (e.g. `"emulator-5554"` or `"192.168.1.20:5555"`). */
  serial: string;
  /** Android TV application package name. */
  packageName: string;
  /** Optional launchable activity name. */
  activity?: string | undefined;
  /** Optional pre-built Android Lean Agent or UiAutomator2 driver to delegate hierarchy/screenshots to. */
  baseDriver?: RawDriverService;
  /** Optional hierarchy parser matching `baseDriver.dumpHierarchy` (defaults to `parseAndroidHierarchy`). */
  parseHierarchy?: (raw: string) => Element;
  /** Maximum D-pad steps during coordinate focus navigation (default: 12). */
  maxDpadSteps?: number;
  /** Injectable sync adb runner for unit tests. */
  adbCommand?: AndroidTvAdbRunner;
  /** Injectable adb path resolver for unit tests. */
  adbPath?: () => string | null;
}

const DEFAULT_SCREEN = { width: 1920, height: 1080 };

const DPAD_DIRECTION_KEYS: Record<DpadDirection, HardwareKey> = {
  up: "dpadUp",
  down: "dpadDown",
  left: "dpadLeft",
  right: "dpadRight",
};

const ANDROID_TV_KEY_MAP = new Map<string, HardwareKey>([
  ["up", "dpadUp"],
  ["arrowup", "dpadUp"],
  ["dpadup", "dpadUp"],
  ["down", "dpadDown"],
  ["arrowdown", "dpadDown"],
  ["dpaddown", "dpadDown"],
  ["left", "dpadLeft"],
  ["arrowleft", "dpadLeft"],
  ["dpadleft", "dpadLeft"],
  ["right", "dpadRight"],
  ["arrowright", "dpadRight"],
  ["dpadright", "dpadRight"],
  ["center", "dpadCenter"],
  ["select", "dpadCenter"],
  ["enter", "dpadCenter"],
  ["return", "dpadCenter"],
  ["dpadcenter", "dpadCenter"],
  ["home", "home"],
  ["back", "back"],
  ["escape", "back"],
  ["esc", "back"],
  ["menu", "menu"],
  ["playpause", "playPause"],
  ["play", "playPause"],
  ["pause", "playPause"],
]);

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("Android TV gesture coordinates and durations must be finite");
  }
  return value;
}

function tvEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `Android TV ${label} failed: ${formatError(e)}` }),
  });
}

function defaultExecBinary(file: string, args: string[], timeoutMs = 20_000): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "buffer", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              `${file} ${args.join(" ")} failed: ${stderr.toString("utf8").trim() || err.message}`,
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function buildTvLaunchArgs(packageName: string, activity?: string): string[] {
  if (activity) {
    const component = activity.includes("/") ? activity : `${packageName}/${activity}`;
    return ["shell", "am", "start", "-n", component];
  }
  return [
    "shell",
    "monkey",
    "-p",
    packageName,
    "-c",
    "android.intent.category.LEANBACK_LAUNCHER",
    "1",
  ];
}

export interface AndroidTvDriverService extends RawDriverService {
  readonly focusUntilVisible: (
    direction: DpadDirection,
    predicate: (el: Element) => boolean,
    maxSteps?: number,
  ) => Effect.Effect<Element | null, DriverError>;
}

/**
 * Create a dedicated Android TV driver built on Android `adb` + optional
 * Lean Agent / UiAutomator2 base driver with D-pad spatial focus navigation.
 */
export function createAndroidTvDriver(
  options: AndroidTvDriverOptions,
): Effect.Effect<AndroidTvDriverService, DriverError> {
  return Effect.sync(() => {
    const { serial, packageName, activity, baseDriver } = options;
    const parseHierarchy = options.parseHierarchy ?? parseAndroidHierarchy;
    const adbDeps = {
      command: options.adbCommand,
      adbPath: options.adbPath ?? findADB,
    };

    const runAdbSync = (args: string[]): string => {
      const adb = adbDeps.adbPath();
      if (!adb) throw new Error("adb not found");
      if (adbDeps.command) {
        return adbDeps.command(adb, ["-s", serial, ...args]);
      }
      throw new Error("Android TV adb command runner not provided for sync call");
    };

    const runAdbText = async (args: string[]): Promise<string> => {
      const adb = adbDeps.adbPath();
      if (!adb) throw new Error("adb not found");
      if (adbDeps.command) {
        return adbDeps.command(adb, ["-s", serial, ...args]);
      }
      const buf = await defaultExecBinary(adb, ["-s", serial, ...args]);
      return buf.toString("utf8");
    };

    const pressHw = async (key: HardwareKey): Promise<void> => {
      if (adbDeps.command) {
        adbPressHardwareKey(serial, key, adbDeps);
        return;
      }
      const keyCode = ANDROID_HARDWARE_KEY_MAP[key];
      await runAdbText(["shell", "input", "keyevent", keyCode]);
    };

    const dumpRaw = async (): Promise<string> => {
      if (baseDriver) {
        return Effect.runPromise(baseDriver.dumpHierarchy);
      }
      const xml = await runAdbText(["exec-out", "uiautomator", "dump", "/dev/tty"]);
      return xml.replace(/UI hierchary dumped to:.*$/s, "").trim();
    };

    const dumpTree = async (): Promise<Element> => {
      const raw = await dumpRaw();
      return parseHierarchy(raw);
    };

    let screenSize = { ...DEFAULT_SCREEN };

    const service: AndroidTvDriverService = {
      ...(baseDriver?.domChannel ? { domChannel: baseDriver.domChannel } : {}),

      getDeviceInfo: Effect.sync(() => ({
        platform: "android-tv" as const,
        deviceId: serial,
        name: `Android TV (${serial})`,
        isEmulator: serial.startsWith("emulator-"),
        screenWidth: screenSize.width,
        screenHeight: screenSize.height,
        driverType: "android-tv" as const,
      })),

      dumpHierarchy: tvEffect("dumpHierarchy", async () => {
        const raw = await dumpRaw();
        try {
          const tree = parseHierarchy(raw);
          if (tree.bounds.width > 0 && tree.bounds.height > 0) {
            screenSize = { width: tree.bounds.width, height: tree.bounds.height };
          }
        } catch {
          // keep previous screen size if tree bounds are missing
        }
        return raw;
      }),

      takeScreenshot: tvEffect("takeScreenshot", async () => {
        if (baseDriver) {
          return Effect.runPromise(baseDriver.takeScreenshot);
        }
        const adb = adbDeps.adbPath();
        if (!adb) throw new Error("adb not found");
        if (adbDeps.command) {
          return Buffer.from(runAdbSync(["exec-out", "screencap", "-p"]), "binary");
        }
        return defaultExecBinary(adb, ["-s", serial, "exec-out", "screencap", "-p"]);
      }),

      tapAtCoordinate: (x, y) =>
        tvEffect("tap", async () => {
          finiteGestureValue(x);
          finiteGestureValue(y);
          await navigateFocusAndSelect(
            {
              dumpTree,
              move: (dir) => pressHw(DPAD_DIRECTION_KEYS[dir]),
              select: () => pressHw("dpadCenter"),
              maxSteps: options.maxDpadSteps,
            },
            x,
            y,
          );
        }),

      doubleTapAtCoordinate: (x, y) =>
        tvEffect("doubleTap", async () => {
          finiteGestureValue(x);
          finiteGestureValue(y);
          await navigateFocusAndSelect(
            {
              dumpTree,
              move: (dir) => pressHw(DPAD_DIRECTION_KEYS[dir]),
              select: () => pressHw("dpadCenter"),
              maxSteps: options.maxDpadSteps,
            },
            x,
            y,
          );
          await pressHw("dpadCenter");
        }),

      longPressAtCoordinate: (x, y, durationMs) =>
        tvEffect("longPress", async () => {
          finiteGestureValue(x);
          finiteGestureValue(y);
          finiteGestureValue(durationMs);
          if (baseDriver) {
            await Effect.runPromise(baseDriver.longPressAtCoordinate(x, y, durationMs));
            return;
          }
          await runAdbText([
            "shell",
            "input",
            "keyevent",
            "--longpress",
            ANDROID_HARDWARE_KEY_MAP.dpadCenter,
          ]);
        }),

      swipe: (sx, sy, ex, ey, durationMs) =>
        tvEffect("swipe", async () => {
          finiteGestureValue(sx);
          finiteGestureValue(sy);
          finiteGestureValue(ex);
          finiteGestureValue(ey);
          finiteGestureValue(durationMs);
          const dx = ex - sx;
          const dy = ey - sy;
          if (Math.abs(dx) >= Math.abs(dy)) {
            await pressHw(dx > 0 ? "dpadLeft" : "dpadRight");
          } else {
            await pressHw(dy > 0 ? "dpadUp" : "dpadDown");
          }
          if (baseDriver && durationMs < 0) {
            await Effect.runPromise(baseDriver.swipe(sx, sy, ex, ey, durationMs));
          }
        }),

      focusUntilVisible: (direction, predicate, maxSteps) =>
        tvEffect("focusUntilVisible", () =>
          focusUntilMatch(
            {
              dumpTree,
              move: (dir) => pressHw(DPAD_DIRECTION_KEYS[dir]),
            },
            direction,
            predicate,
            maxSteps ?? options.maxDpadSteps,
          ),
        ),

      inputText: (text) =>
        tvEffect("inputText", async () => {
          if (baseDriver) {
            await Effect.runPromise(baseDriver.inputText(text));
            return;
          }
          const escaped = text.replaceAll(" ", "%s");
          await runAdbText(["shell", "input", "text", shellQuote(escaped)]);
        }),

      pressKey: (key) =>
        tvEffect("pressKey", async () => {
          const mapped = ANDROID_TV_KEY_MAP.get(key.toLowerCase());
          if (mapped) {
            await pressHw(mapped);
            return;
          }
          if (baseDriver) {
            await Effect.runPromise(baseDriver.pressKey(key));
            return;
          }
          await runAdbText(["shell", "input", "keyevent", key]);
        }),

      pressHardwareKey: (key) => tvEffect("pressHardwareKey", () => pressHw(key)),

      hideKeyboard: tvEffect("hideKeyboard", () => pressHw("back")),

      launchApp: (appId, launchOpts) =>
        tvEffect("launchApp", async () => {
          const targetPkg = appId || packageName;
          if (launchOpts?.deepLink) {
            await runAdbText([
              "shell",
              "am",
              "start",
              "-a",
              "android.intent.action.VIEW",
              "-d",
              shellQuote(launchOpts.deepLink),
              targetPkg,
            ]);
            return;
          }
          if (launchOpts?.clearState) {
            await runAdbText(["shell", "pm", "clear", targetPkg]);
          }
          await runAdbText(buildTvLaunchArgs(targetPkg, activity));
        }),

      stopApp: (appId) =>
        tvEffect("stopApp", async () => {
          await runAdbText(["shell", "am", "force-stop", appId || packageName]);
        }),

      killApp: (appId) =>
        tvEffect("killApp", async () => {
          if (!appId) {
            if (baseDriver) {
              await Effect.runPromise(baseDriver.killApp("")).catch(() => undefined);
            }
            return;
          }
          await runAdbText(["shell", "am", "force-stop", appId]);
        }),

      clearAppState: (appId) =>
        tvEffect("clearAppState", async () => {
          await runAdbText(["shell", "pm", "clear", appId || packageName]);
        }),

      openLink: (url) =>
        tvEffect("openLink", async () => {
          await runAdbText([
            "shell",
            "am",
            "start",
            "-a",
            "android.intent.action.VIEW",
            "-d",
            shellQuote(url),
          ]);
        }),

      back: tvEffect("back", () => pressHw("back")),

      evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
        tvEffect("evaluate", async () => {
          if (baseDriver) {
            return Effect.runPromise(baseDriver.evaluate<T>(script, ...args));
          }
          throw new Error(
            `Android TV (${packageName}) evaluate() requires an attached baseDriver/spana-bridge`,
          );
        }),
    };

    return service;
  }).pipe(Effect.withSpan("Spana.createAndroidTvDriver"));
}
