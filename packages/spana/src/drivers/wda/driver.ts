import { ifDefined } from "../../core/compact.js";
import { Effect, Option, Predicate, Schedule, Schema } from "effect";
import { DriverError, formatError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import type { Selector, SelectorModifiers, SystemUIElementType } from "../../schemas/selector.js";
import { hasLaunchDeviceState } from "../launch-options.js";
import { resolveIOSKey } from "../native-keys.js";
import { deviceEffect, iosSimulatorControls, type HardwareKey } from "../device-controls.js";
import type { RawDriverService, LaunchOptions, NetworkConditions } from "../raw-driver.js";
import { WDAClient, type WdaInlineElement } from "./client.js";
import { IosHidClient, IosHidInputError } from "./ios-hid.js";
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

type WdaHidClient = Pick<
  IosHidClient,
  "isAlive" | "tap" | "doubleTap" | "longPress" | "swipe" | "pinch" | "pressButton" | "close"
>;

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
  warmSessionId?: string | undefined;
  /** Callback fired when a new WDA session is created so callers can persist it */
  onSessionCreated?: ((sessionId: string) => void) | undefined;
  /**
   * When a DOM channel (spana-bridge / WebKit Inspector) is already connected after first launch,
   * reuse the running iOS app via fast storage clear + reload (~40ms) on subsequent `launchApp()`
   * calls instead of terminating and cold-booting the simulator app (~800–2000ms). Default: true.
   */
  fastWebViewReset?: boolean;
  /** WDA typing speed in keys/sec (0 = WDA default ~60/s). Default: 25. */
  typingFrequency?: number | undefined;
  /**
   * iOS Simulator touch/gesture input engine:
   * - `"auto"` (default): uses direct CoreSimulator/SimulatorKit HID injection (`spana-ios-hid`,
   *   ~15–40 ms per tap) on macOS Simulators and falls back seamlessly to WDA if unavailable.
   * - `"hid"`: requires direct Simulator HID injection.
   * - `"wda"`: sends all touches through WDA HTTP endpoints.
   */
  inputEngine?: "auto" | "hid" | "wda" | undefined;
  /** WDA tap strategy when not using Simulator HID: `"actions"` (default, W3C POST /actions) or `"wda"` (POST /wda/tap). */
  tapStrategy?: "actions" | "wda" | undefined;
  /** WDA screenshot format: `"png"` (default, lossless) or `"jpeg"` (~3–5× faster via WDA screenshotQuality=2). */
  screenshotFormat?: "png" | "jpeg" | undefined;
  /**
   * Capture Simulator PNG screenshots directly via `xcrun simctl io screenshot` (~127 ms,
   * bypassing WDA HTTP+base64 overhead) with automatic fallback to WDA. Default: `true` on macOS Simulator.
   */
  fastSimulatorScreenshot?: boolean;
  /** Optional pre-connected HID client (primarily for testing). */
  hidClient?: WdaHidClient;
  /** Override path to precompiled `spana-ios-hid` binary. */
  hidBinaryPath?: string | undefined;
  /** Override path to `SpanaIosHid.swift` source. */
  hidSourcePath?: string | undefined;
}

interface ResolvedInlineText {
  readonly value: string | undefined;
  readonly text: string | undefined;
}

interface SettleSystemAlertParams {
  action: () => Promise<void>;
  getAlertText: () => Promise<string>;
  label: "accept" | "dismiss";
  maxAttempts?: number;
  settleTimeoutMs?: number;
  pollIntervalMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

interface WdaDriverState {
  readonly host: string;
  readonly port: number;
  readonly bundleId: string;
  readonly simulatorUdid: string | undefined;
  readonly client: WDAClient;
  readonly inspectorChannel: ReturnType<typeof createWebKitInspectorChannel>;
  readonly domChannel: DomChannel;
  readonly driverOptions: WDADriverOptions | undefined;
  readonly inputEngine: "auto" | "hid" | "wda";
  readonly ownedHid: boolean;
  hidClient: WdaHidClient | null;
  lastHidTapAt: number;
  currentContext: string;
  currentOrientation: "portrait" | "landscape";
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
export function formatIOSLaunchArguments(args?: LaunchOptions["launchArguments"]): string[] {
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

function hasComplexModifiers(modifiers: SelectorModifiers): boolean {
  return Boolean(
    modifiers.within ||
    modifiers.frame !== undefined ||
    modifiers.has ||
    modifiers.hasNot ||
    modifiers.hasText !== undefined ||
    modifiers.hasNotText !== undefined,
  );
}

/** Build an NSPredicate for fast 1-RTT WDA `systemUI` lookup, or `null` to fall back to `/source`. */
export function buildWdaSystemUIPredicate(selector: Selector): string | null {
  if (typeof selector !== "object") return null;
  if (!("systemUI" in selector) || !selector.systemUI) return null;
  if (hasComplexModifiers(selector)) return null;
  if ("accessibilityLabel" in selector) {
    return `label == '${escapePredicateString(selector.accessibilityLabel)}'`;
  }
  if ("type" in selector) {
    return WDA_TYPE_PREDICATES[selector.type];
  }
  return null;
}

function buildWdaTextPredicate(text: string, exact: boolean): string {
  const escaped = escapePredicateString(text);
  const op = exact ? "==" : "CONTAINS";
  return `label ${op} '${escaped}' OR value ${op} '${escaped}'`;
}

/**
 * Build an NSPredicate for a 1-RTT WDA lookup of `systemUI` and plain native selectors
 * (`testID`, `accessibilityLabel`, string `text`, `type`), skipping the 500–800 ms `/source`
 * dump. Returns `null` for composite selectors so the caller falls back to full-tree matching.
 */
export function buildWdaNativePredicate(selector: Selector): string | null {
  const systemUIPredicate = buildWdaSystemUIPredicate(selector);
  if (systemUIPredicate) return systemUIPredicate;
  if (typeof selector === "string") return buildWdaTextPredicate(selector, false);
  if ("point" in selector || hasComplexModifiers(selector)) return null;
  if ("testID" in selector) return `name == '${escapePredicateString(selector.testID)}'`;
  if ("accessibilityLabel" in selector) {
    return `label == '${escapePredicateString(selector.accessibilityLabel)}'`;
  }
  if ("text" in selector && typeof selector.text === "string") {
    return buildWdaTextPredicate(selector.text, selector.exact === true);
  }
  if ("type" in selector) return WDA_TYPE_PREDICATES[selector.type];
  return null;
}

function roundWdaRect(rect: WdaInlineElement["rect"]): Element["bounds"] {
  if (!rect) return { x: 0, y: 0, width: 0, height: 0 };
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function resolveWdaInlineText(
  rawVal: string | undefined,
  accessibilityLabel: string | undefined,
  isTextField: boolean,
): ResolvedInlineText {
  const nonEmptyVal = rawVal || undefined;
  return {
    value: isTextField ? nonEmptyVal : undefined,
    text: nonEmptyVal ?? (!isTextField ? accessibilityLabel : undefined),
  };
}

/** Convert an inline-attribute WDA element response into Spana's shared `Element` shape. */
export function wdaInlineElementToElement(raw: WdaInlineElement): Element {
  const elementType = raw.type || undefined;
  const id = raw.name || undefined;
  const accessibilityLabel = raw.label || undefined;
  const rawVal = raw["attribute/value"] ?? raw.value;
  const isTextField = elementType !== undefined && WDA_TEXT_FIELD_TYPES.has(elementType);
  const { value, text } = resolveWdaInlineText(rawVal, accessibilityLabel, isTextField);
  const bounds = roundWdaRect(raw.rect);
  const clickable = elementType !== undefined ? WDA_CLICKABLE_TYPES.has(elementType) : undefined;

  return {
    ...ifDefined(id, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(value, (v) => ({ value: v })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(elementType, (v) => ({ elementType: v })),
    bounds,
    ...ifDefined(raw.enabled, (v) => ({ enabled: v })),
    visible: raw.visible !== false,
    ...ifDefined(clickable, (v) => ({ clickable: v })),
  };
}

function isNoAlertMessage(rawMessage: string): boolean {
  const msg = rawMessage.toLowerCase();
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

async function pollAlertCleared(
  getAlertText: () => Promise<string>,
  deadline: number,
  pollIntervalMs: number,
  sleepFn: (ms: number) => Promise<void>,
): Promise<boolean> {
  try {
    await getAlertText();
  } catch (err) {
    if (isNoAlertMessage(String(err))) return true;
    throw err;
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  await sleepFn(Math.min(pollIntervalMs, Math.max(10, remaining)));
  return pollAlertCleared(getAlertText, deadline, pollIntervalMs, sleepFn);
}

async function runSettleAttempt(
  params: SettleSystemAlertParams,
  attempt: number,
  maxAttempts: number,
  settleTimeoutMs: number,
  pollIntervalMs: number,
  sleepFn: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (attempt > maxAttempts) {
    throw new Error(
      `iOS system alert remained on screen after ${maxAttempts} ${params.label} attempts`,
    );
  }
  try {
    await params.action();
  } catch (err) {
    if (isNoAlertMessage(String(err))) {
      // On attempt 1, no alert was present at all; on retry, the previous attempt cleared it.
      return attempt > 1;
    }
    throw err;
  }
  const cleared = await pollAlertCleared(
    params.getAlertText,
    Date.now() + settleTimeoutMs,
    pollIntervalMs,
    sleepFn,
  );
  if (cleared) return true;
  return runSettleAttempt(
    params,
    attempt + 1,
    maxAttempts,
    settleTimeoutMs,
    pollIntervalMs,
    sleepFn,
  );
}

/**
 * Execute a WDA system alert action (`accept` or `dismiss`) and verify via
 * `getAlertText()` that the alert actually disappeared. WDA can return 200
 * while an alert is still animating in and ignore the tap; retry up to
 * `maxAttempts` times (default 3) and throw if the alert never clears.
 */
export async function settleSystemAlertAction(params: SettleSystemAlertParams): Promise<boolean> {
  return runSettleAttempt(
    params,
    1,
    params.maxAttempts ?? 3,
    params.settleTimeoutMs ?? 1500,
    params.pollIntervalMs ?? 150,
    params.sleepFn ?? sleep,
  );
}

/** Converts a millisecond duration (spana convention) to seconds (WDA convention). */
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

function isSessionErrorMessage(rawMessage: string): boolean {
  const msg = rawMessage.toLowerCase();
  return (
    msg.includes("session does not exist") ||
    msg.includes("unable to connect") ||
    msg.includes("no active session") ||
    msg.includes("invalid session") ||
    /status[:\s]*404/.test(msg)
  );
}

function wdaEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) =>
      Schema.is(DriverError)(e) ? e : new DriverError({ message: `${label}: ${formatError(e)}` }),
  });
}

function ignoreAsync<A>(fn: () => Promise<A>): Effect.Effect<void> {
  return Effect.tryPromise({
    try: fn,
    catch: () => "ignored" as const,
  }).pipe(Effect.ignore);
}

function waitForWdaReady(client: WDAClient, maxMs: number): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => client.getWindowSize(true),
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

function createSessionWithRetry(
  client: WDAClient,
  targetBundleId?: string,
): Effect.Effect<string, DriverError> {
  return Effect.tryPromise({
    try: () => createSessionAttempt(client, targetBundleId, 0),
    catch: (e) => new DriverError({ message: `Failed to create WDA session: ${formatError(e)}` }),
  });
}

function recreateWdaSession(
  client: WDAClient,
  targetBundleId?: string,
): Effect.Effect<string, DriverError> {
  return Effect.gen(function* () {
    yield* ignoreAsync(() => client.deleteSession());
    const sessionId = yield* createSessionWithRetry(client, targetBundleId);
    yield* ignoreAsync(() => client.disableQuiescence());
    return sessionId;
  });
}

async function createSessionAttempt(
  client: WDAClient,
  targetBundleId: string | undefined,
  attempt: number,
): Promise<string> {
  try {
    return await client.createSession(targetBundleId);
  } catch (error) {
    if (attempt >= 4 || /invalid (?:argument|capabilities)|not installed/i.test(formatError(error)))
      throw error;
    await sleep(500 * 2 ** attempt);
    return createSessionAttempt(client, targetBundleId, attempt + 1);
  }
}

async function recreateWdaSessionAsync(client: WDAClient, targetBundleId?: string): Promise<void> {
  await client.deleteSession().catch(() => {});
  await createSessionAttempt(client, targetBundleId, 0);
  await client.disableQuiescence().catch(() => {});
}

async function withSessionRecovery<T>(state: WdaDriverState, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!isSessionErrorMessage(String(error))) throw error;
    await recreateWdaSessionAsync(state.client, state.bundleId || undefined);
    return await fn();
  }
}

async function pollActiveElement(client: WDAClient, deadline: number): Promise<string | null> {
  const activeId = await client.getActiveElement();
  if (activeId || Date.now() >= deadline) return activeId;
  await sleep(25);
  return pollActiveElement(client, deadline);
}

/**
 * A direct HID tap returns as soon as the touch-up event is injected (~38 ms),
 * before iOS finishes moving focus and raising the keyboard for a system-UI field.
 * Wait briefly for an active focused element before WDA `sendKeys` starts typing
 * so the first character is never duplicated or interleaved.
 */
async function waitForFocusAfterHidTap(state: WdaDriverState): Promise<string | null> {
  const elapsed = Date.now() - state.lastHidTapAt;
  if (state.lastHidTapAt === 0 || elapsed > 600) {
    return state.client.getActiveElement();
  }
  state.lastHidTapAt = 0;
  return pollActiveElement(state.client, Date.now() + 400);
}

async function withHidFallback(
  state: WdaDriverState,
  hidFn: (hid: WdaHidClient) => Promise<void>,
  wdaFn: () => Promise<void>,
): Promise<void> {
  if (state.hidClient && state.hidClient.isAlive()) {
    try {
      await hidFn(state.hidClient);
      return;
    } catch (err) {
      if (err instanceof IosHidInputError || state.inputEngine === "hid") throw err;
      const failingHid = state.hidClient;
      state.hidClient = null;
      if (state.ownedHid) {
        await failingHid.close().catch(() => {});
      }
    }
  }
  await withSessionRecovery(state, wdaFn);
}

function activateSimulatorAppEffect(
  client: WDAClient,
  targetBundleId: string,
): Effect.Effect<void, DriverError> {
  if (!targetBundleId) return Effect.void;
  return Effect.gen(function* () {
    yield* wdaEffect("Activate simulator app failed", () => client.activateApp(targetBundleId));
    yield* waitForWdaReady(client, 400);
  });
}

function tryOpenUrlViaWda(
  client: WDAClient,
  url: string,
  targetBundleId: string,
): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    yield* activateSimulatorAppEffect(client, targetBundleId);
    yield* wdaEffect("Open URL failed", () => client.openUrl(url));
    yield* waitForWdaReady(client, 400);
  });
}

function collectUrlCandidates(
  simulatorUdid: string,
  targetBundleId: string,
  url: string,
): string[] {
  const fallbackSchemes = installedUrlSchemesOnSimulator(simulatorUdid, targetBundleId);
  return [
    url,
    ...fallbackSchemes
      .map((scheme) => replaceUrlScheme(url, scheme))
      .filter((candidate): candidate is string => Boolean(candidate)),
  ].filter((candidate, index, all) => all.indexOf(candidate) === index);
}

function relaunchSimulatorWithUrl(
  client: WDAClient,
  simulatorUdid: string,
  targetBundleId: string,
  candidate: string,
): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    yield* Effect.try({
      try: () => terminateOnSimulator(simulatorUdid, targetBundleId),
      catch: (e) => new DriverError({ message: formatError(e) }),
    });
    yield* Effect.sleep("500 millis");
    yield* Effect.try({
      try: () => launchWithUrlOnSimulator(simulatorUdid, targetBundleId, candidate),
      catch: (e) => new DriverError({ message: formatError(e) }),
    });
    yield* Effect.sleep("1500 millis");
    yield* recreateWdaSession(client, targetBundleId);
    yield* activateSimulatorAppEffect(client, targetBundleId);
  });
}

function openSimulatorUrlEffect(
  state: WdaDriverState,
  url: string,
  targetBundleId = state.bundleId,
): Effect.Effect<void, DriverError> {
  const { client, simulatorUdid } = state;
  if (!simulatorUdid) {
    return wdaEffect("Open link failed", () => client.openUrl(url));
  }
  return Effect.gen(function* () {
    const direct = yield* Effect.option(tryOpenUrlViaWda(client, url, targetBundleId));
    if (Option.isSome(direct)) return;

    const recovered = yield* Effect.option(
      recreateWdaSession(client, targetBundleId).pipe(
        Effect.andThen(tryOpenUrlViaWda(client, url, targetBundleId)),
      ),
    );
    if (Option.isSome(recovered)) return;

    const candidates = collectUrlCandidates(simulatorUdid, targetBundleId, url);
    yield* Effect.firstSuccessOf(
      candidates.map((candidate) =>
        relaunchSimulatorWithUrl(client, simulatorUdid, targetBundleId, candidate),
      ),
    ).pipe(
      Effect.tapError(() =>
        client.hasSession()
          ? Effect.void
          : Effect.ignore(recreateWdaSession(client, targetBundleId)),
      ),
    );
  });
}

function connectSimulatorHidEffect(
  simulatorUdid: string | undefined,
  driverOptions?: WDADriverOptions,
): Effect.Effect<WdaHidClient | null, DriverError> {
  const inputEngine = driverOptions?.inputEngine ?? "auto";
  if (driverOptions?.hidClient) return Effect.succeed(driverOptions.hidClient);
  if (!simulatorUdid || inputEngine === "wda" || process.platform !== "darwin") {
    return Effect.succeed(null);
  }
  return Effect.tryPromise({
    try: () =>
      IosHidClient.connect(simulatorUdid, {
        ...ifDefined(driverOptions?.hidBinaryPath, (defined) => ({ binaryPath: defined })),
        ...ifDefined(driverOptions?.hidSourcePath, (defined) => ({ sourcePath: defined })),
      }),
    catch: (e) =>
      new DriverError({
        message: `Failed to connect iOS Simulator HID helper: ${formatError(e)}`,
      }),
  }).pipe(
    Effect.tap((hid) =>
      Effect.sync(() => {
        console.log(
          `iOS Simulator input: direct HID (${hid.info.transport}, CoreSimulator ${hid.info.coreSimulatorVersion})`,
        );
      }),
    ),
    Effect.catchTag("DriverError", (err) => {
      if (inputEngine === "hid") return Effect.fail(err);
      console.log(
        `iOS Simulator input: falling back to WDA (${Predicate.isError(err) ? err.message : String(err)})`,
      );
      return Effect.succeed(null);
    }),
  );
}

function tryReuseWarmSession(client: WDAClient, warmSessionId?: string): Effect.Effect<boolean> {
  if (!warmSessionId || typeof client.attachSession !== "function") {
    return Effect.succeed(false);
  }
  client.attachSession(warmSessionId);
  return Effect.tryPromise({
    try: () => client.isSessionAlive(),
    catch: (error) =>
      new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`wda isSessionAlive fallback: ${String(error)}`)),
    Effect.orElseSucceed(() => false),
  );
}

function ensureWdaSessionEffect(
  client: WDAClient,
  bundleId: string,
  snapshotMaxDepth: number,
  driverOptions?: WDADriverOptions,
): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    const reused = yield* tryReuseWarmSession(client, driverOptions?.warmSessionId);
    if (reused) return;

    const createdId = yield* createSessionWithRetry(client, bundleId || undefined);
    yield* wdaEffect("Failed to configure WDA settings", () =>
      client.configureSessionSettings({
        snapshotMaxDepth,
        ...ifDefined(driverOptions?.screenshotFormat, (defined) => ({ screenshotFormat: defined })),
      }),
    ).pipe(Effect.tapError(() => ignoreAsync(() => client.deleteSession())));
    driverOptions?.onSessionCreated?.(createdId);
  });
}

function isVisibleOnScreen(el: Element): boolean {
  return (
    el.visible !== false &&
    el.bounds.width > 0 &&
    el.bounds.height > 0 &&
    el.bounds.x + el.bounds.width / 2 >= 0 &&
    el.bounds.y + el.bounds.height / 2 >= 0
  );
}

function getMatchAt(elements: readonly Element[], nth: number): Element | null {
  const idx = nth < 0 ? elements.length + nth : nth;
  return idx >= 0 && idx < elements.length ? (elements[idx] ?? null) : null;
}

function selectIndexedMatch(
  elements: readonly Element[],
  modifiers: SelectorModifiers,
): Element | null | undefined {
  if (modifiers.first) return elements[0] ?? null;
  if (modifiers.last) return elements[elements.length - 1] ?? null;
  if (modifiers.nth !== undefined) return getMatchAt(elements, modifiers.nth);
  return undefined;
}

function selectorQueryText(selector: Selector): string | undefined {
  if (typeof selector === "string") return selector;
  return "text" in selector && typeof selector.text === "string" ? selector.text : undefined;
}

/** `CONTAINS` predicates over-match; prefer exact label/value hits like the tree matcher does. */
function preferExactTextMatches(
  elements: readonly Element[],
  selector: Selector,
): readonly Element[] {
  const text = selectorQueryText(selector);
  if (text === undefined || elements.length < 2) return elements;
  const exact = elements.filter((el) => el.text === text || el.accessibilityLabel === text);
  return exact.length > 0 ? exact : elements;
}

function selectMatchedElement(elements: readonly Element[], selector: Selector): Element | null {
  if (elements.length === 0) return null;
  if (typeof selector === "object" && !("point" in selector)) {
    const indexed = selectIndexedMatch(elements, selector);
    if (indexed !== undefined) return indexed;
  }
  const candidates = preferExactTextMatches(elements, selector);
  const clickable = candidates.filter((el) => el.clickable);
  return (
    (clickable.length > 0 ? clickable[clickable.length - 1] : candidates[candidates.length - 1]) ??
    null
  );
}

async function captureSimulatorScreenshotPng(simulatorUdid: string): Promise<Uint8Array> {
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
    return readFileSync(outPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function waitForDocumentReady(domChannel: DomChannel, maxMs: number): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => domChannel.evaluate<string>("document.readyState"),
    catch: () => "reloading" as const,
  }).pipe(
    Effect.filterOrFail(
      (ready) => ready === "complete" || ready === "interactive",
      () => "loading" as const,
    ),
    Effect.retry({
      schedule: Schedule.spaced("50 millis"),
      times: Math.max(1, Math.ceil(maxMs / 50)),
    }),
    Effect.timeoutOption(maxMs),
    Effect.ignore,
  );
}

function tryFastResetWdaWebView(
  domChannel: DomChannel,
  opts?: LaunchOptions,
): Effect.Effect<void, string> {
  if (!opts?.clearState) return Effect.void;
  return Effect.gen(function* () {
    yield* Effect.tryPromise({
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
    yield* waitForDocumentReady(domChannel, 5000);
  });
}

function prepareLaunchPreconditions(
  simulatorUdid: string | undefined,
  appBundleId: string,
  opts?: LaunchOptions,
): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    if (opts?.clearState && simulatorUdid) {
      terminateOnSimulator(simulatorUdid, appBundleId);
      yield* ignoreAsync(async () => {
        const { execFileSync } = await import("node:child_process");
        execFileSync("xcrun", ["simctl", "privacy", simulatorUdid, "reset", "all", appBundleId], {
          timeout: 30_000,
          stdio: "ignore",
        });
      });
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
  });
}

function terminateSimulatorAppBestEffort(
  client: WDAClient,
  simulatorUdid: string,
  appBundleId: string,
): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => client.terminateApp(appBundleId),
    catch: (e) => new DriverError({ message: `Terminate app via WDA failed: ${formatError(e)}` }),
  }).pipe(
    Effect.catchTag("DriverError", () =>
      Effect.try({
        try: () => terminateOnSimulator(simulatorUdid, appBundleId),
        catch: (e) =>
          new DriverError({ message: `Terminate app via simctl failed: ${formatError(e)}` }),
      }),
    ),
    Effect.ignore,
  );
}

function launchSimulatorAppNative(
  client: WDAClient,
  simulatorUdid: string,
  appBundleId: string,
  launchArgs: string[],
): Effect.Effect<void, DriverError> {
  const argsOpt = launchArgs.length > 0 ? launchArgs : undefined;
  const wdaLaunch = wdaEffect("Launch app failed", () =>
    client.launchApp(appBundleId, argsOpt),
  ).pipe(Effect.andThen(waitForWdaReady(client, 500)));

  return wdaLaunch.pipe(
    Effect.catchTag("DriverError", () =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => launchOnSimulator(simulatorUdid, appBundleId, argsOpt),
          catch: (e) => new DriverError({ message: `Launch app failed: ${formatError(e)}` }),
        });
        yield* Effect.sleep("250 millis");
        yield* recreateWdaSession(client, appBundleId);
      }),
    ),
  );
}

function launchWdaAppEffect(
  state: WdaDriverState,
  appBundleId: string,
  opts?: LaunchOptions,
): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    const launchArgs = formatIOSLaunchArguments(opts?.launchArguments);
    const canFastReset = canFastResetLaunch({
      hasLaunchedOnce: state.hasLaunchedOnce,
      appStopped: state.appStopped,
      ...ifDefined(state.driverOptions?.fastWebViewReset, (value) => ({ fastWebViewReset: value })),
      domConnected: state.domChannel.isConnected(),
      ...ifDefined(opts, (value) => ({ opts: value })),
    });
    if (canFastReset) {
      const reset = yield* Effect.option(tryFastResetWdaWebView(state.domChannel, opts));
      if (Option.isSome(reset)) return;
    }

    yield* prepareLaunchPreconditions(state.simulatorUdid, appBundleId, opts);

    if (state.simulatorUdid) {
      if (opts?.deepLink) {
        yield* openSimulatorUrlEffect(state, opts.deepLink, appBundleId);
      } else {
        state.domChannel.detachPage?.();
        yield* terminateSimulatorAppBestEffort(state.client, state.simulatorUdid, appBundleId);
        yield* launchSimulatorAppNative(state.client, state.simulatorUdid, appBundleId, launchArgs);
      }
    } else {
      const argsOpt = launchArgs.length > 0 ? launchArgs : undefined;
      yield* wdaEffect("Launch app failed", () =>
        opts?.deepLink
          ? state.client.openUrl(opts.deepLink)
          : state.client.launchApp(appBundleId, argsOpt),
      );
    }
    state.hasLaunchedOnce = true;
    state.appStopped = false;
  });
}

function mapWdaAppState(code: number) {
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
}

function formatEvaluateFailure(state: WdaDriverState, cause: string): DriverError {
  if (state.simulatorUdid) {
    const diag = state.inspectorChannel.getSimulatorDiagnostics();
    const sockNote = diag.socketPath ? `socket: ${diag.socketPath}` : "socket: not found";
    const pagesNote =
      diag.pages.length > 0
        ? `seen pages: ${diag.pages.map((p) => `${p.appId}#${p.pageId} ${p.url ?? ""}`).join(", ")}`
        : "seen pages: none";
    return new DriverError({
      message:
        `iOS simulator evaluate() failed via ${state.domChannel.kind}: ${cause} ` +
        `(${sockNote}; ${pagesNote}). Ensure WKWebView.isInspectable = true (iOS 16.4+) or include spana-bridge in test builds.`,
    });
  }
  return new DriverError({
    message:
      `iOS direct WDA evaluate() failed via ${state.domChannel.kind}: ${cause}. ` +
      `Ensure WKWebView.isInspectable = true (iOS 16.4+) with ios_webkit_debug_proxy running, or include spana-bridge in test builds.`,
  });
}

function hasCustomNetworkParams(conditions: NetworkConditions): boolean {
  return (
    conditions.latencyMs !== undefined ||
    conditions.downloadThroughputKbps !== undefined ||
    conditions.uploadThroughputKbps !== undefined
  );
}

function applyIosThrottling(conditions: NetworkConditions): void {
  const resolved = resolveNetworkConditions(conditions);
  if (resolved.offline) {
    pfctlSetOffline(true);
    return;
  }
  const throughput = resolved.downloadThroughputKbps === -1 ? 0 : resolved.downloadThroughputKbps;
  pfctlSetThrottle(throughput, resolved.latencyMs);
}

function applyIosNetworkConditions(
  simulatorUdid: string | undefined,
  conditions: NetworkConditions,
): void {
  if (!simulatorUdid) {
    throw new DriverError({
      message:
        "Network simulation is not supported on physical iOS devices. Use a cloud provider (BrowserStack, SauceLabs) for network profiles.",
    });
  }
  const hasProfile = Boolean(conditions.profile);
  const hasOffline = conditions.offline !== undefined;
  const hasCustom = hasCustomNetworkParams(conditions);
  if (!hasProfile && !hasOffline && !hasCustom) {
    pfctlResetNetwork();
    return;
  }
  if (hasOffline && conditions.offline) {
    pfctlSetOffline(true);
    return;
  }
  if (hasProfile || hasCustom) {
    applyIosThrottling(conditions);
    return;
  }
  pfctlSetOffline(false);
}

async function clampSwipeY(
  client: WDAClient,
  sy: number,
  ey: number,
): Promise<{ readonly csy: number; readonly cey: number }> {
  try {
    const size = await client.getWindowSize();
    const minY = size.height * 0.15;
    const maxY = size.height * 0.85;
    return {
      csy: Math.max(minY, Math.min(maxY, sy)),
      cey: Math.max(minY, Math.min(maxY, ey)),
    };
  } catch {
    return { csy: sy, cey: ey };
  }
}

async function captureWdaScreenshot(state: WdaDriverState, lossless: boolean) {
  const { client, simulatorUdid, driverOptions } = state;
  if (
    simulatorUdid &&
    process.platform === "darwin" &&
    driverOptions?.fastSimulatorScreenshot !== false &&
    (lossless || driverOptions?.screenshotFormat !== "jpeg")
  ) {
    try {
      return await captureSimulatorScreenshotPng(simulatorUdid);
    } catch {
      // Fall back to the session when simctl is unavailable.
    }
  }
  return withSessionRecovery(state, () => client.getScreenshot(lossless));
}

const WDA_HARDWARE_BUTTONS: Partial<Record<HardwareKey, string>> = {
  home: "home",
  volumeUp: "volumeUp",
  volumeDown: "volumeDown",
};

const HID_HARDWARE_BUTTONS: Partial<Record<HardwareKey, string>> = {
  home: "home",
  volumeUp: "volumeup",
  volumeDown: "volumedown",
  lock: "lock",
  power: "lock",
};

async function pressIosHardwareKey(state: WdaDriverState, key: HardwareKey): Promise<void> {
  const wdaButton = WDA_HARDWARE_BUTTONS[key];
  const hidButton = HID_HARDWARE_BUTTONS[key];
  if (wdaButton) {
    try {
      await withSessionRecovery(state, () => state.client.pressButton(wdaButton));
      return;
    } catch (error) {
      if (hidButton && state.hidClient && state.hidClient.isAlive()) {
        await state.hidClient.pressButton(hidButton);
        return;
      }
      throw error;
    }
  }
  if (hidButton && state.hidClient && state.hidClient.isAlive()) {
    await state.hidClient.pressButton(hidButton);
    return;
  }
  throw new Error(
    `Hardware key "${key}" is not supported on iOS (supported: home, volumeUp, volumeDown, and lock/power via Simulator HID).`,
  );
}

function buildWdaService(state: WdaDriverState): RawDriverService {
  const { client, bundleId, simulatorUdid, domChannel, driverOptions } = state;
  const typingFreq = driverOptions?.typingFrequency ?? 25;

  return {
    ...iosSimulatorControls(simulatorUdid, undefined, bundleId),
    domChannel,
    pressHardwareKey: (key) =>
      wdaEffect("pressHardwareKey failed", () => pressIosHardwareKey(state, key)),

    setOrientation: (orientation) =>
      deviceEffect("setOrientation", async () => {
        await withSessionRecovery(state, () =>
          client.setOrientation(orientation === "portrait" ? "PORTRAIT" : "LANDSCAPE"),
        );
        state.currentOrientation = orientation;
      }),

    dumpHierarchy: wdaEffect("Failed to get page source", () =>
      withSessionRecovery(state, () => client.getSource()),
    ),

    findNativeElement: (selector) => {
      const predicate = buildWdaNativePredicate(selector);
      if (!predicate) return Effect.undefined;
      return wdaEffect("WDA predicate find failed", async () => {
        const rawMatches = await withSessionRecovery(state, () =>
          client.findElementsByPredicate(predicate),
        );
        const elements = rawMatches.map(wdaInlineElementToElement).filter(isVisibleOnScreen);
        return selectMatchedElement(elements, selector);
      });
    },

    tapAtCoordinate: (x, y) =>
      wdaEffect("Tap failed", () =>
        withHidFallback(
          state,
          async (hid) => {
            await hid.tap(x, y, { orientation: state.currentOrientation });
            state.lastHidTapAt = Date.now();
          },
          () => client.tap(x, y),
        ),
      ),

    doubleTapAtCoordinate: (x, y) =>
      wdaEffect("Double tap failed", () =>
        withHidFallback(
          state,
          async (hid) => {
            await hid.doubleTap(x, y, { orientation: state.currentOrientation });
            state.lastHidTapAt = Date.now();
          },
          () => client.doubleTap(x, y),
        ),
      ),

    longPressAtCoordinate: (x, y, duration) =>
      wdaEffect("Long press failed", () =>
        withHidFallback(
          state,
          (hid) => hid.longPress(x, y, duration, { orientation: state.currentOrientation }),
          () => client.longPress(x, y, msToSec(duration)),
        ),
      ),

    swipe: (sx, sy, ex, ey, dur) =>
      wdaEffect("Swipe failed", async () => {
        const { csy, cey } = await clampSwipeY(client, sy, ey);
        await withHidFallback(
          state,
          (hid) => hid.swipe(sx, csy, ex, cey, dur, { orientation: state.currentOrientation }),
          () => client.swipe(sx, csy, ex, cey, msToSec(dur)),
        );
      }),

    pinch: (cx, cy, scale, duration) =>
      wdaEffect("Pinch failed", () =>
        withHidFallback(
          state,
          (hid) =>
            hid.pinch(cx, cy, 200 * scale, 10, duration, { orientation: state.currentOrientation }),
          () => client.pinch(cx, cy, scale, msToSec(duration)),
        ),
      ),

    zoom: (cx, cy, scale, duration) =>
      wdaEffect("Zoom failed", () =>
        withHidFallback(
          state,
          (hid) =>
            hid.pinch(cx, cy, 10, 200 * scale, duration, { orientation: state.currentOrientation }),
          () => client.zoom(cx, cy, scale, msToSec(duration)),
        ),
      ),

    multiTouch: (sequences) =>
      wdaEffect("Multi-touch failed", () =>
        withSessionRecovery(state, () => client.multiTouch(sequences)),
      ),

    inputText: (text) =>
      wdaEffect("Input text failed", () =>
        withSessionRecovery(state, async () => {
          await waitForFocusAfterHidTap(state);
          await client.sendKeys(text, typingFreq);
        }),
      ),

    replaceFocusedText: (text) =>
      wdaEffect("Replace focused text failed", () =>
        withSessionRecovery(state, async () => {
          const activeId = await waitForFocusAfterHidTap(state);
          if (activeId) {
            await client.clearElement(activeId).catch(() => {});
          }
          if (text.length > 0) {
            await client.sendKeys(text, typingFreq);
          }
        }),
      ),

    pressKey: (key) =>
      wdaEffect("Press key failed", async () => {
        const resolved = resolveIOSKey(key);
        if (resolved.kind === "button") {
          await withSessionRecovery(state, () => client.pressButton(resolved.button));
        } else {
          await withSessionRecovery(state, () => client.sendKeys(resolved.text, typingFreq));
        }
      }),

    hideKeyboard: wdaEffect("Hide keyboard failed", async () => {
      const size = await client.getWindowSize();
      const tx = size.width / 2;
      const ty = Math.round(size.height * 0.2);
      await withHidFallback(
        state,
        (hid) => hid.tap(tx, ty, { orientation: state.currentOrientation }),
        () => client.tap(tx, ty),
      );
      await sleep(300);
    }),

    takeScreenshot: wdaEffect("Screenshot failed", () => captureWdaScreenshot(state, false)),
    takeVisualScreenshot: wdaEffect("PNG screenshot failed", () =>
      captureWdaScreenshot(state, true),
    ),

    getDeviceInfo: wdaEffect("Get device info failed", async () => {
      const size = await withSessionRecovery(state, () => client.getWindowSize());
      return {
        platform: "ios" as const,
        deviceId: `${state.host}:${state.port}`,
        name: "iOS Device",
        isEmulator: state.host === "localhost" || state.host === "127.0.0.1",
        screenWidth: size.width,
        screenHeight: size.height,
        driverType: "wda" as const,
      };
    }),

    launchApp: (appBundleId, opts) => launchWdaAppEffect(state, appBundleId, opts),

    stopApp: (appBundleId) =>
      wdaEffect("Stop app failed", async () => {
        state.appStopped = true;
        if (simulatorUdid) {
          terminateOnSimulator(simulatorUdid, appBundleId);
          return;
        }
        await client.terminateApp(appBundleId);
      }),

    killApp: (appBundleId) =>
      wdaEffect("Kill app failed", async () => {
        if (!appBundleId) {
          if (state.hidClient && state.ownedHid) {
            await state.hidClient.close().catch(() => {});
            state.hidClient = null;
          }
          await domChannel.disconnect().catch(() => {});
          if (!driverOptions?.onSessionCreated) await client.deleteSession().catch(() => {});
          return;
        }
        state.appStopped = true;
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
      }),

    backgroundApp: (durationSec) =>
      wdaEffect("Background app failed", () =>
        withSessionRecovery(state, () => client.deactivateApp(durationSec ?? -1)),
      ),

    activateApp: (targetBundleId) =>
      wdaEffect("Activate app failed", () =>
        withSessionRecovery(state, () => client.activateApp(targetBundleId ?? bundleId)),
      ),

    getAppState: (targetBundleId) =>
      wdaEffect("Get app state failed", async () =>
        mapWdaAppState(
          await withSessionRecovery(state, () => client.queryAppState(targetBundleId ?? bundleId)),
        ),
      ),

    acceptSystemAlert: () =>
      wdaEffect("Accept system alert failed", () =>
        settleSystemAlertAction({
          label: "accept",
          action: () => withSessionRecovery(state, () => client.acceptAlert()),
          getAlertText: () => withSessionRecovery(state, () => client.getAlertText()),
        }),
      ),

    dismissSystemAlert: () =>
      wdaEffect("Dismiss system alert failed", () =>
        settleSystemAlertAction({
          label: "dismiss",
          action: () => withSessionRecovery(state, () => client.dismissAlert()),
          getAlertText: () => withSessionRecovery(state, () => client.getAlertText()),
        }),
      ),

    clearAppState: (appBundleId) =>
      wdaEffect("Clear app state failed", async () => {
        if (domChannel.isConnected() && domChannel.clearStorage) {
          await domChannel.clearStorage(CLEAR_STORAGE_ALL);
          if (domChannel.reload) await domChannel.reload();
          return;
        }
        if (simulatorUdid) {
          terminateOnSimulator(simulatorUdid, appBundleId);
          return;
        }
        await client.terminateApp(appBundleId);
      }),

    resetFast: () =>
      wdaEffect("Fast reset failed", async () => {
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
      openSimulatorUrlEffect(state, url).pipe(
        Effect.mapError((e) => new DriverError({ message: `Open link failed: ${formatError(e)}` })),
      ),

    back: wdaEffect("Back failed", () => client.pressHome()),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      Effect.tryPromise({
        try: () => domChannel.evaluate<T>(script, ...args),
        catch: (e) => formatEvaluateFailure(state, Predicate.isError(e) ? e.message : String(e)),
      }),

    getContexts: () =>
      wdaEffect("getContexts failed", async () => {
        const contexts = ["NATIVE_APP"];
        if (domChannel.listTargets) {
          try {
            const targets = await domChannel.listTargets();
            for (const target of targets) contexts.push(`WEBVIEW_${target.id}`);
          } catch {
            // No inspectable webviews right now
          }
        }
        if (domChannel.isConnected() && contexts.length === 1) {
          contexts.push(`WEBVIEW_${domChannel.kind}`);
        }
        return contexts;
      }),

    getCurrentContext: () => Effect.succeed(state.currentContext),

    setContext: (contextId: string) =>
      wdaEffect("setContext failed", async () => {
        if (contextId === "NATIVE_APP") {
          state.currentContext = "NATIVE_APP";
          return;
        }
        if (contextId.startsWith("WEBVIEW_")) {
          const targetId = contextId.slice("WEBVIEW_".length);
          if (domChannel.selectTarget && targetId !== "bridge" && targetId !== "webkit-inspector") {
            await domChannel.selectTarget(targetId);
          } else {
            await domChannel.connect();
          }
          state.currentContext = contextId;
          return;
        }
        throw new Error(`Unknown context "${contextId}"`);
      }),

    mockNetwork: (matcher, response) =>
      wdaEffect("mockNetwork failed", async () => {
        if (!domChannel.mockNetwork) {
          throw new Error(
            "mockNetwork() is not supported on native iOS traffic; install spana-bridge in your WebView to intercept JavaScript requests",
          );
        }
        await domChannel.mockNetwork(matcher, response);
      }),

    blockNetwork: (matcher) =>
      wdaEffect("blockNetwork failed", async () => {
        if (!domChannel.blockNetwork) {
          throw new Error(
            "blockNetwork() is not supported on native iOS traffic; install spana-bridge in your WebView to intercept JavaScript requests",
          );
        }
        await domChannel.blockNetwork(matcher);
      }),

    clearNetworkMocks: () =>
      wdaEffect("clearNetworkMocks failed", async () => {
        if (domChannel.clearNetworkMocks) await domChannel.clearNetworkMocks();
      }),

    getConsoleLogs: () =>
      wdaEffect("getConsoleLogs failed", async () =>
        domChannel.getConsoleLogs ? domChannel.getConsoleLogs() : [],
      ),

    getJSErrors: () =>
      wdaEffect("getJSErrors failed", async () =>
        domChannel.getJSErrors ? domChannel.getJSErrors() : [],
      ),

    setNetworkConditions: (conditions: NetworkConditions) =>
      Effect.try({
        try: () => applyIosNetworkConditions(simulatorUdid, conditions),
        catch: (e) =>
          Schema.is(DriverError)(e)
            ? e
            : new DriverError({ message: `Set network conditions failed: ${formatError(e)}` }),
      }),

    runBatch: (ops) =>
      wdaEffect("runBatch failed", async () => {
        const steps: Array<{
          command: string;
          status: "passed" | "failed";
          durationMs: number;
          error?: string;
        }> = [];
        const findViaWda = async (sel: Selector) => {
          const pred =
            typeof sel === "string"
              ? `name == ${JSON.stringify(sel)} OR label == ${JSON.stringify(sel)}`
              : "testID" in sel
                ? `name == ${JSON.stringify(sel.testID)}`
                : "text" in sel && typeof sel.text === "string"
                  ? `label CONTAINS ${JSON.stringify(sel.text)} OR value CONTAINS ${JSON.stringify(sel.text)}`
                  : null;
          if (!pred) return null;
          const matches = await client.findElementsByPredicate(pred);
          return matches[0] ?? null;
        };
        for (let i = 0; i < ops.length; i++) {
          const op = ops[i];
          if (!op) continue;
          const t0 = performance.now();
          try {
            if (op.op === "tap") {
              const el = await findViaWda(op.selector);
              if (!el) throw new Error(`iOS element not found: ${JSON.stringify(op.selector)}`);
              const rect = el.rect;
              const cx = rect ? rect.x + rect.width / 2 : 0;
              const cy = rect ? rect.y + rect.height / 2 : 0;
              if (state.hidClient?.isAlive() && rect) {
                await state.hidClient.tap(cx, cy);
              } else if (rect) {
                await client.tap(cx, cy);
              } else {
                throw new Error(`iOS element missing bounds: ${JSON.stringify(op.selector)}`);
              }
            } else if (op.op === "expectVisible") {
              const el = await findViaWda(op.selector);
              if (!el || el.visible === false) {
                throw new Error(`iOS element not visible: ${JSON.stringify(op.selector)}`);
              }
            } else if (op.op === "expectHidden") {
              const el = await findViaWda(op.selector);
              if (el && el.visible !== false) {
                throw new Error(`iOS element still visible: ${JSON.stringify(op.selector)}`);
              }
            } else if (op.op === "fill") {
              const el = await findViaWda(op.selector);
              if (!el) throw new Error(`iOS element not found: ${JSON.stringify(op.selector)}`);
              if (el.rect) {
                const cx = el.rect.x + el.rect.width / 2;
                const cy = el.rect.y + el.rect.height / 2;
                if (state.hidClient?.isAlive()) await state.hidClient.tap(cx, cy);
                else await client.tap(cx, cy);
              }
              const id = el["element-6066-11e4-a52e-4f735466cecf"] ?? el.ELEMENT;
              if (id) await client.clearElement(id).catch(() => {});
              await client.sendKeys(op.text, driverOptions?.typingFrequency ?? 25);
            } else {
              throw new Error(`Unsupported WDA batch op: ${op.op}`);
            }
            steps.push({
              command: op.op,
              status: "passed",
              durationMs: performance.now() - t0,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            steps.push({
              command: op.op,
              status: "failed",
              durationMs: performance.now() - t0,
              error: msg,
            });
            return { ok: false, failedIndex: i, error: msg, steps };
          }
        }
        return { ok: true, steps };
      }),
  };
}

export const createWDADriver = Effect.fn("Spana.createWDADriver")(function* (
  host: string,
  port: number,
  bundleId: string,
  simulatorUdid?: string,
  snapshotMaxDepth: number = 100,
  driverOptions?: WDADriverOptions,
): Effect.fn.Return<RawDriverService, DriverError> {
  const client = new WDAClient(host, port, {
    ...ifDefined(driverOptions?.tapStrategy, (defined) => ({ tapStrategy: defined })),
    ...ifDefined(driverOptions?.screenshotFormat, (defined) => ({ screenshotFormat: defined })),
  });
  const hidClient = yield* connectSimulatorHidEffect(simulatorUdid, driverOptions);
  const inspectorChannel = createWebKitInspectorChannel({
    ...ifDefined(driverOptions?.webkitInspectorUrl, (defined) => ({ endpointUrl: defined })),
    ...ifDefined(driverOptions?.webkitInspectorPort, (defined) => ({ port: defined })),
    ...ifDefined(simulatorUdid, (defined) => ({ udid: defined })),
    ...ifDefined(bundleId || undefined, (defined) => ({ bundleId: defined })),
    autoStartProxy: driverOptions?.autoStartInspectorProxy ?? false,
  });
  const domChannel: DomChannel = driverOptions?.domChannel
    ? createCompositeDomChannel([driverOptions.domChannel, inspectorChannel])
    : inspectorChannel;

  yield* ensureWdaSessionEffect(client, bundleId, snapshotMaxDepth, driverOptions);

  return buildWdaService({
    host,
    port,
    bundleId,
    simulatorUdid,
    client,
    inspectorChannel,
    domChannel,
    driverOptions,
    inputEngine: driverOptions?.inputEngine ?? "auto",
    ownedHid: !driverOptions?.hidClient,
    hidClient,
    lastHidTapAt: 0,
    currentContext: "NATIVE_APP",
    currentOrientation: "portrait",
    hasLaunchedOnce: false,
    appStopped: false,
  });
});
