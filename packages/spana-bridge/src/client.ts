import { evaluateScript } from "./eval-script.js";
import type {
  BridgeClearStorageOptions,
  BridgeConsoleLog,
  BridgeElementMatch,
  BridgeJSError,
  BridgeMockResponse,
  BridgeRect,
  BridgeRequestMessage,
  BridgeSelector,
  BridgeSerializedMatcher,
  BridgeStorageAdapter,
  BridgeStorageEntries,
} from "./protocol.js";

interface BridgeRectLike {
  readonly x?: number;
  readonly y?: number;
  readonly left?: number;
  readonly top?: number;
  readonly width?: number;
  readonly height?: number;
}

interface BridgeComputedStyleLike {
  readonly display?: string;
  readonly visibility?: string;
  readonly opacity?: string;
  readonly cursor?: string;
}

interface BridgeAttrLike {
  readonly name?: string;
  readonly value?: unknown;
}

interface BridgeChildNodeLike {
  readonly nodeType?: number;
  readonly textContent?: string | null;
}

interface BridgeDomRootLike {
  querySelectorAll?(selector: string): ArrayLike<BridgeDomElementLike>;
  querySelector?(selector: string): BridgeDomElementLike | null;
}

interface BridgeDomElementLike extends BridgeDomRootLike {
  readonly tagName?: string;
  readonly shadowRoot?: BridgeDomRootLike | null;
  readonly contentDocument?: BridgeDomDocumentLike | null;
  readonly innerText?: string;
  readonly textContent?: string | null;
  readonly value?: unknown;
  readonly onclick?: unknown;
  readonly attributes?: ArrayLike<BridgeAttrLike>;
  readonly childNodes?: ArrayLike<BridgeChildNodeLike>;
  getBoundingClientRect?(): BridgeRectLike;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
  scrollIntoView?(arg?: boolean | ScrollIntoViewOptions): void;
  dispatchEvent?(event: Event): boolean;
  focus?(): void;
  click?(): void;
}

interface BridgeDomDocumentLike extends BridgeDomRootLike {
  readonly activeElement?: unknown;
  readonly documentElement?:
    | (BridgeDomElementLike & { readonly clientWidth?: number; readonly clientHeight?: number })
    | null;
  cookie?: string;
  elementFromPoint?(x: number, y: number): BridgeDomElementLike | null;
  getAnimations?(): unknown;
}

interface BridgeWasmTreeNode {
  readonly testID?: string;
  readonly id?: string;
  readonly text?: string;
  readonly label?: string;
  readonly role?: string;
  readonly value?: string;
  readonly visible?: boolean;
  readonly enabled?: boolean;
  readonly clickable?: boolean;
  readonly canvasSelector?: string;
  readonly attributes?: Record<string, string>;
  readonly bounds?: {
    readonly x?: number;
    readonly y?: number;
    readonly width?: number;
    readonly height?: number;
  };
}

interface BridgeXhrInstance {
  __spanaUrl?: string;
  onerror?: ((event: Event) => void) | null;
  onreadystatechange?: (() => void) | null;
  onload?: (() => void) | null;
  addEventListener?(type: string, listener: () => void, options?: { once?: boolean }): void;
}

interface BridgeXhrCtor {
  prototype: {
    open(this: BridgeXhrInstance, method: string, url: string, ...rest: unknown[]): unknown;
    send(this: BridgeXhrInstance, body?: unknown): unknown;
  };
}

interface BridgeStorageLike {
  setItem(key: string, value: string): void;
  clear(): void;
}

interface BridgeConsoleLike {
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
}

interface BridgeSocketLike {
  readonly readyState?: number;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

type BridgeEventCtor = new (type: string, init?: Record<string, unknown>) => Event;

export interface BridgeDomWindowLike {
  readonly scrollX?: number;
  readonly scrollY?: number;
  readonly pageXOffset?: number;
  readonly pageYOffset?: number;
  readonly devicePixelRatio?: number;
  readonly innerWidth?: number;
  readonly innerHeight?: number;
  readonly visualViewport?: { readonly width?: number; readonly height?: number } | null;
  readonly localStorage?: BridgeStorageLike;
  readonly sessionStorage?: BridgeStorageLike;
  readonly indexedDB?: {
    databases?(): Promise<Array<{ readonly name?: string }>>;
    deleteDatabase(name: string): unknown;
  };
  readonly Capacitor?: {
    getPlatform?(): string;
    readonly Plugins?: {
      readonly Preferences?: {
        set?(opts: { key: string; value: string }): Promise<void> | void;
        clear?(): Promise<void> | void;
      };
    };
  };
  readonly console?: BridgeConsoleLike;
  readonly navigator?: { readonly userAgent?: string };
  readonly location?: { readonly href?: string; reload?(): void };
  readonly XMLHttpRequest?: BridgeXhrCtor;
  readonly CustomEvent?: BridgeEventCtor;
  readonly Event?: BridgeEventCtor;
  readonly PointerEvent?: BridgeEventCtor;
  readonly MouseEvent?: BridgeEventCtor;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  getComputedStyle?(el: BridgeDomElementLike): BridgeComputedStyleLike;
  requestAnimationFrame?(cb: () => void): number;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  __SPANA_APP_READY__?: boolean | (() => boolean);
  __SPANA_WASM_TREE__?: BridgeWasmTreeNode[] | (() => BridgeWasmTreeNode[]);
  __SPANA_BRIDGE__?: SpanaBridgeHandle;
}

export interface SpanaBridgeClientOptions {
  /** Runner WebSocket URL (default: `ws://127.0.0.1:9333`) */
  url?: string;
  /** Port shorthand when url is omitted (default: 9333) */
  port?: number;
  /** Host shorthand when url is omitted (default: `127.0.0.1`) */
  host?: string;
  /** Optional metadata sent in the hello handshake (shell, appVersion, etc.) */
  meta?: Record<string, unknown>;
  /** Reconnect delay in ms on disconnect (default: 500; 0 disables reconnect) */
  reconnectDelayMs?: number;
  /** Optional platform storage adapter (e.g. Capacitor Preferences) */
  storageAdapter?: BridgeStorageAdapter;
  /** Injectable WebSocket constructor for tests or non-browser runtimes */
  WebSocketImpl?: typeof WebSocket | (new (url: string) => BridgeSocketLike);
  /** Injectable document/window references for unit tests */
  env?: {
    window?: BridgeDomWindowLike;
    document?: BridgeDomDocumentLike;
  };
}

interface NetworkMockRule {
  kind: "mock" | "block";
  match: (url: string) => boolean;
  response?: BridgeMockResponse;
}

export interface SpanaBridgeHandle {
  readonly url: string;
  isConnected(): boolean;
  query(selector: BridgeSelector): BridgeElementMatch[];
  scrollIntoView(selector: BridgeSelector): BridgeElementMatch | null;
  evaluate<T = unknown>(script: string, isFunction?: boolean, args?: unknown[]): Promise<T>;
  dispatch(
    selector: BridgeSelector,
    eventType: string,
    eventInit?: Record<string, unknown>,
  ): boolean;
  tap(selector: BridgeSelector): boolean;
  setStorage(entries: BridgeStorageEntries): Promise<void>;
  clearStorage(opts?: BridgeClearStorageOptions): Promise<void>;
  idle(opts?: { timeout?: number; quietPeriodMs?: number }): Promise<void>;
  /** Set app-owned readiness signal (`window.__SPANA_APP_READY__`) so Spana waits key off app readiness. */
  setReady(ready: boolean): void;
  /** Register a dynamic readiness predicate synced with `window.__SPANA_APP_READY__`. */
  setReadyCheck(fn: (() => boolean) | null): void;
  mockNetwork(matcher: BridgeSerializedMatcher, response: BridgeMockResponse): void;
  blockNetwork(matcher: BridgeSerializedMatcher): void;
  clearNetworkMocks(): void;
  getConsoleLogs(): BridgeConsoleLog[];
  getJSErrors(): BridgeJSError[];
  destroy(): void;
}

interface BridgeRuntimeState {
  inFlightRequests: number;
  lastMutationAt: number;
  appReady: boolean;
  appReadyCheck: (() => boolean) | null;
  readonly networkMocks: NetworkMockRule[];
  readonly consoleLogs: BridgeConsoleLog[];
  readonly jsErrors: BridgeJSError[];
}

interface SearchRootContext {
  root: BridgeDomRootLike;
  offsetX: number;
  offsetY: number;
  inShadow: boolean;
  inIframe: boolean;
}

interface DomHit {
  el: BridgeDomElementLike;
  offsetX: number;
  offsetY: number;
  inShadow: boolean;
  inIframe: boolean;
}

type PushDomHit = (el: BridgeDomElementLike, ctx: SearchRootContext) => void;
type ConsoleLevel = "log" | "warn" | "error" | "info" | "debug";

const CONSOLE_LEVELS: readonly ConsoleLevel[] = ["log", "warn", "error", "info", "debug"];
const IMPLICIT_ROLES: Record<string, string> = {
  button: "button",
  a: "link",
  input: "textbox",
};
const CLICKABLE_TAGS = new Set(["button", "a", "input", "select", "textarea"]);
const CLICKABLE_ROLES = new Set(["button", "link", "tab"]);
const VALUE_TAGS = new Set(["input", "textarea", "select"]);

function compileMatcher(matcher: BridgeSerializedMatcher): (url: string) => boolean {
  if (matcher.type === "regexp" && matcher.source) {
    const regex = new RegExp(matcher.source, matcher.flags);
    return (url) => regex.test(url);
  }
  const pattern = matcher.pattern ?? "";
  if (pattern.includes("*")) {
    const escaped = pattern
      .replaceAll(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replaceAll("**", ".*")
      .replaceAll("*", "[^/]*");
    const regex = new RegExp(escaped);
    return (url) => regex.test(url);
  }
  return (url) => url.includes(pattern);
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function toBridgeString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

function isBridgeRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDomNode(value: unknown): value is Node {
  return isBridgeRecord(value) && typeof value["nodeType"] === "number";
}

function isAnimationEffectWithTiming(value: unknown): value is { getComputedTiming(): unknown } {
  return isBridgeRecord(value) && typeof value["getComputedTiming"] === "function";
}

function getErrorMessage(error: unknown): string {
  if (isBridgeRecord(error) && typeof error["message"] === "string") {
    return error["message"];
  }
  return String(error);
}

function asBridgePointSelector(value: unknown): { point: { x: number; y: number } } | undefined {
  if (isBridgeRecord(value) && typeof value["x"] === "number" && typeof value["y"] === "number") {
    return { point: { x: value["x"], y: value["y"] } };
  }
  return undefined;
}

function asBridgeRecordSelector(value: Record<string, unknown>): BridgeSelector {
  if (typeof value["testID"] === "string") return { testID: value["testID"] };
  if (typeof value["text"] === "string") return { text: value["text"] };
  if (typeof value["accessibilityLabel"] === "string") {
    return { accessibilityLabel: value["accessibilityLabel"] };
  }
  if (typeof value["role"] === "string") {
    return typeof value["name"] === "string"
      ? { role: value["role"], name: value["name"] }
      : { role: value["role"] };
  }
  return asBridgePointSelector(value["point"]) ?? "";
}

function asBridgeSelector(value: unknown): BridgeSelector {
  if (typeof value === "string") return value;
  if (isBridgeRecord(value)) return asBridgeRecordSelector(value);
  return "";
}

function asBridgeMatcher(value: unknown): BridgeSerializedMatcher {
  if (isBridgeRecord(value) && value["type"] === "regexp") {
    return {
      type: "regexp",
      source: typeof value["source"] === "string" ? value["source"] : undefined,
      flags: typeof value["flags"] === "string" ? value["flags"] : undefined,
    };
  }
  return {
    type: "string",
    pattern: isBridgeRecord(value) && typeof value["pattern"] === "string" ? value["pattern"] : "",
  };
}

function asBridgeMockResponse(value: unknown): BridgeMockResponse {
  if (!isBridgeRecord(value)) return {};
  const headersRaw = value["headers"];
  let headers: Record<string, string> | undefined;
  if (isBridgeRecord(headersRaw)) {
    headers = {};
    for (const [k, v] of Object.entries(headersRaw)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  return {
    status: typeof value["status"] === "number" ? value["status"] : undefined,
    contentType: typeof value["contentType"] === "string" ? value["contentType"] : undefined,
    body: typeof value["body"] === "string" ? value["body"] : undefined,
    json: value["json"],
    headers,
  };
}

function collectIframeRoot(
  el: BridgeDomElementLike,
  offsetX: number,
  offsetY: number,
  inShadow: boolean,
  out: SearchRootContext[],
): void {
  try {
    const frameDoc = el.contentDocument;
    if (!frameDoc) return;
    const frameRect =
      typeof el.getBoundingClientRect === "function"
        ? el.getBoundingClientRect()
        : { left: 0, top: 0 };
    collectSearchRoots(
      frameDoc,
      offsetX + (frameRect.left ?? frameRect.x ?? 0),
      offsetY + (frameRect.top ?? frameRect.y ?? 0),
      inShadow,
      true,
      out,
    );
  } catch {
    // Cross-origin iframe — cannot pierce from JS
  }
}

function collectSearchRoots(
  root: BridgeDomRootLike | null | undefined,
  offsetX: number,
  offsetY: number,
  inShadow: boolean,
  inIframe: boolean,
  out: SearchRootContext[],
): void {
  if (!root) return;
  out.push({ root, offsetX, offsetY, inShadow, inIframe });
  if (typeof root.querySelectorAll !== "function") return;
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (el.shadowRoot) {
      collectSearchRoots(el.shadowRoot, offsetX, offsetY, true, inIframe, out);
    }
    if (el.tagName === "IFRAME") {
      collectIframeRoot(el, offsetX, offsetY, inShadow, out);
    }
  }
}

function findPointHit(doc: BridgeDomDocumentLike, point: { x: number; y: number }): DomHit[] {
  const el =
    typeof doc.elementFromPoint === "function" ? doc.elementFromPoint(point.x, point.y) : null;
  return el ? [{ el, offsetX: 0, offsetY: 0, inShadow: false, inIframe: false }] : [];
}

function getImplicitElementRole(node: BridgeDomElementLike): string {
  const attrRole = (node.getAttribute?.("role") ?? "").toLowerCase();
  if (attrRole) return attrRole;
  const tag = (node.tagName ?? "").toLowerCase();
  return Object.hasOwn(IMPLICIT_ROLES, tag) ? (IMPLICIT_ROLES[tag] ?? "") : "";
}

function matchesRoleNode(
  node: BridgeDomElementLike,
  targetRole: string,
  targetName: string | undefined,
): boolean {
  if (getImplicitElementRole(node) !== targetRole) return false;
  if (!targetName) return true;
  const label = (
    node.getAttribute?.("aria-label") ??
    node.innerText ??
    node.textContent ??
    ""
  ).toLowerCase();
  return label.includes(targetName);
}

function extractDirectText(node: BridgeDomElementLike): string {
  const children = node.childNodes ? Array.from(node.childNodes) : [];
  let directText = "";
  for (const child of children) {
    if (child.nodeType === 3) {
      directText += child.textContent ?? "";
    }
  }
  return directText.trim().toLowerCase();
}

function matchesTextNode(node: BridgeDomElementLike, needle: string): boolean {
  const trimmed = extractDirectText(node);
  if (trimmed && trimmed.includes(needle)) return true;
  if (node.tagName !== "INPUT" && node.tagName !== "BUTTON") return false;
  const inputVal = toBridgeString(node.value).toLowerCase();
  return Boolean(inputVal && inputVal.includes(needle));
}

function collectTestIdHits(
  root: BridgeDomRootLike,
  ctx: SearchRootContext,
  testID: string,
  pushHit: PushDomHit,
): void {
  const escaped = escapeAttrValue(testID);
  const queryAll = root.querySelectorAll?.bind(root);
  if (!queryAll) return;
  for (const el of Array.from(queryAll(`[data-testid="${escaped}"], [testID="${escaped}"]`))) {
    pushHit(el, ctx);
  }
}

function collectAccessibilityLabelHits(
  root: BridgeDomRootLike,
  ctx: SearchRootContext,
  label: string,
  pushHit: PushDomHit,
): void {
  const escaped = escapeAttrValue(label);
  const queryAll = root.querySelectorAll?.bind(root);
  if (!queryAll) return;
  for (const el of Array.from(queryAll(`[aria-label="${escaped}"]`))) {
    pushHit(el, ctx);
  }
}

function collectRoleHits(
  root: BridgeDomRootLike,
  ctx: SearchRootContext,
  role: string,
  name: string | undefined,
  pushHit: PushDomHit,
): void {
  const queryAll = root.querySelectorAll?.bind(root);
  if (!queryAll) return;
  const targetRole = role.toLowerCase();
  const targetName = name?.toLowerCase();
  for (const node of Array.from(queryAll("*"))) {
    if (matchesRoleNode(node, targetRole, targetName)) pushHit(node, ctx);
  }
}

function collectTextHits(
  root: BridgeDomRootLike,
  ctx: SearchRootContext,
  needle: string,
  pushHit: PushDomHit,
): void {
  const queryAll = root.querySelectorAll?.bind(root);
  if (!queryAll) return;
  for (const node of Array.from(queryAll("*"))) {
    if (matchesTextNode(node, needle)) pushHit(node, ctx);
  }
}

function collectObjectSelectorHits(
  root: BridgeDomRootLike,
  ctx: SearchRootContext,
  selector: Exclude<BridgeSelector, string>,
  pushHit: PushDomHit,
): void {
  if ("testID" in selector) {
    collectTestIdHits(root, ctx, selector.testID, pushHit);
    return;
  }
  if ("accessibilityLabel" in selector) {
    collectAccessibilityLabelHits(root, ctx, selector.accessibilityLabel, pushHit);
    return;
  }
  if ("role" in selector) {
    collectRoleHits(root, ctx, selector.role, selector.name, pushHit);
    return;
  }
  if ("text" in selector) {
    collectTextHits(root, ctx, selector.text.toLowerCase(), pushHit);
  }
}

function collectRootHits(
  ctx: SearchRootContext,
  selector: BridgeSelector,
  pushHit: PushDomHit,
): void {
  const root = ctx.root;
  if (typeof root.querySelectorAll !== "function") return;
  if (typeof selector === "string") {
    collectTextHits(root, ctx, selector.toLowerCase(), pushHit);
    return;
  }
  collectObjectSelectorHits(root, ctx, selector, pushHit);
}

function findDomHits(doc: BridgeDomDocumentLike | undefined, selector: BridgeSelector): DomHit[] {
  if (!doc) return [];
  if (typeof selector === "object" && "point" in selector) {
    return findPointHit(doc, selector.point);
  }

  const roots: SearchRootContext[] = [];
  collectSearchRoots(doc, 0, 0, false, false, roots);

  const hits: DomHit[] = [];
  const seen = new Set<BridgeDomElementLike>();
  const pushHit: PushDomHit = (el, ctx) => {
    if (seen.has(el)) return;
    seen.add(el);
    hits.push({
      el,
      offsetX: ctx.offsetX,
      offsetY: ctx.offsetY,
      inShadow: ctx.inShadow,
      inIframe: ctx.inIframe,
    });
  };

  for (const ctx of roots) {
    collectRootHits(ctx, selector, pushHit);
  }
  return hits;
}

function readElementAttr(el: BridgeDomElementLike, name: string): string | null {
  return typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
}

function readElementRect(el: BridgeDomElementLike, offsetX: number, offsetY: number): BridgeRect {
  const rect =
    typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { x: 0, y: 0, width: 0, height: 0 };
  return {
    x: (rect.x ?? rect.left ?? 0) + offsetX,
    y: (rect.y ?? rect.top ?? 0) + offsetY,
    width: rect.width ?? 0,
    height: rect.height ?? 0,
  };
}

function readElementStyle(
  win: BridgeDomWindowLike | undefined,
  el: BridgeDomElementLike,
): BridgeComputedStyleLike {
  if (win && typeof win.getComputedStyle === "function") {
    return win.getComputedStyle(el);
  }
  return { display: "block", visibility: "visible", opacity: "1", cursor: "auto" };
}

function isElementVisible(rect: BridgeRect, style: BridgeComputedStyleLike): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    Number.parseFloat(style.opacity || "1") !== 0
  );
}

function isElementClickable(
  el: BridgeDomElementLike,
  tag: string | undefined,
  role: string | null,
  style: BridgeComputedStyleLike,
): boolean {
  if (tag && CLICKABLE_TAGS.has(tag)) return true;
  if (role && CLICKABLE_ROLES.has(role)) return true;
  return typeof el.onclick === "function" || style.cursor === "pointer";
}

function readElementAttributes(el: BridgeDomElementLike): Record<string, string> | undefined {
  if (!el.attributes) return undefined;
  const attrs: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) {
    if (attr.name) attrs[attr.name] = toBridgeString(attr.value);
  }
  return Object.keys(attrs).length > 0 ? attrs : undefined;
}

function readElementValue(el: BridgeDomElementLike, tag: string | undefined): string | undefined {
  return tag && VALUE_TAGS.has(tag) ? toBridgeString(el.value) : undefined;
}

function isElementEnabled(el: BridgeDomElementLike): boolean {
  const hasDisabled = typeof el.hasAttribute === "function" && el.hasAttribute("disabled");
  return !hasDisabled && readElementAttr(el, "aria-disabled") !== "true";
}

function readScrollMetrics(win: BridgeDomWindowLike | undefined) {
  return {
    scrollX: win?.scrollX ?? win?.pageXOffset ?? 0,
    scrollY: win?.scrollY ?? win?.pageYOffset ?? 0,
    devicePixelRatio: win?.devicePixelRatio ?? 1,
  };
}

function readViewportSize(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
) {
  return {
    viewportWidth:
      win?.visualViewport?.width ?? win?.innerWidth ?? doc?.documentElement?.clientWidth ?? 0,
    viewportHeight:
      win?.visualViewport?.height ?? win?.innerHeight ?? doc?.documentElement?.clientHeight ?? 0,
  };
}

function hitToMatch(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  hit: DomHit,
): BridgeElementMatch {
  const el = hit.el;
  const rect = readElementRect(el, hit.offsetX, hit.offsetY);
  const style = readElementStyle(win, el);
  const tag = typeof el.tagName === "string" ? el.tagName.toLowerCase() : undefined;
  const role = readElementAttr(el, "role");
  const testId = readElementAttr(el, "data-testid") || readElementAttr(el, "testID") || undefined;
  const ariaLabel = readElementAttr(el, "aria-label") || undefined;
  const text = (el.innerText ?? el.textContent ?? "").trim() || undefined;
  const match: BridgeElementMatch = {
    id: testId,
    tag,
    text,
    value: readElementValue(el, tag),
    accessibilityLabel: ariaLabel,
    rect,
    ...readScrollMetrics(win),
    ...readViewportSize(win, doc),
    visible: isElementVisible(rect, style),
    enabled: isElementEnabled(el),
    clickable: isElementClickable(el, tag, role, style),
    focused: doc?.activeElement === el,
    attributes: readElementAttributes(el),
  };
  if (hit.inShadow) match.inShadowDom = true;
  if (hit.inIframe) match.inIframe = true;
  return match;
}

function readWasmTreeNodes(win: BridgeDomWindowLike | undefined): BridgeWasmTreeNode[] {
  const provider = win?.__SPANA_WASM_TREE__;
  if (!provider) return [];
  try {
    const nodes = typeof provider === "function" ? provider() : provider;
    return Array.isArray(nodes) ? nodes : [];
  } catch {
    return [];
  }
}

function matchesWasmRole(
  node: BridgeWasmTreeNode,
  targetRole: string,
  targetName: string | undefined,
  text: string,
): boolean {
  if (node.role?.toLowerCase() !== targetRole.toLowerCase()) return false;
  if (!targetName) return true;
  const lower = targetName.toLowerCase();
  return text.toLowerCase().includes(lower) || (node.label ?? "").toLowerCase().includes(lower);
}

function matchesWasmSelector(
  node: BridgeWasmTreeNode,
  selector: BridgeSelector,
  id: string | undefined,
  text: string,
): boolean {
  if (typeof selector === "string") return id === selector || text === selector;
  if ("testID" in selector) return id === selector.testID;
  if ("text" in selector) return text.includes(selector.text);
  if ("accessibilityLabel" in selector) {
    return node.label === selector.accessibilityLabel || text === selector.accessibilityLabel;
  }
  if ("role" in selector) return matchesWasmRole(node, selector.role, selector.name, text);
  return false;
}

function resolveCanvasOffset(
  doc: BridgeDomDocumentLike | undefined,
  canvasSelector: string | undefined,
): { ox: number; oy: number } {
  if (!canvasSelector || !doc || typeof doc.querySelector !== "function") {
    return { ox: 0, oy: 0 };
  }
  const canvas = doc.querySelector(canvasSelector);
  if (!canvas || typeof canvas.getBoundingClientRect !== "function") {
    return { ox: 0, oy: 0 };
  }
  const cr = canvas.getBoundingClientRect();
  return { ox: cr.left ?? cr.x ?? 0, oy: cr.top ?? cr.y ?? 0 };
}

function buildWasmRect(
  bounds: NonNullable<BridgeWasmTreeNode["bounds"]>,
  ox: number,
  oy: number,
): BridgeRect {
  return {
    x: (bounds.x ?? 0) + ox,
    y: (bounds.y ?? 0) + oy,
    width: bounds.width ?? 0,
    height: bounds.height ?? 0,
  };
}

function readWasmViewport(win: BridgeDomWindowLike) {
  return {
    scrollX: win.scrollX ?? 0,
    scrollY: win.scrollY ?? 0,
    devicePixelRatio: win.devicePixelRatio ?? 1,
    viewportWidth: win.innerWidth ?? 0,
    viewportHeight: win.innerHeight ?? 0,
  };
}

function wasmNodeToMatch(
  win: BridgeDomWindowLike,
  doc: BridgeDomDocumentLike | undefined,
  node: BridgeWasmTreeNode,
  bounds: NonNullable<BridgeWasmTreeNode["bounds"]>,
): BridgeElementMatch {
  const { ox, oy } = resolveCanvasOffset(doc, node.canvasSelector);
  const rect = buildWasmRect(bounds, ox, oy);
  const text = node.text ?? node.label ?? "";
  return {
    id: node.testID ?? node.id,
    tag: "wasm-node",
    role: node.role,
    text: text || undefined,
    value: node.value,
    accessibilityLabel: node.label,
    rect,
    ...readWasmViewport(win),
    visible: node.visible !== false && rect.width > 0 && rect.height > 0,
    enabled: node.enabled !== false,
    clickable: node.clickable ?? node.role === "button",
    attributes: node.attributes,
  };
}

function queryWasmTree(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  selector: BridgeSelector,
): BridgeElementMatch[] {
  if (!win) return [];
  const nodes = readWasmTreeNodes(win);
  const results: BridgeElementMatch[] = [];
  for (const node of nodes) {
    if (!node.bounds) continue;
    const id = node.testID ?? node.id;
    const text = node.text ?? node.label ?? "";
    if (!matchesWasmSelector(node, selector, id, text)) continue;
    results.push(wasmNodeToMatch(win, doc, node, node.bounds));
  }
  return results;
}

function resolveFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return "href" in input ? input.href : input.url;
}

function buildMockFetchResponse(resp: BridgeMockResponse): Response {
  const headers = new Headers(resp.headers ?? {});
  if (resp.contentType && !headers.has("content-type")) {
    headers.set("content-type", resp.contentType);
  }
  const body = resp.json !== undefined ? JSON.stringify(resp.json) : (resp.body ?? "");
  if (resp.json !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(body, { status: resp.status ?? 200, headers });
}

function installFetchInterceptor(
  win: BridgeDomWindowLike | undefined,
  state: BridgeRuntimeState,
): () => void {
  const originalFetch = typeof win?.fetch === "function" ? win.fetch.bind(win) : undefined;
  if (!originalFetch || !win) return () => {};

  win.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = resolveFetchUrl(input);
    const rule = state.networkMocks.find((r) => r.match(reqUrl));
    if (rule) {
      if (rule.kind === "block") {
        throw new TypeError(`Blocked by spana-bridge: ${reqUrl}`);
      }
      return buildMockFetchResponse(rule.response ?? {});
    }
    state.inFlightRequests++;
    try {
      return await originalFetch(input, init);
    } finally {
      state.inFlightRequests = Math.max(0, state.inFlightRequests - 1);
    }
  };

  return () => {
    win.fetch = originalFetch;
  };
}

function deliverMockXhr(xhr: BridgeXhrInstance, rule: NetworkMockRule): void {
  if (rule.kind === "block") {
    setTimeout(() => {
      if (typeof xhr.onerror === "function") xhr.onerror(new Event("error"));
    }, 0);
    return;
  }
  const resp = rule.response ?? {};
  const text = resp.json !== undefined ? JSON.stringify(resp.json) : (resp.body ?? "");
  Object.defineProperty(xhr, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(xhr, "status", { configurable: true, value: resp.status ?? 200 });
  Object.defineProperty(xhr, "responseText", { configurable: true, value: text });
  Object.defineProperty(xhr, "response", { configurable: true, value: text });
  setTimeout(() => {
    if (typeof xhr.onreadystatechange === "function") xhr.onreadystatechange();
    if (typeof xhr.onload === "function") xhr.onload();
  }, 0);
}

function installXhrInterceptor(
  win: BridgeDomWindowLike | undefined,
  state: BridgeRuntimeState,
): () => void {
  const xhrProto = win?.XMLHttpRequest?.prototype;
  const originalXhrOpen = xhrProto ? Reflect.get(xhrProto, "open") : undefined;
  const originalXhrSend = xhrProto ? Reflect.get(xhrProto, "send") : undefined;
  if (!xhrProto || typeof originalXhrOpen !== "function" || typeof originalXhrSend !== "function") {
    return () => {};
  }

  xhrProto.open = function (
    this: BridgeXhrInstance,
    method: string,
    reqUrl: string,
    ...rest: unknown[]
  ) {
    this.__spanaUrl = reqUrl;
    return Reflect.apply(originalXhrOpen, this, [method, reqUrl, ...rest]);
  };

  xhrProto.send = function (this: BridgeXhrInstance, body?: unknown) {
    const reqUrl = this.__spanaUrl ?? "";
    const rule = state.networkMocks.find((r) => r.match(reqUrl));
    if (rule) {
      deliverMockXhr(this, rule);
      return;
    }
    state.inFlightRequests++;
    const done = () => {
      state.inFlightRequests = Math.max(0, state.inFlightRequests - 1);
    };
    this.addEventListener?.("loadend", done, { once: true });
    Reflect.apply(originalXhrSend, this, [body]);
  };

  return () => {
    Reflect.set(xhrProto, "open", originalXhrOpen);
    Reflect.set(xhrProto, "send", originalXhrSend);
  };
}

function installConsoleInterceptor(
  win: BridgeDomWindowLike | undefined,
  consoleLogs: BridgeConsoleLog[],
): () => void {
  const consoleObj = win?.console;
  if (!consoleObj) return () => {};
  const originalConsole: Partial<Record<ConsoleLevel, (...args: unknown[]) => void>> = {};

  for (const level of CONSOLE_LEVELS) {
    const fn = consoleObj[level];
    if (typeof fn !== "function") continue;
    const bound = fn.bind(consoleObj);
    originalConsole[level] = bound;
    consoleObj[level] = (...args: unknown[]) => {
      consoleLogs.push({
        type: level,
        text: args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "),
      });
      return bound(...args);
    };
  }

  return () => {
    for (const level of CONSOLE_LEVELS) {
      const fn = originalConsole[level];
      if (fn) consoleObj[level] = fn;
    }
  };
}

function recordWindowError(jsErrors: BridgeJSError[], event: unknown): void {
  const rec = isBridgeRecord(event) ? event : {};
  const errRec = isBridgeRecord(rec["error"]) ? rec["error"] : undefined;
  jsErrors.push({
    name: typeof errRec?.["name"] === "string" ? errRec["name"] : "Error",
    message: toBridgeString(rec["message"] ?? errRec?.["message"], "Unknown error"),
    stack: typeof errRec?.["stack"] === "string" ? errRec["stack"] : undefined,
  });
}

function recordUnhandledRejection(jsErrors: BridgeJSError[], event: unknown): void {
  const rec = isBridgeRecord(event) ? event : {};
  const reason = rec["reason"];
  const reasonRec = isBridgeRecord(reason) ? reason : undefined;
  jsErrors.push({
    name: typeof reasonRec?.["name"] === "string" ? reasonRec["name"] : "UnhandledRejection",
    message: toBridgeString(reasonRec?.["message"] ?? reason, "Unhandled rejection"),
    stack: typeof reasonRec?.["stack"] === "string" ? reasonRec["stack"] : undefined,
  });
}

function installErrorListeners(
  win: BridgeDomWindowLike | undefined,
  jsErrors: BridgeJSError[],
): () => void {
  if (!win) return () => {};
  const onWindowError = (event: unknown) => recordWindowError(jsErrors, event);
  const onUnhandledRejection = (event: unknown) => recordUnhandledRejection(jsErrors, event);
  win.addEventListener?.("error", onWindowError);
  win.addEventListener?.("unhandledrejection", onUnhandledRejection);
  return () => {
    win.removeEventListener?.("error", onWindowError);
    win.removeEventListener?.("unhandledrejection", onUnhandledRejection);
  };
}

function installMutationTracker(
  doc: BridgeDomDocumentLike | undefined,
  onMutation: () => void,
): () => void {
  const rootEl = doc?.documentElement;
  if (typeof MutationObserver === "undefined" || !rootEl || !isDomNode(rootEl)) {
    return () => {};
  }
  let observer: MutationObserver | null = new MutationObserver(onMutation);
  try {
    observer.observe(rootEl, { childList: true, subtree: true, attributes: true });
  } catch {
    observer = null;
  }
  return () => {
    observer?.disconnect();
    observer = null;
  };
}

function safeScrollIntoView(
  el: BridgeDomElementLike,
  arg: boolean | ScrollIntoViewOptions,
): boolean {
  if (typeof el.scrollIntoView !== "function") return false;
  try {
    el.scrollIntoView(arg);
    return true;
  } catch {
    return false;
  }
}

function scrollElementIntoView(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  selector: BridgeSelector,
): BridgeElementMatch | null {
  const hits = findDomHits(doc, selector);
  const hit = hits.at(-1);
  if (!hit) return null;
  if (!safeScrollIntoView(hit.el, { block: "center", inline: "center", behavior: "instant" })) {
    safeScrollIntoView(hit.el, true);
  }
  return hitToMatch(win, doc, hit);
}

function dispatchDomEvent(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  selector: BridgeSelector,
  eventType: string,
  eventInit: Record<string, unknown> = {},
): boolean {
  const hit = findDomHits(doc, selector).at(0);
  const el = hit?.el;
  if (!el || typeof el.dispatchEvent !== "function") return false;
  const EventCtor = win?.CustomEvent ?? win?.Event ?? Event;
  const evt = new EventCtor(eventType, { bubbles: true, cancelable: true, ...eventInit });
  return el.dispatchEvent(evt);
}

function buildTapEventInit(el: BridgeDomElementLike): Record<string, unknown> {
  const rect =
    typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: (rect.left ?? 0) + (rect.width ?? 0) / 2,
    clientY: (rect.top ?? 0) + (rect.height ?? 0) / 2,
  };
}

function tryDispatchTapEvent(
  el: BridgeDomElementLike,
  EventCtor: BridgeEventCtor | undefined,
  type: string,
  init: Record<string, unknown>,
): void {
  if (typeof EventCtor !== "function") return;
  try {
    el.dispatchEvent?.(new EventCtor(type, init));
  } catch {}
}

function tryFocusElement(el: BridgeDomElementLike): void {
  if (typeof el.focus !== "function") return;
  try {
    el.focus();
  } catch {}
}

function performDomTap(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  selector: BridgeSelector,
): boolean {
  const el = findDomHits(doc, selector).at(-1)?.el;
  if (!el) return false;
  safeScrollIntoView(el, { block: "nearest", inline: "nearest" });
  const init = buildTapEventInit(el);
  tryDispatchTapEvent(el, win?.PointerEvent, "pointerdown", init);
  tryDispatchTapEvent(el, win?.MouseEvent, "mousedown", init);
  tryFocusElement(el);
  tryDispatchTapEvent(el, win?.PointerEvent, "pointerup", init);
  tryDispatchTapEvent(el, win?.MouseEvent, "mouseup", init);
  if (typeof el.click === "function") {
    el.click();
  } else if (typeof win?.MouseEvent === "function") {
    el.dispatchEvent?.(new win.MouseEvent("click", init));
  }
  return true;
}

function writeWebStorage(
  storage: BridgeStorageLike | undefined,
  entries: Record<string, string> | undefined,
): void {
  if (!entries || !storage) return;
  for (const [k, v] of Object.entries(entries)) {
    storage.setItem(k, v);
  }
}

function writeDocumentCookies(
  doc: BridgeDomDocumentLike | undefined,
  cookies: BridgeStorageEntries["cookies"],
): void {
  if (!cookies || !doc) return;
  for (const cookie of cookies) {
    const path = cookie.path ? `; path=${cookie.path}` : "; path=/";
    const domain = cookie.domain ? `; domain=${cookie.domain}` : "";
    doc.cookie = `${encodeURIComponent(cookie.name)}=${encodeURIComponent(cookie.value)}${path}${domain}`;
  }
}

async function writeCapacitorPreferences(
  win: BridgeDomWindowLike | undefined,
  storageAdapter: BridgeStorageAdapter | undefined,
  prefs: Record<string, string> | undefined,
): Promise<void> {
  if (!prefs) return;
  if (storageAdapter?.setPreferences) {
    await storageAdapter.setPreferences(prefs);
    return;
  }
  const capPrefs = win?.Capacitor?.Plugins?.Preferences;
  if (!capPrefs?.set) return;
  await Promise.all(
    Object.entries(prefs).map(([key, value]) => Promise.resolve(capPrefs.set?.({ key, value }))),
  );
}

async function applyStorageEntries(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  storageAdapter: BridgeStorageAdapter | undefined,
  entries: BridgeStorageEntries,
): Promise<void> {
  writeWebStorage(win?.localStorage, entries.localStorage);
  writeWebStorage(win?.sessionStorage, entries.sessionStorage);
  writeDocumentCookies(doc, entries.cookies);
  await writeCapacitorPreferences(win, storageAdapter, entries.capacitorPreferences);
}

function safeClearWebStorage(storage: BridgeStorageLike | undefined, enabled: boolean): void {
  if (!enabled || !storage) return;
  try {
    storage.clear();
  } catch {}
}

function clearDocumentCookies(doc: BridgeDomDocumentLike | undefined, enabled: boolean): void {
  if (!enabled || !doc || typeof doc.cookie !== "string") return;
  for (const pair of doc.cookie.split(";")) {
    const eqIdx = pair.indexOf("=");
    const name = (eqIdx >= 0 ? pair.slice(0, eqIdx) : pair).trim();
    if (name) {
      doc.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    }
  }
}

async function clearIndexedDatabases(
  win: BridgeDomWindowLike | undefined,
  enabled: boolean,
): Promise<void> {
  if (!enabled || !win?.indexedDB?.databases) return;
  try {
    const dbs = await win.indexedDB.databases();
    for (const db of dbs) {
      if (db.name) win.indexedDB.deleteDatabase(db.name);
    }
  } catch {}
}

async function clearCapacitorPreferences(
  win: BridgeDomWindowLike | undefined,
  storageAdapter: BridgeStorageAdapter | undefined,
  enabled: boolean,
): Promise<void> {
  if (!enabled) return;
  if (storageAdapter?.clearPreferences) {
    await storageAdapter.clearPreferences();
    return;
  }
  if (win?.Capacitor?.Plugins?.Preferences?.clear) {
    await win.Capacitor.Plugins.Preferences.clear();
  }
}

async function clearBridgeStorage(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  storageAdapter: BridgeStorageAdapter | undefined,
  opts: BridgeClearStorageOptions = {},
): Promise<void> {
  safeClearWebStorage(win?.localStorage, opts.localStorage !== false);
  safeClearWebStorage(win?.sessionStorage, opts.sessionStorage !== false);
  clearDocumentCookies(doc, opts.cookies !== false);
  await clearIndexedDatabases(win, opts.indexedDB !== false);
  await clearCapacitorPreferences(win, storageAdapter, opts.capacitorPreferences !== false);
}

function isFiniteRunningAnimation(anim: unknown): boolean {
  if (!isBridgeRecord(anim) || anim["playState"] !== "running") return false;
  // Ignore infinite decorative spinners/pulses so idle() never deadlocks
  const effect = anim["effect"];
  const timing: unknown = isAnimationEffectWithTiming(effect)
    ? effect.getComputedTiming()
    : undefined;
  const iterations = isBridgeRecord(timing) ? timing["iterations"] : undefined;
  return iterations !== Number.POSITIVE_INFINITY;
}

function hasRunningAnimations(doc: BridgeDomDocumentLike | undefined): boolean {
  if (typeof doc?.getAnimations !== "function") return false;
  try {
    const animations: unknown = doc.getAnimations();
    return Array.isArray(animations) && animations.some(isFiniteRunningAnimation);
  } catch {
    return false;
  }
}

function nextAnimationFrame(win: BridgeDomWindowLike | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (typeof win?.requestAnimationFrame === "function") {
      win.requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 16);
    }
  });
}

function evaluateAppReady(
  win: BridgeDomWindowLike | undefined,
  state: BridgeRuntimeState,
): boolean {
  if (state.appReadyCheck) {
    try {
      return state.appReadyCheck();
    } catch {
      return false;
    }
  }
  const sig = win?.__SPANA_APP_READY__;
  if (typeof sig === "function") {
    try {
      return sig();
    } catch {
      return false;
    }
  }
  if (typeof sig === "boolean") return sig;
  return state.appReady;
}

function isBridgePollIdle(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  state: BridgeRuntimeState,
  quietPeriodMs: number,
): boolean {
  const noNetwork = state.inFlightRequests === 0;
  const noAnim = !hasRunningAnimations(doc);
  const domQuiet = Date.now() - state.lastMutationAt >= quietPeriodMs;
  const ready = evaluateAppReady(win, state);
  return noNetwork && noAnim && domQuiet && ready;
}

function isBridgePostFrameIdle(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  state: BridgeRuntimeState,
): boolean {
  return state.inFlightRequests === 0 && !hasRunningAnimations(doc) && evaluateAppReady(win, state);
}

async function waitForBridgeIdle(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  state: BridgeRuntimeState,
  opts?: { timeout?: number; quietPeriodMs?: number },
): Promise<void> {
  const timeout = opts?.timeout ?? 5000;
  const quietPeriodMs = opts?.quietPeriodMs ?? 50;
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    if (isBridgePollIdle(win, doc, state, quietPeriodMs)) {
      // Wait two frames to let React / Vue / Svelte flush effects & paints
      await nextAnimationFrame(win);
      await nextAnimationFrame(win);
      if (isBridgePostFrameIdle(win, doc, state)) return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function parseBridgeSocketMessage(event: unknown): BridgeRequestMessage | null {
  const data = isBridgeRecord(event) ? event["data"] : undefined;
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(toBridgeString(data));
  } catch {
    return null;
  }
  if (
    !isBridgeRecord(rawParsed) ||
    typeof rawParsed["id"] !== "number" ||
    typeof rawParsed["method"] !== "string"
  ) {
    return null;
  }
  return {
    id: rawParsed["id"],
    method: rawParsed["method"],
    params: isBridgeRecord(rawParsed["params"]) ? rawParsed["params"] : undefined,
  };
}

type RpcMethodHandler = (params: Record<string, unknown>) => Promise<unknown>;

function buildRpcHandlers(
  handle: SpanaBridgeHandle,
  state: BridgeRuntimeState,
): Record<string, RpcMethodHandler> {
  return {
    ping: () => Promise.resolve({ pong: true, ts: Date.now() }),
    query: (params) => Promise.resolve(handle.query(asBridgeSelector(params["selector"]))),
    scrollIntoView: (params) =>
      Promise.resolve(handle.scrollIntoView(asBridgeSelector(params["selector"]))),
    evaluate: (params) =>
      handle.evaluate(
        typeof params["script"] === "string" ? params["script"] : "",
        Boolean(params["isFunction"]),
        Array.isArray(params["args"]) ? params["args"] : [],
      ),
    dispatch: (params) =>
      Promise.resolve(
        handle.dispatch(
          asBridgeSelector(params["selector"]),
          toBridgeString(params["eventType"]),
          isBridgeRecord(params["eventInit"]) ? params["eventInit"] : {},
        ),
      ),
    tap: (params) => Promise.resolve(handle.tap(asBridgeSelector(params["selector"]))),
    setStorage: async (params) => {
      await handle.setStorage(params);
      return true;
    },
    clearStorage: async (params) => {
      await handle.clearStorage(params);
      return true;
    },
    idle: async (params) => {
      await handle.idle({
        timeout: typeof params["timeout"] === "number" ? params["timeout"] : undefined,
        quietPeriodMs:
          typeof params["quietPeriodMs"] === "number" ? params["quietPeriodMs"] : undefined,
      });
      return true;
    },
    mockNetwork: (params) => {
      handle.mockNetwork(
        asBridgeMatcher(params["matcher"]),
        asBridgeMockResponse(params["response"]),
      );
      return Promise.resolve(true);
    },
    blockNetwork: (params) => {
      handle.blockNetwork(asBridgeMatcher(params["matcher"]));
      return Promise.resolve(true);
    },
    clearNetworkMocks: () => {
      handle.clearNetworkMocks();
      return Promise.resolve(true);
    },
    getConsoleLogs: () => Promise.resolve([...state.consoleLogs]),
    getJSErrors: () => Promise.resolve([...state.jsErrors]),
  };
}

interface BridgeSocketController {
  isConnected(): boolean;
  send(payload: Record<string, unknown>): void;
  close(): void;
}

function createBridgeSocketController(config: {
  url: string;
  reconnectDelayMs: number;
  WsCtor: SpanaBridgeClientOptions["WebSocketImpl"];
  win: BridgeDomWindowLike | undefined;
  meta: Record<string, unknown> | undefined;
  onRequest: (req: BridgeRequestMessage) => Promise<void>;
}): BridgeSocketController {
  let ws: BridgeSocketLike | null = null;
  let connected = false;
  let destroyed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (destroyed || config.reconnectDelayMs <= 0 || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectSocket();
    }, config.reconnectDelayMs);
  };

  const attachSocketListeners = (socket: BridgeSocketLike) => {
    socket.addEventListener("open", () => {
      connected = true;
      socket.send(
        JSON.stringify({
          type: "hello",
          meta: {
            userAgent: config.win?.navigator?.userAgent,
            href: config.win?.location?.href,
            ...config.meta,
          },
        }),
      );
    });
    socket.addEventListener("message", (event: unknown) => {
      const parsed = parseBridgeSocketMessage(event);
      if (parsed) void config.onRequest(parsed);
    });
    socket.addEventListener("close", () => {
      connected = false;
      if (ws === socket) ws = null;
      scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      // close event will trigger reconnect
    });
  };

  const connectSocket = () => {
    if (destroyed || !config.WsCtor) return;
    try {
      const socket: BridgeSocketLike = new config.WsCtor(config.url);
      ws = socket;
      attachSocketListeners(socket);
    } catch {
      scheduleReconnect();
    }
  };

  connectSocket();

  return {
    isConnected: () => connected,
    send: (payload) => {
      if (ws && connected) ws.send(JSON.stringify(payload));
    },
    close: () => {
      destroyed = true;
      connected = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {}
        ws = null;
      }
    },
  };
}

function resolveBridgeConnectionOptions(options: SpanaBridgeClientOptions) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 9333;
  return {
    url: options.url ?? `ws://${host}:${port}`,
    reconnectDelayMs: options.reconnectDelayMs ?? 500,
    WsCtor: options.WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined),
  };
}

function resolveBridgeEnv(options: SpanaBridgeClientOptions) {
  const defaultWin: unknown = typeof window !== "undefined" ? window : globalThis;
  const win: BridgeDomWindowLike | undefined =
    options.env?.window ?? (isBridgeRecord(defaultWin) ? defaultWin : undefined);
  const defaultDoc: unknown = typeof document !== "undefined" ? document : undefined;
  const doc: BridgeDomDocumentLike | undefined =
    options.env?.document ?? (isBridgeRecord(defaultDoc) ? defaultDoc : undefined);
  return { win, doc, ...resolveBridgeConnectionOptions(options) };
}

/**
 * Initialize the opt-in `spana-bridge` inside a test build of a web, Capacitor,
 * Electron, or Electrobun app. Connects back to Spana's runner over WebSocket
 * and provides millisecond DOM queries, idle detection, storage injection,
 * network mocking, and console/error capture.
 */
export function initSpanaBridge(options: SpanaBridgeClientOptions = {}): SpanaBridgeHandle {
  const { win, doc, WsCtor, url, reconnectDelayMs } = resolveBridgeEnv(options);
  const state: BridgeRuntimeState = {
    inFlightRequests: 0,
    lastMutationAt: Date.now(),
    appReady: true,
    appReadyCheck: null,
    networkMocks: [],
    consoleLogs: [],
    jsErrors: [],
  };

  const cleanups: Array<() => void> = [
    installFetchInterceptor(win, state),
    installXhrInterceptor(win, state),
    installConsoleInterceptor(win, state.consoleLogs),
    installErrorListeners(win, state.jsErrors),
    installMutationTracker(doc, () => {
      state.lastMutationAt = Date.now();
    }),
  ];

  const handle: SpanaBridgeHandle = {
    url,
    isConnected: () => socketController.isConnected(),
    query: (selector) => {
      const domMatches = findDomHits(doc, selector).map((hit) => hitToMatch(win, doc, hit));
      const wasmMatches = queryWasmTree(win, doc, selector);
      return wasmMatches.length > 0 ? [...domMatches, ...wasmMatches] : domMatches;
    },
    scrollIntoView: (selector) => scrollElementIntoView(win, doc, selector),
    evaluate: evaluateScript,
    dispatch: (selector, eventType, eventInit = {}) =>
      dispatchDomEvent(win, doc, selector, eventType, eventInit),
    tap: (selector) => performDomTap(win, doc, selector),
    setStorage: (entries) => applyStorageEntries(win, doc, options.storageAdapter, entries),
    clearStorage: (opts) => clearBridgeStorage(win, doc, options.storageAdapter, opts),
    idle: (opts) => waitForBridgeIdle(win, doc, state, opts),
    setReady: (ready) => {
      state.appReady = ready;
      state.appReadyCheck = null;
      if (win) win.__SPANA_APP_READY__ = ready;
    },
    setReadyCheck: (fn) => {
      state.appReadyCheck = fn;
      if (win) win.__SPANA_APP_READY__ = fn ?? state.appReady;
    },
    mockNetwork: (matcher, response) => {
      state.networkMocks.push({ kind: "mock", match: compileMatcher(matcher), response });
    },
    blockNetwork: (matcher) => {
      state.networkMocks.push({ kind: "block", match: compileMatcher(matcher) });
    },
    clearNetworkMocks: () => {
      state.networkMocks.length = 0;
    },
    getConsoleLogs: () => [...state.consoleLogs],
    getJSErrors: () => [...state.jsErrors],
    destroy: () => {
      socketController.close();
      for (const cleanup of cleanups) cleanup();
    },
  };

  const rpcHandlers = buildRpcHandlers(handle, state);
  const handleRequest = async (req: BridgeRequestMessage): Promise<void> => {
    try {
      if (req.method === "reload") {
        socketController.send({ id: req.id, result: true });
        setTimeout(() => win?.location?.reload?.(), 5);
        return;
      }
      const handler = Object.hasOwn(rpcHandlers, req.method) ? rpcHandlers[req.method] : undefined;
      if (!handler) {
        throw new Error(`Unknown spana-bridge method: ${req.method}`);
      }
      const result = await handler(req.params ?? {});
      socketController.send({ id: req.id, result });
    } catch (error) {
      socketController.send({ id: req.id, error: getErrorMessage(error) });
    }
  };

  const socketController = createBridgeSocketController({
    url,
    reconnectDelayMs,
    WsCtor,
    win,
    meta: options.meta,
    onRequest: handleRequest,
  });

  if (win && typeof win === "object") {
    win.__SPANA_BRIDGE__ = handle;
  }

  return handle;
}
