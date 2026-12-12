import { Effect } from "effect";
import { DriverError, formatError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import type { Selector, SystemUIElementType } from "../../schemas/selector.js";
import { hasLaunchDeviceState } from "../launch-options.js";
import { resolveIOSKey } from "../native-keys.js";
import { deviceEffect, iosSimulatorControls } from "../device-controls.js";
import type { RawDriverService, LaunchOptions, NetworkConditions } from "../raw-driver.js";
import { WDAClient, type WdaInlineElement } from "./client.js";
import { IosHidClient } from "./ios-hid.js";
import {
  installedUrlSchemesOnSimulator,
  launchOnSimulator,
  launchWithUrlOnSimulator,
  terminateOnSimulator,
  resetSimulatorKeychain,
  pfctlSetOffline,
  pfctlSetThrottle,
  pfctlResetNetwork,
} from "../../device/ios.js";
import { resolveNetworkConditions } from "../network-profiles.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import { createWebKitInspectorChannel } from "../../channels/webkit-inspector.js";
import { createCompositeDomChannel } from "../../channels/bridge-server.js";

export interface WDADriverOptions {
  /** Optional pre-configured DOM channel (e.g. spana-bridge or custom inspector) */
  domChannel?: DomChannel;
  /** WebKit Remote Inspector proxy URL (e.g. http://127.0.0.1:9221) */
  webkitInspectorUrl?: string;
  /** WebKit Remote Inspector proxy port (default: 9221) */
  webkitInspectorPort?: number;
  /** Auto-start ios_webkit_debug_proxy when available */
  autoStartInspectorProxy?: boolean;
  /** Optional warm session ID to reattach to without paying POST /session latency */
  warmSessionId?: string;
  /** Callback fired when a new WDA session is created so callers can persist it */
  onSessionCreated?: (sessionId: string) => void;
  /**
   * When a DOM channel (spana-bridge / WebKit Inspector) is already connected after first launch,
   * reuse the running iOS app via fast storage clear + reload (~40ms) on subsequent `launchApp()`
   * calls instead of terminating and cold-booting the simulator app (~800–2000ms). Default: true.
   */
  fastWebViewReset?: boolean;
  /** WDA typing speed in keys/sec (0 = WDA default ~60/s). Default: 25. */
  typingFrequency?: number;
  /**
   * iOS Simulator touch/gesture input engine:
   * - `"auto"` (default): uses direct CoreSimulator/SimulatorKit HID injection (`spana-ios-hid`,
   *   ~15–40 ms per tap) on macOS Simulators and falls back seamlessly to WDA if unavailable.
   * - `"hid"`: requires direct Simulator HID injection.
   * - `"wda"`: sends all touches through WDA HTTP endpoints.
   */
  inputEngine?: "auto" | "hid" | "wda";
  /** WDA tap strategy when not using Simulator HID: `"actions"` (default, W3C POST /actions) or `"wda"` (POST /wda/tap). */
  tapStrategy?: "actions" | "wda";
  /** WDA screenshot format: `"png"` (default, lossless) or `"jpeg"` (~3–5× faster via WDA screenshotQuality=2). */
  screenshotFormat?: "png" | "jpeg";
  /**
   * Capture Simulator PNG screenshots directly via `xcrun simctl io screenshot` (~127 ms,
   * bypassing WDA HTTP+base64 overhead) with automatic fallback to WDA. Default: `true` on macOS Simulator.
   */
  fastSimulatorScreenshot?: boolean;
  /** Optional pre-connected HID client (primarily for testing). */
  hidClient?: IosHidClient;
  /** Override path to precompiled `spana-ios-hid` binary. */
  hidBinaryPath?: string;
  /** Override path to `SpanaIosHid.swift` source. */
  hidSourcePath?: string;
}

const WDA_TEXT_FIELD_TYPES = new Set([
  "XCUIElementTypeTextField",
  "XCUIElementTypeSecureTextField",
  "XCUIElementTypeTextView",
  "XCUIElementTypeSearchField",
]);

const WDA_CLICKABLE_TYPES = new Set([
  "XCUIElementTypeButton",
  "XCUIElementTypeLink",
  "XCUIElementTypeTextField",
  "XCUIElementTypeSecureTextField",
  "XCUIElementTypeSearchField",
  "XCUIElementTypeSwitch",
  "XCUIElementTypeSlider",
  "XCUIElementTypeStepper",
  "XCUIElementTypeSegmentedControl",
  "XCUIElementTypeCell",
  "XCUIElementTypeTab",
  "XCUIElementTypeTabBar",
  "XCUIElementTypeMenu",
  "XCUIElementTypeMenuItem",
  "XCUIElementTypePickerWheel",
  "XCUIElementTypeDatePicker",
  "XCUIElementTypeToggle",
  "XCUIElementTypePageIndicator",
]);

const WDA_TYPE_PREDICATES: Record<SystemUIElementType, string> = {
  textField:
    "type == 'XCUIElementTypeTextField' OR type == 'XCUIElementTypeSearchField' OR type == 'XCUIElementTypeTextView'",
  secureTextField: "type == 'XCUIElementTypeSecureTextField'",
  button: "type == 'XCUIElementTypeButton'",
  switch: "type == 'XCUIElementTypeSwitch' OR type == 'XCUIElementTypeToggle'",
  link: "type == 'XCUIElementTypeLink'",
  text: "type == 'XCUIElementTypeStaticText'",
};

/** Format `launchArguments` record into iOS `-Key value` process arguments. */
export function formatIOSLaunchArguments(args?: Record<string, unknown>): string[] {
  if (!args) return [];
  const result: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    result.push(key.startsWith("-") ? key : `-${key}`);
    result.push(
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : JSON.stringify(value),
    );
  }
  return result;
}

function escapePredicateString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

/** Build an NSPredicate for fast 1-RTT WDA `systemUI` lookup, or `null` to fall back to `/source`. */
export function buildWdaSystemUIPredicate(selector: Selector): string | null {
  if (typeof selector !== "object" || selector === null) return null;
  if (!("systemUI" in selector) || selector.systemUI !== true) return null;
  if (
    selector.within ||
    selector.frame ||
    selector.has ||
    selector.hasNot ||
    selector.hasText !== undefined ||
    selector.hasNotText !== undefined
  ) {
    return null;
  }
  if ("accessibilityLabel" in selector) {
    return `label == '${escapePredicateString(selector.accessibilityLabel)}'`;
  }
  if ("type" in selector) {
    return WDA_TYPE_PREDICATES[selector.type] ?? null;
  }
  return null;
}

/** Convert an inline-attribute WDA element response into Spana's shared `Element` shape. */
export function wdaInlineElementToElement(raw: WdaInlineElement): Element {
  const elementType = raw.type || undefined;
  const id = raw.name || undefined;
  const accessibilityLabel = raw.label || undefined;
  const rawVal = raw["attribute/value"] ?? raw.value;
  const isTextField = elementType !== undefined && WDA_TEXT_FIELD_TYPES.has(elementType);
  const value = isTextField && rawVal ? rawVal : undefined;
  const text = (rawVal || undefined) ?? (!isTextField ? accessibilityLabel : undefined);
  const rect = raw.rect ?? { x: 0, y: 0, width: 0, height: 0 };
  const bounds = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
  const clickable = elementType !== undefined ? WDA_CLICKABLE_TYPES.has(elementType) : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(accessibilityLabel !== undefined ? { accessibilityLabel } : {}),
    ...(elementType !== undefined ? { elementType } : {}),
    bounds,
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    visible: raw.visible !== false,
    ...(clickable !== undefined ? { clickable } : {}),
  };
}

function isNoAlertError(error: unknown): boolean {
  const msg = String(error).toLowerCase();
  return (
    msg.includes("no such alert") ||
    msg.includes("no alert") ||
    msg.includes("does not have any alerts") ||
    msg.includes("no open modal dialog") ||
    /→\s*404/.test(msg)
  );
}

/** Pure decision for whether `launchApp()` may take the fast WebView reset path instead of a native launch. */
export function canFastResetLaunch(state: {
  hasLaunchedOnce: boolean;
  appStopped: boolean;
  fastWebViewReset?: boolean;
  domConnected: boolean;
  opts?: LaunchOptions;
}): boolean {
  if (!state.hasLaunchedOnce || state.appStopped) return false;
  if (state.fastWebViewReset === false) return false;
  if (!state.domConnected) return false;
  const opts = state.opts;
  if (opts?.deepLink || opts?.clearKeychain || hasLaunchDeviceState(opts?.deviceState)) {
    return false;
  }
  if (opts?.launchArguments && Object.keys(opts.launchArguments).length > 0) {
    return false;
  }
  return true;
}

/**
 * Execute a WDA system alert action (`accept` or `dismiss`) and verify via
 * `getAlertText()` that the alert actually disappeared. WDA can return 200
 * while an alert is still animating in and ignore the tap; retry up to
 * `maxAttempts` times (default 3) and throw if the alert never clears.
 */
export async function settleSystemAlertAction(params: {
  action: () => Promise<void>;
  getAlertText: () => Promise<string>;
  label: "accept" | "dismiss";
  maxAttempts?: number;
  settleTimeoutMs?: number;
  pollIntervalMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const maxAttempts = params.maxAttempts ?? 3;
  const settleTimeoutMs = params.settleTimeoutMs ?? 1500;
  const pollIntervalMs = params.pollIntervalMs ?? 150;
  const sleepFn = params.sleepFn ?? sleep;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await params.action();
    } catch (err) {
      if (isNoAlertError(err)) {
        // On attempt 1, no alert was present at all; on retry, the previous attempt cleared it.
        return attempt > 1;
      }
      throw err;
    }

    const deadline = Date.now() + settleTimeoutMs;
    while (true) {
      try {
        await params.getAlertText();
      } catch (err) {
        if (isNoAlertError(err)) {
          return true;
        }
        throw err;
      }
      if (Date.now() >= deadline) break;
      await sleepFn(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
    }
  }

  throw new Error(
    `iOS system alert remained on screen after ${maxAttempts} ${params.label} attempts`,
  );
}

/**
 * Converts a millisecond duration (spana convention) to seconds (WDA convention).
 */
function msToSec(ms: number): number {
  return ms / 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function replaceUrlScheme(url: string, scheme: string): string | null {
  const match = url.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/.*)$/);
  if (!match) return null;
  return `${scheme}:${match[2]}`;
}

function isSessionError(error: unknown): boolean {
  const msg = String(error).toLowerCase();
  return (
    msg.includes("session does not exist") ||
    msg.includes("unable to connect") ||
    msg.includes("no active session") ||
    msg.includes("invalid session") ||
    /status[:\s]*404/.test(msg)
  );
}

export function createWDADriver(
  host: string,
  port: number,
  bundleId: string,
  simulatorUdid?: string,
  snapshotMaxDepth = 100,
  driverOptions?: WDADriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.gen(function* () {
    const client = new WDAClient(host, port, {
      tapStrategy: driverOptions?.tapStrategy,
      screenshotFormat: driverOptions?.screenshotFormat,
    });
    let currentContext = "NATIVE_APP";
    let currentOrientation: "portrait" | "landscape" = "portrait";
    let hasLaunchedOnce = false;
    let appStopped = false;

    const inputEngine = driverOptions?.inputEngine ?? "auto";
    let hidClient: IosHidClient | null = driverOptions?.hidClient ?? null;
    const ownedHid = !driverOptions?.hidClient;
    let lastHidTapAt = 0;

    if (!hidClient && simulatorUdid && inputEngine !== "wda" && process.platform === "darwin") {
      const connected = yield* Effect.tryPromise({
        try: () =>
          IosHidClient.connect(simulatorUdid, {
            binaryPath: driverOptions?.hidBinaryPath,
            sourcePath: driverOptions?.hidSourcePath,
          }),
        catch: (e) =>
          new DriverError({
            message: `Failed to connect iOS Simulator HID helper: ${formatError(e)}`,
          }),
      }).pipe(
        Effect.catch((err) => {
          if (inputEngine === "hid") {
            return Effect.fail(err);
          }
          console.log(
            `iOS Simulator input: falling back to WDA (${err instanceof Error ? err.message : String(err)})`,
          );
          return Effect.succeed(null);
        }),
      );
      hidClient = connected;
      if (hidClient) {
        console.log(
          `iOS Simulator input: direct HID (${hidClient.info.transport}, CoreSimulator ${hidClient.info.coreSimulatorVersion})`,
        );
      }
    }

    /**
     * A direct HID tap returns as soon as the touch-up event is injected (~38 ms),
     * before iOS finishes moving focus and raising the keyboard for a system-UI field.
     * Wait briefly for an active focused element before WDA `sendKeys` starts typing
     * so the first character is never duplicated or interleaved.
     */
    const waitForFocusAfterHidTap = async (): Promise<string | null> => {
      const elapsed = Date.now() - lastHidTapAt;
      if (lastHidTapAt === 0 || elapsed > 600) {
        return client.getActiveElement();
      }
      lastHidTapAt = 0;
      // Tight first check (0 ms initial sleep): return immediately if UIKit already focused the field.
      let activeId = await client.getActiveElement();
      const deadline = Date.now() + 400;
      while (!activeId && Date.now() < deadline) {
        await sleep(25);
        activeId = await client.getActiveElement();
      }
      return activeId;
    };

    const withHidFallback = async (
      hidFn: (hid: IosHidClient) => Promise<void>,
      wdaFn: () => Promise<void>,
    ): Promise<void> => {
      if (hidClient && hidClient.isAlive()) {
        try {
          await hidFn(hidClient);
          return;
        } catch (err) {
          if (inputEngine === "hid") {
            throw err;
          }
          // Auto mode: disable failing HID client and fall back to WDA cleanly
          const failingHid = hidClient;
          hidClient = null;
          if (ownedHid) {
            try {
              await failingHid.close();
            } catch {
              /* helper already exited */
            }
          }
        }
      }
      await withSessionRecovery(wdaFn);
    };

    const waitForWdaReady = async (maxMs: number): Promise<void> => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        try {
          await client.getWindowSize(true);
          return;
        } catch {
          await sleep(40);
        }
      }
    };

    const inspectorChannel = createWebKitInspectorChannel({
      endpointUrl: driverOptions?.webkitInspectorUrl,
      port: driverOptions?.webkitInspectorPort,
      udid: simulatorUdid,
      bundleId: bundleId || undefined,
      autoStartProxy: driverOptions?.autoStartInspectorProxy ?? false,
    });

    const domChannel: DomChannel = driverOptions?.domChannel
      ? createCompositeDomChannel([driverOptions.domChannel, inspectorChannel])
      : inspectorChannel;

    const createSessionWithRetry = async (targetBundleId?: string) => {
      let lastError: unknown;

      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          return await client.createSession(targetBundleId);
        } catch (error) {
          lastError = error;
          if (attempt === 4) {
            throw error;
          }
          await sleep(1000);
        }
      }

      throw lastError ?? new Error("Failed to create WDA session");
    };

    const withSessionRecovery = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (error) {
        if (!isSessionError(error)) throw error;
        // Session lost — recreate and retry
        try {
          await client.deleteSession();
        } catch {
          /* already gone */
        }
        await createSessionWithRetry(bundleId || undefined);
        try {
          await client.disableQuiescence();
        } catch {
          /* non-critical — quiescence setting may fail on fresh sessions */
        }
        return await fn();
      }
    };

    const activateSimulatorApp = async (targetBundleId: string) => {
      if (!targetBundleId) return;
      await client.activateApp(targetBundleId);
      await waitForWdaReady(400);
    };

    const openSimulatorUrl = async (url: string, targetBundleId = bundleId) => {
      if (!simulatorUdid) {
        await client.openUrl(url);
        return;
      }

      try {
        await activateSimulatorApp(targetBundleId);
        await client.openUrl(url);
        await waitForWdaReady(400);
        return;
      } catch {
        // Some simulator sessions lose their WDA attachment while the app stays
        // alive. Recreate the session and retry /url once before falling back
        // to a simulator relaunch.
        try {
          await client.deleteSession();
        } catch {
          /* old session may already be gone */
        }

        try {
          await createSessionWithRetry(targetBundleId);
          await client.disableQuiescence();
          await activateSimulatorApp(targetBundleId);
          await client.openUrl(url);
          await waitForWdaReady(400);
          return;
        } catch {
          // Fall back to simulator relaunch below if WDA still can't route the
          // URL through the active session on this environment.
        }
      }

      const fallbackSchemes = installedUrlSchemesOnSimulator(simulatorUdid, targetBundleId);
      const candidates = [
        url,
        ...fallbackSchemes
          .map((scheme) => replaceUrlScheme(url, scheme))
          .filter((candidate): candidate is string => Boolean(candidate)),
      ].filter((candidate, index, all) => all.indexOf(candidate) === index);

      let lastError: unknown;

      for (const candidate of candidates) {
        try {
          // Terminate app first, then relaunch with the URL to bypass the
          // system confirmation dialog that simctl openurl can trigger.
          terminateOnSimulator(simulatorUdid, targetBundleId);
          await sleep(500);
          launchWithUrlOnSimulator(simulatorUdid, targetBundleId, candidate);
          await sleep(1500);
          // Re-create WDA session to attach to the freshly launched app
          try {
            await client.deleteSession();
          } catch {
            /* old session may be stale */
          }
          await createSessionWithRetry(targetBundleId);
          await client.disableQuiescence();
          await activateSimulatorApp(targetBundleId);
          return;
        } catch (error) {
          lastError = error;
        }
      }

      // All candidates failed — ensure we still have a valid session
      // so subsequent operations don't fail with "no active session"
      if (!client.hasSession()) {
        try {
          await createSessionWithRetry(targetBundleId);
          await client.disableQuiescence();
        } catch {
          // Session recovery failed — will surface on next operation
        }
      }

      throw lastError ?? new Error(`Failed to open URL: ${url}`);
    };

    // Reuse a warm WDA session if provided and still alive (~1-3s faster than POST /session)
    let reusedWarmSession = false;
    if (driverOptions?.warmSessionId && typeof client.attachSession === "function") {
      client.attachSession(driverOptions.warmSessionId);
      const alive = yield* Effect.tryPromise({
        try: () => client.isSessionAlive(),
        catch: (error) =>
          new DriverError({ message: error instanceof Error ? error.message : String(error) }),
      }).pipe(
        Effect.tapError((error) =>
          Effect.logDebug(`wda isSessionAlive fallback: ${String(error)}`),
        ),
        Effect.orElseSucceed(() => false),
      );
      reusedWarmSession = alive;
    }

    if (!reusedWarmSession) {
      // Create session — must succeed before we can do anything
      const createdId = yield* Effect.tryPromise({
        try: () => createSessionWithRetry(bundleId || undefined),
        catch: (e) =>
          new DriverError({ message: `Failed to create WDA session: ${formatError(e)}` }),
      });
      driverOptions?.onSessionCreated?.(createdId);

      // Batch quiescence, animation cool-off, snapshot depth, inline element attributes,
      // and optional JPEG screenshot quality into a single WDA settings round trip.
      yield* Effect.tryPromise({
        try: () =>
          client.configureSessionSettings({
            snapshotMaxDepth,
            screenshotFormat: driverOptions?.screenshotFormat,
          }),
        catch: (e) =>
          new DriverError({ message: `Failed to configure WDA settings: ${formatError(e)}` }),
      });
    }

    const service: RawDriverService = {
      ...iosSimulatorControls(simulatorUdid),
      setOrientation: (orientation) =>
        deviceEffect("setOrientation", async () => {
          await withSessionRecovery(() =>
            client.setOrientation(orientation === "portrait" ? "PORTRAIT" : "LANDSCAPE"),
          );
          currentOrientation = orientation;
        }),
      domChannel,

      // -----------------------------------------------------------------------
      // Hierarchy
      // -----------------------------------------------------------------------
      dumpHierarchy: Effect.tryPromise({
        try: () => withSessionRecovery(() => client.getSource()),
        catch: (e) => new DriverError({ message: `Failed to get page source: ${formatError(e)}` }),
      }),

      findNativeElement: (selector) => {
        const predicate = buildWdaSystemUIPredicate(selector);
        if (!predicate) {
          return Effect.undefined;
        }
        return Effect.tryPromise({
          try: async () => {
            const rawMatches = await withSessionRecovery(() =>
              client.findElementsByPredicate(predicate),
            );
            const elements = rawMatches
              .map(wdaInlineElementToElement)
              .filter(
                (el) =>
                  el.visible !== false &&
                  el.bounds.width > 0 &&
                  el.bounds.height > 0 &&
                  el.bounds.x + el.bounds.width / 2 >= 0 &&
                  el.bounds.y + el.bounds.height / 2 >= 0,
              );
            if (elements.length === 0) return null;
            if (typeof selector === "object" && selector !== null && !("point" in selector)) {
              if (selector.first) return elements[0] ?? null;
              if (selector.last) return elements[elements.length - 1] ?? null;
              if (selector.nth !== undefined) {
                const idx = selector.nth < 0 ? elements.length + selector.nth : selector.nth;
                return idx >= 0 && idx < elements.length ? (elements[idx] ?? null) : null;
              }
            }
            const clickable = elements.filter((el) => el.clickable);
            return (
              (clickable.length > 0
                ? clickable[clickable.length - 1]
                : elements[elements.length - 1]) ?? null
            );
          },
          catch: (e) =>
            new DriverError({ message: `WDA predicate find failed: ${formatError(e)}` }),
        });
      },

      // -----------------------------------------------------------------------
      // Coordinate-level actions (direct Simulator HID when active, WDA fallback)
      // -----------------------------------------------------------------------
      tapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () =>
            withHidFallback(
              async (hid) => {
                await hid.tap(x, y, { orientation: currentOrientation });
                lastHidTapAt = Date.now();
              },
              () => client.tap(x, y),
            ),
          catch: (e) => new DriverError({ message: `Tap failed: ${formatError(e)}` }),
        }),

      doubleTapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () =>
            withHidFallback(
              async (hid) => {
                await hid.doubleTap(x, y, { orientation: currentOrientation });
                lastHidTapAt = Date.now();
              },
              () => client.doubleTap(x, y),
            ),
          catch: (e) => new DriverError({ message: `Double tap failed: ${formatError(e)}` }),
        }),

      longPressAtCoordinate: (x, y, duration) =>
        Effect.tryPromise({
          // duration arrives in ms (spana convention) → convert to seconds for WDA
          try: () =>
            withHidFallback(
              (hid) => hid.longPress(x, y, duration, { orientation: currentOrientation }),
              () => client.longPress(x, y, msToSec(duration)),
            ),
          catch: (e) => new DriverError({ message: `Long press failed: ${formatError(e)}` }),
        }),

      swipe: (sx, sy, ex, ey, dur) =>
        Effect.tryPromise({
          // dur arrives in ms → convert to seconds for WDA.
          // Clamp Y to avoid iOS system gesture zones (home indicator / App Switcher).
          try: async () => {
            let csy = sy;
            let cey = ey;
            try {
              const size = await client.getWindowSize();
              const minY = size.height * 0.15;
              const maxY = size.height * 0.85;
              csy = Math.max(minY, Math.min(maxY, sy));
              cey = Math.max(minY, Math.min(maxY, ey));
            } catch {
              /* use original coordinates if getWindowSize fails */
            }
            await withHidFallback(
              (hid) => hid.swipe(sx, csy, ex, cey, dur, { orientation: currentOrientation }),
              () => client.swipe(sx, csy, ex, cey, msToSec(dur)),
            );
          },
          catch: (e) => new DriverError({ message: `Swipe failed: ${formatError(e)}` }),
        }),

      pinch: (cx, cy, scale, duration) =>
        Effect.tryPromise({
          try: () =>
            withHidFallback(
              (hid) =>
                hid.pinch(cx, cy, 200 * scale, 10, duration, { orientation: currentOrientation }),
              () => client.pinch(cx, cy, scale, msToSec(duration)),
            ),
          catch: (e) => new DriverError({ message: `Pinch failed: ${formatError(e)}` }),
        }),

      zoom: (cx, cy, scale, duration) =>
        Effect.tryPromise({
          try: () =>
            withHidFallback(
              (hid) =>
                hid.pinch(cx, cy, 10, 200 * scale, duration, { orientation: currentOrientation }),
              () => client.zoom(cx, cy, scale, msToSec(duration)),
            ),
          catch: (e) => new DriverError({ message: `Zoom failed: ${formatError(e)}` }),
        }),

      multiTouch: (sequences) =>
        Effect.tryPromise({
          try: () => withSessionRecovery(() => client.multiTouch(sequences)),
          catch: (e) => new DriverError({ message: `Multi-touch failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Text input
      // -----------------------------------------------------------------------
      inputText: (text) =>
        Effect.tryPromise({
          try: () =>
            withSessionRecovery(async () => {
              await waitForFocusAfterHidTap();
              await client.sendKeys(text, driverOptions?.typingFrequency ?? 25);
            }),
          catch: (e) => new DriverError({ message: `Input text failed: ${formatError(e)}` }),
        }),

      replaceFocusedText: (text) =>
        Effect.tryPromise({
          try: () =>
            withSessionRecovery(async () => {
              const activeId = await waitForFocusAfterHidTap();
              if (activeId) {
                try {
                  await client.clearElement(activeId);
                } catch {
                  // Best-effort clear — some system fields reject /clear when already empty
                }
              }
              if (text.length > 0) {
                await client.sendKeys(text, driverOptions?.typingFrequency ?? 25);
              }
            }),
          catch: (e) =>
            new DriverError({ message: `Replace focused text failed: ${formatError(e)}` }),
        }),

      pressKey: (key) =>
        Effect.tryPromise({
          try: async () => {
            const resolved = resolveIOSKey(key);
            if (resolved.kind === "button") {
              await withSessionRecovery(() => client.pressButton(resolved.button));
            } else {
              await withSessionRecovery(() =>
                client.sendKeys(resolved.text, driverOptions?.typingFrequency ?? 25),
              );
            }
          },
          catch: (e) => new DriverError({ message: `Press key failed: ${formatError(e)}` }),
        }),

      hideKeyboard: Effect.tryPromise({
        // Dismiss keyboard by tapping above the keyboard area.
        // The previous approach (pressHome) backgrounds the app on iOS.
        try: async () => {
          const size = await client.getWindowSize();
          const tx = size.width / 2;
          const ty = Math.round(size.height * 0.2);
          await withHidFallback(
            (hid) => hid.tap(tx, ty, { orientation: currentOrientation }),
            () => client.tap(tx, ty),
          );
          await sleep(300);
        },
        catch: (e) => new DriverError({ message: `Hide keyboard failed: ${formatError(e)}` }),
      }),

      // -----------------------------------------------------------------------
      // Queries
      // -----------------------------------------------------------------------
      takeScreenshot: Effect.tryPromise({
        try: async () => {
          if (
            simulatorUdid &&
            process.platform === "darwin" &&
            driverOptions?.fastSimulatorScreenshot !== false &&
            driverOptions?.screenshotFormat !== "jpeg"
          ) {
            try {
              const { execFile } = await import("node:child_process");
              const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
              const { tmpdir } = await import("node:os");
              const { join } = await import("node:path");
              const dir = mkdtempSync(join(tmpdir(), "spana-ios-shot-"));
              try {
                const outPath = join(dir, "screen.png");
                await new Promise<void>((resolve, reject) => {
                  execFile(
                    "xcrun",
                    ["simctl", "io", simulatorUdid, "screenshot", "--type=png", outPath],
                    { timeout: 10_000 },
                    (err) => (err ? reject(err) : resolve()),
                  );
                });
                return new Uint8Array(readFileSync(outPath));
              } finally {
                rmSync(dir, { recursive: true, force: true });
              }
            } catch {
              // Fall back to WDA /screenshot below
            }
          }
          return await withSessionRecovery(() => client.getScreenshot());
        },
        catch: (e) => new DriverError({ message: `Screenshot failed: ${formatError(e)}` }),
      }),

      getDeviceInfo: Effect.tryPromise({
        try: async () => {
          const size = await withSessionRecovery(() => client.getWindowSize());
          return {
            platform: "ios" as const,
            deviceId: `${host}:${port}`,
            name: "iOS Device",
            isEmulator: host === "localhost" || host === "127.0.0.1",
            screenWidth: size.width,
            screenHeight: size.height,
            driverType: "wda" as const,
          };
        },
        catch: (e) => new DriverError({ message: `Get device info failed: ${formatError(e)}` }),
      }),

      // -----------------------------------------------------------------------
      // App lifecycle
      // -----------------------------------------------------------------------
      launchApp: (appBundleId, opts?: LaunchOptions) =>
        Effect.tryPromise({
          try: async () => {
            // Fast WebView reset: when a DOM channel is live after initial launch and
            // no native relaunch flags are set, avoid killing & cold-booting the app.
            // Only reload the WebView when `clearState` explicitly requests a reset —
            // otherwise leave the running SPA intact so it doesn't reboot under the next step.
            const launchArgs = formatIOSLaunchArguments(opts?.launchArguments);
            const canFastReset = canFastResetLaunch({
              hasLaunchedOnce,
              appStopped,
              fastWebViewReset: driverOptions?.fastWebViewReset,
              domConnected: domChannel.isConnected(),
              opts,
            });
            if (canFastReset) {
              if (!opts?.clearState) {
                return;
              }
              try {
                if (domChannel.clearStorage) {
                  await domChannel.clearStorage({
                    localStorage: true,
                    sessionStorage: true,
                    cookies: true,
                    indexedDB: true,
                    capacitorPreferences: true,
                  });
                }
                if (domChannel.reload) {
                  await domChannel.reload();
                } else {
                  await domChannel.evaluate("window.location.reload()");
                }
                // Wait briefly for the reloaded document to reach readyState complete
                const readyDeadline = Date.now() + 5000;
                while (Date.now() < readyDeadline) {
                  try {
                    const ready = await domChannel.evaluate<string>("document.readyState");
                    if (ready === "complete" || ready === "interactive") break;
                  } catch {
                    // Page target still reloading
                  }
                  await sleep(50);
                }
                return;
              } catch {
                // Fall back to full native relaunch
              }
            }

            if (opts?.clearState && simulatorUdid) {
              terminateOnSimulator(simulatorUdid, appBundleId);
              try {
                const { execFileSync } = await import("node:child_process");
                execFileSync(
                  "xcrun",
                  ["simctl", "privacy", simulatorUdid, "reset", "all", appBundleId],
                  {
                    stdio: "ignore",
                  },
                );
              } catch {
                // Ignore — privacy reset may not be available on older Xcode
              }
            }
            if (opts?.clearKeychain && simulatorUdid) {
              resetSimulatorKeychain(simulatorUdid);
            } else if (opts?.clearKeychain) {
              console.warn("clearKeychain is only supported on iOS simulators, skipping.");
            }
            if (hasLaunchDeviceState(opts?.deviceState)) {
              console.warn(
                "deviceState is not supported in local iOS WDA mode yet. " +
                  "Use Appium iOS mode when you need launch-time localization or timezone overrides.",
              );
            }

            if (simulatorUdid) {
              if (opts?.deepLink) {
                await openSimulatorUrl(opts.deepLink, appBundleId);
              } else {
                // Keep the webinspectord socket alive while terminating the old process
                domChannel.detachPage?.();
                // Terminate first to reset navigation state (ignore errors —
                // app may not be running or session may be stale).
                try {
                  await client.terminateApp(appBundleId);
                } catch {
                  try {
                    terminateOnSimulator(simulatorUdid, appBundleId);
                  } catch {
                    /* app may not be running */
                  }
                }
                // Relaunch via WDA to keep session attached
                try {
                  await client.launchApp(
                    appBundleId,
                    launchArgs.length > 0 ? launchArgs : undefined,
                  );
                  await waitForWdaReady(500);
                } catch {
                  // WDA launch failed — fall back to simctl + session recreation
                  launchOnSimulator(
                    simulatorUdid,
                    appBundleId,
                    launchArgs.length > 0 ? launchArgs : undefined,
                  );
                  await sleep(250);
                  try {
                    await client.deleteSession();
                  } catch {
                    /* old session may be gone */
                  }
                  await createSessionWithRetry(appBundleId);
                  try {
                    await client.disableQuiescence();
                  } catch {
                    /* non-critical */
                  }
                }
              }
              hasLaunchedOnce = true;
              appStopped = false;
              return;
            }

            await (opts?.deepLink
              ? client.openUrl(opts.deepLink)
              : client.launchApp(appBundleId, launchArgs.length > 0 ? launchArgs : undefined));
            hasLaunchedOnce = true;
            appStopped = false;
          },
          catch: (e) => new DriverError({ message: `Launch app failed: ${formatError(e)}` }),
        }),

      stopApp: (appBundleId) =>
        Effect.tryPromise({
          try: () => {
            appStopped = true;
            if (simulatorUdid) {
              terminateOnSimulator(simulatorUdid, appBundleId);
              return Promise.resolve();
            }

            return client.terminateApp(appBundleId);
          },
          catch: (e) => new DriverError({ message: `Stop app failed: ${formatError(e)}` }),
        }),

      killApp: (appBundleId) =>
        Effect.tryPromise({
          try: async () => {
            if (!appBundleId) {
              // Empty bundleId signals final runtime teardown — close sockets & HID helper.
              if (hidClient && ownedHid) {
                await hidClient.close().catch(() => {});
                hidClient = null;
              }
              await domChannel.disconnect().catch(() => {});
              return;
            }
            appStopped = true;
            // Keep the simulator webinspectord socket alive across relaunches so
            // webinspectord doesn't idle out between flows.
            if (domChannel.detachPage) {
              domChannel.detachPage();
            } else {
              await domChannel.disconnect().catch(() => {});
            }
            if (simulatorUdid) {
              terminateOnSimulator(simulatorUdid, appBundleId);
              return;
            }

            await client.terminateApp(appBundleId);
          },
          catch: (e) => new DriverError({ message: `Kill app failed: ${formatError(e)}` }),
        }),

      backgroundApp: (durationSec) =>
        Effect.tryPromise({
          try: () => withSessionRecovery(() => client.deactivateApp(durationSec ?? -1)),
          catch: (e) => new DriverError({ message: `Background app failed: ${formatError(e)}` }),
        }),

      activateApp: (targetBundleId) =>
        Effect.tryPromise({
          try: () => withSessionRecovery(() => client.activateApp(targetBundleId ?? bundleId)),
          catch: (e) => new DriverError({ message: `Activate app failed: ${formatError(e)}` }),
        }),

      getAppState: (targetBundleId) =>
        Effect.tryPromise({
          try: async () => {
            const code = await withSessionRecovery(() =>
              client.queryAppState(targetBundleId ?? bundleId),
            );
            switch (code) {
              case 1:
                return "not_running" as const;
              case 2:
                return "background_suspended" as const;
              case 3:
                return "background" as const;
              case 4:
                return "foreground" as const;
              default:
                return "unknown" as const;
            }
          },
          catch: (e) => new DriverError({ message: `Get app state failed: ${formatError(e)}` }),
        }),

      acceptSystemAlert: () =>
        Effect.tryPromise({
          try: () =>
            settleSystemAlertAction({
              label: "accept",
              action: () => withSessionRecovery(() => client.acceptAlert()),
              getAlertText: () => withSessionRecovery(() => client.getAlertText()),
            }),
          catch: (e) =>
            new DriverError({ message: `Accept system alert failed: ${formatError(e)}` }),
        }),

      dismissSystemAlert: () =>
        Effect.tryPromise({
          try: () =>
            settleSystemAlertAction({
              label: "dismiss",
              action: () => withSessionRecovery(() => client.dismissAlert()),
              getAlertText: () => withSessionRecovery(() => client.getAlertText()),
            }),
          catch: (e) =>
            new DriverError({ message: `Dismiss system alert failed: ${formatError(e)}` }),
        }),

      clearAppState: (appBundleId) =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel.isConnected() && domChannel.clearStorage) {
              await domChannel.clearStorage({
                localStorage: true,
                sessionStorage: true,
                cookies: true,
                indexedDB: true,
                capacitorPreferences: true,
              });
              if (domChannel.reload) {
                await domChannel.reload();
              }
              return;
            }
            if (simulatorUdid) {
              terminateOnSimulator(simulatorUdid, appBundleId);
              return;
            }

            await client.terminateApp(appBundleId);
          },
          catch: (e) => new DriverError({ message: `Clear app state failed: ${formatError(e)}` }),
        }),

      resetFast: () =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel.clearStorage) {
              await domChannel.clearStorage({
                localStorage: true,
                sessionStorage: true,
                cookies: true,
                indexedDB: true,
                capacitorPreferences: true,
              });
            } else {
              await domChannel.evaluate(`(() => {
                try { localStorage.clear(); } catch {}
                try { sessionStorage.clear(); } catch {}
              })()`);
            }
            if (domChannel.reload) {
              await domChannel.reload();
            } else {
              await domChannel.evaluate("window.location.reload()");
            }
          },
          catch: (e) => new DriverError({ message: `Fast reset failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Navigation
      // -----------------------------------------------------------------------
      openLink: (url) =>
        Effect.tryPromise({
          try: async () => {
            if (simulatorUdid) {
              await openSimulatorUrl(url);
              return;
            }

            await client.openUrl(url);
          },
          catch: (e) => new DriverError({ message: `Open link failed: ${formatError(e)}` }),
        }),

      back: Effect.tryPromise({
        // iOS has no hardware back button; pressing home is the closest
        // equivalent for dismissing the current context.
        try: () => client.pressHome(),
        catch: (e) => new DriverError({ message: `Back failed: ${formatError(e)}` }),
      }),

      // -----------------------------------------------------------------------
      // Direct DOM evaluation via spana-bridge or WebKit Remote Inspector
      // (no Appium required)
      // -----------------------------------------------------------------------
      evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
        Effect.tryPromise({
          try: () => domChannel.evaluate<T>(script, ...args),
          catch: (e) => {
            const cause = e instanceof Error ? e.message : String(e);
            if (simulatorUdid) {
              const diag = inspectorChannel.getSimulatorDiagnostics();
              const sockNote = diag.socketPath ? `socket: ${diag.socketPath}` : "socket: not found";
              const pagesNote =
                diag.pages.length > 0
                  ? `seen pages: ${diag.pages.map((p) => `${p.appId}#${p.pageId} ${p.url ?? ""}`).join(", ")}`
                  : "seen pages: none";
              return new DriverError({
                message:
                  `iOS simulator evaluate() failed via ${domChannel.kind}: ${cause} ` +
                  `(${sockNote}; ${pagesNote}). Ensure WKWebView.isInspectable = true (iOS 16.4+) or include spana-bridge in test builds.`,
              });
            }
            return new DriverError({
              message:
                `iOS direct WDA evaluate() failed via ${domChannel.kind}: ${cause}. ` +
                `Ensure WKWebView.isInspectable = true (iOS 16.4+) with ios_webkit_debug_proxy running, or include spana-bridge in test builds.`,
            });
          },
        }),

      getContexts: () =>
        Effect.tryPromise({
          try: async () => {
            const contexts = ["NATIVE_APP"];
            if (domChannel.listTargets) {
              try {
                const targets = await domChannel.listTargets();
                for (const target of targets) {
                  contexts.push(`WEBVIEW_${target.id}`);
                }
              } catch {
                // No inspectable webviews right now
              }
            }
            if (domChannel.isConnected() && contexts.length === 1) {
              contexts.push(`WEBVIEW_${domChannel.kind}`);
            }
            return contexts;
          },
          catch: (e) => new DriverError({ message: `getContexts failed: ${formatError(e)}` }),
        }),

      getCurrentContext: () => Effect.succeed(currentContext),

      setContext: (contextId: string) =>
        Effect.tryPromise({
          try: async () => {
            if (contextId === "NATIVE_APP") {
              currentContext = "NATIVE_APP";
              return;
            }
            if (contextId.startsWith("WEBVIEW_")) {
              const targetId = contextId.slice("WEBVIEW_".length);
              if (
                domChannel.selectTarget &&
                targetId !== "bridge" &&
                targetId !== "webkit-inspector"
              ) {
                await domChannel.selectTarget(targetId);
              } else {
                await domChannel.connect();
              }
              currentContext = contextId;
              return;
            }
            throw new Error(`Unknown context "${contextId}"`);
          },
          catch: (e) => new DriverError({ message: `setContext failed: ${formatError(e)}` }),
        }),

      mockNetwork: (matcher, response) =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel.mockNetwork) {
              throw new Error(
                "mockNetwork() is not supported on native iOS traffic; install spana-bridge in your WebView to intercept JavaScript requests",
              );
            }
            await domChannel.mockNetwork(matcher, response);
          },
          catch: (e) => new DriverError({ message: `mockNetwork failed: ${formatError(e)}` }),
        }),

      blockNetwork: (matcher) =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel.blockNetwork) {
              throw new Error(
                "blockNetwork() is not supported on native iOS traffic; install spana-bridge in your WebView to intercept JavaScript requests",
              );
            }
            await domChannel.blockNetwork(matcher);
          },
          catch: (e) => new DriverError({ message: `blockNetwork failed: ${formatError(e)}` }),
        }),

      clearNetworkMocks: () =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel.clearNetworkMocks) {
              await domChannel.clearNetworkMocks();
            }
          },
          catch: (e) => new DriverError({ message: `clearNetworkMocks failed: ${formatError(e)}` }),
        }),

      getConsoleLogs: () =>
        Effect.tryPromise({
          try: async () => (domChannel.getConsoleLogs ? domChannel.getConsoleLogs() : []),
          catch: (e) => new DriverError({ message: `getConsoleLogs failed: ${formatError(e)}` }),
        }),

      getJSErrors: () =>
        Effect.tryPromise({
          try: async () => (domChannel.getJSErrors ? domChannel.getJSErrors() : []),
          catch: (e) => new DriverError({ message: `getJSErrors failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Network simulation
      // -----------------------------------------------------------------------
      setNetworkConditions: (conditions: NetworkConditions) =>
        Effect.tryPromise({
          try: async () => {
            if (!simulatorUdid) {
              throw new DriverError({
                message:
                  "Network simulation is not supported on physical iOS devices. Use a cloud provider (BrowserStack, SauceLabs) for network profiles.",
              });
            }

            const hasProfile = !!conditions.profile;
            const hasOffline = conditions.offline !== undefined;
            const hasCustom =
              conditions.latencyMs !== undefined ||
              conditions.downloadThroughputKbps !== undefined ||
              conditions.uploadThroughputKbps !== undefined;

            // Reset case: no profile, no offline, no custom values
            if (!hasProfile && !hasOffline && !hasCustom) {
              pfctlResetNetwork();
              return;
            }

            // Offline case
            if (hasOffline && conditions.offline) {
              pfctlSetOffline(true);
              return;
            }

            // Throttling case (profile or custom values)
            if (hasProfile || hasCustom) {
              const resolved = resolveNetworkConditions(conditions);
              if (resolved.offline) {
                pfctlSetOffline(true);
                return;
              }
              const throughput =
                resolved.downloadThroughputKbps === -1 ? 0 : resolved.downloadThroughputKbps;
              pfctlSetThrottle(throughput, resolved.latencyMs);
              return;
            }

            // Non-throttling online (offline explicitly set to false)
            pfctlSetOffline(false);
          },
          catch: (e) => {
            if (e instanceof DriverError) return e;
            return new DriverError({ message: `Set network conditions failed: ${formatError(e)}` });
          },
        }),
    };

    return service;
  }).pipe(Effect.withSpan("Spana.createWDADriver"));
}
