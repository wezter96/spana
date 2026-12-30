import { ifTruthy, whenItems, whenObj } from "../core/compact.js";
import { Option, Predicate, Schema } from "effect";
import type { CdpJsonValue, WebSocketFactory } from "../channels/cdp-client.js";
import type { CdpHarOptions } from "../channels/cdp-har.js";
import type {
  BrowserEmulationOptions,
  BrowserMockResponse,
  BrowserRouteMatcher,
  HttpCredentials,
  VirtualAuthenticatorOptions,
} from "./raw-driver.js";
import { WarmAssetList, type WarmResourceType } from "./cdp-static-cache.js";
import { PAGE_NATIVE } from "./virtual-clock.js";

/**
 * After back()/forward(): resolve once the DOM has had no change for 20 ms (at most 400 ms), so a page
 * that re-renders after a history navigation settles before the next step. The quiet window was
 * 80 ms until 0.31, which made every back() take at least 80 ms; 20 ms still covers re-rendering that
 * keeps the DOM busy, and later steps wait for their own elements anyway.
 */
export const HISTORY_SETTLE_SCRIPT = `new Promise((resolve) => {
  let done = false;
  const native = ${PAGE_NATIVE};
  const finish = () => { if (!done) { done = true; native.clearTimeout(maxT); native.clearTimeout(idleT); obs.disconnect(); resolve(true); } };
  const maxT = native.setTimeout(finish, 400);
  let idleT = native.setTimeout(finish, 20);
  const obs = new MutationObserver(() => { native.clearTimeout(idleT); idleT = native.setTimeout(finish, 20); });
  try { obs.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true }); } catch { finish(); }
})`;

export const CDP_DUMP_HIERARCHY_SCRIPT = `(() => {
  function walk(el) {
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
    const style = window.getComputedStyle ? window.getComputedStyle(el) : { display: "block", visibility: "visible", opacity: "1" };
    const visible = rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    const tag = (el.tagName || "").toLowerCase();
    return {
      id: el.getAttribute?.("data-testid") || el.getAttribute?.("testID") || el.id || undefined,
      text: el.children?.length === 0 ? (el.textContent || "").trim() || undefined : undefined,
      accessibilityLabel: el.getAttribute?.("aria-label") || undefined,
      elementType: tag,
      bounds: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      visible,
      enabled: !el.hasAttribute?.("disabled"),
      clickable: tag === "button" || tag === "a" || tag === "input" || el.getAttribute?.("role") === "button",
      children: Array.from(el.children || []).map(walk),
    };
  }
  return document.body ? JSON.stringify(walk(document.body)) : JSON.stringify({ bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [] });
})()`;

/**
 * Map Playwright / W3C permission names (e.g. `"camera"`, `"microphone"`, `"clipboard-read"`)
 * to Chromium CDP `Browser.grantPermissions` `PermissionType` enum values (3.29).
 */
const CDP_ERROR_REASONS = [
  "Failed",
  "Aborted",
  "TimedOut",
  "AccessDenied",
  "ConnectionClosed",
  "ConnectionReset",
  "ConnectionRefused",
  "ConnectionAborted",
  "ConnectionFailed",
  "NameNotResolved",
  "InternetDisconnected",
  "AddressUnreachable",
  "BlockedByClient",
  "BlockedByResponse",
];

/**
 * `route.abort(code)` takes Playwright's codes ("failed", "aborted", "blockedbyclient", …);
 * CDP's `Fetch.failRequest` only accepts its own names ("Failed", …), and an unknown one failed
 * the command. Unknown codes become "Failed".
 */
export function cdpErrorReason(errorCode?: string): string {
  const code = (errorCode ?? "failed").toLowerCase();
  return CDP_ERROR_REASONS.find((r) => r.toLowerCase() === code) ?? "Failed";
}

interface CdpPermissionDescriptor {
  name: string;
  sysex?: boolean;
}

interface HeaderMap {
  [name: string]: string;
}

const CDP_GRANT_PERMISSION_MAP = new Map<string, string>([
  ["camera", "videoCapture"],
  ["microphone", "audioCapture"],
  ["clipboard-read", "clipboardReadWrite"],
  ["clipboard-write", "clipboardSanitizedWrite"],
  ["midi-sysex", "midiSysex"],
  ["background-sync", "backgroundSync"],
  ["ambient-light-sensor", "sensors"],
  ["accelerometer", "sensors"],
  ["gyroscope", "sensors"],
  ["magnetometer", "sensors"],
  ["accessibility-events", "accessibilityEvents"],
  ["payment-handler", "paymentHandler"],
  ["storage-access", "storageAccess"],
  ["top-level-storage-access", "topLevelStorageAccess"],
  ["local-fonts", "localFonts"],
  ["screen-wake-lock", "wakeLockScreen"],
  ["idle-detection", "idleDetection"],
  ["window-management", "windowManagement"],
]);

const CDP_PERMISSION_DESCRIPTOR_MAP = new Map<string, Readonly<CdpPermissionDescriptor>>([
  ["videoCapture", { name: "camera" }],
  ["audioCapture", { name: "microphone" }],
  ["clipboardReadWrite", { name: "clipboard-read" }],
  ["clipboardSanitizedWrite", { name: "clipboard-write" }],
  ["midi-sysex", { name: "midi", sysex: true }],
  ["midiSysex", { name: "midi", sysex: true }],
  ["backgroundSync", { name: "background-sync" }],
  ["accessibilityEvents", { name: "accessibility-events" }],
  ["paymentHandler", { name: "payment-handler" }],
  ["storageAccess", { name: "storage-access" }],
  ["localFonts", { name: "local-fonts" }],
  ["wakeLockScreen", { name: "screen-wake-lock" }],
  ["idleDetection", { name: "idle-detection" }],
  ["windowManagement", { name: "window-management" }],
]);

export function mapPermissionToCdpGrantName(permission: string): string {
  return mapPermissionToCdpGrantNames(permission)[0] ?? permission;
}

/**
 * Every CDP `PermissionType` a Playwright / W3C permission name needs. Local network access
 * needs three: without all of them a frame on a loopback address fails with
 * `net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS` (3.34).
 */
export function mapPermissionToCdpGrantNames(permission: string): string[] {
  if (permission === "local-network-access" || permission === "localNetworkAccess") {
    return ["localNetworkAccess", "localNetwork", "loopbackNetwork"];
  }
  return [CDP_GRANT_PERMISSION_MAP.get(permission) ?? permission];
}

/**
 * Map Playwright / CDP permission names to Chromium CDP `Browser.setPermission`
 * `PermissionDescriptor` objects (which use W3C kebab-case names).
 */
export function mapPermissionToCdpDescriptor(permission: string): CdpPermissionDescriptor {
  const mapped = CDP_PERMISSION_DESCRIPTOR_MAP.get(permission);
  if (!mapped) return { name: permission };
  return mapped.sysex !== undefined
    ? { name: mapped.name, sysex: mapped.sysex }
    : { name: mapped.name };
}

export interface LightweightCdpDriverOptions {
  /**
   * HTTP CDP endpoint (e.g. `"http://127.0.0.1:9222"` for Lightpanda or Chrome `--remote-debugging-port`)
   * OR direct WebSocket debugger URL (`"ws://127.0.0.1:9222/devtools/page/..."` or `"/devtools/browser/..."`).
   */
  cdpUrl: string;
  /** Optional base URL used when `launchApp()` receives a relative path. */
  baseUrl?: string;
  /** Engine label reported in `getDeviceInfo()` (e.g. `"lightpanda"` or `"cdp"`). */
  engineLabel?: string;
  /** Record a HAR from Network events for `artifacts.har` and `app.getHAR()`. Default: false. */
  recordHar?: boolean | CdpHarOptions;
  /** Optional viewport dimensions & mobile metrics reported to coordinator (default: 1280×720). */
  viewport?:
    | {
        width: number;
        height: number;
        deviceScaleFactor?: number;
        mobile?: boolean;
        isMobile?: boolean;
        hasTouch?: boolean;
      }
    | undefined;
  /** Device pixel ratio override (default: `viewport.deviceScaleFactor ?? 1`). */
  deviceScaleFactor?: number | undefined;
  /** Emulate mobile device metrics (`isMobile` alias also accepted). */
  mobile?: boolean | undefined;
  /** Playwright-compatible alias for `mobile`. */
  isMobile?: boolean | undefined;
  /** Enable touch event emulation (`Emulation.setTouchEmulationEnabled`). */
  hasTouch?: boolean | undefined;
  /** HTTP Basic/Digest authentication credentials answered via CDP `Fetch.authRequired`. */
  httpCredentials?: HttpCredentials | undefined;
  /** Evaluation timeout in ms (default: 10_000). */
  evaluateTimeout?: number | undefined;
  /** Navigation timeout in ms for `openLink`, `launchApp`, `reload`, `back`, `forward` (default: 30_000). */
  navigationTimeout?: number;
  /**
   * Use isolated CDP browser contexts (`Target.createBrowserContext` + flattened CDP sessions)
   * on a browser-level WebSocket — zero Playwright Node client↔server pipe!
   * Auto-enabled when `cdpUrl` is a `/devtools/browser/` URL or `freshContextPerFlow` is true.
   */
  useBrowserContexts?: boolean;
  /** Pre-warm the next isolated CDP browser context while the current flow runs, and dispose old contexts asynchronously. */
  freshContextPerFlow?: boolean | undefined;
  /**
   * Context isolation mode when `freshContextPerFlow` is enabled:
   * - `"hot-cache"` (default in v0.14+): keeps Chromium's HTTP & V8 bytecode caches warm while
   *   wiping cookies, localStorage, sessionStorage, OPFS, IndexedDB, CacheStorage, and service
   *   workers (~4 ms reset).
   * - `"fresh"`: creates a brand-new `Target.createBrowserContext` per flow (strictest isolation).
   * - `"hydrated"` (opt-in): keeps the live SPA document and JS runtime across flows, clearing
   *   cookies/storage/emulation and running `hydratedResetScript` (or `window.__spanaReset()`).
   */
  contextIsolation?: "fresh" | "hot-cache" | "hydrated";
  /**
   * Optional JS expression evaluated between flows when `contextIsolation: "hydrated"` is active
   * (e.g. `"window.__spanaReset?.()"`). When omitted, calls `window.__spanaReset()` if present.
   */
  hydratedResetScript?: string | undefined;
  /**
   * With `contextIsolation: "fresh"`, fill each pre-created context's own HTTP cache with the
   * cacheable static assets (scripts, styles, fonts, images with `immutable`/`max-age` or a
   * hashed name; never `Set-Cookie`, `private`, `no-store`, `no-cache`, `Vary: Cookie`) that
   * earlier flows loaded, from a throwaway same-site tab closed before the flow starts, so a
   * fresh context does not download the app bundle again on the flow's critical path.
   * Experimental, default: false (`SPANA_FRESH_CACHE_WARM=1` also turns it on). On an idle host
   * fresh is already as fast as hot-cache; on a loaded one this moves the downloads off the
   * flow's critical path but does not remove them, and measured no clear gain (0.27.1 notes).
   */
  freshCacheWarm?: boolean | undefined;
  /** Install persistent `window.__spanaRt` once per document to cut CDP wire payload ~100× (default: true on live sockets). */
  useInjectedRuntime?: boolean;
  /** Navigation wait condition (`"domcontentloaded"`, `"load"`, or `"commit"`). Default: `"domcontentloaded"` in browser-context mode. */
  waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
  /** Collapse CSS transitions & animations to 0.001ms via `Page.addScriptToEvaluateOnNewDocument`. */
  instantAnimations?: boolean | undefined;
  profiling?: boolean;
  /** Abort specified resource types before hitting the network. */
  blockResources?: Array<"image" | "font" | "media" | "stylesheet"> | undefined;
  /** Automatically attach a CDP WebAuthn virtual authenticator (passkey) to every context. */
  virtualAuthenticator?: boolean | VirtualAuthenticatorOptions | undefined;
  /** Optional Playwright-compatible storageState JSON path to preload into contexts. */
  storageState?: string | undefined;
  /** Emulate `prefers-color-scheme`, `prefers-reduced-motion`, `locale`, or `timezoneId` on every context. */
  emulation?: BrowserEmulationOptions | undefined;
  /**
   * Sanitize Chromium's default `HeadlessChrome/` User-Agent token to `Chrome/` when no
   * explicit `emulation.userAgent` (or `--user-agent=` flag) is provided. Default: `true`.
   */
  sanitizeHeadlessUserAgent?: boolean;
  /** Optional JS expression evaluated before fail-fast idle checks (sets `window.__SPANA_APP_READY__`). */
  readyExpression?: string | undefined;
  /** @internal Mark channel permanently closed on `killApp()` (used by `createIsolatedContext`). */
  _markClosedOnKill?: boolean;
  /** Injectable fetch & WebSocket factory for tests. */
  fetchFn?: typeof fetch;
  createWebSocket?: WebSocketFactory;
}

export interface InitialCdpDriverConfig {
  readonly useContexts: boolean;
  readonly effectiveFreshContextPerFlow: boolean;
  readonly httpEndpoint: string;
  readonly initialWsUrl: string | undefined;
  readonly evaluateTimeoutMs: number;
  readonly navigationTimeoutMs: number;
  readonly initialWidth: number;
  readonly initialHeight: number;
  readonly initialDeviceScaleFactor: number;
  readonly initialMobile: boolean;
  readonly initialHasTouch: boolean;
  readonly label: string;
  readonly contextIsolation: "fresh" | "hot-cache" | "hydrated";
  readonly warmList: WarmAssetList | undefined;
  readonly readyInitScript: string | undefined;
  readonly hasExplicitUserAgent: boolean;
  readonly useInjectedRuntime: boolean;
}

interface InitialMobileFlags {
  readonly initialMobile: boolean;
  readonly initialHasTouch: boolean;
}

interface EndpointConfig {
  readonly useContexts: boolean;
  readonly effectiveFreshContextPerFlow: boolean;
  readonly httpEndpoint: string;
  readonly initialWsUrl: string | undefined;
}

interface ViewportDefaults {
  readonly initialWidth: number;
  readonly initialHeight: number;
  readonly initialDeviceScaleFactor: number;
  readonly initialMobile: boolean;
  readonly initialHasTouch: boolean;
}

function resolveInitialMobileFlags(options: LightweightCdpDriverOptions): InitialMobileFlags {
  const initialMobile =
    options.isMobile ??
    options.mobile ??
    options.viewport?.isMobile ??
    options.viewport?.mobile ??
    false;
  const initialHasTouch = options.hasTouch ?? options.viewport?.hasTouch ?? initialMobile;
  return { initialMobile, initialHasTouch };
}

function resolveWarmAssetList(
  options: LightweightCdpDriverOptions,
  useContexts: boolean,
  effectiveFreshContextPerFlow: boolean,
  contextIsolation: "fresh" | "hot-cache" | "hydrated",
): WarmAssetList | undefined {
  if (!useContexts || !effectiveFreshContextPerFlow || contextIsolation !== "fresh") {
    return undefined;
  }
  const enabled = options.freshCacheWarm ?? process.env["SPANA_FRESH_CACHE_WARM"] === "1";
  return enabled ? new WarmAssetList() : undefined;
}

function resolveEndpointConfig(options: LightweightCdpDriverOptions): EndpointConfig {
  const isBrowserWs = options.cdpUrl.includes("/devtools/browser/");
  const useContexts =
    Boolean(options.useBrowserContexts) ||
    Boolean(options.freshContextPerFlow) ||
    options.contextIsolation !== undefined ||
    isBrowserWs;
  const effectiveFreshContextPerFlow =
    options.freshContextPerFlow ?? options.contextIsolation !== undefined;
  const isWs = options.cdpUrl.startsWith("ws://") || options.cdpUrl.startsWith("wss://");
  const httpEndpoint = isWs
    ? options.cdpUrl.replace(/^ws(s?):\/\//, "http$1://").replace(/\/devtools\/.*$/, "")
    : options.cdpUrl.replace(/\/+$/, "");
  return {
    useContexts,
    effectiveFreshContextPerFlow,
    httpEndpoint,
    initialWsUrl: isWs ? options.cdpUrl : undefined,
  };
}

function resolveViewportDefaults(options: LightweightCdpDriverOptions): ViewportDefaults {
  const { initialMobile, initialHasTouch } = resolveInitialMobileFlags(options);
  return {
    initialWidth: options.viewport?.width ?? 1280,
    initialHeight: options.viewport?.height ?? 720,
    initialDeviceScaleFactor: options.deviceScaleFactor ?? options.viewport?.deviceScaleFactor ?? 1,
    initialMobile,
    initialHasTouch,
  };
}

export function resolveInitialDriverConfig(
  options: LightweightCdpDriverOptions,
): InitialCdpDriverConfig {
  const endpoint = resolveEndpointConfig(options);
  const viewport = resolveViewportDefaults(options);
  const contextIsolation = options.contextIsolation ?? "hot-cache";
  return {
    ...endpoint,
    ...viewport,
    evaluateTimeoutMs: options.evaluateTimeout ?? 10_000,
    navigationTimeoutMs: options.navigationTimeout ?? 30_000,
    label: options.engineLabel ?? "cdp",
    contextIsolation,
    warmList: resolveWarmAssetList(
      options,
      endpoint.useContexts,
      endpoint.effectiveFreshContextPerFlow,
      contextIsolation,
    ),
    readyInitScript: options.readyExpression
      ? `(() => { window.__SPANA_APP_READY__ = () => { try { return Boolean(${options.readyExpression}); } catch { return false; } }; })();`
      : undefined,
    hasExplicitUserAgent: Boolean(
      options.emulation?.userAgent || options.sanitizeHeadlessUserAgent === false,
    ),
    useInjectedRuntime: options.useInjectedRuntime ?? !options.createWebSocket,
  };
}

interface GlobTokenStep {
  readonly token: string;
  readonly nextIndex: number;
}

function consumeGlobToken(glob: string, index: number): GlobTokenStep {
  const c = glob[index] ?? "";
  if (c !== "*") {
    return {
      token: /[.+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c,
      nextIndex: index + 1,
    };
  }
  if (glob[index + 1] !== "*") {
    return { token: "[^/]*", nextIndex: index + 1 };
  }
  let end = index + 1;
  while (glob[end + 1] === "*") end++;
  return { token: ".*", nextIndex: end + 1 };
}

/**
 * A URL glob as a RegExp source: `**` spans path segments, `*` stays within one, everything else is
 * literal. (The old chained replace turned the `.*` from `**` into `.[^/]*`, so `**` matched one
 * segment only.) Unanchored, as spana's string matchers always were.
 */
function urlGlobToRegexSource(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const step = consumeGlobToken(glob, i);
    out += step.token;
    i = step.nextIndex;
  }
  return out;
}

const URL_GLOB_REGEX_CACHE_MAX = 512;
const urlGlobRegexCache = new Map<string, RegExp>();

function getCachedUrlGlobRegex(pattern: string): RegExp {
  let re = urlGlobRegexCache.get(pattern);
  if (!re) {
    re = new RegExp(urlGlobToRegexSource(pattern));
    if (urlGlobRegexCache.size >= URL_GLOB_REGEX_CACHE_MAX) {
      urlGlobRegexCache.clear();
    }
    urlGlobRegexCache.set(pattern, re);
  }
  return re;
}

/**
 * Convert a string route matcher into a sound superset CDP Fetch.RequestPattern urlPattern
 * so Chromium only pauses requests that could match, instead of pausing every asset on the page.
 */
export function stringMatcherToCdpUrlPattern(matcher: string): string {
  // Collapse `**` to `*` (CDP urlPattern treats `*` as matching across `/`) and escape literal `?`.
  let p = matcher.replaceAll(/\*\*+/g, "*").replaceAll("?", "\\?");
  const hasSchemePrefix = /^(?:https?:\/\/|file:|data:|blob:|\*)/i.test(p);
  if (!hasSchemePrefix) p = `*${p}`;
  if (!p.endsWith("*")) p = `${p}*`;
  return p;
}

export function matchUrl(matcher: BrowserRouteMatcher, url: string): boolean {
  if (Predicate.isRegExp(matcher)) {
    const previousLastIndex = matcher.lastIndex;
    matcher.lastIndex = 0;
    const matched = matcher.test(url);
    matcher.lastIndex = previousLastIndex;
    return matched;
  }
  if (matcher.includes("*")) return getCachedUrlGlobRegex(matcher).test(url);
  return url.includes(matcher);
}

interface CdpSpecialKeySpec {
  readonly key?: string;
  readonly code: string;
  readonly keyCode: number;
  readonly text?: string;
}

const CDP_SPECIAL_KEYS = new Map<string, CdpSpecialKeySpec>([
  ["Enter", { code: "Enter", keyCode: 13, text: "\r" }],
  ["Backspace", { code: "Backspace", keyCode: 8 }],
  ["Tab", { code: "Tab", keyCode: 9 }],
  ["Escape", { code: "Escape", keyCode: 27 }],
  ["Delete", { code: "Delete", keyCode: 46 }],
  ["Insert", { code: "Insert", keyCode: 45 }],
  ["CapsLock", { code: "CapsLock", keyCode: 20 }],
  ["NumLock", { code: "NumLock", keyCode: 144 }],
  ["ScrollLock", { code: "ScrollLock", keyCode: 145 }],
  ["PrintScreen", { code: "PrintScreen", keyCode: 44 }],
  ["Pause", { code: "Pause", keyCode: 19 }],
  ["ArrowLeft", { code: "ArrowLeft", keyCode: 37 }],
  ["ArrowUp", { code: "ArrowUp", keyCode: 38 }],
  ["ArrowRight", { code: "ArrowRight", keyCode: 39 }],
  ["ArrowDown", { code: "ArrowDown", keyCode: 40 }],
  ["Home", { code: "Home", keyCode: 36 }],
  ["End", { code: "End", keyCode: 35 }],
  ["PageUp", { code: "PageUp", keyCode: 33 }],
  ["PageDown", { code: "PageDown", keyCode: 34 }],
  ["Space", { key: " ", code: "Space", keyCode: 32, text: " " }],
  [" ", { key: " ", code: "Space", keyCode: 32, text: " " }],
  ["F1", { code: "F1", keyCode: 112 }],
  ["F2", { code: "F2", keyCode: 113 }],
  ["F3", { code: "F3", keyCode: 114 }],
  ["F4", { code: "F4", keyCode: 115 }],
  ["F5", { code: "F5", keyCode: 116 }],
  ["F6", { code: "F6", keyCode: 117 }],
  ["F7", { code: "F7", keyCode: 118 }],
  ["F8", { code: "F8", keyCode: 119 }],
  ["F9", { code: "F9", keyCode: 120 }],
  ["F10", { code: "F10", keyCode: 121 }],
  ["F11", { code: "F11", keyCode: 122 }],
  ["F12", { code: "F12", keyCode: 123 }],
  ["Control", { key: "Control", code: "ControlLeft", keyCode: 17 }],
  ["Shift", { key: "Shift", code: "ShiftLeft", keyCode: 16 }],
  ["Alt", { key: "Alt", code: "AltLeft", keyCode: 18 }],
  ["Meta", { key: "Meta", code: "MetaLeft", keyCode: 91 }],
  ["Backquote", { key: "`", code: "Backquote", keyCode: 192, text: "`" }],
  ["Minus", { key: "-", code: "Minus", keyCode: 189, text: "-" }],
  ["Equal", { key: "=", code: "Equal", keyCode: 187, text: "=" }],
  ["BracketLeft", { key: "[", code: "BracketLeft", keyCode: 219, text: "[" }],
  ["BracketRight", { key: "]", code: "BracketRight", keyCode: 221, text: "]" }],
  ["Backslash", { key: "\\", code: "Backslash", keyCode: 220, text: "\\" }],
  ["Semicolon", { key: ";", code: "Semicolon", keyCode: 186, text: ";" }],
  ["Quote", { key: "'", code: "Quote", keyCode: 222, text: "'" }],
  ["Comma", { key: ",", code: "Comma", keyCode: 188, text: "," }],
  ["Period", { key: ".", code: "Period", keyCode: 190, text: "." }],
  ["Slash", { key: "/", code: "Slash", keyCode: 191, text: "/" }],
]);

interface SingleCharCode {
  readonly code: string;
  readonly keyCode: number;
}

const CDP_PUNCTUATION_CHAR_MAP = new Map<string, SingleCharCode>([
  ["!", { code: "Digit1", keyCode: 49 }],
  ["@", { code: "Digit2", keyCode: 50 }],
  ["#", { code: "Digit3", keyCode: 51 }],
  ["$", { code: "Digit4", keyCode: 52 }],
  ["%", { code: "Digit5", keyCode: 53 }],
  ["^", { code: "Digit6", keyCode: 54 }],
  ["&", { code: "Digit7", keyCode: 55 }],
  ["*", { code: "Digit8", keyCode: 56 }],
  ["(", { code: "Digit9", keyCode: 57 }],
  [")", { code: "Digit0", keyCode: 48 }],
  ["`", { code: "Backquote", keyCode: 192 }],
  ["~", { code: "Backquote", keyCode: 192 }],
  ["-", { code: "Minus", keyCode: 189 }],
  ["_", { code: "Minus", keyCode: 189 }],
  ["=", { code: "Equal", keyCode: 187 }],
  ["+", { code: "Equal", keyCode: 187 }],
  ["[", { code: "BracketLeft", keyCode: 219 }],
  ["{", { code: "BracketLeft", keyCode: 219 }],
  ["]", { code: "BracketRight", keyCode: 221 }],
  ["}", { code: "BracketRight", keyCode: 221 }],
  ["\\", { code: "Backslash", keyCode: 220 }],
  ["|", { code: "Backslash", keyCode: 220 }],
  [";", { code: "Semicolon", keyCode: 186 }],
  [":", { code: "Semicolon", keyCode: 186 }],
  ["'", { code: "Quote", keyCode: 222 }],
  ['"', { code: "Quote", keyCode: 222 }],
  [",", { code: "Comma", keyCode: 188 }],
  ["<", { code: "Comma", keyCode: 188 }],
  [".", { code: "Period", keyCode: 190 }],
  [">", { code: "Period", keyCode: 190 }],
  ["/", { code: "Slash", keyCode: 191 }],
  ["?", { code: "Slash", keyCode: 191 }],
]);

/** US-layout Shift pairs for the unshifted punctuation and digit keys. */
const CDP_SHIFTED_CHAR = new Map<string, string>([
  ["1", "!"],
  ["2", "@"],
  ["3", "#"],
  ["4", "$"],
  ["5", "%"],
  ["6", "^"],
  ["7", "&"],
  ["8", "*"],
  ["9", "("],
  ["0", ")"],
  ["`", "~"],
  ["-", "_"],
  ["=", "+"],
  ["[", "{"],
  ["]", "}"],
  ["\\", "|"],
  [";", ":"],
  ["'", '"'],
  [",", "<"],
  [".", ">"],
  ["/", "?"],
]);

/** Playwright's code names for the punctuation keys (`press("Comma")`). */
const CDP_CODE_TO_CHAR = new Map<string, string>([
  ["Backquote", "`"],
  ["Minus", "-"],
  ["Equal", "="],
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Backslash", "\\"],
  ["Semicolon", ";"],
  ["Quote", "'"],
  ["Comma", ","],
  ["Period", "."],
  ["Slash", "/"],
]);

const MODIFIER_BIT_MAP = new Map<string, number>([
  ["alt", 1],
  ["option", 1],
  ["control", 2],
  ["ctrl", 2],
  ["meta", 4],
  ["cmd", 4],
  ["command", 4],
  ["shift", 8],
]);

const EDITING_COMMAND_MAP = new Map<string, string>([
  ["a", "selectAll"],
  ["c", "copy"],
  ["v", "paste"],
  ["x", "cut"],
  ["z", "undo"],
]);

export function modifierBitForName(name: string): number {
  const lower = name.toLowerCase();
  if (lower === "controlormeta") return process.platform === "darwin" ? 4 : 2;
  return MODIFIER_BIT_MAP.get(lower) ?? 0;
}

export interface CdpKeyDescriptor {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  commands?: string[];
}

interface SplitKeyComboResult {
  readonly baseKey: string;
  readonly modifiers: number;
}

function splitKeyCombo(rawKey: string, extraModifiers: number): SplitKeyComboResult {
  // "Control++" / "Shift++" press "+" itself (Playwright): a trailing "+" after a "+" is the key.
  const plusKey = rawKey.length > 1 && rawKey.endsWith("++");
  const parts = (plusKey ? rawKey.slice(0, -2) : rawKey).split("+");
  if (plusKey) parts.push("+");
  let modifiers = extraModifiers;
  if (parts.length <= 1) return { baseKey: rawKey, modifiers };
  const baseKey = parts[parts.length - 1] ?? rawKey;
  for (let i = 0; i < parts.length - 1; i++) {
    modifiers |= modifierBitForName(parts[i] ?? "");
  }
  return { baseKey, modifiers };
}

function normalizeKeyBase(rawBase: string, modifiers: number): string {
  let baseKey =
    rawBase.toLowerCase() === "controlormeta"
      ? process.platform === "darwin"
        ? "Meta"
        : "Control"
      : rawBase;

  const keyCodeMatch = /^Key([A-Z])$/.exec(baseKey);
  if (keyCodeMatch?.[1]) {
    baseKey = (modifiers & 8) !== 0 ? keyCodeMatch[1] : keyCodeMatch[1].toLowerCase();
  }
  const digitCodeMatch = /^Digit([0-9])$/.exec(baseKey);
  if (digitCodeMatch?.[1]) {
    baseKey = digitCodeMatch[1];
  }

  // A held Shift types the shifted character (US layout), as Playwright's keyboard does:
  // "Shift+a" → "A", "Shift+1" → "!", "Shift+Comma" → "<".
  const mapped = CDP_CODE_TO_CHAR.get(baseKey) ?? baseKey;
  if ((modifiers & 8) === 0) return mapped;
  if (/^[a-z]$/.test(mapped)) return mapped.toUpperCase();
  return CDP_SHIFTED_CHAR.get(mapped) ?? mapped;
}

function resolveSingleCharCode(baseKey: string): SingleCharCode {
  const upper = baseKey.toUpperCase();
  const charCode = upper.charCodeAt(0);
  if (charCode >= 65 && charCode <= 90) return { code: `Key${upper}`, keyCode: charCode };
  if (charCode >= 48 && charCode <= 57) return { code: `Digit${baseKey}`, keyCode: charCode };
  const punct = CDP_PUNCTUATION_CHAR_MAP.get(baseKey);
  return { code: punct?.code ?? "", keyCode: punct?.keyCode ?? 0 };
}

function buildSingleCharKeyDescriptor(baseKey: string, modifiers: number): CdpKeyDescriptor {
  const { code, keyCode } = resolveSingleCharCode(baseKey);
  const editCmd =
    (modifiers & (2 | 4)) !== 0 ? EDITING_COMMAND_MAP.get(baseKey.toLowerCase()) : undefined;
  return {
    key: baseKey,
    code,
    windowsVirtualKeyCode: keyCode,
    modifiers,
    ...whenObj(modifiers === 0 || modifiers === 8, { text: baseKey }),
    ...whenObj(editCmd !== undefined, { commands: editCmd ? [editCmd] : [] }),
  };
}

export function parseCdpKeyDescriptor(rawKey: string, extraModifiers = 0): CdpKeyDescriptor {
  const split = splitKeyCombo(rawKey, extraModifiers);
  const baseKey = normalizeKeyBase(split.baseKey, split.modifiers);
  const modifiers = split.modifiers;

  const special = CDP_SPECIAL_KEYS.get(baseKey);
  if (special) {
    const emitText =
      special.text && (modifiers === 0 || modifiers === 8 || baseKey === "Enter")
        ? special.text
        : undefined;
    return {
      key: special.key ?? baseKey,
      code: special.code,
      windowsVirtualKeyCode: special.keyCode,
      modifiers,
      ...ifTruthy(emitText, (val) => ({ text: val })),
    };
  }

  if (baseKey.length === 1) {
    return buildSingleCharKeyDescriptor(baseKey, modifiers);
  }

  return {
    key: baseKey,
    code: baseKey,
    windowsVirtualKeyCode: 0,
    modifiers,
  };
}

function headerValueToString(v: CdpJsonValue): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v === null || v === undefined) return "";
  return JSON.stringify(v);
}

export function normalizeCdpHeaders(raw: CdpJsonValue): HeaderMap {
  const headers: HeaderMap = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return headers;
  for (const [k, v] of Object.entries(raw)) {
    headers[k.toLowerCase()] = headerValueToString(v);
  }
  return headers;
}

export function parseHttpOrigin(url: CdpJsonValue): string | undefined {
  if (typeof url !== "string" || url.length === 0) return undefined;
  const parsed = URL.parse(url);
  if (!parsed) return undefined;
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
}

const JsonFromString = Schema.fromJsonString(Schema.Json);

export function parseJsonOrNull(text: string | null): Schema.Json | null {
  if (!text) return null;
  return Option.getOrNull(Schema.decodeOption(JsonFromString)(text));
}

export function buildAcceptLanguage(locale: string | undefined): string | undefined {
  if (!locale) return undefined;
  return locale.includes("-") ? `${locale},${locale.split("-")[0]};q=0.9` : locale;
}

export function normalizeMediaFeatureValue(value: string | undefined): string {
  return value && value !== "no-preference" ? value : "";
}

export function buildEmulationMediaFeatures(
  emulation: BrowserEmulationOptions,
): Array<{ name: string; value: string }> {
  const features: Array<{ name: string; value: string }> = [];
  if (emulation.colorScheme !== undefined) {
    features.push({
      name: "prefers-color-scheme",
      value: normalizeMediaFeatureValue(emulation.colorScheme),
    });
  }
  if (emulation.reducedMotion !== undefined) {
    features.push({
      name: "prefers-reduced-motion",
      value: normalizeMediaFeatureValue(emulation.reducedMotion),
    });
  }
  return features;
}

export function buildCorsPreflightHeaders(
  headers: Record<string, string>,
): Array<{ name: string; value: string }> {
  const reqOrigin = headers["origin"];
  const allowOrigin = reqOrigin && reqOrigin !== "null" ? reqOrigin : "*";
  const reqMethod =
    headers["access-control-request-method"] || "GET, POST, PUT, PATCH, DELETE, OPTIONS";
  const reqHdrs = headers["access-control-request-headers"] || "*";
  return [
    { name: "Access-Control-Allow-Origin", value: allowOrigin },
    {
      name: "Access-Control-Allow-Methods",
      value: `${reqMethod}, GET, POST, PUT, PATCH, DELETE, OPTIONS`,
    },
    { name: "Access-Control-Allow-Headers", value: reqHdrs },
    ...whenItems(allowOrigin !== "*", [
      { name: "Access-Control-Allow-Credentials", value: "true" },
    ]),
  ];
}

export function buildFulfillRequestHeaders(
  resp: BrowserMockResponse,
): Array<{ name: string; value: string }> {
  const headersObj: HeaderMap = { ...resp.headers };
  const hasContentType = Object.keys(headersObj).some((k) => k.toLowerCase() === "content-type");
  if (!hasContentType) {
    if (resp.contentType) {
      headersObj["content-type"] = resp.contentType;
    } else if (resp.json !== undefined) {
      headersObj["content-type"] = "application/json";
    }
  }
  return Object.entries(headersObj).map(([name, value]) => ({ name, value }));
}

export function parseFetchResponseHeaders(
  rawRespHeaders: ReadonlyArray<{ readonly name?: string; readonly value?: string }> | undefined,
): HeaderMap {
  const outHeaders: HeaderMap = {};
  if (!rawRespHeaders) return outHeaders;
  for (const h of rawRespHeaders) {
    const name = h.name;
    const value = h.value;
    if (name === undefined || value === undefined) continue;
    const key = name.toLowerCase();
    const existing = outHeaders[key];
    outHeaders[key] =
      existing === undefined ? value : `${existing}${key === "set-cookie" ? "\n" : ", "}${value}`;
  }
  return outHeaders;
}

const MOUSE_BUTTON_MASK = new Map<string, number>([
  ["left", 1],
  ["right", 2],
  ["middle", 4],
]);

function resolveMouseButtonMask(button: string): number {
  return MOUSE_BUTTON_MASK.get(button) ?? 4;
}

export function resolveActiveMouseButton(
  pressedButtons: number,
): "left" | "right" | "middle" | "none" {
  if (pressedButtons & 1) return "left";
  if (pressedButtons & 2) return "right";
  if (pressedButtons & 4) return "middle";
  return "none";
}

interface ResolvedMouseInputArgs {
  readonly targetX: number;
  readonly targetY: number;
  readonly button: "left" | "right" | "middle";
  readonly mask: number;
  readonly hasExplicitCoords: boolean;
}

export function resolveMouseInputArgs(
  x: number | { button?: "left" | "right" | "middle" } | undefined,
  y: number | undefined,
  opts: { button?: "left" | "right" | "middle" } | undefined,
  lastMouseX: number,
  lastMouseY: number,
): ResolvedMouseInputArgs {
  const resolvedOpts = typeof x === "object" ? x : opts;
  const targetX = typeof x === "number" && Number.isFinite(x) ? x : lastMouseX;
  const targetY = typeof y === "number" && Number.isFinite(y) ? y : lastMouseY;
  const button = resolvedOpts?.button ?? "left";
  return {
    targetX,
    targetY,
    button,
    mask: resolveMouseButtonMask(button),
    hasExplicitCoords:
      typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y),
  };
}

export function isDirectNavigationUrl(rawUrl: string): boolean {
  return (
    rawUrl === "about:blank" ||
    rawUrl.startsWith("http://") ||
    rawUrl.startsWith("https://") ||
    rawUrl.startsWith("data:") ||
    rawUrl.startsWith("file:")
  );
}

export function resolveAgainstBaseUrl(rawUrl: string, baseUrl: string): string {
  try {
    return new URL(rawUrl, baseUrl).toString();
  } catch {
    return `${baseUrl.replace(/\/$/, "")}/${rawUrl.replace(/^\//, "")}`;
  }
}

const WARM_RESOURCE_TYPES: ReadonlySet<unknown> = new Set<WarmResourceType>([
  "Script",
  "Stylesheet",
  "Font",
  "Image",
]);

export function isWarmResourceType(type: unknown): type is WarmResourceType {
  return WARM_RESOURCE_TYPES.has(type);
}
