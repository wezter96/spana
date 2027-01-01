import type { BatchInput } from "./batch.js";
import type { ApiRequestContext, ApiRequestOptions, ApiResponse } from "./request-context.js";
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
  BrowserLogWatch,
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
import type {
  ClockAdvance,
  FastForwardIdleOptions,
  PendingTimers,
} from "../drivers/virtual-clock.js";
import type { AppProfiler } from "../profiler/types.js";
import type { CrossOriginIsolationReport, WasmMetrics, WasmTrap } from "../drivers/wasm-utils.js";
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
import type { ExtendedSelector, Platform, Selector } from "../schemas/selector.js";
import type {
  BackUntilVisibleOptions,
  Direction,
  DismissKeyboardOptions,
  ScrollUntilVisibleOptions,
  UrlExpectation,
} from "../smart/coordinator.js";
import type { WaitOptions } from "../smart/auto-wait.js";
import type { StorybookOpenOptions } from "./storybook.js";
import type {
  FlowContext as ExpectFlowContext,
  PromiseExpectation,
  PromiseExpectFn,
} from "./expect.js";
import type {
  DomClearStorageOptions,
  DomIdleOptions,
  DomStorageEntries,
  SelectOptionInput,
} from "../channels/dom-channel.js";

export type BrowserCallbackReturn =
  | void
  | string
  | number
  | boolean
  | bigint
  | symbol
  | object
  | null
  | undefined;

export type BrowserSerializableArg = string | number | boolean | bigint | object | null | undefined;

/** @deprecated Use `ApiRequestOptions` from `request-context.ts`. */
export type BrowserRequestOptions = ApiRequestOptions;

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
  /** The page's pending `setTimeout` / `setInterval` timers, soonest first (animation frames are left out). */
  pendingTimers(): Promise<PendingTimers>;
  /**
   * Jump over the page's short waits (debounce, toast, polling delay): move the clock from one
   * pending `setTimeout` to the next and let the page render after each, until none is due within
   * `maxAdvanceMs` (default 5000) or `maxSteps` (default 1000) jumps were made. Intervals due on the
   * way fire too, but the clock does not move for an interval alone unless `includeIntervals` is set.
   */
  fastForwardIdle(opts?: FastForwardIdleOptions): Promise<ClockAdvance>;
  /** Like `fastForwardIdle`, for long timers too: `maxAdvanceMs` is one hour by default. */
  flushTimers(opts?: Omit<FastForwardIdleOptions, "includeIntervals">): Promise<ClockAdvance>;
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

/** @deprecated Use `ApiResponse` from `request-context.ts`. */
export type BrowserRequestResponse<T = unknown> = ApiResponse<T>;

/**
 * Cookie-sharing HTTP API client attached to `app.request` (Playwright `APIRequestContext` equivalent).
 * Automatically sends the browser context's cookies and syncs `Set-Cookie` headers back into the browser.
 * @deprecated Use `ApiRequestContext` from `request-context.ts`.
 */
export type BrowserRequestClient = ApiRequestContext;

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
  /** Execute a compiled sequence of actions & assertions in 1 round-trip (with cross-platform fallback). */
  batch(ops: BatchInput<T>, opts?: { timeout?: number }): Promise<void>;
  tap(selector: ExtendedSelector<T>, opts?: WaitOptions): Promise<void>;
  tapXY(x: number, y: number): Promise<void>;
  /** Double tap at viewport/device coordinates with the platform's double-tap gesture. */
  doubleTapXY(x: number, y: number): Promise<void>;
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
  /** Profile frames, memory and CPU (`start()` … `stop()`), and wait for the JS thread to go idle. */
  readonly profiler: AppProfiler;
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
  /** Capture subsequent browser logs and uncaught errors, without clearing other watchers. */
  watch(): BrowserLogWatch;
  getConsoleLogs(): Promise<BrowserConsoleLog[]>;
  getJSErrors(): Promise<BrowserJSError[]>;
  getHAR(): Promise<BrowserHAR>;
  /** Cookie-sharing API request client (Playwright `APIRequestContext` / Cypress `cy.request()` equivalent). */
  readonly request: ApiRequestContext;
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
  /** With `defaults.virtualClock` it also jumps over the page's pending `setTimeout`s. */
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
