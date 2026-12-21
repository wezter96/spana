import { Effect, Option, Schedule, Schema } from "effect";
import { DriverError, formatError } from "../../errors.js";
import {
  adbLaunchApp,
  adbForceStop,
  adbClearApp,
  adbOpenLink,
  adbShell,
  adbSetAirplaneMode,
  adbSetNetworkProfile,
  adbSetCustomNetwork,
  adbResetNetwork,
  adbSetWifi,
  adbSetData,
  ADB_TIMEOUT_MS,
} from "../../device/android.js";
import { hasLaunchDeviceState } from "../launch-options.js";
import { resolveAndroidKeyCode } from "../native-keys.js";
import { androidDeviceControls, deviceEffect } from "../device-controls.js";
import { parseAndroidHierarchy } from "./pagesource.js";
import { centerOf, flattenElements } from "../../smart/element-matcher.js";
import type { RawDriverService, LaunchOptions, NetworkConditions } from "../raw-driver.js";
import type { Element } from "../../schemas/element.js";
import type { Selector, SelectorModifiers } from "../../schemas/selector.js";
import { resolveNetworkConditions } from "../network-profiles.js";
import { UiAutomator2Client, type UiElementDetails } from "./client.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import { createAndroidWebViewCdpChannel } from "../../channels/android-cdp.js";
import { createCompositeDomChannel } from "../../channels/bridge-server.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";

export interface UiAutomator2DriverOptions {
  /** Optional pre-configured DOM channel (e.g. spana-bridge) */
  domChannel?: DomChannel;
  /** Optional explicit local TCP port for Android WebView CDP forwarding */
  cdpPort?: number;
  /** Whether to expose the direct Android WebView CDP channel (default: true) */
  enableWebViewCdp?: boolean;
  /**
   * When a DOM channel (spana-bridge or WebView CDP) is already connected after initial boot,
   * reuse the running app via fast storage clear + reload (~40ms) on subsequent `launchApp()`
   * calls instead of cold-killing (`adbForceStop`) and relaunching the entire APK. Default: true.
   */
  fastWebViewReset?: boolean;
}

interface UiAutomator2State {
  readonly host: string;
  readonly port: number;
  readonly serial: string;
  readonly packageName: string;
  readonly client: UiAutomator2Client;
  readonly domChannel: DomChannel | undefined;
  readonly driverOptions: UiAutomator2DriverOptions | undefined;
  currentContext: string;
  hasLaunchedOnce: boolean;
  appStopped: boolean;
}

const CLEAR_STORAGE_ALL = {
  localStorage: true,
  sessionStorage: true,
  cookies: true,
  indexedDB: true,
  capacitorPreferences: true,
} as const;

const SYSTEM_ALERT_PACKAGES = new Set([
  "com.android.permissioncontroller",
  "com.google.android.permissioncontroller",
  "android",
]);

const ACCEPT_ALERT_IDS = new Set([
  "com.android.permissioncontroller:id/permission_allow_button",
  "com.android.permissioncontroller:id/permission_allow_foreground_only_button",
  "com.android.permissioncontroller:id/permission_allow_one_time_button",
  "com.android.packageinstaller:id/permission_allow_button",
  "android:id/button1",
]);

const DENY_ALERT_IDS = new Set([
  "com.android.permissioncontroller:id/permission_deny_button",
  "com.android.permissioncontroller:id/permission_deny_and_dont_ask_again_button",
  "com.android.packageinstaller:id/permission_deny_button",
  "android:id/button2",
]);

function ui2Effect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `${label}: ${formatError(e)}` }),
  });
}

function hasComplexModifiers(modifiers: SelectorModifiers): boolean {
  return Boolean(
    modifiers.within ||
    modifiers.frame ||
    modifiers.has ||
    modifiers.hasNot ||
    modifiers.hasText !== undefined ||
    modifiers.hasNotText !== undefined,
  );
}

function escapeUiSelectorString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

interface Ui2Locator {
  strategy: string;
  value: string;
}

/**
 * Translate an exact selector (`testID`, `accessibilityLabel`, or `text` with `exact: true`) into
 * a 1-RTT `POST /elements` locator, or `null` to fall back to `/source` matching. Substring text
 * stays on `/source` so its ranking matches `element-matcher.ts`.
 */
export function buildUiAutomator2Locator(selector: Selector): Ui2Locator | null {
  if (typeof selector !== "object" || "point" in selector || hasComplexModifiers(selector)) {
    return null;
  }
  if ("testID" in selector) return { strategy: "id", value: selector.testID };
  if ("accessibilityLabel" in selector) {
    return { strategy: "accessibility id", value: selector.accessibilityLabel };
  }
  if ("text" in selector && typeof selector.text === "string" && selector.exact === true) {
    return {
      strategy: "-android uiautomator",
      value: `new UiSelector().text("${escapeUiSelectorString(selector.text)}")`,
    };
  }
  return null;
}

function pickIndexedId(
  ids: readonly string[],
  modifiers: SelectorModifiers,
): string | null | undefined {
  if (modifiers.first) return ids[0] ?? null;
  if (modifiers.last) return ids[ids.length - 1] ?? null;
  if (modifiers.nth === undefined) return undefined;
  return ids[modifiers.nth < 0 ? ids.length + modifiers.nth : modifiers.nth] ?? null;
}

/** The single element id to resolve, `null` for none, or `undefined` when ambiguous. */
function pickUi2ElementId(ids: readonly string[], selector: Selector): string | null | undefined {
  const indexed =
    typeof selector === "object" && !("point" in selector)
      ? pickIndexedId(ids, selector)
      : undefined;
  if (indexed !== undefined) return indexed;
  // Several matches need tree ranking (clickable, exact text): one `/source` beats N detail calls.
  return ids.length > 1 ? undefined : (ids[0] ?? null);
}

function ui2DetailsToElement(details: UiElementDetails, locator: Ui2Locator): Element | null {
  if (details.rect.width <= 0 || details.rect.height <= 0) return null;
  return {
    ...(locator.strategy === "id" ? { id: locator.value } : {}),
    ...(locator.strategy === "accessibility id" ? { accessibilityLabel: locator.value } : {}),
    ...(details.text !== undefined ? { text: details.text } : {}),
    bounds: details.rect,
    visible: true,
    enabled: true,
    ...(details.clickable !== undefined ? { clickable: details.clickable } : {}),
    children: [],
  };
}

function findUi2NativeElement(
  client: UiAutomator2Client,
  selector: Selector,
): Effect.Effect<Element | null | undefined> {
  const locator = buildUiAutomator2Locator(selector);
  if (!locator) return Effect.undefined;
  return ui2Effect("UiAutomator2 findNativeElement failed", async () => {
    const targetId = pickUi2ElementId(
      await client.findElements(locator.strategy, locator.value),
      selector,
    );
    if (typeof targetId !== "string") return targetId;
    const details = await client.getElementDetails(targetId);
    return details ? ui2DetailsToElement(details, locator) : null;
  }).pipe(
    Effect.tapError((error) =>
      Effect.logDebug(`UiAutomator2 findNativeElement fallback: ${error.message}`),
    ),
    Effect.orElseSucceed(() => undefined),
  );
}

function waitForAndroidReady(client: UiAutomator2Client, maxMs: number): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => client.getWindowSize(),
    catch: () => "not-ready" as const,
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("40 millis"),
      times: Math.max(1, Math.ceil(maxMs / 40)),
    }),
    Effect.timeoutOption(maxMs),
    Effect.ignore,
  );
}

function waitForPackageForeground(
  client: UiAutomator2Client,
  packageName: string,
  maxMs: number,
): Effect.Effect<void> {
  const check = Effect.tryPromise({
    try: () => client.getSource(),
    catch: () => "source-failed" as const,
  }).pipe(
    Effect.filterOrFail(
      (src) => !packageName || src.includes(`package="${packageName}"`),
      () => "not-foreground" as const,
    ),
  );
  return Effect.sleep("40 millis").pipe(
    Effect.andThen(
      check.pipe(
        Effect.retry({
          schedule: Schedule.spaced("40 millis"),
          times: Math.max(1, Math.ceil(maxMs / 40)),
        }),
      ),
    ),
    Effect.timeoutOption(maxMs),
    Effect.ignore,
  );
}

function canFastResetUi2WebView(state: UiAutomator2State, opts?: LaunchOptions): boolean {
  if (!state.hasLaunchedOnce || state.appStopped) return false;
  if (state.driverOptions?.fastWebViewReset === false) return false;
  if (!state.domChannel?.isConnected()) return false;
  if (opts?.deepLink || opts?.clearKeychain || hasLaunchDeviceState(opts?.deviceState)) {
    return false;
  }
  return !(opts?.launchArguments && Object.keys(opts.launchArguments).length > 0);
}

function tryFastResetWebView(
  domChannel: DomChannel,
  opts?: LaunchOptions,
): Effect.Effect<void, string> {
  if (!opts?.clearState) return Effect.void;
  return Effect.tryPromise({
    try: async () => {
      if (domChannel.clearStorage) {
        await domChannel.clearStorage(CLEAR_STORAGE_ALL);
      }
      if (domChannel.reload) {
        await domChannel.reload();
      } else {
        await domChannel.evaluate("window.location.reload()");
      }
    },
    catch: (e) => formatError(e),
  });
}

function warnUnsupportedAndroidLaunchOptions(opts?: LaunchOptions): void {
  if (opts?.clearKeychain) {
    console.warn("clearKeychain is not supported on Android, skipping.");
  }
  if (hasLaunchDeviceState(opts?.deviceState)) {
    console.warn(
      "deviceState launch overrides are not supported in local Android mode yet. " +
        "Use Appium Android mode for language/locale/timeZone session defaults.",
    );
  }
}

async function launchAndroidActivity(
  serial: string,
  bundleId: string,
  opts?: LaunchOptions,
): Promise<void> {
  const launchArgs = opts?.launchArguments;
  if (!launchArgs || Object.keys(launchArgs).length === 0) {
    adbLaunchApp(serial, bundleId);
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const { findADB } = await import("../../device/android.js");
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  const startArgs = [
    "-s",
    serial,
    "shell",
    "am",
    "start",
    "-a",
    "android.intent.action.MAIN",
    "-c",
    "android.intent.category.LAUNCHER",
    bundleId,
  ];
  for (const [k, v] of Object.entries(launchArgs)) {
    startArgs.push("--es", k, String(v));
  }
  execFileSync(adb, startArgs, { stdio: "ignore", timeout: ADB_TIMEOUT_MS });
}

function launchUi2AppEffect(
  state: UiAutomator2State,
  bundleId: string,
  opts?: LaunchOptions,
): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    const { domChannel } = state;
    // Fast WebView reset path: skip cold adbForceStop + APK restart (~1–2s) when
    // a DOM channel is live and no native relaunch flags are requested.
    if (domChannel && canFastResetUi2WebView(state, opts)) {
      const reset = yield* Effect.option(tryFastResetWebView(domChannel, opts));
      if (Option.isSome(reset)) return;
    }

    yield* ui2Effect("Launch app failed", async () => {
      if (opts?.clearState) {
        await domChannel?.disconnect().catch(() => {});
        adbClearApp(state.serial, bundleId);
      }
      warnUnsupportedAndroidLaunchOptions(opts);
      if (opts?.deepLink) {
        adbOpenLink(state.serial, opts.deepLink, bundleId);
        return;
      }
      // Disconnect old WebView CDP forward before force-stopping so dead
      // `adb forward` entries don't leak across relaunches.
      await domChannel?.disconnect().catch(() => {});
      adbForceStop(state.serial, bundleId);
      await launchAndroidActivity(state.serial, bundleId, opts);
    });

    yield* waitForAndroidReady(state.client, opts?.deepLink ? 500 : 800);
    state.hasLaunchedOnce = true;
    state.appStopped = false;
  });
}

async function tapAndroidSystemAlertButton(
  client: UiAutomator2Client,
  buttonIds: ReadonlySet<string>,
  textPattern: RegExp,
): Promise<boolean> {
  const xml = await client.getSource();
  const all = flattenElements(parseAndroidHierarchy(xml));
  const match = all.find((el) => {
    if (el.visible === false) return false;
    if (el.id !== undefined && buttonIds.has(el.id)) return true;
    const pkg = el.attributes?.["package"];
    return (
      Boolean(el.clickable) &&
      el.text !== undefined &&
      textPattern.test(el.text.trim()) &&
      pkg !== undefined &&
      SYSTEM_ALERT_PACKAGES.has(pkg)
    );
  });
  if (!match) return false;
  const { x, y } = centerOf(match);
  await client.performTap(x, y);
  return true;
}

async function executeUi2Script<T>(
  client: UiAutomator2Client,
  script: string | ((...args: unknown[]) => T),
  args: unknown[],
): Promise<T> {
  const source =
    typeof script === "function" ? `return (${script.toString()})(...arguments)` : script;
  return uncheckedCast<T>(await client.executeScript(source, args));
}

function hasNetworkThrottling(conditions: NetworkConditions): boolean {
  return (
    conditions.profile !== undefined ||
    conditions.latencyMs !== undefined ||
    conditions.downloadThroughputKbps !== undefined ||
    conditions.uploadThroughputKbps !== undefined
  );
}

function applyAndroidOffline(serial: string, isEmulator: boolean): void {
  if (isEmulator) {
    adbSetWifi(serial, false);
    adbSetData(serial, false);
  } else {
    adbSetAirplaneMode(serial, true);
  }
}

function applyAndroidThrottling(
  serial: string,
  isEmulator: boolean,
  conditions: NetworkConditions,
  resolved: ReturnType<typeof resolveNetworkConditions>,
): void {
  if (!isEmulator) {
    throw new DriverError({
      message:
        "Network throttling is not supported on physical Android devices. " +
        "Use an emulator or a cloud provider.",
    });
  }
  adbSetWifi(serial, true);
  adbSetData(serial, true);
  if (conditions.profile) {
    adbSetNetworkProfile(serial, conditions.profile);
  } else {
    adbSetCustomNetwork(
      serial,
      resolved.downloadThroughputKbps,
      resolved.uploadThroughputKbps,
      resolved.latencyMs,
    );
  }
}

function applyAndroidNetworkConditions(serial: string, conditions: NetworkConditions): void {
  const isEmulator = serial.startsWith("emulator-");
  const resolved = resolveNetworkConditions(conditions);
  const throttling = hasNetworkThrottling(conditions);
  if (!resolved.offline && !throttling) {
    if (isEmulator) adbResetNetwork(serial);
    else adbSetAirplaneMode(serial, false);
    return;
  }
  if (resolved.offline) {
    applyAndroidOffline(serial, isEmulator);
    return;
  }
  applyAndroidThrottling(serial, isEmulator, conditions, resolved);
}

function createUi2DomChannel(
  serial: string,
  packageName: string,
  driverOptions?: UiAutomator2DriverOptions,
): DomChannel | undefined {
  const cdpChannel =
    driverOptions?.enableWebViewCdp === false
      ? undefined
      : createAndroidWebViewCdpChannel({
          serial,
          packageName: packageName || undefined,
          localPort: driverOptions?.cdpPort,
        });
  const channels: DomChannel[] = [];
  if (driverOptions?.domChannel) channels.push(driverOptions.domChannel);
  if (cdpChannel) channels.push(cdpChannel);
  return channels.length > 1 ? createCompositeDomChannel(channels) : channels[0];
}

function queryAndroidAppState(serial: string, pkg: string) {
  if (!pkg) return "unknown" as const;
  const pids = adbShell(serial, `pidof ${pkg}`).trim();
  if (!pids) {
    const installed = adbShell(serial, `pm list packages ${pkg}`).trim();
    return installed.includes(pkg) ? ("not_running" as const) : ("not_installed" as const);
  }
  const focus = adbShell(serial, "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'");
  return focus.includes(pkg) ? ("foreground" as const) : ("background" as const);
}

async function listUi2Contexts(
  client: UiAutomator2Client,
  domChannel: DomChannel | undefined,
): Promise<string[]> {
  const contexts = new Set<string>(["NATIVE_APP"]);
  if (domChannel?.listTargets) {
    try {
      const targets = await domChannel.listTargets();
      for (const target of targets) contexts.add(`WEBVIEW_${target.id}`);
    } catch {
      // Ignore if no debuggable webview is active
    }
  }
  if (typeof client.getContexts === "function") {
    try {
      const uaContexts = await client.getContexts();
      for (const ctx of uaContexts) contexts.add(ctx);
    } catch {
      // Direct UiAutomator2 server may not implement /contexts
    }
  }
  return Array.from(contexts);
}

async function switchUi2Context(state: UiAutomator2State, contextId: string): Promise<void> {
  const { client, domChannel } = state;
  if (contextId === "NATIVE_APP") {
    state.currentContext = "NATIVE_APP";
    if (typeof client.setContext === "function") {
      await client.setContext("NATIVE_APP").catch(() => {});
    }
    return;
  }
  if (contextId.startsWith("WEBVIEW_") && domChannel?.selectTarget) {
    try {
      await domChannel.selectTarget(contextId.slice("WEBVIEW_".length));
      state.currentContext = contextId;
      return;
    } catch {
      // Fall through to client.setContext
    }
  }
  await client.setContext(contextId);
  state.currentContext = contextId;
}

function buildUiAutomator2Service(state: UiAutomator2State): RawDriverService {
  const { client, serial, packageName, domChannel } = state;

  return {
    domChannel,
    ...androidDeviceControls(serial, undefined, undefined, packageName),
    setOrientation: (orientation) =>
      deviceEffect("setOrientation", () =>
        client.setOrientation(orientation === "portrait" ? "PORTRAIT" : "LANDSCAPE"),
      ),

    dumpHierarchy: ui2Effect("Failed to get page source", () => client.getSource()),
    findNativeElement: (selector) => findUi2NativeElement(client, selector),
    tapAtCoordinate: (x, y) => ui2Effect("Tap failed", () => client.performTap(x, y)),

    doubleTapAtCoordinate: (x, y) =>
      ui2Effect("Double tap failed", async () => {
        // Two quick taps fire React Native Pressable onPress twice; native double_click does not.
        await client.performTap(x, y);
        await client.performTap(x, y);
      }),

    longPressAtCoordinate: (x, y, duration) =>
      ui2Effect("Long press failed", () => client.performLongPress(x, y, duration)),
    swipe: (sx, sy, ex, ey, dur) =>
      ui2Effect("Swipe failed", () => client.performSwipe(sx, sy, ex, ey, dur)),
    pinch: (cx, cy, scale, duration) =>
      ui2Effect("Pinch failed", () => client.performPinch(cx, cy, scale, duration)),
    zoom: (cx, cy, scale, duration) =>
      ui2Effect("Zoom failed", () => client.performZoom(cx, cy, scale, duration)),
    multiTouch: (sequences) =>
      ui2Effect("Multi-touch failed", () => client.performMultiTouch(sequences)),

    inputText: (text) => ui2Effect("Input text failed", () => client.sendKeys(text)),
    replaceFocusedText: (text) =>
      ui2Effect("Replace focused text failed", () => client.setFocusedText(text)),
    pressKey: (key) =>
      ui2Effect("Press key failed", () => client.pressKeyCode(resolveAndroidKeyCode(key))),
    hideKeyboard: ui2Effect("Hide keyboard failed", () => client.hideKeyboard()),

    takeScreenshot: ui2Effect("Screenshot failed", async () => {
      const base64 = await client.getScreenshot();
      return Buffer.from(base64, "base64");
    }),

    getDeviceInfo: ui2Effect("Get device info failed", async () => {
      const size = await client.getWindowSize();
      return {
        platform: "android" as const,
        deviceId: `${state.host}:${state.port}`,
        name: "Android Device",
        isEmulator: state.host === "localhost" || state.host === "127.0.0.1",
        screenWidth: size.width,
        screenHeight: size.height,
        driverType: "uiautomator2" as const,
      };
    }),

    launchApp: (bundleId, opts) => launchUi2AppEffect(state, bundleId, opts),

    stopApp: (bundleId) =>
      ui2Effect("Stop app failed", async () => {
        state.appStopped = true;
        await domChannel?.disconnect().catch(() => {});
        adbForceStop(serial, bundleId);
      }),

    backgroundApp: () => ui2Effect("Background app failed", () => client.pressKeyCode(3)),

    activateApp: (targetPackage) =>
      ui2Effect("Activate app failed", async () => {
        const pkg = targetPackage ?? packageName;
        if (!pkg) return;
        try {
          await client.activateApp(pkg);
        } catch {
          adbLaunchApp(serial, pkg);
        }
      }),

    getAppState: (targetPackage) =>
      ui2Effect("Get app state failed", async () =>
        queryAndroidAppState(serial, targetPackage ?? packageName),
      ),

    acceptSystemAlert: () =>
      ui2Effect("Accept system alert failed", () =>
        tapAndroidSystemAlertButton(client, ACCEPT_ALERT_IDS, /^(allow|while using the app|ok)$/i),
      ),

    dismissSystemAlert: () =>
      ui2Effect("Dismiss system alert failed", () =>
        tapAndroidSystemAlertButton(client, DENY_ALERT_IDS, /^(don't allow|deny|cancel)$/i),
      ),

    killApp: (bundleId) =>
      ui2Effect("Kill app failed", async () => {
        await domChannel?.disconnect().catch(() => {});
        if (!bundleId) return;
        state.appStopped = true;
        adbForceStop(serial, bundleId);
      }),

    clearAppState: (bundleId) =>
      ui2Effect("Clear app state failed", async () => {
        if (domChannel?.isConnected() && domChannel.clearStorage) {
          await domChannel.clearStorage(CLEAR_STORAGE_ALL);
          if (domChannel.reload) await domChannel.reload();
          return;
        }
        adbForceStop(serial, bundleId);
        adbClearApp(serial, bundleId);
      }),

    resetFast: () =>
      ui2Effect("Fast reset failed", async () => {
        if (!domChannel) {
          throw new Error("resetFast() requires a connected DOM channel (spana-bridge or CDP)");
        }
        if (domChannel.clearStorage) {
          await domChannel.clearStorage(CLEAR_STORAGE_ALL);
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
      }),

    openLink: (url) =>
      Effect.gen(function* () {
        yield* ui2Effect("Open link failed", async () => {
          adbOpenLink(serial, url, packageName);
        });
        yield* waitForPackageForeground(client, packageName, 1000);
      }),

    back: ui2Effect("Back failed", () => client.pressKeyCode(4)),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      ui2Effect("evaluate() failed", async () => {
        if (!domChannel) return executeUi2Script(client, script, args);
        try {
          return await domChannel.evaluate<T>(script, ...args);
        } catch (domErr) {
          if (typeof client.executeScript !== "function") throw domErr;
          try {
            return await executeUi2Script(client, script, args);
          } catch {
            throw domErr;
          }
        }
      }),

    getContexts: () => ui2Effect("getContexts failed", () => listUi2Contexts(client, domChannel)),

    getCurrentContext: () =>
      ui2Effect("getCurrentContext failed", async () => {
        if (
          state.currentContext !== "NATIVE_APP" ||
          typeof client.getCurrentContext !== "function"
        ) {
          return state.currentContext;
        }
        try {
          return await client.getCurrentContext();
        } catch {
          return state.currentContext;
        }
      }),

    setContext: (contextId: string) =>
      ui2Effect("setContext failed", () => switchUi2Context(state, contextId)),

    mockNetwork: (matcher, response) =>
      ui2Effect("mockNetwork failed", async () => {
        if (!domChannel?.mockNetwork) {
          throw new Error(
            "mockNetwork() is not supported on native Android traffic; enable WebView debugging or install spana-bridge for WebView requests",
          );
        }
        await domChannel.mockNetwork(matcher, response);
      }),

    blockNetwork: (matcher) =>
      ui2Effect("blockNetwork failed", async () => {
        if (!domChannel?.blockNetwork) {
          throw new Error(
            "blockNetwork() is not supported on native Android traffic; enable WebView debugging or install spana-bridge for WebView requests",
          );
        }
        await domChannel.blockNetwork(matcher);
      }),

    clearNetworkMocks: () =>
      ui2Effect("clearNetworkMocks failed", async () => {
        if (domChannel?.clearNetworkMocks) await domChannel.clearNetworkMocks();
      }),

    getConsoleLogs: () =>
      ui2Effect("getConsoleLogs failed", async () =>
        domChannel?.getConsoleLogs ? domChannel.getConsoleLogs() : [],
      ),

    getJSErrors: () =>
      ui2Effect("getJSErrors failed", async () =>
        domChannel?.getJSErrors ? domChannel.getJSErrors() : [],
      ),

    setNetworkConditions: (conditions: NetworkConditions) =>
      Effect.try({
        try: () => applyAndroidNetworkConditions(serial, conditions),
        catch: (e) =>
          Schema.is(DriverError)(e)
            ? e
            : new DriverError({ message: `setNetworkConditions failed: ${formatError(e)}` }),
      }),
  };
}

export const createUiAutomator2Driver = Effect.fn("Spana.createUiAutomator2Driver")(function* (
  host: string,
  port: number,
  serial: string,
  packageName: string,
  driverOptions?: UiAutomator2DriverOptions,
): Effect.fn.Return<RawDriverService, DriverError> {
  const client = new UiAutomator2Client(host, port);
  const domChannel = createUi2DomChannel(serial, packageName, driverOptions);

  // Create session — must succeed before we can do anything
  yield* ui2Effect("Failed to create UiAutomator2 session", () =>
    client.createSession(packageName),
  );

  return buildUiAutomator2Service({
    host,
    port,
    serial,
    packageName,
    client,
    domChannel,
    driverOptions,
    currentContext: "NATIVE_APP",
    hasLaunchedOnce: false,
    appStopped: false,
  });
});
