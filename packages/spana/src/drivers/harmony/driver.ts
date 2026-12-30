import { ifDefined, ifTruthy } from "../../core/compact.js";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { allocateFreePort, releasePort } from "../../core/port-allocator.js";
import { CdpDomChannel } from "../../channels/cdp-client.js";
import { createCompositeDomChannel } from "../../channels/bridge-server.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import { findHDC, hdcFport, hdcFportRemove } from "../../device/harmony.js";
import { DriverError, formatError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import type { LaunchOptions, RawDriverService } from "../raw-driver.js";
import { parseHarmonyLayout } from "./layout.js";

type HdcRunner = (args: string[], timeoutMs?: number) => Promise<string>;

interface HarmonyDriverOptions {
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

const UITEST_KEY_MAP = new Map<string, string>([
  ["back", "Back"],
  ["home", "Home"],
  ["enter", "2054"], // KEYCODE_ENTER
  ["return", "2054"], // KEYCODE_ENTER
  ["backspace", "2055"], // KEYCODE_DEL
  ["delete", "2055"], // KEYCODE_DEL
  ["tab", "2049"], // KEYCODE_TAB
  ["space", "2050"], // KEYCODE_SPACE
  ["escape", "2070"], // KEYCODE_ESCAPE
  ["volumeup", "16"],
  ["volume_up", "16"],
  ["volumedown", "17"],
  ["volume_down", "17"],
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
            reject(new Error(`hdc ${args.join(" ")} failed: ${stderr.trim() || err.message}`));
            return;
          }
          resolve(stdout);
        },
      );
    });
}

function mapKeyToUitest(key: string): string {
  return UITEST_KEY_MAP.get(key.toLowerCase()) ?? key;
}

function labelMatchesSet(value: string | undefined, labels: Set<string>): boolean {
  return Boolean(value && labels.has(value.trim().toLowerCase()));
}

function findMatchingButton(root: Element, labels: Set<string>): Element | null {
  const queue: Element[] = [root];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) continue;
    if (
      (labelMatchesSet(node.text, labels) || labelMatchesSet(node.accessibilityLabel, labels)) &&
      node.bounds.width > 0 &&
      node.bounds.height > 0
    ) {
      return node;
    }
    if (node.children) {
      queue.push(...node.children);
    }
  }
  return null;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "spana-harmony-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

interface ForwardedArkWebCdp {
  forwarded: { hostPort: number; devicePort: number } | null;
  cdpChannel?: CdpDomChannel;
}

const setupArkWebCdp = Effect.fn("Spana.setupArkWebCdp")(function* (
  target: string,
  options?: HarmonyDriverOptions,
): Effect.fn.Return<ForwardedArkWebCdp> {
  if (!options?.webDebuggingPort || options.runner) {
    return { forwarded: null };
  }
  const hostPort = options.localCdpPort ?? (yield* Effect.promise(() => allocateFreePort(9300)));
  return forwardArkWebCdp(target, hostPort, options.webDebuggingPort);
});

function forwardArkWebCdp(
  target: string,
  hostPort: number,
  devicePort: number,
): ForwardedArkWebCdp {
  try {
    hdcFport(target, hostPort, devicePort);
    return {
      forwarded: { hostPort, devicePort },
      cdpChannel: new CdpDomChannel({ endpointUrl: `http://127.0.0.1:${hostPort}` }),
    };
  } catch {
    releasePort(hostPort);
    return { forwarded: null };
  }
}

function resolveHarmonyDomChannel(
  configuredChannel: DomChannel | undefined,
  cdpChannel: CdpDomChannel | undefined,
): DomChannel | undefined {
  if (configuredChannel && cdpChannel) {
    return createCompositeDomChannel([configuredChannel, cdpChannel]);
  }
  return configuredChannel ?? cdpChannel;
}

function tryHarmonyOp<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `HarmonyOS ${label} failed: ${formatError(e)}` }),
  });
}

interface HarmonyDriverState {
  readonly target: string;
  readonly bundleName: string;
  readonly abilityName: string;
  readonly layoutCacheTtlMs: number;
  readonly run: HdcRunner;
  readonly domChannel?: DomChannel;
  screenSize: { width: number; height: number };
  currentContext: string;
  cachedLayout: { raw: string; at: number } | null;
  forwardedCdp: { hostPort: number; devicePort: number } | null;
}

async function dumpHarmonyLayoutRaw(state: HarmonyDriverState): Promise<string> {
  if (state.cachedLayout && Date.now() - state.cachedLayout.at < state.layoutCacheTtlMs) {
    return state.cachedLayout.raw;
  }
  const raw = await withTempDir(async (dir) => {
    const localFile = join(dir, "layout.json");
    await state.run(["shell", `uitest dumpLayout -p ${REMOTE_LAYOUT_PATH}`], 30_000);
    await state.run(["file", "recv", REMOTE_LAYOUT_PATH, localFile], 15_000);
    return readFileSync(localFile, "utf8");
  });
  const parsed = parseHarmonyLayout(raw);
  if (parsed.bounds.width > 0 && parsed.bounds.height > 0) {
    state.screenSize = { width: parsed.bounds.width, height: parsed.bounds.height };
  }
  state.cachedLayout = { raw, at: Date.now() };
  return raw;
}

async function dismissHarmonyDialog(
  state: HarmonyDriverState,
  labels: Set<string>,
): Promise<boolean> {
  state.cachedLayout = null;
  const raw = await dumpHarmonyLayoutRaw(state);
  const root = parseHarmonyLayout(raw);
  const btn = findMatchingButton(root, labels);
  if (!btn) return false;
  const cx = Math.round(btn.bounds.x + btn.bounds.width / 2);
  const cy = Math.round(btn.bounds.y + btn.bounds.height / 2);
  await state.run(["shell", `uitest uiInput click ${cx} ${cy}`]);
  state.cachedLayout = null;
  return true;
}

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("HarmonyOS gesture coordinates and durations must be finite");
  }
  return value;
}

function finiteRound(value: number): number {
  return Math.round(finiteGestureValue(value));
}

function buildHarmonyService(state: HarmonyDriverState): RawDriverService {
  const invalidateCache = () => {
    state.cachedLayout = null;
  };
  const runUiInput = (label: string, command: string | (() => string)) =>
    tryHarmonyOp(label, async () => {
      invalidateCache();
      const text = typeof command === "function" ? command() : command;
      await state.run(["shell", `uitest uiInput ${text}`]);
    });

  return {
    ...ifTruthy(state.domChannel, (v) => ({ domChannel: v })),

    dumpHierarchy: tryHarmonyOp("dumpLayout", () => dumpHarmonyLayoutRaw(state)),

    tapAtCoordinate: (x, y) => runUiInput("tap", () => `click ${finiteRound(x)} ${finiteRound(y)}`),

    doubleTapAtCoordinate: (x, y) =>
      runUiInput("doubleTap", () => `doubleClick ${finiteRound(x)} ${finiteRound(y)}`),

    longPressAtCoordinate: (x, y, durationMs) =>
      runUiInput("longPress", () => {
        finiteGestureValue(durationMs);
        return `longClick ${finiteRound(x)} ${finiteRound(y)}`;
      }),

    swipe: (sx, sy, ex, ey, durationMs) =>
      runUiInput("swipe", () => {
        finiteGestureValue(durationMs);
        const dist = Math.hypot(finiteGestureValue(ex - sx), finiteGestureValue(ey - sy));
        const secs = Math.max(0.05, durationMs / 1000);
        const velocity = Math.max(200, Math.min(40_000, Math.round(dist / secs)));
        return `swipe ${finiteRound(sx)} ${finiteRound(sy)} ${finiteRound(ex)} ${finiteRound(ey)} ${velocity}`;
      }),

    inputText: (text) => runUiInput("inputText", `text ${shellQuote(text)}`),

    pressKey: (key) => runUiInput("pressKey", `keyEvent ${mapKeyToUitest(key)}`),

    back: runUiInput("back", "keyEvent Back"),

    hideKeyboard: runUiInput("hideKeyboard", "keyEvent Back"),

    takeScreenshot: tryHarmonyOp("screenshot", () =>
      withTempDir(async (dir) => {
        const localFile = join(dir, "screen.jpeg");
        await state.run(["shell", `snapshot_display -f ${REMOTE_SCREENSHOT_PATH}`], 15_000);
        await state.run(["file", "recv", REMOTE_SCREENSHOT_PATH, localFile], 15_000);
        return new Uint8Array(readFileSync(localFile));
      }),
    ),

    getDeviceInfo: tryHarmonyOp("getDeviceInfo", async () => {
      try {
        await dumpHarmonyLayoutRaw(state);
      } catch {
        // Use defaultScreenSize fallback
      }
      return {
        platform: "harmonyos" as const,
        deviceId: state.target,
        name: `HarmonyOS (${state.target})`,
        isEmulator: state.target.startsWith("127.0.0.1:") || state.target.startsWith("localhost:"),
        screenWidth: state.screenSize.width,
        screenHeight: state.screenSize.height,
        driverType: "harmonyos" as const,
      };
    }),

    launchApp: (appBundleName, opts?: LaunchOptions) =>
      tryHarmonyOp("launchApp", async () => {
        invalidateCache();
        const targetBundle = appBundleName || state.bundleName;
        await state.run(["shell", `aa force-stop ${targetBundle}`]).catch(() => {});
        if (opts?.clearState) {
          await state.run(["shell", `bm clean -n ${targetBundle} -d`]).catch(() => {});
        }
        const urlFlag = opts?.deepLink ? ` -U ${shellQuote(opts.deepLink)}` : "";
        await state.run(["shell", `aa start -a ${state.abilityName} -b ${targetBundle}${urlFlag}`]);
      }),

    stopApp: (appBundleName) =>
      tryHarmonyOp("stopApp", async () => {
        invalidateCache();
        const targetBundle = appBundleName || state.bundleName;
        if (!targetBundle) return;
        await state.run(["shell", `aa force-stop ${targetBundle}`]);
      }),

    killApp: (appBundleName) =>
      tryHarmonyOp("killApp", async () => {
        invalidateCache();
        if (!appBundleName) {
          await state.domChannel?.disconnect().catch(() => {});
          if (state.forwardedCdp) {
            hdcFportRemove(
              state.target,
              state.forwardedCdp.hostPort,
              state.forwardedCdp.devicePort,
            );
            releasePort(state.forwardedCdp.hostPort);
            state.forwardedCdp = null;
          }
          return;
        }
        await state.run(["shell", `aa force-stop ${appBundleName}`]);
      }),

    backgroundApp: (durationSec?: number) =>
      tryHarmonyOp("backgroundApp", async () => {
        invalidateCache();
        await state.run(["shell", "uitest uiInput keyEvent Home"]);
        if (durationSec !== undefined && durationSec > 0 && state.bundleName) {
          await new Promise((resolve) => setTimeout(resolve, Math.round(durationSec * 1000)));
          await state.run(["shell", `aa start -a ${state.abilityName} -b ${state.bundleName}`]);
        }
      }),

    activateApp: (appBundleName?: string) =>
      tryHarmonyOp("activateApp", async () => {
        invalidateCache();
        const targetBundle = appBundleName || state.bundleName;
        if (!targetBundle) {
          throw new Error("No bundleName configured for activateApp");
        }
        await state.run(["shell", `aa start -a ${state.abilityName} -b ${targetBundle}`]);
      }),

    getAppState: (appBundleName?: string) =>
      tryHarmonyOp("getAppState", async () => {
        const targetBundle = appBundleName || state.bundleName;
        if (!targetBundle) return "not_running" as const;
        const output = await state.run(["shell", "aa dump -a"]);
        return parseHarmonyAppState(output, targetBundle);
      }),

    clearAppState: (appBundleName) =>
      tryHarmonyOp("clearAppState", async () => {
        invalidateCache();
        const targetBundle = appBundleName || state.bundleName;
        await state.run(["shell", `aa force-stop ${targetBundle}`]).catch(() => {});
        await state.run(["shell", `bm clean -n ${targetBundle} -d`]);
      }),

    openLink: (url) =>
      tryHarmonyOp("openLink", async () => {
        invalidateCache();
        await state.run([
          "shell",
          `aa start -a ${state.abilityName} -b ${state.bundleName} -U ${shellQuote(url)}`,
        ]);
      }),

    acceptSystemAlert: () =>
      tryHarmonyOp("acceptSystemAlert", () => dismissHarmonyDialog(state, ACCEPT_ALERT_LABELS)),

    dismissSystemAlert: () =>
      tryHarmonyOp("dismissSystemAlert", () => dismissHarmonyDialog(state, DISMISS_ALERT_LABELS)),

    evaluate: (js) =>
      tryHarmonyOp("evaluate", async () => {
        if (!state.domChannel) {
          throw new Error(
            "HarmonyOS evaluate() requires `apps.harmonyos.webDebuggingPort` (ArkWeb CDP) or `spana-bridge`",
          );
        }
        if (!state.domChannel.isConnected()) {
          await state.domChannel.connect();
        }
        return state.domChannel.evaluate(js);
      }),

    getContexts: () => Effect.succeed(["NATIVE_APP"]),
    getCurrentContext: () => Effect.succeed(state.currentContext),
    setContext: (ctx) => {
      state.currentContext = ctx;
      return Effect.void;
    },
  };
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
  return Effect.gen(function* () {
    const { forwarded, cdpChannel } = yield* setupArkWebCdp(target, options);
    const state: HarmonyDriverState = {
      target,
      bundleName,
      abilityName: options?.abilityName ?? "EntryAbility",
      layoutCacheTtlMs: options?.layoutCacheTtlMs ?? 400,
      run: options?.runner ?? createHdcExecRunner(target),
      ...ifDefined(resolveHarmonyDomChannel(options?.domChannel, cdpChannel), (value) => ({
        domChannel: value,
      })),
      screenSize: options?.defaultScreenSize ?? DEFAULT_SCREEN,
      currentContext: "NATIVE_APP",
      cachedLayout: null,
      forwardedCdp: forwarded,
    };
    return buildHarmonyService(state);
  }).pipe(Effect.withSpan("Spana.createHarmonyDriver"));
}
