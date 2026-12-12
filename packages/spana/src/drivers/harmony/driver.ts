import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { allocatePort, releasePort } from "../../core/port-allocator.js";
import { CdpDomChannel } from "../../channels/cdp-client.js";
import { createCompositeDomChannel } from "../../channels/bridge-server.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import { findHDC, hdcFport, hdcFportRemove } from "../../device/harmony.js";
import { DriverError, formatError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import type { LaunchOptions, RawDriverService } from "../raw-driver.js";
import { parseHarmonyLayout } from "./layout.js";

export type HdcRunner = (args: string[], timeoutMs?: number) => Promise<string>;

export interface HarmonyDriverOptions {
  /** Entry ability name for `aa start -a <ability> -b <bundle>` (default: `"EntryAbility"`). */
  abilityName?: string;
  /** Fixed TCP port where the HarmonyOS app's ArkWeb DevTools listen (`webDebuggingPort`). */
  webDebuggingPort?: number;
  /** Optional explicit host TCP port to forward `webDebuggingPort` to (auto-allocated when omitted). */
  localCdpPort?: number;
  /** Optional pre-configured DOM channel (e.g. `spana-bridge`). */
  domChannel?: DomChannel;
  /** Cache TTL in ms for `uitest dumpLayout` (default: 400 ms; invalidated on mutating actions). */
  layoutCacheTtlMs?: number;
  /** Injectable `hdc` runner (primarily for unit tests). */
  runner?: HdcRunner;
  /** Fallback screen dimensions if layout root bounds are unavailable. */
  defaultScreenSize?: { width: number; height: number };
}

const REMOTE_LAYOUT_PATH = "/data/local/tmp/spana_layout.json";
const REMOTE_SCREENSHOT_PATH = "/data/local/tmp/spana_screen.jpeg";
const DEFAULT_SCREEN = { width: 1216, height: 2688 };

const ACCEPT_ALERT_LABELS = new Set([
  "allow",
  "always allow",
  "while using the app",
  "only this time",
  "ok",
  "confirm",
  "continue",
  "agree",
  "允许",
  "始终允许",
  "仅使用期间允许",
  "确定",
]);

const DISMISS_ALERT_LABELS = new Set([
  "deny",
  "don't allow",
  "cancel",
  "dismiss",
  "later",
  "not now",
  "close",
  "禁止",
  "不允许",
  "取消",
  "以后再说",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function createHdcExecRunner(target: string): HdcRunner {
  const hdc = findHDC() ?? "hdc";
  return (args, timeoutMs = 20_000) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        hdc,
        ["-t", target, ...args],
        { encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(`hdc ${args.join(" ")} failed: ${stderr?.trim() || err.message}`));
            return;
          }
          resolve(stdout);
        },
      );
    });
}

function mapKeyToUitest(key: string): string {
  const lower = key.toLowerCase();
  switch (lower) {
    case "back":
      return "Back";
    case "home":
      return "Home";
    case "enter":
    case "return":
      return "2054"; // KEYCODE_ENTER
    case "backspace":
    case "delete":
      return "2055"; // KEYCODE_DEL
    case "tab":
      return "2049"; // KEYCODE_TAB
    case "space":
      return "2050"; // KEYCODE_SPACE
    case "escape":
      return "2070"; // KEYCODE_ESCAPE
    case "volumeup":
    case "volume_up":
      return "16";
    case "volumedown":
    case "volume_down":
      return "17";
    default:
      return key;
  }
}

function findMatchingButton(root: Element, labels: Set<string>): Element | null {
  const queue: Element[] = [root];
  while (queue.length > 0) {
    const node = queue.shift()!;
    const candidates = [node.text, node.accessibilityLabel]
      .filter((s): s is string => Boolean(s))
      .map((s) => s.trim().toLowerCase());
    if (candidates.some((c) => labels.has(c)) && node.bounds.width > 0 && node.bounds.height > 0) {
      return node;
    }
    if (node.children) {
      queue.push(...node.children);
    }
  }
  return null;
}

/**
 * Parse `aa dump -a` output to determine whether `targetBundle` is currently in the
 * foreground, running in the background, or not running.
 */
export function parseHarmonyAppState(
  dumpOutput: string,
  targetBundle: string,
): "foreground" | "background" | "not_running" {
  if (!targetBundle || !dumpOutput.includes(targetBundle)) {
    return "not_running";
  }

  // `aa dump -a` emits sections per mission/ability record containing lines like:
  //   bundle name [com.example.app]
  //   state #FOREGROUND   (or `state #BACKGROUND`, `state #ACTIVE`, `state #INACTIVE`)
  const blocks = dumpOutput.split(/(?=AbilityRecord ID|Mission ID|app name \[|bundle name \[)/i);
  let sawBackground = false;
  for (const block of blocks) {
    if (!block.includes(targetBundle)) continue;
    if (/\bstate\s*#?\s*(?:FOREGROUND|ACTIVE|INITIAL)\b/i.test(block)) {
      return "foreground";
    }
    if (/\bstate\s*#?\s*(?:BACKGROUND|INACTIVE)\b/i.test(block)) {
      sawBackground = true;
    }
  }
  return sawBackground ? "background" : "background";
}

/**
 * Create a Spana `RawDriverService` for HarmonyOS devices and emulators via `hdc`,
 * `uitest` (native layout + `uiInput` + `snapshot_display`), and plain ArkWeb CDP over
 * `hdc fport`.
 */
export function createHarmonyDriver(
  target: string,
  bundleName: string,
  options?: HarmonyDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => {
    const run = options?.runner ?? createHdcExecRunner(target);
    const abilityName = options?.abilityName ?? "EntryAbility";
    const layoutCacheTtlMs = options?.layoutCacheTtlMs ?? 400;
    let screenSize = options?.defaultScreenSize ?? DEFAULT_SCREEN;
    let currentContext = "NATIVE_APP";
    let cachedLayout: { raw: string; at: number } | null = null;
    let forwardedCdp: { hostPort: number; devicePort: number } | null = null;

    // Set up ArkWeb plain CDP over `hdc fport` when webDebuggingPort is configured
    let cdpChannel: CdpDomChannel | undefined;
    if (options?.webDebuggingPort && !options.runner) {
      const hostPort = options.localCdpPort ?? allocatePort(9300);
      try {
        hdcFport(target, hostPort, options.webDebuggingPort);
        forwardedCdp = { hostPort, devicePort: options.webDebuggingPort };
        cdpChannel = new CdpDomChannel({ endpointUrl: `http://127.0.0.1:${hostPort}` });
      } catch {
        releasePort(hostPort);
      }
    }

    const domChannel: DomChannel | undefined =
      options?.domChannel && cdpChannel
        ? createCompositeDomChannel([options.domChannel, cdpChannel])
        : (options?.domChannel ?? cdpChannel);

    const invalidateCache = () => {
      cachedLayout = null;
    };

    const withTempDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
      const dir = mkdtempSync(join(tmpdir(), "spana-harmony-"));
      try {
        return await fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const dumpLayoutRaw = async (): Promise<string> => {
      if (cachedLayout && Date.now() - cachedLayout.at < layoutCacheTtlMs) {
        return cachedLayout.raw;
      }
      const raw = await withTempDir(async (dir) => {
        const localFile = join(dir, "layout.json");
        await run(["shell", `uitest dumpLayout -p ${REMOTE_LAYOUT_PATH}`], 30_000);
        await run(["file", "recv", REMOTE_LAYOUT_PATH, localFile], 15_000);
        return readFileSync(localFile, "utf8");
      });
      const parsed = parseHarmonyLayout(raw);
      if (parsed.bounds.width > 0 && parsed.bounds.height > 0) {
        screenSize = { width: parsed.bounds.width, height: parsed.bounds.height };
      }
      cachedLayout = { raw, at: Date.now() };
      return raw;
    };

    const dismissDialog = async (labels: Set<string>): Promise<boolean> => {
      invalidateCache();
      const raw = await dumpLayoutRaw();
      const root = parseHarmonyLayout(raw);
      const btn = findMatchingButton(root, labels);
      if (!btn) return false;
      const cx = Math.round(btn.bounds.x + btn.bounds.width / 2);
      const cy = Math.round(btn.bounds.y + btn.bounds.height / 2);
      await run(["shell", `uitest uiInput click ${cx} ${cy}`]);
      invalidateCache();
      return true;
    };

    const service: RawDriverService = {
      ...(domChannel ? { domChannel } : {}),

      dumpHierarchy: () =>
        Effect.tryPromise({
          try: () => dumpLayoutRaw(),
          catch: (e) =>
            new DriverError({ message: `HarmonyOS dumpLayout failed: ${formatError(e)}` }),
        }),

      tapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", `uitest uiInput click ${Math.round(x)} ${Math.round(y)}`]);
          },
          catch: (e) => new DriverError({ message: `HarmonyOS tap failed: ${formatError(e)}` }),
        }),

      doubleTapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", `uitest uiInput doubleClick ${Math.round(x)} ${Math.round(y)}`]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS doubleTap failed: ${formatError(e)}` }),
        }),

      longPressAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", `uitest uiInput longClick ${Math.round(x)} ${Math.round(y)}`]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS longPress failed: ${formatError(e)}` }),
        }),

      swipe: (sx, sy, ex, ey, durationMs) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            const dist = Math.hypot(ex - sx, ey - sy);
            const secs = Math.max(0.05, durationMs / 1000);
            const velocity = Math.max(200, Math.min(40_000, Math.round(dist / secs)));
            await run([
              "shell",
              `uitest uiInput swipe ${Math.round(sx)} ${Math.round(sy)} ${Math.round(ex)} ${Math.round(ey)} ${velocity}`,
            ]);
          },
          catch: (e) => new DriverError({ message: `HarmonyOS swipe failed: ${formatError(e)}` }),
        }),

      inputText: (text) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", `uitest uiInput text ${shellQuote(text)}`]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS inputText failed: ${formatError(e)}` }),
        }),

      pressKey: (key) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", `uitest uiInput keyEvent ${mapKeyToUitest(key)}`]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS pressKey failed: ${formatError(e)}` }),
        }),

      back: () =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", "uitest uiInput keyEvent Back"]);
          },
          catch: (e) => new DriverError({ message: `HarmonyOS back failed: ${formatError(e)}` }),
        }),

      hideKeyboard: () =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", "uitest uiInput keyEvent Back"]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS hideKeyboard failed: ${formatError(e)}` }),
        }),

      takeScreenshot: () =>
        Effect.tryPromise({
          try: () =>
            withTempDir(async (dir) => {
              const localFile = join(dir, "screen.jpeg");
              await run(["shell", `snapshot_display -f ${REMOTE_SCREENSHOT_PATH}`], 15_000);
              await run(["file", "recv", REMOTE_SCREENSHOT_PATH, localFile], 15_000);
              return new Uint8Array(readFileSync(localFile));
            }),
          catch: (e) =>
            new DriverError({ message: `HarmonyOS screenshot failed: ${formatError(e)}` }),
        }),

      getDeviceInfo: () =>
        Effect.tryPromise({
          try: async () => {
            try {
              await dumpLayoutRaw();
            } catch {
              // Use defaultScreenSize fallback
            }
            return {
              platform: "harmonyos" as const,
              deviceId: target,
              name: `HarmonyOS (${target})`,
              isEmulator: target.startsWith("127.0.0.1:") || target.startsWith("localhost:"),
              screenWidth: screenSize.width,
              screenHeight: screenSize.height,
              driverType: "harmonyos" as const,
            };
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS getDeviceInfo failed: ${formatError(e)}` }),
        }),

      launchApp: (appBundleName, opts?: LaunchOptions) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            const targetBundle = appBundleName || bundleName;
            await run(["shell", `aa force-stop ${targetBundle}`]).catch(() => {});
            if (opts?.clearState) {
              await run(["shell", `bm clean -n ${targetBundle} -d`]).catch(() => {});
            }
            const urlFlag = opts?.deepLink ? ` -U ${shellQuote(opts.deepLink)}` : "";
            await run(["shell", `aa start -a ${abilityName} -b ${targetBundle}${urlFlag}`]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS launchApp failed: ${formatError(e)}` }),
        }),

      stopApp: (appBundleName) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            const targetBundle = appBundleName || bundleName;
            if (!targetBundle) return;
            await run(["shell", `aa force-stop ${targetBundle}`]);
          },
          catch: (e) => new DriverError({ message: `HarmonyOS stopApp failed: ${formatError(e)}` }),
        }),

      killApp: (appBundleName) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            if (!appBundleName) {
              await domChannel?.disconnect().catch(() => {});
              if (forwardedCdp) {
                hdcFportRemove(target, forwardedCdp.hostPort, forwardedCdp.devicePort);
                releasePort(forwardedCdp.hostPort);
                forwardedCdp = null;
              }
              return;
            }
            await run(["shell", `aa force-stop ${appBundleName}`]);
          },
          catch: (e) => new DriverError({ message: `HarmonyOS killApp failed: ${formatError(e)}` }),
        }),

      backgroundApp: (durationSec?: number) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run(["shell", "uitest uiInput keyEvent Home"]);
            if (durationSec !== undefined && durationSec > 0 && bundleName) {
              await new Promise((resolve) => setTimeout(resolve, Math.round(durationSec * 1000)));
              await run(["shell", `aa start -a ${abilityName} -b ${bundleName}`]);
            }
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS backgroundApp failed: ${formatError(e)}` }),
        }),

      activateApp: (appBundleName?: string) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            const targetBundle = appBundleName || bundleName;
            if (!targetBundle) {
              throw new Error("No bundleName configured for activateApp");
            }
            await run(["shell", `aa start -a ${abilityName} -b ${targetBundle}`]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS activateApp failed: ${formatError(e)}` }),
        }),

      getAppState: (appBundleName?: string) =>
        Effect.tryPromise({
          try: async () => {
            const targetBundle = appBundleName || bundleName;
            if (!targetBundle) return "not_running" as const;
            const output = await run(["shell", "aa dump -a"]);
            return parseHarmonyAppState(output, targetBundle);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS getAppState failed: ${formatError(e)}` }),
        }),

      clearAppState: (appBundleName) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            const targetBundle = appBundleName || bundleName;
            await run(["shell", `aa force-stop ${targetBundle}`]).catch(() => {});
            await run(["shell", `bm clean -n ${targetBundle} -d`]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS clearAppState failed: ${formatError(e)}` }),
        }),

      openLink: (url) =>
        Effect.tryPromise({
          try: async () => {
            invalidateCache();
            await run([
              "shell",
              `aa start -a ${abilityName} -b ${bundleName} -U ${shellQuote(url)}`,
            ]);
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS openLink failed: ${formatError(e)}` }),
        }),

      acceptSystemAlert: () =>
        Effect.tryPromise({
          try: () => dismissDialog(ACCEPT_ALERT_LABELS),
          catch: (e) =>
            new DriverError({ message: `HarmonyOS acceptSystemAlert failed: ${formatError(e)}` }),
        }),

      dismissSystemAlert: () =>
        Effect.tryPromise({
          try: () => dismissDialog(DISMISS_ALERT_LABELS),
          catch: (e) =>
            new DriverError({ message: `HarmonyOS dismissSystemAlert failed: ${formatError(e)}` }),
        }),

      evaluate: (js) =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel?.isConnected()) {
              return await domChannel.evaluate(js);
            }
            if (domChannel) {
              await domChannel.connect();
              return await domChannel.evaluate(js);
            }
            throw new Error(
              "HarmonyOS evaluate() requires `apps.harmonyos.webDebuggingPort` (ArkWeb CDP) or `spana-bridge`",
            );
          },
          catch: (e) =>
            new DriverError({ message: `HarmonyOS evaluate failed: ${formatError(e)}` }),
        }),

      getContexts: () => Effect.succeed(["NATIVE_APP"]),
      getCurrentContext: () => Effect.succeed(currentContext),
      setContext: (ctx) => {
        currentContext = ctx;
        return Effect.void;
      },
    };

    return service;
  });
}
