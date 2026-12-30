import { ifDefined } from "../../core/compact.js";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type {
  BatchRunResponse,
  BatchStepOp,
  BatchStepResult,
  DomChannel,
} from "../../channels/dom-channel.js";
import { DriverError, formatError } from "../../errors.js";
import { createMacNativeDaemon, type MacNativeDaemonClient } from "./native-daemon.js";
import { W3CDesktopClient, type DesktopFetchFn } from "../common/w3c-desktop.js";
import type { RawDriverService } from "../raw-driver.js";
import {
  createBackgroundInput,
  createComputerUseClient,
  type BackgroundInput,
  type ComputerUseClient,
} from "./background.js";
import { buildMacOSAXDumpScript, parseMacOSAXTree } from "./ax-tree.js";

export type MacOSCommandRunner = (
  file: string,
  args: string[],
  timeoutMs?: number,
) => Promise<string>;

export interface MacOSDriverOptions {
  /** macOS bundle identifier (e.g. `"com.apple.Calculator"`). */
  bundleId?: string;
  /** macOS application name as known to System Events / `open -a`. */
  appName?: string;
  /** Path to `.app` bundle. */
  appPath?: string;
  /**
   * Driver engine: `"auto"` (prefers persistent native Swift AX/CGEvent daemon on macOS,
   * falls back to `"jxa"`), `"native"` (persistent Swift daemon), `"jxa"`, `"background"`
   * (clicks and types without the person's pointer, through `computer-use`), or `"appium-mac2"`.
   */
  engine?: "auto" | "native" | "jxa" | "background" | "appium-mac2";
  /** Injectable persistent native daemon client for tests. */
  nativeDaemon?: MacNativeDaemonClient;
  /** The `computer-use` program for `engine: "background"` (default: the one on `PATH`). */
  computerUsePath?: string;
  /** Appium Mac2 server URL when `engine: "appium-mac2"`. */
  appiumUrl?: string;
  /** Optional macOS window ID for targeted `screencapture -l <windowId>`. */
  windowId?: number;
  /** Maximum Accessibility tree walk depth for JXA `dumpHierarchy` (default 12). */
  maxDepth?: number;
  /** Optional DOM channel (e.g. `spana-bridge`). */
  domChannel?: DomChannel;
  /** Injectable `computer-use` client for unit tests. */
  computerUse?: ComputerUseClient;
  /** Injectable command runner for unit tests. */
  runner?: MacOSCommandRunner;
  /** Injectable file reader for screenshot unit tests. */
  readFile?: (path: string) => Uint8Array;
  /** Injectable `fetch` for `appium-mac2` unit tests. */
  fetchFn?: DesktopFetchFn;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_SCREEN = { width: 1440, height: 900 };

const MACOS_KEY_CODES = new Map<string, number>([
  ["enter", 36],
  ["return", 36],
  ["tab", 48],
  ["space", 49],
  ["backspace", 51],
  ["delete", 51],
  ["escape", 53],
  ["esc", 53],
  ["left", 123],
  ["arrowleft", 123],
  ["right", 124],
  ["arrowright", 124],
  ["down", 125],
  ["arrowdown", 125],
  ["up", 126],
  ["arrowup", 126],
]);

const W3C_KEYS = new Map<string, string>([
  ["enter", "\uE007"],
  ["return", "\uE006"],
  ["tab", "\uE004"],
  ["backspace", "\uE003"],
  ["delete", "\uE017"],
  ["escape", "\uE00C"],
  ["esc", "\uE00C"],
  ["left", "\uE012"],
  ["arrowleft", "\uE012"],
  ["up", "\uE013"],
  ["arrowup", "\uE013"],
  ["right", "\uE014"],
  ["arrowright", "\uE014"],
  ["down", "\uE015"],
  ["arrowdown", "\uE015"],
]);

function annotateMacOSPermissionError(file: string, detail: string): string {
  if (file === "osascript" && /not allowed assistive access|-1719|-25211/i.test(detail)) {
    return `${detail} (enable Accessibility permission for your terminal/runner in System Settings > Privacy & Security > Accessibility)`;
  }
  if (file === "osascript" && /-1743|Not authorized to send Apple events/i.test(detail)) {
    return `${detail} (enable Automation permission for System Events in System Settings > Privacy & Security > Automation)`;
  }
  if (file === "screencapture" && /could not create image from display/i.test(detail)) {
    return `${detail} (enable Screen Recording permission for your terminal/runner in System Settings > Privacy & Security > Screen & System Audio Recording, and ensure a display is unlocked)`;
  }
  return detail;
}

function defaultExecRunner(
  file: string,
  args: string[],
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = annotateMacOSPermissionError(file, stderr.trim() || err.message);
          reject(new Error(`${file} ${args.join(" ")} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("macOS gesture coordinates and durations must be finite");
  }
  return value;
}

function macEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `macOS ${label} failed: ${formatError(e)}` }),
  });
}

function buildCGClickScript(x: number, y: number, clicks = 1): string {
  const rx = Math.round(x);
  const ry = Math.round(y);
  return [
    `ObjC.import("CoreGraphics");`,
    `const pt = $.CGPointMake(${rx}, ${ry});`,
    `for (let i = 1; i <= ${clicks}; i++) {`,
    `  const down = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft);`,
    `  $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i);`,
    `  $.CGEventPost($.kCGHIDEventTap, down);`,
    `  const up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft);`,
    `  $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i);`,
    `  $.CGEventPost($.kCGHIDEventTap, up);`,
    `}`,
  ].join("\n");
}

function buildCGDragScript(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  durationMs: number,
): string {
  const sx = Math.round(startX);
  const sy = Math.round(startY);
  const ex = Math.round(endX);
  const ey = Math.round(endY);
  const steps = Math.max(2, Math.min(20, Math.round(durationMs / 25)));
  const delaySec = Math.max(0.005, durationMs / 1000 / steps).toFixed(3);
  return [
    `ObjC.import("CoreGraphics");`,
    `const p0 = $.CGPointMake(${sx}, ${sy});`,
    `$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, p0, $.kCGMouseButtonLeft));`,
    `for (let i = 1; i <= ${steps}; i++) {`,
    `  const t = i / ${steps};`,
    `  const p = $.CGPointMake(${sx} + (${ex - sx}) * t, ${sy} + (${ey - sy}) * t);`,
    `  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, p, $.kCGMouseButtonLeft));`,
    `  delay(${delaySec});`,
    `}`,
    `const p1 = $.CGPointMake(${ex}, ${ey});`,
    `$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, p1, $.kCGMouseButtonLeft));`,
  ].join("\n");
}

function buildMacOSLaunchArgs(target: string, options: MacOSDriverOptions): string[] {
  if (options.appPath) return ["-a", options.appPath];
  if (target.includes(".") || options.bundleId) return ["-b", target || options.bundleId || ""];
  return ["-a", target || options.appName || ""];
}

function buildMacOSDriverService(
  options: MacOSDriverOptions,
  w3c: W3CDesktopClient | undefined,
  background: BackgroundInput | undefined,
  nativeDaemon: MacNativeDaemonClient | undefined,
): RawDriverService {
  const run = options.runner ?? defaultExecRunner;
  const readBytes = options.readFile ?? ((p: string) => readFileSync(p));
  const { domChannel } = options;
  let currentTarget = options.appName ?? options.bundleId ?? options.appPath ?? "macos-desktop";
  let screenSize = { ...DEFAULT_SCREEN };

  const runJxa = (script: string) => run("osascript", ["-l", "JavaScript", "-e", script]);

  const captureScreenshot = async (): Promise<Uint8Array> => {
    if (w3c) return w3c.takeScreenshot();
    const dir = mkdtempSync(join(tmpdir(), "spana-macos-"));
    const shotPath = join(dir, "screen.png");
    try {
      const args = ["-x", "-t", "png"];
      // In the background other apps may cover the window, so the screen would show those.
      // -o leaves out the shadow, so the picture is exactly the window.
      if (background) args.push("-o", "-l", (await background.windowInUse()).id.slice(1));
      else if (options.windowId !== undefined) args.push("-l", String(options.windowId));
      args.push(shotPath);
      await run("screencapture", args);
      return readBytes(shotPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  return {
    ...(domChannel ? { domChannel } : {}),

    getDeviceInfo: Effect.sync(() => ({
      platform: "macos" as const,
      deviceId: options.bundleId ?? options.appName ?? "macos-local",
      name: options.appName ?? options.bundleId ?? "macOS Desktop",
      isEmulator: false,
      screenWidth: screenSize.width,
      screenHeight: screenSize.height,
      driverType: w3c
        ? "appium-mac2"
        : background
          ? "macos-background"
          : nativeDaemon
            ? "macos-native"
            : "macos-jxa",
    })),

    dumpHierarchy: macEffect("dumpHierarchy", async () => {
      if (w3c) return w3c.getSource();
      if (nativeDaemon) {
        const res = await nativeDaemon.request<{ tree: unknown }>({
          op: "tree",
          appName: options.appName,
          bundleId: options.bundleId ?? (currentTarget.includes(".") ? currentTarget : undefined),
          maxDepth: options.maxDepth ?? 12,
        });
        const raw = JSON.stringify(res.tree);
        const parsed = parseMacOSAXTree(raw);
        if (parsed.bounds.width > 0 && parsed.bounds.height > 0) {
          screenSize = { width: parsed.bounds.width, height: parsed.bounds.height };
        }
        return raw;
      }
      const script = buildMacOSAXDumpScript({
        ...ifDefined(options.appName, (value) => ({ appName: value })),
        ...ifDefined(
          options.bundleId ?? (currentTarget.includes(".") ? currentTarget : undefined),
          (value) => ({ bundleId: value }),
        ),
        ...ifDefined(options.maxDepth, (value) => ({ maxDepth: value })),
      });
      const raw = await runJxa(script);
      const parsed = parseMacOSAXTree(raw);
      if (parsed.bounds.width > 0 && parsed.bounds.height > 0) {
        screenSize = { width: parsed.bounds.width, height: parsed.bounds.height };
      }
      return raw;
    }),

    takeScreenshot: macEffect("takeScreenshot", captureScreenshot),
    captureMetrics:
      background &&
      macEffect("captureMetrics", async () => {
        const { x, y, width } = await background.windowInUse();
        return { x: -x, y: -y, width };
      }),

    tapAtCoordinate: (x, y) =>
      macEffect("tap", async () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        if (w3c) await w3c.tap(x, y);
        else if (background) await background.tap(x, y);
        else if (nativeDaemon) await nativeDaemon.request({ op: "tap", x, y, clicks: 1 });
        else await runJxa(buildCGClickScript(x, y, 1));
      }),

    doubleTapAtCoordinate: (x, y) =>
      macEffect("doubleTap", async () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        if (w3c) await w3c.doubleTap(x, y);
        else if (background) await background.doubleTap(x, y);
        else if (nativeDaemon) await nativeDaemon.request({ op: "tap", x, y, clicks: 2 });
        else await runJxa(buildCGClickScript(x, y, 2));
      }),

    runBatch: nativeDaemon
      ? (ops: readonly BatchStepOp[]) =>
          macEffect("runBatch", async (): Promise<BatchRunResponse> => {
            const mapped = ops.map((op) => {
              if (op.op === "pressKey") {
                return { op: "key", keyCode: MACOS_KEY_CODES.get(op.key.toLowerCase()) ?? 36 };
              }
              return { op: op.op, ...(op.op === "fill" ? { text: op.text } : {}) };
            });
            const res = await nativeDaemon.request<{
              ok: boolean;
              failedIndex?: number;
              error?: string;
              steps?: BatchStepResult[];
            }>({ op: "batch", ops: mapped });
            return {
              ok: res.ok,
              ...ifDefined(res.failedIndex, (defined) => ({ failedIndex: defined })),
              ...ifDefined(res.error, (defined) => ({ error: defined })),
              steps: Array.isArray(res.steps) ? res.steps : [],
            };
          })
      : undefined,

    longPressAtCoordinate: (x, y, durationMs) =>
      macEffect("longPress", async () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        finiteGestureValue(durationMs);
        if (w3c) {
          await w3c.longPress(x, y, durationMs);
          return;
        }
        if (background) {
          throw new Error('engine "background" has no long press; use engine "jxa" for this flow');
        }
        const delaySec = Math.max(0.05, durationMs / 1000).toFixed(3);
        const rx = Math.round(x);
        const ry = Math.round(y);
        await runJxa(
          [
            `ObjC.import("CoreGraphics");`,
            `const pt = $.CGPointMake(${rx}, ${ry});`,
            `$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft));`,
            `delay(${delaySec});`,
            `$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft));`,
          ].join("\n"),
        );
      }),

    swipe: (sx, sy, ex, ey, durationMs) =>
      macEffect("swipe", async () => {
        finiteGestureValue(sx);
        finiteGestureValue(sy);
        finiteGestureValue(ex);
        finiteGestureValue(ey);
        finiteGestureValue(durationMs);
        if (w3c) await w3c.swipe(sx, sy, ex, ey, durationMs);
        else if (background) await background.drag(sx, sy, ex, ey);
        else await runJxa(buildCGDragScript(sx, sy, ex, ey, durationMs));
      }),

    inputText: (text) =>
      macEffect("inputText", async () => {
        if (w3c) {
          await w3c.sendKeys(text);
          return;
        }
        if (background) {
          await background.type(text);
          return;
        }
        if (nativeDaemon) {
          await nativeDaemon.request({ op: "type", text });
          return;
        }
        await runJxa(`Application("System Events").keystroke(${JSON.stringify(text)});`);
      }),

    pressKey: (key) =>
      macEffect("pressKey", async () => {
        const lower = key.toLowerCase();
        if (w3c) {
          await w3c.pressKey(W3C_KEYS.get(lower) ?? key);
          return;
        }
        if (background) {
          await background.press(key);
          return;
        }
        const code = MACOS_KEY_CODES.get(lower);
        if (nativeDaemon) {
          if (code !== undefined) await nativeDaemon.request({ op: "key", keyCode: code });
          else await nativeDaemon.request({ op: "type", text: key });
          return;
        }
        if (code !== undefined) {
          await runJxa(`Application("System Events").keyCode(${code});`);
          return;
        }
        await runJxa(`Application("System Events").keystroke(${JSON.stringify(key)});`);
      }),

    hideKeyboard: Effect.void,

    launchApp: (bundleId) =>
      macEffect("launchApp", async () => {
        if (bundleId) currentTarget = bundleId;
        if (w3c) {
          await w3c.executeScript("macos: launchApp", [
            options.bundleId || bundleId
              ? { bundleId: bundleId || options.bundleId }
              : { path: options.appPath },
          ]);
          return;
        }
        const args = buildMacOSLaunchArgs(currentTarget, options);
        await run("open", background ? ["-g", ...args] : args);
      }),

    stopApp: (bundleId) =>
      macEffect("stopApp", async () => {
        const target = bundleId || options.bundleId || options.appName || currentTarget;
        if (w3c) {
          await w3c.executeScript("macos: terminateApp", [{ bundleId: target }]);
          return;
        }
        const script = target.includes(".")
          ? `const app = Application(${JSON.stringify(target)}); if (app.running()) app.quit();`
          : `const app = Application(${JSON.stringify(target)}); if (app.running()) app.quit();`;
        await runJxa(script);
      }),

    killApp: (bundleId) =>
      macEffect("killApp", async () => {
        if (!bundleId) {
          await w3c?.deleteSession();
          background?.close();
          await nativeDaemon?.close();
          await domChannel?.disconnect().catch(() => undefined);
          return;
        }
        if (w3c) {
          await w3c.executeScript("macos: terminateApp", [{ bundleId }]);
          return;
        }
        await run("killall", [bundleId]).catch(() =>
          runJxa(`Application(${JSON.stringify(bundleId)}).quit();`),
        );
      }),

    clearAppState: () => Effect.void,

    openLink: (url) =>
      macEffect("openLink", async () => {
        await run("open", [url]);
      }),

    back: macEffect("back", async () => {
      if (w3c) {
        await w3c.pressKey("\uE00C");
        return;
      }
      if (background) {
        await background.press("Escape");
        return;
      }
      await runJxa(`Application("System Events").keyCode(53);`);
    }),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      macEffect("evaluate", async () => {
        if (!domChannel?.isConnected()) {
          throw new Error("macOS evaluate() requires an attached spana-bridge DOM channel");
        }
        return domChannel.evaluate<T>(script, ...args);
      }),
  };
}

/**
 * Create a native macOS Accessibility driver backed by JXA (`osascript -l JavaScript`)
 * with optional W3C Appium Mac2 fallback (`engine: "appium-mac2"` + `appiumUrl`).
 */
export function createMacOSDriver(
  options: MacOSDriverOptions = {},
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.gen(function* () {
    const useW3c = options.engine === "appium-mac2" && Boolean(options.appiumUrl);
    const w3c =
      useW3c && options.appiumUrl
        ? new W3CDesktopClient({
            baseUrl: options.appiumUrl,
            capabilities: {
              platformName: "mac",
              "appium:automationName": "Mac2",
              ...(options.bundleId ? { "appium:bundleId": options.bundleId } : {}),
              ...(options.appPath ? { "appium:appPath": options.appPath } : {}),
            },
            fetchFn: options.fetchFn,
          })
        : undefined;
    if (options.engine === "background") {
      if (!options.appName) {
        return yield* new DriverError({
          message: 'macOS engine "background" needs apps.macos.appName, the name in the menu bar',
        });
      }
      const client =
        options.computerUse ?? createComputerUseClient(options.computerUsePath ?? "computer-use");
      return buildMacOSDriverService(
        options,
        undefined,
        createBackgroundInput(client, options.appName),
        undefined,
      );
    }
    let daemon = options.nativeDaemon;
    const wantsNative =
      !daemon &&
      !w3c &&
      !options.runner &&
      (options.engine === "native" || (options.engine === "auto" && process.platform === "darwin"));
    if (wantsNative) {
      daemon = yield* Effect.tryPromise({
        try: () => createMacNativeDaemon(),
        catch: (e) => new DriverError({ message: `macOS native daemon failed: ${formatError(e)}` }),
      }).pipe(
        Effect.catch((err) => (options.engine === "native" ? Effect.fail(err) : Effect.undefined)),
      );
    }
    return buildMacOSDriverService(options, w3c, undefined, daemon);
  }).pipe(Effect.withSpan("Spana.createMacOSDriver"));
}
