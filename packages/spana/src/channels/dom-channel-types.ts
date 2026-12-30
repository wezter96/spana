import type { Selector } from "../schemas/selector.js";
import type {
  BrowserConsoleLog,
  BrowserJSError,
  BrowserMockResponse,
  BrowserRouteMatcher,
} from "../drivers/raw-driver.js";

export type DomChannelKind =
  | "bridge"
  | "cdp"
  | "webkit-inspector"
  | "playwright"
  | "bidi"
  | "safaridriver";

export interface DomRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DomElementMatch {
  id?: string;
  tag?: string;
  role?: string;
  text?: string;
  /** Whitespace-normalized `el.textContent` (immune to CSS `text-transform`, Playwright parity). */
  textContent?: string;
  value?: string;
  accessibilityLabel?: string;
  accessibleName?: string;
  accessibleDescription?: string;
  rect: DomRect;
  /** Verified hit-tested click coordinates inside the visible clipped region of the element (when resolved for an action). */
  clickPoint?: { x: number; y: number };
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
  viewportWidth: number;
  viewportHeight: number;
  visible: boolean;
  /** `opacity: 0` on the element or an ancestor (still visible; actions prefer opaque matches). */
  transparent?: boolean;
  enabled: boolean;
  clickable: boolean;
  focused?: boolean;
  checked?: boolean;
  editable?: boolean;
  empty?: boolean;
  className?: string;
  attributes?: Record<string, string>;
  /** True when the matched element lives inside a ShadowRoot */
  inShadowDom?: boolean;
  /** True when the matched element lives inside a same-origin iframe */
  inIframe?: boolean;
}

export interface DomIdleOptions {
  /** Max time to wait for idle in ms. Default: 5000. */
  timeout?: number;
  /** Quiet window after network/DOM/animations settle in ms. Default: 50. */
  quietPeriodMs?: number;
}

export interface DomWaitForSelectorOptions {
  /** Max time to wait in ms. Default: 5000. */
  timeoutMs?: number;
  /** Require the matched element to be visible, enabled, unobstructed, and stable for pointer actions. */
  forAction?: boolean;
  /** Bypass enabled, hit-test, view-transition, and stability checks while still scrolling into view. */
  force?: boolean;
  /** Fail early once the DOM stays quiet and document.readyState === "complete". */
  failFastWhenIdle?: boolean | undefined;
  /**
   * Quiet window in ms before failFastWhenIdle resolves empty: no DOM mutation and no network
   * activity for this long. Default: 250.
   */
  idleQuietMs?: number | undefined;
  /** How the host counts an open EventSource/WebSocket for failFastWhenIdle. Default: "busy". */
  idleStreams?: "busy" | "quiet-after-message" | undefined;
  /**
   * The host watches network activity itself (Direct CDP `Network.*` events), so the page needs
   * no fetch/XHR wrapper. Without it, failFastWhenIdle installs one on first use.
   */
  hostTracksNetwork?: boolean;
  /** Consecutive requestAnimationFrame frames the bounding box must remain stable (≤ 1px) when `forAction: true`. Default: 2 (0 when instantAnimations active). */
  stableFrames?: number;
  /** Verify center point via deep `elementFromPoint` (piercing Shadow DOM & iframes) when `forAction: true`. Default: true. */
  checkHitTest?: boolean | undefined;
  /** Respect app-owned `window.__SPANA_APP_READY__` signal when defined. Default: true. */
  waitForAppReady?: boolean;
  /**
   * Arm the capture-phase moving-target tap guard directly on the resolved element
   * before resolving (0 extra round-trips on Direct CDP when paired with `Runtime.addBinding`).
   */
  armTapGuard?: boolean;
  /** Echoed by the armed guard when its tap lands, so a host only counts the report for that tap. */
  tapGuardToken?: number;
  /** When `forAction` is false, include attached but non-visible elements instead of filtering them out. */
  includeHidden?: boolean;
}

export interface DomWaitForHiddenOptions {
  /** Max time to wait in ms. Default: 5000. */
  timeoutMs?: number;
}

export interface DomWaitForMatchOptions {
  /** Max time to wait in ms. Default: 5000. */
  timeoutMs?: number;
  /** Assertion kind evaluated reactively inside the page via MutationObserver. */
  kind:
    | "text"
    | "containsText"
    | "matchesText"
    | "value"
    | "attribute"
    | "accessibilityLabel"
    | "accessibleName"
    | "accessibleDescription"
    | "focused"
    | "checked"
    | "enabled"
    | "role"
    | "class"
    | "css"
    | "editable"
    | "empty"
    | "count"
    | "attached"
    | "inViewport"
    | "jsProperty"
    | "url"
    | "title";
  /** Expected value/substring (optional when `kind === "attribute"` or `"accessibilityLabel"` checks presence). */
  expected?: string | undefined;
  /** Expected JS property value (JSON-comparable) when `kind === "jsProperty"`. */
  expectedValue?: unknown;
  /** JS property name when `kind === "jsProperty"`. */
  propertyName?: string;
  /** Expected element count when `kind === "count"`. */
  expectedCount?: number;
  /** Minimum share of the element's area inside the viewport when `kind === "inViewport"` (0 = any). */
  viewportRatio?: number;
  /** When true on `kind === "count"`, count only visible matches (default: false — count all matches). */
  visibleOnly?: boolean;
  /** When true on `kind === "containsText"`, perform case-insensitive substring match (default: false — case-sensitive). */
  ignoreCase?: boolean;
  /** Attribute name when `kind === "attribute"`. */
  attributeName?: string;
  /** CSS property name when `kind === "css"`. */
  cssProperty?: string;
  /** RegExp source when matching by RegExp. */
  patternSource?: string;
  /** RegExp flags when matching by RegExp. */
  patternFlags?: string;
  /** Invert the match condition (`expect(...).not.*`). */
  negate?: boolean;
}

export interface DomFillOptions {
  /** Max time to wait for an editable actionable target in ms. Default: 5000. */
  timeoutMs?: number;
  /**
   * Verify center point via deep `elementFromPoint` before filling. Default: false, as in
   * Playwright: fill needs the target visible, enabled and editable, not hittable, so an input
   * under an autocomplete popover is still filled. Pointer actions keep the hit test.
   */
  checkHitTest?: boolean;
  /** Delay in ms before checking that a controlled input didn't remount/reset after fill. Default: 12. Set 0 for synchronous verify. */
  verifyDelayMs?: number;
}

export interface DomWaitForMatchResult {
  matched: boolean;
  actual?: string;
}

export interface DomStorageEntries {
  localStorage?: Record<string, string>;
  sessionStorage?: Record<string, string>;
  cookies?: Array<{ name: string; value: string; path?: string; domain?: string }>;
  capacitorPreferences?: Record<string, string>;
}

export interface DomClearStorageOptions {
  localStorage?: boolean;
  sessionStorage?: boolean;
  cookies?: boolean;
  indexedDB?: boolean;
  capacitorPreferences?: boolean;
}

export interface DomTargetInfo {
  id: string;
  title?: string | undefined;
  url?: string | undefined;
  type?: string | undefined;
}

/**
 * Unified DOM channel interface shared across:
 *   - `spana-bridge` (in-app WebSocket bridge, same JS on all 5 targets)
 *   - Android WebView CDP (`adb forward localabstract:webview_devtools_remote_<pid>`)
 *   - iOS WKWebView WebKit Remote Inspector (`isInspectable = true`)
 *   - Electron / Electrobun CDP or WebKit Inspector
 */
export interface DomChannel {
  readonly kind: DomChannelKind;
  isConnected(): boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Detach from the active page while keeping the underlying transport socket alive across relaunches. */
  detachPage?(): void;
  evaluate<T = unknown>(script: string | ((...args: never[]) => T), ...args: unknown[]): Promise<T>;
  /**
   * Evaluate a function or expression inside an iframe matched by `frameSelector`.
   * For same-origin accessible iframes (including `<iframe sandbox="allow-same-origin">` without
   * `allow-scripts`), runs in the parent realm bound to `(iframe.contentDocument, iframe.contentWindow, ...args)`
   * so Chromium's sandbox never blocks execution.
   */
  evaluateInFrame?<T = unknown>(
    frameSelector: Selector,
    script: string | ((doc: never, win: never, ...args: never[]) => T),
    ...args: unknown[]
  ): Promise<T>;
  query(selector: Selector): Promise<DomElementMatch[]>;
  /** MutationObserver-reactive DOM wait: resolves immediately when a matching visible element mounts & is actionable. */
  waitForSelector?(
    selector: Selector,
    opts?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]>;
  /** MutationObserver-reactive wait until no matching visible element remains. */
  waitForHidden?(selector: Selector, opts?: DomWaitForHiddenOptions): Promise<boolean>;
  /** MutationObserver-reactive wait until text/value/attribute matches (zero runner-side polling). */
  waitForMatch?(selector: Selector, opts: DomWaitForMatchOptions): Promise<DomWaitForMatchResult>;
  /** Atomic 1-round-trip actionability wait + focus + React/Vue-safe value fill + input/change dispatch. */
  fillDom?(selector: Selector, value: string, opts?: DomFillOptions): Promise<boolean>;
  tapDom(selector: Selector): Promise<boolean>;
  /** Focus the element, also inside a cross-origin frame. False when it is not there (yet). */
  focusDom?(selector: Selector): Promise<boolean>;
  /** Scroll a DOM element into the viewport center and return its updated bounding rect. */
  scrollIntoView?(selector: Selector): Promise<DomElementMatch | null>;
  dispatch?(selector: Selector, eventType: string, eventInit?: object): Promise<boolean>;
  waitForIdle?(opts?: DomIdleOptions): Promise<void>;
  setStorage?(entries: DomStorageEntries): Promise<void>;
  clearStorage?(opts?: DomClearStorageOptions): Promise<void>;
  reload?(): Promise<void>;
  mockNetwork?(matcher: BrowserRouteMatcher, response: BrowserMockResponse): Promise<void>;
  blockNetwork?(matcher: BrowserRouteMatcher): Promise<void>;
  clearNetworkMocks?(): Promise<void>;
  getConsoleLogs?(): Promise<BrowserConsoleLog[]>;
  getJSErrors?(): Promise<BrowserJSError[]>;
  listTargets?(): Promise<DomTargetInfo[]>;
  selectTarget?(targetId: string): Promise<void>;
  /** True when `waitForSelector({ armTapGuard: true })` arms the moving-target tap guard inline (eliminating the pre-tap evaluate RTT). */
  supportsInlineTapGuard?(): boolean;
  /** Fast single-attempt check & cleanup of the inline moving-target tap guard (fails open immediately on navigation). */
  checkTapGuard?(): Promise<boolean>;
  /** Execute a compiled sequence of DOM actions & assertions in a single in-page round-trip. */
  runBatch?(ops: readonly BatchStepOp[], defaultTimeoutMs?: number): Promise<BatchRunResponse>;
}

export type BatchStepOp =
  | { readonly op: "evaluate"; readonly expr: string; readonly label?: string }
  | { readonly op: "tap"; readonly selector: Selector; readonly timeoutMs?: number }
  | {
      readonly op: "fill";
      readonly selector: Selector;
      readonly text: string;
      readonly timeoutMs?: number;
    }
  | { readonly op: "pressKey"; readonly key: string; readonly selector?: Selector }
  | { readonly op: "expectVisible"; readonly selector: Selector; readonly timeoutMs?: number }
  | { readonly op: "expectHidden"; readonly selector: Selector; readonly timeoutMs?: number }
  | {
      readonly op: "expectText";
      readonly selector: Selector;
      readonly text: string;
      readonly exact?: boolean;
      readonly timeoutMs?: number;
    }
  | { readonly op: "expectEnabled"; readonly selector: Selector; readonly timeoutMs?: number }
  | { readonly op: "expectDisabled"; readonly selector: Selector; readonly timeoutMs?: number }
  | {
      readonly op: "expectValue";
      readonly selector: Selector;
      readonly value: string;
      readonly timeoutMs?: number;
    }
  | {
      readonly op: "expectCount";
      readonly selector: Selector;
      readonly count: number;
      readonly timeoutMs?: number;
    };

export interface BatchStepResult {
  readonly command: string;
  readonly selector?: unknown;
  readonly status: "passed" | "failed";
  readonly durationMs: number;
  readonly error?: string;
}

export interface BatchRunResponse {
  readonly ok: boolean;
  readonly failedIndex?: number;
  readonly error?: string;
  readonly steps: readonly BatchStepResult[];
}
