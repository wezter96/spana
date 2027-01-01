import { launchWithAdb, launchInForeground, type LaunchUI } from "./launch.js";
import { Effect, Option, Schedule, Schema } from "effect";
import { isRecord } from "../../core/type-guards.js";
import { DriverError, formatError } from "../../errors.js";
import { Bounds, type Element } from "../../schemas/element.js";
import type { Selector, SelectorModifiers, SystemUIElementType } from "../../schemas/selector.js";
import {
  adbAppState,
  adbForegroundPackage,
  adbKeyboardShown,
  adbClearApp,
  adbForceStop,
  adbLaunchApp,
  adbOpenLink,
  adbResetNetwork,
  adbSetAirplaneMode,
  adbSetCustomNetwork,
  adbSetData,
  adbSetNetworkProfile,
  adbSetWifi,
} from "../../device/android.js";
import { hasLaunchDeviceState } from "../launch-options.js";
import { resolveAndroidKeyCode } from "../native-keys.js";
import { androidDeviceControls, deviceEffect } from "../device-controls.js";
import type { LaunchOptions, NetworkConditions, RawDriverService } from "../raw-driver.js";
import { resolveNetworkConditions } from "../network-profiles.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import { createAndroidWebViewCdpChannel } from "../../channels/android-cdp.js";
import { createCompositeDomChannel } from "../../channels/bridge-server.js";
import { AndroidAgentClient, type AndroidAgentFindQuery } from "./client.js";

export interface AndroidAgentDriverOptions {
  /** Optional pre-configured DOM channel (e.g. spana-bridge) */
  domChannel?: DomChannel;
  /** Optional explicit local TCP port for Android WebView CDP forwarding */
  cdpPort?: number;
  /** Whether to expose the direct Android WebView CDP channel (default: true) */
  enableWebViewCdp?: boolean;
  /** Reuse live WebView via fast storage clear + reload on `launchApp({ clearState: true })`. Default: true. */
  fastWebViewReset?: boolean;
  /**
   * Wait synchronously for Android's input dispatcher on tap/swipe `ACTION_UP`.
   * Default: `false` (async — ~3–5× faster swipes/taps). Set `true` if a device drops rapid input.
   */
  syncInput?: boolean;
  /** Screenshot encoding format: `"png"` (default, lossless) or `"jpeg"` (~4× faster encoding). */
  screenshotFormat?: "png" | "jpeg";
  /** JPEG quality (10–100) when `screenshotFormat: "jpeg"`. Default: 80. */
  screenshotQuality?: number;
}

interface AndroidAgentState {
  readonly host: string;
  readonly port: number;
  readonly serial: string;
  readonly packageName: string;
  readonly client: AndroidAgentClient;
  readonly domChannel: DomChannel | undefined;
  readonly driverOptions: AndroidAgentDriverOptions | undefined;
  currentContext: string;
  hasLaunchedOnce: boolean;
  appStopped: boolean;
}

const ANDROID_SYSTEM_UI_CLASSES: Record<SystemUIElementType, string[]> = {
  textField: ["android.widget.EditText", "android.widget.AutoCompleteTextView"],
  secureTextField: ["android.widget.EditText"],
  button: ["android.widget.Button", "android.widget.ImageButton"],
  switch: ["android.widget.Switch", "android.widget.CheckBox", "android.widget.ToggleButton"],
  link: ["android.widget.TextView"],
  text: ["android.widget.TextView"],
};

const AndroidAgentShallowElementSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  textContent: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String),
  accessibilityLabel: Schema.optional(Schema.String),
  accessibleDescription: Schema.optional(Schema.String),
  resourceId: Schema.optional(Schema.String),
  elementType: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  bounds: Bounds,
  enabled: Schema.optional(Schema.Boolean),
  visible: Schema.optional(Schema.Boolean),
  clickable: Schema.optional(Schema.Boolean),
  focused: Schema.optional(Schema.Boolean),
  checked: Schema.optional(Schema.Boolean),
  editable: Schema.optional(Schema.Boolean),
  empty: Schema.optional(Schema.Boolean),
  className: Schema.optional(Schema.String),
  attributes: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const decodeShallowElement = Schema.decodeUnknownOption(AndroidAgentShallowElementSchema);

interface AndroidAgentFrame {
  readonly element: Element;
  readonly rawChildren: readonly unknown[] | undefined;
  readonly children: Element[];
  index: number;
}

function androidAgentFrame(raw: unknown): AndroidAgentFrame | undefined {
  if (!isRecord(raw)) return undefined;
  const rawChildrenValue = raw["children"];
  if (rawChildrenValue !== undefined && !Array.isArray(rawChildrenValue)) return undefined;
  const shallow: Record<string, unknown> = { ...raw };
  delete shallow["children"];
  const element = Option.getOrUndefined(decodeShallowElement(shallow));
  if (!element) return undefined;
  return {
    element,
    rawChildren: Array.isArray(rawChildrenValue) ? rawChildrenValue : undefined,
    children: [],
    index: 0,
  };
}

function completeAndroidAgentFrame(frame: AndroidAgentFrame): Element {
  return frame.rawChildren === undefined
    ? frame.element
    : { ...frame.element, children: frame.children };
}

function parseAndroidAgentElement(raw: unknown): Element | undefined {
  const root = androidAgentFrame(raw);
  if (!root) return undefined;
  const stack: AndroidAgentFrame[] = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const rawChildren = frame.rawChildren ?? [];
    if (frame.index < rawChildren.length) {
      const childNode = rawChildren[frame.index];
      frame.index++;
      const child = androidAgentFrame(childNode);
      if (!child) return undefined;
      if (child.rawChildren !== undefined && child.rawChildren.length > 0) {
        stack.push(child);
      } else {
        frame.children.push(completeAndroidAgentFrame(child));
      }
      continue;
    }
    const completed = completeAndroidAgentFrame(frame);
    stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(completed);
    else return completed;
  }
  return undefined;
}

const CLEAR_STORAGE_ALL = {
  localStorage: true,
  sessionStorage: true,
  cookies: true,
  indexedDB: true,
  capacitorPreferences: true,
} as const;

/** Parse the native JSON hierarchy emitted directly by `SpanaAgent` (zero XML parsing). */
export function parseAndroidAgentHierarchy(raw: string): Element {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  const parsed = json === undefined ? undefined : parseAndroidAgentElement(json);
  if (!parsed) {
    throw new Error("parseAndroidAgentHierarchy: invalid JSON hierarchy");
  }
  return parsed;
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

/**
 * Translate a simple selector into a 1-RTT on-device `SpanaAgent` query, or
 * return `null` when the selector requires full-tree matching (`within`, `has`, RegExp, etc.).
 */
export function buildAndroidAgentQuery(selector: Selector): AndroidAgentFindQuery | null {
  if (typeof selector === "string") {
    return { text: selector, exact: false };
  }
  if ("point" in selector || hasComplexModifiers(selector)) return null;
  if ("accessibilityLabel" in selector) {
    return { accessibilityLabel: selector.accessibilityLabel };
  }
  if ("text" in selector && typeof selector.text === "string") {
    return { text: selector.text, exact: selector.exact === true };
  }
  if ("type" in selector) {
    return { classNames: ANDROID_SYSTEM_UI_CLASSES[selector.type] };
  }
  if ("testID" in selector) {
    return { id: selector.testID };
  }
  return null;
}

function getMatchAt(matches: readonly Element[], nth: number): Element | null {
  const idx = nth < 0 ? matches.length + nth : nth;
  return idx >= 0 && idx < matches.length ? (matches[idx] ?? null) : null;
}

function selectIndexedMatch(
  matches: readonly Element[],
  modifiers: SelectorModifiers,
): Element | null | undefined {
  if (modifiers.first) return matches[0] ?? null;
  if (modifiers.last) return matches[matches.length - 1] ?? null;
  if (modifiers.nth !== undefined) return getMatchAt(matches, modifiers.nth);
  return undefined;
}

function selectMatchedElement(matches: readonly Element[], selector: Selector): Element | null {
  if (matches.length === 0) return null;
  if (typeof selector === "object" && !("point" in selector)) {
    const indexed = selectIndexedMatch(matches, selector);
    if (indexed !== undefined) return indexed;
  }
  const clickable = matches.filter((el) => el.clickable);
  return (
    (clickable.length > 0 ? clickable[clickable.length - 1] : matches[matches.length - 1]) ?? null
  );
}

function agentEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `${label}: ${formatError(e)}` }),
  });
}

function waitForAndroidReady(client: AndroidAgentClient, maxMs: number): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => client.ping(250),
    catch: () => "ping-failed" as const,
  }).pipe(
    Effect.filterOrFail(
      (ok) => ok,
      () => "not-ready" as const,
    ),
    Effect.retry({
      schedule: Schedule.spaced("40 millis"),
      times: Math.max(1, Math.ceil(maxMs / 40)),
    }),
    Effect.timeoutOption(maxMs),
    Effect.ignore,
  );
}

function buildPinchSequences(
  cx: number,
  cy: number,
  startDist: number,
  endDist: number,
  duration: number,
) {
  const ry = Math.round(cy);
  return [
    {
      id: 1,
      actions: [
        { type: "move" as const, x: Math.round(cx - startDist), y: ry, duration: 0 },
        { type: "down" as const },
        { type: "move" as const, x: Math.round(cx - endDist), y: ry, duration },
        { type: "up" as const },
      ],
    },
    {
      id: 2,
      actions: [
        { type: "move" as const, x: Math.round(cx + startDist), y: ry, duration: 0 },
        { type: "down" as const },
        { type: "move" as const, x: Math.round(cx + endDist), y: ry, duration },
        { type: "up" as const },
      ],
    },
  ];
}

function canFastResetAndroidWebView(state: AndroidAgentState, opts?: LaunchOptions): boolean {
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

function launchUI(client: AndroidAgentClient): LaunchUI {
  return {
    hierarchy: () => client.dumpHierarchy(),
    tap: (x, y) => client.tap(x, y, true),
  };
}

function launchAndroidAppEffect(
  state: AndroidAgentState,
  bundleId: string,
  opts?: LaunchOptions,
): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    const { domChannel } = state;
    if (domChannel && canFastResetAndroidWebView(state, opts)) {
      const reset = yield* Effect.option(tryFastResetWebView(domChannel, opts));
      if (Option.isSome(reset)) return;
    }

    const needsColdRestart =
      Boolean(opts?.clearState) || !state.hasLaunchedOnce || state.appStopped;

    yield* agentEffect("Launch app failed", async () => {
      if (opts?.clearState || !opts?.deepLink) await domChannel?.disconnect().catch(() => {});
      await launchWithAdb(state.serial, bundleId, opts, launchUI(state.client), undefined, {
        coldRestart: needsColdRestart,
      });
    });

    if (needsColdRestart || opts?.deepLink) {
      yield* waitForAndroidReady(state.client, opts?.deepLink ? 500 : 800);
    }
    state.hasLaunchedOnce = true;
    state.appStopped = false;
  });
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
      message: "Network throttling is only supported on Android emulators.",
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

function createAndroidDomChannel(
  serial: string,
  packageName: string,
  driverOptions?: AndroidAgentDriverOptions,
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

/** `unknown` when no package is configured; otherwise one `adb shell` lifecycle probe. */
function androidAppState(serial: string, pkg: string) {
  return pkg ? adbAppState(serial, pkg) : ("unknown" as const);
}

function buildAndroidAgentService(state: AndroidAgentState): RawDriverService {
  const { client, serial, packageName, domChannel, driverOptions } = state;
  const syncInput = driverOptions?.syncInput ?? false;

  return {
    domChannel,
    ...androidDeviceControls(serial, undefined, undefined, packageName),

    setOrientation: (orientation) =>
      deviceEffect("setOrientation", () =>
        client.setOrientation(orientation === "portrait" ? "PORTRAIT" : "LANDSCAPE"),
      ),

    dumpHierarchy: agentEffect("Failed to dump Android hierarchy", async () =>
      JSON.stringify(await client.dumpHierarchy()),
    ),

    findNativeElement: (selector) => {
      const query = buildAndroidAgentQuery(selector);
      if (!query) return Effect.undefined;
      return agentEffect("AndroidAgent findNativeElement failed", async () =>
        selectMatchedElement(await client.findElements(query), selector),
      );
    },

    tapAtCoordinate: (x, y) => agentEffect("Tap failed", () => client.tap(x, y, syncInput)),
    doubleTapAtCoordinate: (x, y) =>
      agentEffect("Double tap failed", () => client.doubleTap(x, y, syncInput)),
    longPressAtCoordinate: (x, y, duration) =>
      agentEffect("Long press failed", () => client.longPress(x, y, duration, syncInput)),
    swipe: (sx, sy, ex, ey, dur) =>
      agentEffect("Swipe failed", () => client.swipe(sx, sy, ex, ey, dur, syncInput)),
    pinch: (cx, cy, scale, duration) =>
      agentEffect("Pinch failed", () =>
        client.multiTouch(buildPinchSequences(cx, cy, 200 * scale, 10, duration)),
      ),
    zoom: (cx, cy, scale, duration) =>
      agentEffect("Zoom failed", () =>
        client.multiTouch(buildPinchSequences(cx, cy, 10, 200 * scale, duration)),
      ),
    multiTouch: (sequences) =>
      agentEffect("Multi-touch failed", () => client.multiTouch(sequences)),

    inputText: (text) =>
      agentEffect("Input text failed", async () => {
        await client.inputText(text);
      }),
    replaceFocusedText: (text) =>
      agentEffect("Replace focused text failed", async () => {
        await client.replaceFocusedText(text);
      }),
    pressKey: (key) =>
      agentEffect("Press key failed", () => client.pressKeyCode(resolveAndroidKeyCode(key))),
    hideKeyboard: agentEffect("Hide keyboard failed", () => client.pressKeyCode(111)),
    isKeyboardShown: agentEffect("Read keyboard visibility failed", async () =>
      adbKeyboardShown(serial, packageName),
    ),

    takeVisualScreenshot: agentEffect("PNG screenshot failed", () =>
      client.getScreenshot({ format: "png" }),
    ),
    takeScreenshot: agentEffect("Screenshot failed", () =>
      client.getScreenshot({
        format: driverOptions?.screenshotFormat ?? "png",
        quality: driverOptions?.screenshotQuality ?? 80,
      }),
    ),

    getDeviceInfo: agentEffect("Get device info failed", async () => {
      const size = await client.getWindowSize();
      return {
        platform: "android" as const,
        deviceId: `${state.host}:${state.port}`,
        name: "Android Device",
        isEmulator: serial.startsWith("emulator-"),
        screenWidth: size.width,
        screenHeight: size.height,
        driverType: "android-agent" as const,
      };
    }),

    launchApp: (bundleId, opts) => launchAndroidAppEffect(state, bundleId, opts),

    stopApp: (bundleId) =>
      agentEffect("Stop app failed", async () => {
        state.appStopped = true;
        await domChannel?.disconnect().catch(() => {});
        adbForceStop(serial, bundleId);
      }),

    killApp: (bundleId) =>
      agentEffect("Kill app failed", async () => {
        await domChannel?.disconnect().catch(() => {});
        if (!bundleId) {
          client.close();
          return;
        }
        state.appStopped = true;
        adbForceStop(serial, bundleId);
      }),

    clearAppState: (bundleId) =>
      agentEffect("Clear app state failed", async () => {
        if (domChannel?.isConnected() && domChannel.clearStorage) {
          await domChannel.clearStorage(CLEAR_STORAGE_ALL);
          if (domChannel.reload) await domChannel.reload();
          return;
        }
        await domChannel?.disconnect().catch(() => {});
        adbForceStop(serial, bundleId);
        adbClearApp(serial, bundleId);
      }),

    backgroundApp: () => agentEffect("Background app failed", () => client.pressKeyCode(3)),

    activateApp: (targetPackage) =>
      agentEffect("Activate app failed", async () => {
        const pkg = targetPackage ?? packageName;
        if (!pkg) return;
        await launchInForeground(pkg, false, {
          ...launchUI(client),
          foreground: async () => adbForegroundPackage(serial),
          start: async () => {
            adbLaunchApp(serial, pkg);
          },
        });
        state.appStopped = false;
      }),

    getAppState: (targetPackage) =>
      agentEffect("Get app state failed", async () =>
        androidAppState(serial, targetPackage ?? packageName),
      ),

    acceptSystemAlert: () =>
      agentEffect("Accept system alert failed", () => client.acceptSystemAlert()),
    dismissSystemAlert: () =>
      agentEffect("Dismiss system alert failed", () => client.dismissSystemAlert()),

    openLink: (url) =>
      Effect.gen(function* () {
        yield* agentEffect("Open link failed", async () => {
          adbOpenLink(serial, url, packageName);
        });
        yield* waitForAndroidReady(client, 500);
      }),

    back: agentEffect("Back failed", () => client.pressKeyCode(4)),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      agentEffect("evaluate() failed", async () => {
        if (!domChannel) {
          throw new Error(
            "evaluate() on Android requires WebView debugging enabled or spana-bridge",
          );
        }
        return domChannel.evaluate<T>(script, ...args);
      }),

    getContexts: () =>
      agentEffect("getContexts failed", async () => {
        const contexts = new Set<string>(["NATIVE_APP"]);
        if (domChannel?.listTargets) {
          try {
            const targets = await domChannel.listTargets();
            for (const t of targets) contexts.add(`WEBVIEW_${t.id}`);
          } catch {
            /* no webview */
          }
        }
        return Array.from(contexts);
      }),

    getCurrentContext: () => Effect.succeed(state.currentContext),

    setContext: (contextId: string) =>
      agentEffect("setContext failed", async () => {
        if (contextId === "NATIVE_APP") {
          state.currentContext = "NATIVE_APP";
          return;
        }
        if (contextId.startsWith("WEBVIEW_") && domChannel?.selectTarget) {
          await domChannel.selectTarget(contextId.slice("WEBVIEW_".length));
          state.currentContext = contextId;
          return;
        }
        throw new Error(`Unknown context "${contextId}"`);
      }),

    mockNetwork: (matcher, response) =>
      agentEffect("mockNetwork failed", async () => {
        if (!domChannel?.mockNetwork) {
          throw new Error("mockNetwork() requires WebView CDP or spana-bridge on Android");
        }
        await domChannel.mockNetwork(matcher, response);
      }),

    blockNetwork: (matcher) =>
      agentEffect("blockNetwork failed", async () => {
        if (!domChannel?.blockNetwork) {
          throw new Error("blockNetwork() requires WebView CDP or spana-bridge on Android");
        }
        await domChannel.blockNetwork(matcher);
      }),

    clearNetworkMocks: () =>
      agentEffect("clearNetworkMocks failed", async () => {
        if (domChannel?.clearNetworkMocks) await domChannel.clearNetworkMocks();
      }),

    getConsoleLogs: () =>
      agentEffect("getConsoleLogs failed", async () =>
        domChannel?.getConsoleLogs ? domChannel.getConsoleLogs() : [],
      ),

    getJSErrors: () =>
      agentEffect("getJSErrors failed", async () =>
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

    runBatch: (ops) =>
      agentEffect("runBatch failed", async () => {
        const serialized = ops.map((op) => {
          const sel = "selector" in op ? op.selector : undefined;
          const query =
            sel && typeof sel === "object"
              ? {
                  ...("testID" in sel ? { id: sel.testID } : {}),
                  ...("text" in sel && typeof sel.text === "string" ? { text: sel.text } : {}),
                  ...("accessibilityLabel" in sel
                    ? { accessibilityLabel: sel.accessibilityLabel }
                    : {}),
                }
              : typeof sel === "string"
                ? { id: sel }
                : undefined;
          if (op.op === "tap") return { op: "tap", query, sync: Boolean(driverOptions?.syncInput) };
          if (op.op === "fill") return { op: "fill", text: op.text };
          if (op.op === "pressKey") {
            return { op: "pressKey", keyCode: resolveAndroidKeyCode(op.key) ?? 0 };
          }
          if (op.op === "expectVisible") return { op: "expectVisible", query };
          if (op.op === "expectHidden") return { op: "expectHidden", query };
          throw new Error(`Unsupported Android agent batch op: ${op.op}`);
        });
        return client.batch(serialized);
      }),
  };
}

export const createAndroidAgentDriver = Effect.fn("Spana.createAndroidAgentDriver")(function* (
  host: string,
  port: number,
  serial: string,
  packageName: string,
  driverOptions?: AndroidAgentDriverOptions,
): Effect.fn.Return<RawDriverService, DriverError> {
  const client = new AndroidAgentClient(host, port);
  const domChannel = createAndroidDomChannel(serial, packageName, driverOptions);

  // Verify agent connectivity up front
  const healthy = yield* agentEffect("Failed to connect to Spana Android agent", () =>
    client.ping(1500),
  );
  if (!healthy) {
    return yield* new DriverError({
      message: `Spana Android agent at ${host}:${port} did not respond to ping`,
    });
  }

  return buildAndroidAgentService({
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
