import { Predicate } from "effect";
import { ifDefined, whenObj } from "../core/compact.js";
import type { Element, Bounds } from "../schemas/element.js";
import type { Selector } from "../schemas/selector.js";
import type {
  BrowserConsoleLog,
  BrowserJSError,
  BrowserMockResponse,
  BrowserRouteMatcher,
} from "../drivers/raw-driver.js";
import { SPANA_WASM_HOOK_SCRIPT } from "../drivers/wasm-utils.js";
import { ARIA_SNAPSHOT_HELPERS } from "./aria-snapshot-script.js";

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

/** Convert a DomElementMatch + resolved screen bounds into Spana's unified Element shape. */
export function domMatchToElement(match: DomElementMatch, screenBounds?: Bounds): Element {
  return {
    ...ifDefined(match.id, (v) => ({ id: v })),
    ...ifDefined(match.text, (v) => ({ text: v })),
    ...ifDefined(match.textContent, (v) => ({ textContent: v })),
    ...ifDefined(match.value, (v) => ({ value: v })),
    ...ifDefined(match.accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(match.accessibleDescription, (v) => ({ accessibleDescription: v })),
    ...ifDefined(match.tag, (v) => ({ elementType: v })),
    ...ifDefined(match.role, (v) => ({ role: v })),
    bounds: screenBounds ?? {
      x: Math.round(match.rect.x),
      y: Math.round(match.rect.y),
      width: Math.round(match.rect.width),
      height: Math.round(match.rect.height),
    },
    enabled: match.enabled,
    visible: match.visible,
    clickable: match.clickable,
    ...ifDefined(match.focused, (v) => ({ focused: v })),
    ...ifDefined(match.checked, (v) => ({ checked: v })),
    ...ifDefined(match.editable, (v) => ({ editable: v })),
    ...ifDefined(match.empty, (v) => ({ empty: v })),
    ...ifDefined(match.className, (v) => ({ className: v })),
    ...whenObj(match.attributes && Object.keys(match.attributes).length > 0, {
      attributes: match.attributes,
    }),
  };
}

/**
 * Recursively serialize an argument into a JS literal expression that preserves
 * `undefined` at top-level AND inside nested arrays/objects (unlike `JSON.stringify`,
 * which turns `undefined` array items into `null` and omits `undefined` object keys),
 * as well as `NaN`, `Infinity`, `-0`, `bigint`, `Date`, and `RegExp`.
 */
function serializeNumberArg(val: number): string {
  if (Number.isNaN(val)) return "NaN";
  if (val === Infinity) return "Infinity";
  if (val === -Infinity) return "-Infinity";
  if (Object.is(val, -0)) return "-0";
  return String(val);
}

function serializeObjectArg(val: object, seen: WeakSet<object>): string {
  if (Predicate.isDate(val)) {
    const t = val.getTime();
    return `new Date(${Number.isNaN(t) ? "NaN" : t})`;
  }
  if (Predicate.isRegExp(val)) {
    return `new RegExp(${JSON.stringify(val.source)}, ${JSON.stringify(val.flags)})`;
  }
  if (seen.has(val)) return "null";
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      return `[${val.map((item) => serializeEvaluateArg(item, seen)).join(",")}]`;
    }
    const entries = Object.entries(val).map(
      // Computed keys keep an own enumerable "__proto__" key instead of changing the prototype.
      ([k, v]) => `[${JSON.stringify(k)}]:${serializeEvaluateArg(v, seen)}`,
    );
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(val);
  }
}

function serializeScalarArg(val: boolean | number | bigint | string): string {
  if (Predicate.isBoolean(val)) return val ? "true" : "false";
  if (Predicate.isNumber(val)) return serializeNumberArg(val);
  if (Predicate.isBigInt(val)) return `${val.toString()}n`;
  return JSON.stringify(val).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export function serializeEvaluateArg(val: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (val === undefined) return "undefined";
  if (val === null) return "null";
  if (
    Predicate.isBoolean(val) ||
    Predicate.isNumber(val) ||
    Predicate.isBigInt(val) ||
    Predicate.isString(val)
  ) {
    return serializeScalarArg(val);
  }
  if (typeof val === "object") return serializeObjectArg(val, seen);
  return "undefined";
}

function skipLineComment(code: string, start: number): number {
  let idx = start + 2;
  while (idx < code.length && code.charAt(idx) !== "\n") idx++;
  return idx;
}

function skipBlockComment(code: string, start: number): number {
  let idx = start + 2;
  while (idx + 1 < code.length && !(code.charAt(idx) === "*" && code.charAt(idx + 1) === "/")) {
    idx++;
  }
  return idx + 1;
}

function skipStringLiteral(code: string, start: number, quote: string): number {
  let idx = start + 1;
  while (idx < code.length) {
    const cur = code.charAt(idx);
    if (cur === "\\") {
      idx += 2;
      continue;
    }
    if (cur === quote) break;
    idx++;
  }
  return idx;
}

function skipRegexLiteral(code: string, start: number): number {
  let inClass = false;
  for (let idx = start + 1; idx < code.length; idx++) {
    const cur = code.charAt(idx);
    if (cur === "\\") {
      idx++;
    } else if (cur === "[" && !inClass) {
      inClass = true;
    } else if (cur === "]" && inClass) {
      inClass = false;
    } else if (cur === "/" && !inClass) {
      idx++;
      while (/[a-z]/i.test(code.charAt(idx))) idx++;
      return idx - 1;
    } else if (cur === "\n" || cur === "\r" || cur === "\u2028" || cur === "\u2029") {
      return idx - 1;
    }
  }
  return code.length;
}

function isIdentChar(ch: string): boolean {
  return ch.length > 0 && /[A-Za-z0-9_$]/.test(ch);
}

function bracketDepthDelta(ch: string): number {
  if (ch === "{" || ch === "(" || ch === "[") return 1;
  if (ch === "}" || ch === ")" || ch === "]") return -1;
  return 0;
}

/**
 * Detect whether a JS snippet contains a top-level `return` outside string literals,
 * template literals, comments, regex literals, and nested blocks/parentheses.
 * Prevents string literals like `"Download the VAT return (file)"` inside serialized selectors
 * from being mistaken for a bare function body needing `(function(){ ... })()` wrapping.
 */
function skipCommentOrLiteral(code: string, index: number, ch: string): number | null {
  if (ch === "/" && code.charAt(index + 1) === "/") {
    return skipLineComment(code, index);
  }
  if (ch === "/" && code.charAt(index + 1) === "*") {
    return skipBlockComment(code, index);
  }
  if (ch === '"' || ch === "'" || ch === "`") {
    return skipStringLiteral(code, index, ch);
  }
  return null;
}

interface ScriptAnalysis {
  hasTopLevelReturn: boolean;
  topLevelSemicolonCount: number;
  trailingSemicolonIndex: number;
  significantEnd: number;
}

function regexCanFollowWord(word: string): boolean {
  return /^(?:return|throw|case|yield|await|typeof|void|delete|in|of)$/.test(word);
}

function regexCanFollowPunctuation(ch: string): boolean {
  return "=(:,!&|?{}[+*%~<>^-;".includes(ch);
}

function analyzeScript(code: string): ScriptAnalysis {
  let depth = 0;
  let canRegex = true;
  let afterDot = false;
  let topLevelSemicolonCount = 0;
  let trailingSemicolonIndex = -1;
  let significantEnd = 0;
  const analysis = (hasTopLevelReturn: boolean): ScriptAnalysis => ({
    hasTopLevelReturn,
    topLevelSemicolonCount,
    trailingSemicolonIndex,
    significantEnd,
  });
  const breakTrailingSemicolon = () => {
    if (depth === 0 && topLevelSemicolonCount > 0) trailingSemicolonIndex = -1;
  };

  for (let i = 0; i < code.length; i++) {
    const ch = code.charAt(i);
    if (/\s/.test(ch)) continue;
    if (ch === "/" && (code.charAt(i + 1) === "/" || code.charAt(i + 1) === "*")) {
      // Comments are whitespace for regex context: operators inside them must not leak out.
      i = skipCommentOrLiteral(code, i, ch) ?? i;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      breakTrailingSemicolon();
      i = skipStringLiteral(code, i, ch);
      significantEnd = Math.min(i + 1, code.length);
      canRegex = false;
      afterDot = false;
      continue;
    }
    if (ch === "/" && canRegex) {
      breakTrailingSemicolon();
      i = skipRegexLiteral(code, i);
      significantEnd = Math.min(i + 1, code.length);
      canRegex = false;
      afterDot = false;
      continue;
    }
    if (isIdentChar(ch)) {
      breakTrailingSemicolon();
      let end = i + 1;
      while (isIdentChar(code.charAt(end))) end++;
      const word = code.slice(i, end);
      if (depth === 0 && word === "return" && !afterDot) return analysis(true);
      canRegex = regexCanFollowWord(word);
      afterDot = false;
      significantEnd = end;
      i = end - 1;
      continue;
    }

    const delta = bracketDepthDelta(ch);
    if (depth === 0 && ch === ";") {
      topLevelSemicolonCount++;
      trailingSemicolonIndex = i;
    } else {
      breakTrailingSemicolon();
    }
    if (delta !== 0) depth = Math.max(0, depth + delta);

    if ((ch === "+" || ch === "-") && code.charAt(i + 1) === ch) {
      i++;
      canRegex = false;
    } else {
      canRegex = regexCanFollowPunctuation(ch);
    }
    significantEnd = i + 1;
    afterDot = ch === ".";
  }
  return analysis(false);
}

/**
 * Build a self-contained JS expression string for evaluating either a string
 * expression/body or a function + serializable arguments inside a remote DOM.
 */
export function buildEvaluateExpression(
  script: string | ((...args: never[]) => unknown),
  args: unknown[] = [],
): string {
  if (typeof script === "function") {
    const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
    return `(${script.toString()})(${serializedArgs})`;
  }
  const trimmed = script.trim();
  if (
    !trimmed.startsWith("(") &&
    !trimmed.startsWith("async") &&
    analyzeScript(trimmed).hasTopLevelReturn
  ) {
    const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
    return `(function(){ ${trimmed} })(${serializedArgs})`;
  }
  return script;
}

function startsWithStatementKeyword(source: string): boolean {
  const match = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(source);
  return (
    match !== null &&
    /^(?:break|case|catch|class|const|continue|debugger|do|export|finally|for|function|if|import|let|switch|throw|try|var|while|with)$/.test(
      match[1] ?? "",
    )
  );
}

function buildFrameStringInvocation(script: string): string {
  const analysis = analyzeScript(script);
  if (analysis.hasTopLevelReturn) {
    return `(function(document, window){ ${script} })(fDoc, fWin)`;
  }
  const hasSimpleTrailingSemicolon =
    analysis.topLevelSemicolonCount === 1 && analysis.trailingSemicolonIndex >= 0;
  const expression = hasSimpleTrailingSemicolon
    ? script.slice(0, analysis.trailingSemicolonIndex)
    : script.slice(0, analysis.significantEnd);
  const isExpression =
    expression.trim().length > 0 &&
    !expression.trimStart().startsWith("{") &&
    !startsWithStatementKeyword(expression);
  if (analysis.topLevelSemicolonCount === 0 || (hasSimpleTrailingSemicolon && isExpression)) {
    return `(function(document, window){ return (${expression}); })(fDoc, fWin)`;
  }
  return `(function(document, window){ ${script} })(fDoc, fWin)`;
}

/**
 * Build a parent-realm JS expression that locates a same-origin `<iframe>` matching
 * `frameSelector` and invokes `script(contentDocument, contentWindow, ...args)` in the
 * parent realm — bypassing Chromium's `allow-scripts` block on `<iframe sandbox="allow-same-origin">`.
 */
export function buildDomFrameEvaluateScript(
  frameSelector: Selector,
  script: string | ((doc: never, win: never, ...args: never[]) => unknown),
  args: unknown[] = [],
): string {
  const serializedFrame = JSON.stringify(serializeSelectorForDom(frameSelector));
  const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
  const invoke =
    typeof script === "function"
      ? `(${script.toString()})(fDoc, fWin${serializedArgs ? `, ${serializedArgs}` : ""})`
      : buildFrameStringInvocation(script);
  return `(function(frameSel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(frameSel, "prefer");
    for (var i = 0; i < hits.length; i++) {
      var el = hits[i].el;
      if (el && el.tagName === "IFRAME") {
        var fDoc = null;
        var fWin = null;
        try { fDoc = el.contentDocument; fWin = el.contentWindow; } catch (e) {}
        if (fDoc && fDoc.documentElement) {
          return { __spanaFrameEvalOk: true, value: (${invoke}) };
        }
      }
    }
    return { __spanaFrameEvalOk: false };
  })(${serializedFrame})`;
}

type SerializedDomPrimitive = string | number | boolean | null | undefined;
type SerializedDomValue =
  | SerializedDomPrimitive
  | readonly SerializedDomValue[]
  | SerializedDomObject;
interface SerializedDomObject {
  [key: string]: SerializedDomValue;
}

/**
 * Convert a `Selector` (which may contain RegExp values in `name`, `hasText`, `hasNotText`,
 * and nested `within` / `frame` selectors) into a JSON-safe payload for remote DOM evaluation.
 */
function serializeSelectorObject(sel: object): SerializedDomValue {
  if (Predicate.isRegExp(sel)) {
    return { __spanaRegex: sel.source, flags: sel.flags };
  }
  if (Array.isArray(sel)) {
    return sel.map((item) => serializeSelectorForDom(item));
  }
  const out: SerializedDomObject = {};
  for (const [k, v] of Object.entries(sel)) {
    if (v !== undefined) {
      out[k] = serializeSelectorForDom(v);
    }
  }
  return out;
}

function isSerializedDomPrimitive(val: unknown): val is SerializedDomPrimitive {
  return (
    val === null ||
    val === undefined ||
    Predicate.isString(val) ||
    Predicate.isNumber(val) ||
    Predicate.isBoolean(val)
  );
}

export function serializeSelectorForDom(sel: unknown): SerializedDomValue {
  if (isSerializedDomPrimitive(sel)) return sel;
  if (typeof sel === "object") return serializeSelectorObject(sel);
  return undefined;
}

/**
 * Shared in-page helper snippet that recursively pierces open Shadow DOM
 * (`el.shadowRoot`, essential for Ionic/Capacitor `ion-button`/`ion-input`)
 * and accessible same-origin `<iframe>`s (accumulating top-level viewport
 * offsets so native tap coordinates remain pixel-accurate), and supports
 * full composable selectors (`role`+`name`, `css`, `within`, `frame`, `hasText`, `hasNotText`, `nth`/`first`/`last`).
 */
/**
 * How long a view transition's `::view-transition` animations may make no progress before an action
 * waiting on it skips the transition (headless Chrome sometimes stops producing frames mid-transition
 * and only ends it at its ~4 s fallback).
 */
export const VIEW_TRANSITION_STALL_MS = 750;

declare const __SPANA_DOM_HELPERS_MIN__: string | undefined;

export const SHARED_DOM_TRAVERSAL_HELPERS =
  typeof __SPANA_DOM_HELPERS_MIN__ === "string"
    ? __SPANA_DOM_HELPERS_MIN__
    : `
  // Spana's own waits run on real time: app.clock replaces the page's timers (see virtual-clock.ts).
  function spanaNative() {
    return (typeof window !== "undefined" && window.__spanaNative) || globalThis;
  }
  function normWs(val) {
    return String(val == null ? "" : val).replace(/[\\s\\u00a0\\u202f]+/g, " ").trim();
  }
  function compileSpec(spec, exact) {
    if (spec && typeof spec === "object" && typeof spec.__spanaRegex === "string") {
      try {
        return { re: new RegExp(spec.__spanaRegex, spec.flags || ""), exact: Boolean(exact), invalid: false };
      } catch (e) {
        return { re: null, exact: Boolean(exact), invalid: true };
      }
    }
    var needle = normWs(spec);
    return {
      re: null,
      exact: Boolean(exact),
      needle: needle,
      lowerNeedle: exact ? needle : needle.toLowerCase(),
      invalid: false,
    };
  }
  function matchCompiledSpec(actual, compiled) {
    if (!compiled || compiled.invalid) return false;
    var raw = String(actual || "");
    var str = normWs(raw);
    if (compiled.re) {
      if (compiled.re.global || compiled.re.sticky) compiled.re.lastIndex = 0;
      if (compiled.re.test(raw)) return true;
      if (compiled.re.global || compiled.re.sticky) compiled.re.lastIndex = 0;
      return compiled.re.test(str);
    }
    if (compiled.exact) return str === compiled.needle;
    return str.toLowerCase().indexOf(compiled.lowerNeedle) !== -1;
  }
  function matchSpec(actual, spec, exact) {
    return matchCompiledSpec(actual, compileSpec(spec, exact));
  }
  function isInsideSectioningContent(el) {
    var cur = el && el.parentElement;
    var guard = 0;
    while (cur && guard++ < 32) {
      var ptag = cur.tagName ? cur.tagName.toUpperCase() : "";
      if (ptag === "ARTICLE" || ptag === "ASIDE" || ptag === "MAIN" || ptag === "NAV" || ptag === "SECTION") {
        return true;
      }
      var prole = (cur.getAttribute && cur.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/)[0] || "";
      if (prole === "article" || prole === "complementary" || prole === "main" || prole === "navigation" || prole === "region") {
        return true;
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return false;
  }
  function getImplicitRole(el) {
    if (!el || !el.getAttribute) return "generic";
    var explicit = (el.getAttribute("role") || "").trim().toLowerCase();
    if (explicit) return explicit.split(/\\s+/)[0] || "generic";
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "BUTTON") return "button";
    if (tag === "A") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") return (el.hasAttribute("multiple") || Number(el.getAttribute("size") || 0) > 1) ? "listbox" : "combobox";
    if (tag === "OPTION") return "option";
    if (tag === "IMG") return el.getAttribute("alt") === "" ? "presentation" : "img";
    if (tag === "DIALOG") return "dialog";
    if (tag === "NAV") return "navigation";
    if (tag === "MAIN") return "main";
    if (tag === "HEADER") return isInsideSectioningContent(el) ? "generic" : "banner";
    if (tag === "FOOTER") return isInsideSectioningContent(el) ? "generic" : "contentinfo";
    if (tag === "ASIDE") return "complementary";
    if (tag === "UL" || tag === "OL") return "list";
    if (tag === "LI") return "listitem";
    if (tag === "TABLE") return "table";
    if (tag === "TR") return "row";
    if (tag === "TD") return "cell";
    if (tag === "TH") {
      var scope = (el.getAttribute("scope") || "").trim().toLowerCase();
      if (scope === "row" || scope === "rowgroup") return "rowheader";
      if (scope === "col" || scope === "colgroup") return "columnheader";
      var tr = el.parentElement;
      if (tr && tr.tagName && tr.tagName.toUpperCase() === "TR" && !(el.closest && el.closest("thead"))) {
        if (tr.querySelector && tr.querySelector("td")) return "rowheader";
      }
      return "columnheader";
    }
    if (tag === "ARTICLE") return "article";
    if (tag === "FORM") return "form";
    if (tag === "FIELDSET") return "group";
    if (tag === "FIGURE") return "figure";
    if (tag === "METER") return "meter";
    if (tag === "OUTPUT") return "status";
    if (tag === "P") return "paragraph";
    if (tag === "STRONG") return "strong";
    if (tag === "PROGRESS") return "progressbar";
    if (tag === "HR") return "separator";
    if (tag === "SECTION") {
      return (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || Boolean((el.getAttribute("title") || "").trim())) ? "region" : "generic";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") {
      var t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return el.hasAttribute("list") ? "combobox" : "searchbox";
      if (t === "number") return "spinbutton";
      if (t === "range") return "slider";
      if (t === "hidden") return "generic";
      return el.hasAttribute("list") ? "combobox" : "textbox";
    }
    return "generic";
  }
  var BLOCK_TAGS = {
    ADDRESS: 1, ARTICLE: 1, ASIDE: 1, BLOCKQUOTE: 1, BR: 1, DD: 1, DETAILS: 1,
    DIALOG: 1, DIV: 1, DL: 1, DT: 1, FIELDSET: 1, FIGCAPTION: 1, FIGURE: 1,
    FOOTER: 1, FORM: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, HEADER: 1,
    HGROUP: 1, HR: 1, LI: 1, MAIN: 1, NAV: 1, OL: 1, P: 1, PRE: 1, SECTION: 1,
    SUMMARY: 1, TABLE: 1, TD: 1, TH: 1, TR: 1, UL: 1,
  };
  // Name-from-content separates any child that is not laid out as plain inline
  // (Chrome/Playwright parity): flex/grid items are blockified, so sibling
  // <span>s in a flex button still read as separate words.
  var _lastTextStyleEl = null;
  var _lastTextStyle = null;
  function isSpacedNameChild(child, cTag, knownStyle) {
    var cst = knownStyle;
    if (!cst) {
      var cwin = (child.ownerDocument && child.ownerDocument.defaultView) || window;
      cst = cwin && cwin.getComputedStyle ? cwin.getComputedStyle(child) : null;
    }
    if (cst && cst.display) return cst.display !== "inline";
    return Boolean(BLOCK_TAGS[cTag]);
  }
  // The element's own document (an iframe's, not the top one), through open shadow roots.
  function isFocusedEl(el) {
    var ae = (el.ownerDocument || document).activeElement;
    while (ae && ae !== el && ae.shadowRoot && ae.shadowRoot.activeElement) ae = ae.shadowRoot.activeElement;
    return ae === el;
  }
  // Whitespace is collapsed once over the joined name (the spec's flat string), so an inline
  // child's own leading/trailing space survives: Filters<span> (1)</span> -> "Filters (1)" (2.37).
  function visibleTextOf(node, allowHiddenRoot, skipControl) {
    return normWs(rawVisibleTextOf(node, allowHiddenRoot, skipControl, false));
  }
  function rawVisibleTextOf(node, allowHiddenRoot, skipControl, needStyle) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    var ownStyle = null;
    if (node.nodeType === 1) {
      if (skipControl && node === skipControl) return "";
      var t = node.tagName ? node.tagName.toUpperCase() : "";
      if (t === "BR") return " ";
      if (t === "SCRIPT" || t === "STYLE" || t === "NOSCRIPT" || t === "TEMPLATE") return "";
      if (skipControl && (t === "SELECT" || t === "TEXTAREA" || t === "INPUT")) return "";
      if (t === "IMG") {
        var imgAlt = node.getAttribute && node.getAttribute("alt");
        return imgAlt ? normWs(imgAlt) : "";
      }
      if (t === "SVG") {
        var svgRole = (node.getAttribute && node.getAttribute("role") || "").trim().toLowerCase();
        var svgLabel = node.getAttribute && node.getAttribute("aria-label");
        if (svgLabel && svgLabel.trim()) return normWs(svgLabel);
        if (svgRole === "img") {
          var svgTitle = node.querySelector && node.querySelector("title");
          if (svgTitle && svgTitle.textContent) return normWs(svgTitle.textContent);
        }
      }
      if (!allowHiddenRoot) {
        if (node.getAttribute && node.getAttribute("aria-hidden") === "true") return "";
        var fastVisible = false;
        if (!needStyle && typeof node.checkVisibility === "function") {
          try {
            if (node.checkVisibility({ visibilityProperty: true })) fastVisible = true;
          } catch (e) {}
        }
        if (!fastVisible) {
          var win = (node.ownerDocument && node.ownerDocument.defaultView) || window;
          if (win && win.getComputedStyle) {
            ownStyle = win.getComputedStyle(node);
            if (ownStyle && (ownStyle.display === "none" || ownStyle.visibility === "hidden" || ownStyle.visibility === "collapse")) {
              return "";
            }
          }
        }
      }
    }
    var out = [];
    if (node.shadowRoot) {
      var stxt = rawVisibleTextOf(node.shadowRoot, false, skipControl, false);
      if (stxt) out.push(stxt);
    }
    var kids = node.childNodes || [];
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      var k = rawVisibleTextOf(child, false, skipControl, true);
      if (!k) continue;
      var cTag = child && child.nodeType === 1 && child.tagName ? child.tagName.toUpperCase() : "";
      if (cTag) {
        var knownSt = _lastTextStyleEl === child ? _lastTextStyle : null;
        if (isSpacedNameChild(child, cTag, knownSt)) {
          out.push(" ", k, " ");
        } else {
          out.push(k);
        }
      } else {
        out.push(k);
      }
    }
    if (ownStyle) {
      _lastTextStyleEl = node;
      _lastTextStyle = ownStyle;
    }
    return out.join("");
  }
  function ensureNetworkTracker() {
    if (typeof window === "undefined" || window.__spanaNetHooked) return;
    try {
      window.__spanaNetHooked = true;
      window.__spanaInflightNet = window.__spanaInflightNet || 0;
      window.__spanaLastNetEnd = window.__spanaLastNetEnd || 0;
      if (typeof window.fetch === "function") {
        var origFetch = window.fetch;
        window.fetch = function() {
          window.__spanaInflightNet = (window.__spanaInflightNet || 0) + 1;
          var done = false;
          var finish = function() {
            if (done) return;
            done = true;
            window.__spanaInflightNet = Math.max(0, (window.__spanaInflightNet || 1) - 1);
            window.__spanaLastNetEnd = spanaNative().Date.now();
          };
          try {
            var p = origFetch.apply(this, arguments);
            if (p && typeof p.then === "function") {
              p.then(finish, finish);
            } else {
              finish();
            }
            return p;
          } catch (e) {
            finish();
            throw e;
          }
        };
      }
      if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype && typeof XMLHttpRequest.prototype.send === "function") {
        var origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function() {
          window.__spanaInflightNet = (window.__spanaInflightNet || 0) + 1;
          var done = false;
          var finish = function() {
            if (done) return;
            done = true;
            window.__spanaInflightNet = Math.max(0, (window.__spanaInflightNet || 1) - 1);
            window.__spanaLastNetEnd = spanaNative().Date.now();
          };
          try {
            this.addEventListener("loadend", finish, { once: true });
            return origSend.apply(this, arguments);
          } catch (e) {
            finish();
            throw e;
          }
        };
      }
    } catch (e) {}
  }
  function hasInflightNetwork(quietMs) {
    if (typeof window === "undefined" || !window.__spanaNetHooked) return false;
    if ((window.__spanaInflightNet || 0) > 0) return true;
    var lastEnd = window.__spanaLastNetEnd || 0;
    if (lastEnd > 0 && spanaNative().Date.now() - lastEnd < (quietMs || 250)) return true;
    return false;
  }
  // Playwright's first visibility rule (domUtils isElementStyleVisibilityVisible): Element.checkVisibility().
  // It sees what an ancestor walk cannot: the content of a closed <details> is hidden by the UA
  // shadow tree's ::details-content slot (content-visibility: hidden), not by any ancestor's style
  // (0.30.1). A display: contents element has no box, so checkVisibility() is false for it; the
  // callers judge it by its children. Without checkVisibility (old engines), the same details rule.
  function isHiddenByCheckVisibility(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility()) return false;
      } catch (e) {
        return false;
      }
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var cs = win && win.getComputedStyle ? win.getComputedStyle(el) : null;
      if (cs && cs.display === "contents") return false;
      return true;
    }
    var details = el.closest ? el.closest("details,summary") : null;
    return !!(details && details !== el && details.nodeName === "DETAILS" && !details.open);
  }
  function isVisiblyHiddenInAncestorChain(el) {
    if (!el) return true;
    // Fast path: native Blink checkVisibility({ visibilityProperty: true }) checks the entire
    // ancestor box chain (display: none, content-visibility: hidden, closed <details>) AND own
    // computed visibility (hidden/collapse) in C++ with 0 getComputedStyle() calls.
    // Note: display: contents has no box so checkVisibility() returns false and falls through.
    if (el.nodeType === 1 && typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility({ visibilityProperty: true })) return false;
      } catch (e) {}
      var fastWin = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var fastCs = fastWin && fastWin.getComputedStyle ? fastWin.getComputedStyle(el) : null;
      if (!fastCs || fastCs.display !== "contents") return true;
    } else if (isHiddenByCheckVisibility(el)) {
      return true;
    }
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.nodeType === 1 && win && win.getComputedStyle) {
        var cs = win.getComputedStyle(cur);
        if (cs) {
          if (cs.display === "none") return true;
          if (cs.contentVisibility === "hidden") return true;
        }
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    if (el.nodeType === 1 && win && win.getComputedStyle) {
      var selfCs = win.getComputedStyle(el);
      if (selfCs && (selfCs.visibility === "hidden" || selfCs.visibility === "collapse")) return true;
    }
    return false;
  }
  // opacity: 0 on the element or an ancestor. Such an element still counts as visible
  // (Playwright's toBeVisible), but an action prefers an opaque match: a closed menu kept at
  // opacity 0 must not take the click meant for the button the user sees.
  function isTransparent(el) {
    if (el && el.nodeType === 1 && typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility({ opacityProperty: true })) return false;
      } catch (e) {}
    }
    var win = (el && el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.nodeType === 1 && win && win.getComputedStyle) {
        var cs = win.getComputedStyle(cur);
        if (cs && cs.opacity === "0") return true;
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return false;
  }
  function pickActionIndex(items, elOf) {
    var last = items.length - 1;
    for (var i = last; i >= 0; i--) {
      if (!isTransparent(elOf(items[i]))) return i;
    }
    return last;
  }
  function isHiddenInAncestorChain(el) {
    if (!el) return true;
    // Attribute-only aria-hidden walk avoids getComputedStyle on every ancestor.
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return true;
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    return isVisiblyHiddenInAncestorChain(el);
  }
  function isAriaHidden(el) {
    if (el && el.tagName && el.tagName.toUpperCase() === "OPTION") {
      var parentSel = el.closest ? el.closest("select") : el.parentElement;
      if (parentSel) {
        return isHiddenInAncestorChain(parentSel);
      }
    }
    if (isHiddenInAncestorChain(el)) return true;
    if (el && el.nodeType === 1) {
      // If checkVisibility() is true, el has a layout box so it cannot be display: contents.
      if (typeof el.checkVisibility === "function") {
        try {
          if (el.checkVisibility()) return false;
        } catch (e) {}
      }
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var st = win && win.getComputedStyle ? win.getComputedStyle(el) : null;
      if (st && st.display === "contents") {
        return !hasVisibleDescendant(el, 0);
      }
    }
    return false;
  }
  function hasVisibleDescendant(el, depth) {
    if (!el || depth > 8) return false;
    var kids = el.children || [];
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (!child || child.nodeType !== 1) continue;
      var cr = child.getBoundingClientRect ? child.getBoundingClientRect() : { width: 0, height: 0 };
      if (isVisible(child, cr, depth + 1)) return true;
    }
    if (el.shadowRoot && el.shadowRoot.children) {
      var skids = el.shadowRoot.children;
      for (var j = 0; j < skids.length; j++) {
        var sc = skids[j];
        if (!sc || sc.nodeType !== 1) continue;
        var sr = sc.getBoundingClientRect ? sc.getBoundingClientRect() : { width: 0, height: 0 };
        if (isVisible(sc, sr, depth + 1)) return true;
      }
    }
    return false;
  }
  function getContentsUnionRect(el, depth) {
    if (!el || depth > 8) return null;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var found = false;
    var visit = function(list) {
      for (var i = 0; i < list.length; i++) {
        var child = list[i];
        if (!child || child.nodeType !== 1) continue;
        var win = (child.ownerDocument && child.ownerDocument.defaultView) || window;
        var cst = win && win.getComputedStyle ? win.getComputedStyle(child) : null;
        if (cst && (cst.display === "none" || cst.visibility === "hidden" || cst.visibility === "collapse")) continue;
        var r = cst && cst.display === "contents"
          ? getContentsUnionRect(child, depth + 1)
          : (child.getBoundingClientRect ? child.getBoundingClientRect() : null);
        if (r && r.width > 0 && r.height > 0) {
          found = true;
          if (r.x < minX) minX = r.x;
          if (r.y < minY) minY = r.y;
          if (r.x + r.width > maxX) maxX = r.x + r.width;
          if (r.y + r.height > maxY) maxY = r.y + r.height;
        }
      }
    };
    if (el.children) visit(el.children);
    if (el.shadowRoot && el.shadowRoot.children) visit(el.shadowRoot.children);
    if (!found) return null;
    return { x: minX, y: minY, left: minX, top: minY, width: maxX - minX, height: maxY - minY, right: maxX, bottom: maxY };
  }
  function headingLevelOf(el) {
    if (!el) return null;
    var explicit = el.getAttribute && el.getAttribute("aria-level");
    if (explicit) {
      var parsed = parseInt(explicit, 10);
      if (!isNaN(parsed)) return parsed;
    }
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    var m = /^H([1-6])$/.exec(tag);
    return m ? parseInt(m[1], 10) : null;
  }
  // Names from the element's own markup: value, placeholder, alt, legend, caption, figcaption.
  function nativeMarkupName(el, tag, doc) {
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      // Fallback for DOMs without HTMLElement.labels.
      if (!el.labels && el.id && doc.querySelector) {
        try {
          var escId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(el.id) : el.id;
          var forLbl = doc.querySelector('label[for="' + escId + '"]');
          if (forLbl) {
            var ft = visibleTextOf(forLbl, false, el);
            if (ft) return ft;
          }
        } catch (e) {}
      }
      if (!el.labels && el.closest) {
        var wrapLbl = el.closest("label");
        if (wrapLbl) {
          var wt = visibleTextOf(wrapLbl, false, el);
          if (wt) return wt;
        }
      }
      var itype = tag === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";
      if ((itype === "button" || itype === "submit" || itype === "reset") && el.value) {
        return String(el.value).trim();
      }
      var ph = el.getAttribute && el.getAttribute("placeholder");
      if (ph && ph.trim()) return ph.trim();
    }
    if (tag === "IMG") {
      var alt = el.getAttribute && el.getAttribute("alt");
      if (alt && alt.trim()) return alt.trim();
    }
    if (tag === "FIELDSET") {
      var fkids = el.children || [];
      for (var fi = 0; fi < fkids.length; fi++) {
        var fk = fkids[fi];
        if (fk && fk.tagName && fk.tagName.toUpperCase() === "LEGEND") {
          var ltxt = visibleTextOf(fk, false, null);
          if (ltxt) return ltxt;
          break;
        }
      }
    }
    if (tag === "TABLE") {
      var tkids = el.children || [];
      for (var ti = 0; ti < tkids.length; ti++) {
        var tk = tkids[ti];
        if (tk && tk.tagName && tk.tagName.toUpperCase() === "CAPTION") {
          var ctxt = visibleTextOf(tk, false, null);
          if (ctxt) return ctxt;
          break;
        }
      }
    }
    if (tag === "FIGURE") {
      var fgkids = el.children || [];
      for (var fgi = 0; fgi < fgkids.length; fgi++) {
        var fgk = fgkids[fgi];
        if (fgk && fgk.tagName && fgk.tagName.toUpperCase() === "FIGCAPTION") {
          var fgtxt = visibleTextOf(fgk, false, null);
          if (fgtxt) return fgtxt;
          break;
        }
      }
    }
    return null;
  }
  function getAccessibleName(el) {
    if (!el) return "";
    var doc = el.ownerDocument || document;
    var labelledBy = el.getAttribute && el.getAttribute("aria-labelledby");
    var hasLabelledByRefs = false;
    if (labelledBy) {
      var parts = [];
      var ids = labelledBy.trim().split(/\\s+/);
      for (var i = 0; i < ids.length; i++) {
        var ref = doc.getElementById ? doc.getElementById(ids[i]) : null;
        if (ref) {
          hasLabelledByRefs = true;
          var rt = visibleTextOf(ref, true, null);
          if (rt) parts.push(rt);
        }
      }
      if (parts.length > 0) return parts.join(" ").replace(/\\s+/g, " ").trim();
    }
    var ariaLabel = el.getAttribute && el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    // Labelable elements take their name from every associated <label> (wrapping or for=),
    // joined by spaces, unless aria-labelledby resolved to elements — Playwright's roleUtils
    // (METER and PROGRESS joined the INPUT/SELECT/TEXTAREA branch in 1.65; BUTTON and OUTPUT
    // have their own). A label on an element that only has an ARIA role names nothing.
    // An <input type=button|submit|reset> is named by its value, never a label.
    var inType = tag === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    var namedByLabels =
      tag === "METER" || tag === "PROGRESS" || tag === "OUTPUT" || tag === "BUTTON" ||
      tag === "TEXTAREA" || tag === "SELECT" ||
      (tag === "INPUT" && !{ button: 1, submit: 1, reset: 1, hidden: 1 }[inType]);
    if (!hasLabelledByRefs && namedByLabels && el.labels && el.labels.length) {
      var lparts = [];
      for (var li = 0; li < el.labels.length; li++) {
        var lt = visibleTextOf(el.labels[li], false, el);
        if (lt) lparts.push(lt);
      }
      return lparts.join(" ").replace(/\\s+/g, " ").trim();
    }
    if (/^(INPUT|TEXTAREA|SELECT|IMG|FIELDSET|TABLE|FIGURE)$/.test(tag)) {
      var markupName = nativeMarkupName(el, tag, doc);
      if (markupName !== null) return markupName;
    }
    var role = getImplicitRole(el);
    var nameFromAuthorOnly = {
      list: 1, navigation: 1, main: 1, region: 1, form: 1, dialog: 1, alertdialog: 1,
      table: 1, grid: 1, tablist: 1, tabpanel: 1, menu: 1, menubar: 1, toolbar: 1,
      tree: 1, group: 1, radiogroup: 1, feed: 1, article: 1, banner: 1, complementary: 1,
      contentinfo: 1, search: 1, combobox: 1, listbox: 1, log: 1, marquee: 1, status: 1,
      timer: 1, alert: 1, application: 1, document: 1, directory: 1, figure: 1, img: 1,
      math: 1, meter: 1, progressbar: 1, scrollbar: 1, separator: 1, slider: 1,
      spinbutton: 1, textbox: 1, searchbox: 1,
    };
    if (role && nameFromAuthorOnly[role]) {
      var authorTitle = el.getAttribute && el.getAttribute("title");
      return authorTitle ? authorTitle.trim() : "";
    }
    var txt = visibleTextOf(el, false, null);
    if (txt) return txt;
    var title = el.getAttribute && el.getAttribute("title");
    return title ? title.trim() : "";
  }
  function getAccessibleDescription(el) {
    if (!el) return "";
    var doc = el.ownerDocument || document;
    var describedBy = el.getAttribute && el.getAttribute("aria-describedby");
    if (describedBy) {
      var parts = [];
      var ids = describedBy.trim().split(/\\s+/);
      for (var i = 0; i < ids.length; i++) {
        var ref = doc.getElementById ? doc.getElementById(ids[i]) : null;
        if (ref) {
          var rt = visibleTextOf(ref, true, null);
          if (rt) parts.push(rt);
        }
      }
      if (parts.length > 0) return parts.join(" ").replace(/\\s+/g, " ").trim();
    }
    var ariaDesc = el.getAttribute && el.getAttribute("aria-description");
    if (ariaDesc && ariaDesc.trim()) return ariaDesc.trim();
    var title = el.getAttribute && el.getAttribute("title");
    if (title && title.trim()) {
      var accName = getAccessibleName(el);
      if (accName && accName !== title.trim()) return title.trim();
    }
    return "";
  }
  function getIframeTransform(frameEl) {
    var fr = frameEl.getBoundingClientRect();
    var fwin = (frameEl.ownerDocument && frameEl.ownerDocument.defaultView) || window;
    var fcs = fwin && fwin.getComputedStyle ? fwin.getComputedStyle(frameEl) : null;
    var bLeft = fcs ? (parseFloat(fcs.borderLeftWidth) || 0) : 0;
    var bTop = fcs ? (parseFloat(fcs.borderTopWidth) || 0) : 0;
    var bRight = fcs ? (parseFloat(fcs.borderRightWidth) || 0) : 0;
    var bBottom = fcs ? (parseFloat(fcs.borderBottomWidth) || 0) : 0;
    var layoutW = frameEl.offsetWidth || (frameEl.clientWidth + bLeft + bRight);
    var layoutH = frameEl.offsetHeight || (frameEl.clientHeight + bTop + bBottom);
    var sx = layoutW > 0 ? (fr.width / layoutW) : 1;
    var sy = layoutH > 0 ? (fr.height / layoutH) : 1;
    if (!isFinite(sx) || sx <= 0) sx = 1;
    if (!isFinite(sy) || sy <= 0) sy = 1;
    return { left: fr.left + bLeft * sx, top: fr.top + bTop * sy, scaleX: sx, scaleY: sy };
  }
  function ensureShadowHook() {
    if (typeof window === "undefined" || window.__spanaShadowHooked) return;
    window.__spanaShadowHooked = true;
    window.__spanaShadowGen = window.__spanaShadowGen || 0;
    try {
      if (typeof Element !== "undefined" && Element.prototype && typeof Element.prototype.attachShadow === "function") {
        var origAttachShadow = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function() {
          window.__spanaShadowGen = (window.__spanaShadowGen || 0) + 1;
          return origAttachShadow.apply(this, arguments);
        };
      }
    } catch (e) {}
  }
  // Text replacements cannot add/remove a shadow host or iframe. Keep the structural
  // index warm for live counters and textContent updates, including synchronous queries
  // before MutationObserver delivery (takeRecords below).
  function hasStructuralChanges(records) {
    for (var r = 0; r < records.length; r++) {
      var record = records[r];
      for (var a = 0; a < record.addedNodes.length; a++) {
        if (record.addedNodes[a].nodeType === 1) return true;
      }
      for (var d = 0; d < record.removedNodes.length; d++) {
        if (record.removedNodes[d].nodeType === 1) return true;
      }
    }
    return false;
  }
  function getDirectChildHosts(root) {
    ensureShadowHook();
    var canCache =
      typeof window !== "undefined" &&
      typeof WeakMap === "function" &&
      typeof MutationObserver === "function" &&
      (root.nodeType === 9 || root.nodeType === 11);
    var shadowGen = typeof window !== "undefined" ? (window.__spanaShadowGen || 0) : 0;
    var cache = null;
    var entry = null;
    if (canCache) {
      cache = window.__spanaRootCache || (window.__spanaRootCache = new WeakMap());
      entry = cache.get(root);
      if (entry) {
        if (entry.obs && typeof entry.obs.takeRecords === "function" && hasStructuralChanges(entry.obs.takeRecords())) {
          entry.dirty = true;
        }
        if (!entry.dirty && entry.shadowGen === shadowGen) {
          return entry;
        }
      }
    } else if (
      root.nodeType === 1 &&
      typeof window !== "undefined" &&
      window.__spanaRootCache &&
      typeof root.getRootNode === "function"
    ) {
      // Reuse a valid enclosing index for Element scopes (e.g. within()). Filtering the
      // usually tiny host lists avoids scanning every descendant on each scoped lookup.
      // contains() stays in this light tree; collectRoots handles nested roots separately.
      var enclosing = root.getRootNode();
      if (enclosing && (enclosing.nodeType === 9 || enclosing.nodeType === 11)) {
        var encEntry = window.__spanaRootCache.get(enclosing);
        if (encEntry) {
          if (encEntry.obs && typeof encEntry.obs.takeRecords === "function" && hasStructuralChanges(encEntry.obs.takeRecords())) {
            encEntry.dirty = true;
          }
          if (!encEntry.dirty && encEntry.shadowGen === shadowGen) {
            if (encEntry.shadowHosts.length === 0 && encEntry.iframes.length === 0) return encEntry;
            return {
              shadowHosts: encEntry.shadowHosts.filter(function(host) { return host !== root && root.contains(host); }),
              iframes: encEntry.iframes.filter(function(frame) { return frame !== root && root.contains(frame); })
            };
          }
        }
      }
    }
    var shadowHosts = [];
    var iframes = [];
    var nodes = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.shadowRoot) shadowHosts.push(el);
      if (el.tagName === "IFRAME") iframes.push(el);
    }
    if (canCache && cache) {
      if (!entry) {
        entry = { shadowHosts: shadowHosts, iframes: iframes, dirty: false, shadowGen: shadowGen, obs: null };
        try {
          var obs = new MutationObserver(function(records) {
            if (hasStructuralChanges(records)) entry.dirty = true;
          });
          obs.observe(root, { childList: true, subtree: true });
          entry.obs = obs;
          cache.set(root, entry);
        } catch (e) {}
      } else {
        entry.shadowHosts = shadowHosts;
        entry.iframes = iframes;
        entry.dirty = false;
        entry.shadowGen = shadowGen;
      }
      return entry;
    }
    return { shadowHosts: shadowHosts, iframes: iframes };
  }
  function collectRoots(root, offsetX, offsetY, scaleX, scaleY, inShadow, inIframe, out) {
    if (!root) return;
    out.push({ root: root, offsetX: offsetX, offsetY: offsetY, scaleX: scaleX, scaleY: scaleY, inShadow: inShadow, inIframe: inIframe });
    if (root.shadowRoot) {
      collectRoots(root.shadowRoot, offsetX, offsetY, scaleX, scaleY, true, inIframe, out);
    }
    var hosts = getDirectChildHosts(root);
    for (var s = 0; s < hosts.shadowHosts.length; s++) {
      var sh = hosts.shadowHosts[s];
      if (sh && sh.shadowRoot) {
        collectRoots(sh.shadowRoot, offsetX, offsetY, scaleX, scaleY, true, inIframe, out);
      }
    }
    for (var f = 0; f < hosts.iframes.length; f++) {
      var iframeEl = hosts.iframes[f];
      try {
        var frameDoc = iframeEl.contentDocument;
        if (frameDoc) {
          var ft = getIframeTransform(iframeEl);
          collectRoots(
            frameDoc,
            offsetX + ft.left * scaleX,
            offsetY + ft.top * scaleY,
            scaleX * ft.scaleX,
            scaleY * ft.scaleY,
            inShadow,
            true,
            out
          );
        }
      } catch (e) {}
    }
  }
  function findTextInRoot(root, needle, exact, ctx, pushHit) {
    if (!root) return;
    var isRegex = Boolean(needle && typeof needle === "object" && typeof needle.__spanaRegex === "string");
    var rawNeedleStr = isRegex ? "" : String(needle == null ? "" : needle);
    var trimmedNeedle = normWs(rawNeedleStr);
    var lowerNeedle = trimmedNeedle.toLowerCase();
    if (!isRegex && !trimmedNeedle) return;
    // Unanchored regexes can prune subtrees whose aggregate textContent doesn't match at all.
    var compiledNeedle = compileSpec(needle, exact);
    var pruneRegex = null;
    if (isRegex && needle.__spanaRegex.indexOf("^") === -1 && needle.__spanaRegex.indexOf("$") === -1) {
      try {
        pruneRegex = new RegExp(needle.__spanaRegex, (needle.flags || needle.__spanaFlags || "").replace(/g/g, ""));
      } catch (e) {
        pruneRegex = null;
      }
    }

    var skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, TITLE: 1 };

    // Button-like <input> elements store their label in .value (not ancestor .textContent),
    // so check them directly before textContent-based subtree pruning.
    if (root.querySelectorAll) {
      var btnInputs = root.querySelectorAll('input[type="button"], input[type="submit"], input[type="reset"]');
      for (var bi = 0; bi < btnInputs.length; bi++) {
        var bNode = btnInputs[bi];
        var bVal = normWs(bNode.value || "");
        if (bVal && matchCompiledSpec(bVal, compiledNeedle)) {
          pushHit(bNode, ctx);
        }
      }
    }

    function visitNode(node) {
      if (!node || node.nodeType !== 1) return false;
      var tag = node.tagName ? node.tagName.toUpperCase() : "";
      if (skipTags[tag] || tag === "INPUT") return false;

      var rawText = node.textContent;
      if (!rawText) return false;
      var normText = normWs(rawText);
      if (!normText) return false;
      if (!isRegex) {
        if (exact) {
          if (normText.indexOf(trimmedNeedle) === -1) return false;
        } else {
          if (normText.toLowerCase().indexOf(lowerNeedle) === -1) return false;
        }
      } else if (pruneRegex && !pruneRegex.test(normText)) {
        return false;
      }

      var childMatched = false;
      var kids = node.children || [];
      for (var i = 0; i < kids.length; i++) {
        if (visitNode(kids[i])) childMatched = true;
      }
      if (childMatched) return true;

      if (normText && matchCompiledSpec(normText, compiledNeedle)) {
        pushHit(node, ctx);
        return true;
      }
      return false;
    }

    if (root.nodeType === 9) {
      var startEl = root.body || root.documentElement;
      if (startEl) visitNode(startEl);
      return;
    }
    if (root.nodeType === 11) {
      var fragKids = root.children || [];
      for (var fi = 0; fi < fragKids.length; fi++) visitNode(fragKids[fi]);
      return;
    }
    visitNode(root);
  }
  // Playwright's getByRole state rules (checked / selected / expanded / disabled).
  var ROLE_CHECKED = { checkbox: 1, menuitemcheckbox: 1, option: 1, radio: 1, switch: 1, menuitemradio: 1, treeitem: 1 };
  var ROLE_SELECTED = { gridcell: 1, option: 1, row: 1, tab: 1, rowheader: 1, columnheader: 1, treeitem: 1 };
  function ariaCheckedOf(el, role) {
    var tag = el.tagName ? el.tagName.toUpperCase() : "";
    if (tag === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
      if (el.indeterminate && el.type === "checkbox") return "mixed";
      return Boolean(el.checked);
    }
    if (!ROLE_CHECKED[role]) return false;
    var v = (el.getAttribute("aria-checked") || "").trim().toLowerCase();
    if (v === "true") return true;
    if (v === "mixed") return "mixed";
    return false;
  }
  function ariaSelectedOf(el, role) {
    if (el.tagName && el.tagName.toUpperCase() === "OPTION") return Boolean(el.selected);
    if (!ROLE_SELECTED[role]) return false;
    return (el.getAttribute("aria-selected") || "").trim().toLowerCase() === "true";
  }
  function ariaExpandedOf(el) {
    if (el.tagName && el.tagName.toUpperCase() === "DETAILS") return Boolean(el.open);
    var v = (el.getAttribute("aria-expanded") || "").trim().toLowerCase();
    if (v === "true") return true;
    if (v === "false") return false;
    return undefined;
  }
  function roleStatesMatch(el, role, sel) {
    if (!sel) return true;
    if (typeof sel.checked === "boolean" && ariaCheckedOf(el, role) !== sel.checked) return false;
    if (typeof sel.selected === "boolean" && ariaSelectedOf(el, role) !== sel.selected) return false;
    if (typeof sel.expanded === "boolean" && ariaExpandedOf(el) !== sel.expanded) return false;
    if (typeof sel.disabled === "boolean" && !isElementEnabled(el) !== sel.disabled) return false;
    return true;
  }
  var ROLE_CSS_PREFILTER = {
    button: 'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], summary, [role]',
    link: 'a[href], area[href], [role]',
    textbox: 'input, textarea, [contenteditable], [role]',
    searchbox: 'input[type="search"], [role]',
    checkbox: 'input[type="checkbox"], [role]',
    radio: 'input[type="radio"], [role]',
    combobox: 'select, input[list], [role]',
    listbox: 'select, [role]',
    option: 'option, [role]',
    heading: 'h1, h2, h3, h4, h5, h6, [role]',
    img: 'img, [role]',
    listitem: 'li, [role]',
    list: 'ul, ol, menu, [role]',
    navigation: 'nav, [role]',
    main: 'main, [role]',
    dialog: 'dialog, [role]',
    alertdialog: 'dialog, [role]',
    table: 'table, [role]',
    row: 'tr, [role]',
    cell: 'td, [role]',
    columnheader: 'th, [role]',
    rowheader: 'th, [role]',
    tab: '[role]',
    tabpanel: '[role]',
    tablist: '[role]',
    menu: 'menu, [role]',
    menuitem: '[role]',
    menuitemcheckbox: '[role]',
    menuitemradio: '[role]',
    switch: '[role]',
    progressbar: 'progress, [role]',
    meter: 'meter, [role]',
    status: 'output, [role]',
    slider: 'input[type="range"], [role]',
    spinbutton: 'input[type="number"], [role]',
    form: 'form, [role]',
    article: 'article, [role]',
    region: 'section, [role]',
    banner: 'header, [role]',
    contentinfo: 'footer, [role]',
    complementary: 'aside, [role]',
    separator: 'hr, [role]',
  };
  function findRoleInRoot(root, roleLower, nameSpec, exact, ctx, pushHit, includeHidden, level, pressed, stateSel) {
    if (!root || !root.querySelectorAll) return;
    var preSelector = ROLE_CSS_PREFILTER[roleLower] || "*";
    var candidates = root.querySelectorAll(preSelector);
    var compiledName = (nameSpec !== undefined && nameSpec !== null) ? compileSpec(nameSpec, Boolean(exact)) : null;
    var targetLevel = (level !== undefined && level !== null) ? Number(level) : null;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (getImplicitRole(el) !== roleLower) continue;
      if (!includeHidden && isAriaHidden(el)) continue;
      if (targetLevel !== null && headingLevelOf(el) !== targetLevel) continue;
      if (pressed !== undefined && pressed !== null) {
        var ap = (el.getAttribute && el.getAttribute("aria-pressed") || "").trim().toLowerCase();
        if (pressed ? ap !== "true" : ap !== "false") continue;
      }
      if (stateSel && !roleStatesMatch(el, roleLower, stateSel)) continue;
      if (compiledName !== null) {
        var accName = getAccessibleName(el);
        if (!matchCompiledSpec(accName, compiledName)) continue;
      }
      pushHit(el, ctx);
    }
  }
  function isHitVisible(h) {
    if (!h) return false;
    if (h.wasmNode) {
      return h.wasmNode.visible !== false && h.wasmRect && h.wasmRect.width > 0 && h.wasmRect.height > 0;
    }
    if (!h.el || !h.el.getBoundingClientRect) return false;
    return isVisible(h.el, h.el.getBoundingClientRect());
  }
  // Only a button-like <input> shows its value as its text; an <option>'s or a field's value is data.
  function buttonInputValue(el) {
    if (!el || !el.tagName || el.tagName.toUpperCase() !== "INPUT") return "";
    var bt = (el.getAttribute("type") || "").toLowerCase();
    return bt === "button" || bt === "submit" || bt === "reset" ? el.value || "" : "";
  }
  function applyModifiersAndSlice(hits, sel, preferVisible) {
    if (!sel || typeof sel !== "object" || "point" in sel) return hits;
    var filtered = hits;
    if (sel.hasText !== undefined) {
      var compiledHasText = compileSpec(sel.hasText, false);
      filtered = filtered.filter(function(h) {
        var normTc = normWs(h.el.textContent || "");
        if (matchCompiledSpec(normTc, compiledHasText)) return true;
        var innerT = normWs(h.el.innerText || "");
        if (matchCompiledSpec(innerT, compiledHasText)) return true;
        var fallbackTxt = normWs(buttonInputValue(h.el) || getAccessibleName(h.el) || "");
        return matchCompiledSpec(fallbackTxt, compiledHasText);
      });
    }
    if (sel.hasNotText !== undefined) {
      var compiledHasNotText = compileSpec(sel.hasNotText, false);
      filtered = filtered.filter(function(h) {
        var normTc = normWs(h.el.textContent || "");
        if (matchCompiledSpec(normTc, compiledHasNotText)) return false;
        var innerT = normWs(h.el.innerText || "");
        if (matchCompiledSpec(innerT, compiledHasNotText)) return false;
        var fallbackTxt = normWs(buttonInputValue(h.el) || getAccessibleName(h.el) || "");
        return !matchCompiledSpec(fallbackTxt, compiledHasNotText);
      });
    }
    if (sel.has !== undefined) {
      filtered = filtered.filter(function(h) {
        return findInScope(sel.has, h.el, h.offsetX, h.offsetY, h.scaleX, h.scaleY, h.inShadow, h.inIframe, preferVisible).length > 0;
      });
    }
    if (sel.hasNot !== undefined) {
      filtered = filtered.filter(function(h) {
        return findInScope(sel.hasNot, h.el, h.offsetX, h.offsetY, h.scaleX, h.scaleY, h.inShadow, h.inIframe, preferVisible).length === 0;
      });
    }
    var wantsSlice = Boolean(sel.first || sel.last || typeof sel.nth === "number");
    if (wantsSlice && !sel.includeHidden && preferVisible) {
      var visibleFiltered = filtered.filter(isHitVisible);
      if (preferVisible === "strict" || visibleFiltered.length > 0) {
        filtered = visibleFiltered;
      }
    }
    if (sel.first) return filtered.length > 0 ? [filtered[0]] : [];
    if (sel.last) return filtered.length > 0 ? [filtered[filtered.length - 1]] : [];
    if (typeof sel.nth === "number") {
      var idx = sel.nth < 0 ? filtered.length + sel.nth : sel.nth;
      return idx >= 0 && idx < filtered.length ? [filtered[idx]] : [];
    }
    return filtered;
  }
  function queryCssSafe(root, cssStr) {
    try {
      return root.querySelectorAll(cssStr);
    } catch (e) {
      var hint = "";
      if (/:has-text\\(/.test(cssStr)) hint = " (Playwright :has-text() is not valid CSS; use { ..., hasText: ... } instead)";
      else if (cssStr.indexOf(">>") !== -1) hint = " (Playwright >> chaining is not valid CSS; use within(parent, child) instead)";
      else if (/\\bnth=/.test(cssStr)) hint = " (Playwright nth= is not valid CSS; use { ..., nth: index } instead)";
      throw new Error('Invalid CSS selector "' + cssStr + '": ' + (e && e.message ? e.message : String(e)) + hint);
    }
  }
  function findByLabelInRoot(root, spec, exact, ctx, push) {
    if (!root || !root.querySelectorAll) return;
    var compiledSpec = compileSpec(spec, exact);
    var seen = new Set();
    var addCtrl = function(c) {
      if (!c || seen.has(c)) return;
      if (c.tagName === "INPUT" && (c.getAttribute("type") || "").toLowerCase() === "hidden") return;
      seen.add(c);
      push(c, ctx);
    };
    // 1. Explicit <label> elements (associated via .control, [for], or nested labelable control)
    var labels = root.querySelectorAll("label");
    for (var lb = 0; lb < labels.length; lb++) {
      var lblEl = labels[lb];
      var ctrlFromLbl = lblEl.control || null;
      if (!ctrlFromLbl && lblEl.getAttribute) {
        var forAttr = lblEl.getAttribute("for");
        if (forAttr) {
          var lblRoot = typeof lblEl.getRootNode === "function" ? lblEl.getRootNode() : null;
          if (lblRoot && typeof lblRoot.getElementById === "function") {
            ctrlFromLbl = lblRoot.getElementById(forAttr);
          }
          if (!ctrlFromLbl) {
            var lblDoc = lblEl.ownerDocument || document;
            ctrlFromLbl = lblDoc.getElementById ? lblDoc.getElementById(forAttr) : null;
          }
          if (!ctrlFromLbl && root.querySelector) {
            try {
              var escFor = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(forAttr) : forAttr;
              ctrlFromLbl = root.querySelector('[id="' + escFor + '"]');
            } catch (e) {}
          }
        }
      }
      if (!ctrlFromLbl && lblEl.querySelector) {
        ctrlFromLbl = lblEl.querySelector("input:not([type=hidden]), textarea, select, meter, output, progress");
      }
      if (!ctrlFromLbl) continue;
      var rawLblText = visibleTextOf(lblEl, false, ctrlFromLbl) || normWs(lblEl.textContent || "");
      var fullLblText = !lblEl.contains(ctrlFromLbl) ? normWs(lblEl.textContent || "") : "";
      if (
        (rawLblText && matchCompiledSpec(rawLblText, compiledSpec)) ||
        (fullLblText && matchCompiledSpec(fullLblText, compiledSpec))
      ) {
        addCtrl(ctrlFromLbl);
      }
    }
    // 2. Labelable form controls & ARIA form widgets (never match <button> by its inner text)
    var labelableRoles = {
      textbox: 1, searchbox: 1, combobox: 1, listbox: 1, spinbutton: 1,
      slider: 1, checkbox: 1, radio: 1, switch: 1,
    };
    var controls = root.querySelectorAll("input, textarea, select, meter, output, progress, audio, video, [contenteditable], [aria-label], [aria-labelledby]");
    for (var li = 0; li < controls.length; li++) {
      var ctrl = controls[li];
      if (seen.has(ctrl)) continue;
      if (ctrl.tagName === "INPUT" && (ctrl.getAttribute("type") || "").toLowerCase() === "hidden") continue;
      var tag = ctrl.tagName ? ctrl.tagName.toUpperCase() : "";
      var isFormControl =
        tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" ||
        tag === "METER" || tag === "OUTPUT" || tag === "PROGRESS" ||
        tag === "AUDIO" || tag === "VIDEO" ||
        (ctrl.hasAttribute && ctrl.hasAttribute("contenteditable"));
      var role = getImplicitRole(ctrl);
      if (!isFormControl && !labelableRoles[role]) continue;
      var labelText = getAccessibleName(ctrl);
      if (!labelText && ctrl.labels && ctrl.labels.length > 0) {
        var parts = [];
        for (var lj = 0; lj < ctrl.labels.length; lj++) {
          parts.push((ctrl.labels[lj].textContent || "").trim());
        }
        labelText = parts.join(" ").trim();
      }
      if (labelText && matchCompiledSpec(labelText, compiledSpec)) {
        addCtrl(ctrl);
      }
    }
  }
  function findByAttrSpecInRoot(root, attrName, spec, exact, ctx, push) {
    if (!root || !root.querySelectorAll) return;
    var compiledSpec = compileSpec(spec, exact);
    var nodes = root.querySelectorAll("[" + attrName + "]");
    for (var ni = 0; ni < nodes.length; ni++) {
      var val = nodes[ni].getAttribute(attrName);
      if (val !== null && matchCompiledSpec(val, compiledSpec)) {
        push(nodes[ni], ctx);
      }
    }
  }
  function cssEscape(v) {
    return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(v) : String(v).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  }
  function hitCollector(hits) {
    var seen = typeof Set !== "undefined" ? new Set() : null;
    return function(el, ctx) {
      if (seen) {
        if (seen.has(el)) return;
        seen.add(el);
      }
      hits.push({
        el: el,
        offsetX: ctx.offsetX,
        offsetY: ctx.offsetY,
        scaleX: ctx.scaleX != null ? ctx.scaleX : 1,
        scaleY: ctx.scaleY != null ? ctx.scaleY : 1,
        inShadow: ctx.inShadow,
        inIframe: ctx.inIframe
      });
    };
  }
  function isComposedSelector(sel) {
    return typeof sel === "object" && sel !== null && ("point" in sel || Boolean(sel.frame) || Boolean(sel.within) ||
      Array.isArray(sel.anyOf) || (Array.isArray(sel.allOf) && sel.allOf.length > 0));
  }
  function findComposed(sel, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible) {
    var hits = [];
    var push = hitCollector(hits);
    if ("point" in sel) {
      var atPt = document.elementFromPoint(sel.point.x, sel.point.y);
      if (atPt) push(atPt, { offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1, inShadow: false, inIframe: false });
      return hits;
    }
    // Frame scoping: find matching <iframe> first, then search inside its contentDocument
    if (sel.frame) {
      var frameHits = findInScope(sel.frame, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
      var innerSel = Object.assign({}, sel);
      delete innerSel.frame;
      for (var fi = 0; fi < frameHits.length; fi++) {
        var fEl = frameHits[fi].el;
        if (fEl && fEl.tagName === "IFRAME") {
          try {
            var fDoc = fEl.contentDocument;
            if (fDoc) {
              var fTr = getIframeTransform(fEl);
              var pSx = frameHits[fi].scaleX != null ? frameHits[fi].scaleX : 1;
              var pSy = frameHits[fi].scaleY != null ? frameHits[fi].scaleY : 1;
              var sub = findInScope(
                innerSel,
                fDoc,
                frameHits[fi].offsetX + fTr.left * pSx,
                frameHits[fi].offsetY + fTr.top * pSy,
                pSx * fTr.scaleX,
                pSy * fTr.scaleY,
                frameHits[fi].inShadow,
                true,
                preferVisible
              );
              for (var si = 0; si < sub.length; si++) push(sub[si].el, sub[si]);
            }
          } catch (e) {}
        }
      }
      return hits;
    }
    // Parent scoping: resolve 'within' first, then search inside each matched container
    if (sel.within) {
      var parentHits = findInScope(sel.within, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
      var childSel = Object.assign({}, sel);
      delete childSel.within;
      delete childSel.hasText;
      delete childSel.hasNotText;
      delete childSel.has;
      delete childSel.hasNot;
      delete childSel.first;
      delete childSel.last;
      delete childSel.nth;
      var combined = [];
      var cSeen = typeof Set !== "undefined" ? new Set() : null;
      for (var pi = 0; pi < parentHits.length; pi++) {
        var ph = parentHits[pi];
        var subHits = findInScope(childSel, ph.el, ph.offsetX, ph.offsetY, ph.scaleX, ph.scaleY, ph.inShadow, ph.inIframe, preferVisible);
        for (var ci = 0; ci < subHits.length; ci++) {
          if (cSeen && cSeen.has(subHits[ci].el)) continue;
          if (cSeen) cSeen.add(subHits[ci].el);
          combined.push(subHits[ci]);
        }
      }
      return applyModifiersAndSlice(combined, sel, preferVisible);
    }
    // Logical OR composition (anyOf): union deduplicated hits across branches
    if (Array.isArray(sel.anyOf)) {
      for (var bi = 0; bi < sel.anyOf.length; bi++) {
        var branchHits = findInScope(sel.anyOf[bi], scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
        for (var bh = 0; bh < branchHits.length; bh++) {
          push(branchHits[bh].el, branchHits[bh]);
        }
      }
      return applyModifiersAndSlice(hits, sel, preferVisible);
    }
    // Logical AND composition (allOf): intersection of matched elements across branches
    if (Array.isArray(sel.allOf) && sel.allOf.length > 0) {
      var firstBranch = findInScope(sel.allOf[0], scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
      var currentHits = firstBranch;
      for (var ai = 1; ai < sel.allOf.length && currentHits.length > 0; ai++) {
        var nextBranch = findInScope(sel.allOf[ai], scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
        var nextEls = typeof Set !== "undefined" ? new Set(nextBranch.map(function(h) { return h.el; })) : null;
        currentHits = currentHits.filter(function(h) {
          if (nextEls) return nextEls.has(h.el);
          return nextBranch.some(function(nh) { return nh.el === h.el; });
        });
      }
      for (var ahi = 0; ahi < currentHits.length; ahi++) push(currentHits[ahi].el, currentHits[ahi]);
      return applyModifiersAndSlice(hits, sel, preferVisible);
    }
    return hits;
  }
  // One DOM root, one lookup kind.
  function searchRoot(sel, root, ctx, push) {
    if (typeof sel === "string") {
      findTextInRoot(root, sel, false, ctx, push);
      return;
    }
    if (typeof sel !== "object" || sel === null) return;
    var exact = Boolean(sel.exact);
    var css = null;
    if ("testID" in sel) {
      var tid = cssEscape(sel.testID);
      css = '[data-testid="' + tid + '"], [testID="' + tid + '"]';
    } else if ("css" in sel) {
      css = sel.css;
    } else if ("accessibilityLabel" in sel) {
      css = '[aria-label="' + cssEscape(sel.accessibilityLabel) + '"]';
    }
    else if ("label" in sel) findByLabelInRoot(root, sel.label, exact, ctx, push);
    else if ("placeholder" in sel) findByAttrSpecInRoot(root, "placeholder", sel.placeholder, exact, ctx, push);
    else if ("altText" in sel) findByAttrSpecInRoot(root, "alt", sel.altText, exact, ctx, push);
    else if ("title" in sel) findByAttrSpecInRoot(root, "title", sel.title, exact, ctx, push);
    else if ("role" in sel) findRoleInRoot(root, String(sel.role).toLowerCase(), sel.name, sel.exact, ctx, push, sel.includeHidden, sel.level, sel.pressed, sel);
    else if ("text" in sel) findTextInRoot(root, sel.text, exact, ctx, push);
    if (css === null) return;
    var found = queryCssSafe(root, css);
    for (var i = 0; i < found.length; i++) push(found[i], ctx);
  }
  function hasSelectorModifiers(sel) {
    return typeof sel === "object" && sel !== null && (sel.hasText !== undefined || sel.hasNotText !== undefined || sel.has !== undefined || sel.hasNot !== undefined || sel.first || sel.last || typeof sel.nth === "number");
  }
  function findInScope(sel, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible) {
    if (isComposedSelector(sel)) return findComposed(sel, scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, preferVisible);
    var hits = [];
    var push = hitCollector(hits);
    // O(1)-ish Light-DOM fast path: avoids scanning thousands of nodes with querySelectorAll("*")
    // unless Shadow DOM / iframe piercing is needed or no Light-DOM match exists.
    var searchedMain = false;
    if (scopeRoot && scopeRoot.querySelectorAll && !hasSelectorModifiers(sel)) {
      searchedMain = true;
      searchRoot(sel, scopeRoot, { offsetX: baseOffsetX, offsetY: baseOffsetY, scaleX: baseScaleX, scaleY: baseScaleY, inShadow: baseInShadow, inIframe: baseInIframe }, push);
      if (hits.length > 0) return hits;
    }
    var roots = [];
    collectRoots(scopeRoot, baseOffsetX, baseOffsetY, baseScaleX, baseScaleY, baseInShadow, baseInIframe, roots);
    for (var r = searchedMain ? 1 : 0; r < roots.length; r++) {
      if (roots[r].root && roots[r].root.querySelectorAll) searchRoot(sel, roots[r].root, roots[r], push);
    }
    return applyModifiersAndSlice(hits, sel, preferVisible);
  }
  function findWasmSemanticHits(sel) {
    if (typeof window === "undefined" || !window.__SPANA_WASM_TREE__) return [];
    var provider = window.__SPANA_WASM_TREE__;
    var nodes;
    try { nodes = typeof provider === "function" ? provider() : provider; } catch (e) { return []; }
    if (!Array.isArray(nodes) || nodes.length === 0) return [];
    var matched = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n || typeof n !== "object" || !n.bounds) continue;
      var nid = n.testID || n.id || "";
      var ntext = String(n.text != null ? n.text : (n.label != null ? n.label : ""));
      var nlabel = String(n.label != null ? n.label : "");
      var nrole = String(n.role || "");
      var ok = false;
      if (typeof sel === "string") {
        ok = nid === sel || ntext === sel;
      } else if (sel && typeof sel === "object") {
        if (sel.testID !== undefined) {
          ok = nid === sel.testID;
        } else if (sel.text !== undefined) {
          ok = sel.exact ? ntext.trim() === String(sel.text).trim() : ntext.indexOf(String(sel.text)) !== -1;
        } else if (sel.accessibilityLabel !== undefined) {
          ok = nlabel === sel.accessibilityLabel || ntext === sel.accessibilityLabel;
        } else if (sel.role !== undefined) {
          var rOk = nrole.toLowerCase() === String(sel.role).toLowerCase();
          var nameOk = true;
          if (sel.name !== undefined) {
            if (typeof sel.name === "object" && sel.name && sel.name.__regex) {
              var re = new RegExp(sel.name.source, sel.name.flags || "");
              nameOk = re.test(ntext) || re.test(nlabel);
            } else {
              var exp = String(sel.name);
              nameOk = sel.exact
                ? (ntext.trim() === exp.trim() || nlabel.trim() === exp.trim())
                : (ntext.toLowerCase().indexOf(exp.toLowerCase()) !== -1 || nlabel.toLowerCase().indexOf(exp.toLowerCase()) !== -1);
            }
          }
          ok = rOk && nameOk;
        }
      }
      if (!ok) continue;
      var ox = 0;
      var oy = 0;
      var hostEl = null;
      if (n.canvasSelector && typeof document !== "undefined" && document.querySelector) {
        try {
          hostEl = document.querySelector(n.canvasSelector);
          if (hostEl && typeof hostEl.getBoundingClientRect === "function") {
            var cr = hostEl.getBoundingClientRect();
            ox = cr.left || 0;
            oy = cr.top || 0;
          }
        } catch (e) {}
      }
      var bx = (n.bounds.x || 0) + ox;
      var by = (n.bounds.y || 0) + oy;
      var bw = n.bounds.width || 0;
      var bh = n.bounds.height || 0;
      var vRect = { left: bx, top: by, x: bx, y: by, width: bw, height: bh, right: bx + bw, bottom: by + bh };
      var virtualEl = {
        isConnected: true,
        tagName: "WASM-NODE",
        innerText: ntext,
        textContent: ntext,
        value: n.value,
        __spanaHostCanvas: hostEl,
        getBoundingClientRect: function() { return vRect; },
        getAttribute: function(k) {
          if (k === "data-testid" || k === "testID") return nid || null;
          if (k === "role") return nrole || null;
          if (k === "aria-label") return nlabel || null;
          return (n.attributes && n.attributes[k]) || null;
        },
        hasAttribute: function(k) { return this.getAttribute(k) !== null; }
      };
      matched.push({ el: virtualEl, offsetX: 0, offsetY: 0, inShadow: false, inIframe: false, wasmNode: n, wasmRect: vRect });
    }
    return matched;
  }
  function findAcrossRoots(sel, preferVisible) {
    var pv = preferVisible === undefined ? "prefer" : preferVisible;
    var domHits = findInScope(sel, document, 0, 0, 1, 1, false, false, pv);
    if (typeof window === "undefined" || !window.__SPANA_WASM_TREE__) return domHits;
    var wasmHits = findWasmSemanticHits(sel);
    if (wasmHits.length === 0) return domHits;
    return domHits.length === 0 ? wasmHits : domHits.concat(wasmHits);
  }
  function isClickable(el) {
    var tag = el.tagName;
    if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true;
    var role = el.getAttribute && el.getAttribute("role");
    if (role === "button" || role === "link" || role === "tab" || role === "checkbox" || role === "switch") return true;
    if (typeof el.onclick === "function") return true;
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cursor = win.getComputedStyle(el).cursor;
    return cursor === "pointer";
  }
  function isAppReady() {
    var sig = typeof window !== "undefined" ? window.__SPANA_APP_READY__ : undefined;
    if (typeof sig === "function") {
      try { return Boolean(sig()); } catch (e) { return false; }
    }
    if (typeof sig === "boolean") return sig;
    return true;
  }
  function deepElementFromPoint(rootDoc, x, y) {
    if (!rootDoc || typeof rootDoc.elementFromPoint !== "function") return null;
    var el = rootDoc.elementFromPoint(x, y);
    var guard = 0;
    while (el && guard++ < 16) {
      if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === "function") {
        var inner = el.shadowRoot.elementFromPoint(x, y);
        if (inner && inner !== el) { el = inner; continue; }
      }
      if (el.tagName === "IFRAME") {
        try {
          var fdoc = el.contentDocument;
          if (fdoc && typeof fdoc.elementFromPoint === "function") {
            var ft = getIframeTransform(el);
            var fx = (x - ft.left) / ft.scaleX;
            var fy = (y - ft.top) / ft.scaleY;
            var fEl = fdoc.elementFromPoint(fx, fy);
            if (fEl && fEl !== el) { el = fEl; x = fx; y = fy; continue; }
          }
        } catch (e) {}
      }
      break;
    }
    return el;
  }
  function labelControlOf(node) {
    var cur = node;
    var guard = 0;
    while (cur && guard++ < 8) {
      if (cur.tagName === "LABEL") return cur.control || null;
      cur = cur.parentElement;
    }
    return null;
  }
  function isSameOrDescendant(target, candidate) {
    if (!target || !candidate) return false;
    if (target === candidate) return true;
    try {
      if (typeof target.contains === "function" && target.contains(candidate)) return true;
    } catch (e) {}
    if (labelControlOf(candidate) === target) return true;
    var cur = candidate;
    var guard = 0;
    while (cur && guard++ < 24) {
      if (cur === target) return true;
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      if (root && root.host) {
        cur = root.host;
      } else {
        cur = cur.parentElement;
      }
    }
    return false;
  }
  function describeEl(el) {
    if (!el) return "(unknown)";
    var tag = el.tagName ? el.tagName.toLowerCase() : "element";
    var idPart = el.id ? "#" + el.id : "";
    var cls = typeof el.className === "string" ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join(".") : "";
    var clsPart = cls ? "." + cls : "";
    var txt = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (txt.length > 40) txt = txt.slice(0, 37) + "...";
    return "<" + tag + idPart + clsPart + (txt ? ">" + txt + "</" + tag + ">" : ">");
  }
  function getHitTestBlocker(hit) {
    if (hit.wasmNode) {
      var wr = hit.wasmRect;
      var wvw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || 0;
      var wvh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || 0;
      var wcx = wr.left + wr.width / 2;
      var wcy = wr.top + wr.height / 2;
      if (wvw > 0 && wvh > 0 && (wcx < 0 || wcy < 0 || wcx > wvw || wcy > wvh)) return "outside viewport";
      if (hit.el && hit.el.__spanaHostCanvas) {
        var topW = deepElementFromPoint(document, wcx, wcy);
        if (topW && !isSameOrDescendant(hit.el.__spanaHostCanvas, topW)) return describeEl(topW);
      }
      return null;
    }
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    var cx = hit.offsetX + (rect.left + rect.width / 2) * sx;
    var cy = hit.offsetY + (rect.top + rect.height / 2) * sy;
    if (vw > 0 && vh > 0 && (cx < 0 || cy < 0 || cx > vw || cy > vh)) {
      return "outside viewport";
    }
    var topEl = deepElementFromPoint(document, cx, cy);
    if (!topEl) return null;
    if (isSameOrDescendant(el, topEl)) return null;
    return describeEl(topEl);
  }
  function getClippedViewportBox(hit) {
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var left = hit.offsetX + rect.left * sx;
    var top = hit.offsetY + rect.top * sy;
    var right = hit.offsetX + (rect.left + rect.width) * sx;
    var bottom = hit.offsetY + (rect.top + rect.height) * sy;
    // Intersect with clipping ancestors (overflow: hidden/clip/scroll/auto) so half-clipped buttons
    // target their visible region rather than clicking a clipped-out center onto the parent container.
    // Only ancestors on the containing-block chain clip: a position: fixed box escapes all but a
    // transformed/contained ancestor (and a top-layer <dialog>/popover escapes all of them); a
    // position: absolute box escapes the static ancestors between it and its positioned one.
    var cur = el.parentElement;
    var guard = 0;
    var cbMode = clipEscapeMode(el, styleForRect);
    while (cur && cbMode !== "top" && guard++ < 32) {
      var cs = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(cur) : null;
      if (cs && !(cbMode === "fixed" ? formsFixedContainingBlock(cs)
          : cbMode === "absolute" ? (cs.position !== "static" || formsFixedContainingBlock(cs)) : true)) {
        cs = null;
      }
      if (cs) {
        cbMode = clipEscapeMode(cur, cs);
        var ox = cs.overflowX || cs.overflow || "";
        var oy = cs.overflowY || cs.overflow || "";
        if (ox === "hidden" || ox === "clip" || ox === "scroll" || ox === "auto" ||
            oy === "hidden" || oy === "clip" || oy === "scroll" || oy === "auto") {
          var cr = cur.getBoundingClientRect();
          if (cr.width > 0 && cr.height > 0) {
            var cLeft = hit.offsetX + cr.left * sx;
            var cTop = hit.offsetY + cr.top * sy;
            var cRight = hit.offsetX + cr.right * sx;
            var cBottom = hit.offsetY + cr.bottom * sy;
            if (ox === "hidden" || ox === "clip" || ox === "scroll" || ox === "auto") {
              if (cLeft > left) left = cLeft;
              if (cRight < right) right = cRight;
            }
            if (oy === "hidden" || oy === "clip" || oy === "scroll" || oy === "auto") {
              if (cTop > top) top = cTop;
              if (cBottom < bottom) bottom = cBottom;
            }
          }
        }
      }
      cur = cur.parentElement;
    }
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    if (vw > 0 && vh > 0) {
      if (left < 0) left = 0;
      if (top < 0) top = 0;
      if (right > vw) right = vw;
      if (bottom > vh) bottom = vh;
    }
    return { left: left, top: top, right: right, bottom: bottom, vw: vw, vh: vh, rawRect: rect, sx: sx, sy: sy };
  }
  // How a box escapes the overflow clip of its ancestors: "top" (top layer: none clip it),
  // "fixed", "absolute", or "flow" (every ancestor clips).
  function clipEscapeMode(node, cs) {
    try {
      if (node.matches && node.matches(":modal, :popover-open")) return "top";
    } catch (e) {}
    var pos = cs ? cs.position : "static";
    return pos === "fixed" || pos === "absolute" ? pos : "flow";
  }
  function formsFixedContainingBlock(cs) {
    if (cs.transform && cs.transform !== "none") return true;
    if (cs.perspective && cs.perspective !== "none") return true;
    if (cs.filter && cs.filter !== "none") return true;
    if (cs.backdropFilter && cs.backdropFilter !== "none") return true;
    if (/paint|layout|strict|content/.test(cs.contain || "")) return true;
    if (cs.containerType && cs.containerType !== "normal") return true;
    if (/transform|perspective|filter/.test(cs.willChange || "")) return true;
    return false;
  }
  function findClickablePoint(hit) {
    if (hit.wasmNode) {
      var wr = hit.wasmRect;
      return { x: wr.left + wr.width / 2, y: wr.top + wr.height / 2 };
    }
    var el = hit.el;
    var box = getClippedViewportBox(hit);
    var rawCx = hit.offsetX + (box.rawRect.left + box.rawRect.width / 2) * box.sx;
    var rawCy = hit.offsetY + (box.rawRect.top + box.rawRect.height / 2) * box.sy;
    var clipW = box.right - box.left;
    var clipH = box.bottom - box.top;
    if (box.vw > 0 && box.vh > 0 && (clipW <= 0 || clipH <= 0)) {
      return null;
    }
    var tryPt = function(px, py) {
      if (box.vw > 0 && box.vh > 0 && (px < 0 || py < 0 || px >= box.vw || py >= box.vh)) return null;
      var topEl = deepElementFromPoint(document, px, py);
      if (!topEl || isSameOrDescendant(el, topEl)) return { x: px, y: py };
      return null;
    };
    // 1. Fast path: the exact center, as Playwright clicks it (rounding moves the point up to
    //    0.5px, e.g. across a line boundary in a textarea, which moves the caret), then rounded.
    var rExact = tryPt(rawCx, rawCy);
    if (rExact) return rExact;
    var rRaw = tryPt(Math.round(rawCx), Math.round(rawCy));
    if (rRaw) return rRaw;
    // 2. Clipped visible center (rounded, then fractional)
    var cx = box.left + clipW / 2;
    var cy = box.top + clipH / 2;
    var rClip = tryPt(Math.round(cx), Math.round(cy));
    if (rClip) return rClip;
    var fClip = tryPt(cx, cy);
    if (fClip) return fClip;
    // 3. Interior points inside the visible clipped rect (handles 0.5px edge rounding onto clipping parent)
    var padX = Math.min(2, clipW / 4);
    var padY = Math.min(2, clipH / 4);
    var candidates = [
      [Math.floor(cx), Math.floor(cy)],
      [Math.ceil(cx), Math.floor(cy)],
      [Math.floor(cx), Math.ceil(cy)],
      [Math.floor(box.left + padX), Math.floor(box.top + padY)],
      [Math.ceil(box.left + padX), Math.ceil(box.top + padY)],
      [Math.floor(box.right - padX), Math.floor(box.bottom - padY)],
      [box.left + padX, box.top + padY],
      [box.right - padX, box.bottom - padY],
    ];
    for (var i = 0; i < candidates.length; i++) {
      var hitPt = tryPt(candidates[i][0], candidates[i][1]);
      if (hitPt) return hitPt;
    }
    // 4. A 5x5 grid over the visible box: a target whose centre and corners are covered (a toast,
    //    a sticky bar) is still clicked where it shows, instead of scrolling it — which would
    //    close a popover that closes on scroll (1.18).
    for (var gy = 0; gy < 5; gy++) {
      for (var gx = 0; gx < 5; gx++) {
        var gridPt = tryPt(box.left + clipW * (0.1 + 0.2 * gx), box.top + clipH * (0.1 + 0.2 * gy));
        if (gridPt) return gridPt;
      }
    }
    return null;
  }
  function isHitTestClear(hit) {
    if (hit.wasmNode) {
      return getHitTestBlocker(hit) === null;
    }
    var pt = findClickablePoint(hit);
    if (pt) {
      hit._clickPoint = pt;
      return true;
    }
    hit._clickPoint = null;
    return false;
  }
  function isScrollableOverflow(val) {
    return val === "auto" || val === "scroll" || val === "overlay";
  }
  function isClippedByScrollableAncestor(hit, rect) {
    var el = hit.el;
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var cur = el.parentElement;
    var guard = 0;
    while (cur && cur.nodeType === 1 && guard++ < 32) {
      if (cur === doc.documentElement || cur === doc.body) break;
      var cs = win && win.getComputedStyle ? win.getComputedStyle(cur) : null;
      if (cs) {
        var ox = cs.overflowX || cs.overflow || "";
        var oy = cs.overflowY || cs.overflow || "";
        var canScrollX = isScrollableOverflow(ox) && cur.scrollWidth > cur.clientWidth + 1;
        var canScrollY = isScrollableOverflow(oy) && cur.scrollHeight > cur.clientHeight + 1;
        if (canScrollX || canScrollY) {
          var cr = cur.getBoundingClientRect();
          if (cr.width > 0 && cr.height > 0) {
            if (canScrollX && (rect.left < cr.left - 0.5 || rect.right > cr.right + 0.5)) {
              return true;
            }
            if (canScrollY && (rect.top < cr.top - 0.5 || rect.bottom > cr.bottom + 0.5)) {
              return true;
            }
          }
        }
        // Inspect a position: fixed ancestor itself FIRST (it may be scrollable),
        // then stop walking above its fixed containing boundary.
        if (cs.position === "fixed") break;
      }
      cur = cur.parentElement;
    }
    return false;
  }
  function isFullyInViewport(hit) {
    if (hit.wasmNode) return true;
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    if (vw <= 0 || vh <= 0 || rect.width <= 0 || rect.height <= 0) return false;
    var left = hit.offsetX + rect.left * sx;
    var top = hit.offsetY + rect.top * sy;
    if (!(left >= 0 && top >= 0 && (left + rect.width * sx) <= vw && (top + rect.height * sy) <= vh)) {
      return false;
    }
    if (isClippedByScrollableAncestor(hit, rect)) return false;
    return true;
  }
  function ensureInViewport(hit) {
    var el = hit.el;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    var vw = (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0;
    var cx = hit.offsetX + (rect.left + rect.width / 2) * sx;
    var cy = hit.offsetY + (rect.top + rect.height / 2) * sy;
    var outsideWindow = vw > 0 && vh > 0 && (cx < 1 || cy < 1 || cx > vw - 1 || cy > vh - 1);
    if (outsideWindow || isClippedByScrollableAncestor(hit, rect)) {
      if (typeof el.scrollIntoView === "function") {
        try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }
        catch (e) { try { el.scrollIntoView(true); } catch (e2) {} }
      }
      return true;
    }
    return false;
  }
  function canScrollToUnobscure(hit) {
    if (!hit || !hit.el || hit.wasmNode) return false;
    var el = hit.el;
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var hasScrollableAncestor = false;
    var hitFixedBoundary = false;
    var cur = el;
    var guard = 0;
    while (cur && cur.nodeType === 1 && guard++ < 32) {
      var cs = win && win.getComputedStyle ? win.getComputedStyle(cur) : null;
      if (cs) {
        if (cur !== el && cur !== doc.documentElement && cur !== doc.body) {
          var ox = cs.overflowX || cs.overflow || "";
          var oy = cs.overflowY || cs.overflow || "";
          if ((isScrollableOverflow(ox) && cur.scrollWidth > cur.clientWidth + 1) ||
              (isScrollableOverflow(oy) && cur.scrollHeight > cur.clientHeight + 1)) {
            hasScrollableAncestor = true;
          }
        }
        if (cs.position === "fixed") {
          hitFixedBoundary = true;
          break;
        }
      }
      cur = cur.parentElement;
    }
    var rect = el.getBoundingClientRect();
    // If clipped outside a scrollable ancestor (including inside/on a position: fixed dialog),
    // scrolling that ancestor brings the target into view even if the clipped point hits a backdrop.
    if (hasScrollableAncestor && isClippedByScrollableAncestor(hit, rect)) {
      return true;
    }
    if (hitFixedBoundary && !hasScrollableAncestor) return false;
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + rect.height / 2;
    var topEl = deepElementFromPoint(doc, cx, cy);
    if (!topEl) return false;
    var vpW = win.innerWidth || doc.documentElement.clientWidth || 1280;
    var vpH = win.innerHeight || doc.documentElement.clientHeight || 720;
    var b = topEl;
    while (b && b.nodeType === 1) {
      var bs = win && win.getComputedStyle ? win.getComputedStyle(b) : null;
      if (bs && (bs.position === "fixed" || bs.position === "sticky")) {
        var br = b.getBoundingClientRect();
        if (br.width >= vpW * 0.8 && br.height >= vpH * 0.8) return false;
        return true;
      }
      b = b.parentElement;
    }
    return false;
  }
  // The nearest ancestor that scrolls (the page's own scroller excluded).
  function nearestScrollContainer(el) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var cur = el.parentElement;
    var guard = 0;
    while (cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement && guard++ < 64) {
      var cs = win.getComputedStyle ? win.getComputedStyle(cur) : null;
      if (cs) {
        if ((isScrollableOverflow(cs.overflowY || cs.overflow) && cur.scrollHeight > cur.clientHeight + 1) ||
            (isScrollableOverflow(cs.overflowX || cs.overflow) && cur.scrollWidth > cur.clientWidth + 1)) {
          return cur;
        }
        // A fixed box scrolls with nothing above it.
        if (cs.position === "fixed") return null;
      }
      cur = cur.parentElement;
    }
    return null;
  }
  // Scrolls only sc to put el at its centre, end or start until the hit test clears. Nothing
  // else moves, so a popover that closes when the page (or an ancestor of its trigger) scrolls stays
  // open (1.34).
  function scrollWithinContainer(sc, hit) {
    var el = hit.el;
    var aligns = ["center", "end", "start"];
    for (var i = 0; i < aligns.length; i++) {
      var er = el.getBoundingClientRect();
      var cr = sc.getBoundingClientRect();
      var top = cr.top + sc.clientTop;
      var left = cr.left + sc.clientLeft;
      var dy, dx;
      if (aligns[i] === "center") {
        dy = (er.top + er.height / 2) - (top + sc.clientHeight / 2);
        dx = (er.left + er.width / 2) - (left + sc.clientWidth / 2);
      } else if (aligns[i] === "end") {
        dy = er.bottom - (top + sc.clientHeight);
        dx = er.right - (left + sc.clientWidth);
      } else {
        dy = er.top - top;
        dx = er.left - left;
      }
      var beforeTop = sc.scrollTop;
      var beforeLeft = sc.scrollLeft;
      sc.scrollTop = beforeTop + dy;
      sc.scrollLeft = beforeLeft + dx;
      if (!el.isConnected) {
        try { window.__spanaLastScrollDetached = true; } catch (e) {}
        return false;
      }
      if (sc.scrollTop === beforeTop && sc.scrollLeft === beforeLeft && i > 0) continue;
      if (isHitTestClear(hit)) return true;
    }
    return false;
  }
  function scrollToUnobscure(hit) {
    var el = hit.el;
    if (typeof el.scrollIntoView !== "function") return false;
    // A target already in the viewport is first moved inside its own scroll container only; the
    // page is scrolled (scrollIntoView moves every scrolling ancestor) only when that cannot help.
    if (isFullyInViewport(hit)) {
      var sc = nearestScrollContainer(el);
      if (sc) {
        if (scrollWithinContainer(sc, hit)) return true;
        if (!el.isConnected) return false;
      }
    }
    var blocks = ["center", "end", "start", "nearest"];
    for (var i = 0; i < blocks.length; i++) {
      try {
        el.scrollIntoView({ block: blocks[i], inline: "center", behavior: "instant" });
      } catch (e) {
        try { el.scrollIntoView(true); } catch (e2) {}
      }
      if (!el.isConnected) {
        try { window.__spanaLastScrollDetached = true; } catch (e3) {}
        return false;
      }
      if (isHitTestClear(hit)) return true;
    }
    return false;
  }
  function viewTransitionAnimations() {
    var found = [];
    if (typeof document === "undefined" || typeof document.getAnimations !== "function") return found;
    try {
      var allAnims = document.getAnimations();
      for (var i = 0; i < allAnims.length; i++) {
        var a = allAnims[i];
        var pseudo = a && a.effect && a.effect.pseudoElement;
        if (a && a.playState === "running" && typeof pseudo === "string" && pseudo.indexOf("::view-transition") === 0) {
          found.push(a);
        }
      }
    } catch (e) {}
    return found;
  }
  // Headless Chrome sometimes stops producing frames during a view transition: its
  // ::view-transition animations sit at their start until Chrome's ~4 s fallback ends the
  // transition, and every action waits that out. A transition whose animations made no progress
  // for ${VIEW_TRANSITION_STALL_MS} ms is skipped (the DOM is already updated; only the animation is
  // dropped). Under instantAnimations every transition is skipped as soon as an action sees it.
  function settleViewTransition(anims) {
    var instant = false;
    try { instant = Boolean(document.getElementById("__spana_instant_anim")); } catch (e) {}
    var now = spanaNative().Date.now();
    var progress = 0;
    for (var i = 0; i < anims.length; i++) {
      var t = anims[i].currentTime;
      var ms = typeof t === "number" ? t : (t && typeof t.value === "number" ? t.value : 0);
      if (ms > progress) progress = ms;
    }
    var w = null;
    try { w = window.__spanaVtWatch; } catch (e) {}
    if (!instant) {
      if (!w || w.first !== anims[0] || progress > w.progress) {
        try { window.__spanaVtWatch = { first: anims[0], progress: progress, since: now }; } catch (e) {}
        return false;
      }
      if (now - w.since < ${VIEW_TRANSITION_STALL_MS}) return false;
    }
    try {
      var vt = document.activeViewTransition;
      if (vt && typeof vt.skipTransition === "function") vt.skipTransition();
    } catch (e) {}
    for (var j = 0; j < anims.length; j++) {
      try { anims[j].finish(); } catch (e) { try { anims[j].cancel(); } catch (e2) {} }
    }
    try {
      window.__spanaVtWatch = null;
      window.__spanaVtSkipped = (window.__spanaVtSkipped || 0) + 1;
      if (!instant) window.__spanaVtStalled = (window.__spanaVtStalled || 0) + 1;
    } catch (e) {}
    return true;
  }
  function hasActiveViewTransition() {
    var anims = viewTransitionAnimations();
    if (anims.length === 0) return false;
    return !settleViewTransition(anims);
  }
  // A view transition is pending from startViewTransition() until its pseudo-element animations end:
  // first its update callback runs (rendering paused, document.activeViewTransition set, no
  // animations yet — a router swaps the DOM here), then the ::view-transition animations run.
  function isViewTransitionPending() {
    try {
      if (typeof document !== "undefined" && document.activeViewTransition) return true;
    } catch (e) {}
    return hasActiveViewTransition();
  }
  function hasActiveAnimation(el) {
    if (hasActiveViewTransition()) return true;
    var cur = el;
    var depth = 0;
    while (cur && depth++ < 8) {
      if (typeof cur.getAnimations === "function") {
        try {
          var anims = cur.getAnimations();
          for (var i = 0; i < anims.length; i++) {
            if (anims[i] && anims[i].playState === "running") return true;
          }
        } catch (e) {}
      }
      cur = cur.parentElement;
    }
    return false;
  }
  function isElementEnabled(el) {
    if (!el) return true;
    if (el.hasAttribute && el.hasAttribute("disabled")) return false;
    if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return false;
    try {
      if (typeof el.matches === "function" && el.matches(":disabled")) return false;
    } catch (e) {}
    var cur = el.parentElement;
    var guard = 0;
    while (cur && guard++ < 16) {
      if (cur.getAttribute && cur.getAttribute("aria-disabled") === "true") return false;
      cur = cur.parentElement;
    }
    return true;
  }
  function isVisible(el, rect, depth) {
    if (!el) return false;
    if (el.nodeType === 1 && typeof el.checkVisibility === "function") {
      try {
        if (el.checkVisibility({ visibilityProperty: true })) {
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        }
      } catch (e) {}
    }
    if (isVisiblyHiddenInAncestorChain(el)) return false;
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var style = win && win.getComputedStyle ? win.getComputedStyle(el) : null;
    if (style && style.display === "contents") {
      return hasVisibleDescendant(el, depth || 0);
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    return true;
  }
  function getVisibilityFailureReason(el, rect) {
    if (!el) return "element is null";
    if (isHiddenByCheckVisibility(el)) {
      var closedDetails = el.closest ? el.closest("details:not([open])") : null;
      if (closedDetails && closedDetails !== el && !(el.closest("summary") && el.closest("summary").parentElement === closedDetails)) {
        return "inside a closed <details> (open it first, e.g. tap its <summary>)";
      }
    }
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 48) {
      if (cur.nodeType === 1 && win && win.getComputedStyle) {
        var cs = win.getComputedStyle(cur);
        if (cs) {
          if (cs.display === "none") return cur === el ? "display: none" : "ancestor has display: none";
          if (cs.contentVisibility === "hidden") return cur === el ? "content-visibility: hidden" : "ancestor has content-visibility: hidden";
        }
      }
      var root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      cur = cur.parentElement || (root && root.host) || null;
    }
    if (el.nodeType === 1 && win && win.getComputedStyle) {
      var selfCs = win.getComputedStyle(el);
      if (selfCs && (selfCs.visibility === "hidden" || selfCs.visibility === "collapse")) return "visibility: " + selfCs.visibility;
      if (selfCs && selfCs.display === "contents" && !hasVisibleDescendant(el, 0)) return "display: contents with no visible children";
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) return "bounding box has zero size (" + (rect ? Math.round(rect.width) + "x" + Math.round(rect.height) : "none") + ")";
    return null;
  }
  function hitRect(el) {
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      var winForRect = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var styleForRect = winForRect && winForRect.getComputedStyle ? winForRect.getComputedStyle(el) : null;
      if (styleForRect && styleForRect.display === "contents") {
        var contentsRect = getContentsUnionRect(el, 0);
        if (contentsRect) rect = contentsRect;
      }
    }
    return rect;
  }
  // The visible and enabled fields of toMatch(hit), without reading text, names and styles.
  function isHitVisible(hit) {
    if (hit.wasmNode) return hit.wasmNode.visible !== false && hit.wasmRect.width > 0 && hit.wasmRect.height > 0;
    return isVisible(hit.el, hitRect(hit.el));
  }
  function isHitEnabled(hit) {
    return hit.wasmNode ? hit.wasmNode.enabled !== false : isElementEnabled(hit.el);
  }
  // toMatch(hit), limited to what a waitForMatch check of this kind reads.
  function toMatchFor(hit, kind) {
    if (!hit.wasmNode) {
      if (kind === "enabled") return { visible: isHitVisible(hit), enabled: isHitEnabled(hit) };
      if (kind === "text" || kind === "containsText" || kind === "matchesText") {
        return { visible: isHitVisible(hit), textContent: normWs(hit.el.textContent || "") };
      }
    }
    return toMatch(hit);
  }
  function wasmMatch(hit) {
    var wn = hit.wasmNode;
    var wr = hit.wasmRect;
    var wtext = (wn.text != null ? String(wn.text) : (wn.label != null ? String(wn.label) : "")).trim() || undefined;
    return {
      id: wn.testID || wn.id || undefined,
      tag: "wasm-node",
      role: wn.role || undefined,
      text: wtext,
      textContent: wtext,
      value: wn.value != null ? String(wn.value) : undefined,
      accessibilityLabel: wn.label || undefined,
      accessibleName: wn.label || wtext,
      rect: { x: wr.left, y: wr.top, width: wr.width, height: wr.height },
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
      devicePixelRatio: window.devicePixelRatio || 1,
      viewportWidth: window.innerWidth || 0,
      viewportHeight: window.innerHeight || 0,
      visible: isHitVisible(hit),
      enabled: isHitEnabled(hit),
      clickable: wn.clickable !== undefined ? Boolean(wn.clickable) : (wn.role === "button" || wn.role === "link"),
      focused: wn.focused,
      checked: wn.checked,
      editable: wn.editable,
      empty: wn.value !== undefined ? String(wn.value).length === 0 : !wtext,
      attributes: wn.attributes || {},
      inShadowDom: false,
      inIframe: false
    };
  }
  function toMatch(hit) {
    if (hit.wasmNode) return wasmMatch(hit);
    var el = hit.el;
    var rect = hitRect(el);
    var attrs = {};
    if (el.attributes) {
      for (var i = 0; i < el.attributes.length; i++) {
        attrs[el.attributes[i].name] = el.attributes[i].value;
      }
    }
    var tag = el.tagName ? el.tagName.toLowerCase() : undefined;
    var val = (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")
      ? String(el.value ?? "")
      : undefined;
    var text = normWs(el.innerText || el.textContent || "") || undefined;
    var normTextContent = normWs(el.textContent || "") || undefined;
    var accName = getAccessibleName(el) || undefined;
    var accDesc = getAccessibleDescription(el) || undefined;
    var role = getImplicitRole(el) || undefined;
    var isEnabled = isElementEnabled(el);
    // An element inside a <label> (or the label itself) reports the checked state of the
    // label's control, Playwright's "follow-label" retargeting: check()/toBeChecked() on a
    // label verify the checkbox/radio it toggles.
    var checkSource = el;
    if (!el.isContentEditable && !(el.matches && el.matches("a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=switch], [role=radio]"))) {
      var enclosingLabel = el.closest ? el.closest("label") : null;
      if (enclosingLabel && enclosingLabel.control) checkSource = enclosingLabel.control;
    }
    var isChecked =
      checkSource.tagName === "INPUT" && (checkSource.type === "checkbox" || checkSource.type === "radio")
        ? Boolean(checkSource.checked)
        : el.getAttribute("aria-checked") === "true"
          ? true
          : el.getAttribute("aria-checked") === "false"
            ? false
            : undefined;
    var isEditable = Boolean(
      isEnabled &&
      !el.hasAttribute("readonly") &&
      el.getAttribute("aria-readonly") !== "true" &&
      (el.isContentEditable ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        (el.tagName === "INPUT" &&
          ["button", "submit", "reset", "image", "hidden", "checkbox", "radio"].indexOf(
            String(el.type || "text").toLowerCase(),
          ) === -1)),
    );
    var isEmpty =
      el.tagName === "INPUT" || el.tagName === "TEXTAREA"
        ? String(el.value || "").length === 0
        : (el.textContent || "").trim().length === 0;
    var clsName = typeof el.className === "string" ? el.className : (el.getAttribute("class") || "");
    var sx = hit.scaleX != null ? hit.scaleX : 1;
    var sy = hit.scaleY != null ? hit.scaleY : 1;
    return {
      id: el.getAttribute("data-testid") || el.getAttribute("testID") || undefined,
      tag: tag,
      role: role,
      text: text,
      textContent: normTextContent,
      value: val,
      accessibilityLabel: el.getAttribute("aria-label") || undefined,
      accessibleName: accName,
      accessibleDescription: accDesc,
      rect: { x: hit.offsetX + rect.x * sx, y: hit.offsetY + rect.y * sy, width: rect.width * sx, height: rect.height * sy },
      clickPoint: hit._clickPoint || undefined,
      scrollX: window.scrollX || window.pageXOffset || 0,
      scrollY: window.scrollY || window.pageYOffset || 0,
      devicePixelRatio: window.devicePixelRatio || 1,
      viewportWidth: (window.visualViewport && window.visualViewport.width) || window.innerWidth || document.documentElement.clientWidth || 0,
      viewportHeight: (window.visualViewport && window.visualViewport.height) || window.innerHeight || document.documentElement.clientHeight || 0,
      visible: isVisible(el, rect),
      transparent: isTransparent(el) || undefined,
      enabled: isEnabled,
      clickable: isClickable(el),
      focused: isFocusedEl(el),
      checked: isChecked,
      editable: isEditable,
      empty: isEmpty,
      className: clsName || undefined,
      attributes: attrs,
      inShadowDom: hit.inShadow || undefined,
      inIframe: hit.inIframe || undefined
    };
  }
`;

/**
 * Self-contained DOM query script evaluated over CDP / WebKit Inspector when
 * `spana-bridge` is not injected. Pierces open Shadow DOM & same-origin iframes.
 */
export function buildDomQueryScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    return findAcrossRoots(sel).map(toMatch);
  })(${serialized})`;
}

/**
 * Self-contained DOM scroll-into-view script that centers the matched element
 * in the viewport and returns its fresh post-scroll `DomElementMatch`.
 */
/**
 * Scroll the element matching `selector` (an iframe) into view when no part of it is inside the
 * viewport. Chrome throttles animation frames in an off-screen cross-origin frame, so the in-frame
 * stability wait would stall until its timeout (1.32). Returns true when it scrolled.
 */
export function buildDomRevealScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var vp = vw > 0 && vh > 0 ? [vw, vh] : null;
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { scrolled: false, viewport: vp };
    var el = hits[hits.length - 1].el;
    if (!el || typeof el.getBoundingClientRect !== "function") return { scrolled: false, viewport: vp };
    var r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw) return { scrolled: false, viewport: vp };
    try {
      el.scrollIntoView({ block: r.height > vh ? "start" : "center", inline: "nearest", behavior: "instant" });
    } catch (e) { try { el.scrollIntoView(true); } catch (e2) {} }
    return { scrolled: true, viewport: vp };
  })(${serialized})`;
}

export function buildDomScrollIntoViewScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    var hit = hits[hits.length - 1];
    if (typeof hit.el.scrollIntoView === "function") {
      try { hit.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }
      catch (e) { try { hit.el.scrollIntoView(true); } catch (e2) {} }
    }
    return toMatch(hit);
  })(${serialized})`;
}

/**
 * Self-contained DOM synthetic tap script for `tapMode: "dom"`.
 * Pierces open Shadow DOM & same-origin iframes.
 */
export function buildDomTapScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel, "strict");
    var usable = [];
    for (var i = 0; i < hits.length; i++) {
      if (isHitVisible(hits[i]) && isHitEnabled(hits[i])) usable.push(hits[i]);
    }
    if (usable.length === 0) return false;
    var hit = usable[pickActionIndex(usable, function(h) { return h.el; })];
    var el = hit.el;
    if (typeof el.scrollIntoView === "function") {
      try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
    }
    if (!el.isConnected) return false;
    var postMatch = toMatch(hit);
    if (!postMatch.visible || !postMatch.enabled) return false;
    var rect = el.getBoundingClientRect();
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + rect.height / 2;
    var init = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
    try { el.dispatchEvent(new PointerEvent("pointerdown", init)); } catch (e) {}
    try { el.dispatchEvent(new MouseEvent("mousedown", init)); } catch (e) {}
    if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
    try { el.dispatchEvent(new PointerEvent("pointerup", init)); } catch (e) {}
    try { el.dispatchEvent(new MouseEvent("mouseup", init)); } catch (e) {}
    if (typeof el.click === "function") { el.click(); }
    else { el.dispatchEvent(new MouseEvent("click", init)); }
    return true;
  })(${serialized})`;
}

/**
 * Self-contained MutationObserver-reactive DOM wait script with full single-round-trip
 * Playwright-grade actionability checks when `forAction: true`:
 *   1. App-ready signal (`window.__SPANA_APP_READY__`) when defined.
 *   2. Visible + enabled match (piercing open Shadow DOM & same-origin iframes).
 *   3. Auto-scroll offscreen targets into viewport (`scrollIntoView({ behavior: "instant" })`).
 *   4. Deep `elementFromPoint` hit-test verifying no overlay/backdrop/modal obscures the target.
 *   5. 2-rAF bounding-box stability check (≤ 1px movement; bypassed when `stableFrames === 0` or
 *      `instantAnimations` style is active).
 * Retries seamlessly inside the page via `MutationObserver` + `rAF` in ONE single round trip!
 */
/**
 * Default post-fill verification delay in ms.
 * `0` uses adaptive verification: normal inputs verify after a microtask (~0 ms), while inputs
 * whose `input`/`change` handler schedules a short timer/rAF (such as a 2 ms controlled-input
 * reset in `pilot-v08`) or detaches/rewrites the field automatically fall back to
 * `DEFAULT_FILL_VERIFY_FALLBACK_MS` (12 ms). Set `defaults.fillVerifyMs` > 0 to force a fixed wait.
 */
export const DEFAULT_FILL_VERIFY_MS = 0;

/** Fallback verification delay (ms) when an input handler schedules an async timer/rAF during fill. */
export const DEFAULT_FILL_VERIFY_FALLBACK_MS = 12;

/**
 * Stable frames before a pointer action: `-1` = smart auto-stability (0 rAF on static,
 * unobstructed elements; 1 rAF after scroll; 2 rAF while CSS animations/transitions are active).
 * `SPANA_ACTION_STABLE_FRAMES` or `defaults.actionStableFrames` override it with a fixed count (`>= 0`).
 */
export function defaultActionStableFrames(): number {
  const envVal = process.env["SPANA_ACTION_STABLE_FRAMES"];
  if (envVal !== undefined) {
    const parsed = Number.parseInt(envVal, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return -1;
}

const DOM_WAIT_FOR_SELECTOR_SCRIPT_FN = `(function(sel, timeoutMs, forAction, force, failFastWhenIdle, idleQuietMs, reqStableFrames, checkHitTest, waitForAppReady, armTapGuard, hostTracksNetwork, allowHidden, tapGuardToken) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    if (failFastWhenIdle && !hostTracksNetwork) ensureNetworkTracker();
    var instantAnim = Boolean(typeof document !== "undefined" && document.getElementById && document.getElementById("__spana_instant_anim"));
    var explicitStableFrames = (instantAnim || force) ? 0 : reqStableFrames;

    function armTapGuardOnEl(el) {
      if (!armTapGuard || !el || el.nodeType !== 1) return;
      try {
        var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        var doc = el.ownerDocument || document;
        if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
        window.__spanaTapMissed = false;
        var matchTarget = function(t) {
          return isSameOrDescendant(el, t);
        };
        var cleanup = function() {
          win.removeEventListener("pointerdown", onEvt, true);
          win.removeEventListener("mousedown", onEvt, true);
          win.removeEventListener("mousedown", onPressDone, false);
          win.removeEventListener("pointerdown", onPressStart, true);
          win.removeEventListener("mousedown", onPressStart, true);
          win.removeEventListener("pointerup", onReleaseStart, true);
          win.removeEventListener("mouseup", onReleaseStart, true);
          if (removalObserver) removalObserver.disconnect();
          win.removeEventListener("mouseup", onMouseUp, true);
          win.removeEventListener("click", onEvt, true);
          if (window.__spanaTapGuardCleanup === cleanup) delete window.__spanaTapGuardCleanup;
        };
        // Bubble phase on the window: runs after the page's own press handlers. Still attached
        // then means the press did not replace the target (2.38 replica rule). A page handler that
        // stops propagation hides this listener, so a MutationObserver (which the page cannot stop)
        // also records whether the target went away during the press or later (0.26).
        var attachedAfterPress = null;
        var onPressDone = function(e) {
          if (e.isTrusted) attachedAfterPress = el.isConnected;
        };
        var pressing = false;
        var removedDuringPress = null;
        var removalObserver = null;
        try {
          removalObserver = new MutationObserver(function() {
            if (removedDuringPress === null && !el.isConnected) removedDuringPress = pressing;
          });
          removalObserver.observe(doc, { childList: true, subtree: true });
          var elRoot = el.getRootNode ? el.getRootNode() : doc;
          if (elRoot && elRoot !== doc && elRoot.nodeType === 11) removalObserver.observe(elRoot, { childList: true, subtree: true });
        } catch (moErr) {}
        var onPressStart = function(e) {
          if (!e.isTrusted || pressing) return;
          pressing = true;
          // The press is over when its task is: the next task, or the release, whichever comes first.
          spanaNative().setTimeout(function() { pressing = false; }, 0);
        };
        var onReleaseStart = function(e) {
          if (e.isTrusted) pressing = false;
        };
        var onMouseUp = function(e) {
          if (!e.isTrusted) return;
          // Content inserted between press and release moves the target away from the point: the
          // click then goes to a common ancestor. Flag it and keep listening to stop that click
          // (2.38). A target that went away, or is covered by what the press opened, is not a miss.
          if (el.isConnected && !window.__spanaTapMissed && !matchTarget(e.target)) {
            var ur = el.getBoundingClientRect();
            if (e.clientX < ur.left || e.clientX > ur.right || e.clientY < ur.top || e.clientY > ur.bottom) {
              e.stopImmediatePropagation();
              e.preventDefault();
              window.__spanaTapMissed = true;
            }
          } else if (!el.isConnected && (removedDuringPress === false || (removedDuringPress === null && attachedAfterPress === true)) && !window.__spanaTapMissed) {
            // Detached at release: removed by the press itself is an activation, but replaced by a
            // re-render (a keyed list inserting above it) is not: then a replica (same selector, tag and
            // text) exists, and the click reaches neither node (2.38).
            var replaced = false;
            try {
              var now = findAcrossRoots(sel);
              for (var ri = 0; ri < now.length && !replaced; ri++) {
                var cand = now[ri].el;
                if (cand && cand !== el && cand.tagName === el.tagName && (cand.textContent || "").trim() === (el.textContent || "").trim()) replaced = true;
              }
            } catch (re) {}
            if (replaced) {
              e.stopImmediatePropagation();
              e.preventDefault();
              window.__spanaTapMissed = true;
            }
          }
          if (window.__spanaTapMissed) return;
          Promise.resolve().then(cleanup);
          reportLanded();
        };
        // The host's binding (CDP only) hears a tap that landed as soon as it lands, instead of
        // asking afterwards. Without it the host still asks, so a missing call only costs time.
        // A task later, so the click's default action already ran: a navigation it started is
        // reported to the host before this is.
        var sendLanded = function() {
          try { if (typeof window.__spanaTapLanded === "function") window.__spanaTapLanded(String(tapGuardToken)); } catch (re) {}
        };
        var reportLanded = function() {
          spanaNative().setTimeout(sendLanded, 0);
        };
        var onEvt = function(e) {
          if (!e.isTrusted) return;
          if (!matchTarget(e.target)) {
            var hit = deepElementFromPoint(doc, e.clientX, e.clientY) || e.target;
            if (!matchTarget(hit)) {
              e.stopImmediatePropagation();
              e.preventDefault();
              window.__spanaTapMissed = true;
              if (e.type === "click") cleanup();
              return;
            }
          }
          if (e.type === "click") {
            cleanup();
            if (!window.__spanaTapMissed) Promise.resolve().then(sendLanded);
          }
        };
        win.addEventListener("pointerdown", onEvt, true);
        win.addEventListener("mousedown", onEvt, true);
        win.addEventListener("mousedown", onPressDone, false);
        win.addEventListener("pointerdown", onPressStart, true);
        win.addEventListener("mousedown", onPressStart, true);
        win.addEventListener("pointerup", onReleaseStart, true);
        win.addEventListener("mouseup", onReleaseStart, true);
        win.addEventListener("mouseup", onMouseUp, true);
        win.addEventListener("click", onEvt, true);
        window.__spanaTapGuardCleanup = cleanup;
      } catch (e) {}
    }

    function recordActionFailure(reason) {
      if (!forAction) return;
      try { window.__spanaLastActionDiag = reason; } catch (e) {}
    }

    function findCandidates() {
      if (waitForAppReady && !isAppReady()) { recordActionFailure("waiting for app ready (__SPANA_APP_READY__)"); return null; }
      if (forAction && !force && hasActiveViewTransition()) { recordActionFailure("active CSS view transition in progress"); return null; }
      var rawHits = findAcrossRoots(sel, "strict");
      if (rawHits.length === 0) {
        recordActionFailure(scrolledToUnobscure ? "element went away after spana scrolled to unobscure it (a popover or menu that closes on scroll?)" : null);
        return null;
      }
      var ready = [];
      var lastFail = null;
      for (var i = 0; i < rawHits.length; i++) {
        var h = rawHits[i];
        // An action builds the full match once, for the element it picks.
        var m = forAction ? { visible: isHitVisible(h), enabled: isHitEnabled(h) } : toMatch(h);
        if (!allowHidden && !m.visible) { lastFail = getVisibilityFailureReason(h.el, h.el && h.el.getBoundingClientRect ? h.el.getBoundingClientRect() : null) || "not visible"; continue; }
        if (forAction && !force && !m.enabled) { lastFail = "element is disabled"; continue; }
        ready.push({ hit: h, match: m });
      }
      if (ready.length === 0) recordActionFailure(lastFail);
      return ready.length > 0 ? ready : null;
    }

    // An in-viewport target whose hit test is blocked is scrolled only once it stayed blocked for
    // a few frames: a scroll can close a popover that closes on scroll (1.18).
    var blockedInViewportSince = 0;
    var scrolledToUnobscure = false;
    function checkActionableNow() {
      var ready = findCandidates();
      if (!ready) return null;
      if (!forAction) return ready.map(function(r) { return r.match; });
      var target = ready.length > 1 ? ready[pickActionIndex(ready, function(r) { return r.hit.el; })] : ready[0];
      var alreadyInViewport = isFullyInViewport(target.hit);
      var didScroll = alreadyInViewport ? false : ensureInViewport(target.hit);
      if (!force && checkHitTest && !isHitTestClear(target.hit)) {
        var nowMs = spanaNative().Date.now();
        if (alreadyInViewport && !blockedInViewportSince) blockedInViewportSince = nowMs;
        if (!alreadyInViewport || (nowMs - blockedInViewportSince >= 150 && canScrollToUnobscure(target.hit))) {
          scrolledToUnobscure = true;
          if (scrollToUnobscure(target.hit)) {
            didScroll = true;
          }
          if (!target.hit.el.isConnected) { recordActionFailure("element detached from DOM after spana scrolled to unobscure it"); return null; }
        }
        if (!isHitTestClear(target.hit)) {
          var blocker = getHitTestBlocker(target.hit);
          recordActionFailure(blocker ? ("hit-test blocked by " + blocker) : "hit-test failed (element not receiving pointer events at click point)");
          return null;
        }
      }
      var updated = toMatch(target.hit);
      if (!updated.visible) { recordActionFailure("element became hidden after scroll"); return null; }
      if (!force && !updated.enabled) { recordActionFailure("element became disabled"); return null; }
      recordActionFailure(null);
      return { hits: ready, target: target, match: updated, didScroll: didScroll };
    }

    function neededStableFrames(candidate) {
      if (force || !forAction || typeof requestAnimationFrame !== "function") return 0;
      if (explicitStableFrames >= 0) return explicitStableFrames;
      // Smart auto stability: 0 rAF wait on static, unobstructed elements;
      // wait 2 frames if CSS/Web animations or JS rAF loops are active, or 1 frame right after scroll.
      if (hasActiveAnimation(candidate.target.hit.el)) return 2;
      if (typeof window !== "undefined" && window.__spanaPendingRafs > 0) return 2;
      if (candidate.didScroll) return 1;
      return 0;
    }

    // Fast synchronous exit when target is already actionable and needs 0 stability frames
    var imm = checkActionableNow();
    if (imm) {
      if (!forAction) return imm;
      if (neededStableFrames(imm) <= 0) {
        armTapGuardOnEl(imm.target.hit.el);
        return [imm.match];
      }
    }

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var idleTimer = null;
      var rafId = null;
      var checkingStability = false;

      function finish(result) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        if (idleTimer) spanaNative().clearTimeout(idleTimer);
        if (rafId !== null && typeof cancelAnimationFrame === "function") {
          try { cancelAnimationFrame(rafId); } catch (e) {}
        }
        resolve(result);
      }

      function armIdleTimer() {
        if (!failFastWhenIdle) return;
        if (idleTimer) spanaNative().clearTimeout(idleTimer);
        idleTimer = spanaNative().setTimeout(function() {
          var rootEl = document.body || document.documentElement;
          if (
            document.readyState === "complete" &&
            (!waitForAppReady || isAppReady()) &&
            !hasActiveAnimation(rootEl) &&
            !hasInflightNetwork(idleQuietMs)
          ) {
            var hit = checkActionableNow();
            if (hit) {
              if (forAction) armTapGuardOnEl(hit.target.hit.el);
              finish(forAction ? [hit.match] : hit);
            } else {
              finish([]);
            }
          } else {
            armIdleTimer();
          }
        }, idleQuietMs);
      }

      function verifyStability(candidate) {
        if (done || checkingStability) return;
        var framesToWait = neededStableFrames(candidate);
        if (!forAction || framesToWait <= 0 || typeof requestAnimationFrame !== "function") {
          if (forAction) armTapGuardOnEl(candidate.target.hit.el);
          finish(forAction ? [candidate.match] : candidate);
          return;
        }
        checkingStability = true;
        var el = candidate.target.hit.el;
        var lastRect = candidate.match.rect;
        var remainingFrames = framesToWait;

        function step() {
          if (done) return;
          if (!el.isConnected) {
            checkingStability = false;
            scheduleAttempt();
            return;
          }
          if (checkHitTest && !isHitTestClear(candidate.target.hit)) {
            checkingStability = false;
            scheduleAttempt();
            return;
          }
          var cur = toMatch(candidate.target.hit);
          if (!cur.visible || !cur.enabled) {
            checkingStability = false;
            scheduleAttempt();
            return;
          }
          var dx = Math.abs(cur.rect.x - lastRect.x);
          var dy = Math.abs(cur.rect.y - lastRect.y);
          var dw = Math.abs(cur.rect.width - lastRect.width);
          var dh = Math.abs(cur.rect.height - lastRect.height);
          if (dx <= 1 && dy <= 1 && dw <= 1 && dh <= 1) {
            remainingFrames -= 1;
            if (remainingFrames <= 0) {
              armTapGuardOnEl(el);
              finish([cur]);
              return;
            }
          } else {
            recordActionFailure("element bounding box unstable (still moving)");
            remainingFrames = framesToWait;
            lastRect = cur.rect;
          }
          var __schedRaf = (typeof window !== "undefined" && window.__spanaOrigRaf) || requestAnimationFrame;
          rafId = __schedRaf(step);
        }
        var __initRaf = (typeof window !== "undefined" && window.__spanaOrigRaf) || requestAnimationFrame;
        rafId = __initRaf(step);
      }

      function attempt() {
        if (done || checkingStability) return;
        var hit = checkActionableNow();
        if (hit) {
          if (forAction) {
            verifyStability(hit);
          } else {
            finish(hit);
          }
          return;
        }
      }

      var scheduled = false;
      function scheduleAttempt() {
        if (done || checkingStability) return;
        armIdleTimer();
        if (scheduled) return;
        scheduled = true;
        Promise.resolve().then(function() {
          scheduled = false;
          attempt();
        });
      }

      timeoutTimer = spanaNative().setTimeout(function() {
        var finalHit = checkActionableNow();
        if (finalHit && forAction) armTapGuardOnEl(finalHit.target.hit.el);
        finish(finalHit ? (forAction ? [finalHit.match] : finalHit) : []);
      }, timeoutMs);

      fallbackInterval = spanaNative().setInterval(attempt, forAction ? 40 : 120);

      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(scheduleAttempt);
          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true
          });
        }
      }

      armIdleTimer();
      attempt();
    });
  })`;

function resolveWaitStableFrames(
  opts: DomWaitForSelectorOptions,
  forAction: boolean,
  force: boolean,
): number {
  if (force) return 0;
  // Negative = smart auto-stability (-1), decided in the page per element.
  if (opts.stableFrames !== undefined) {
    return opts.stableFrames < 0 ? -1 : Math.round(opts.stableFrames);
  }
  return forAction ? defaultActionStableFrames() : 0;
}

function resolveWaitCheckHitTest(
  opts: DomWaitForSelectorOptions,
  forAction: boolean,
  force: boolean,
): boolean {
  if (force) return false;
  return opts.checkHitTest ?? forAction;
}

export function buildDomWaitForSelectorScript(
  selector: Selector,
  opts: DomWaitForSelectorOptions = {},
): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  const timeoutMs = Math.max(10, Math.round(opts.timeoutMs ?? 5000));
  const forAction = Boolean(opts.forAction);
  const force = Boolean(opts.force);
  const failFastWhenIdle = Boolean(opts.failFastWhenIdle);
  const idleQuietMs = Math.max(50, Math.round(opts.idleQuietMs ?? 250));
  const stableFrames = resolveWaitStableFrames(opts, forAction, force);
  const checkHitTest = resolveWaitCheckHitTest(opts, forAction, force);
  const waitForAppReady = opts.waitForAppReady ?? true;
  const armTapGuard = Boolean(opts.armTapGuard && forAction && !force);
  const tapGuardToken = Number(opts.tapGuardToken) || 0;
  const hostTracksNetwork = Boolean(opts.hostTracksNetwork);
  const allowHidden = Boolean(!forAction && opts.includeHidden);
  return `${DOM_WAIT_FOR_SELECTOR_SCRIPT_FN}(${serialized}, ${timeoutMs}, ${forAction}, ${force}, ${failFastWhenIdle}, ${idleQuietMs}, ${stableFrames}, ${checkHitTest}, ${waitForAppReady}, ${armTapGuard}, ${hostTracksNetwork}, ${allowHidden}, ${tapGuardToken})`;
}

/**
 * Self-contained MutationObserver-reactive script that resolves `true` as soon as
 * no visible matching element exists in the DOM (zero runner-side polling).
 */
export function buildDomWaitForHiddenScript(
  selector: Selector,
  opts: DomWaitForHiddenOptions = {},
): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  const timeoutMs = Math.max(10, Math.round(opts.timeoutMs ?? 5000));

  return `(function(sel, timeoutMs) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    function isHiddenNow() {
      var hits = findAcrossRoots(sel, false);
      for (var i = 0; i < hits.length; i++) {
        if (isHitVisible(hits[i])) return false;
      }
      return true;
    }
    if (isHiddenNow()) return true;

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;

      function finish(val) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        resolve(val);
      }

      function onChange() {
        if (isHiddenNow()) finish(true);
      }

      timeoutTimer = spanaNative().setTimeout(function() {
        finish(isHiddenNow());
      }, timeoutMs);

      fallbackInterval = spanaNative().setInterval(onChange, 120);

      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true
          });
        }
      }
    });
  })(${serialized}, ${timeoutMs})`;
}

/**
 * Self-contained MutationObserver-reactive assertion wait script for text,
 * substring text, input value, and DOM attribute assertions — runs completely
 * in-page with zero runner-side polling ticks.
 */
const DOM_WAIT_FOR_MATCH_SCRIPT_FN = `(function(sel, timeoutMs, kind, expected, expectedCount, attributeName, cssProperty, patternSource, patternFlags, negate, visibleOnly, ignoreCase, propertyName, expectedValue, viewportRatio) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var lastActual = undefined;
    var regex = patternSource !== null ? new RegExp(patternSource, patternFlags) : null;
    var allowHidden = kind === "text" || kind === "containsText" || kind === "matchesText" || kind === "value" || kind === "attribute" || kind === "attached" || kind === "jsProperty";

    function evaluateMatch() {
      if (kind === "url") {
        var href = String(window.location.href || "");
        lastActual = href;
        var urlOk = regex
          ? regex.test(href)
          : (expected !== null && (href === expected || href.indexOf(String(expected)) !== -1));
        if (negate ? !urlOk : urlOk) return { matched: true, actual: href };
        return null;
      }
      if (kind === "title") {
        var docTitle = String(typeof document !== "undefined" ? (document.title || "") : "");
        lastActual = docTitle;
        var titleOk = regex ? regex.test(docTitle) : (expected !== null && docTitle === String(expected));
        if (negate ? !titleOk : titleOk) return { matched: true, actual: docTitle };
        return null;
      }
      var pvMode = (kind === "attached" || (kind === "count" && !visibleOnly)) ? false : (visibleOnly ? "strict" : "prefer");
      var hits = findAcrossRoots(sel, pvMode);
      if (kind === "count") {
        var matchedCount = 0;
        if (visibleOnly) {
          for (var ci = 0; ci < hits.length; ci++) {
            if (isHitVisible(hits[ci])) matchedCount += 1;
          }
        } else {
          matchedCount = hits.length;
        }
        lastActual = String(matchedCount);
        var countOk = matchedCount === expectedCount;
        if (negate ? !countOk : countOk) return { matched: true, actual: String(matchedCount) };
        return null;
      }
      if (kind === "attached") {
        var isAttached = hits.length > 0;
        lastActual = isAttached ? "attached" : "detached";
        if (negate ? !isAttached : isAttached) return { matched: true, actual: lastActual };
        return null;
      }
      var anyVisible = false;
      var hiddenFallbackMatches = [];
      var checkMatchItem = function(h, m) {
        var matched = false;
        var actualVal = undefined;
        if (kind === "focused") {
          var isFoc = Boolean(m.focused);
          actualVal = isFoc ? "focused" : "not focused";
          matched = isFoc;
        } else if (kind === "checked") {
          var isChk = Boolean(m.checked);
          actualVal = isChk ? "checked" : "unchecked";
          matched = isChk;
        } else if (kind === "enabled") {
          var isEn = m.enabled !== false;
          actualVal = isEn ? "enabled" : "disabled";
          matched = isEn;
        } else if (kind === "role") {
          var elRole = m.role || getImplicitRole(h.el) || "generic";
          actualVal = elRole;
          matched = expected !== null && elRole.toLowerCase() === String(expected).toLowerCase();
        } else if (kind === "editable") {
          var isEd = Boolean(m.editable);
          actualVal = isEd ? "editable" : "not editable";
          matched = isEd;
        } else if (kind === "empty") {
          var isEmp = Boolean(m.empty);
          actualVal = isEmp ? "empty" : (m.value || m.textContent || "non-empty");
          matched = isEmp;
        } else if (kind === "inViewport") {
          var vpW = window.innerWidth || document.documentElement.clientWidth || 0;
          var vpH = window.innerHeight || document.documentElement.clientHeight || 0;
          var r = m.rect;
          var visW = Math.min(r.x + r.width, vpW) - Math.max(r.x, 0);
          var visH = Math.min(r.y + r.height, vpH) - Math.max(r.y, 0);
          var vpShare = r.width > 0 && r.height > 0 && visW > 0 && visH > 0 ? (visW * visH) / (r.width * r.height) : 0;
          var inVp = viewportRatio > 0 ? vpShare > viewportRatio - 1e-9 : vpShare > 0;
          actualVal = vpShare > 0 ? (Math.round(vpShare * 100) + "% in viewport") : "outside viewport";
          matched = inVp;
        } else if (kind === "jsProperty" && propertyName !== null) {
          var propNode = h.el;
          var rawProp = propNode ? propNode[propertyName] : undefined;
          actualVal = typeof rawProp === "string" ? rawProp : JSON.stringify(rawProp);
          matched = JSON.stringify(rawProp) === JSON.stringify(expectedValue);
        } else if (kind === "class") {
          var cls = m.className || "";
          actualVal = cls;
          if (regex) {
            matched = regex.test(cls);
          } else if (expected !== null) {
            var tokens = cls.trim().split(/\\s+/).filter(Boolean);
            var expectedTokens = String(expected).trim().split(/\\s+/).filter(Boolean);
            matched = expectedTokens.length > 0 && expectedTokens.every(function(tok) { return tokens.indexOf(tok) !== -1; });
          }
        } else if (kind === "css" && cssProperty !== null) {
          var elNode = h.el;
          var winObj = (elNode.ownerDocument && elNode.ownerDocument.defaultView) || window;
          var cssVal = winObj && winObj.getComputedStyle ? winObj.getComputedStyle(elNode).getPropertyValue(cssProperty).trim() : "";
          actualVal = cssVal;
          matched = regex ? regex.test(cssVal) : (expected !== null && cssVal === String(expected).trim());
        } else if (kind === "accessibleName") {
          var acc = normWs(m.accessibleName || "");
          actualVal = acc;
          matched = regex ? (regex.test(m.accessibleName || "") || regex.test(acc)) : (expected === null ? acc.length > 0 : acc === normWs(expected));
        } else if (kind === "accessibleDescription") {
          var accD = normWs(m.accessibleDescription || "");
          actualVal = accD;
          matched = regex ? (regex.test(m.accessibleDescription || "") || regex.test(accD)) : (expected === null ? accD.length > 0 : accD === normWs(expected));
        } else if (kind === "text") {
          var normTxt = normWs(m.textContent !== undefined ? m.textContent : (m.text || ""));
          actualVal = normTxt;
          matched = normTxt === (expected !== null ? normWs(expected) : expected);
        } else if (kind === "containsText") {
          var actual = normWs(m.textContent !== undefined ? m.textContent : (m.text || ""));
          actualVal = actual;
          var needle = expected !== null ? normWs(expected) : "";
          matched = expected !== null && (ignoreCase
            ? actual.toLowerCase().indexOf(needle.toLowerCase()) !== -1
            : actual.indexOf(needle) !== -1);
        } else if (kind === "matchesText") {
          var rawRe = m.textContent !== undefined ? m.textContent : (m.text || "");
          var actualRe = normWs(rawRe);
          actualVal = actualRe;
          matched = Boolean(regex && (regex.test(rawRe) || regex.test(actualRe)));
        } else if (kind === "value") {
          var val = m.value !== undefined ? m.value : "";
          actualVal = val;
          matched = regex ? regex.test(val) : (val === expected);
        } else if (kind === "attribute" && attributeName !== null) {
          var attrVal = m.attributes ? m.attributes[attributeName] : undefined;
          actualVal = attrVal;
          matched = regex
            ? (attrVal !== undefined && regex.test(attrVal))
            : (expected === null ? attrVal !== undefined : attrVal === expected);
        } else if (kind === "accessibilityLabel") {
          var lbl = m.accessibilityLabel;
          actualVal = lbl;
          matched = expected === null ? (lbl !== undefined && lbl.length > 0) : lbl === expected;
        }
        lastActual = actualVal;
        if (negate ? !matched : matched) return { matched: true, actual: actualVal };
        return null;
      };
      for (var i = hits.length - 1; i >= 0; i--) {
        var m = toMatchFor(hits[i], kind);
        if (!allowHidden && !m.visible) {
          if (kind === "enabled" || kind === "checked") hiddenFallbackMatches.push({ h: hits[i], m: m });
          continue;
        }
        if (m.visible) anyVisible = true;
        var resHit = checkMatchItem(hits[i], m);
        if (resHit) return resHit;
      }
      if (!anyVisible && hiddenFallbackMatches.length > 0) {
        for (var hi = 0; hi < hiddenFallbackMatches.length; hi++) {
          var hRes = checkMatchItem(hiddenFallbackMatches[hi].h, hiddenFallbackMatches[hi].m);
          if (hRes) return hRes;
        }
      }
      return null;
    }

    var immediate = evaluateMatch();
    if (immediate) return immediate;

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var scheduled = false;

      function finish(res) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        if (typeof document !== "undefined") {
          document.removeEventListener("input", onChange, true);
          document.removeEventListener("change", onChange, true);
          document.removeEventListener("focusin", onChange, true);
        }
        if (typeof window !== "undefined") {
          window.removeEventListener("popstate", onChange);
          window.removeEventListener("hashchange", onChange);
        }
        resolve(res);
      }

      function onChange() {
        if (done || scheduled) return;
        scheduled = true;
        Promise.resolve().then(function() {
          scheduled = false;
          if (done) return;
          var res = evaluateMatch();
          if (res) finish(res);
        });
      }

      timeoutTimer = spanaNative().setTimeout(function() {
        var finalRes = evaluateMatch();
        finish(finalRes || { matched: false, actual: lastActual });
      }, timeoutMs);

      fallbackInterval = spanaNative().setInterval(onChange, kind === "url" ? 50 : 100);

      if (typeof document !== "undefined") {
        document.addEventListener("input", onChange, true);
        document.addEventListener("change", onChange, true);
        document.addEventListener("focusin", onChange, true);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("popstate", onChange);
        window.addEventListener("hashchange", onChange);
      }

      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true
          });
        }
      }
    });
  })`;

function jsonOrDefault(
  value: SerializedDomPrimitive,
  fallback: SerializedDomPrimitive = null,
): string {
  return JSON.stringify(value ?? fallback);
}

export function buildDomWaitForMatchScript(
  selector: Selector,
  opts: DomWaitForMatchOptions,
): string {
  const args = [
    JSON.stringify(serializeSelectorForDom(selector)),
    String(Math.max(10, Math.round(opts.timeoutMs ?? 5000))),
    JSON.stringify(opts.kind),
    jsonOrDefault(opts.expected),
    jsonOrDefault(opts.expectedCount),
    jsonOrDefault(opts.attributeName),
    jsonOrDefault(opts.cssProperty),
    jsonOrDefault(opts.patternSource),
    jsonOrDefault(opts.patternFlags, ""),
    String(Boolean(opts.negate)),
    String(Boolean(opts.visibleOnly)),
    String(Boolean(opts.ignoreCase)),
    jsonOrDefault(opts.propertyName),
    JSON.stringify(opts.expectedValue ?? null),
    jsonOrDefault(opts.viewportRatio, 0),
  ];
  return `${DOM_WAIT_FOR_MATCH_SCRIPT_FN}(${args.join(", ")})`;
}

/**
 * Atomic 1-round-trip in-page fill script: waits for an editable target to be visible and
 * enabled, scrolls it into view (no hit test unless `checkHitTest`), then focuses it, sets the value via the native
 * HTMLInputElement/HTMLTextAreaElement prototype setter (React/Vue/Svelte compatible),
 * and dispatches `input` + `change` events.
 */
export function buildDomFillScript(
  selector: Selector,
  value: string,
  opts: DomFillOptions = {},
): string {
  const serializedSel = JSON.stringify(serializeSelectorForDom(selector));
  const serializedVal = JSON.stringify(value);
  const timeoutMs = Math.max(10, Math.round(opts.timeoutMs ?? 5000));
  const checkHitTest = opts.checkHitTest ?? false;
  const verifyDelayMs =
    opts.verifyDelayMs !== undefined ? Math.max(0, Math.round(opts.verifyDelayMs)) : -1;

  return `(function(sel, val, timeoutMs, checkHitTest, verifyDelayMs) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    function writeValue(el) {
      if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
      var tag = el.tagName;
      // Rich-text contenteditable editors (TipTap/ProseMirror/Lexical/Slate) require native keyboard input;
      // return false so coordinator falls back cleanly to real tap + SelectAll + Input.insertText.
      if (el.isContentEditable) return null;
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        var proto = tag === "TEXTAREA"
          ? (win.HTMLTextAreaElement && win.HTMLTextAreaElement.prototype)
          : (win.HTMLInputElement && win.HTMLInputElement.prototype);
        var desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
        if (desc && typeof desc.set === "function") {
          try { desc.set.call(el, val); } catch (e) { el.value = val; }
        } else {
          el.value = val;
        }
        // Reset React's internal _valueTracker so synthetic controlled onChange always fires
        if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
          try { el._valueTracker.setValue(val === "" ? " " : ""); } catch (e) {}
        }
      } else if (tag === "SELECT") {
        el.value = val;
      } else {
        el.value = val;
      }
      var asyncScheduled = false;
      var macrotaskScheduled = Boolean(el._valueTracker);
      var spyTimers = verifyDelayMs < 0 && win;
      var origSetTimeout = spyTimers ? win.setTimeout : null;
      var origRaf = spyTimers ? win.requestAnimationFrame : null;
      var mpProto = spyTimers && typeof MessagePort === "function" ? MessagePort.prototype : null;
      var origPostMessage = mpProto && typeof mpProto.postMessage === "function" ? mpProto.postMessage : null;
      if (spyTimers && typeof origSetTimeout === "function") {
        try {
          win.setTimeout = function(fn, delay) {
            var d = Number(delay);
            if (!isFinite(d) || d <= 50) asyncScheduled = true;
            return origSetTimeout.apply(this, arguments);
          };
        } catch (e) { origSetTimeout = null; }
      }
      if (spyTimers && typeof origRaf === "function") {
        try {
          win.requestAnimationFrame = function() {
            asyncScheduled = true;
            return origRaf.apply(this, arguments);
          };
        } catch (e) { origRaf = null; }
      }
      if (origPostMessage && mpProto) {
        try {
          mpProto.postMessage = function() {
            macrotaskScheduled = true;
            return origPostMessage.apply(this, arguments);
          };
        } catch (e) { origPostMessage = null; }
      }
      try {
        try { el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: val, inputType: "insertText" })); }
        catch (e) { el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true })); }
        el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      } finally {
        if (origSetTimeout) { try { win.setTimeout = origSetTimeout; } catch (e) {} }
        if (origRaf) { try { win.requestAnimationFrame = origRaf; } catch (e) {} }
        if (origPostMessage && mpProto) { try { mpProto.postMessage = origPostMessage; } catch (e) {} }
      }
      return { asyncScheduled: asyncScheduled, macrotaskScheduled: macrotaskScheduled };
    }

    function findEditableNow() {
      // Without a hit test, fill must still wait out a view transition: the input on screen is about
      // to be replaced (lingo's router), and a value written into it now is lost.
      if (!isAppReady() || isViewTransitionPending()) return null;
      var hits = findAcrossRoots(sel, "strict");
      for (var i = hits.length - 1; i >= 0; i--) {
        var h = hits[i];
        if (!isHitVisible(h) || !isHitEnabled(h)) continue;
        var alreadyInVp = isFullyInViewport(h);
        if (!alreadyInVp) ensureInViewport(h);
        if (checkHitTest && !isHitTestClear(h)) {
          if (!alreadyInVp || canScrollToUnobscure(h)) scrollToUnobscure(h);
          if (!h.el.isConnected || !isHitTestClear(h)) continue;
        }
        return h.el;
      }
      return null;
    }

    function verifyAndRetryFill(attemptsLeft, found) {
      var el = found || findEditableNow();
      if (!el) return Promise.resolve(false);
      if (el.isContentEditable) return Promise.resolve(false);
      var writeInfo = writeValue(el);
      if (!writeInfo) return Promise.resolve(false);
      if (verifyDelayMs === 0) {
        var syncLatest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
        if (syncLatest && syncLatest.isConnected && String(syncLatest.value == null ? "" : syncLatest.value) === val) {
          return Promise.resolve(true);
        }
        return attemptsLeft > 1 ? verifyAndRetryFill(attemptsLeft - 1) : Promise.resolve(false);
      }
      var effectiveDelay = verifyDelayMs > 0 ? verifyDelayMs : (writeInfo.asyncScheduled ? ${DEFAULT_FILL_VERIFY_FALLBACK_MS} : 0);
      if (effectiveDelay <= 0) {
        return new Promise(function(resolve) {
          var check = function() {
            var latest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
            if (latest && latest.isConnected && String(latest.value == null ? "" : latest.value) === val) {
              resolve(true);
              return;
            }
            if (attemptsLeft > 1) {
              verifyAndRetryFill(attemptsLeft - 1).then(resolve);
            } else {
              resolve(false);
            }
          };
          // Yield one macrotask via MessageChannel when a controlled-input scheduler (e.g. React 18/19)
          // posted a message or attached _valueTracker; otherwise flush one microtask.
          if (writeInfo.macrotaskScheduled && typeof MessageChannel === "function") {
            var ch = new MessageChannel();
            ch.port1.onmessage = check;
            ch.port2.postMessage(0);
          } else if (writeInfo.macrotaskScheduled) {
            spanaNative().setTimeout(check, 0);
          } else {
            Promise.resolve().then(check);
          }
        });
      }
      return new Promise(function(resolve) {
        // Let React/Vue microtask + scheduled reset timer settle, then verify value survived remount/re-render
        spanaNative().setTimeout(function() {
          var latest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
          if (latest && latest.isConnected && String(latest.value == null ? "" : latest.value) === val) {
            resolve(true);
            return;
          }
          if (attemptsLeft > 1) {
            verifyAndRetryFill(attemptsLeft - 1).then(resolve);
          } else {
            resolve(false);
          }
        }, effectiveDelay);
      });
    }

    var immEl = findEditableNow();
    if (immEl) {
      if (immEl.isContentEditable) return false;
      return verifyAndRetryFill(3, immEl);
    }

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var scheduled = false;
      var filling = false;

      function finish(ok) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        resolve(ok);
      }

      function onChange() {
        if (done || scheduled || filling) return;
        scheduled = true;
        Promise.resolve().then(function() {
          scheduled = false;
          if (done || filling) return;
          var target = findEditableNow();
          if (!target) return;
          if (target.isContentEditable) { finish(false); return; }
          filling = true;
          verifyAndRetryFill(3, target).then(function(ok) { finish(ok); });
        });
      }

      timeoutTimer = spanaNative().setTimeout(function() {
        if (filling) return;
        var target = findEditableNow();
        if (!target || target.isContentEditable) { finish(false); return; }
        filling = true;
        verifyAndRetryFill(2, target).then(function(ok) { finish(ok); });
      }, timeoutMs);

      fallbackInterval = spanaNative().setInterval(onChange, 40);

      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true
          });
        }
      }
    });
  })(${serializedSel}, ${serializedVal}, ${timeoutMs}, ${checkHitTest}, ${verifyDelayMs})`;
}

/**
 * Sentinel returned by compact `buildInjectedCallScript()` expressions when
 * `window.__spanaRt` has not yet been installed in the current JS execution context.
 */
export const SPANA_RUNTIME_MISSING_SENTINEL = "__SPANA_RT_MISSING__";

/**
 * Persistent in-page Spana DOM runtime installed ONCE per document via
 * `Page.addScriptToEvaluateOnNewDocument` (or lazily on first call).
 * Cuts per-action CDP `Runtime.evaluate` payload by ~100× (~8 KB → ~70 bytes)
 * and lets V8 TurboFan JIT-compile the selector & actionability helpers once.
 */
function compactInjectedScript(source: string): string {
  const bunObj: unknown = Reflect.get(globalThis, "Bun");
  if (bunObj && typeof bunObj === "object") {
    const TranspilerCtor: unknown = Reflect.get(bunObj, "Transpiler");
    if (typeof TranspilerCtor === "function") {
      try {
        const transpiler: unknown = Reflect.construct(TranspilerCtor, [
          { loader: "js", minifyWhitespace: true },
        ]);
        if (transpiler && typeof transpiler === "object") {
          const transformSync: unknown = Reflect.get(transpiler, "transformSync");
          if (typeof transformSync === "function") {
            const out: unknown = Reflect.apply(transformSync, transpiler, [source]);
            if (typeof out === "string" && out.length > 0) return out;
          }
        }
      } catch {
        // Fallback to raw source if transpiler is unavailable or fails
      }
    }
  }
  return source;
}

declare const __SPANA_RUNTIME_MIN__: string | undefined;

/** The build puts in a minified copy, because the browser parses this script on every page load. */
export const SPANA_INJECTED_RUNTIME_SCRIPT =
  typeof __SPANA_RUNTIME_MIN__ === "string"
    ? __SPANA_RUNTIME_MIN__
    : compactInjectedScript(`(function() {
  if (typeof window === "undefined") return true;
  if (typeof location === "undefined" || location.href !== "about:blank") {
    ${SPANA_WASM_HOOK_SCRIPT}
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.storage &&
        typeof navigator.storage.getDirectory === "function" &&
        !navigator.storage.__spanaOpfsHooked
      ) {
        var origGetDirectory = navigator.storage.getDirectory;
        navigator.storage.getDirectory = function() {
          window.__spanaOpfsUsed = true;
          return origGetDirectory.apply(this, arguments);
        };
        navigator.storage.__spanaOpfsHooked = true;
      }
    } catch (e) {}
    try {
      if (
        typeof window.requestAnimationFrame === "function" &&
        !window.__spanaRafHooked
      ) {
        var __origRaf = window.requestAnimationFrame.bind(window);
        var __origCancelRaf = typeof window.cancelAnimationFrame === "function"
          ? window.cancelAnimationFrame.bind(window)
          : null;
        var __rafPending = new Set();
        // app.clock may have run first: then __origRaf is its fake one, and this is already native.
        if (!window.__spanaOrigRaf) window.__spanaOrigRaf = __origRaf;
        window.__spanaPendingRafs = 0;
        window.requestAnimationFrame = function(cb) {
          if (typeof cb !== "function") return __origRaf(cb);
          var id = __origRaf(function(ts) {
            if (__rafPending.delete(id)) {
              window.__spanaPendingRafs = __rafPending.size;
            }
            return cb(ts);
          });
          __rafPending.add(id);
          window.__spanaPendingRafs = __rafPending.size;
          return id;
        };
        if (__origCancelRaf) {
          window.cancelAnimationFrame = function(id) {
            if (__rafPending.delete(id)) {
              window.__spanaPendingRafs = __rafPending.size;
            }
            return __origCancelRaf(id);
          };
        }
        window.__spanaRafHooked = true;
      }
    } catch (e) {}
  }
  if (window.__spanaRt) return true;
  ${SHARED_DOM_TRAVERSAL_HELPERS}

  function query(sel) {
    return findAcrossRoots(sel).map(toMatch);
  }

  function scrollIntoView(sel) {
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    var hit = hits[hits.length - 1];
    if (typeof hit.el.scrollIntoView === "function") {
      try { hit.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); }
      catch (e) { try { hit.el.scrollIntoView(true); } catch (e2) {} }
    }
    return toMatch(hit);
  }

  function tap(sel) {
    var hits = findAcrossRoots(sel, "strict");
    var usable = [];
    for (var i = 0; i < hits.length; i++) {
      if (isHitVisible(hits[i]) && isHitEnabled(hits[i])) usable.push(hits[i]);
    }
    if (usable.length === 0) return false;
    var hit = usable[pickActionIndex(usable, function(h) { return h.el; })];
    var el = hit.el;
    if (typeof el.scrollIntoView === "function") {
      try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
    }
    if (!el.isConnected) return false;
    var postMatch = toMatch(hit);
    if (!postMatch.visible || !postMatch.enabled) return false;
    var rect = el.getBoundingClientRect();
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + rect.height / 2;
    var init = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
    try { el.dispatchEvent(new PointerEvent("pointerdown", init)); } catch (e) {}
    try { el.dispatchEvent(new MouseEvent("mousedown", init)); } catch (e) {}
    if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
    try { el.dispatchEvent(new PointerEvent("pointerup", init)); } catch (e) {}
    try { el.dispatchEvent(new MouseEvent("mouseup", init)); } catch (e) {}
    if (typeof el.click === "function") { el.click(); }
    else { el.dispatchEvent(new MouseEvent("click", init)); }
    return true;
  }

  function waitForSelector(sel, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    var forAction = Boolean(opts.forAction);
    var force = Boolean(opts.force);
    var failFastWhenIdle = Boolean(opts.failFastWhenIdle);
    var idleQuietMs = Math.max(50, Math.round(opts.idleQuietMs != null ? opts.idleQuietMs : 250));
    var reqStableFrames = force ? 0 : (opts.stableFrames !== undefined ? (opts.stableFrames < 0 ? -1 : Math.round(opts.stableFrames)) : (forAction ? -1 : 0));
    var checkHitTest = force ? false : (opts.checkHitTest !== undefined ? Boolean(opts.checkHitTest) : forAction);
    var waitForAppReady = opts.waitForAppReady !== undefined ? Boolean(opts.waitForAppReady) : true;
    var armTapGuard = Boolean(opts.armTapGuard && forAction && !force);
    var tapGuardToken = Number(opts.tapGuardToken) || 0;
    var allowHidden = Boolean(!forAction && opts.includeHidden);
    if (failFastWhenIdle && !opts.hostTracksNetwork) ensureNetworkTracker();
    var instantAnim = Boolean(typeof document !== "undefined" && document.getElementById && document.getElementById("__spana_instant_anim"));
    var explicitStableFrames = (instantAnim || force) ? 0 : reqStableFrames;

    function armTapGuardOnEl(el) {
      if (!armTapGuard || !el || el.nodeType !== 1) return;
      try {
        var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        var doc = el.ownerDocument || document;
        if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
        window.__spanaTapMissed = false;
        var matchTarget = function(t) {
          return isSameOrDescendant(el, t);
        };
        var cleanup = function() {
          win.removeEventListener("pointerdown", onEvt, true);
          win.removeEventListener("mousedown", onEvt, true);
          win.removeEventListener("mousedown", onPressDone, false);
          win.removeEventListener("pointerdown", onPressStart, true);
          win.removeEventListener("mousedown", onPressStart, true);
          win.removeEventListener("pointerup", onReleaseStart, true);
          win.removeEventListener("mouseup", onReleaseStart, true);
          if (removalObserver) removalObserver.disconnect();
          win.removeEventListener("mouseup", onMouseUp, true);
          win.removeEventListener("click", onEvt, true);
          if (window.__spanaTapGuardCleanup === cleanup) delete window.__spanaTapGuardCleanup;
        };
        // Bubble phase on the window: runs after the page's own press handlers. Still attached
        // then means the press did not replace the target (2.38 replica rule). A page handler that
        // stops propagation hides this listener, so a MutationObserver (which the page cannot stop)
        // also records whether the target went away during the press or later (0.26).
        var attachedAfterPress = null;
        var onPressDone = function(e) {
          if (e.isTrusted) attachedAfterPress = el.isConnected;
        };
        var pressing = false;
        var removedDuringPress = null;
        var removalObserver = null;
        try {
          removalObserver = new MutationObserver(function() {
            if (removedDuringPress === null && !el.isConnected) removedDuringPress = pressing;
          });
          removalObserver.observe(doc, { childList: true, subtree: true });
          var elRoot = el.getRootNode ? el.getRootNode() : doc;
          if (elRoot && elRoot !== doc && elRoot.nodeType === 11) removalObserver.observe(elRoot, { childList: true, subtree: true });
        } catch (moErr) {}
        var onPressStart = function(e) {
          if (!e.isTrusted || pressing) return;
          pressing = true;
          // The press is over when its task is: the next task, or the release, whichever comes first.
          spanaNative().setTimeout(function() { pressing = false; }, 0);
        };
        var onReleaseStart = function(e) {
          if (e.isTrusted) pressing = false;
        };
        var onMouseUp = function(e) {
          if (!e.isTrusted) return;
          // Content inserted between press and release moves the target away from the point: the
          // click then goes to a common ancestor. Flag it and keep listening to stop that click
          // (2.38). A target that went away, or is covered by what the press opened, is not a miss.
          if (el.isConnected && !window.__spanaTapMissed && !matchTarget(e.target)) {
            var ur = el.getBoundingClientRect();
            if (e.clientX < ur.left || e.clientX > ur.right || e.clientY < ur.top || e.clientY > ur.bottom) {
              e.stopImmediatePropagation();
              e.preventDefault();
              window.__spanaTapMissed = true;
            }
          } else if (!el.isConnected && (removedDuringPress === false || (removedDuringPress === null && attachedAfterPress === true)) && !window.__spanaTapMissed) {
            // Detached at release: removed by the press itself is an activation, but replaced by a
            // re-render (a keyed list inserting above it) is not: then a replica (same selector, tag and
            // text) exists, and the click reaches neither node (2.38).
            var replaced = false;
            try {
              var now = findAcrossRoots(sel);
              for (var ri = 0; ri < now.length && !replaced; ri++) {
                var cand = now[ri].el;
                if (cand && cand !== el && cand.tagName === el.tagName && (cand.textContent || "").trim() === (el.textContent || "").trim()) replaced = true;
              }
            } catch (re) {}
            if (replaced) {
              e.stopImmediatePropagation();
              e.preventDefault();
              window.__spanaTapMissed = true;
            }
          }
          if (window.__spanaTapMissed) return;
          Promise.resolve().then(cleanup);
          reportLanded();
        };
        // The host's binding (CDP only) hears a tap that landed as soon as it lands, instead of
        // asking afterwards. Without it the host still asks, so a missing call only costs time.
        // A task later, so the click's default action already ran: a navigation it started is
        // reported to the host before this is.
        var sendLanded = function() {
          try { if (typeof window.__spanaTapLanded === "function") window.__spanaTapLanded(String(tapGuardToken)); } catch (re) {}
        };
        var reportLanded = function() {
          spanaNative().setTimeout(sendLanded, 0);
        };
        var onEvt = function(e) {
          if (!e.isTrusted) return;
          if (!matchTarget(e.target)) {
            var hit = deepElementFromPoint(doc, e.clientX, e.clientY) || e.target;
            if (!matchTarget(hit)) {
              e.stopImmediatePropagation();
              e.preventDefault();
              window.__spanaTapMissed = true;
              if (e.type === "click") cleanup();
              return;
            }
          }
          if (e.type === "click") {
            cleanup();
            if (!window.__spanaTapMissed) Promise.resolve().then(sendLanded);
          }
        };
        win.addEventListener("pointerdown", onEvt, true);
        win.addEventListener("mousedown", onEvt, true);
        win.addEventListener("mousedown", onPressDone, false);
        win.addEventListener("pointerdown", onPressStart, true);
        win.addEventListener("mousedown", onPressStart, true);
        win.addEventListener("pointerup", onReleaseStart, true);
        win.addEventListener("mouseup", onReleaseStart, true);
        win.addEventListener("mouseup", onMouseUp, true);
        win.addEventListener("click", onEvt, true);
        window.__spanaTapGuardCleanup = cleanup;
      } catch (e) {}
    }

    function recordActionFailure(reason) {
      if (!forAction) return;
      try { window.__spanaLastActionDiag = reason; } catch (e) {}
    }

    function findCandidates() {
      if (waitForAppReady && !isAppReady()) { recordActionFailure("waiting for app ready (__SPANA_APP_READY__)"); return null; }
      if (forAction && !force && hasActiveViewTransition()) { recordActionFailure("active CSS view transition in progress"); return null; }
      var rawHits = findAcrossRoots(sel, "strict");
      if (rawHits.length === 0) {
        recordActionFailure(scrolledToUnobscure ? "element went away after spana scrolled to unobscure it (a popover or menu that closes on scroll?)" : null);
        return null;
      }
      var ready = [];
      var lastFail = null;
      for (var i = 0; i < rawHits.length; i++) {
        var h = rawHits[i];
        // An action builds the full match once, for the element it picks.
        var m = forAction ? { visible: isHitVisible(h), enabled: isHitEnabled(h) } : toMatch(h);
        if (!allowHidden && !m.visible) { lastFail = getVisibilityFailureReason(h.el, h.el && h.el.getBoundingClientRect ? h.el.getBoundingClientRect() : null) || "not visible"; continue; }
        if (forAction && !force && !m.enabled) { lastFail = "element is disabled"; continue; }
        ready.push({ hit: h, match: m });
      }
      if (ready.length === 0) recordActionFailure(lastFail);
      return ready.length > 0 ? ready : null;
    }

    // An in-viewport target whose hit test is blocked is scrolled only once it stayed blocked for
    // a few frames: a scroll can close a popover that closes on scroll (1.18).
    var blockedInViewportSince = 0;
    var scrolledToUnobscure = false;
    function checkActionableNow() {
      var ready = findCandidates();
      if (!ready) return null;
      if (!forAction) return ready.map(function(r) { return r.match; });
      var target = ready.length > 1 ? ready[pickActionIndex(ready, function(r) { return r.hit.el; })] : ready[0];
      var alreadyInViewport = isFullyInViewport(target.hit);
      var didScroll = alreadyInViewport ? false : ensureInViewport(target.hit);
      if (!force && checkHitTest && !isHitTestClear(target.hit)) {
        var nowMs = spanaNative().Date.now();
        if (alreadyInViewport && !blockedInViewportSince) blockedInViewportSince = nowMs;
        if (!alreadyInViewport || (nowMs - blockedInViewportSince >= 150 && canScrollToUnobscure(target.hit))) {
          scrolledToUnobscure = true;
          if (scrollToUnobscure(target.hit)) {
            didScroll = true;
          }
          if (!target.hit.el.isConnected) { recordActionFailure("element detached from DOM after spana scrolled to unobscure it"); return null; }
        }
        if (!isHitTestClear(target.hit)) {
          var blocker = getHitTestBlocker(target.hit);
          recordActionFailure(blocker ? ("hit-test blocked by " + blocker) : "hit-test failed (element not receiving pointer events at click point)");
          return null;
        }
      }
      var updated = toMatch(target.hit);
      if (!updated.visible) { recordActionFailure("element became hidden after scroll"); return null; }
      if (!force && !updated.enabled) { recordActionFailure("element became disabled"); return null; }
      recordActionFailure(null);
      return { hits: ready, target: target, match: updated, didScroll: didScroll };
    }

    function neededStableFrames(candidate) {
      if (force || !forAction || typeof requestAnimationFrame !== "function") return 0;
      if (explicitStableFrames >= 0) return explicitStableFrames;
      if (hasActiveAnimation(candidate.target.hit.el)) return 2;
      if (typeof window !== "undefined" && window.__spanaPendingRafs > 0) return 2;
      if (candidate.didScroll) return 1;
      return 0;
    }

    var imm = checkActionableNow();
    if (imm) {
      if (!forAction) return imm;
      if (neededStableFrames(imm) <= 0) {
        armTapGuardOnEl(imm.target.hit.el);
        return [imm.match];
      }
    }

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var idleTimer = null;
      var rafId = null;
      var checkingStability = false;

      function finish(result) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        if (idleTimer) spanaNative().clearTimeout(idleTimer);
        if (rafId !== null && typeof cancelAnimationFrame === "function") {
          try { cancelAnimationFrame(rafId); } catch (e) {}
        }
        resolve(result);
      }

      function armIdleTimer() {
        if (!failFastWhenIdle) return;
        if (idleTimer) spanaNative().clearTimeout(idleTimer);
        idleTimer = spanaNative().setTimeout(function() {
          var rootEl = document.body || document.documentElement;
          if (
            document.readyState === "complete" &&
            (!waitForAppReady || isAppReady()) &&
            !hasActiveAnimation(rootEl) &&
            !hasInflightNetwork(idleQuietMs)
          ) {
            var hit = checkActionableNow();
            if (hit && forAction) armTapGuardOnEl(hit.target.hit.el);
            finish(hit ? (forAction ? [hit.match] : hit) : []);
          } else {
            armIdleTimer();
          }
        }, idleQuietMs);
      }

      function verifyStability(candidate) {
        if (done || checkingStability) return;
        var framesToWait = neededStableFrames(candidate);
        if (!forAction || framesToWait <= 0 || typeof requestAnimationFrame !== "function") {
          if (forAction) armTapGuardOnEl(candidate.target.hit.el);
          finish(forAction ? [candidate.match] : candidate);
          return;
        }
        checkingStability = true;
        var el = candidate.target.hit.el;
        var lastRect = candidate.match.rect;
        var remainingFrames = framesToWait;

        function step() {
          if (done) return;
          if (!el.isConnected) { checkingStability = false; scheduleAttempt(); return; }
          if (checkHitTest && !isHitTestClear(candidate.target.hit)) { checkingStability = false; scheduleAttempt(); return; }
          var cur = toMatch(candidate.target.hit);
          if (!cur.visible || !cur.enabled) { checkingStability = false; scheduleAttempt(); return; }
          var dx = Math.abs(cur.rect.x - lastRect.x);
          var dy = Math.abs(cur.rect.y - lastRect.y);
          var dw = Math.abs(cur.rect.width - lastRect.width);
          var dh = Math.abs(cur.rect.height - lastRect.height);
          if (dx <= 1 && dy <= 1 && dw <= 1 && dh <= 1) {
            remainingFrames -= 1;
            if (remainingFrames <= 0) { armTapGuardOnEl(el); finish([cur]); return; }
          } else {
            recordActionFailure("element bounding box unstable (still moving)");
            remainingFrames = framesToWait;
            lastRect = cur.rect;
          }
          var __schedRaf = (typeof window !== "undefined" && window.__spanaOrigRaf) || requestAnimationFrame;
          rafId = __schedRaf(step);
        }
        var __initRaf = (typeof window !== "undefined" && window.__spanaOrigRaf) || requestAnimationFrame;
        rafId = __initRaf(step);
      }

      function attempt() {
        if (done || checkingStability) return;
        var hit = checkActionableNow();
        if (hit) {
          if (forAction) verifyStability(hit);
          else finish(hit);
          return;
        }
      }

      var scheduled = false;
      function scheduleAttempt() {
        if (done || checkingStability) return;
        armIdleTimer();
        if (scheduled) return;
        scheduled = true;
        Promise.resolve().then(function() { scheduled = false; attempt(); });
      }

      timeoutTimer = spanaNative().setTimeout(function() {
        var finalHit = checkActionableNow();
        if (finalHit && forAction) armTapGuardOnEl(finalHit.target.hit.el);
        finish(finalHit ? (forAction ? [finalHit.match] : finalHit) : []);
      }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(attempt, forAction ? 40 : 120);
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(scheduleAttempt);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
      armIdleTimer();
      attempt();
    });
  }

  function waitForHidden(sel, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    function isHiddenNow() {
      var hits = findAcrossRoots(sel, false);
      for (var i = 0; i < hits.length; i++) {
        if (isHitVisible(hits[i])) return false;
      }
      return true;
    }
    if (isHiddenNow()) return true;
    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      function finish(val) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        resolve(val);
      }
      function onChange() { if (isHiddenNow()) finish(true); }
      timeoutTimer = spanaNative().setTimeout(function() { finish(isHiddenNow()); }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(onChange, 120);
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
    });
  }

  function waitForMatch(sel, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    var kind = opts.kind;
    var expected = opts.expected !== undefined ? opts.expected : null;
    var expectedCount = opts.expectedCount !== undefined ? opts.expectedCount : null;
    var viewportRatio = opts.viewportRatio || 0;
    var attributeName = opts.attributeName !== undefined ? opts.attributeName : null;
    var cssProperty = opts.cssProperty !== undefined ? opts.cssProperty : null;
    var patternSource = opts.patternSource !== undefined ? opts.patternSource : null;
    var patternFlags = opts.patternFlags || "";
    var negate = Boolean(opts.negate);
    var visibleOnly = Boolean(opts.visibleOnly);
    var ignoreCase = Boolean(opts.ignoreCase);
    var propertyName = opts.propertyName !== undefined ? opts.propertyName : null;
    var expectedValue = opts.expectedValue !== undefined ? opts.expectedValue : null;
    var lastActual = undefined;
    var regex = patternSource !== null ? new RegExp(patternSource, patternFlags) : null;
    var allowHidden = kind === "text" || kind === "containsText" || kind === "matchesText" || kind === "value" || kind === "attribute" || kind === "attached" || kind === "jsProperty";

    // Every kind but the exact and partial text checks and "enabled", the common ones.
    function checkOtherKind(h, m) {
      var matched = false;
      var actualVal = undefined;
      if (kind === "matchesText") {
        var rawRe2 = m.textContent !== undefined ? m.textContent : (m.text || "");
        var actualRe = normWs(rawRe2);
        actualVal = actualRe;
        matched = Boolean(regex && (regex.test(rawRe2) || regex.test(actualRe)));
      } else if (kind === "value") {
        var val = m.value !== undefined ? m.value : "";
        actualVal = val;
        matched = regex ? regex.test(val) : (val === expected);
      } else if (kind === "attribute" && attributeName !== null) {
        var attrVal = m.attributes ? m.attributes[attributeName] : undefined;
        actualVal = attrVal;
        matched = regex
          ? (attrVal !== undefined && regex.test(attrVal))
          : (expected === null ? attrVal !== undefined : attrVal === expected);
      } else if (kind === "accessibilityLabel") {
        var lbl = m.accessibilityLabel;
        actualVal = lbl;
        matched = expected === null ? (lbl !== undefined && lbl.length > 0) : lbl === expected;
      } else if (kind === "accessibleName") {
        var accName = normWs(m.accessibleName || m.accessibilityLabel || m.text || "");
        actualVal = accName;
        matched = regex ? (regex.test(m.accessibleName || m.accessibilityLabel || m.text || "") || regex.test(accName)) : (expected === null ? accName.length > 0 : accName === normWs(expected));
      } else if (kind === "accessibleDescription") {
        var accDesc = normWs(m.accessibleDescription || "");
        actualVal = accDesc;
        matched = regex ? (regex.test(m.accessibleDescription || "") || regex.test(accDesc)) : (expected === null ? accDesc.length > 0 : accDesc === normWs(expected));
      } else if (kind === "focused") {
        actualVal = m.focused ? "focused" : "not focused";
        matched = Boolean(m.focused);
      } else if (kind === "checked") {
        actualVal = m.checked ? "checked" : "unchecked";
        matched = Boolean(m.checked);
      } else if (kind === "role") {
        var elRole2 = m.role || getImplicitRole(h.el) || "generic";
        actualVal = elRole2;
        matched = expected !== null && elRole2.toLowerCase() === String(expected).toLowerCase();
      } else if (kind === "editable") {
        actualVal = m.editable ? "editable" : "not editable";
        matched = Boolean(m.editable);
      } else if (kind === "empty") {
        actualVal = m.empty ? "empty" : (m.value || m.textContent || "non-empty");
        matched = Boolean(m.empty);
      } else if (kind === "inViewport") {
        var vpW = window.innerWidth || document.documentElement.clientWidth || 0;
        var vpH = window.innerHeight || document.documentElement.clientHeight || 0;
        var r = m.rect;
        var visW = Math.min(r.x + r.width, vpW) - Math.max(r.x, 0);
        var visH = Math.min(r.y + r.height, vpH) - Math.max(r.y, 0);
        var vpShare = r.width > 0 && r.height > 0 && visW > 0 && visH > 0 ? (visW * visH) / (r.width * r.height) : 0;
        var inVp = viewportRatio > 0 ? vpShare > viewportRatio - 1e-9 : vpShare > 0;
        actualVal = vpShare > 0 ? (Math.round(vpShare * 100) + "% in viewport") : "outside viewport";
        matched = inVp;
      } else if (kind === "jsProperty" && propertyName !== null) {
        var propNode = h.el;
        var rawProp = propNode ? propNode[propertyName] : undefined;
        actualVal = typeof rawProp === "string" ? rawProp : JSON.stringify(rawProp);
        matched = JSON.stringify(rawProp) === JSON.stringify(expectedValue);
      } else if (kind === "class") {
        var cls = m.className || "";
        actualVal = cls;
        if (regex) {
          matched = regex.test(cls);
        } else if (expected !== null) {
          var tokens = cls.trim().split(/\\s+/).filter(Boolean);
          var expectedTokens = String(expected).trim().split(/\\s+/).filter(Boolean);
          matched = expectedTokens.length > 0 && expectedTokens.every(function(tok) { return tokens.indexOf(tok) !== -1; });
        }
      } else if (kind === "css" && cssProperty !== null) {
        var elNode = h.el;
        var winObj = (elNode.ownerDocument && elNode.ownerDocument.defaultView) || window;
        var cssVal = winObj && winObj.getComputedStyle ? winObj.getComputedStyle(elNode).getPropertyValue(cssProperty).trim() : "";
        actualVal = cssVal;
        matched = regex ? regex.test(cssVal) : (expected !== null && cssVal === String(expected).trim());
      }
      return { matched: matched, actual: actualVal };
    }
    function evaluateMatch() {
      if (kind === "url") {
        var href = typeof window !== "undefined" && window.location ? String(window.location.href || "") : "";
        lastActual = href;
        var urlOk = regex
          ? regex.test(href)
          : (expected !== null && (href === expected || href.indexOf(String(expected)) !== -1));
        if (negate ? !urlOk : urlOk) return { matched: true, actual: href };
        return null;
      }
      if (kind === "title") {
        var docTitle = String(typeof document !== "undefined" ? (document.title || "") : "");
        lastActual = docTitle;
        var titleOk = regex ? regex.test(docTitle) : (expected !== null && docTitle === String(expected));
        if (negate ? !titleOk : titleOk) return { matched: true, actual: docTitle };
        return null;
      }

      var pvMode = (kind === "attached" || (kind === "count" && !visibleOnly)) ? false : (visibleOnly ? "strict" : "prefer");
      var hits = findAcrossRoots(sel, pvMode);

      if (kind === "count") {
        var matchedCount = 0;
        if (visibleOnly) {
          for (var ci = 0; ci < hits.length; ci++) {
            if (isHitVisible(hits[ci])) matchedCount++;
          }
        } else {
          matchedCount = hits.length;
        }
        lastActual = String(matchedCount);
        var countOk = expectedCount !== null && matchedCount === expectedCount;
        if (negate ? !countOk : countOk) {
          return { matched: true, actual: String(matchedCount) };
        }
        return null;
      }
      if (kind === "attached") {
        var isAttached = hits.length > 0;
        lastActual = isAttached ? "attached" : "detached";
        if (negate ? !isAttached : isAttached) return { matched: true, actual: lastActual };
        return null;
      }

      var anyVisible2 = false;
      var hiddenFallback2 = [];
      var checkMatch2 = function(h, m) {
        var matched = false;
        var actualVal = undefined;
        if (kind === "text") {
          var normTxt = normWs(m.textContent !== undefined ? m.textContent : (m.text || ""));
          actualVal = normTxt;
          matched = normTxt === (expected !== null ? normWs(expected) : expected);
        } else if (kind === "containsText") {
          var actual = normWs(m.textContent !== undefined ? m.textContent : (m.text || ""));
          actualVal = actual;
          var needle = expected !== null ? normWs(expected) : "";
          matched = expected !== null && (ignoreCase
            ? actual.toLowerCase().indexOf(needle.toLowerCase()) !== -1
            : actual.indexOf(needle) !== -1);
        } else if (kind === "enabled") {
          matched = m.enabled !== false;
          actualVal = matched ? "enabled" : "disabled";
        } else {
          var other = checkOtherKind(h, m);
          matched = other.matched;
          actualVal = other.actual;
        }
        lastActual = actualVal;
        if (negate ? !matched : matched) return { matched: true, actual: actualVal };
        return null;
      };
      for (var i = hits.length - 1; i >= 0; i--) {
        var m = toMatchFor(hits[i], kind);
        if (!allowHidden && !m.visible) {
          if (kind === "enabled" || kind === "checked") hiddenFallback2.push({ h: hits[i], m: m });
          continue;
        }
        if (m.visible) anyVisible2 = true;
        var resHit2 = checkMatch2(hits[i], m);
        if (resHit2) return resHit2;
      }
      if (!anyVisible2 && hiddenFallback2.length > 0) {
        for (var hi2 = 0; hi2 < hiddenFallback2.length; hi2++) {
          var hRes2 = checkMatch2(hiddenFallback2[hi2].h, hiddenFallback2[hi2].m);
          if (hRes2) return hRes2;
        }
      }
      return null;
    }

    var immediate = evaluateMatch();
    if (immediate) return immediate;

    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var scheduled = false;
      function finish(res) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        if (typeof document !== "undefined") {
          document.removeEventListener("input", onChange, true);
          document.removeEventListener("change", onChange, true);
          document.removeEventListener("focusin", onChange, true);
          document.removeEventListener("focusout", onChange, true);
        }
        if (typeof window !== "undefined") {
          window.removeEventListener("popstate", onChange);
          window.removeEventListener("hashchange", onChange);
        }
        resolve(res);
      }
      function onChange() {
        if (done || scheduled) return;
        scheduled = true;
        Promise.resolve().then(function() {
          scheduled = false;
          if (done) return;
          var res = evaluateMatch();
          if (res) finish(res);
        });
      }
      timeoutTimer = spanaNative().setTimeout(function() {
        var finalRes = evaluateMatch();
        finish(finalRes || { matched: false, actual: lastActual });
      }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(onChange, kind === "url" ? 50 : 120);
      if (typeof document !== "undefined") {
        document.addEventListener("input", onChange, true);
        document.addEventListener("change", onChange, true);
        document.addEventListener("focusin", onChange, true);
        document.addEventListener("focusout", onChange, true);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("popstate", onChange);
        window.addEventListener("hashchange", onChange);
      }
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
    });
  }

  function fill(sel, val, opts) {
    opts = opts || {};
    var timeoutMs = Math.max(10, Math.round(opts.timeoutMs != null ? opts.timeoutMs : 5000));
    var checkHitTest = opts.checkHitTest !== undefined ? Boolean(opts.checkHitTest) : false;
    var verifyDelayMs = opts.verifyDelayMs !== undefined ? Math.max(0, Math.round(opts.verifyDelayMs)) : -1;
    function writeValue(el) {
      if (el.isContentEditable) return null;
      if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
      var tag = el.tagName;
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      if (tag === "INPUT" || tag === "TEXTAREA") {
        var proto = tag === "TEXTAREA"
          ? (win.HTMLTextAreaElement && win.HTMLTextAreaElement.prototype)
          : (win.HTMLInputElement && win.HTMLInputElement.prototype);
        var desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
        if (desc && typeof desc.set === "function") {
          try { desc.set.call(el, val); } catch (e) { el.value = val; }
        }
        else el.value = val;
        if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
          try { el._valueTracker.setValue(val === "" ? " " : ""); } catch (e) {}
        }
      } else if (tag === "SELECT") {
        el.value = val;
      } else {
        el.value = val;
      }
      var asyncScheduled = false;
      var macrotaskScheduled = Boolean(el._valueTracker);
      var spyTimers = verifyDelayMs < 0 && win;
      var origSetTimeout = spyTimers ? win.setTimeout : null;
      var origRaf = spyTimers ? win.requestAnimationFrame : null;
      var mpProto = spyTimers && typeof MessagePort === "function" ? MessagePort.prototype : null;
      var origPostMessage = mpProto && typeof mpProto.postMessage === "function" ? mpProto.postMessage : null;
      if (spyTimers && typeof origSetTimeout === "function") {
        try {
          win.setTimeout = function(fn, delay) {
            var d = Number(delay);
            if (!isFinite(d) || d <= 50) asyncScheduled = true;
            return origSetTimeout.apply(this, arguments);
          };
        } catch (e) { origSetTimeout = null; }
      }
      if (spyTimers && typeof origRaf === "function") {
        try {
          win.requestAnimationFrame = function() {
            asyncScheduled = true;
            return origRaf.apply(this, arguments);
          };
        } catch (e) { origRaf = null; }
      }
      if (origPostMessage && mpProto) {
        try {
          mpProto.postMessage = function() {
            macrotaskScheduled = true;
            return origPostMessage.apply(this, arguments);
          };
        } catch (e) { origPostMessage = null; }
      }
      try {
        try { el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: val, inputType: "insertText" })); }
        catch (e) { el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true })); }
        el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      } finally {
        if (origSetTimeout) { try { win.setTimeout = origSetTimeout; } catch (e) {} }
        if (origRaf) { try { win.requestAnimationFrame = origRaf; } catch (e) {} }
        if (origPostMessage && mpProto) { try { mpProto.postMessage = origPostMessage; } catch (e) {} }
      }
      return { asyncScheduled: asyncScheduled, macrotaskScheduled: macrotaskScheduled };
    }
    function findEditableNow() {
      // Without a hit test, fill must still wait out a view transition: the input on screen is about
      // to be replaced (lingo's router), and a value written into it now is lost.
      if (!isAppReady() || isViewTransitionPending()) return null;
      var hits = findAcrossRoots(sel, "strict");
      for (var i = hits.length - 1; i >= 0; i--) {
        var h = hits[i];
        if (!isHitVisible(h) || !isHitEnabled(h)) continue;
        var alreadyInVp = isFullyInViewport(h);
        if (!alreadyInVp) ensureInViewport(h);
        if (checkHitTest && !isHitTestClear(h)) {
          if (!alreadyInVp || canScrollToUnobscure(h)) scrollToUnobscure(h);
          if (!h.el.isConnected || !isHitTestClear(h)) continue;
        }
        return h.el;
      }
      return null;
    }
    function verifyAndRetryFill(attemptsLeft, found) {
      var el = found || findEditableNow();
      if (!el || el.isContentEditable) return Promise.resolve(false);
      var writeInfo = writeValue(el);
      if (!writeInfo) return Promise.resolve(false);
      if (verifyDelayMs === 0) {
        var syncLatest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
        if (syncLatest && syncLatest.isConnected && String(syncLatest.value == null ? "" : syncLatest.value) === val) {
          return Promise.resolve(true);
        }
        return attemptsLeft > 1 ? verifyAndRetryFill(attemptsLeft - 1) : Promise.resolve(false);
      }
      var effectiveDelay = verifyDelayMs > 0 ? verifyDelayMs : (writeInfo.asyncScheduled ? ${DEFAULT_FILL_VERIFY_FALLBACK_MS} : 0);
      if (effectiveDelay <= 0) {
        return new Promise(function(resolve) {
          var check = function() {
            var latest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
            if (latest && latest.isConnected && String(latest.value == null ? "" : latest.value) === val) {
              resolve(true);
              return;
            }
            if (attemptsLeft > 1) {
              verifyAndRetryFill(attemptsLeft - 1).then(resolve);
            } else {
              resolve(false);
            }
          };
          // Yield one macrotask via MessageChannel when a controlled-input scheduler (e.g. React 18/19)
          // posted a message or attached _valueTracker; otherwise flush one microtask.
          if (writeInfo.macrotaskScheduled && typeof MessageChannel === "function") {
            var ch = new MessageChannel();
            ch.port1.onmessage = check;
            ch.port2.postMessage(0);
          } else if (writeInfo.macrotaskScheduled) {
            spanaNative().setTimeout(check, 0);
          } else {
            Promise.resolve().then(check);
          }
        });
      }
      return new Promise(function(resolve) {
        spanaNative().setTimeout(function() {
          var latest = (el && el.isConnected && String(el.value == null ? "" : el.value) === val) ? el : (findEditableNow() || el);
          if (latest && latest.isConnected && String(latest.value == null ? "" : latest.value) === val) {
            resolve(true);
            return;
          }
          if (attemptsLeft > 1) {
            verifyAndRetryFill(attemptsLeft - 1).then(resolve);
          } else {
            resolve(false);
          }
        }, effectiveDelay);
      });
    }
    var immEl = findEditableNow();
    if (immEl) {
      if (immEl.isContentEditable) return false;
      return verifyAndRetryFill(3, immEl);
    }
    return new Promise(function(resolve) {
      var done = false;
      var observer = null;
      var timeoutTimer = null;
      var fallbackInterval = null;
      var scheduled = false;
      var filling = false;
      function finish(ok) {
        if (done) return;
        done = true;
        if (observer) { try { observer.disconnect(); } catch (e) {} }
        if (timeoutTimer) spanaNative().clearTimeout(timeoutTimer);
        if (fallbackInterval) spanaNative().clearInterval(fallbackInterval);
        resolve(ok);
      }
      function onChange() {
        if (done || scheduled || filling) return;
        scheduled = true;
        Promise.resolve().then(function() {
          scheduled = false;
          if (done || filling) return;
          var target = findEditableNow();
          if (!target) return;
          if (target.isContentEditable) { finish(false); return; }
          filling = true;
          verifyAndRetryFill(3, target).then(function(ok) { finish(ok); });
        });
      }
      timeoutTimer = spanaNative().setTimeout(function() {
        if (filling) return;
        var target = findEditableNow();
        if (!target || target.isContentEditable) { finish(false); return; }
        filling = true;
        verifyAndRetryFill(2, target).then(function(ok) { finish(ok); });
      }, timeoutMs);
      fallbackInterval = spanaNative().setInterval(onChange, 40);
      if (typeof MutationObserver !== "undefined") {
        var root = document.documentElement || document.body || document;
        if (root) {
          observer = new MutationObserver(onChange);
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
    });
  }

  function checkTapGuard() {
    var m = Boolean(window.__spanaTapMissed);
    if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
    delete window.__spanaTapMissed;
    return m;
  }

  function focus(sel) {
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return false;
    var el = hits[hits.length - 1].el;
    if (typeof el.focus !== "function") return false;
    el.focus();
    return true;
  }

  async function runBatch(ops, defaultTimeoutMs) {
    var steps = [];
    var defT = Math.max(10, Math.round(defaultTimeoutMs != null ? defaultTimeoutMs : 5000));
    function failAt(idx, cmd, sel, started, msg) {
      var dur = Math.round((spanaNative().performance.now() - started) * 100) / 100;
      steps.push({ command: cmd, selector: sel, status: "failed", durationMs: dur, error: msg });
      return { ok: false, failedIndex: idx, error: msg, steps: steps };
    }
    function passAt(cmd, sel, started) {
      var dur = Math.round((spanaNative().performance.now() - started) * 100) / 100;
      steps.push({ command: cmd, selector: sel, status: "passed", durationMs: dur });
    }
    for (var i = 0; i < ops.length; i++) {
      var item = ops[i];
      var t = Math.max(10, Math.round(item.timeoutMs != null ? item.timeoutMs : defT));
      var started = spanaNative().performance.now();
      var kind = item.op;
      if (kind === "evaluate") {
        var evCmd = item.label || "evaluate";
        try {
          await (0, eval)("(" + item.expr + ")");
          passAt(evCmd, undefined, started);
        } catch (err) {
          return failAt(i, evCmd, undefined, started, String(err && err.message ? err.message : err));
        }
      } else if (kind === "tap") {
        var wTap = await waitForSelector(item.selector, {
          timeoutMs: t,
          forAction: true,
          checkHitTest: false,
          stableFrames: 0
        });
        if (!wTap || (Array.isArray(wTap) && wTap.length === 0)) {
          return failAt(i, "tap", item.selector, started, "tap target not found or not actionable");
        }
        var tapped = tap(item.selector);
        if (!tapped) {
          return failAt(i, "tap", item.selector, started, "tap dispatch failed");
        }
        passAt("tap", item.selector, started);
      } else if (kind === "fill") {
        var filled = await fill(item.selector, item.text, { timeoutMs: t, verifyDelayMs: 0 });
        if (!filled) {
          return failAt(i, "fill", item.selector, started, "fill failed or target not editable");
        }
        passAt("fill", item.selector, started);
      } else if (kind === "pressKey") {
        if (item.selector) focus(item.selector);
        var keyTarget = document.activeElement || document.body || document;
        var kInit = { key: item.key, bubbles: true, cancelable: true };
        keyTarget.dispatchEvent(new KeyboardEvent("keydown", kInit));
        keyTarget.dispatchEvent(new KeyboardEvent("keyup", kInit));
        passAt("pressKey(" + item.key + ")", item.selector, started);
      } else if (kind === "expectVisible") {
        var vis = await waitForSelector(item.selector, { timeoutMs: t, forAction: false });
        if (!vis || (Array.isArray(vis) && vis.length === 0)) {
          return failAt(i, "expect.toBeVisible", item.selector, started, "element not visible");
        }
        passAt("expect.toBeVisible", item.selector, started);
      } else if (kind === "expectHidden") {
        var hid = await waitForHidden(item.selector, { timeoutMs: t });
        if (!hid) {
          return failAt(i, "expect.toBeHidden", item.selector, started, "element still visible");
        }
        passAt("expect.toBeHidden", item.selector, started);
      } else if (kind === "expectText") {
        var isExact = Boolean(item.exact);
        var tCmd = isExact ? "expect.toHaveText" : "expect.toContainText";
        var tRes = await waitForMatch(item.selector, {
          kind: isExact ? "text" : "containsText",
          expected: item.text,
          timeoutMs: t
        });
        if (!tRes || !tRes.matched) {
          var actualTxt = tRes && tRes.actual !== undefined ? String(tRes.actual) : "";
          return failAt(i, tCmd, item.selector, started, "expected " + JSON.stringify(item.text) + " got " + JSON.stringify(actualTxt));
        }
        passAt(tCmd, item.selector, started);
      } else if (kind === "expectEnabled" || kind === "expectDisabled") {
        var wantDis = kind === "expectDisabled";
        var eCmd = wantDis ? "expect.toBeDisabled" : "expect.toBeEnabled";
        var eRes = await waitForMatch(item.selector, {
          kind: "enabled",
          negate: wantDis,
          timeoutMs: t
        });
        if (!eRes || !eRes.matched) {
          return failAt(i, eCmd, item.selector, started, wantDis ? "element remained enabled" : "element remained disabled");
        }
        passAt(eCmd, item.selector, started);
      } else if (kind === "expectValue") {
        var vRes = await waitForMatch(item.selector, {
          kind: "value",
          expected: item.value,
          timeoutMs: t
        });
        if (!vRes || !vRes.matched) {
          var actualV = vRes && vRes.actual !== undefined ? String(vRes.actual) : "";
          return failAt(i, "expect.toHaveValue", item.selector, started, "expected value " + JSON.stringify(item.value) + " got " + JSON.stringify(actualV));
        }
        passAt("expect.toHaveValue", item.selector, started);
      } else if (kind === "expectCount") {
        var cRes = await waitForMatch(item.selector, {
          kind: "count",
          expectedCount: item.count,
          timeoutMs: t
        });
        if (!cRes || !cRes.matched) {
          var actualC = cRes && cRes.actual !== undefined ? String(cRes.actual) : "";
          return failAt(i, "expect.toHaveCount", item.selector, started, "expected count " + String(item.count) + " got " + actualC);
        }
        passAt("expect.toHaveCount", item.selector, started);
      } else {
        return failAt(i, String(kind), undefined, started, "unsupported batch op: " + String(kind));
      }
    }
    return { ok: true, steps: steps };
  }

  window.__spanaRt = {
    query: query,
    focus: focus,
    scrollIntoView: scrollIntoView,
    tap: tap,
    waitForSelector: waitForSelector,
    waitForHidden: waitForHidden,
    waitForMatch: waitForMatch,
    fill: fill,
    checkTapGuard: checkTapGuard,
    runBatch: runBatch
  };
  return true;
})();`);

export type InjectedRuntimeMethod =
  | "query"
  | "focus"
  | "scrollIntoView"
  | "tap"
  | "waitForSelector"
  | "waitForHidden"
  | "waitForMatch"
  | "fill"
  | "runBatch";

export type SelectOptionInput =
  | string
  | string[]
  | { value?: string; label?: string; index?: number }
  | Array<{ value?: string; label?: string; index?: number }>;

/** Build an in-page script selecting `<option>`(s) on a `<select>` element by value, label, or index. */
export function buildDomSelectOptionScript(selector: Selector, option: SelectOptionInput): string {
  const serializedSel = JSON.stringify(serializeSelectorForDom(selector));
  const specs = (Array.isArray(option) ? option : [option]).map((item) =>
    typeof item === "string" ? { valueOrLabel: item } : item,
  );
  const serializedSpecs = JSON.stringify(specs);
  return `(function(sel, specs) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { ok: false, error: "Select element not found" };
    var el = null;
    for (var hi = 0; hi < hits.length; hi++) {
      if (hits[hi] && hits[hi].el && hits[hi].el.tagName === "SELECT") { el = hits[hi].el; break; }
    }
    if (!el) el = hits[0].el;
    if (!el || el.tagName !== "SELECT") return { ok: false, error: "Matched element is not a <select>" };
    var opts = Array.prototype.slice.call(el.options || []);
    var matchedIndices = [];
    for (var s = 0; s < specs.length; s++) {
      var sp = specs[s];
      var foundIdx = -1;
      if (typeof sp.index === "number") {
        if (sp.index >= 0 && sp.index < opts.length) foundIdx = sp.index;
      } else if (typeof sp.value === "string") {
        for (var i = 0; i < opts.length; i++) { if (opts[i].value === sp.value) { foundIdx = i; break; } }
      } else if (typeof sp.label === "string") {
        for (var j = 0; j < opts.length; j++) { if ((opts[j].label || opts[j].text || "").trim() === sp.label.trim()) { foundIdx = j; break; } }
      } else if (typeof sp.valueOrLabel === "string") {
        for (var k = 0; k < opts.length; k++) { if (opts[k].value === sp.valueOrLabel) { foundIdx = k; break; } }
        if (foundIdx === -1) {
          for (var m = 0; m < opts.length; m++) { if ((opts[m].label || opts[m].text || "").trim() === sp.valueOrLabel.trim()) { foundIdx = m; break; } }
        }
      }
      if (foundIdx === -1) return { ok: false, error: "Option not found: " + JSON.stringify(sp) };
      matchedIndices.push(foundIdx);
    }
    if (el.multiple) {
      for (var n = 0; n < opts.length; n++) opts[n].selected = matchedIndices.indexOf(n) !== -1;
    } else if (matchedIndices.length > 0) {
      el.selectedIndex = matchedIndices[0];
    }
    el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    var selected = [];
    for (var p = 0; p < opts.length; p++) { if (opts[p].selected) selected.push(opts[p].value); }
    return { ok: true, selected: selected };
  })(${serializedSel}, ${serializedSpecs})`;
}

/** Build an in-page script that focuses the matched element cleanly. */
export function buildDomFocusScript(selector: Selector): string {
  const serializedSel = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return false;
    var el = hits[hits.length - 1].el;
    if (typeof el.focus === "function") { el.focus(); return true; }
    return false;
  })(${serializedSel})`;
}

/**
 * Playwright's fill for a `[contenteditable]` target: no pointer action and no hit test. The last
 * visible, enabled match is scrolled into view, focused and its contents selected, so the caller's
 * insertText replaces them. Returns "selected", "not-editable" (an input or other element: use the
 * caller's other paths) or "none" (no visible, enabled match yet).
 */
export function buildDomSelectEditableContentsScript(selector: Selector): string {
  const serializedSel = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    if (!isAppReady()) return "none";
    var hits = findAcrossRoots(sel, "strict");
    for (var i = hits.length - 1; i >= 0; i--) {
      var h = hits[i];
      if (!isHitVisible(h) || !isHitEnabled(h)) continue;
      var el = h.el;
      if (!el.isContentEditable) return "not-editable";
      if (!isFullyInViewport(h)) ensureInViewport(h);
      if (typeof el.focus === "function") { try { el.focus(); } catch (e) {} }
      var doc = el.ownerDocument || document;
      var win = doc.defaultView || window;
      var range = doc.createRange();
      range.selectNodeContents(el);
      var selection = win.getSelection();
      if (!selection) return "not-editable";
      selection.removeAllRanges();
      selection.addRange(range);
      return "selected";
    }
    return "none";
  })(${serializedSel})`;
}

/** Build an in-page script that arms the moving-target tap guard directly on the matched selector element. */
export function buildDomArmTapGuardBySelectorScript(selector: Selector): string {
  const script = buildDomArmTapGuardInDocumentScript(selector);
  const framed = typeof selector === "object" && "frame" in selector && Boolean(selector.frame);
  return framed ? `(${script}) || ${FRAME_TAP_MISS_GUARD_SCRIPT}` : script;
}

/**
 * The target of a framed tap is in a cross-origin frame the page cannot reach. A trusted press in
 * the top document then means the click never went into the frame: the browser's hit test still
 * had the frame at its old place after a scroll (1.32). Stop it and flag a miss so the tap retries.
 */
const FRAME_TAP_MISS_GUARD_SCRIPT = `(function() {
  if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
  window.__spanaTapMissed = false;
  var types = ["pointerdown", "mousedown", "mouseup", "click"];
  var cleanup = function() {
    for (var i = 0; i < types.length; i++) window.removeEventListener(types[i], onEvt, true);
    if (window.__spanaTapGuardCleanup === cleanup) delete window.__spanaTapGuardCleanup;
  };
  var onEvt = function(e) {
    if (!e.isTrusted) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    window.__spanaTapMissed = true;
    if (e.type === "click") cleanup();
  };
  for (var i = 0; i < types.length; i++) window.addEventListener(types[i], onEvt, true);
  window.__spanaTapGuardCleanup = cleanup;
  return true;
})()`;

function buildDomArmTapGuardInDocumentScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    try {
      var hits = findAcrossRoots(sel, "strict");
      var visible = [];
      for (var i = 0; i < hits.length; i++) {
        if (isHitVisible(hits[i])) visible.push(hits[i]);
      }
      var target = visible.length > 0 ? visible[visible.length - 1] : hits[hits.length - 1];
      if (!target || !target.el || target.el.nodeType !== 1) return false;
      var el = target.el;
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      var doc = el.ownerDocument || document;
      if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
      window.__spanaTapMissed = false;
      var matchTarget = function(t) { return isSameOrDescendant(el, t); };
      var cleanup = function() {
        win.removeEventListener("pointerdown", onEvt, true);
        win.removeEventListener("mousedown", onEvt, true);
        win.removeEventListener("mousedown", onPressDone, false);
        win.removeEventListener("pointerdown", onPressStart, true);
        win.removeEventListener("mousedown", onPressStart, true);
        win.removeEventListener("pointerup", onReleaseStart, true);
        win.removeEventListener("mouseup", onReleaseStart, true);
        if (removalObserver) removalObserver.disconnect();
        win.removeEventListener("mouseup", onMouseUp, true);
        win.removeEventListener("click", onEvt, true);
        if (window.__spanaTapGuardCleanup === cleanup) delete window.__spanaTapGuardCleanup;
      };
      // Bubble phase on the window: runs after the page's own press handlers. Still attached
      // then means the press did not replace the target (2.38 replica rule). A page handler that
      // stops propagation hides this listener, so a MutationObserver (which the page cannot stop)
      // also records whether the target went away during the press or later (0.26).
      var attachedAfterPress = null;
      var onPressDone = function(e) {
        if (e.isTrusted) attachedAfterPress = el.isConnected;
      };
      var pressing = false;
      var removedDuringPress = null;
      var removalObserver = null;
      try {
        removalObserver = new MutationObserver(function() {
          if (removedDuringPress === null && !el.isConnected) removedDuringPress = pressing;
        });
        removalObserver.observe(doc, { childList: true, subtree: true });
        var elRoot = el.getRootNode ? el.getRootNode() : doc;
        if (elRoot && elRoot !== doc && elRoot.nodeType === 11) removalObserver.observe(elRoot, { childList: true, subtree: true });
      } catch (moErr) {}
      var onPressStart = function(e) {
        if (!e.isTrusted || pressing) return;
        pressing = true;
        // The press is over when its task is: the next task, or the release, whichever comes first.
        spanaNative().setTimeout(function() { pressing = false; }, 0);
      };
      var onReleaseStart = function(e) {
        if (e.isTrusted) pressing = false;
      };
      var onMouseUp = function(e) {
        if (!e.isTrusted) return;
        // Content inserted between press and release moves the target away from the point: the
        // click then goes to a common ancestor. Flag it and keep listening to stop that click
        // (2.38). A target that went away, or is covered by what the press opened, is not a miss.
        if (el.isConnected && !window.__spanaTapMissed) {
          var ur = el.getBoundingClientRect();
          if ((e.clientX < ur.left || e.clientX > ur.right || e.clientY < ur.top || e.clientY > ur.bottom) && !matchTarget(e.target)) {
            e.stopImmediatePropagation();
            e.preventDefault();
            window.__spanaTapMissed = true;
          }
        } else if (!el.isConnected && (removedDuringPress === false || (removedDuringPress === null && attachedAfterPress === true)) && !window.__spanaTapMissed) {
          // Detached at release: removed by the press itself is an activation, but replaced by a
          // re-render (a keyed list inserting above it) is not: then a replica (same selector, tag and
          // text) exists, and the click reaches neither node (2.38).
          var replaced = false;
          try {
            var now = findAcrossRoots(sel);
            for (var ri = 0; ri < now.length && !replaced; ri++) {
              var cand = now[ri].el;
                if (cand && cand !== el && cand.tagName === el.tagName && (cand.textContent || "").trim() === (el.textContent || "").trim()) replaced = true;
            }
          } catch (re) {}
          if (replaced) {
            e.stopImmediatePropagation();
            e.preventDefault();
            window.__spanaTapMissed = true;
          }
        }
        if (window.__spanaTapMissed) return;
        Promise.resolve().then(cleanup);
      };
      var onEvt = function(e) {
        if (!e.isTrusted) return;
        var hit = deepElementFromPoint(doc, e.clientX, e.clientY) || e.target;
        if (!matchTarget(hit) && !matchTarget(e.target)) {
          e.stopImmediatePropagation();
          e.preventDefault();
          window.__spanaTapMissed = true;
          if (e.type === "click") cleanup();
        } else if (e.type === "click") {
          cleanup();
        }
      };
      win.addEventListener("pointerdown", onEvt, true);
      win.addEventListener("mousedown", onEvt, true);
      win.addEventListener("mousedown", onPressDone, false);
      win.addEventListener("pointerdown", onPressStart, true);
      win.addEventListener("mousedown", onPressStart, true);
      win.addEventListener("pointerup", onReleaseStart, true);
      win.addEventListener("mouseup", onReleaseStart, true);
      win.addEventListener("mouseup", onMouseUp, true);
      win.addEventListener("click", onEvt, true);
      window.__spanaTapGuardCleanup = cleanup;
      return true;
    } catch (e) { return false; }
  })(${serialized})`;
}

/** Build an in-page diagnostic script reporting why an existing element failed actionability (covered/disabled/hidden/pointer-events/unstable). */
export function buildDomActionabilityDiagScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var detachedAfterScroll = Boolean(typeof window !== "undefined" && window.__spanaLastScrollDetached);
    var lastActionFailure = typeof window !== "undefined" && typeof window.__spanaLastActionDiag === "string" ? window.__spanaLastActionDiag : undefined;
    if (typeof window !== "undefined") {
      try { delete window.__spanaLastScrollDetached; } catch (e) {}
      try { delete window.__spanaLastActionDiag; } catch (e) {}
    }
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { found: false, matchCount: 0, visibleCount: 0, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
    var visibleCount = 0;
    for (var i = 0; i < hits.length; i++) {
      if (isHitVisible(hits[i])) visibleCount += 1;
    }
    var target = hits[hits.length - 1];
    var m = toMatch(target);
    var rawRect = target.el && target.el.getBoundingClientRect ? target.el.getBoundingClientRect() : null;
    var win = (target.el && target.el.ownerDocument && target.el.ownerDocument.defaultView) || window;
    var cs = target.el && target.el.nodeType === 1 && win && win.getComputedStyle ? win.getComputedStyle(target.el) : null;
    var pointerEventsNone = Boolean(cs && cs.pointerEvents === "none");
    if (!m.visible) {
      var hiddenReason = getVisibilityFailureReason(target.el, rawRect) || undefined;
      return { found: true, visible: false, enabled: m.enabled, hiddenReason: hiddenReason, pointerEventsNone: pointerEventsNone || undefined, matchCount: hits.length, visibleCount: visibleCount, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
    }
    if (!m.enabled) return { found: true, visible: true, enabled: false, pointerEventsNone: pointerEventsNone || undefined, matchCount: hits.length, visibleCount: visibleCount, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
    var blocker = getHitTestBlocker(target);
    return { found: true, visible: true, enabled: true, obstructedBy: blocker || undefined, pointerEventsNone: pointerEventsNone || undefined, matchCount: hits.length, visibleCount: visibleCount, detachedAfterScroll: detachedAfterScroll || undefined, lastActionFailure: lastActionFailure };
  })(${serialized})`;
}

/** Build an in-page script returning the matching DOM Element (used for CDP `DOM.setFileInputFiles`). */
export function buildDomFindElementScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    return hits[hits.length - 1].el;
  })(${serialized})`;
}

/**
 * The element `uploadFile()` sets files on: the matched `<input type=file>` itself, the control of
 * the `<label>` it is in (Playwright's setInputFiles retargeting), or the file input inside it (a
 * dropzone wrapper). Anything else — a button that opens a hidden input — is returned as-is for the
 * file-chooser path. `null` when nothing matches yet.
 */
export function buildDomFindUploadTargetScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return null;
    var el = hits[hits.length - 1].el;
    var isFile = function(n) { return !!n && n.tagName && n.tagName.toUpperCase() === "INPUT" && String(n.type).toLowerCase() === "file"; };
    if (isFile(el)) return el;
    var label = el.closest ? el.closest("label") : null;
    if (label && isFile(label.control)) return label.control;
    var inner = el.querySelector ? el.querySelector("input[type=file]") : null;
    if (isFile(inner)) return inner;
    return el;
  })(${serialized})`;
}

/**
 * `$eval` / `$$eval`: runs `fnSource` on the first element (or on every element) the selector
 * matches, counting hidden ones too (Playwright's slices). Resolves to `{ value }`, or to
 * `{ missing: true }` from `$eval` while nothing matches yet.
 */
export function buildDomEvalOnSelectorScript(
  selector: Selector,
  fnSource: string,
  arg: unknown,
  all: boolean,
): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  const argLiteral = arg === undefined ? "undefined" : JSON.stringify(arg);
  return `(function(sel, arg) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var els = [];
    var hits = findAcrossRoots(sel, false);
    for (var i = 0; i < hits.length; i++) if (hits[i].el) els.push(hits[i].el);
    ${all ? "" : "if (els.length === 0) return { missing: true };"}
    return Promise.resolve((${fnSource})(${all ? "els" : "els[0]"}, arg)).then(function(value) {
      return { value: value };
    });
  })(${serialized}, ${argLiteral})`;
}

/** Build a ~70-byte call to the pre-injected `window.__spanaRt` runtime. */
export function buildInjectedCallScript(method: InjectedRuntimeMethod, ...args: unknown[]): string {
  const serializedArgs = args.map((arg) => JSON.stringify(serializeSelectorForDom(arg))).join(",");
  return `window.__spanaRt?window.__spanaRt.${method}(${serializedArgs}):${JSON.stringify(SPANA_RUNTIME_MISSING_SENTINEL)}`;
}

/**
 * ARIA snapshot (YAML) of the element matching `selector`, for `toMatchAriaSnapshot()` on Direct
 * CDP. Follows the tree and render rules of Playwright's ariaSnapshot.ts (Apache-2.0) so a baseline
 * written on one engine matches on the other. Returns `{ ok: false }` when nothing matches.
 */
export function buildDomAriaSnapshotScript(selector: Selector): string {
  const serialized = JSON.stringify(serializeSelectorForDom(selector));
  return `(function(sel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    ${ARIA_SNAPSHOT_HELPERS}
    var hits = findAcrossRoots(sel);
    if (hits.length === 0) return { ok: false };
    return { ok: true, yaml: ariaSnapshotOf(hits[0].el) };
  })(${serialized})`;
}
