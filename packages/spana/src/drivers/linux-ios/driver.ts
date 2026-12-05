/**
 * Effect-based `RawDriverService` for running iOS E2E tests on Linux via
 * `agent-sim` (github.com/Developing-Gamer/agent-sim) or `x86Sim` (github.com/x86sim/x86sim).
 *
 * Drives Apple's real iOS Simulator runtime out-of-process with zero macOS / KVM / GPU
 * requirement, and integrates seamlessly with Spana's optional `spana-bridge` DomChannel
 * for ~1 ms WebView DOM queries and fast state resets.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { DriverError } from "../../errors.js";
import type { RawDriverService, LaunchOptions } from "../raw-driver.js";
import type { Geolocation, Orientation, PushPayload } from "../device-controls.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import type { LinuxIOSBackend } from "../../device/linux-ios.js";

const execFileAsync = promisify(execFile);

export type LinuxIOSExecFn = (
  file: string,
  args: string[],
  opts?: { timeout?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface LinuxIOSDriverOptions {
  backend: LinuxIOSBackend;
  binary: string;
  /** Leading subcommand when invoking an x86Sim AppImage (`["x86sim"]`), else `[]`. */
  prefixArgs?: string[];
  deviceName: string;
  bundleId: string;
  screenWidth: number;
  screenHeight: number;
  /** Backing scale factor (needed for `x86sim` device-pixel coordinate commands). */
  scale: number;
  osVersion?: string;
  dataDir?: string;
  commandTimeout?: number;
  /** Optional `spana-bridge` DOM channel for fast hybrid/WebView queries & resets. */
  domChannel?: DomChannel;
  /** Reuse running app via bridge storage clear + reload (~40ms) on subsequent launches. Default: true. */
  fastWebViewReset?: boolean;
  /** Injectable command runner for deterministic unit tests. */
  execFn?: LinuxIOSExecFn;
}

const defaultExecFn: LinuxIOSExecFn = async (file, args, opts) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    encoding: "utf-8",
    timeout: opts?.timeout ?? 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: opts?.env ?? process.env,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

function driverEffect<A>(operation: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (error) =>
      new DriverError({
        message: `Linux iOS (${operation}) failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
}

function buildLaunchArgTokens(launchArguments?: Record<string, unknown>): string[] {
  if (!launchArguments) return [];
  const out: string[] = [];
  for (const [key, val] of Object.entries(launchArguments)) {
    const flag = key.startsWith("-") ? key : `-${key}`;
    if (typeof val === "boolean") {
      if (val) out.push(flag, "1");
    } else if (val !== undefined && val !== null) {
      out.push(flag, String(val));
    }
  }
  return out;
}

export function createLinuxIOSDriver(
  options: LinuxIOSDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => {
    const execFn = options.execFn ?? defaultExecFn;
    const prefixArgs = options.prefixArgs ?? [];
    const timeout = options.commandTimeout ?? 30_000;
    const env: NodeJS.ProcessEnv = options.dataDir
      ? { ...process.env, X86SIM_DATA: options.dataDir }
      : process.env;

    let currentContext = "NATIVE_APP";
    let hasLaunchedOnce = false;
    let screenWidth = options.screenWidth;
    let screenHeight = options.screenHeight;
    const scale = options.scale > 0 ? options.scale : 2;
    const logs: string[] = [];

    const recordLog = (cmd: string) => {
      logs.push(cmd);
      if (logs.length > 200) logs.shift();
    };

    /** Run an agent-sim or x86sim CLI subcommand scoped to the target phone. */
    const runPhoneCmd = async (args: string[], cmdTimeout = timeout): Promise<string> => {
      const fullArgs =
        options.backend === "agent-sim"
          ? ["--device", options.deviceName, ...args]
          : [
              ...prefixArgs,
              ...(options.deviceName && options.deviceName !== "default"
                ? ["--phone", options.deviceName]
                : []),
              ...args,
            ];
      recordLog(`${options.binary} ${fullArgs.join(" ")}`);
      const res = await execFn(options.binary, fullArgs, { timeout: cmdTimeout, env });
      return res.stdout;
    };

    /**
     * `agent-sim` accepts screen points directly; `x86sim tap X Y / swipe / pinch`
     * routes numeric coordinates to `simtouch.py`, which expects device pixels (`pt * scale`).
     */
    const toTouchCoord = (pt: number): string =>
      options.backend === "agent-sim" ? String(Math.round(pt)) : String(Math.round(pt * scale));

    const performTap = async (x: number, y: number): Promise<void> => {
      await runPhoneCmd(["tap", toTouchCoord(x), toTouchCoord(y)]);
    };

    const launchNativeApp = async (targetBundleId: string, opts?: LaunchOptions): Promise<void> => {
      const id = targetBundleId || options.bundleId;
      if (!id) return;

      // Apply device state overrides (locale / language / timezone) & keychain reset before launch
      if (opts?.clearKeychain || opts?.deviceState) {
        if (options.backend === "agent-sim") {
          const envArgs = ["env"];
          if (opts.deviceState?.language) envArgs.push("--language", opts.deviceState.language);
          if (opts.deviceState?.locale) envArgs.push("--locale", opts.deviceState.locale);
          if (opts.deviceState?.timeZone) envArgs.push("--timezone", opts.deviceState.timeZone);
          if (opts.clearKeychain) envArgs.push("--keychain-reset");
          if (envArgs.length > 1) {
            await runPhoneCmd(envArgs);
          }
        } else {
          if (opts.clearKeychain) {
            await runPhoneCmd(["keychain", "reset"]);
          }
          if (opts.deviceState?.language || opts.deviceState?.locale) {
            const localeArgs = ["locale"];
            if (opts.deviceState.language) localeArgs.push("--language", opts.deviceState.language);
            if (opts.deviceState.locale) localeArgs.push("--locale", opts.deviceState.locale);
            await runPhoneCmd(localeArgs);
          }
          if (opts.deviceState?.timeZone) {
            await runPhoneCmd(["timezone", opts.deviceState.timeZone]);
          }
        }
      }

      if (opts?.clearState) {
        try {
          await runPhoneCmd(["terminate", id]);
        } catch {
          // app may not be running
        }
      }

      const argTokens = buildLaunchArgTokens(opts?.launchArguments);
      if (options.backend === "agent-sim") {
        const launchArgs = ["launch", id];
        if (argTokens.length > 0) {
          launchArgs.push("--", ...argTokens);
        }
        await runPhoneCmd(launchArgs);
      } else {
        const launchArgs = ["launch"];
        if (opts?.clearState) launchArgs.push("--terminate-running-process");
        launchArgs.push(id, ...argTokens);
        await runPhoneCmd(launchArgs);
      }

      if (opts?.deepLink) {
        if (options.backend === "agent-sim") {
          await runPhoneCmd(["open", opts.deepLink]);
        } else {
          await runPhoneCmd(["openurl", opts.deepLink]);
        }
      }
    };

    const service: RawDriverService = {
      domChannel: options.domChannel,

      beginFlow: (flowName) =>
        Effect.sync(() => {
          recordLog(`--- beginFlow: ${flowName} ---`);
        }),

      getDriverLogs: () => Effect.sync(() => [...logs]),

      // ---------------------------------------------------------------------
      // Hierarchy
      // ---------------------------------------------------------------------
      dumpHierarchy: () =>
        driverEffect("dumpHierarchy", async () => {
          const out = await runPhoneCmd(["snapshot", "--json"]);
          // Keep cached screen dimensions fresh if x86sim reports orientation change
          try {
            const parsed = JSON.parse(out) as { screen?: [number, number] };
            if (Array.isArray(parsed.screen) && parsed.screen[0] > 0 && parsed.screen[1] > 0) {
              screenWidth = Math.round(parsed.screen[0]);
              screenHeight = Math.round(parsed.screen[1]);
            }
          } catch {
            // parser will surface malformed JSON
          }
          return out;
        }),

      // ---------------------------------------------------------------------
      // Coordinate-level actions
      // ---------------------------------------------------------------------
      tapAtCoordinate: (x, y) => driverEffect("tapAtCoordinate", () => performTap(x, y)),

      doubleTapAtCoordinate: (x, y) =>
        driverEffect("doubleTapAtCoordinate", async () => {
          await performTap(x, y);
          await performTap(x, y);
        }),

      longPressAtCoordinate: (x, y, duration) =>
        driverEffect("longPressAtCoordinate", async () => {
          const ms = Math.max(100, Math.round(duration));
          if (options.backend === "agent-sim") {
            await runPhoneCmd(["tap", "--hold-ms", String(ms), toTouchCoord(x), toTouchCoord(y)]);
          } else {
            // Stationary swipe over `ms` reproduces a coordinate long-press via simtouch.py
            const px = toTouchCoord(x);
            const py = toTouchCoord(y);
            await runPhoneCmd(["swipe", px, py, px, py, String(ms)]);
          }
        }),

      swipe: (sx, sy, ex, ey, duration) =>
        driverEffect("swipe", async () => {
          const ms = Math.max(50, Math.round(duration));
          if (options.backend === "agent-sim") {
            await runPhoneCmd([
              "swipe",
              toTouchCoord(sx),
              toTouchCoord(sy),
              toTouchCoord(ex),
              toTouchCoord(ey),
              "--ms",
              String(ms),
            ]);
          } else {
            await runPhoneCmd([
              "swipe",
              toTouchCoord(sx),
              toTouchCoord(sy),
              toTouchCoord(ex),
              toTouchCoord(ey),
              String(ms),
            ]);
          }
        }),

      pinch: (cx, cy, pinchScale, duration) =>
        driverEffect("pinch", async () => {
          const ms = Math.max(100, Math.round(duration));
          const r1 = 100;
          const r2 = Math.max(10, Math.round(r1 * pinchScale));
          if (options.backend === "agent-sim") {
            await runPhoneCmd([
              "pinch",
              toTouchCoord(cx),
              toTouchCoord(cy),
              String(r1),
              String(r2),
              "--ms",
              String(ms),
            ]);
          } else {
            await runPhoneCmd([
              "pinch",
              toTouchCoord(cx),
              toTouchCoord(cy),
              toTouchCoord(r1),
              toTouchCoord(r2),
              String(ms),
            ]);
          }
        }),

      zoom: (cx, cy, zoomScale, duration) =>
        driverEffect("zoom", async () => {
          const ms = Math.max(100, Math.round(duration));
          const r1 = 50;
          const r2 = Math.max(60, Math.round(r1 * Math.max(1.2, zoomScale)));
          if (options.backend === "agent-sim") {
            await runPhoneCmd([
              "pinch",
              toTouchCoord(cx),
              toTouchCoord(cy),
              String(r1),
              String(r2),
              "--ms",
              String(ms),
            ]);
          } else {
            await runPhoneCmd([
              "pinch",
              toTouchCoord(cx),
              toTouchCoord(cy),
              toTouchCoord(r1),
              toTouchCoord(r2),
              String(ms),
            ]);
          }
        }),

      // ---------------------------------------------------------------------
      // Text & Keyboard
      // ---------------------------------------------------------------------
      inputText: (text) =>
        driverEffect("inputText", async () => {
          await runPhoneCmd(["type", text]);
        }),

      pressKey: (key) =>
        driverEffect("pressKey", async () => {
          const normalized = key.toLowerCase();
          if (normalized === "enter" || normalized === "return") {
            await runPhoneCmd(["type", "\n"]);
            return;
          }
          if (normalized === "home" || normalized === "lock") {
            if (options.backend === "agent-sim") {
              await runPhoneCmd(["press", normalized]);
            } else {
              await runPhoneCmd([normalized]);
            }
            return;
          }
          if (options.backend === "agent-sim") {
            await runPhoneCmd(["press", key]);
          } else {
            await runPhoneCmd(["key", key]);
          }
        }),

      hideKeyboard: () =>
        driverEffect("hideKeyboard", async () => {
          if (options.backend === "x86sim") {
            await runPhoneCmd(["dismiss"]);
          } else {
            // Send Return or tap neutral top bar area to dismiss software keyboard
            await runPhoneCmd(["type", "\n"]);
          }
        }),

      // ---------------------------------------------------------------------
      // Queries & Device Controls
      // ---------------------------------------------------------------------
      takeScreenshot: () =>
        driverEffect("takeScreenshot", async () => {
          const dir = mkdtempSync(join(tmpdir(), "spana-linux-ios-shot-"));
          const outPath = join(dir, "screen.png");
          try {
            if (options.backend === "agent-sim") {
              await runPhoneCmd(["screenshot", "-o", outPath]);
            } else {
              await runPhoneCmd(["screenshot", outPath]);
            }
            const buf = readFileSync(outPath);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }),

      getDeviceInfo: () =>
        Effect.sync(() => ({
          platform: "ios" as const,
          deviceId: `${options.backend}:${options.deviceName}`,
          name: `${options.backend} (${options.deviceName})`,
          isEmulator: true,
          screenWidth,
          screenHeight,
          driverType: "linux-ios" as const,
        })),

      setOrientation: (orientation: Orientation) =>
        driverEffect("setOrientation", async () => {
          const target = orientation === "portrait" ? "portrait" : "landscapeLeft";
          await runPhoneCmd(["orientation", target]);
          if (
            (orientation === "landscape" && screenHeight > screenWidth) ||
            (orientation === "portrait" && screenWidth > screenHeight)
          ) {
            const tmp = screenWidth;
            screenWidth = screenHeight;
            screenHeight = tmp;
          }
        }),

      setGeolocation: (point: Geolocation) =>
        driverEffect("setGeolocation", async () => {
          await runPhoneCmd([
            "location",
            "set",
            `${point.latitude.toFixed(7)},${point.longitude.toFixed(7)}`,
          ]);
        }),

      setPermission: (appId, permission, state) =>
        driverEffect("setPermission", async () => {
          const action = state === "grant" ? "grant" : "revoke";
          await runPhoneCmd(["privacy", action, permission, appId || options.bundleId]);
        }),

      sendPushNotification: (appId, payload: PushPayload) =>
        driverEffect("sendPushNotification", async () => {
          const dir = mkdtempSync(join(tmpdir(), "spana-linux-ios-push-"));
          const payloadPath = join(dir, "payload.json");
          try {
            writeFileSync(payloadPath, JSON.stringify(payload), "utf-8");
            await runPhoneCmd(["push", appId || options.bundleId, payloadPath]);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }),

      getClipboard: () =>
        driverEffect("getClipboard", async () => {
          if (options.backend === "agent-sim") {
            return (await runPhoneCmd(["clipboard"])).replace(/\r?\n$/, "");
          }
          return (await runPhoneCmd(["pbpaste"])).replace(/\r?\n$/, "");
        }),

      setClipboard: (text: string) =>
        driverEffect("setClipboard", async () => {
          if (options.backend === "agent-sim") {
            await runPhoneCmd(["clipboard", text]);
          } else {
            await runPhoneCmd(["pbcopy", text]);
          }
        }),

      // ---------------------------------------------------------------------
      // App lifecycle
      // ---------------------------------------------------------------------
      launchApp: (appId, opts) =>
        driverEffect("launchApp", async () => {
          const targetId = appId || options.bundleId;
          const canFastReset =
            hasLaunchedOnce &&
            options.fastWebViewReset !== false &&
            Boolean(options.domChannel) &&
            !opts?.clearKeychain &&
            !opts?.deepLink &&
            !opts?.launchArguments &&
            !opts?.deviceState;

          if (canFastReset && options.domChannel && options.domChannel.isConnected()) {
            try {
              await options.domChannel.clearStorage?.();
              await options.domChannel.reload?.();
              return;
            } catch {
              // Fall back to full native relaunch
            }
          }

          await launchNativeApp(targetId, opts);
          hasLaunchedOnce = true;
        }),

      stopApp: (appId) =>
        driverEffect("stopApp", async () => {
          const id = appId || options.bundleId;
          if (!id) return;
          await runPhoneCmd(["terminate", id]);
        }),

      killApp: (appId) =>
        driverEffect("killApp", async () => {
          const id = appId || options.bundleId;
          if (!id) return;
          try {
            await runPhoneCmd(["terminate", id]);
          } catch {
            // already stopped
          }
        }),

      clearAppState: (appId) =>
        driverEffect("clearAppState", async () => {
          if (options.domChannel?.isConnected()) {
            await options.domChannel.clearStorage?.();
            await options.domChannel.reload?.();
            return;
          }
          const id = appId || options.bundleId;
          if (!id) return;
          try {
            await runPhoneCmd(["terminate", id]);
          } catch {
            /* ignore */
          }
        }),

      resetFast: () =>
        driverEffect("resetFast", async () => {
          if (options.domChannel?.isConnected()) {
            await options.domChannel.clearStorage?.();
            await options.domChannel.reload?.();
          }
        }),

      // ---------------------------------------------------------------------
      // Navigation & Scripting
      // ---------------------------------------------------------------------
      openLink: (url) =>
        driverEffect("openLink", async () => {
          if (options.backend === "agent-sim") {
            await runPhoneCmd(["open", url]);
          } else {
            await runPhoneCmd(["openurl", url]);
          }
        }),

      back: () =>
        driverEffect("back", async () => {
          // Standard iOS edge-swipe back gesture from left edge
          const y = Math.round(screenHeight / 2);
          if (options.backend === "agent-sim") {
            await runPhoneCmd([
              "swipe",
              "5",
              String(y),
              String(Math.round(screenWidth * 0.75)),
              String(y),
              "--ms",
              "250",
            ]);
          } else {
            await runPhoneCmd(["swipe", "back"]);
          }
        }),

      evaluate: <T = unknown>(script: string | ((...args: any[]) => T), ...args: unknown[]) =>
        driverEffect<T>("evaluate", async () => {
          if (options.domChannel?.isConnected()) {
            return await options.domChannel.evaluate(script, ...args);
          }
          throw new Error(
            "evaluate() on Linux iOS requires an active spana-bridge DOM channel (enable `apps.ios.bridge` or `execution.bridge`).",
          );
        }),

      getContexts: () =>
        Effect.sync(() => (options.domChannel ? ["NATIVE_APP", "WEBVIEW_1"] : ["NATIVE_APP"])),

      getCurrentContext: () => Effect.sync(() => currentContext),

      setContext: (contextId) =>
        Effect.sync(() => {
          currentContext = contextId;
        }),
    };

    return service;
  });
}
