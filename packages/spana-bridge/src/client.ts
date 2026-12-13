import { evaluateScript } from "./eval-script.js";
import type {
  BridgeClearStorageOptions,
  BridgeConsoleLog,
  BridgeElementMatch,
  BridgeJSError,
  BridgeMockResponse,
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
  readonly CustomEvent?: new (type: string, init?: Record<string, unknown>) => Event;
  readonly Event?: new (type: string, init?: Record<string, unknown>) => Event;
  readonly PointerEvent?: new (type: string, init?: Record<string, unknown>) => Event;
  readonly MouseEvent?: new (type: string, init?: Record<string, unknown>) => Event;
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

function asBridgeSelector(value: unknown): BridgeSelector {
  if (typeof value === "string") return value;
  if (isBridgeRecord(value)) {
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
    const pt = value["point"];
    if (isBridgeRecord(pt) && typeof pt["x"] === "number" && typeof pt["y"] === "number") {
      return { point: { x: pt["x"], y: pt["y"] } };
    }
  }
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
  const nodes = Array.from(root.querySelectorAll("*"));
  for (const el of nodes) {
    if (el.shadowRoot) {
      collectSearchRoots(el.shadowRoot, offsetX, offsetY, true, inIframe, out);
    }
    if (el.tagName === "IFRAME") {
      try {
        const frameDoc = el.contentDocument;
        if (frameDoc) {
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
        }
      } catch {
        // Cross-origin iframe — cannot pierce from JS
      }
    }
  }
}

function findDomHits(doc: BridgeDomDocumentLike | undefined, selector: BridgeSelector): DomHit[] {
  if (!doc) return [];
  if (typeof selector === "object" && "point" in selector) {
    const el =
      typeof doc.elementFromPoint === "function"
        ? doc.elementFromPoint(selector.point.x, selector.point.y)
        : null;
    return el ? [{ el, offsetX: 0, offsetY: 0, inShadow: false, inIframe: false }] : [];
  }

  const roots: SearchRootContext[] = [];
  collectSearchRoots(doc, 0, 0, false, false, roots);

  const hits: DomHit[] = [];
  const seen = new Set<BridgeDomElementLike>();
  const pushHit = (el: BridgeDomElementLike, ctx: SearchRootContext) => {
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
    const root = ctx.root;
    if (typeof root.querySelectorAll !== "function") continue;

    if (typeof selector === "object" && "testID" in selector) {
      const escaped = escapeAttrValue(selector.testID);
      for (const el of Array.from(
        root.querySelectorAll(`[data-testid="${escaped}"], [testID="${escaped}"]`),
      )) {
        pushHit(el, ctx);
      }
    } else if (typeof selector === "object" && "accessibilityLabel" in selector) {
      const escaped = escapeAttrValue(selector.accessibilityLabel);
      for (const el of Array.from(root.querySelectorAll(`[aria-label="${escaped}"]`))) {
        pushHit(el, ctx);
      }
    } else if (typeof selector === "object" && "role" in selector) {
      const targetRole = selector.role.toLowerCase();
      const targetName = selector.name?.toLowerCase();
      const all = Array.from(root.querySelectorAll("*"));
      for (const node of all) {
        const attrRole = (node.getAttribute?.("role") ?? "").toLowerCase();
        const tag = (node.tagName ?? "").toLowerCase();
        const implicitRole =
          attrRole ||
          (tag === "button" && "button") ||
          (tag === "a" && "link") ||
          (tag === "input" && "textbox") ||
          "";
        if (implicitRole !== targetRole) continue;
        if (targetName) {
          const label = (
            node.getAttribute?.("aria-label") ??
            node.innerText ??
            node.textContent ??
            ""
          ).toLowerCase();
          if (!label.includes(targetName)) continue;
        }
        pushHit(node, ctx);
      }
    } else {
      const needle = (typeof selector === "string" ? selector : selector.text).toLowerCase();
      const all = Array.from(root.querySelectorAll("*"));
      for (const node of all) {
        let directText = "";
        const children = node.childNodes ?? [];
        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          if (child?.nodeType === 3) {
            directText += child.textContent ?? "";
          }
        }
        const trimmed = directText.trim().toLowerCase();
        const inputVal =
          node.tagName === "INPUT" || node.tagName === "BUTTON"
            ? toBridgeString(node.value).toLowerCase()
            : "";
        if ((trimmed && trimmed.includes(needle)) || (inputVal && inputVal.includes(needle))) {
          pushHit(node, ctx);
        }
      }
    }
  }
  return hits;
}

function hitToMatch(
  win: BridgeDomWindowLike | undefined,
  doc: BridgeDomDocumentLike | undefined,
  hit: DomHit,
): BridgeElementMatch {
  const el = hit.el;
  const rect =
    typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { x: 0, y: 0, width: 0, height: 0 };

  const style =
    win && typeof win.getComputedStyle === "function"
      ? win.getComputedStyle(el)
      : { display: "block", visibility: "visible", opacity: "1", cursor: "auto" };

  const rectWidth = rect.width ?? 0;
  const rectHeight = rect.height ?? 0;
  const visible =
    rectWidth > 0 &&
    rectHeight > 0 &&
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    Number.parseFloat(style.opacity || "1") !== 0;

  const tag = typeof el.tagName === "string" ? el.tagName.toLowerCase() : undefined;
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
  const clickable =
    tag === "button" ||
    tag === "a" ||
    tag === "input" ||
    tag === "select" ||
    tag === "textarea" ||
    role === "button" ||
    role === "link" ||
    role === "tab" ||
    typeof el.onclick === "function" ||
    style.cursor === "pointer";

  const attrs: Record<string, string> = {};
  if (el.attributes) {
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes[i];
      if (a?.name) attrs[a.name] = toBridgeString(a.value);
    }
  }

  const text = (el.innerText ?? el.textContent ?? "").trim() || undefined;
  const value =
    tag === "input" || tag === "textarea" || tag === "select"
      ? toBridgeString(el.value)
      : undefined;

  const match: BridgeElementMatch = {
    id:
      (typeof el.getAttribute === "function"
        ? el.getAttribute("data-testid") || el.getAttribute("testID")
        : undefined) || undefined,
    tag,
    text,
    value,
    accessibilityLabel:
      (typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : undefined) ||
      undefined,
    rect: {
      x: (rect.x ?? rect.left ?? 0) + hit.offsetX,
      y: (rect.y ?? rect.top ?? 0) + hit.offsetY,
      width: rectWidth,
      height: rectHeight,
    },
    scrollX: win?.scrollX ?? win?.pageXOffset ?? 0,
    scrollY: win?.scrollY ?? win?.pageYOffset ?? 0,
    devicePixelRatio: win?.devicePixelRatio ?? 1,
    viewportWidth:
      win?.visualViewport?.width ?? win?.innerWidth ?? doc?.documentElement?.clientWidth ?? 0,
    viewportHeight:
      win?.visualViewport?.height ?? win?.innerHeight ?? doc?.documentElement?.clientHeight ?? 0,
    visible,
    enabled:
      !(typeof el.hasAttribute === "function" && el.hasAttribute("disabled")) &&
      (typeof el.getAttribute !== "function" || el.getAttribute("aria-disabled") !== "true"),
    clickable,
    focused: doc?.activeElement === el,
    attributes: Object.keys(attrs).length > 0 ? attrs : undefined,
  };
  if (hit.inShadow) match.inShadowDom = true;
  if (hit.inIframe) match.inIframe = true;
  return match;
}

/**
 * Initialize the opt-in `spana-bridge` inside a test build of a web, Capacitor,
 * Electron, or Electrobun app. Connects back to Spana's runner over WebSocket
 * and provides millisecond DOM queries, idle detection, storage injection,
 * network mocking, and console/error capture.
 */
export function initSpanaBridge(options: SpanaBridgeClientOptions = {}): SpanaBridgeHandle {
  const defaultWin: unknown = typeof window !== "undefined" ? window : globalThis;
  const win: BridgeDomWindowLike | undefined =
    options.env?.window ?? (isBridgeRecord(defaultWin) ? defaultWin : undefined);
  const defaultDoc: unknown = typeof document !== "undefined" ? document : undefined;
  const doc: BridgeDomDocumentLike | undefined =
    options.env?.document ?? (isBridgeRecord(defaultDoc) ? defaultDoc : undefined);
  const WsCtor =
    options.WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);

  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 9333;
  const url = options.url ?? `ws://${host}:${port}`;
  const reconnectDelayMs = options.reconnectDelayMs ?? 500;

  let ws: BridgeSocketLike | null = null;
  let connected = false;
  let destroyed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Track in-flight network requests for `idle()`
  let inFlightRequests = 0;
  let lastMutationAt = Date.now();
  const networkMocks: NetworkMockRule[] = [];
  const consoleLogs: BridgeConsoleLog[] = [];
  const jsErrors: BridgeJSError[] = [];

  // ── Instrument fetch ──────────────────────────────────────────────────
  const originalFetch = typeof win?.fetch === "function" ? win.fetch.bind(win) : undefined;
  if (originalFetch && win) {
    win.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const rule = networkMocks.find((r) => r.match(reqUrl));
      if (rule) {
        if (rule.kind === "block") {
          throw new TypeError(`Blocked by spana-bridge: ${reqUrl}`);
        }
        const resp = rule.response ?? {};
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

      inFlightRequests++;
      try {
        return await originalFetch(input, init);
      } finally {
        inFlightRequests = Math.max(0, inFlightRequests - 1);
      }
    };
  }

  // ── Instrument XMLHttpRequest ─────────────────────────────────────────
  const OriginalXHR = win?.XMLHttpRequest;
  const xhrProto = OriginalXHR?.prototype;
  const originalXhrOpen = xhrProto ? Reflect.get(xhrProto, "open") : undefined;
  const originalXhrSend = xhrProto ? Reflect.get(xhrProto, "send") : undefined;
  if (xhrProto && typeof originalXhrOpen === "function" && typeof originalXhrSend === "function") {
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
      const rule = networkMocks.find((r) => r.match(reqUrl));
      if (rule) {
        if (rule.kind === "block") {
          setTimeout(() => {
            if (typeof this.onerror === "function") this.onerror(new Event("error"));
          }, 0);
          return;
        }
        const resp = rule.response ?? {};
        const text = resp.json !== undefined ? JSON.stringify(resp.json) : (resp.body ?? "");
        Object.defineProperty(this, "readyState", { configurable: true, value: 4 });
        Object.defineProperty(this, "status", { configurable: true, value: resp.status ?? 200 });
        Object.defineProperty(this, "responseText", { configurable: true, value: text });
        Object.defineProperty(this, "response", { configurable: true, value: text });
        setTimeout(() => {
          if (typeof this.onreadystatechange === "function") this.onreadystatechange();
          if (typeof this.onload === "function") this.onload();
        }, 0);
        return;
      }

      inFlightRequests++;
      const done = () => {
        inFlightRequests = Math.max(0, inFlightRequests - 1);
      };
      this.addEventListener?.("loadend", done, { once: true });
      Reflect.apply(originalXhrSend, this, [body]);
    };
  }

  // ── Instrument console & errors ───────────────────────────────────────
  const originalConsole: Partial<
    Record<"log" | "warn" | "error" | "info" | "debug", (...args: unknown[]) => void>
  > = {};
  const consoleObj = win?.console;
  if (consoleObj) {
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      const fn = consoleObj[level];
      if (typeof fn === "function") {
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
    }
  }

  const onWindowError = (event: unknown) => {
    const rec = isBridgeRecord(event) ? event : {};
    const errRec = isBridgeRecord(rec["error"]) ? rec["error"] : undefined;
    jsErrors.push({
      name: typeof errRec?.["name"] === "string" ? errRec["name"] : "Error",
      message: toBridgeString(rec["message"] ?? errRec?.["message"], "Unknown error"),
      stack: typeof errRec?.["stack"] === "string" ? errRec["stack"] : undefined,
    });
  };
  const onUnhandledRejection = (event: unknown) => {
    const rec = isBridgeRecord(event) ? event : {};
    const reason = rec["reason"];
    const reasonRec = isBridgeRecord(reason) ? reason : undefined;
    jsErrors.push({
      name: typeof reasonRec?.["name"] === "string" ? reasonRec["name"] : "UnhandledRejection",
      message: toBridgeString(reasonRec?.["message"] ?? reason, "Unhandled rejection"),
      stack: typeof reasonRec?.["stack"] === "string" ? reasonRec["stack"] : undefined,
    });
  };
  win?.addEventListener?.("error", onWindowError);
  win?.addEventListener?.("unhandledrejection", onUnhandledRejection);

  // ── Track DOM mutations for framework render settle ───────────────────
  let mutationObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined" && doc?.documentElement) {
    mutationObserver = new MutationObserver(() => {
      lastMutationAt = Date.now();
    });
    try {
      if (typeof Node !== "undefined" && doc.documentElement instanceof Node)
        mutationObserver.observe(doc.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
        });
    } catch {
      mutationObserver = null;
    }
  }

  // ── Core bridge operations ────────────────────────────────────────────
  const queryWasmTree = (selector: BridgeSelector): BridgeElementMatch[] => {
    const provider = win?.__SPANA_WASM_TREE__;
    if (!provider) return [];
    let nodes: BridgeWasmTreeNode[] = [];
    try {
      nodes = typeof provider === "function" ? provider() : provider;
    } catch {
      return [];
    }
    if (!Array.isArray(nodes) || nodes.length === 0) return [];
    const results: BridgeElementMatch[] = [];
    for (const node of nodes) {
      if (!node || typeof node !== "object" || !node.bounds) continue;
      const id = node.testID ?? node.id;
      const text = node.text ?? node.label ?? "";
      const role = node.role;
      let matched = false;
      if (typeof selector === "string") {
        matched = id === selector || text === selector;
      } else if ("testID" in selector) {
        matched = id === selector.testID;
      } else if ("text" in selector) {
        matched = text.includes(selector.text);
      } else if ("accessibilityLabel" in selector) {
        matched =
          node.label === selector.accessibilityLabel || text === selector.accessibilityLabel;
      } else if ("role" in selector) {
        const roleOk = role?.toLowerCase() === selector.role.toLowerCase();
        const nameOk =
          !selector.name ||
          (typeof selector.name === "string"
            ? text.toLowerCase().includes(selector.name.toLowerCase()) ||
              (node.label ?? "").toLowerCase().includes(selector.name.toLowerCase())
            : true);
        matched = roleOk && nameOk;
      }
      if (!matched) continue;
      let ox = 0;
      let oy = 0;
      if (node.canvasSelector && doc && typeof doc.querySelector === "function") {
        const canvas = doc.querySelector(node.canvasSelector);
        if (canvas && typeof canvas.getBoundingClientRect === "function") {
          const cr = canvas.getBoundingClientRect();
          ox = cr.left ?? cr.x ?? 0;
          oy = cr.top ?? cr.y ?? 0;
        }
      }
      results.push({
        id,
        tag: "wasm-node",
        role,
        text: text || undefined,
        value: node.value,
        accessibilityLabel: node.label,
        rect: {
          x: (node.bounds.x ?? 0) + ox,
          y: (node.bounds.y ?? 0) + oy,
          width: node.bounds.width ?? 0,
          height: node.bounds.height ?? 0,
        },
        scrollX: win?.scrollX ?? 0,
        scrollY: win?.scrollY ?? 0,
        devicePixelRatio: win?.devicePixelRatio ?? 1,
        viewportWidth: win?.innerWidth ?? 0,
        viewportHeight: win?.innerHeight ?? 0,
        visible:
          node.visible !== false && (node.bounds.width ?? 0) > 0 && (node.bounds.height ?? 0) > 0,
        enabled: node.enabled !== false,
        clickable: node.clickable ?? role === "button",
        attributes: node.attributes,
      });
    }
    return results;
  };

  const query = (selector: BridgeSelector): BridgeElementMatch[] => {
    const domMatches = findDomHits(doc, selector).map((hit) => hitToMatch(win, doc, hit));
    const wasmMatches = queryWasmTree(selector);
    return wasmMatches.length > 0 ? [...domMatches, ...wasmMatches] : domMatches;
  };

  const scrollIntoView = (selector: BridgeSelector): BridgeElementMatch | null => {
    const hits = findDomHits(doc, selector);
    const hit = hits[hits.length - 1];
    if (!hit) return null;
    if (typeof hit.el.scrollIntoView === "function") {
      try {
        hit.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        try {
          hit.el.scrollIntoView(true);
        } catch {}
      }
    }
    return hitToMatch(win, doc, hit);
  };

  const evaluate = evaluateScript;

  const dispatch = (
    selector: BridgeSelector,
    eventType: string,
    eventInit: Record<string, unknown> = {},
  ): boolean => {
    const hit = findDomHits(doc, selector)[0];
    const el = hit?.el;
    if (!el || typeof el.dispatchEvent !== "function") return false;
    const EventCtor = win?.CustomEvent ?? win?.Event ?? Event;
    const evt = new EventCtor(eventType, { bubbles: true, cancelable: true, ...eventInit });
    return el.dispatchEvent(evt);
  };

  const tap = (selector: BridgeSelector): boolean => {
    const hits = findDomHits(doc, selector);
    const el = hits[hits.length - 1]?.el;
    if (!el) return false;
    if (typeof el.scrollIntoView === "function") {
      try {
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      } catch {}
    }
    const rect =
      typeof el.getBoundingClientRect === "function"
        ? el.getBoundingClientRect()
        : { left: 0, top: 0, width: 0, height: 0 };
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: (rect.left ?? 0) + (rect.width ?? 0) / 2,
      clientY: (rect.top ?? 0) + (rect.height ?? 0) / 2,
    };
    if (typeof win?.PointerEvent === "function") {
      try {
        el.dispatchEvent?.(new win.PointerEvent("pointerdown", init));
      } catch {}
    }
    if (typeof win?.MouseEvent === "function") {
      try {
        el.dispatchEvent?.(new win.MouseEvent("mousedown", init));
      } catch {}
    }
    if (typeof el.focus === "function") {
      try {
        el.focus();
      } catch {}
    }
    if (typeof win?.PointerEvent === "function") {
      try {
        el.dispatchEvent?.(new win.PointerEvent("pointerup", init));
      } catch {}
    }
    if (typeof win?.MouseEvent === "function") {
      try {
        el.dispatchEvent?.(new win.MouseEvent("mouseup", init));
      } catch {}
    }
    if (typeof el.click === "function") {
      el.click();
    } else if (typeof win?.MouseEvent === "function") {
      el.dispatchEvent?.(new win.MouseEvent("click", init));
    }
    return true;
  };

  const setStorage = async (entries: BridgeStorageEntries): Promise<void> => {
    if (entries.localStorage && win?.localStorage) {
      for (const [k, v] of Object.entries(entries.localStorage)) {
        win.localStorage.setItem(k, v);
      }
    }
    if (entries.sessionStorage && win?.sessionStorage) {
      for (const [k, v] of Object.entries(entries.sessionStorage)) {
        win.sessionStorage.setItem(k, v);
      }
    }
    if (entries.cookies && doc) {
      for (const cookie of entries.cookies) {
        const path = cookie.path ? `; path=${cookie.path}` : "; path=/";
        const domain = cookie.domain ? `; domain=${cookie.domain}` : "";
        doc.cookie = `${encodeURIComponent(cookie.name)}=${encodeURIComponent(cookie.value)}${path}${domain}`;
      }
    }
    if (entries.capacitorPreferences) {
      if (options.storageAdapter?.setPreferences) {
        await options.storageAdapter.setPreferences(entries.capacitorPreferences);
      } else {
        const prefs = win?.Capacitor?.Plugins?.Preferences;
        if (prefs?.set) {
          await Promise.all(
            Object.entries(entries.capacitorPreferences).map(([key, value]) =>
              Promise.resolve(prefs.set?.({ key, value })),
            ),
          );
        }
      }
    }
  };

  const clearStorage = async (opts: BridgeClearStorageOptions = {}): Promise<void> => {
    if (opts.localStorage !== false && win?.localStorage) {
      try {
        win.localStorage.clear();
      } catch {}
    }
    if (opts.sessionStorage !== false && win?.sessionStorage) {
      try {
        win.sessionStorage.clear();
      } catch {}
    }
    if (opts.cookies !== false && doc && typeof doc.cookie === "string") {
      const pairs = doc.cookie.split(";");
      for (const pair of pairs) {
        const eqIdx = pair.indexOf("=");
        const name = (eqIdx >= 0 ? pair.slice(0, eqIdx) : pair).trim();
        if (name) {
          doc.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
        }
      }
    }
    if (opts.indexedDB !== false && win?.indexedDB?.databases) {
      try {
        const dbs = await win.indexedDB.databases();
        for (const db of dbs) {
          if (db.name) {
            win.indexedDB.deleteDatabase(db.name);
          }
        }
      } catch {}
    }
    if (opts.capacitorPreferences !== false) {
      if (options.storageAdapter?.clearPreferences) {
        await options.storageAdapter.clearPreferences();
      } else if (win?.Capacitor?.Plugins?.Preferences?.clear) {
        await win.Capacitor.Plugins.Preferences.clear();
      }
    }
  };

  const hasRunningAnimations = (): boolean => {
    if (typeof doc?.getAnimations !== "function") return false;
    try {
      const animations: unknown = doc.getAnimations();
      if (!Array.isArray(animations)) return false;
      return animations.some((anim) => {
        if (!isBridgeRecord(anim) || anim["playState"] !== "running") return false;
        // Ignore infinite decorative spinners/pulses so idle() never deadlocks
        const effect = anim["effect"];
        const getTiming = isBridgeRecord(effect) ? effect["getComputedTiming"] : undefined;
        const timing =
          typeof getTiming === "function" ? Reflect.apply(getTiming, effect, []) : undefined;
        const iterations = isBridgeRecord(timing) ? timing["iterations"] : undefined;
        return iterations !== Number.POSITIVE_INFINITY;
      });
    } catch {
      return false;
    }
  };

  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
      if (typeof win?.requestAnimationFrame === "function") {
        win.requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 16);
      }
    });

  let appReady = true;
  let appReadyCheck: (() => boolean) | null = null;

  const isAppReady = (): boolean => {
    if (appReadyCheck) {
      try {
        return appReadyCheck();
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
    return appReady;
  };

  const setReady = (ready: boolean): void => {
    appReady = ready;
    appReadyCheck = null;
    if (win) {
      win.__SPANA_APP_READY__ = ready;
    }
  };

  const setReadyCheck = (fn: (() => boolean) | null): void => {
    appReadyCheck = fn;
    if (win) {
      win.__SPANA_APP_READY__ = fn ?? appReady;
    }
  };

  const idle = async (opts?: { timeout?: number; quietPeriodMs?: number }): Promise<void> => {
    const timeout = opts?.timeout ?? 5000;
    const quietPeriodMs = opts?.quietPeriodMs ?? 50;
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      const noNetwork = inFlightRequests === 0;
      const noAnim = !hasRunningAnimations();
      const domQuiet = Date.now() - lastMutationAt >= quietPeriodMs;
      const ready = isAppReady();

      if (noNetwork && noAnim && domQuiet && ready) {
        // Wait two frames to let React / Vue / Svelte flush effects & paints
        await nextFrame();
        await nextFrame();
        if (inFlightRequests === 0 && !hasRunningAnimations() && isAppReady()) {
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  const mockNetwork = (matcher: BridgeSerializedMatcher, response: BridgeMockResponse): void => {
    networkMocks.push({ kind: "mock", match: compileMatcher(matcher), response });
  };

  const blockNetwork = (matcher: BridgeSerializedMatcher): void => {
    networkMocks.push({ kind: "block", match: compileMatcher(matcher) });
  };

  const clearNetworkMocks = (): void => {
    networkMocks.length = 0;
  };

  // ── WebSocket RPC dispatch ────────────────────────────────────────────
  const handleRequest = async (req: BridgeRequestMessage): Promise<void> => {
    const send = (payload: Record<string, unknown>) => {
      if (ws && connected) {
        ws.send(JSON.stringify(payload));
      }
    };

    try {
      const params = req.params ?? {};
      let result: unknown;
      switch (req.method) {
        case "ping":
          result = { pong: true, ts: Date.now() };
          break;
        case "query":
          result = query(asBridgeSelector(params["selector"]));
          break;
        case "scrollIntoView":
          result = scrollIntoView(asBridgeSelector(params["selector"]));
          break;
        case "evaluate":
          result = await evaluate(
            typeof params["script"] === "string" ? params["script"] : "",
            Boolean(params["isFunction"]),
            Array.isArray(params["args"]) ? params["args"] : [],
          );
          break;
        case "dispatch":
          result = dispatch(
            asBridgeSelector(params["selector"]),
            toBridgeString(params["eventType"]),
            isBridgeRecord(params["eventInit"]) ? params["eventInit"] : {},
          );
          break;
        case "tap":
          result = tap(asBridgeSelector(params["selector"]));
          break;
        case "setStorage":
          await setStorage(params);
          result = true;
          break;
        case "clearStorage":
          await clearStorage(params);
          result = true;
          break;
        case "reload":
          send({ id: req.id, result: true });
          setTimeout(() => win?.location?.reload?.(), 5);
          return;
        case "idle":
          await idle({
            timeout: typeof params["timeout"] === "number" ? params["timeout"] : undefined,
            quietPeriodMs:
              typeof params["quietPeriodMs"] === "number" ? params["quietPeriodMs"] : undefined,
          });
          result = true;
          break;
        case "mockNetwork":
          mockNetwork(asBridgeMatcher(params["matcher"]), asBridgeMockResponse(params["response"]));
          result = true;
          break;
        case "blockNetwork":
          blockNetwork(asBridgeMatcher(params["matcher"]));
          result = true;
          break;
        case "clearNetworkMocks":
          clearNetworkMocks();
          result = true;
          break;
        case "getConsoleLogs":
          result = [...consoleLogs];
          break;
        case "getJSErrors":
          result = [...jsErrors];
          break;
        default:
          throw new Error(`Unknown spana-bridge method: ${req.method}`);
      }
      send({ id: req.id, result });
    } catch (error) {
      send({
        id: req.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const connectSocket = () => {
    if (destroyed || !WsCtor) return;
    try {
      const socket: BridgeSocketLike = new WsCtor(url);
      ws = socket;

      socket.addEventListener("open", () => {
        connected = true;
        socket.send(
          JSON.stringify({
            type: "hello",
            meta: {
              userAgent: win?.navigator?.userAgent,
              href: win?.location?.href,
              ...options.meta,
            },
          }),
        );
      });

      socket.addEventListener("message", (event: unknown) => {
        const data = isBridgeRecord(event) ? event["data"] : undefined;
        const raw = toBridgeString(data);
        let rawParsed: unknown;
        try {
          rawParsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (
          isBridgeRecord(rawParsed) &&
          typeof rawParsed["id"] === "number" &&
          typeof rawParsed["method"] === "string"
        ) {
          const parsed: BridgeRequestMessage = {
            id: rawParsed["id"],
            method: rawParsed["method"],
            params: isBridgeRecord(rawParsed["params"]) ? rawParsed["params"] : undefined,
          };
          void handleRequest(parsed);
        }
      });

      const scheduleReconnect = () => {
        connected = false;
        if (ws === socket) ws = null;
        if (!destroyed && reconnectDelayMs > 0 && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectSocket();
          }, reconnectDelayMs);
        }
      };

      socket.addEventListener("close", scheduleReconnect);
      socket.addEventListener("error", () => {
        // close event will trigger reconnect
      });
    } catch {
      if (!destroyed && reconnectDelayMs > 0 && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectSocket();
        }, reconnectDelayMs);
      }
    }
  };

  connectSocket();

  const destroy = () => {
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
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    if (originalFetch && win) {
      win.fetch = originalFetch;
    }
    if (
      xhrProto &&
      typeof originalXhrOpen === "function" &&
      typeof originalXhrSend === "function"
    ) {
      Reflect.set(xhrProto, "open", originalXhrOpen);
      Reflect.set(xhrProto, "send", originalXhrSend);
    }
    if (consoleObj) {
      for (const level of ["log", "warn", "error", "info", "debug"] as const) {
        const fn = originalConsole[level];
        if (fn) consoleObj[level] = fn;
      }
    }
    win?.removeEventListener?.("error", onWindowError);
    win?.removeEventListener?.("unhandledrejection", onUnhandledRejection);
  };

  const handle: SpanaBridgeHandle = {
    url,
    isConnected: () => connected,
    query,
    scrollIntoView,
    evaluate,
    dispatch,
    tap,
    setStorage,
    clearStorage,
    idle,
    setReady,
    setReadyCheck,
    mockNetwork,
    blockNetwork,
    clearNetworkMocks,
    getConsoleLogs: () => [...consoleLogs],
    getJSErrors: () => [...jsErrors],
    destroy,
  };

  if (win && typeof win === "object") {
    win.__SPANA_BRIDGE__ = handle;
  }

  return handle;
}
