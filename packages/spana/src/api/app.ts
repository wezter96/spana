import { ifDefined, ifTruthy } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { Effect, Option, Result, Predicate, Schema } from "effect";
import { warnIfInRetryScope } from "./retry-scope.js";
import {
  AppCrashedError,
  AppNotInstalledError,
  ConfigError,
  DeviceDisconnectedError,
  DriverError,
  ElementNotFoundError,
  TextMismatchError,
  WaitTimeoutError,
} from "../errors.js";
import { withDriverSpan } from "../drivers/driver-tracing.js";
import type {
  RawDriverService,
  LaunchOptions,
  BrowserCookie,
  BrowserDialogHandler,
  BrowserDownloadInfo,
  BrowserEmulationOptions,
  BrowserMockResponse,
  BrowserNetworkConditions,
  BrowserRequestInfo,
  BrowserResponseInfo,
  BrowserRouteHandler,
  BrowserRouteMatcher,
  BrowserHAR,
  BrowserConsoleLog,
  BrowserJSError,
  CdpSessionHandle,
  HttpCredentials,
  TouchSequence,
  UploadFileInput,
  VirtualAuthenticatorOptions,
  VirtualCredential,
  VirtualCredentialInput,
} from "../drivers/raw-driver.js";
import type { AccessibilityViolation } from "../core/accessibility-audit.js";
import { compareScreenshots, cropToElement } from "../core/screenshot-compare.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { mergeLaunchOptions } from "../drivers/launch-options.js";
import {
  isWasmTrapError,
  type CrossOriginIsolationReport,
  type WasmMetrics,
  type WasmTrap,
} from "../drivers/wasm-utils.js";
import type {
  BatteryOptions,
  BiometricOptions,
  Geolocation,
  HardwareKey,
  Orientation,
  PermissionOptions,
  PushPayload,
  StatusBarOptions,
} from "../drivers/device-controls.js";
import type { StorybookConfig } from "../schemas/config.js";
import {
  inFrame,
  type ExtendedSelector,
  type Selector,
  type Platform,
} from "../schemas/selector.js";
import {
  createCoordinator,
  type BackUntilVisibleOptions,
  type DismissKeyboardOptions,
  type Direction,
  type CoordinatorConfig,
  type ScrollUntilVisibleOptions,
  type UrlExpectation,
} from "../smart/coordinator.js";
import { waitForTruthy } from "../smart/wait-for-function.js";
import { waitForElement, type WaitOptions } from "../smart/auto-wait.js";
import { resolveElementAcrossChannels } from "../smart/channel-resolver.js";
import { formatSelector } from "../smart/element-matcher.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { buildStorybookUrl, type StorybookOpenOptions } from "./storybook.js";
import {
  acquireSnapshot,
  deleteSharedSnapshot,
  buildRestoreStateScript,
  CAPTURE_STATE_SCRIPT,
  stateSnapshots,
  CLEAR_ORIGIN_STATE_SCRIPT,
  type StateSnapshot,
} from "./state-snapshot.js";
import {
  createPromiseExpect,
  type FlowContext as ExpectFlowContext,
  type PromiseExpectation,
  type PromiseExpectFn,
} from "./expect.js";
import {
  buildDomEvalOnSelectorScript,
  buildDomFrameEvaluateScript,
  type DomClearStorageOptions,
  type DomIdleOptions,
  type DomStorageEntries,
  type SelectOptionInput,
} from "../channels/dom-channel.js";

export type {
  BackUntilVisibleOptions,
  DismissKeyboardOptions,
  ScrollUntilVisibleOptions,
} from "../smart/coordinator.js";
export type { BrowserConsoleLog, BrowserCookie, BrowserJSError } from "../drivers/raw-driver.js";
export type { StorybookOpenOptions } from "./storybook.js";

type BrowserCallbackReturn =
  | void
  | string
  | number
  | boolean
  | bigint
  | symbol
  | object
  | null
  | undefined;

type BrowserSerializableArg = string | number | boolean | bigint | object | null | undefined;

export interface BrowserRequestOptions {
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Multipart form fields (strings, Blobs, or `{ name, mimeType, buffer }` file objects). */
  multipart?: Record<
    string,
    | string
    | number
    | boolean
    | Blob
    | { name: string; mimeType?: string; buffer: Buffer | Uint8Array }
  >;
  /** Maximum redirect hops to follow while updating the browser cookie jar (default: 10). Set `0` to disable redirects. */
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface BrowserKeyboard {
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
  press(key: string): Promise<void>;
  type(text: string, opts?: { delay?: number }): Promise<void>;
  insertText(text: string): Promise<void>;
}

export interface BrowserMouse {
  move(x: number, y: number, opts?: { steps?: number }): Promise<void>;
  down(opts?: { button?: "left" | "right" | "middle" }): Promise<void>;
  down(x: number, y: number, opts?: { button?: "left" | "right" | "middle" }): Promise<void>;
  up(opts?: { button?: "left" | "right" | "middle" }): Promise<void>;
  up(x: number, y: number, opts?: { button?: "left" | "right" | "middle" }): Promise<void>;
  click(x: number, y: number): Promise<void>;
  /** Dispatch a wheel/scroll event (ideal for zooming/panning WebGL/WASM canvases). */
  wheel(deltaX: number, deltaY: number, opts?: { x?: number; y?: number }): Promise<void>;
}

export interface BrowserClock {
  /** Install fake clock starting at `opts.time` (running in real time, matching Playwright `page.clock.install()`). */
  install(opts?: { time?: Date | number | string }): Promise<void>;
  /** Freeze `Date.now()` / `new Date()` at `time` (timers remain controllable via `fastForward` / `runFor`). */
  setFixedTime(time: Date | number | string): Promise<void>;
  /** Pause both time and timers at `time` until `fastForward`, `runFor`, `nextFrame`, or `resume` is called. */
  pauseAt(time: Date | number | string): Promise<void>;
  /** Jump forward by `ticks` ms, firing each due timer at most once. */
  fastForward(ticks: number): Promise<void>;
  /** Advance by `ticks` ms, firing recurring `setInterval` timers on every due tick. */
  runFor(ticks: number): Promise<void>;
  /** Advance `count` animation frames (16ms fake-clock ticks when installed, or real `requestAnimationFrame` ticks). */
  nextFrame(count?: number): Promise<void>;
  /** Resume real-time progression (or restore native clock when not paused). */
  resume(): Promise<void>;
}

export interface AccessibilityAuditOptions {
  rules?: string[];
  disableRules?: string[];
  tags?: string[];
  include?: string[];
  exclude?: string[];
  targetSelector?: string;
}

export interface BrowserRequestResponse<T = unknown> {
  status: number;
  statusText: string;
  ok: boolean;
  url: string;
  headers: Headers;
  data: T;
  text(): Promise<string>;
  json<U = T>(): Promise<U>;
}

/**
 * Cookie-sharing HTTP API client attached to `app.request` (Playwright `context.request` equivalent).
 * Automatically sends the browser context's cookies and syncs `Set-Cookie` headers back into the browser.
 */
export interface BrowserRequestClient {
  fetch<T = unknown>(
    url: string,
    init?: BrowserRequestOptions & { method?: string },
  ): Promise<BrowserRequestResponse<T>>;
  get<T = unknown>(url: string, opts?: BrowserRequestOptions): Promise<BrowserRequestResponse<T>>;
  post<T = unknown>(
    url: string,
    body?: BrowserRequestOptions["body"],
    opts?: BrowserRequestOptions,
  ): Promise<BrowserRequestResponse<T>>;
  put<T = unknown>(
    url: string,
    body?: BrowserRequestOptions["body"],
    opts?: BrowserRequestOptions,
  ): Promise<BrowserRequestResponse<T>>;
  patch<T = unknown>(
    url: string,
    body?: BrowserRequestOptions["body"],
    opts?: BrowserRequestOptions,
  ): Promise<BrowserRequestResponse<T>>;
  delete<T = unknown>(
    url: string,
    opts?: BrowserRequestOptions,
  ): Promise<BrowserRequestResponse<T>>;
}

/** A second isolated browser context spawned inside a flow via `app.newContext()`. Auto-closed on flow exit. */
export interface IsolatedBrowserContext<T extends string = string, R extends string = string> {
  app: PromiseApp<T, R>;
  expect: PromiseExpectFn<T>;
  close(): Promise<void>;
}

/** Frame-scoped helper returned by `app.frame(frameSelector)` (Playwright `frameLocator` equivalent). */
export interface FrameScope<T extends string = string> {
  tap(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  doubleTap(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  longPress(selector: Selector<T>, opts?: { duration?: number } & WaitOptions): Promise<void>;
  hover(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  fill(selector: Selector<T>, value: string, opts?: WaitOptions): Promise<void>;
  clear(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  check(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  uncheck(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  selectOption(
    selector: Selector<T>,
    option: SelectOptionInput,
    opts?: WaitOptions,
  ): Promise<string[]>;
  focus(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  blur(selector: Selector<T>, opts?: WaitOptions): Promise<void>;
  dragTo(source: Selector<T>, target: Selector<T>, opts?: WaitOptions): Promise<void>;
  uploadFile(selector: Selector<T>, path: UploadFileInput): Promise<void>;
  /**
   * Playwright's `page.$eval` / `locator.evaluate`: runs `fn(element, arg)` in the page on the first
   * element the selector matches (waiting up to the timeout for one to attach) and returns its
   * (JSON-serializable) result. `arg` must be JSON-serializable.
   */
  $eval<Result = unknown, Arg = unknown>(
    selector: Selector<T>,
    fn: (element: never, arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
    opts?: { timeout?: number },
  ): Promise<Awaited<Result>>;
  /**
   * Playwright's `page.$$eval` / `locator.evaluateAll`: runs `fn(elements, arg)` on every element
   * the selector matches (hidden ones included; `[]` when none) and returns its result.
   */
  $$eval<Result = unknown, Arg = unknown>(
    selector: Selector<T>,
    fn: (elements: never[], arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
  ): Promise<Awaited<Result>>;
  getText(selector: Selector<T>, opts?: WaitOptions): Promise<string>;
  getAttribute(
    selector: Selector<T>,
    name: string,
    opts?: WaitOptions & { includeHidden?: boolean },
  ): Promise<string | null>;
  isVisible(selector: Selector<T>, opts?: { timeout?: number }): Promise<boolean>;
  isEnabled(
    selector: Selector<T>,
    opts?: WaitOptions & { includeHidden?: boolean },
  ): Promise<boolean>;
  /** Check whether a checkbox, radio button, or ARIA switch inside this frame is checked. */
  isChecked(
    selector: Selector<T>,
    opts?: WaitOptions & { includeHidden?: boolean },
  ): Promise<boolean>;
  /** Count elements matching `selector` inside this frame (pass `{ includeHidden: true }` to include hidden nodes). */
  count(
    selector: Selector<T>,
    opts?: WaitOptions & { visible?: boolean; includeHidden?: boolean },
  ): Promise<number>;
  /**
   * Evaluate a function or expression inside this iframe.
   * For same-origin iframes (including `<iframe sandbox="allow-same-origin">` without `allow-scripts`),
   * invokes `fn(iframe.contentDocument, iframe.contentWindow, ...args)` in the parent realm so
   * Chromium's sandbox never blocks execution.
   */
  evaluate<R = unknown>(
    fn: string | ((doc: never, win: never, ...args: never[]) => R),
    ...args: unknown[]
  ): Promise<R>;
  expect(selector: Selector<T>): PromiseExpectation<T>;
}

export interface PromiseApp<T extends string = string, R extends string = string> {
  tap(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  tapXY(x: number, y: number): Promise<void>;
  doubleTap(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  longPress(
    selector: ExtendedSelector<T>,
    opts?: { duration?: number } & WaitOptions,
  ): Promise<void>;
  longPressXY(x: number, y: number, opts?: { duration?: number }): Promise<void>;
  /** Move pointer over an actionable element (triggers hover tooltips/menus). */
  hover(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  inputText(text: string): Promise<void>;
  /** Type text character-by-character dispatching keyDown/keyUp events (triggers per-key listeners). */
  type(text: string, opts?: { delay?: number }): Promise<void>;
  /** Low-level keyboard primitives (`down`, `up`, `press`, `type`, `insertText`). */
  readonly keyboard: BrowserKeyboard;
  /** Low-level pointer primitives (`move`, `down`, `up`, `click`). */
  readonly mouse: BrowserMouse;
  /** Deterministic fake clock (`install`, `setFixedTime`, `fastForward`, `runFor`, `resume`) on both CDP and Playwright. */
  readonly clock: BrowserClock;
  /** Run an axe-core accessibility audit and return `{ violations }` for custom inspection. */
  accessibilityAudit(
    opts?: AccessibilityAuditOptions,
  ): Promise<{ violations: AccessibilityViolation[] }>;
  /** Atomic 1-round-trip form fill: waits for actionability, focuses, replaces value, and dispatches input/change. */
  fill(selector: ExtendedSelector<T>, value: string, opts?: WaitOptions): Promise<void>;
  /** Clear the text value of an input, textarea, or contenteditable element. */
  clear(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  /** Ensure a checkbox, radio button, or ARIA switch is checked (idempotent). */
  check(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  /** Ensure a checkbox or ARIA switch is unchecked (idempotent). */
  uncheck(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  /** Select one or more options in a `<select>` element by value, label, or index. Returns selected option values. */
  selectOption(
    selector: ExtendedSelector<T>,
    option: SelectOptionInput,
    opts?: WaitOptions,
  ): Promise<string[]>;
  /** Focus an element. */
  focus(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  /** Remove focus from an element (triggers blur/change validation). */
  blur(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  /** Drag a source element onto a target element. */
  dragTo(
    source: ExtendedSelector<T>,
    target: ExtendedSelector<T>,
    opts?: WaitOptions,
  ): Promise<void>;
  /** Resize the active browser viewport (and optional DPR / mobile / touch flags) dynamically mid-flow. */
  setViewport(viewport: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    isMobile?: boolean;
    hasTouch?: boolean;
  }): Promise<void>;
  /** Emulate CSS media (`colorScheme`, `reducedMotion`), locale, or timezone dynamically mid-flow. */
  setEmulation(options: BrowserEmulationOptions): Promise<void>;
  /** Register a custom handler for JS alert/confirm/prompt/beforeunload dialogs (pass `null` to restore auto-handling). */
  onDialog(handler: BrowserDialogHandler | null): Promise<void>;
  /** Accept the next JS dialog (optionally passing prompt text) and resolve with the dialog metadata. */
  acceptNextDialog(promptText?: string): Promise<void>;
  /** Dismiss the next JS dialog. */
  dismissNextDialog(): Promise<void>;
  /** Read plain text from the browser clipboard. */
  getClipboard(): Promise<string>;
  /** Write plain text to the browser clipboard. */
  setClipboard(text: string): Promise<void>;
  /** Wait for a file download triggered by `triggerFn` and return rich download metadata & helpers. */
  waitForDownload(
    triggerFn: () => Promise<BrowserCallbackReturn>,
    opts?: { timeout?: number },
  ): Promise<BrowserDownloadInfo>;
  pressKey(key: string): Promise<void>;
  hideKeyboard(): Promise<void>;
  dismissKeyboard(opts?: DismissKeyboardOptions): Promise<void>;
  swipe(direction: Direction, opts?: { duration?: number }): Promise<void>;
  scroll(direction: Direction): Promise<void>;
  scrollUntilVisible(
    selector: ExtendedSelector<T>,
    opts?: ScrollUntilVisibleOptions<T>,
  ): Promise<void>;
  backUntilVisible(selector: ExtendedSelector<T>, opts?: BackUntilVisibleOptions<T>): Promise<void>;
  launch(opts?: LaunchOptions<R>): Promise<void>;
  stop(): Promise<void>;
  kill(): Promise<void>;
  clearState(): Promise<void>;
  /** Send the app to the background (optional duration in seconds on iOS). */
  background(durationSec?: number): Promise<void>;
  /** Bring the app (or an explicit bundleId / packageName) to the foreground. */
  activate(bundleId?: string): Promise<void>;
  /** Query the current native lifecycle state of the app. */
  state(
    bundleId?: string,
  ): Promise<
    | "not_installed"
    | "not_running"
    | "background_suspended"
    | "background"
    | "foreground"
    | "unknown"
  >;
  /** Accept a native OS system alert (e.g. SpringBoard permissions). Resolves `false` if no alert was present. */
  acceptSystemAlert(): Promise<boolean>;
  /** Dismiss a native OS system alert. Resolves `false` if no alert was present. */
  dismissSystemAlert(): Promise<boolean>;
  openLink(url: R): Promise<void>;
  /** Return the HTTP status code of the most recent top-level document navigation (e.g. 200, 404, 500), or `null` if unavailable. */
  lastNavigationStatus(): number | null;
  openStory(storyId: string, opts?: StorybookOpenOptions): Promise<void>;
  back(): Promise<void>;
  /** Navigate forward in browser session history. */
  forward(): Promise<void>;
  /** Reload the current page and wait for navigation readiness. */
  reload(opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle" }): Promise<void>;
  /** Return the current page URL. */
  url(): Promise<string>;
  /** Wait until the current page URL matches a substring/exact string, a RegExp, or a `(url: URL) => boolean` predicate. */
  waitForURL(expected: UrlExpectation, opts?: WaitOptions): Promise<void>;
  /** Wait for page load state (`load`, `domcontentloaded`, or `networkidle`). */
  waitForLoadState(
    state?: "load" | "domcontentloaded" | "networkidle",
    opts?: { timeout?: number },
  ): Promise<void>;
  /** Subscribe to outgoing network requests. Returns an unsubscribe function. */
  onRequest(listener: (req: BrowserRequestInfo) => void): () => void;
  /** Wait for an outgoing HTTP request matching a URL substring, RegExp, or predicate. */
  waitForRequest(
    matcher: BrowserRouteMatcher | ((req: BrowserRequestInfo) => boolean),
    opts?: { timeout?: number },
  ): Promise<BrowserRequestInfo>;
  /** Wait for an HTTP response matching a URL substring, RegExp, or predicate. */
  waitForResponse(
    matcher: BrowserRouteMatcher | ((res: BrowserResponseInfo) => boolean),
    opts?: { timeout?: number },
  ): Promise<BrowserResponseInfo>;
  /** Poll until a truthy value: adaptive 25–100 ms by default, or an explicit fixed pollInterval. */
  waitForFunction<Result = unknown>(
    fn: ((...args: never[]) => Result | Promise<Result>) | string,
    arg?: BrowserSerializableArg,
    opts?: { timeout?: number; pollInterval?: number },
  ): Promise<Awaited<Result>>;
  /** Wait for a popup tab opened by `triggerFn` and return its tab ID. */
  waitForPopup(
    triggerFn: () => Promise<BrowserCallbackReturn>,
    opts?: { timeout?: number },
  ): Promise<string>;
  /** Inject a script to run before every new document load in the context. */
  addInitScript(
    script: string | ((...args: never[]) => BrowserCallbackReturn),
    ...args: unknown[]
  ): Promise<void>;
  /** Expose a Node/Bun callback function onto `window[name]` in the browser page. */
  exposeFunction(name: string, fn: (...args: never[]) => BrowserCallbackReturn): Promise<void>;
  takeScreenshot(name?: string, options?: { fullPage?: boolean }): Promise<Uint8Array>;
  /** Return the visible bounding box `{ x, y, width, height }` of an element (or `null` if not found). */
  boundingBox(
    selector: ExtendedSelector<T>,
    opts?: WaitOptions,
  ): Promise<{ x: number; y: number; width: number; height: number } | null>;
  evaluate<Result = unknown>(fn: () => Result | Promise<Result>): Promise<Awaited<Result>>;
  evaluate<Arg, Result = unknown>(
    fn: (arg: Arg) => Result | Promise<Result>,
    arg: Arg,
  ): Promise<Awaited<Result>>;
  evaluate<Result = unknown>(
    fn: ((...args: never[]) => Result | Promise<Result>) | string,
    ...args: unknown[]
  ): Promise<Awaited<Result>>;
  /** Register a dynamic request interceptor callback (`route.continue`, `route.fallback`, `route.fulfill`, `route.abort`, `route.fetch`). */
  route(matcher: BrowserRouteMatcher, handler: BrowserRouteHandler): Promise<void>;
  /** Remove a previously registered route/mock/block matching `matcher` (and optional `handler`). */
  unroute(matcher: BrowserRouteMatcher, handler?: BrowserRouteHandler): Promise<void>;
  mockNetwork(matcher: BrowserRouteMatcher, response: BrowserMockResponse): Promise<void>;
  setGeolocation(point: Geolocation): Promise<void>;
  setSystemTime(time: Date | number | string): Promise<void>;
  /**
   * Grant one or more permissions (Playwright names such as `"camera"`, `"microphone"`,
   * `"local-network-access"`). Grants add to the origin's earlier grants.
   */
  grantPermission(permission: string | string[], options?: PermissionOptions): Promise<void>;
  denyPermission(permission: string, options?: PermissionOptions): Promise<void>;
  setOrientation(orientation: Orientation): Promise<void>;
  setBiometricEnrollment(enabled: boolean): Promise<void>;
  simulateBiometric(options: BiometricOptions): Promise<void>;
  sendPushNotification(payload: PushPayload): Promise<void>;
  setBattery(options: BatteryOptions): Promise<void>;
  setStatusBar(options: StatusBarOptions): Promise<void>;
  shake(): Promise<void>;
  triggerMemoryWarning(): Promise<void>;
  pressHardwareKey(key: HardwareKey): Promise<void>;
  blockNetwork(matcher: BrowserRouteMatcher): Promise<void>;
  clearNetworkMocks(): Promise<void>;
  setNetworkConditions(conditions: BrowserNetworkConditions): Promise<void>;
  /** Convenience toggle for browser offline mode (works on Chromium, Firefox, and WebKit). */
  setOffline(offline: boolean): Promise<void>;
  saveCookies(path: string): Promise<void>;
  loadCookies(path: string): Promise<void>;
  /** Read cookies from the active browser context (optionally filtered by URLs). */
  getCookies(urls?: string[]): Promise<BrowserCookie[]>;
  /** Add or update cookies in the active browser context. */
  setCookies(cookies: BrowserCookie[]): Promise<void>;
  /** Clear all cookies in the active browser context. */
  clearCookies(): Promise<void>;
  saveAuthState(path: string): Promise<void>;
  loadAuthState(path: string): Promise<void>;
  /**
   * Run `setup` (e.g. the sign-in steps) once per process, then reuse its result: later calls with
   * the same name restore the saved state (all cookies, the virtual authenticator's passkeys, and
   * the localStorage, sessionStorage and IndexedDB of the origin setup ended on) and open the
   * page setup ended on, instead of running `setup`. `validate` runs after a restore; when it
   * throws (a signed-out or expired session), the restored state is cleared and `setup` runs
   * again and replaces the snapshot. Storage is written on an empty page of the saved origin, so
   * the app boots once, with its state. Snapshots are kept per name and base URL (per-worker
   * origins do not share); `scope: "global"` shares one by name. Resolves "created" or
   * "restored". Web only. State is kept in memory for this run only.
   */
  snapshot(
    name: string,
    setup: () => Promise<void>,
    opts?: { validate?: () => Promise<void>; scope?: "base-url" | "global" },
  ): Promise<"created" | "restored">;
  downloadFile(path: string): Promise<void>;
  uploadFile(selector: Selector<T>, path: UploadFileInput): Promise<void>;
  /**
   * Playwright's `page.$eval` / `locator.evaluate`: runs `fn(element, arg)` in the page on the first
   * element the selector matches (waiting up to the timeout for one to attach) and returns its
   * (JSON-serializable) result. `arg` must be JSON-serializable.
   */
  $eval<Result = unknown, Arg = unknown>(
    selector: Selector<T>,
    fn: (element: never, arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
    opts?: { timeout?: number },
  ): Promise<Awaited<Result>>;
  /**
   * Playwright's `page.$$eval` / `locator.evaluateAll`: runs `fn(elements, arg)` on every element
   * the selector matches (hidden ones included; `[]` when none) and returns its result.
   */
  $$eval<Result = unknown, Arg = unknown>(
    selector: Selector<T>,
    fn: (elements: never[], arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
  ): Promise<Awaited<Result>>;
  newTab(url?: R): Promise<string>;
  switchToTab(index: number): Promise<void>;
  closeTab(): Promise<void>;
  getTabIds(): Promise<string[]>;
  getConsoleLogs(): Promise<BrowserConsoleLog[]>;
  getJSErrors(): Promise<BrowserJSError[]>;
  getHAR(): Promise<BrowserHAR>;
  /** Cookie-sharing API request client (Playwright `context.request` equivalent). */
  readonly request: BrowserRequestClient;
  /** Spawn a second isolated browser context inside this flow (auto-closed when flow ends). */
  newContext(opts?: {
    url?: string;
    locale?: string;
    userAgent?: string;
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
  }): Promise<IsolatedBrowserContext<T, R>>;
  /** Scope all subsequent selectors/actions/assertions inside a matching iframe (`frameLocator` equivalent). */
  frame(frameSelector: Selector<T>): FrameScope<T>;
  /** Escape hatch: access the underlying Playwright `Page` (or CDP session) on web runs. */
  getPage<PageType = unknown>(guard?: (value: unknown) => value is PageType): PageType;
  /** Raw Chrome DevTools Protocol session handle (available on both Direct CDP and Playwright Chromium). */
  cdp(): CdpSessionHandle;
  /** Enable a CDP WebAuthn virtual authenticator (passkey / platform authenticator) for this context. */
  enableVirtualAuthenticator(opts?: VirtualAuthenticatorOptions): Promise<string>;
  /** Remove an active virtual WebAuthn authenticator (defaults to the latest enabled one). */
  removeVirtualAuthenticator(authenticatorId?: string): Promise<void>;
  /** List credentials stored inside the active virtual WebAuthn authenticator. */
  getVirtualCredentials(authenticatorId?: string): Promise<VirtualCredential[]>;
  /** Import an existing WebAuthn passkey credential into the active virtual authenticator (CDP `WebAuthn.addCredential`). */
  addVirtualCredential(credential: VirtualCredentialInput, authenticatorId?: string): Promise<void>;
  /** Clear all credentials stored inside the active virtual WebAuthn authenticator. */
  clearVirtualCredentials(authenticatorId?: string): Promise<void>;

  pinch(
    selector: ExtendedSelector<T>,
    opts?: { scale?: number; duration?: number } & WaitOptions,
  ): Promise<void>;
  zoom(
    selector: ExtendedSelector<T>,
    opts?: { scale?: number; duration?: number } & WaitOptions,
  ): Promise<void>;
  multiTouch(sequences: TouchSequence[]): Promise<void>;

  getText(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<string>;
  getAttribute(
    selector: ExtendedSelector<T>,
    name: string,
    opts?: WaitOptions & { includeHidden?: boolean },
  ): Promise<string | null>;
  isVisible(selector: ExtendedSelector<T>, opts?: { timeout?: number }): Promise<boolean>;
  isEnabled(
    selector: ExtendedSelector<T>,
    opts?: WaitOptions & { includeHidden?: boolean },
  ): Promise<boolean>;
  /** Check whether a checkbox, radio button, or ARIA switch is checked (supports `{ includeHidden: true }`). */
  isChecked(
    selector: ExtendedSelector<T>,
    opts?: WaitOptions & { includeHidden?: boolean },
  ): Promise<boolean>;
  /** Return the number of elements matching `selector` (pass `{ includeHidden: true }` to include hidden nodes, `{ visible: true }` or `{ includeHidden: false }` for visible only). */
  count(
    selector: ExtendedSelector<T>,
    opts?: WaitOptions & { visible?: boolean; includeHidden?: boolean },
  ): Promise<number>;

  // Web-first bridge & fast state helpers (works across web, Capacitor, Electron, Electrobun)
  /** Wait for in-flight fetch/XHR, animations, and framework renders to settle via spana-bridge. */
  waitForIdle(opts?: DomIdleOptions): Promise<void>;
  /** Inject storage/auth state directly through the DOM bridge (avoids slow UI login flows). */
  setStorage(entries: DomStorageEntries): Promise<void>;
  /** Clear localStorage, sessionStorage, cookies, IndexedDB, and Capacitor Preferences. */
  clearStorage(opts?: DomClearStorageOptions): Promise<void>;
  /** Fast reset: clear storage via bridge and reload in milliseconds (avoids uninstall/reinstall). */
  resetFast(): Promise<void>;

  // Canvas & WebAssembly (WASM) helpers
  /** Smooth pointer drag between viewport coordinates (ideal for canvas editors, WebGL cameras, and games). */
  dragXY(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    opts?: { steps?: number },
  ): Promise<void>;
  /** Tap at an `(dx, dy)` offset relative to the top-left of a matched element (e.g. a `<canvas>`). */
  tapOffset(
    selector: ExtendedSelector<T>,
    dx: number,
    dy: number,
    opts?: WaitOptions,
  ): Promise<void>;
  /**
   * Wait until consecutive screenshots (full viewport or cropped to `selector`) stabilize
   * within `maxDiffPixelRatio` for `quietMs`, using Spana's Rust FFI visual diff engine.
   */
  waitForCanvasStable(
    selector?: ExtendedSelector<T>,
    opts?: {
      quietMs?: number;
      timeout?: number;
      intervalMs?: number;
      maxDiffPixelRatio?: number;
      threshold?: number;
    },
  ): Promise<void>;
  /**
   * Wait until the page's images have loaded and decoded (web). Skips `loading="lazy"` images
   * outside the viewport (and lazy images that are not rendered): the browser loads those only
   * when they are scrolled to, so waiting for them would sit out the whole timeout. Use it before
   * an accessibility audit or a screenshot instead of racing `img.decode()` against a timer.
   * Pass `includeLazy: true` to wait for every image.
   */
  waitForImages(opts?: { timeout?: number; includeLazy?: boolean }): Promise<void>;
  /** Wait until WebAssembly module(s) finish instantiating (or `window.__SPANA_WASM_READY__` becomes true). */
  waitForWasmReady(opts?: { minModules?: number; timeout?: number }): Promise<void>;
  /** Read live WASM metrics (modules, linear memory bytes/pages, peak bytes, optional FPS sample, traps, COOP/COEP). */
  getWasmMetrics(opts?: { sampleFpsMs?: number }): Promise<WasmMetrics>;
  /** Return all captured WebAssembly traps from main thread and attached Web Workers. */
  getWasmTraps(): Promise<WasmTrap[]>;
  /** Inspect cross-origin isolation (`crossOriginIsolated` & `SharedArrayBuffer`) needed for multi-threaded WASM. */
  checkCrossOriginIsolation(): Promise<CrossOriginIsolationReport>;
  /** Activate Flutter Web's hidden `<flt-semantics-placeholder>` so CanvasKit/Skwasm apps expose ARIA nodes. */
  enableFlutterSemantics(): Promise<boolean>;

  // WebView / hybrid context switching (low-level escape hatches — normal flows hide channels)
  /** @internal Low-level escape hatch: list available contexts (e.g. ["NATIVE_APP", "WEBVIEW_..."]). */
  getContexts(): Promise<string[]>;
  /** @internal Low-level escape hatch: get the current context ID. */
  getCurrentContext(): Promise<string>;
  /** @internal Low-level escape hatch: switch to a specific context by ID. */
  switchToContext(contextId: string): Promise<void>;
  /** @internal Low-level escape hatch: switch to the first available WebView context. */
  switchToWebView(): Promise<void>;
  /** @internal Low-level escape hatch: switch back to the native app context. */
  switchToNativeApp(): Promise<void>;
}

export interface PromiseAppOptions<R extends string = string> {
  platform?: Platform;
  storybook?: StorybookConfig;
  launchOptions?: LaunchOptions<R>;
  /** Optional per-flow base URL override (from `flow({ baseUrl })`) for resolving relative URLs. */
  flowBaseUrl?: string;
  /** Register an automatic teardown hook executed when the owning flow finishes (used by `app.newContext()`). */
  onRegisterCleanup?: (fn: () => Promise<void>) => void;
  /** Notify the owning runner which driver was most recently active so failure artifacts capture the failing context/tab. */
  onActiveDriver?: (driver: RawDriverService<string, R>) => void;
  /** Flow metadata forwarded to `expect` inside `app.frame()` and `app.newContext()`. */
  flowContext?: ExpectFlowContext;
  visualRegression?: {
    threshold?: number;
    maxDiffPixelRatio?: number;
    baselinesDir?: string;
    missingBaseline?: "write" | "fail";
  };
}

const describeMatcher = (matcher: BrowserRouteMatcher) =>
  typeof matcher === "string" ? matcher : matcher.toString();

/**
 * In-page: the URLs of images still loading. A `loading="lazy"` image that is not rendered or lies
 * outside the viewport is skipped (unless `includeLazy`): the browser does not load it until it is
 * scrolled to, so it would never finish.
 */
function pendingImagesScript(includeLazy: boolean): string {
  return `(() => {
    const vw = window.innerWidth, vh = window.innerHeight, out = [];
    for (const img of Array.from(document.images)) {
      if (img.complete) continue;
      if (!${includeLazy} && img.loading === "lazy") {
        if (img.getClientRects().length === 0) continue;
        const r = img.getBoundingClientRect();
        if (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
      }
      out.push(img.currentSrc || img.src);
    }
    return out;
  })()`;
}

function decodeImagesScript(maxMs: number): string {
  return `(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const imgs = Array.from(document.images).filter((img) => {
      if (!img.complete || img.naturalWidth === 0) return false;
      const r = img.getBoundingClientRect();
      return !(r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw);
    });
    return Promise.race([
      Promise.all(imgs.map((img) => img.decode().catch(() => {}))),
      new Promise((r) => setTimeout(r, ${Math.round(maxMs)})),
    ]).then(() => true);
  })()`;
}

/** Resolve a relative `openLink` URL against the flow's `baseUrl` (shared with `spana-test/effect`). */
export function resolveFlowUrl(url: string, flowBaseUrl: string | undefined): string {
  if (
    !flowBaseUrl ||
    url.startsWith("http://") ||
    url.startsWith("https://") ||
    url === "about:blank" ||
    url.startsWith("data:") ||
    url.startsWith("file:")
  ) {
    return url;
  }
  try {
    return new URL(url, flowBaseUrl).toString();
  } catch {
    return `${flowBaseUrl.replace(/\/$/, "")}/${url.replace(/^\//, "")}`;
  }
}

export function formatEvaluateCommand(fn: { toString(): string } | string): string {
  const raw = typeof fn === "string" ? fn : fn.toString();
  const compact = raw.replaceAll(/\s+/g, " ").trim();
  const snippet = compact.length > 72 ? `${compact.slice(0, 69)}...` : compact;
  return `evaluate(${snippet})`;
}

const SAME_SITE_MAP = new Map<string, BrowserCookie["sameSite"]>([
  ["strict", "Strict"],
  ["lax", "Lax"],
  ["none", "None"],
]);

function applyCookieDomain(cookie: BrowserCookie, value: string): void {
  // RFC 6265: any explicit Domain= attribute creates a domain-matching cookie across subdomains.
  // Chrome CDP Network.setCookie requires a leading dot to match subdomains (without it, CDP treats
  // it as host-only). Preserve subdomain matching by normalizing to a leading dot.
  const bare = value.replace(/^\.+/, "");
  cookie.domain = bare ? `.${bare}` : value;
  delete cookie.url;
}

const SET_COOKIE_ATTR_HANDLERS = new Map<string, (cookie: BrowserCookie, value: string) => void>([
  [
    "path",
    (cookie, v) => {
      if (v) cookie.path = v;
    },
  ],
  [
    "domain",
    (cookie, v) => {
      if (v) applyCookieDomain(cookie, v);
    },
  ],
  [
    "httponly",
    (cookie) => {
      cookie.httpOnly = true;
    },
  ],
  [
    "secure",
    (cookie) => {
      cookie.secure = true;
    },
  ],
  [
    "samesite",
    (cookie, v) => {
      const sameSite = SAME_SITE_MAP.get(v.toLowerCase());
      if (sameSite) cookie.sameSite = sameSite;
    },
  ],
  [
    "max-age",
    (cookie, v) => {
      const sec = Number.parseInt(v, 10);
      if (Number.isFinite(sec)) cookie.expires = Math.floor(Date.now() / 1000) + sec;
    },
  ],
  [
    "expires",
    (cookie, v) => {
      const ts = Date.parse(v);
      if (Number.isFinite(ts)) cookie.expires = Math.floor(ts / 1000);
    },
  ],
]);

function applySetCookieAttribute(cookie: BrowserCookie, attr: string): void {
  const [rawK, ...rest] = attr.split("=");
  const k = (rawK ?? "").trim().toLowerCase();
  const handler = SET_COOKIE_ATTR_HANDLERS.get(k);
  if (handler) handler(cookie, rest.join("=").trim());
}

export function parseSetCookieHeader(headerValue: string, originUrl: URL): BrowserCookie | null {
  const parts = headerValue.split(";").map((p) => p.trim());
  const first = parts[0];
  if (!first) return null;
  const eqIdx = first.indexOf("=");
  if (eqIdx <= 0) return null;
  const cookie: BrowserCookie = {
    name: first.slice(0, eqIdx).trim(),
    value: first.slice(eqIdx + 1).trim(),
    url: `${originUrl.origin}/`,
    path: "/",
  };
  for (const attr of parts.slice(1)) {
    applySetCookieAttribute(cookie, attr);
  }
  return cookie;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type MultipartFieldValue = NonNullable<BrowserRequestOptions["multipart"]>[string];
type MultipartFilePart = { name: string; mimeType?: string; buffer: Buffer | Uint8Array };

function isBlobValue(val: unknown): val is Blob {
  return Object.prototype.toString.call(val) === "[object Blob]";
}

function isFormDataValue(val: unknown): val is FormData {
  return Object.prototype.toString.call(val) === "[object FormData]";
}

function isMultipartFilePart(val: MultipartFieldValue): val is MultipartFilePart {
  return typeof val === "object" && "buffer" in val && "name" in val;
}

function hasHeaderIgnoreCase(headers: Record<string, string>, lowerName: string): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === lowerName);
}

function stripHeaderIgnoreCase(headers: Record<string, string>, lowerName: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) delete headers[key];
  }
}

function applyQueryParams(url: URL, query: BrowserRequestOptions["query"]): void {
  if (!query) return;
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
}

function buildMultipartFormData(
  multipart: NonNullable<BrowserRequestOptions["multipart"]>,
): FormData {
  const form = new FormData();
  for (const [fieldName, fieldVal] of Object.entries(multipart)) {
    if (isBlobValue(fieldVal)) {
      form.append(fieldName, fieldVal);
    } else if (isMultipartFilePart(fieldVal)) {
      const blob = new Blob([new Uint8Array(fieldVal.buffer)], {
        type: fieldVal.mimeType ?? "application/octet-stream",
      });
      form.append(fieldName, blob, fieldVal.name);
    } else {
      form.append(fieldName, String(fieldVal));
    }
  }
  return form;
}

function prepareBrowserRequestBody(
  init: BrowserRequestOptions | undefined,
  baseHeaders: Record<string, string>,
): RequestInit["body"] {
  if (init?.multipart) {
    // Remove any explicit content-type so fetch generates the multipart boundary
    stripHeaderIgnoreCase(baseHeaders, "content-type");
    return buildMultipartFormData(init.multipart);
  }
  const body = init?.body;
  if (body === undefined) return undefined;
  if (typeof body === "string" || isFormDataValue(body) || isBlobValue(body)) {
    return body;
  }
  if (Predicate.isUint8Array(body)) {
    return new Uint8Array(body);
  }
  if (!hasHeaderIgnoreCase(baseHeaders, "content-type")) {
    baseHeaders["content-type"] = "application/json";
  }
  return JSON.stringify(body);
}

function extractRawSetCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

async function syncBrowserResponseCookies<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  headers: Headers,
  currentUrl: URL,
): Promise<void> {
  if (!driver.setCookies) return;
  const parsedCookies = extractRawSetCookies(headers)
    .map((line) => parseSetCookieHeader(line, currentUrl))
    .filter((c): c is BrowserCookie => c !== null);
  if (parsedCookies.length > 0) {
    await runEffectPromise(driver.setCookies(parsedCookies)).catch(() => {});
  }
}

async function buildRequestHopHeaders<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  baseHeaders: Record<string, string>,
  hasExplicitCookie: boolean,
  currentUrl: URL,
): Promise<Record<string, string>> {
  const hopHeaders = { ...baseHeaders };
  if (hasExplicitCookie || !driver.getCookies) return hopHeaders;
  const cookies = await runEffectPromise(driver.getCookies([currentUrl.toString()])).catch(
    () => [],
  );
  if (cookies.length > 0) {
    hopHeaders["cookie"] = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  }
  return hopHeaders;
}

function shouldSwitchRedirectToGet(status: number, method: string): boolean {
  return status === 303 || ((status === 301 || status === 302) && method === "POST");
}

const BrowserJsonFromString = Schema.fromJsonString(Schema.Json);

function tryParseJsonOrFallback(rawText: string): Schema.Json {
  return Option.getOrElse(Schema.decodeOption(BrowserJsonFromString)(rawText), () => rawText);
}

function parseBrowserResponseData(rawText: string, contentType: string): Schema.Json {
  if (contentType.includes("application/json")) {
    return tryParseJsonOrFallback(rawText);
  }
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return tryParseJsonOrFallback(rawText);
  }
  return rawText;
}

async function executeBrowserRequestHops<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  startUrl: URL,
  startMethod: string,
  baseHeaders: Record<string, string>,
  initialBody: RequestInit["body"],
  init: BrowserRequestOptions | undefined,
): Promise<{ res: Response; finalUrl: URL }> {
  const hasExplicitCookie = hasHeaderIgnoreCase(baseHeaders, "cookie");
  const maxRedirects = Math.max(0, init?.maxRedirects ?? 10);

  const runHop = async (
    hop: number,
    currentUrl: URL,
    currentMethod: string,
    requestBody: RequestInit["body"],
  ): Promise<{ res: Response; finalUrl: URL }> => {
    const hopHeaders = await buildRequestHopHeaders(
      driver,
      baseHeaders,
      hasExplicitCookie,
      currentUrl,
    );
    const res = await fetch(currentUrl.toString(), {
      method: currentMethod,
      headers: hopHeaders,
      redirect: "manual",
      ...ifDefined(requestBody, (v) => ({ body: v })),
      ...ifTruthy(init?.signal, (signal) => ({ signal })),
    });

    // Sync any Set-Cookie headers on EVERY hop (including 3xx redirects!) back into the browser context (2.12)
    await syncBrowserResponseCookies(driver, res.headers, currentUrl);

    const location = res.headers.get("location");
    if (!REDIRECT_STATUSES.has(res.status) || !location || hop >= maxRedirects) {
      return { res, finalUrl: currentUrl };
    }

    const nextUrl = new URL(location, currentUrl);
    if (shouldSwitchRedirectToGet(res.status, currentMethod)) {
      stripHeaderIgnoreCase(baseHeaders, "content-type");
      return runHop(hop + 1, nextUrl, "GET", undefined);
    }
    return runHop(hop + 1, nextUrl, currentMethod, requestBody);
  };

  return runHop(0, startUrl, startMethod, initialBody);
}

async function openSnapshotBlankPage<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  openResolvedLink: (url: string) => Promise<void>,
  origin: string,
  fallback: string,
): Promise<void> {
  // An empty page on `origin`, answered by spana (the app does not boot there), so storage
  // can be written or cleared without the app reading it first (2.42).
  const blank = `${origin}/__spana_snapshot__`;
  if (!driver.mockNetwork || !driver.unroute) {
    await openResolvedLink(fallback);
    return;
  }
  await runEffectPromise(
    driver.mockNetwork(blank, {
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>spana snapshot</title>",
    }),
  );
  try {
    await openResolvedLink(blank);
  } finally {
    await runEffectPromise(driver.unroute(blank));
  }
}

async function captureStateSnapshot<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  setup: () => Promise<void>,
): Promise<StateSnapshot> {
  await setup();
  const [page, cookies, credentials] = await Promise.all([
    runEffectPromise(
      driver.evaluate<Omit<StateSnapshot, "cookies" | "credentials">>(CAPTURE_STATE_SCRIPT),
    ),
    driver.getCookies ? runEffectPromise(driver.getCookies()) : [],
    driver.getVirtualCredentials
      ? runEffectPromise(driver.getVirtualCredentials()).catch(() => [])
      : [],
  ]);
  return { ...page, cookies, credentials };
}

async function restoreStateSnapshot<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  openResolvedLink: (url: string) => Promise<void>,
  saved: StateSnapshot,
): Promise<void> {
  if (saved.cookies.length > 0 && driver.setCookies) {
    await runEffectPromise(driver.setCookies(saved.cookies));
  }
  const addCred = driver.addVirtualCredential;
  if (addCred) {
    await saved.credentials.reduce<Promise<void>>((chain, c) => {
      const privateKey = c.privateKey;
      if (!privateKey) return chain;
      return chain.then(() => runEffectPromise(addCred({ ...c, privateKey })));
    }, Promise.resolve());
  }
  // Storage can only be written on its own origin: write it on an empty page there, then
  // open the page setup ended on once, so the app boots with its state.
  await openSnapshotBlankPage(driver, openResolvedLink, saved.origin, saved.href);
  await runEffectPromise(driver.evaluate(buildRestoreStateScript(saved)));
  await openResolvedLink(saved.href);
}

async function clearInvalidatedSnapshot<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  openResolvedLink: (url: string) => Promise<void>,
  origin: string,
): Promise<void> {
  // The saved session is gone (signed out, expired): clear what the restore put in place
  // (cookies, storage, passkeys), then set up again and replace the snapshot.
  await openSnapshotBlankPage(driver, openResolvedLink, origin, "about:blank");
  await runEffectPromise(driver.evaluate(CLEAR_ORIGIN_STATE_SCRIPT)).catch(() => {});
  if (driver.clearCookies) await runEffectPromise(driver.clearCookies()).catch(() => {});
  if (driver.clearVirtualCredentials) {
    await runEffectPromise(driver.clearVirtualCredentials()).catch(() => {});
  }
}

interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CanvasStableConfig {
  quietMs: number;
  timeout: number;
  intervalMs: number;
  maxDiffPixelRatio: number;
  threshold: number;
}

function resolveCanvasStableConfig(opts?: {
  quietMs?: number;
  timeout?: number;
  intervalMs?: number;
  maxDiffPixelRatio?: number;
  threshold?: number;
}): CanvasStableConfig {
  return {
    quietMs: opts?.quietMs ?? 200,
    timeout: opts?.timeout ?? 5000,
    intervalMs: opts?.intervalMs ?? 50,
    maxDiffPixelRatio: opts?.maxDiffPixelRatio ?? 0.001,
    threshold: opts?.threshold ?? 0.05,
  };
}

function hasPositiveBounds(bounds: ElementRect | undefined): bounds is ElementRect {
  return bounds !== undefined && bounds.width > 0 && bounds.height > 0;
}

async function captureCanvasFrame<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  bounds: ElementRect | undefined,
): Promise<Uint8Array> {
  const usableBounds = hasPositiveBounds(bounds) ? bounds : undefined;
  if (usableBounds && typeof driver.takeClippedScreenshot === "function") {
    return await runEffectPromise(driver.takeClippedScreenshot(usableBounds));
  }
  const full = await runEffectPromise(driver.takeVisualScreenshot ?? driver.takeScreenshot);
  if (usableBounds && full.byteLength > 0) {
    return await cropToElement(full, usableBounds);
  }
  return full;
}

async function pollCanvasUntilStable(
  capture: () => Promise<Uint8Array>,
  cfg: CanvasStableConfig,
): Promise<void> {
  const deadline = Date.now() + cfg.timeout;
  const pollCanvas = async (prev: Uint8Array, stableSince: number): Promise<void> => {
    if (Date.now() >= deadline) {
      throw new Error(
        `Canvas did not stabilize within ${cfg.timeout}ms (quietMs=${cfg.quietMs}, maxDiffPixelRatio=${cfg.maxDiffPixelRatio})`,
      );
    }
    await new Promise((r) => setTimeout(r, Math.min(cfg.intervalMs, deadline - Date.now())));
    const next = await capture();
    if (prev.byteLength === 0 || next.byteLength === 0) return;
    const diff = compareScreenshots(prev, next, {
      threshold: cfg.threshold,
      maxDiffPixelRatio: cfg.maxDiffPixelRatio,
    });
    if (diff.match && Date.now() - stableSince >= cfg.quietMs) return;
    return pollCanvas(next, diff.match ? stableSince : Date.now());
  };
  return pollCanvas(await capture(), Date.now());
}

const RECORDED_RAW_PAGE_METHODS = new Set([
  "goto",
  "reload",
  "click",
  "dblclick",
  "fill",
  "hover",
  "press",
  "type",
  "check",
  "uncheck",
  "selectOption",
  "setInputFiles",
  "waitForURL",
  "waitForResponse",
  "waitForSelector",
  "evaluate",
]);

type ProxyMethodFn = (this: object, ...args: unknown[]) => BrowserCallbackReturn;

function isCallableMethod(value: unknown): value is ProxyMethodFn {
  return typeof value === "function";
}

function hasPageNavigationMethods(rawPage: object): boolean {
  return (
    "goto" in rawPage &&
    typeof rawPage.goto === "function" &&
    "click" in rawPage &&
    typeof rawPage.click === "function"
  );
}

function wrapRawPageWithStepRecording<PageType>(
  rawPage: PageType,
  recorder?: StepRecorder,
): PageType {
  if (!recorder || !rawPage || typeof rawPage !== "object") return rawPage;
  // Only proxy Playwright-like Page objects (leave direct CDP descriptor objects untouched)
  if (!hasPageNavigationMethods(rawPage)) {
    return rawPage;
  }
  return new Proxy(rawPage, {
    get(target, prop, receiver) {
      if (prop === "then") return undefined;
      const value: unknown = Reflect.get(target, prop, receiver);
      if (!isCallableMethod(value)) return value;
      if (typeof prop === "string" && RECORDED_RAW_PAGE_METHODS.has(prop)) {
        return (...callArgs: unknown[]) => {
          const argHint =
            typeof callArgs[0] === "string"
              ? callArgs[0].length > 60
                ? `${callArgs[0].slice(0, 57)}...`
                : callArgs[0]
              : undefined;
          const cmd = argHint ? `page.${prop}(${JSON.stringify(argHint)})` : `page.${prop}`;
          return recorder.runStep(cmd, () => Promise.resolve(value.apply(target, callArgs)), {
            captureScreenshot: false,
          });
        };
      }
      return value.bind(target);
    },
  });
}

function unsupportedWebFeature(feature: string) {
  return Effect.fail(
    new DriverError({ message: `${feature}() is only supported on the web platform` }),
  );
}

function optionalMethod<A extends unknown[], Ret>(
  name: string,
  method: ((...args: A) => Effect.Effect<Ret, DriverError>) | undefined,
): (...args: A) => Effect.Effect<Ret, DriverError> {
  return method ?? ((..._args: A) => unsupportedWebFeature(name));
}

function parseClockTime(time?: Date | number | string): number {
  if (time === undefined) return Date.now();
  if (Predicate.isDate(time)) return time.getTime();
  if (typeof time === "number") return time;
  const parsed = Date.parse(time);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function makeClosedContextError(): DriverError {
  return new DriverError({ message: "Browser context closed" });
}

const CLOSED_PROXY_SUBOBJECTS = new Set<PropertyKey>(["request", "clock", "keyboard", "mouse"]);
const CLOSED_PROXY_SYNC_METHODS = new Set<PropertyKey>(["getPage", "cdp", "onRequest", "frame"]);

const TAP_LIKE_STEP = /^(tap|tapXY|doubleTap|longPress|longPressXY|mouse\.click)\b/;

export function createPromiseApp<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  appId: string,
  config: CoordinatorConfig,
  recorder?: StepRecorder,
  options: PromiseAppOptions<R> = {},
): PromiseApp<T, R> {
  const coord = createCoordinator<T, R>(driver, config);
  const platform =
    options.platform ??
    (appId.startsWith("http://") || appId.startsWith("https://") ? "web" : undefined);

  const unsupportedNetworkFeature = async (name: string): Promise<never> => {
    const target = platform ?? (await runEffectPromise(driver.getDeviceInfo)).platform;
    throw new DriverError({
      message: `${name}() is not supported on ${target} with the current driver`,
    });
  };

  const runStep = <A>(
    command: string,
    action: () => Promise<A>,
    opts?: { selector?: unknown; captureScreenshot?: boolean },
  ) => {
    options.onActiveDriver?.(driver);
    const tapMethod = TAP_LIKE_STEP.exec(command)?.[1];
    if (tapMethod) warnIfInRetryScope(tapMethod);
    const traced = () =>
      runEffectPromise(
        withDriverSpan(
          Effect.tryPromise({
            try: action,
            catch: (error) => {
              if (
                Schema.is(ElementNotFoundError)(error) ||
                Schema.is(TextMismatchError)(error) ||
                Schema.is(WaitTimeoutError)(error) ||
                Schema.is(DriverError)(error) ||
                Schema.is(DeviceDisconnectedError)(error) ||
                Schema.is(AppCrashedError)(error) ||
                Schema.is(AppNotInstalledError)(error) ||
                Schema.is(ConfigError)(error)
              ) {
                return error;
              }
              return new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
                cause: error,
              });
            },
          }),
          {
            service: "App",
            method: command.split("(")[0] ?? command,
          },
        ),
      );
    return recorder ? recorder.runStep(command, traced, opts) : traced();
  };

  const runDeviceStep = <A extends unknown[]>(
    name: string,
    method: ((...args: A) => Effect.Effect<void, DriverError>) | undefined,
    ...args: A
  ) =>
    runStep(name, async () => {
      if (!method) {
        const target = platform ?? (await runEffectPromise(driver.getDeviceInfo)).platform;
        throw new DriverError({ message: `${name}() is not supported on ${target}` });
      }
      await runEffectPromise(method(...args));
    });

  const runScreenshotStep = (
    command: string,
    action: () => Promise<Uint8Array>,
    opts?: { selector?: unknown; name?: string },
  ) => (recorder ? recorder.runScreenshotStep(command, action, opts) : action());

  const getCurrentUrl = async (): Promise<string> => {
    if (driver.getUrl) {
      return runEffectPromise(driver.getUrl());
    }
    return runEffectPromise(
      driver
        .evaluate<string>(
          "typeof window !== 'undefined' && window.location ? String(window.location.href || '') : ''",
        )
        .pipe(
          Effect.tapError((error) => Effect.logDebug(`app.getUrl fallback: ${String(error)}`)),
          Effect.orElseSucceed(() => ""),
        ),
    );
  };

  const resolveRequestUrl = async (rawUrl: string): Promise<URL> => {
    if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
      return new URL(rawUrl);
    }
    const pageUrl = await getCurrentUrl();
    const base =
      pageUrl && (pageUrl.startsWith("http://") || pageUrl.startsWith("https://"))
        ? pageUrl
        : appId.startsWith("http://") || appId.startsWith("https://")
          ? appId
          : "http://localhost";
    return new URL(rawUrl, base);
  };

  const performBrowserRequest = async <Res = unknown>(
    method: string,
    rawUrl: string,
    init?: BrowserRequestOptions,
  ): Promise<BrowserRequestResponse<Res>> => {
    const startUrl = await resolveRequestUrl(rawUrl);
    applyQueryParams(startUrl, init?.query);

    const baseHeaders = { ...init?.headers };
    const requestBody = prepareBrowserRequestBody(init, baseHeaders);
    const { res, finalUrl } = await executeBrowserRequestHops(
      driver,
      startUrl,
      method.toUpperCase(),
      baseHeaders,
      requestBody,
      init,
    );

    const rawText = await res.text();
    const data = parseBrowserResponseData(rawText, res.headers.get("content-type") ?? "");

    return {
      status: res.status,
      statusText: res.statusText,
      ok: res.ok,
      url: res.url || finalUrl.toString(),
      headers: res.headers,
      data: uncheckedCast<Res>(data),
      text: async () => rawText,
      json: async <U = Res>() =>
        uncheckedCast<U>(Schema.decodeSync(BrowserJsonFromString)(rawText)),
    };
  };

  const requestClient: BrowserRequestClient = {
    fetch: <Res = unknown>(url: string, init?: BrowserRequestOptions & { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      return runStep(`request.${method}(${url})`, () =>
        performBrowserRequest<Res>(method, url, init),
      );
    },
    get: <Res = unknown>(url: string, opts?: BrowserRequestOptions) =>
      runStep(`request.GET(${url})`, () => performBrowserRequest<Res>("GET", url, opts)),
    post: <Res = unknown>(
      url: string,
      body?: BrowserRequestOptions["body"],
      opts?: BrowserRequestOptions,
    ) =>
      runStep(`request.POST(${url})`, () =>
        performBrowserRequest<Res>("POST", url, { ...opts, body }),
      ),
    put: <Res = unknown>(
      url: string,
      body?: BrowserRequestOptions["body"],
      opts?: BrowserRequestOptions,
    ) =>
      runStep(`request.PUT(${url})`, () =>
        performBrowserRequest<Res>("PUT", url, { ...opts, body }),
      ),
    patch: <Res = unknown>(
      url: string,
      body?: BrowserRequestOptions["body"],
      opts?: BrowserRequestOptions,
    ) =>
      runStep(`request.PATCH(${url})`, () =>
        performBrowserRequest<Res>("PATCH", url, { ...opts, body }),
      ),
    delete: <Res = unknown>(url: string, opts?: BrowserRequestOptions) =>
      runStep(`request.DELETE(${url})`, () => performBrowserRequest<Res>("DELETE", url, opts)),
  };

  type ClockMode = "running" | "fixed" | "paused";
  let clockInitVersion = 0;

  const buildFakeClockScript = (
    initialMs: number,
    mode: ClockMode,
    version: number,
  ): string => `(() => {
    if (window.__spanaClockInitVersion && window.__spanaClockInitVersion > ${version}) return;
    window.__spanaClockInitVersion = ${version};
    if (window.__spanaClock) {
      window.__spanaClock.configure(${initialMs}, ${JSON.stringify(mode)});
      return;
    }
    const OrigDate = window.Date;
    const origDateNow = OrigDate.now.bind(OrigDate);
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    const origSetInterval = window.setInterval.bind(window);
    const origClearInterval = window.clearInterval.bind(window);
    const origRAF = typeof window.requestAnimationFrame === "function" ? window.requestAnimationFrame.bind(window) : null;
    const origCancelRAF = typeof window.cancelAnimationFrame === "function" ? window.cancelAnimationFrame.bind(window) : null;
    const origPerfNow = window.performance && typeof window.performance.now === "function"
      ? window.performance.now.bind(window.performance)
      : null;

    let installed = true;
    let clockMode = ${JSON.stringify(mode)};
    let fakeNow = ${initialMs};
    let realAnchor = origDateNow();
    let nextTimerId = 100000;
    const timers = new Map();
    const basePerf = origPerfNow ? origPerfNow() : 0;
    const baseEpoch = ${initialMs};

    const currentNow = () => {
      if (!installed) return origDateNow();
      if (clockMode === "running") {
        return fakeNow + Math.max(0, origDateNow() - realAnchor);
      }
      return fakeNow;
    };

    const currentPerfNow = () => {
      if (!installed) return origPerfNow ? origPerfNow() : 0;
      return basePerf + (currentNow() - baseEpoch);
    };

    const syncFakeNow = () => {
      if (clockMode === "running") {
        const now = origDateNow();
        fakeNow += Math.max(0, now - realAnchor);
        realAnchor = now;
      }
      return fakeNow;
    };

    const clearNativeHandle = (entry) => {
      if (entry.nativeHandle !== null) {
        origClearTimeout(entry.nativeHandle);
        entry.nativeHandle = null;
      }
    };

    const scheduleNativeIfRunning = (entry) => {
      clearNativeHandle(entry);
      if (!installed || clockMode !== "running") return;
      const delay = Math.max(0, entry.due - currentNow());
      entry.nativeHandle = origSetTimeout(() => {
        entry.nativeHandle = null;
        if (!installed || !timers.has(entry.id) || clockMode !== "running") return;
        syncFakeNow();
        if (entry.interval !== null) {
          entry.due = currentNow() + entry.interval;
          scheduleNativeIfRunning(entry);
        } else {
          timers.delete(entry.id);
        }
        try {
          if (typeof entry.fn === "function") {
            if (entry.isRaf) entry.fn(currentPerfNow());
            else entry.fn(...entry.args);
          }
        } catch {}
      }, delay);
    };

    function FakeDate(...args) {
      if (!(this instanceof FakeDate)) {
        return new OrigDate(currentNow()).toString();
      }
      if (args.length === 0) return new OrigDate(currentNow());
      return new OrigDate(...args);
    }
    FakeDate.prototype = OrigDate.prototype;
    FakeDate.now = () => currentNow();
    FakeDate.parse = OrigDate.parse;
    FakeDate.UTC = OrigDate.UTC;
    Object.setPrototypeOf(FakeDate, OrigDate);
    window.Date = FakeDate;

    if (window.performance) {
      try {
        window.performance.now = () => currentPerfNow();
      } catch {}
    }

    window.setTimeout = (fn, delay = 0, ...args) => {
      if (!installed) return origSetTimeout(fn, delay, ...args);
      const id = nextTimerId++;
      const d = Math.max(0, Number(delay) || 0);
      const entry = { id, fn, args, due: currentNow() + d, interval: null, isRaf: false, nativeHandle: null };
      timers.set(id, entry);
      scheduleNativeIfRunning(entry);
      return id;
    };
    window.clearTimeout = (id) => {
      const entry = timers.get(id);
      if (entry) {
        clearNativeHandle(entry);
        timers.delete(id);
      }
      origClearTimeout(id);
    };
    window.setInterval = (fn, delay = 0, ...args) => {
      if (!installed) return origSetInterval(fn, delay, ...args);
      const id = nextTimerId++;
      const d = Math.max(1, Number(delay) || 1);
      const entry = { id, fn, args, due: currentNow() + d, interval: d, isRaf: false, nativeHandle: null };
      timers.set(id, entry);
      scheduleNativeIfRunning(entry);
      return id;
    };
    window.clearInterval = (id) => {
      const entry = timers.get(id);
      if (entry) {
        clearNativeHandle(entry);
        timers.delete(id);
      }
      origClearInterval(id);
    };
    if (origRAF) {
      window.requestAnimationFrame = (cb) => {
        if (!installed) return origRAF(cb);
        const id = nextTimerId++;
        const entry = { id, fn: cb, args: [], due: currentNow() + 16, interval: null, isRaf: true, nativeHandle: null };
        timers.set(id, entry);
        scheduleNativeIfRunning(entry);
        return id;
      };
      window.cancelAnimationFrame = (id) => {
        const entry = timers.get(id);
        if (entry) {
          clearNativeHandle(entry);
          timers.delete(id);
        }
        if (origCancelRAF) origCancelRAF(id);
      };
    }

    const advance = (deltaMs, oncePerTimer) => {
      const startNow = syncFakeNow();
      const targetTime = startNow + Math.max(0, Number(deltaMs) || 0);
      const prevMode = clockMode;
      clockMode = prevMode === "running" ? "paused" : prevMode;
      const firedOnce = oncePerTimer ? new Set() : null;

      while (true) {
        let next = null;
        for (const t of timers.values()) {
          if (firedOnce && firedOnce.has(t.id)) continue;
          if (t.due <= targetTime && (!next || t.due < next.due)) next = t;
        }
        if (!next) break;
        clearNativeHandle(next);
        fakeNow = next.due;
        if (next.interval !== null) {
          if (oncePerTimer) {
            firedOnce.add(next.id);
            const steps = Math.floor((targetTime - next.due) / next.interval) + 1;
            next.due += steps * next.interval;
          } else {
            next.due += next.interval;
          }
        } else {
          timers.delete(next.id);
        }
        try {
          if (typeof next.fn === "function") {
            if (next.isRaf) next.fn(currentPerfNow());
            else next.fn(...next.args);
          }
        } catch {}
      }

      fakeNow = targetTime;
      realAnchor = origDateNow();
      clockMode = prevMode;
      if (clockMode === "running") {
        for (const t of timers.values()) {
          scheduleNativeIfRunning(t);
        }
      }
      return fakeNow;
    };

    window.__spanaClock = {
      configure(ms, nextMode) {
        fakeNow = ms;
        realAnchor = origDateNow();
        clockMode = nextMode;
        for (const t of timers.values()) {
          if (clockMode === "running") scheduleNativeIfRunning(t);
          else clearNativeHandle(t);
        }
      },
      now() {
        return currentNow();
      },
      mode() {
        return clockMode;
      },
      setFixedTime(ms) {
        this.configure(ms, "fixed");
        return fakeNow;
      },
      pauseAt(ms) {
        this.configure(ms, "paused");
        return fakeNow;
      },
      fastForward(ms) {
        return advance(ms, true);
      },
      runFor(ms) {
        return advance(ms, false);
      },
      resume() {
        if (clockMode === "paused" || clockMode === "fixed") {
          realAnchor = origDateNow();
          clockMode = "running";
          for (const t of timers.values()) {
            scheduleNativeIfRunning(t);
          }
          return { restored: false, now: fakeNow };
        }
        installed = false;
        for (const t of timers.values()) clearNativeHandle(t);
        timers.clear();
        window.Date = OrigDate;
        window.setTimeout = origSetTimeout;
        window.clearTimeout = origClearTimeout;
        window.setInterval = origSetInterval;
        window.clearInterval = origClearInterval;
        if (origRAF) window.requestAnimationFrame = origRAF;
        if (origCancelRAF) window.cancelAnimationFrame = origCancelRAF;
        if (window.performance && origPerfNow) {
          try { window.performance.now = origPerfNow; } catch {}
        }
        delete window.__spanaClock;
        return { restored: true, now: origDateNow() };
      },
    };
  })();`;

  const persistClockInitScript = async (ms: number, mode: ClockMode | null) => {
    const script = mode === null ? null : buildFakeClockScript(ms, mode, ++clockInitVersion);
    if (driver.setClockInitScript) {
      await runEffectPromise(driver.setClockInitScript(script));
    } else if (script && driver.addInitScript) {
      await runEffectPromise(driver.addInitScript(script));
    }
    return script;
  };

  const clockClient: BrowserClock = {
    install: (opts) =>
      runStep("clock.install", async () => {
        const initialMs = parseClockTime(opts?.time);
        const script = await persistClockInitScript(initialMs, "running");
        await runEffectPromise(
          driver.evaluate(script ?? buildFakeClockScript(initialMs, "running", ++clockInitVersion)),
        ).catch(() => {});
      }),
    setFixedTime: (time) =>
      runStep("clock.setFixedTime", async () => {
        const ms = parseClockTime(time);
        const script = await persistClockInitScript(ms, "fixed");
        await runEffectPromise(
          driver.evaluate(script ?? buildFakeClockScript(ms, "fixed", ++clockInitVersion)),
        ).catch(() => {});
      }),
    pauseAt: (time) =>
      runStep("clock.pauseAt", async () => {
        const ms = parseClockTime(time);
        const script = await persistClockInitScript(ms, "paused");
        await runEffectPromise(
          driver.evaluate(script ?? buildFakeClockScript(ms, "paused", ++clockInitVersion)),
        ).catch(() => {});
      }),
    fastForward: (ticks) =>
      runStep(`clock.fastForward(${ticks})`, async () => {
        const nextState = await runEffectPromise(
          driver.evaluate<{ now: number; mode: ClockMode } | null | undefined>(
            `(() => { if (!window.__spanaClock) throw new Error("Call app.clock.install() before app.clock.fastForward()"); const now = window.__spanaClock.fastForward(${ticks || 0}); return { now, mode: window.__spanaClock.mode() }; })()`,
          ),
        );
        if (nextState && typeof nextState.now === "number") {
          await persistClockInitScript(nextState.now, nextState.mode);
        }
      }),
    runFor: (ticks) =>
      runStep(`clock.runFor(${ticks})`, async () => {
        const nextState = await runEffectPromise(
          driver.evaluate<{ now: number; mode: ClockMode } | null | undefined>(
            `(() => { if (!window.__spanaClock) throw new Error("Call app.clock.install() before app.clock.runFor()"); const now = window.__spanaClock.runFor(${ticks || 0}); return { now, mode: window.__spanaClock.mode() }; })()`,
          ),
        );
        if (nextState && typeof nextState.now === "number") {
          await persistClockInitScript(nextState.now, nextState.mode);
        }
      }),
    nextFrame: (count = 1) =>
      runStep(`clock.nextFrame(${count})`, async () => {
        const frames = Math.max(1, Math.round(count));
        const nextState = await runEffectPromise(
          driver.evaluate<{ now: number; mode: ClockMode } | null>(
            `(async () => {
              if (window.__spanaClock) {
                for (let i = 0; i < ${frames}; i++) {
                  window.__spanaClock.runFor(16);
                }
                return { now: window.__spanaClock.now(), mode: window.__spanaClock.mode() };
              }
              if (typeof requestAnimationFrame === "function") {
                for (let i = 0; i < ${frames}; i++) {
                  await new Promise((r) => requestAnimationFrame(() => r()));
                }
              }
              return null;
            })()`,
          ),
        );
        if (nextState && typeof nextState.now === "number") {
          await persistClockInitScript(nextState.now, nextState.mode);
        }
      }),
    resume: () =>
      runStep("clock.resume", async () => {
        const res = await runEffectPromise(
          driver.evaluate<{ restored: boolean; now: number } | null>(
            `(() => { if (!window.__spanaClock) return null; return window.__spanaClock.resume(); })()`,
          ),
        ).catch(() => null);
        if (!res || res.restored) {
          await persistClockInitScript(0, null);
        } else {
          await persistClockInitScript(res.now, "running");
        }
      }),
  };

  const keyboardClient: BrowserKeyboard = {
    down: (key) =>
      runStep(`keyboard.down(${key})`, () =>
        runEffectPromise(optionalMethod("keyboard.down", driver.keyDown)(key)),
      ),
    up: (key) =>
      runStep(`keyboard.up(${key})`, () =>
        runEffectPromise(optionalMethod("keyboard.up", driver.keyUp)(key)),
      ),
    press: (key) => runStep(`keyboard.press(${key})`, () => runEffectPromise(coord.pressKey(key))),
    type: (text, opts) =>
      runStep("keyboard.type", async () => {
        if (driver.typeText) {
          await runEffectPromise(driver.typeText(text, opts));
          return;
        }
        const chars = Array.from(text);
        const typeAt = async (index: number): Promise<void> => {
          const ch = chars[index];
          if (ch === undefined) return;
          await runEffectPromise(driver.pressKey(ch));
          if (opts?.delay && opts.delay > 0) {
            await new Promise((r) => setTimeout(r, opts.delay));
          }
          return typeAt(index + 1);
        };
        await typeAt(0);
      }),
    insertText: (text) =>
      runStep("keyboard.insertText", () => runEffectPromise(coord.inputText(text))),
  };

  const mouseClient: BrowserMouse = {
    move: (x, y, opts) =>
      runStep(`mouse.move(${x},${y})`, () =>
        runEffectPromise(optionalMethod("mouse.move", driver.hoverAtCoordinate)(x, y, opts)),
      ),
    down: (
      x?: number | { button?: "left" | "right" | "middle" },
      y?: number,
      opts?: { button?: "left" | "right" | "middle" },
    ) =>
      runStep(typeof x === "number" ? `mouse.down(${x},${y})` : "mouse.down()", () =>
        runEffectPromise(optionalMethod("mouse.down", driver.mouseDown)(x, y, opts)),
      ),
    up: (
      x?: number | { button?: "left" | "right" | "middle" },
      y?: number,
      opts?: { button?: "left" | "right" | "middle" },
    ) =>
      runStep(typeof x === "number" ? `mouse.up(${x},${y})` : "mouse.up()", () =>
        runEffectPromise(optionalMethod("mouse.up", driver.mouseUp)(x, y, opts)),
      ),
    click: (x, y) => runStep(`mouse.click(${x},${y})`, () => runEffectPromise(coord.tapXY(x, y))),
    wheel: (deltaX, deltaY, opts) =>
      runStep(`mouse.wheel(${deltaX},${deltaY})`, async () => {
        const x = opts?.x ?? 0;
        const y = opts?.y ?? 0;
        if (driver.mouseWheel) {
          await runEffectPromise(driver.mouseWheel(x, y, deltaX, deltaY));
          return;
        }
        await runEffectPromise(
          driver.evaluate(
            `(() => {
              const target = (typeof document !== "undefined" && document.elementFromPoint(${x}, ${y})) || document.body || window;
              if (target && typeof target.dispatchEvent === "function") {
                target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: ${x}, clientY: ${y}, deltaX: ${deltaX}, deltaY: ${deltaY} }));
              }
            })()`,
          ),
        );
      }),
  };

  const appExpect = createPromiseExpect<T, R>(
    driver,
    config,
    recorder,
    options.flowContext,
    options.visualRegression,
  );

  const openResolvedLink = (url: string): Promise<void> =>
    runStep(
      "openLink",
      () => runEffectPromise(driver.openLink(resolveFlowUrl(url, options.flowBaseUrl))),
      {
        selector: { url },
        captureScreenshot: true,
      },
    );

  // The existing unchecked generic Promise API has one type boundary. Keep it at the raw
  // evaluation edge; the native API returns unknown / decodes a Schema instead.
  const evalEffect = <V>(
    script: ((...args: never[]) => V | Promise<V>) | string,
    ...args: unknown[]
  ): Effect.Effect<Awaited<V>, DriverError> =>
    driver
      .evaluate(
        typeof script === "string"
          ? script
          : uncheckedCast<Parameters<typeof driver.evaluate>[0]>(script),
        ...args,
      )
      .pipe(Effect.map((value) => uncheckedCast<Awaited<V>>(value)));
  const evalDriver = <V>(
    script: ((...args: never[]) => V | Promise<V>) | string,
    ...args: unknown[]
  ): Promise<Awaited<V>> => runEffectPromise(evalEffect<V>(script, ...args));

  const appObj: PromiseApp<T, R> = {
    setGeolocation: (point) => runDeviceStep("setGeolocation", driver.setGeolocation, point),
    // Direct CDP has no driver clock: the fake clock started at `time` moves Date the same way.
    setSystemTime: (time) =>
      driver.setSystemTime || platform !== "web"
        ? runDeviceStep("setSystemTime", driver.setSystemTime, time)
        : clockClient.install({ time }),
    grantPermission: (permission, opts) =>
      runStep("grantPermission", async () => {
        if (!driver.setPermission) {
          const target = platform ?? (await runEffectPromise(driver.getDeviceInfo)).platform;
          throw new DriverError({ message: `grantPermission() is not supported on ${target}` });
        }
        const setPerm = driver.setPermission;
        const perms = Array.isArray(permission) ? permission : [permission];
        await perms.reduce<Promise<void>>(
          (chain, perm) => chain.then(() => runEffectPromise(setPerm(appId, perm, "grant", opts))),
          Promise.resolve(),
        );
      }),
    denyPermission: (permission, opts) =>
      runDeviceStep("denyPermission", driver.setPermission, appId, permission, "deny", opts),
    setOrientation: (orientation) =>
      !driver.setOrientation && platform === "web"
        ? runStep("setOrientation", async () => {
            throw new DriverError({
              message: `setOrientation() needs the Playwright engine on web: set execution.web.engine: "playwright", or use app.setViewport() (the default engine is Direct CDP for Chromium since 0.22)`,
            });
          })
        : runDeviceStep("setOrientation", driver.setOrientation, orientation),
    setBiometricEnrollment: (enabled) =>
      runDeviceStep("setBiometricEnrollment", driver.setBiometricEnrollment, enabled),
    simulateBiometric: (opts) => runDeviceStep("simulateBiometric", driver.simulateBiometric, opts),
    sendPushNotification: (payload) =>
      runDeviceStep("sendPushNotification", driver.sendPushNotification, appId, payload),
    setBattery: (batteryOpts) => runDeviceStep("setBattery", driver.setBattery, batteryOpts),
    setStatusBar: (statusBarOpts) =>
      runDeviceStep("setStatusBar", driver.setStatusBar, statusBarOpts),
    shake: () => runDeviceStep("shake", driver.shake),
    triggerMemoryWarning: () => runDeviceStep("triggerMemoryWarning", driver.triggerMemoryWarning),
    pressHardwareKey: (key) => runDeviceStep("pressHardwareKey", driver.pressHardwareKey, key),
    tap: (selector, opts) =>
      runStep("tap", () => runEffectPromise(coord.tap(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    tapXY: (x, y) =>
      runStep("tapXY", () => runEffectPromise(coord.tapXY(x, y)), {
        selector: { point: { x, y } },
        captureScreenshot: true,
      }),
    doubleTap: (selector, opts) =>
      runStep("doubleTap", () => runEffectPromise(coord.doubleTap(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    longPress: (selector, opts) =>
      runStep(
        "longPress",
        () => runEffectPromise(coord.longPress(selector, opts?.duration, opts)),
        {
          selector,
          captureScreenshot: true,
        },
      ),
    longPressXY: (x, y, opts) =>
      runStep("longPressXY", () => runEffectPromise(coord.longPressXY(x, y, opts?.duration)), {
        selector: { point: { x, y } },
        captureScreenshot: true,
      }),
    hover: (selector, opts) =>
      runStep("hover", () => runEffectPromise(coord.hover(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    inputText: (text) =>
      runStep("inputText", () => runEffectPromise(coord.inputText(text)), {
        captureScreenshot: true,
      }),
    type: (text, opts) => keyboardClient.type(text, opts),
    keyboard: keyboardClient,
    mouse: mouseClient,
    clock: clockClient,
    accessibilityAudit: (auditOpts) =>
      runStep("accessibilityAudit", () =>
        runEffectPromise(
          coord.runAccessibilityAudit(platform ?? "web", {
            rules: auditOpts?.rules,
            disableRules: auditOpts?.disableRules,
            tags: auditOpts?.tags,
            targetSelector: auditOpts?.targetSelector,
            includeSelectors: auditOpts?.include,
            excludeSelectors: auditOpts?.exclude,
          }),
        ),
      ),
    fill: (selector, value, opts) =>
      runStep("fill", () => runEffectPromise(coord.fill(selector, value, opts)), {
        selector,
        captureScreenshot: true,
      }),
    clear: (selector, opts) =>
      runStep("clear", () => runEffectPromise(coord.fill(selector, "", opts)), {
        selector,
        captureScreenshot: true,
      }),
    check: (selector, opts) =>
      runStep("check", () => runEffectPromise(coord.check(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    uncheck: (selector, opts) =>
      runStep("uncheck", () => runEffectPromise(coord.uncheck(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    selectOption: (selector, option, opts) =>
      runStep("selectOption", () => runEffectPromise(coord.selectOption(selector, option, opts)), {
        selector: { target: selector, option },
        captureScreenshot: true,
      }),
    focus: (selector, opts) =>
      runStep("focus", () => runEffectPromise(coord.focus(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    blur: (selector, opts) =>
      runStep("blur", () => runEffectPromise(coord.blur(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    dragTo: (source, target, opts) =>
      runStep("dragTo", () => runEffectPromise(coord.dragTo(source, target, opts)), {
        selector: { source, target },
        captureScreenshot: true,
      }),
    setViewport: (viewport) =>
      runStep(`setViewport(${viewport.width}x${viewport.height})`, () =>
        runEffectPromise(optionalMethod("setViewport", driver.setViewport)(viewport)),
      ),
    setEmulation: (emulationOpts) =>
      runStep(
        "setEmulation",
        () => runEffectPromise(optionalMethod("setEmulation", driver.setEmulation)(emulationOpts)),
        { selector: emulationOpts },
      ),
    onDialog: (handler) =>
      runStep("onDialog", () =>
        runEffectPromise(optionalMethod("onDialog", driver.setDialogHandler)(handler)),
      ),
    acceptNextDialog: (promptText) =>
      runStep("acceptNextDialog", () =>
        runEffectPromise(
          optionalMethod(
            "acceptNextDialog",
            driver.setDialogHandler,
          )(async (dialog) => {
            await dialog.accept(promptText);
            if (driver.setDialogHandler) {
              await runEffectPromise(driver.setDialogHandler(null)).catch(() => {});
            }
          }),
        ),
      ),
    dismissNextDialog: () =>
      runStep("dismissNextDialog", () =>
        runEffectPromise(
          optionalMethod(
            "dismissNextDialog",
            driver.setDialogHandler,
          )(async (dialog) => {
            await dialog.dismiss();
            if (driver.setDialogHandler) {
              await runEffectPromise(driver.setDialogHandler(null)).catch(() => {});
            }
          }),
        ),
      ),
    getClipboard: () =>
      runStep("getClipboard", () =>
        runEffectPromise(optionalMethod("getClipboard", driver.getClipboard)()),
      ),
    setClipboard: (text) =>
      runStep("setClipboard", () =>
        runEffectPromise(optionalMethod("setClipboard", driver.setClipboard)(text)),
      ),
    waitForDownload: (triggerFn, opts) =>
      runStep("waitForDownload", () =>
        runEffectPromise(
          optionalMethod("waitForDownload", driver.waitForDownload)(triggerFn, opts),
        ),
      ),
    pressKey: (key) =>
      runStep(`pressKey(${key})`, () => runEffectPromise(coord.pressKey(key)), {
        captureScreenshot: true,
      }),
    hideKeyboard: () =>
      runStep("hideKeyboard", () => runEffectPromise(coord.hideKeyboard()), {
        captureScreenshot: true,
      }),
    dismissKeyboard: (opts) =>
      runStep(
        `dismissKeyboard(${opts?.strategy ?? "auto"})`,
        () => runEffectPromise(coord.dismissKeyboard(opts)),
        {
          selector: { strategy: opts?.strategy ?? "auto" },
          captureScreenshot: true,
        },
      ),
    swipe: (direction, opts) =>
      runStep(`swipe(${direction})`, () => runEffectPromise(coord.swipe(direction, opts)), {
        captureScreenshot: true,
      }),
    scroll: (direction) =>
      runStep(`scroll(${direction})`, () => runEffectPromise(coord.scroll(direction)), {
        captureScreenshot: true,
      }),
    scrollUntilVisible: (selector, opts) =>
      runStep(
        `scrollUntilVisible(${opts?.direction ?? "down"})`,
        () => runEffectPromise(coord.scrollUntilVisible(selector, opts)),
        {
          selector: {
            target: selector,
            ...opts,
            direction: opts?.direction ?? "down",
            maxScrolls: opts?.maxScrolls ?? 5,
          },
          captureScreenshot: true,
        },
      ),
    backUntilVisible: (selector, opts) =>
      runStep(
        `backUntilVisible(${opts?.maxBacks ?? 3})`,
        () => runEffectPromise(coord.backUntilVisible(selector, opts)),
        {
          selector: {
            target: selector,
            ...opts,
            maxBacks: opts?.maxBacks ?? 3,
          },
          captureScreenshot: true,
        },
      ),
    launch: (opts) => {
      const mergedLaunchOptions = mergeLaunchOptions(options.launchOptions, opts);
      return runStep(
        "launch",
        () => runEffectPromise(driver.launchApp(appId, mergedLaunchOptions)),
        {
          selector: mergedLaunchOptions,
          captureScreenshot: true,
        },
      );
    },
    stop: () =>
      runStep("stop", () => runEffectPromise(driver.stopApp(appId)), { captureScreenshot: true }),
    kill: () =>
      runStep("kill", () => runEffectPromise(driver.killApp(appId)), { captureScreenshot: true }),
    clearState: () =>
      runStep("clearState", () => runEffectPromise(driver.clearAppState(appId)), {
        captureScreenshot: true,
      }),
    background: (durationSec) =>
      runStep(
        "background",
        () =>
          driver.backgroundApp
            ? runEffectPromise(driver.backgroundApp(durationSec))
            : unsupportedNetworkFeature("backgroundApp"),
        { captureScreenshot: false },
      ),
    activate: (bundleId) =>
      runStep(
        "activate",
        () =>
          driver.activateApp
            ? runEffectPromise(driver.activateApp(bundleId ?? appId))
            : unsupportedNetworkFeature("activateApp"),
        { captureScreenshot: true },
      ),
    state: (bundleId) =>
      runStep(
        "state",
        () =>
          driver.getAppState
            ? runEffectPromise(driver.getAppState(bundleId ?? appId))
            : unsupportedNetworkFeature("getAppState"),
        { captureScreenshot: false },
      ),
    acceptSystemAlert: () =>
      runStep(
        "acceptSystemAlert",
        () =>
          driver.acceptSystemAlert
            ? runEffectPromise(driver.acceptSystemAlert())
            : Promise.resolve(false),
        { captureScreenshot: true },
      ),
    dismissSystemAlert: () =>
      runStep(
        "dismissSystemAlert",
        () =>
          driver.dismissSystemAlert
            ? runEffectPromise(driver.dismissSystemAlert())
            : Promise.resolve(false),
        { captureScreenshot: true },
      ),
    openLink: (url) => openResolvedLink(url),
    lastNavigationStatus: () => driver.getLastNavigationStatus?.() ?? null,
    openStory: (storyId, opts) =>
      runStep(
        `openStory(${storyId})`,
        async () => {
          if (platform !== "web") {
            await runEffectPromise(unsupportedWebFeature("openStory"));
            return;
          }

          const url = buildStorybookUrl(storyId, opts, {
            appBaseUrl: appId,
            storybook: options.storybook,
          });
          await runEffectPromise(driver.openLink(url));
        },
        {
          selector: {
            storyId,
            viewMode: opts?.viewMode ?? "story",
            args: opts?.args,
            globals: opts?.globals,
            baseUrl: opts?.baseUrl,
          },
          captureScreenshot: true,
        },
      ),
    back: () => runStep("back", () => runEffectPromise(driver.back), { captureScreenshot: true }),
    forward: () =>
      runStep(
        "forward",
        async () => {
          if (driver.forward) {
            await runEffectPromise(driver.forward());
            return;
          }
          await runEffectPromise(driver.evaluate("window.history.forward()"));
        },
        { captureScreenshot: true },
      ),
    reload: (opts) =>
      runStep(
        "reload",
        async () => {
          if (driver.reload) {
            await runEffectPromise(driver.reload(opts));
            return;
          }
          if (driver.domChannel?.reload) {
            await driver.domChannel.reload();
            return;
          }
          await runEffectPromise(driver.evaluate("window.location.reload()"));
        },
        { captureScreenshot: true },
      ),
    url: () => runStep("url", () => getCurrentUrl()),
    waitForURL: (expected, opts) =>
      runStep(
        `waitForURL(${typeof expected === "function" ? "<predicate>" : Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)})`,
        () => runEffectPromise(coord.waitForURL(expected, opts)),
      ),
    waitForLoadState: (state = "load", opts) =>
      runStep(`waitForLoadState(${state})`, () =>
        runEffectPromise(optionalMethod("waitForLoadState", driver.waitForLoadState)(state, opts)),
      ),
    onRequest: (listener) => {
      if (!driver.onRequest) {
        throw new DriverError({ message: "onRequest() is only supported on the web platform" });
      }
      return driver.onRequest(listener);
    },
    waitForRequest: (matcher, opts) =>
      runStep(
        `waitForRequest(${typeof matcher === "function" ? "<predicate>" : describeMatcher(matcher)})`,
        () =>
          runEffectPromise(optionalMethod("waitForRequest", driver.waitForRequest)(matcher, opts)),
      ),
    waitForResponse: (matcher, opts) =>
      runStep(
        `waitForResponse(${typeof matcher === "function" ? "<predicate>" : describeMatcher(matcher)})`,
        () =>
          runEffectPromise(
            optionalMethod("waitForResponse", driver.waitForResponse)(matcher, opts),
          ),
      ),
    waitForFunction: <Result = unknown>(
      fn: ((...args: never[]) => Result | Promise<Result>) | string,
      arg?: BrowserSerializableArg,
      opts?: { timeout?: number; pollInterval?: number },
    ): Promise<Awaited<Result>> =>
      runStep(
        "waitForFunction",
        async (): Promise<Awaited<Result>> =>
          await runEffectPromise(
            waitForTruthy(
              () => (arg === undefined ? evalEffect<Result>(fn) : evalEffect<Result>(fn, arg)),
              {
                timeout: opts?.timeout ?? config.defaults?.timeout ?? 5000,
                pollInterval: opts?.pollInterval,
              },
            ),
          ),
      ),
    waitForPopup: (triggerFn, opts) =>
      runStep("waitForPopup", () =>
        runEffectPromise(optionalMethod("waitForPopup", driver.waitForPopup)(triggerFn, opts)),
      ),
    addInitScript: (script, ...args) =>
      runStep("addInitScript", () =>
        runEffectPromise(
          driver.addInitScript
            ? driver.addInitScript(
                typeof script === "string"
                  ? script
                  : uncheckedCast<Parameters<NonNullable<typeof driver.addInitScript>>[0]>(script),
                ...args,
              )
            : unsupportedWebFeature("addInitScript"),
        ),
      ),
    exposeFunction: (name, fn) =>
      runStep(`exposeFunction(${name})`, () =>
        runEffectPromise(
          driver.exposeFunction
            ? driver.exposeFunction(
                name,
                uncheckedCast<Parameters<NonNullable<typeof driver.exposeFunction>>[1]>(fn),
              )
            : unsupportedWebFeature("exposeFunction"),
        ),
      ),
    takeScreenshot: (name, opts) =>
      runScreenshotStep(
        name ? `takeScreenshot(${name})` : "takeScreenshot",
        () =>
          runEffectPromise(
            opts?.fullPage && driver.takeFullPageScreenshot
              ? driver.takeFullPageScreenshot()
              : driver.takeScreenshot,
          ),
        { name },
      ),
    boundingBox: (selector, opts) =>
      runStep(
        "boundingBox",
        () =>
          runEffectPromise(
            coord
              .assertVisible(selector, {
                timeout: opts?.timeout ?? 5_000,
                platform: config.platform,
              })
              .pipe(
                Effect.map((el) => ({
                  x: el.bounds.x,
                  y: el.bounds.y,
                  width: el.bounds.width,
                  height: el.bounds.height,
                })),
                Effect.tapError((error) => Effect.logDebug(`boundingBox miss: ${String(error)}`)),
                Effect.orElseSucceed(() => null),
              ),
          ),
        { selector },
      ),
    evaluate: <Result = unknown>(
      fn: ((...args: never[]) => Result | Promise<Result>) | string,
      ...args: unknown[]
    ): Promise<Awaited<Result>> =>
      runStep(formatEvaluateCommand(fn), () => evalDriver<Result>(fn, ...args)),
    route: (matcher, handler) =>
      runStep(
        "route",
        () =>
          driver.route
            ? runEffectPromise(driver.route(matcher, handler))
            : unsupportedNetworkFeature("route"),
        { selector: { matcher: describeMatcher(matcher) } },
      ),
    unroute: (matcher, handler) =>
      runStep(
        "unroute",
        () =>
          driver.unroute
            ? runEffectPromise(driver.unroute(matcher, handler))
            : unsupportedNetworkFeature("unroute"),
        { selector: { matcher: describeMatcher(matcher) } },
      ),
    mockNetwork: (matcher, response) =>
      runStep(
        "mockNetwork",
        () =>
          driver.mockNetwork
            ? runEffectPromise(driver.mockNetwork(matcher, response))
            : unsupportedNetworkFeature("mockNetwork"),
        {
          selector: { matcher: describeMatcher(matcher), response },
        },
      ),
    blockNetwork: (matcher) =>
      runStep(
        "blockNetwork",
        () =>
          driver.blockNetwork
            ? runEffectPromise(driver.blockNetwork(matcher))
            : unsupportedNetworkFeature("blockNetwork"),
        {
          selector: { matcher: describeMatcher(matcher) },
        },
      ),
    clearNetworkMocks: () =>
      runStep("clearNetworkMocks", () =>
        driver.clearNetworkMocks
          ? runEffectPromise(driver.clearNetworkMocks())
          : unsupportedNetworkFeature("clearNetworkMocks"),
      ),
    setNetworkConditions: (conditions) =>
      runStep(
        "setNetworkConditions",
        () =>
          runEffectPromise(
            optionalMethod("setNetworkConditions", driver.setNetworkConditions)(conditions),
          ),
        { selector: conditions },
      ),
    setOffline: (offline) =>
      runStep(
        `setOffline(${offline})`,
        () =>
          runEffectPromise(optionalMethod("setOffline", driver.setNetworkConditions)({ offline })),
        { selector: { offline } },
      ),
    saveCookies: (path) =>
      runStep(
        "saveCookies",
        () => runEffectPromise(optionalMethod("saveCookies", driver.saveCookies)(path)),
        {
          selector: { path },
        },
      ),
    loadCookies: (path) =>
      runStep(
        "loadCookies",
        () => runEffectPromise(optionalMethod("loadCookies", driver.loadCookies)(path)),
        {
          selector: { path },
        },
      ),
    getCookies: (urls) =>
      runStep("getCookies", () =>
        runEffectPromise(optionalMethod("getCookies", driver.getCookies)(urls)),
      ),
    setCookies: (cookies) =>
      runStep(
        "setCookies",
        () => runEffectPromise(optionalMethod("setCookies", driver.setCookies)(cookies)),
        {
          selector: { count: cookies.length },
        },
      ),
    clearCookies: () =>
      runStep("clearCookies", () =>
        runEffectPromise(optionalMethod("clearCookies", driver.clearCookies)()),
      ),
    snapshot: (name, setup, opts) =>
      runStep(`snapshot(${name})`, async () => {
        // Per name and base URL unless asked to share: two workers on their own origins must not
        // restore each other's session (2.42).
        const baseOrigin = /^https?:\/\//.test(appId) ? new URL(appId).origin : "";
        const key = opts?.scope === "global" ? name : `${name}\u0000${baseOrigin}`;
        const capture = () => captureStateSnapshot(driver, setup);
        const saved = await acquireSnapshot(key, capture);
        if (saved === "created") return saved;
        await restoreStateSnapshot(driver, openResolvedLink, saved);
        if (!opts?.validate) return "restored" as const;
        try {
          await opts.validate();
          return "restored" as const;
        } catch {
          const current = stateSnapshots.get(key);
          if (current && (await current) === saved && stateSnapshots.get(key) === current) {
            stateSnapshots.delete(key);
          }
          await deleteSharedSnapshot(key);
          await clearInvalidatedSnapshot(driver, openResolvedLink, saved.origin);
          const replacement = await acquireSnapshot(key, capture);
          if (replacement === "created") return replacement;
          await restoreStateSnapshot(driver, openResolvedLink, replacement);
          await opts.validate();
          return "restored" as const;
        }
      }),
    saveAuthState: (path) =>
      runStep(
        "saveAuthState",
        () => runEffectPromise(optionalMethod("saveAuthState", driver.saveAuthState)(path)),
        { selector: { path } },
      ),
    loadAuthState: (path) =>
      runStep(
        "loadAuthState",
        () => runEffectPromise(optionalMethod("loadAuthState", driver.loadAuthState)(path)),
        { selector: { path } },
      ),
    downloadFile: (path) =>
      runStep(
        "downloadFile",
        () => runEffectPromise(optionalMethod("downloadFile", driver.downloadFile)(path)),
        { selector: { path } },
      ),
    uploadFile: (selector, path) =>
      runStep(
        "uploadFile",
        () => runEffectPromise(optionalMethod("uploadFile", driver.uploadFile)(selector, path)),
        {
          selector: { target: selector, path },
          captureScreenshot: true,
        },
      ),
    newTab: (url) =>
      runStep("newTab", () => runEffectPromise(optionalMethod("newTab", driver.newTab)(url)), {
        selector: url ? { url } : undefined,
        captureScreenshot: true,
      }),
    switchToTab: (index) =>
      runStep(
        `switchToTab(${index})`,
        () => runEffectPromise(optionalMethod("switchToTab", driver.switchToTab)(index)),
        {
          selector: { index },
          captureScreenshot: true,
        },
      ),
    closeTab: () =>
      runStep("closeTab", () => runEffectPromise(optionalMethod("closeTab", driver.closeTab)()), {
        captureScreenshot: true,
      }),
    getTabIds: () =>
      runStep("getTabIds", () => runEffectPromise(optionalMethod("getTabIds", driver.getTabIds)())),
    getConsoleLogs: () =>
      runStep("getConsoleLogs", () =>
        runEffectPromise(optionalMethod("getConsoleLogs", driver.getConsoleLogs)()),
      ),
    getJSErrors: () =>
      runStep("getJSErrors", () =>
        runEffectPromise(optionalMethod("getJSErrors", driver.getJSErrors)()),
      ),
    getHAR: () =>
      runStep("getHAR", () => runEffectPromise(optionalMethod("getHAR", driver.getHAR)())),
    request: requestClient,
    newContext: (ctxOpts) =>
      runStep(
        "newContext",
        async (): Promise<IsolatedBrowserContext<T, R>> => {
          const created = await runEffectPromise(
            optionalMethod("newContext", driver.createIsolatedContext)(ctxOpts),
          );
          let closed = false;
          const safeClose = async () => {
            if (closed) return;
            closed = true;
            await created.close();
          };
          options.onRegisterCleanup?.(safeClose);
          const rawChildDriver = uncheckedCast<RawDriverService<T, R>>(created.driver);
          // Guard every driver & DOM channel call so a closed context rejects immediately (2.27)
          const guardedDomChannel = rawChildDriver.domChannel
            ? new Proxy(rawChildDriver.domChannel, {
                get(target, prop, receiver) {
                  if (prop === "isConnected") return () => !closed && target.isConnected();
                  const val: unknown = Reflect.get(target, prop, receiver);
                  if (!isCallableMethod(val)) return val;
                  return (...args: unknown[]) => {
                    if (closed) return Promise.reject(makeClosedContextError());
                    return val.apply(target, args);
                  };
                },
              })
            : undefined;
          const childDriver = new Proxy(rawChildDriver, {
            get(target, prop, receiver) {
              if (prop === "domChannel") return guardedDomChannel;
              const val: unknown = Reflect.get(target, prop, receiver);
              if (!isCallableMethod(val)) return val;
              return (...args: unknown[]) => {
                if (closed) {
                  if (prop === "getRawPage" || prop === "getCdpSession" || prop === "onRequest") {
                    throw makeClosedContextError();
                  }
                  if (prop === "getNavigationUrls") return [];
                  return Effect.fail(makeClosedContextError());
                }
                return val.apply(target, args);
              };
            },
          });
          const rawChildApp = createPromiseApp<T, R>(childDriver, appId, config, recorder, options);
          const wrapClosedProxy = <Obj extends object>(obj: Obj): Obj =>
            new Proxy(obj, {
              get(target, prop, receiver) {
                if (prop === "then") return undefined;
                const val: unknown = Reflect.get(target, prop, receiver);
                if (val && typeof val === "object" && CLOSED_PROXY_SUBOBJECTS.has(prop)) {
                  return wrapClosedProxy(val);
                }
                if (!isCallableMethod(val)) return val;
                return (...args: unknown[]) => {
                  if (closed) {
                    if (CLOSED_PROXY_SYNC_METHODS.has(prop)) {
                      throw makeClosedContextError();
                    }
                    return Promise.reject(makeClosedContextError());
                  }
                  return val.apply(target, args);
                };
              },
            });
          const childApp = wrapClosedProxy(rawChildApp);
          const rawChildExpect = createPromiseExpect<T, R>(
            childDriver,
            config,
            recorder,
            options.flowContext,
            options.visualRegression,
          );
          const childExpect = new Proxy(rawChildExpect, {
            apply(target, _thisArg, argArray) {
              if (closed) throw makeClosedContextError();
              const arg: unknown = argArray[0];
              return typeof arg === "function"
                ? target(uncheckedCast<() => BrowserCallbackReturn>(arg))
                : target(uncheckedCast<ExtendedSelector<T>>(arg));
            },
          });
          return { app: childApp, expect: childExpect, close: safeClose };
        },
        { selector: ctxOpts },
      ),
    frame: (frameSelector: Selector<T>): FrameScope<T> => {
      const scoped = (sel: Selector<T>): Selector<T> => inFrame<T>(frameSelector, sel);
      return {
        tap: (sel, opts) => appObj.tap(scoped(sel), opts),
        doubleTap: (sel, opts) => appObj.doubleTap(scoped(sel), opts),
        longPress: (sel, opts) => appObj.longPress(scoped(sel), opts),
        hover: (sel, opts) => appObj.hover(scoped(sel), opts),
        fill: (sel, value, opts) => appObj.fill(scoped(sel), value, opts),
        clear: (sel, opts) => appObj.clear(scoped(sel), opts),
        check: (sel, opts) => appObj.check(scoped(sel), opts),
        uncheck: (sel, opts) => appObj.uncheck(scoped(sel), opts),
        selectOption: (sel, option, opts) => appObj.selectOption(scoped(sel), option, opts),
        focus: (sel, opts) => appObj.focus(scoped(sel), opts),
        blur: (sel, opts) => appObj.blur(scoped(sel), opts),
        dragTo: (source, target, opts) => appObj.dragTo(scoped(source), scoped(target), opts),
        uploadFile: (sel, path) => appObj.uploadFile(scoped(sel), path),
        getText: (sel, opts) => appObj.getText(scoped(sel), opts),
        $eval: (sel, fn, arg, opts) => appObj.$eval(scoped(sel), fn, arg, opts),
        $$eval: (sel, fn, arg) => appObj.$$eval(scoped(sel), fn, arg),
        getAttribute: (sel, name, opts) => appObj.getAttribute(scoped(sel), name, opts),
        isVisible: (sel, opts) => appObj.isVisible(scoped(sel), opts),
        isEnabled: (sel, opts) => appObj.isEnabled(scoped(sel), opts),
        isChecked: (sel, opts) => appObj.isChecked(scoped(sel), opts),
        count: (sel, opts) => appObj.count(scoped(sel), opts),
        evaluate: <Res = unknown>(
          fn: string | ((doc: never, win: never, ...args: never[]) => Res),
          ...args: unknown[]
        ): Promise<Res> =>
          runStep(
            "frame.evaluate",
            async () => {
              const ch = driver.domChannel;
              const rawFn =
                typeof fn === "string"
                  ? fn
                  : uncheckedCast<Parameters<typeof buildDomFrameEvaluateScript>[1]>(fn);
              if (ch?.isConnected() && ch.evaluateInFrame) {
                const rawResult = await ch.evaluateInFrame(
                  frameSelector,
                  typeof fn === "string"
                    ? fn
                    : uncheckedCast<Parameters<NonNullable<typeof ch.evaluateInFrame>>[1]>(fn),
                  ...args,
                );
                return uncheckedCast<Res>(rawResult);
              }
              const expr = buildDomFrameEvaluateScript(frameSelector, rawFn, args);
              const res = await appObj.evaluate<
                | { __spanaFrameEvalOk: true; value: Res }
                | { __spanaFrameEvalOk?: false }
                | null
                | undefined
              >(expr);
              if (res?.["__spanaFrameEvalOk"]) {
                return res.value;
              }
              throw new DriverError({
                message: `Iframe matching ${JSON.stringify(frameSelector)} not found`,
              });
            },
            { selector: frameSelector },
          ),
        expect: (sel) => appExpect(scoped(sel)),
      };
    },
    getPage: <PageType = unknown>(guard?: (value: unknown) => value is PageType): PageType => {
      if (!driver.getRawPage) {
        throw new DriverError({
          message:
            "getPage() is only available when running with a browser driver that exposes a raw page.",
        });
      }
      const rawPage: unknown = driver.getRawPage();
      if (guard && !guard(rawPage)) {
        throw new DriverError({
          message: "getPage(): raw page did not match the provided type guard.",
        });
      }
      return wrapRawPageWithStepRecording(uncheckedCast<PageType>(rawPage), recorder);
    },
    cdp: (): CdpSessionHandle => {
      const raw = driver.getCdpSession?.();
      if (!raw) {
        throw new DriverError({
          message:
            "app.cdp() is only available on Chromium web drivers (Direct CDP or Playwright Chromium).",
        });
      }
      const send: CdpSessionHandle["send"] = (method, params) =>
        runStep(`cdp.${method}`, () => raw.send(method, params), {
          selector: params,
        });
      return {
        send,
        on: (event, listener) => raw.on(event, listener),
        get sessionId() {
          return raw.sessionId;
        },
        get browserContextId() {
          return raw.browserContextId;
        },
      };
    },
    enableVirtualAuthenticator: (opts) =>
      runStep(
        "enableVirtualAuthenticator",
        () =>
          runEffectPromise(
            optionalMethod("enableVirtualAuthenticator", driver.enableVirtualAuthenticator)(opts),
          ),
        { selector: opts },
      ),
    removeVirtualAuthenticator: (authenticatorId) =>
      runStep("removeVirtualAuthenticator", () =>
        runEffectPromise(
          optionalMethod(
            "removeVirtualAuthenticator",
            driver.removeVirtualAuthenticator,
          )(authenticatorId),
        ),
      ),
    getVirtualCredentials: (authenticatorId) =>
      runStep("getVirtualCredentials", () =>
        runEffectPromise(
          optionalMethod("getVirtualCredentials", driver.getVirtualCredentials)(authenticatorId),
        ),
      ),
    addVirtualCredential: (credential, authenticatorId) =>
      runStep(
        "addVirtualCredential",
        () =>
          runEffectPromise(
            optionalMethod("addVirtualCredential", driver.addVirtualCredential)(
              credential,
              authenticatorId,
            ),
          ),
        { selector: { credentialId: credential.credentialId, rpId: credential.rpId } },
      ),
    clearVirtualCredentials: (authenticatorId) =>
      runStep("clearVirtualCredentials", () =>
        runEffectPromise(
          optionalMethod(
            "clearVirtualCredentials",
            driver.clearVirtualCredentials,
          )(authenticatorId),
        ),
      ),

    pinch: (selector, opts) =>
      runStep("pinch", () => runEffectPromise(coord.pinch(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    zoom: (selector, opts) =>
      runStep("zoom", () => runEffectPromise(coord.zoom(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    multiTouch: (sequences) =>
      runStep("multiTouch", () => runEffectPromise(coord.multiTouch(sequences)), {
        captureScreenshot: true,
      }),

    getText: (selector, opts) =>
      runStep("getText", () => runEffectPromise(coord.getText(selector, opts)), { selector }),
    $eval: <Result = unknown, Arg = unknown>(
      selector: Selector<T>,
      fn: (element: never, arg: Arg) => Result | Promise<Result>,
      arg?: Arg,
      opts?: { timeout?: number },
    ) =>
      runStep(
        "$eval",
        async (): Promise<Awaited<Result>> => {
          const timeout = opts?.timeout ?? config.defaults?.timeout ?? 5_000;
          const deadline = Date.now() + timeout;
          const script = buildDomEvalOnSelectorScript(selector, String(fn), arg, false);
          const pollEval = async (): Promise<Awaited<Result>> => {
            const res = await runEffectPromise(
              driver.evaluate<
                { missing: false; value: Awaited<Result> } | { missing: true } | null | undefined
              >(script),
            );
            if (res && !res.missing) return res.value;
            if (Date.now() >= deadline) {
              throw new ElementNotFoundError({
                message: `$eval(): no element matches ${formatSelector(selector)} after ${timeout}ms`,
                selector,
                timeoutMs: timeout,
              });
            }
            await new Promise((r) => setTimeout(r, 50));
            return pollEval();
          };
          return pollEval();
        },
        { selector },
      ),
    $$eval: <Result = unknown, Arg = unknown>(
      selector: Selector<T>,
      fn: (elements: never[], arg: Arg) => Result | Promise<Result>,
      arg?: Arg,
    ) =>
      runStep(
        "$$eval",
        async (): Promise<Awaited<Result>> => {
          const res = await runEffectPromise(
            driver.evaluate<{ value: Awaited<Result> }>(
              buildDomEvalOnSelectorScript(selector, String(fn), arg, true),
            ),
          );
          return res.value;
        },
        { selector },
      ),
    getAttribute: (selector, name, opts) =>
      runStep(
        `getAttribute(${name})`,
        () => runEffectPromise(coord.getAttribute(selector, name, opts)),
        {
          selector,
        },
      ),
    isVisible: (selector, opts) => {
      const timeout = opts?.timeout ?? 0;
      return runEffectPromise(
        Effect.gen(function* () {
          if (timeout <= 0) {
            const resolved = yield* Effect.result(
              resolveElementAcrossChannels(driver, selector, config.parse, undefined, {
                forAction: false,
                platform: config.platform,
              }),
            );
            return Result.isSuccess(resolved) && resolved.success !== undefined;
          }
          const result = yield* Effect.result(
            waitForElement(
              driver,
              selector,
              config.parse,
              {
                timeout,
                pollInterval: Math.min(100, timeout),
                platform: config.platform,
                diagnoseOnTimeout: false,
              },
              undefined,
            ),
          );
          return Result.isSuccess(result);
        }),
      );
    },
    isEnabled: (selector, opts) =>
      runStep("isEnabled", () => runEffectPromise(coord.isElementEnabled(selector, opts)), {
        selector,
      }),
    isChecked: (selector, opts) =>
      runStep("isChecked", () => runEffectPromise(coord.isChecked(selector, opts)), { selector }),
    count: (selector, opts) =>
      runStep("count", () => runEffectPromise(coord.count(selector, opts)), { selector }),

    // Web-first bridge & fast state helpers
    waitForIdle: (opts) =>
      runStep("waitForIdle", async () => {
        if (driver.domChannel?.waitForIdle) {
          await driver.domChannel.waitForIdle(opts);
        }
      }),

    setStorage: (entries) =>
      runStep("setStorage", async () => {
        if (driver.domChannel?.setStorage) {
          await driver.domChannel.setStorage(entries);
          return;
        }
        const serialized = JSON.stringify(entries);
        await runEffectPromise(
          driver.evaluate(
            `((payload) => {
              if (payload.localStorage) {
                for (const [k, v] of Object.entries(payload.localStorage)) {
                  window.localStorage.setItem(k, v);
                }
              }
              if (payload.sessionStorage) {
                for (const [k, v] of Object.entries(payload.sessionStorage)) {
                  window.sessionStorage.setItem(k, v);
                }
              }
              if (payload.cookies) {
                for (const c of payload.cookies) {
                  const path = c.path ? '; path=' + c.path : '; path=/';
                  const domain = c.domain ? '; domain=' + c.domain : '';
                  document.cookie = encodeURIComponent(c.name) + '=' + encodeURIComponent(c.value) + path + domain;
                }
              }
            })(${serialized})`,
          ),
        );
      }),

    clearStorage: (opts) =>
      runStep("clearStorage", async () => {
        if (driver.domChannel?.clearStorage) {
          await driver.domChannel.clearStorage(opts);
          return;
        }
        const serialized = JSON.stringify(opts ?? {});
        await runEffectPromise(
          driver.evaluate(
            `((clearOpts) => {
              if (clearOpts.localStorage !== false) {
                try { window.localStorage.clear(); } catch {}
              }
              if (clearOpts.sessionStorage !== false) {
                try { window.sessionStorage.clear(); } catch {}
              }
            })(${serialized})`,
          ),
        );
      }),

    resetFast: () =>
      runStep("resetFast", async () => {
        if (driver.resetFast) {
          await runEffectPromise(driver.resetFast());
          return;
        }
        if (driver.domChannel?.clearStorage) {
          await driver.domChannel.clearStorage({
            localStorage: true,
            sessionStorage: true,
            cookies: true,
            indexedDB: true,
            capacitorPreferences: true,
          });
          if (driver.domChannel.reload) {
            await driver.domChannel.reload();
          }
          return;
        }
        await runEffectPromise(driver.clearAppState(appId));
      }),

    dragXY: (fromX, fromY, toX, toY, opts) =>
      runStep(`dragXY(${fromX},${fromY}->${toX},${toY})`, async () => {
        const steps = opts?.steps ?? 10;
        if (driver.dragAndDrop) {
          await runEffectPromise(driver.dragAndDrop(fromX, fromY, toX, toY, steps));
          return;
        }
        await runEffectPromise(driver.swipe(fromX, fromY, toX, toY, Math.max(100, steps * 16)));
      }),

    tapOffset: (selector, dx, dy, opts) =>
      runStep(
        `tapOffset(${dx},${dy})`,
        async () => {
          const el = await runEffectPromise(coord.assertVisible(selector, opts));
          const x = Math.round(el.bounds.x + dx);
          const y = Math.round(el.bounds.y + dy);
          await runEffectPromise(driver.tapAtCoordinate(x, y));
        },
        { selector, captureScreenshot: true },
      ),

    waitForCanvasStable: (selector, opts) =>
      runStep("waitForCanvasStable", async () => {
        const cfg = resolveCanvasStableConfig(opts);
        const bounds = selector
          ? (await runEffectPromise(coord.assertVisible(selector, { timeout: cfg.timeout }))).bounds
          : undefined;
        await pollCanvasUntilStable(() => captureCanvasFrame(driver, bounds), cfg);
      }),

    waitForImages: (opts) =>
      runStep("waitForImages", async () => {
        const timeout = opts?.timeout ?? config.defaults?.timeout ?? 5000;
        const deadline = Date.now() + timeout;
        const script = pendingImagesScript(opts?.includeLazy ?? false);
        const pollImages = async (): Promise<void> => {
          const pending =
            (await runEffectPromise(driver.evaluate<string[] | null | undefined>(script)).catch(
              () => [],
            )) ?? [];
          if (pending.length === 0) return;
          if (Date.now() >= deadline) {
            throw new Error(
              `waitForImages timed out after ${timeout}ms: ${pending.length} image(s) still loading: ${pending.slice(0, 5).join(", ")}`,
            );
          }
          await new Promise((r) => setTimeout(r, 40));
          return pollImages();
        };
        await pollImages();
        // Loaded images in the viewport: decode them so the next screenshot or audit sees pixels.
        const left = Math.max(0, deadline - Date.now());
        await runEffectPromise(driver.evaluate(decodeImagesScript(left))).catch(() => {});
      }),

    waitForWasmReady: (opts) =>
      runStep("waitForWasmReady", async () => {
        const minModules = opts?.minModules ?? 1;
        const timeout = opts?.timeout ?? 15_000;
        const deadline = Date.now() + timeout;
        const pollWasm = async (): Promise<void> => {
          if (Date.now() >= deadline) {
            throw new Error(
              `Timed out waiting for WebAssembly readiness after ${timeout}ms (expected at least ${minModules} instantiated module(s))`,
            );
          }
          if (driver.getWasmMetrics) {
            const m = await runEffectPromise(driver.getWasmMetrics());
            if (m.pendingCount === 0 && m.moduleCount >= minModules) {
              return;
            }
          }
          const ready = await runEffectPromise(
            driver.evaluate<boolean>(
              `(() => {
                if (globalThis.__spanaWasm) return globalThis.__spanaWasm.isReady(${minModules});
                if (typeof globalThis.__SPANA_WASM_READY__ === "function") return Boolean(globalThis.__SPANA_WASM_READY__());
                return globalThis.__SPANA_WASM_READY__ === true;
              })()`,
            ),
          ).catch(() => false);
          if (ready) return;
          await new Promise((r) => setTimeout(r, 40));
          return pollWasm();
        };
        await pollWasm();
      }),

    getWasmMetrics: (opts) =>
      runStep("getWasmMetrics", async () => {
        let metrics: WasmMetrics;
        if (driver.getWasmMetrics) {
          metrics = await runEffectPromise(driver.getWasmMetrics());
        } else {
          metrics = await runEffectPromise(
            driver.evaluate<WasmMetrics>(
              `(() => globalThis.__spanaWasm ? globalThis.__spanaWasm.getMetrics() : {
                moduleCount: 0,
                pendingCount: 0,
                wasmMemoryBytes: 0,
                wasmMemoryPages: 0,
                peakWasmMemoryBytes: 0,
                crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
                sharedArrayBufferAvailable: typeof SharedArrayBuffer !== "undefined",
                traps: [],
                modules: []
              })()`,
            ),
          );
        }
        if (opts?.sampleFpsMs && opts.sampleFpsMs > 0) {
          const sampleMs = Math.max(50, Math.round(opts.sampleFpsMs));
          const fps = await runEffectPromise(
            driver.evaluate<number>(
              `(() => new Promise((resolve) => {
                if (typeof requestAnimationFrame !== "function") { resolve(0); return; }
                let frames = 0;
                const start = performance.now();
                function tick(now) {
                  frames++;
                  const elapsed = now - start;
                  if (elapsed >= ${sampleMs}) {
                    resolve(Math.round((frames * 1000) / Math.max(1, elapsed)));
                    return;
                  }
                  requestAnimationFrame(tick);
                }
                requestAnimationFrame(tick);
              }))()`,
            ),
          ).catch(() => undefined);
          if (typeof fps === "number") {
            metrics = { ...metrics, fps };
          }
        }
        return metrics;
      }),

    getWasmTraps: () =>
      runStep("getWasmTraps", async () => {
        if (driver.getWasmTraps) {
          return await runEffectPromise(driver.getWasmTraps());
        }
        const jsErrors = driver.getJSErrors ? await runEffectPromise(driver.getJSErrors()) : [];
        return jsErrors
          .filter((e) => isWasmTrapError(e))
          .map((e) => ({
            name: e.name ?? "WebAssembly.RuntimeError",
            message: e.message,
            source: "main" as const,
            stack: e.stack,
            timestamp: Date.now(),
          }));
      }),

    checkCrossOriginIsolation: () =>
      runStep("checkCrossOriginIsolation", async () => {
        const res = await runEffectPromise(
          driver.evaluate<CrossOriginIsolationReport>(
            `(() => {
              const isolated = Boolean(globalThis.crossOriginIsolated);
              const sab = typeof SharedArrayBuffer !== "undefined";
              return {
                crossOriginIsolated: isolated,
                sharedArrayBufferAvailable: sab,
                hint: isolated
                  ? undefined
                  : "Serve responses with 'Cross-Origin-Opener-Policy: same-origin' and 'Cross-Origin-Embedder-Policy: require-corp' to enable SharedArrayBuffer / multi-threaded WASM."
              };
            })()`,
          ),
        );
        return res;
      }),

    enableFlutterSemantics: () =>
      runStep("enableFlutterSemantics", async () => {
        return await runEffectPromise(
          driver.evaluate<boolean>(
            `(() => {
              if (typeof document === "undefined") return false;
              const el = document.querySelector("flt-semantics-placeholder")
                || (document.querySelector("flt-glass-pane") && document.querySelector("flt-glass-pane").shadowRoot && document.querySelector("flt-glass-pane").shadowRoot.querySelector("flt-semantics-placeholder"));
              if (!el) return false;
              if (typeof el.click === "function") { el.click(); return true; }
              el.dispatchEvent(new Event("click", { bubbles: true }));
              return true;
            })()`,
          ),
        );
      }),

    // WebView / hybrid context switching (low-level escape hatches)
    getContexts: () =>
      runStep("getContexts", () =>
        runEffectPromise(
          (driver.getContexts ?? (() => Effect.succeed<string[]>(["NATIVE_APP"])))(),
        ),
      ),

    getCurrentContext: () =>
      runStep("getCurrentContext", () =>
        runEffectPromise((driver.getCurrentContext ?? (() => Effect.succeed("NATIVE_APP")))()),
      ),

    switchToContext: (contextId) =>
      runStep(`switchToContext(${contextId})`, () =>
        runEffectPromise((driver.setContext ?? ((_id) => Effect.void))(contextId)),
      ),

    switchToWebView: () =>
      runStep("switchToWebView", async () => {
        const contexts = await runEffectPromise(
          (driver.getContexts ?? (() => Effect.succeed<string[]>(["NATIVE_APP"])))(),
        );
        const webview = contexts.find((c) => c.startsWith("WEBVIEW_"));
        if (!webview) {
          throw new DriverError({
            message: `No WebView context found. Available contexts: ${contexts.join(", ")}`,
          });
        }
        await runEffectPromise((driver.setContext ?? ((_id) => Effect.void))(webview));
      }),

    switchToNativeApp: () =>
      runStep("switchToNativeApp", () =>
        runEffectPromise((driver.setContext ?? ((_id) => Effect.void))("NATIVE_APP")),
      ),
  };

  return appObj;
}
