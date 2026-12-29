import { Context, type Effect } from "effect";
import type { DriverError } from "../errors.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import type { Selector } from "../schemas/selector.js";
import type { BatchRunResponse, BatchStepOp, DomChannel } from "../channels/dom-channel.js";
import type {
  BatteryOptions,
  BiometricOptions,
  Geolocation,
  HardwareKey,
  Orientation,
  PermissionOptions,
  PushPayload,
  StatusBarOptions,
} from "./device-controls.js";
import type { WasmMetrics, WasmTrap } from "./wasm-utils.js";

export type RawHierarchy = string; // Raw XML (Android/iOS) or JSON (web) — parsed by platform-specific parsers

/**
 * Per-launch device state overrides (language/locale/timeZone) applied at app
 * launch time. Maps to the `appium:language` / `appium:locale` /
 * `appium:timeZone` capabilities on Appium providers; used to drive Expo /
 * React Native localization for the duration of a flow.
 */
export interface DeviceStateConfig {
  language?: string;
  locale?: string | undefined;
  timeZone?: string;
}

type CdpProtocolValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly CdpProtocolValue[]
  | CdpProtocolObject;

interface CdpProtocolObject {
  [key: string]: CdpProtocolValue;
}

export interface LaunchOptions<R extends string = string> {
  clearState?: boolean;
  clearKeychain?: boolean;
  /** Native deep link URL (e.g. `spana://playground`). `R` lets projects type it. */
  deepLink?: R;
  launchArguments?: Record<string, unknown>;
  deviceState?: DeviceStateConfig;
}

export type BrowserRouteMatcher = string | RegExp;

export interface BrowserMockResponse {
  status?: number;
  body?: string;
  /** Binary body, base64-encoded (instead of `body`). */
  bodyBase64?: string;
  json?: unknown;
  headers?: Record<string, string>;
  contentType?: string;
}

/** Parsed JSON request body, or `null` when the body is absent or not valid JSON. */
type BrowserPostDataJson<T> = T | null;

export interface BrowserRequestInfo {
  url: string;
  method: string;
  headers: Record<string, string>;
  resourceType?: string;
  postData(): string | null;
  postDataJSON<T = unknown>(): BrowserPostDataJson<T>;
}

export interface CaptureMetrics {
  x: number;
  y: number;
  width: number;
}

export interface BrowserRoute {
  request(): BrowserRequestInfo;
  continue(overrides?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    postData?: string;
  }): Promise<void>;
  /** Pass request handling to the next matching registered route handler (or continue to network if none). */
  fallback(overrides?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    postData?: string;
  }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fulfill(response: BrowserMockResponse): Promise<void>;
  fetch(overrides?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    postData?: string;
  }): Promise<BrowserResponseInfo>;
}

export type BrowserRouteHandler = (route: BrowserRoute) => void | Promise<void>;

export interface UploadFilePayload {
  name: string;
  mimeType: string;
  buffer: Buffer | Uint8Array;
}

export type UploadFileInput = string | string[] | UploadFilePayload | UploadFilePayload[];

export type NetworkProfile = "wifi" | "4g" | "3g" | "2g" | "edge" | "offline";

export interface NetworkConditions {
  profile?: NetworkProfile;
  offline?: boolean;
  latencyMs?: number;
  downloadThroughputKbps?: number;
  uploadThroughputKbps?: number;
}

/** @deprecated Use `NetworkConditions` instead. */
export type BrowserNetworkConditions = NetworkConditions;

interface BrowserConsoleLogLocation {
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

export interface BrowserConsoleLog {
  type: string;
  text: string;
  location?: BrowserConsoleLogLocation;
  /** Number of arguments passed to the original console call when the driver can observe it. */
  argumentCount?: number;
  /** Node wall clock when the log arrived (the page's `Date` may be faked by `clock.install`). */
  timestampMs?: number;
}

/** A live view of the retained diagnostics emitted after watch() was called. */
export interface BrowserLogWatch {
  getConsoleLogs(): BrowserConsoleLog[];
  getJSErrors(): BrowserJSError[];
}

export interface BrowserJSError {
  name?: string;
  message: string;
  stack?: string;
}

export interface BrowserHARHeader {
  name: string;
  value: string;
}

/** HAR 1.2 cookie. */
export interface BrowserHARCookie {
  name: string;
  value: string;
  path?: string;
  domain?: string;
  expires?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

export interface BrowserHAREntry {
  pageref: string;
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    headers: BrowserHARHeader[];
    cookies?: BrowserHARCookie[];
    queryString: BrowserHARHeader[];
    headersSize: number;
    bodySize: number;
    postData?: {
      mimeType: string;
      text?: string;
    };
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    headers: BrowserHARHeader[];
    cookies?: BrowserHARCookie[];
    redirectURL: string;
    headersSize: number;
    bodySize: number;
    content: {
      size: number;
      mimeType: string;
      /** Response body (Direct CDP with `content: "embed"`); base64 when `encoding` says so. */
      text?: string;
      encoding?: "base64";
      comment?: string;
    };
  };
  cache: Record<string, never>;
  timings: {
    blocked: number;
    dns: number;
    connect: number;
    ssl: number;
    send: number;
    wait: number;
    receive: number;
  };
  serverIPAddress?: string;
  _resourceType?: string;
  _failureText?: string;
}

export interface BrowserHARPage {
  id: string;
  title: string;
  startedDateTime: string;
  pageTimings: {
    onContentLoad: number;
    onLoad: number;
  };
}

export interface BrowserHAR {
  log: {
    version: "1.2";
    creator: {
      name: "spana";
      version: string;
    };
    browser: {
      name: string;
    };
    pages: BrowserHARPage[];
    entries: BrowserHAREntry[];
  };
}

export type TouchAction =
  | { type: "move"; x: number; y: number; duration?: number }
  | { type: "down" }
  | { type: "up" }
  | { type: "pause"; duration: number };

export interface TouchSequence {
  id: number;
  actions: TouchAction[];
}

export interface VirtualAuthenticatorOptions {
  /** WebAuthn protocol. Default: "ctap2". */
  protocol?: "ctap2" | "u2f";
  /** Authenticator transport. Default: "internal" (platform passkey). */
  transport?: "usb" | "nfc" | "ble" | "cable" | "internal";
  /** Support discoverable resident keys (passkeys). Default: true. */
  hasResidentKey?: boolean;
  /** Support user verification (Touch ID / Face ID / PIN). Default: true. */
  hasUserVerification?: boolean;
  /** Automatically pass user verification. Default: true. */
  isUserVerified?: boolean;
  /** Automatically simulate user presence on prompts. Default: true. */
  automaticPresenceSimulation?: boolean;
}

export interface VirtualCredential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  /** Base64-encoded PKCS#8 EC/RSA private key returned by CDP `WebAuthn.getCredentials`. */
  privateKey?: string;
  userHandle?: string;
  userName?: string;
  signCount: number;
}

export interface VirtualCredentialInput {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  /** Base64-encoded PKCS#8 private key (as returned by `getVirtualCredentials()`). */
  privateKey: string;
  userHandle?: string;
  userName?: string;
  signCount?: number;
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  url?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface BrowserResponseInfo {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  method?: string;
  body?: () => Promise<string>;
  json?: <T = unknown>() => Promise<T>;
  /** The body's bytes, unchanged (binary-safe). */
  bodyBytes?: () => Promise<Uint8Array>;
}

/** Raw Chrome DevTools Protocol session handle (available on both Direct CDP and Chromium Playwright engines). */
export interface CdpSessionHandle {
  /** Send any CDP command (e.g. `WebAuthn.addCredential`, `Network.setExtraHTTPHeaders`). */
  send<T = CdpProtocolObject>(method: string, params?: CdpProtocolObject): Promise<T>;
  /** Subscribe to a CDP event. Returns an unsubscribe function. */
  on(event: string, listener: (params: object) => void): () => void;
  /** Target session ID when attached to a flat CDP target session. */
  readonly sessionId?: string | undefined;
  /** Browser context ID when running in an isolated CDP Target.createBrowserContext. */
  readonly browserContextId?: string | undefined;
}

export interface BrowserDialogInfo {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultValue?: string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

export type BrowserDialogHandler = (dialog: BrowserDialogInfo) => void | Promise<void>;

export interface BrowserEmulationOptions {
  colorScheme?: "light" | "dark" | "no-preference" | undefined;
  reducedMotion?: "reduce" | "no-preference" | undefined;
  locale?: string | undefined;
  timezoneId?: string | undefined;
  userAgent?: string | undefined;
}

export interface HttpCredentials {
  username: string;
  password: string;
}

export interface BrowserDownloadInfo {
  suggestedFilename: string;
  path: string;
  url?: string;
  text(): Promise<string>;
  bytes(): Promise<Uint8Array>;
  saveAs(destPath: string): Promise<void>;
}

export interface RawDriverService<_T extends string = string, R extends string = string> {
  // Flow lifecycle
  readonly beginFlow?: (flowName: string) => Effect.Effect<void, DriverError>;
  readonly getDriverLogs?: (() => Effect.Effect<string[], DriverError>) | undefined;

  // Hierarchy
  readonly dumpHierarchy: Effect.Effect<RawHierarchy, DriverError>;
  /**
   * Optional single-round-trip native element lookup (e.g. WDA predicate find
   * with inline attributes). Returns:
   * - `Element` when matched
   * - `null` when the fast path ran and definitively found no match
   * - `undefined` when this selector isn't supported by the fast path (fall back to `dumpHierarchy`)
   */
  readonly findNativeElement?: (
    selector: Selector,
  ) => Effect.Effect<Element | null | undefined, DriverError>;

  // Coordinate-level actions
  readonly tapAtCoordinate: (x: number, y: number) => Effect.Effect<void, DriverError>;
  readonly doubleTapAtCoordinate: (x: number, y: number) => Effect.Effect<void, DriverError>;
  readonly longPressAtCoordinate: (
    x: number,
    y: number,
    duration: number,
  ) => Effect.Effect<void, DriverError>;
  readonly swipe: (
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    duration: number,
  ) => Effect.Effect<void, DriverError>;

  // Multi-touch gestures (mobile only)
  readonly pinch?:
    | ((
        cx: number,
        cy: number,
        scale: number,
        duration: number,
      ) => Effect.Effect<void, DriverError>)
    | undefined;
  readonly zoom?:
    | ((
        cx: number,
        cy: number,
        scale: number,
        duration: number,
      ) => Effect.Effect<void, DriverError>)
    | undefined;
  readonly multiTouch?:
    | ((sequences: TouchSequence[]) => Effect.Effect<void, DriverError>)
    | undefined;

  // Text input & keyboard / pointer primitives
  readonly inputText: (text: string) => Effect.Effect<void, DriverError>;
  /** Replace the focused native input's text in one driver call (e.g. UiAutomator2 `POST /keys` with `replace: true`). */
  readonly replaceFocusedText?: (text: string) => Effect.Effect<void, DriverError>;
  readonly typeText?: (text: string, opts?: { delay?: number }) => Effect.Effect<void, DriverError>;
  readonly pressKey: (key: string) => Effect.Effect<void, DriverError>;
  readonly keyDown?: (key: string) => Effect.Effect<void, DriverError>;
  readonly keyUp?: (key: string) => Effect.Effect<void, DriverError>;
  readonly mouseDown?: (
    x?: number | { button?: "left" | "right" | "middle" },
    y?: number,
    opts?: { button?: "left" | "right" | "middle" },
  ) => Effect.Effect<void, DriverError>;
  readonly mouseUp?: (
    x?: number | { button?: "left" | "right" | "middle" },
    y?: number,
    opts?: { button?: "left" | "right" | "middle" },
  ) => Effect.Effect<void, DriverError>;
  readonly mouseWheel?: (
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
  ) => Effect.Effect<void, DriverError>;
  readonly hideKeyboard: Effect.Effect<void, DriverError>;
  /** Whether the virtual keyboard is currently shown, when the driver can observe it. */
  readonly isKeyboardShown?: Effect.Effect<boolean, DriverError>;
  readonly waitForNativeIdle?: (timeoutMs?: number) => Effect.Effect<void, DriverError>;
  /** Scroll a container natively until `selector` is fully visible (e.g. O-negative `reach`). */
  readonly scrollToElement?: (
    selector: Selector,
    timeoutMs?: number,
  ) => Effect.Effect<boolean, DriverError>;
  /** Fast compositor/window frame capture for every-step filmstrips. */
  readonly takeFastFrame?: (opts?: {
    format?: "jpeg" | "png";
    quality?: number;
  }) => Effect.Effect<Uint8Array, DriverError>;
  /** Start background compositor screencast ring-buffer capture (zero RTT per step). */
  readonly startFastScreencast?: (opts?: {
    format?: "jpeg" | "png";
    quality?: number;
  }) => Effect.Effect<void, DriverError>;
  /** Grab the most recent frame from the in-memory screencast ring buffer (non-blocking). */
  readonly getLatestFastFrame?: () => {
    bytes: Uint8Array;
    seq: number;
    timestampMs: number;
  } | null;
  /** Stop background compositor screencast ring-buffer capture. */
  readonly stopFastScreencast?: (() => Effect.Effect<void, DriverError>) | undefined;
  /** Execute a compiled batch of actions/assertions in 1 round-trip inside the driver/app. */
  readonly runBatch?:
    | ((
        ops: readonly BatchStepOp[],
        defaultTimeoutMs?: number,
      ) => Effect.Effect<BatchRunResponse, DriverError>)
    | undefined;
  /** Toggle OS/app accessibility sight modes (e.g. O-negative `sight`: high contrast, bold text). */
  readonly setAccessibilitySight?: (opts: {
    contrast?: boolean | undefined;
    bold?: boolean;
  }) => Effect.Effect<void, DriverError>;
  /** Begin native frame/timing telemetry capture (e.g. O-negative `pictures` warmup). */
  readonly startNativeFrameProfile?: (() => Effect.Effect<void, DriverError>) | undefined;
  /** Read native frame/timing telemetry (e.g. O-negative `pictures`). */
  readonly getNativeFrameProfile?: (() => Effect.Effect<unknown, DriverError>) | undefined;
  readonly getWasmMetrics?: (() => Effect.Effect<WasmMetrics, DriverError>) | undefined;
  readonly getWasmTraps?: (() => Effect.Effect<WasmTrap[], DriverError>) | undefined;

  // Queries
  readonly takeScreenshot: Effect.Effect<Uint8Array, DriverError>;
  /** Lossless capture for assertions when diagnostic screenshots can be JPEG. */
  readonly takeVisualScreenshot?: Effect.Effect<Uint8Array, DriverError>;
  readonly takeFullPageScreenshot?: (() => Effect.Effect<Uint8Array, DriverError>) | undefined;
  /** Where screen point 0,0 lies in a screenshot, and the points it is wide, when it shows less than the screen. */
  readonly captureMetrics?: Effect.Effect<CaptureMetrics, DriverError> | undefined;
  readonly takeClippedScreenshot?: (clip: {
    x: number;
    y: number;
    width: number;
    height: number;
    scale?: number;
  }) => Effect.Effect<Uint8Array, DriverError>;
  readonly getDeviceInfo: Effect.Effect<DeviceInfo, DriverError>;
  readonly setGeolocation?: (point: Geolocation) => Effect.Effect<void, DriverError>;
  readonly setSystemTime?: (time: Date | number | string) => Effect.Effect<void, DriverError>;
  readonly setPermission?: (
    appId: string,
    permission: string,
    state: "grant" | "deny",
    options?: PermissionOptions,
  ) => Effect.Effect<void, DriverError>;
  readonly setOrientation?: (orientation: Orientation) => Effect.Effect<void, DriverError>;
  readonly setViewport?: (size: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    isMobile?: boolean;
    hasTouch?: boolean;
  }) => Effect.Effect<void, DriverError>;
  readonly setEmulation?: (opts: BrowserEmulationOptions) => Effect.Effect<void, DriverError>;
  readonly setDialogHandler?: (
    handler: BrowserDialogHandler | null,
  ) => Effect.Effect<void, DriverError>;
  readonly dragAndDrop?: (
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    steps?: number,
  ) => Effect.Effect<void, DriverError>;
  readonly getClipboard?: (() => Effect.Effect<string, DriverError>) | undefined;
  readonly setClipboard?: (text: string) => Effect.Effect<void, DriverError>;
  readonly waitForDownload?: (
    trigger: () => Promise<unknown>,
    opts?: { timeout?: number },
  ) => Effect.Effect<BrowserDownloadInfo, DriverError>;
  readonly setBiometricEnrollment?: (enabled: boolean) => Effect.Effect<void, DriverError>;
  readonly simulateBiometric?: (options: BiometricOptions) => Effect.Effect<void, DriverError>;
  readonly sendPushNotification?: (
    appId: string,
    payload: PushPayload,
  ) => Effect.Effect<void, DriverError>;
  readonly setBattery?: (options: BatteryOptions) => Effect.Effect<void, DriverError>;
  readonly setStatusBar?: (options: StatusBarOptions) => Effect.Effect<void, DriverError>;
  readonly shake?: (() => Effect.Effect<void, DriverError>) | undefined;
  readonly triggerMemoryWarning?: (() => Effect.Effect<void, DriverError>) | undefined;
  readonly pressHardwareKey?: (key: HardwareKey) => Effect.Effect<void, DriverError>;

  // App lifecycle
  readonly launchApp: (
    bundleId: string,
    opts?: LaunchOptions<R>,
  ) => Effect.Effect<void, DriverError>;
  readonly stopApp: (bundleId: string) => Effect.Effect<void, DriverError>;
  readonly killApp: (bundleId: string) => Effect.Effect<void, DriverError>;
  readonly clearAppState: (bundleId: string) => Effect.Effect<void, DriverError>;
  /** Send the app to the background (optional duration in seconds on iOS). */
  readonly backgroundApp?: (durationSec?: number) => Effect.Effect<void, DriverError>;
  /** Bring the app (or specified bundleId/packageName) to the foreground. */
  readonly activateApp?: (bundleId?: string) => Effect.Effect<void, DriverError>;
  /** Query the current lifecycle state of the app. */
  readonly getAppState?: (
    bundleId?: string,
  ) => Effect.Effect<
    | "not_installed"
    | "not_running"
    | "background_suspended"
    | "background"
    | "foreground"
    | "unknown",
    DriverError
  >;
  /** Accept an OS system alert (e.g. SpringBoard permissions). Returns `false` if no alert was present. */
  readonly acceptSystemAlert?: (() => Effect.Effect<boolean, DriverError>) | undefined;
  /** Dismiss an OS system alert. Returns `false` if no alert was present. */
  readonly dismissSystemAlert?: (() => Effect.Effect<boolean, DriverError>) | undefined;

  // Navigation
  readonly openLink: (url: string) => Effect.Effect<void, DriverError>;
  readonly back: Effect.Effect<void, DriverError>;
  readonly forward?: (() => Effect.Effect<void, DriverError>) | undefined;
  readonly reload?: (opts?: {
    waitUntil?: "load" | "domcontentloaded" | "networkidle";
  }) => Effect.Effect<void, DriverError>;
  readonly hoverAtCoordinate?: (
    x: number,
    y: number,
    opts?: { steps?: number },
  ) => Effect.Effect<void, DriverError>;
  readonly getUrl?: (() => Effect.Effect<string, DriverError>) | undefined;
  readonly getNavigationUrls?: () => string[];
  /** HTTP status code of the most recent top-level document navigation (e.g. 200, 404, 500), or `null` for non-HTTP pages. */
  readonly getLastNavigationStatus?: () => number | null;
  readonly waitForLoadState?: (
    state?: "load" | "domcontentloaded" | "networkidle",
    opts?: { timeout?: number },
  ) => Effect.Effect<void, DriverError>;
  readonly waitForPopup?: (
    trigger: () => Promise<unknown>,
    opts?: { timeout?: number },
  ) => Effect.Effect<string, DriverError>;

  // Scripting
  evaluate<T = unknown>(
    script: string | ((...args: never[]) => T),
    ...args: unknown[]
  ): Effect.Effect<T, DriverError>;
  addInitScript?(
    script: string | ((...args: never[]) => unknown),
    ...args: unknown[]
  ): Effect.Effect<void, DriverError>;
  /** Replace or clear the flow-scoped fake clock init script so clock state persists across reloads and cleans up on beginFlow. */
  readonly setClockInitScript?: (script: string | null) => Effect.Effect<void, DriverError>;
  exposeFunction?(
    name: string,
    fn: (...args: unknown[]) => unknown,
  ): Effect.Effect<void, DriverError>;

  // WebView / hybrid context switching (low-level escape hatch)
  readonly getContexts?: (() => Effect.Effect<string[], DriverError>) | undefined;
  readonly getCurrentContext?: (() => Effect.Effect<string, DriverError>) | undefined;
  readonly setContext?: (contextId: string) => Effect.Effect<void, DriverError>;

  // Web-first DOM channel (spana-bridge, CDP, or WebKit Remote Inspector)
  readonly domChannel?: DomChannel | undefined;
  /** Fast reset via bridge storage clear + reload (avoids uninstall/reinstall) */
  readonly resetFast?: (() => Effect.Effect<void, DriverError>) | undefined;

  // Network & browser state helpers
  readonly route?: (
    matcher: BrowserRouteMatcher,
    handler: BrowserRouteHandler,
  ) => Effect.Effect<void, DriverError>;
  readonly unroute?: (
    matcher: BrowserRouteMatcher,
    handler?: BrowserRouteHandler,
  ) => Effect.Effect<void, DriverError>;
  readonly mockNetwork?: (
    matcher: BrowserRouteMatcher,
    response: BrowserMockResponse,
  ) => Effect.Effect<void, DriverError>;
  readonly blockNetwork?: (matcher: BrowserRouteMatcher) => Effect.Effect<void, DriverError>;
  readonly clearNetworkMocks?: (() => Effect.Effect<void, DriverError>) | undefined;
  readonly setNetworkConditions?: (
    conditions: NetworkConditions,
  ) => Effect.Effect<void, DriverError>;
  readonly saveCookies?: ((path: string) => Effect.Effect<void, DriverError>) | undefined;
  readonly loadCookies?: (path: string) => Effect.Effect<void, DriverError>;
  readonly getCookies?: (urls?: string[]) => Effect.Effect<BrowserCookie[], DriverError>;
  readonly setCookies?: (cookies: BrowserCookie[]) => Effect.Effect<void, DriverError>;
  readonly clearCookies?: (() => Effect.Effect<void, DriverError>) | undefined;
  readonly saveAuthState?: (path: string) => Effect.Effect<void, DriverError>;
  readonly loadAuthState?: (path: string) => Effect.Effect<void, DriverError>;
  readonly downloadFile?: ((path: string) => Effect.Effect<void, DriverError>) | undefined;
  readonly uploadFile?: (
    selector: Selector,
    path: UploadFileInput,
  ) => Effect.Effect<void, DriverError>;
  readonly onRequest?: (listener: (req: BrowserRequestInfo) => void) => () => void;
  readonly waitForRequest?: (
    matcher: BrowserRouteMatcher | ((req: BrowserRequestInfo) => boolean),
    opts?: { timeout?: number },
  ) => Effect.Effect<BrowserRequestInfo, DriverError>;
  readonly waitForResponse?: (
    matcher: BrowserRouteMatcher | ((res: BrowserResponseInfo) => boolean),
    opts?: { timeout?: number },
  ) => Effect.Effect<BrowserResponseInfo, DriverError>;
  readonly createIsolatedContext?: (opts?: {
    url?: string;
    locale?: string | undefined;
    userAgent?: string | undefined;
    httpCredentials?: HttpCredentials;
    viewport?: {
      width: number;
      height: number;
      deviceScaleFactor?: number;
      mobile?: boolean;
      isMobile?: boolean;
      hasTouch?: boolean;
    };
    deviceScaleFactor?: number;
    mobile?: boolean;
    isMobile?: boolean;
    hasTouch?: boolean;
  }) => Effect.Effect<{ driver: RawDriverService; close: () => Promise<void> }, DriverError>;
  readonly newTab?: ((url?: string) => Effect.Effect<string, DriverError>) | undefined;
  readonly switchToTab?: (index: number) => Effect.Effect<void, DriverError>;
  readonly closeTab?: (() => Effect.Effect<void, DriverError>) | undefined;
  readonly getTabIds?: (() => Effect.Effect<string[], DriverError>) | undefined;
  readonly watch?: (() => BrowserLogWatch) | undefined;
  readonly getConsoleLogs?: (() => Effect.Effect<BrowserConsoleLog[], DriverError>) | undefined;
  readonly getJSErrors?: (() => Effect.Effect<BrowserJSError[], DriverError>) | undefined;
  readonly getHAR?: (() => Effect.Effect<BrowserHAR, DriverError>) | undefined;

  // Raw escape hatch & built-in WebAuthn virtual passkey support
  readonly getRawPage?: () => unknown;
  readonly getAriaSnapshot?: (
    selector: Selector,
    timeout?: number,
  ) => Effect.Effect<string, DriverError>;
  readonly startJSCoverage?: (() => Effect.Effect<void, DriverError>) | undefined;
  readonly stopJSCoverage?: (() => Effect.Effect<unknown[], DriverError>) | undefined;
  readonly getCdpSession?: () => CdpSessionHandle | undefined;
  readonly enableVirtualAuthenticator?: (
    opts?: VirtualAuthenticatorOptions,
  ) => Effect.Effect<string, DriverError>;
  readonly removeVirtualAuthenticator?: (
    authenticatorId?: string,
  ) => Effect.Effect<void, DriverError>;
  readonly getVirtualCredentials?: (
    authenticatorId?: string,
  ) => Effect.Effect<VirtualCredential[], DriverError>;
  readonly addVirtualCredential?: (
    credential: VirtualCredentialInput,
    authenticatorId?: string,
  ) => Effect.Effect<void, DriverError>;
  readonly clearVirtualCredentials?: (authenticatorId?: string) => Effect.Effect<void, DriverError>;
  /** Optional direct Promise hooks for Promise-facing APIs to avoid redundant Effect fiber round-trips. */
  readonly fastPromise?: {
    readonly openLink?: (url: string) => Promise<void>;
    readonly tapAtCoordinate?: (x: number, y: number) => Promise<void>;
    readonly pressKey?: (key: string) => Promise<void>;
    readonly evaluate?: <V = unknown>(
      fn: string | ((...args: never[]) => V),
      ...args: unknown[]
    ) => Promise<V>;
  };
}

// Non-generic Context.Service — the Effect runtime always resolves to the default
// string-string instantiation; type parameters only matter at the call-site.
export class RawDriver extends Context.Service<RawDriver, RawDriverService>()("RawDriver") {}
