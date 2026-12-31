import { Option, Predicate, Schema } from "effect";
import { ifDefined, ifTruthy } from "../core/compact.js";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { PAGE_NATIVE } from "../drivers/virtual-clock.js";
import type { Selector } from "../schemas/selector.js";
import {
  buildDomFillScript,
  buildDomFocusScript,
  buildDomQueryScript,
  buildDomScrollIntoViewScript,
  buildDomTapScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForMatchScript,
  buildDomWaitForSelectorScript,
  buildInjectedCallScript,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  SPANA_RUNTIME_MISSING_SENTINEL,
  type BatchRunResponse,
  type BatchStepOp,
  type DomChannel,
  type DomClearStorageOptions,
  type DomElementMatch,
  type DomFillOptions,
  type DomIdleOptions,
  type DomStorageEntries,
  type DomTargetInfo,
  type DomWaitForHiddenOptions,
  type DomWaitForMatchOptions,
  type DomWaitForMatchResult,
  type DomWaitForSelectorOptions,
} from "./dom-channel.js";
import { serializeEvaluateArg } from "./dom-channel-serialize.js";

interface BidiWebSocketEvent {
  readonly data?: unknown;
  readonly message?: unknown;
}

export interface BidiWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: BidiWebSocketEvent) => void): void;
}

type BidiJsonPrimitive = string | number | boolean | null | undefined;
type BidiJsonValue = BidiJsonPrimitive | BidiJsonArray | BidiJsonObject;
type BidiJsonArray = readonly BidiJsonValue[];
export interface BidiJsonObject {
  [key: string]: BidiJsonValue;
}

type BidiRemotePlainValue =
  | BidiJsonPrimitive
  | bigint
  | BidiRemotePlainValue[]
  | BidiRemotePlainObject;

interface BidiRemotePlainObject {
  [key: string]: BidiRemotePlainValue;
}

const BidiMessageFromJson = Schema.fromJsonString(Schema.JsonObject);

function isJsonArray(value: Schema.Json | undefined): value is readonly Schema.Json[] {
  return Array.isArray(value);
}

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toBidiJsonValue(value: Schema.Json | undefined): BidiJsonValue {
  if (isJsonArray(value)) return value.map(toBidiJsonValue);
  if (isJsonObject(value)) return toBidiJsonObject(value);
  return value;
}

function defineObjectValue(out: object, key: string, value: unknown): void {
  // defineProperty: a "__proto__" key from the remote end must stay data, not set the prototype.
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

function toBidiJsonObject(value: Schema.Json | undefined): BidiJsonObject {
  const out: BidiJsonObject = {};
  if (!isJsonObject(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    defineObjectValue(out, k, toBidiJsonValue(v));
  }
  return out;
}

function stringifyObjectValue(value: object): string {
  if (Predicate.isError(value)) return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function stringifyEventField(event: BidiWebSocketEvent, field: "data" | "message"): string {
  const value = field === "message" ? (event.message ?? event) : event.data;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "object" && value !== null) {
    return stringifyObjectValue(value);
  }
  return "";
}

export type BidiWebSocketFactory = (url: string) => BidiWebSocketLike;

export interface WebDriverBidiClientOptions {
  /** W3C WebDriver BiDi WebSocket URL (e.g. `ws://127.0.0.1:9222/session/<id>`). */
  webSocketUrl: string;
  /** Optional browsing context ID (auto-discovered via `browsingContext.getTree` if omitted). */
  contextId?: string;
  /** Skip automatic `browsingContext.getTree` during `connect()` (use when calling `session.new` first). */
  skipAutoContext?: boolean;
  /** Command timeout in ms (default: 15_000). */
  commandTimeoutMs?: number;
  /** Custom WebSocket factory (for unit tests or custom transports). */
  createWebSocket?: BidiWebSocketFactory;
}

interface PendingCommand {
  resolve: (value: BidiJsonObject) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function jsonToPlainValue(value: Schema.Json | undefined): BidiRemotePlainValue {
  if (isJsonArray(value)) return value.map(jsonToPlainValue);
  if (!isJsonObject(value)) return value;
  const out: BidiRemotePlainObject = {};
  for (const [k, v] of Object.entries(value)) {
    defineObjectValue(out, k, jsonToPlainValue(v));
  }
  return out;
}

function deserializeBidiBigInt(raw: Schema.Json | undefined): bigint {
  try {
    return BigInt(typeof raw === "string" || typeof raw === "number" ? raw : "0");
  } catch {
    return 0n;
  }
}

function formatBidiKey(value: BidiRemotePlainValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null || value === undefined) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function deserializeBidiObjectPairs(entries: readonly Schema.Json[]): BidiRemotePlainObject {
  const out: BidiRemotePlainObject = {};
  for (const pair of entries) {
    if (!isJsonArray(pair) || pair.length < 2) continue;
    const rawKey = pair[0];
    const key = typeof rawKey === "string" ? rawKey : formatBidiKey(deserializeBidiJson(rawKey));
    defineObjectValue(out, key, deserializeBidiJson(pair[1]));
  }
  return out;
}

function deserializeBidiNumber(value: Schema.Json | undefined): BidiRemotePlainValue {
  if (value === "NaN") return Number.NaN;
  if (value === "Infinity") return Number.POSITIVE_INFINITY;
  if (value === "-Infinity") return Number.NEGATIVE_INFINITY;
  if (value === "-0") return -0;
  return jsonToPlainValue(value);
}

function deserializeBidiPrimitive(
  type: string,
  value: Schema.Json | undefined,
): BidiRemotePlainValue {
  switch (type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "bigint":
      return deserializeBidiBigInt(value);
    case "number":
      return deserializeBidiNumber(value);
    default:
      return jsonToPlainValue(value);
  }
}

const PRIMITIVE_BIDI_TYPES = new Set([
  "undefined",
  "null",
  "string",
  "boolean",
  "number",
  "bigint",
]);

function deserializeBidiJsonObject(obj: Schema.JsonObject): BidiRemotePlainValue {
  const type = obj["type"];
  if (typeof type === "string" && PRIMITIVE_BIDI_TYPES.has(type)) {
    return deserializeBidiPrimitive(type, obj["value"]);
  }
  if (type === "array" || type === "set") {
    return isJsonArray(obj["value"]) ? obj["value"].map(deserializeBidiJson) : [];
  }
  if (type === "object") {
    return isJsonArray(obj["value"]) ? deserializeBidiObjectPairs(obj["value"]) : {};
  }
  return "value" in obj ? jsonToPlainValue(obj["value"]) : jsonToPlainValue(obj);
}

function deserializeBidiJson(remote: Schema.Json | undefined): BidiRemotePlainValue {
  if (!isJsonObject(remote)) return jsonToPlainValue(remote);
  return deserializeBidiJsonObject(remote);
}

/**
 * Unwrap a W3C WebDriver BiDi `script.RemoteValue` into a plain JavaScript value.
 */
export function deserializeBidiRemoteValue(remote: unknown): unknown {
  if (!isRecord(remote)) return remote;
  const decoded = Schema.decodeUnknownOption(Schema.JsonObject)(remote);
  if (Option.isSome(decoded)) {
    return deserializeBidiJsonObject(decoded.value);
  }
  return "value" in remote ? remote["value"] : remote;
}

/**
 * Lightweight W3C WebDriver BiDi JSON-RPC over WebSocket client (works with Firefox BiDi,
 * ChromeDriver BiDi, GeckoDriver, and Safari/WebKit BiDi endpoints).
 */
export class WebDriverBidiClient {
  private readonly webSocketUrl: string;
  private readonly skipAutoContext: boolean;
  private readonly commandTimeoutMs: number;
  private readonly createWebSocket: BidiWebSocketFactory;
  private ws: BidiWebSocketLike | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCommand>();
  private eventListeners = new Map<string, Set<(params: BidiJsonObject) => void>>();
  private activeContextId: string | undefined;
  private connectInFlight: Promise<void> | undefined;

  constructor(options: WebDriverBidiClientOptions) {
    this.webSocketUrl = options.webSocketUrl;
    this.activeContextId = options.contextId;
    this.skipAutoContext = options.skipAutoContext ?? false;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 15_000;
    if (!Number.isFinite(this.commandTimeoutMs) || this.commandTimeoutMs < 0) {
      throw new RangeError("WebDriver BiDi commandTimeoutMs must be a finite non-negative number");
    }
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
  }

  get contextId(): string | undefined {
    return this.activeContextId;
  }

  setContextId(contextId: string | undefined): void {
    this.activeContextId = contextId;
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === 1;
  }

  connect(): Promise<void> {
    if (this.isConnected()) return Promise.resolve();
    this.connectInFlight ??= this.connectOnce().finally(() => {
      this.connectInFlight = undefined;
    });
    return this.connectInFlight;
  }

  private async connectOnce(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(this.webSocketUrl);
      this.ws = ws;
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      ws.addEventListener("open", () => done());
      ws.addEventListener("error", (ev) =>
        done(new Error(`BiDi WebSocket error: ${stringifyEventField(ev, "message")}`)),
      );
      ws.addEventListener("close", () => {
        done(new Error("WebDriver BiDi WebSocket closed before connect"));
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error("WebDriver BiDi WebSocket closed"));
        }
        this.pending.clear();
        this.ws = null;
      });
      ws.addEventListener("message", (ev) => {
        this.handleMessage(typeof ev.data === "string" ? ev.data : stringifyEventField(ev, "data"));
      });
      if (ws.readyState === 1) done();
    });

    if (!this.activeContextId && !this.skipAutoContext) {
      const tree = await this.send("browsingContext.getTree", {}).catch(() => null);
      const contexts: readonly unknown[] =
        isRecord(tree) && Array.isArray(tree["contexts"]) ? tree["contexts"] : [];
      const first = contexts[0];
      if (isRecord(first) && typeof first["context"] === "string" && first["context"]) {
        this.activeContextId = first["context"];
      }
    }
  }

  async disconnect(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("WebDriver BiDi client disconnected"));
    }
    this.pending.clear();
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }

  async send(method: string, params: BidiJsonObject = {}): Promise<BidiJsonObject> {
    const ws = this.ws;
    if (!ws) {
      throw new Error(`WebDriver BiDi client is not connected (attempted ${method})`);
    }
    const id = this.nextId++;
    return new Promise<BidiJsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `WebDriver BiDi command timed out (${method}) after ${this.commandTimeoutMs}ms`,
          ),
        );
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        throw error;
      }
    });
  }

  onEvent(method: string, listener: (params: BidiJsonObject) => void): () => void {
    let existing = this.eventListeners.get(method);
    if (!existing) {
      existing = new Set();
      this.eventListeners.set(method, existing);
    }
    const listeners = existing;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  async subscribe(events: string[], contexts?: string[]): Promise<void> {
    await this.send("session.subscribe", {
      events,
      ...ifTruthy(contexts, (v) => ({ contexts: v })),
    });
  }

  async navigate(
    url: string,
    wait: "none" | "interactive" | "complete" = "interactive",
  ): Promise<void> {
    const context = this.requireContextId();
    await this.send("browsingContext.navigate", { context, url, wait });
  }

  async reload(wait: "none" | "interactive" | "complete" = "interactive"): Promise<void> {
    const context = this.requireContextId();
    await this.send("browsingContext.reload", { context, wait });
  }

  async evaluate<T = unknown>(expression: string, awaitPromise = true): Promise<T> {
    return this.evaluateInContext<T>(this.requireContextId(), expression, awaitPromise);
  }

  async evaluateInContext<T = unknown>(
    context: string,
    expression: string,
    awaitPromise = true,
  ): Promise<T> {
    const res = await this.send("script.evaluate", {
      expression,
      target: { context },
      awaitPromise,
      resultOwnership: "none",
    });
    if (res["type"] === "exception") {
      const details = res["exceptionDetails"];
      const detailText =
        isRecord(details) && typeof details["text"] === "string"
          ? details["text"]
          : JSON.stringify(details);
      throw new Error(`BiDi script exception: ${detailText}`);
    }
    return uncheckedCast<T>(deserializeBidiRemoteValue(res["result"]));
  }

  async captureScreenshot(): Promise<Uint8Array> {
    const context = this.requireContextId();
    const res = await this.send("browsingContext.captureScreenshot", { context });
    return new Uint8Array(
      Buffer.from(typeof res["data"] === "string" ? res["data"] : "", "base64"),
    );
  }

  private requireContextId(): string {
    if (!this.activeContextId) {
      throw new Error("No active WebDriver BiDi browsing context.");
    }
    return this.activeContextId;
  }

  private handleCommandResponse(id: number, msg: Schema.JsonObject): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (msg["type"] === "error") {
      const errorCode = typeof msg["error"] === "string" ? msg["error"] : "unknown";
      const errorMessage = typeof msg["message"] === "string" ? msg["message"] : "";
      pending.reject(new Error(`WebDriver BiDi error (${errorCode}): ${errorMessage}`));
      return;
    }
    pending.resolve(toBidiJsonObject(msg["result"]));
  }

  private handleEventMessage(method: string, rawParams: Schema.Json | undefined): void {
    const listeners = this.eventListeners.get(method);
    if (!listeners) return;
    const params = toBidiJsonObject(rawParams);
    for (const fn of listeners) {
      try {
        fn(params);
      } catch {
        // isolate event listener errors
      }
    }
  }

  private handleMessage(raw: string): void {
    const parsed = Schema.decodeOption(BidiMessageFromJson)(raw);
    if (Option.isNone(parsed)) return;
    const msg = parsed.value;

    if (typeof msg["id"] === "number") {
      this.handleCommandResponse(msg["id"], msg);
      return;
    }
    if (msg["type"] === "event" && typeof msg["method"] === "string") {
      this.handleEventMessage(msg["method"], msg["params"]);
    }
  }
}

/**
 * Spana `DomChannel` adapter backed by W3C WebDriver BiDi (`script.evaluate`,
 * `browsingContext.reload`, `browsingContext.navigate`), enabling direct zero-Playwright
 * DOM queries, actionability waits, and storage injection on Firefox and BiDi browsers.
 */
export interface BidiDomChannelOptions extends WebDriverBidiClientOptions {
  /** Optional pre-connected `WebDriverBidiClient` to reuse (e.g. from `bidi-browser.ts`). */
  client?: WebDriverBidiClient;
}

export interface BidiCrossOriginFrameHint {
  readonly contextId: string;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
}

interface BidiCrossOriginFrameTarget extends BidiCrossOriginFrameHint {
  readonly innerSelector: Selector;
}

interface BidiFrameProbeResult {
  readonly sameOrigin: boolean;
  readonly src: string;
  readonly name: string;
  readonly iframeIndex: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
}

interface BidiContextNode {
  readonly context: string;
  readonly url: string;
  readonly children: readonly BidiContextNode[];
}

function parseBidiContextNodes(raw: unknown): BidiContextNode[] {
  if (!Array.isArray(raw)) return [];
  const out: BidiContextNode[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item["context"] !== "string") continue;
    out.push({
      context: item["context"],
      url: typeof item["url"] === "string" ? item["url"] : "",
      children: parseBidiContextNodes(item["children"]),
    });
  }
  return out;
}

function getSelectorFrame(selector: Selector): Selector | undefined {
  if (typeof selector === "string" || !("frame" in selector)) return undefined;
  return selector.frame;
}

function stripSelectorFrame(selector: Selector): Selector {
  if (typeof selector === "string" || !("frame" in selector)) return selector;
  const { frame: _frame, ...rest } = selector;
  return uncheckedCast<Selector>(rest);
}

function offsetDomMatch(match: DomElementMatch, offsetX: number, offsetY: number): DomElementMatch {
  return {
    ...match,
    rect: {
      ...match.rect,
      x: match.rect.x + offsetX,
      y: match.rect.y + offsetY,
    },
    ...(match.clickPoint
      ? {
          clickPoint: {
            x: match.clickPoint.x + offsetX,
            y: match.clickPoint.y + offsetY,
          },
        }
      : {}),
  };
}

function isSameOrDescendantUrl(candidate: string, base: string): boolean {
  if (!base) return false;
  if (candidate === base) return true;
  if (!candidate.startsWith(base)) return false;
  const boundary = candidate[base.length];
  return (
    boundary === "/" ||
    boundary === "?" ||
    boundary === "#" ||
    (boundary === "&" && base.includes("?") && !base.includes("#"))
  );
}

function matchBidiChildContext(
  children: readonly BidiContextNode[],
  probe: BidiFrameProbeResult,
): BidiContextNode | undefined {
  if (children.length === 0) return undefined;
  if (probe.src) {
    const exact = children.find((c) => c.url === probe.src);
    if (exact) return exact;
  }
  if (probe.iframeIndex >= 0 && probe.iframeIndex < children.length) {
    return children[probe.iframeIndex];
  }
  if (probe.src) {
    const normalizedSrc = probe.src.replace(/\/$/, "");
    const loose = children.find((c) =>
      isSameOrDescendantUrl(c.url.replace(/\/$/, ""), normalizedSrc),
    );
    if (loose) return loose;
  }
  return children.length === 1 ? children[0] : undefined;
}

function isFramePendingNavigation(child: BidiContextNode, probe: BidiFrameProbeResult): boolean {
  return (
    Boolean(probe.src) &&
    probe.src !== "about:blank" &&
    (child.url === "" || child.url === "about:blank")
  );
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validDomTimeoutMs(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
  return value;
}

export class BidiDomChannel implements DomChannel {
  readonly kind = "bidi" as const;
  readonly client: WebDriverBidiClient;
  private activeCrossOriginFrame: BidiCrossOriginFrameHint | undefined;

  constructor(options: BidiDomChannelOptions) {
    this.client = options.client ?? new WebDriverBidiClient(options);
  }

  get lastCrossOriginFrame(): BidiCrossOriginFrameHint | undefined {
    return this.activeCrossOriginFrame;
  }

  clearLastCrossOriginFrame(): void {
    this.activeCrossOriginFrame = undefined;
  }

  isConnected(): boolean {
    return this.client.isConnected();
  }

  async connect(): Promise<void> {
    await this.client.connect();
  }

  async disconnect(): Promise<void> {
    await this.client.disconnect();
  }

  private async probeFrameInContext(
    parentContext: string,
    frameSelector: Selector,
  ): Promise<BidiFrameProbeResult | null> {
    const queryExpr = buildDomQueryScript(frameSelector);
    const probeExpr = `(() => {
      const matches = ${queryExpr};
      const hit = Array.isArray(matches)
        ? (matches.find((m) => m && m.tag === "iframe") || matches[0])
        : null;
      if (!hit) return null;
      const frames = Array.from(document.querySelectorAll("iframe"));
      let el = null;
      if (hit.id) {
        el = frames.find((f) => f.id === hit.id) || null;
      }
      if (!el && hit.rect) {
        el = frames.find((f) => {
          const r = f.getBoundingClientRect();
          return Math.abs(r.left - hit.rect.x) <= 2 && Math.abs(r.top - hit.rect.y) <= 2;
        }) || null;
      }
      if (!el) return null;
      let sameOrigin = false;
      try { sameOrigin = Boolean(el.contentDocument && el.contentDocument.documentElement); } catch {}
      let r = el.getBoundingClientRect();
      if (!sameOrigin && (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth)) {
        try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {}
        r = el.getBoundingClientRect();
      }
      const cs = getComputedStyle(el);
      const padLeft = (parseFloat(cs.borderLeftWidth || "0") || 0) + (parseFloat(cs.paddingLeft || "0") || 0);
      const padTop = (parseFloat(cs.borderTopWidth || "0") || 0) + (parseFloat(cs.paddingTop || "0") || 0);
      return {
        sameOrigin,
        src: el.src || el.getAttribute("src") || "",
        name: el.name || "",
        iframeIndex: frames.indexOf(el),
        offsetX: r.left + padLeft,
        offsetY: r.top + padTop,
        width: r.width,
        height: r.height,
      };
    })()`;
    return this.client.evaluateInContext<BidiFrameProbeResult | null>(
      parentContext,
      probeExpr,
      false,
    );
  }

  private async resolveCrossOriginFrameOnce(
    selector: Selector,
  ): Promise<
    { kind: "none" } | { kind: "pending" } | { kind: "ready"; target: BidiCrossOriginFrameTarget }
  > {
    const frameSelector = getSelectorFrame(selector);
    if (!frameSelector) return { kind: "none" };
    const parentContext = this.client.contextId;
    if (!parentContext) return { kind: "none" };
    const probe = await this.probeFrameInContext(parentContext, frameSelector);
    if (!probe) return { kind: "pending" };
    if (probe.sameOrigin) return { kind: "none" };
    const tree = await this.client
      .send("browsingContext.getTree", { root: parentContext })
      .catch(() => null);
    const rootNodes = parseBidiContextNodes(tree?.["contexts"]);
    const child = matchBidiChildContext(rootNodes[0]?.children ?? [], probe);
    if (!child || isFramePendingNavigation(child, probe)) return { kind: "pending" };
    return {
      kind: "ready",
      target: {
        contextId: child.context,
        innerSelector: stripSelectorFrame(selector),
        offsetX: probe.offsetX,
        offsetY: probe.offsetY,
        width: probe.width,
        height: probe.height,
      },
    };
  }

  private async resolveCrossOriginFrame(
    selector: Selector,
    timeoutMs = 0,
  ): Promise<BidiCrossOriginFrameTarget | null> {
    if (!getSelectorFrame(selector)) return null;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      const state = await this.resolveCrossOriginFrameOnce(selector);
      if (state.kind === "ready") return state.target;
      if (state.kind === "none") return null;
      if (Date.now() >= deadline) return null;
      await sleepMs(30);
    }
  }

  private async runInCrossOriginFrameWithRetry<T>(
    selector: Selector,
    timeoutMs: number,
    run: (target: BidiCrossOriginFrameTarget, remainingMs: number) => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> {
    if (!getSelectorFrame(selector)) return fallback();
    const deadline = Date.now() + Math.max(50, timeoutMs);
    while (true) {
      const remaining = Math.max(50, deadline - Date.now());
      const state = await this.resolveCrossOriginFrameOnce(selector);
      if (state.kind === "none") return fallback();
      if (state.kind === "ready") {
        try {
          return await run(state.target, remaining);
        } catch (err) {
          if (Date.now() >= deadline) throw err;
        }
      }
      if (Date.now() >= deadline) return fallback();
      await sleepMs(30);
    }
  }

  async getTargetInfo(): Promise<DomTargetInfo> {
    const info = await this.client.evaluate<{ url?: string; title?: string } | undefined>(
      "({ url: window.location.href, title: document.title })",
      false,
    );
    return {
      id: this.client.contextId ?? "bidi-context",
      ...ifDefined(info?.url, (defined) => ({ url: defined })),
      ...ifDefined(info?.title, (defined) => ({ title: defined })),
      type: "page",
    };
  }

  async query(selector: Selector): Promise<DomElementMatch[]> {
    const xFrame = await this.resolveCrossOriginFrame(selector);
    if (xFrame) {
      this.activeCrossOriginFrame = {
        contextId: xFrame.contextId,
        offsetX: xFrame.offsetX,
        offsetY: xFrame.offsetY,
        width: xFrame.width,
        height: xFrame.height,
      };
      const res = await this.client.evaluateInContext<DomElementMatch[]>(
        xFrame.contextId,
        buildDomQueryScript(xFrame.innerSelector),
        false,
      );
      return Array.isArray(res)
        ? res.map((m) => offsetDomMatch(m, xFrame.offsetX, xFrame.offsetY))
        : [];
    }
    this.activeCrossOriginFrame = undefined;
    const res = await this.client.evaluate<DomElementMatch[]>(buildDomQueryScript(selector), false);
    return Array.isArray(res) ? res : [];
  }

  async evaluate<T = unknown, Args extends readonly unknown[] = readonly unknown[]>(
    script: string | ((...args: Args) => T),
    ...args: Args
  ): Promise<T> {
    if (typeof script === "string") {
      return this.client.evaluate<T>(script, true);
    }
    const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
    return this.client.evaluate<T>(`(${script.toString()})(${serializedArgs})`, true);
  }

  async waitForIdle(options?: DomIdleOptions): Promise<void> {
    const quietMs = 150;
    const timeoutMs = Math.max(
      50,
      validDomTimeoutMs(options?.timeout ?? 5000, "Bidi waitForIdle timeout"),
    );
    await this.client.evaluate(
      `new Promise((resolve) => {
        const native = ${PAGE_NATIVE};
        const deadline = native.setTimeout(resolve, ${timeoutMs});
        native.requestAnimationFrame(() => native.setTimeout(() => { native.clearTimeout(deadline); resolve(undefined); }, ${quietMs}));
      })`,
      true,
    );
  }

  async scrollIntoView(selector: Selector): Promise<DomElementMatch | null> {
    const xFrame = await this.resolveCrossOriginFrame(selector);
    if (xFrame) {
      this.activeCrossOriginFrame = {
        contextId: xFrame.contextId,
        offsetX: xFrame.offsetX,
        offsetY: xFrame.offsetY,
        width: xFrame.width,
        height: xFrame.height,
      };
      const res = await this.client.evaluateInContext<DomElementMatch | null>(
        xFrame.contextId,
        buildDomScrollIntoViewScript(xFrame.innerSelector),
        false,
      );
      return res ? offsetDomMatch(res, xFrame.offsetX, xFrame.offsetY) : null;
    }
    this.activeCrossOriginFrame = undefined;
    return this.client.evaluate<DomElementMatch | null>(
      buildDomScrollIntoViewScript(selector),
      false,
    );
  }

  async tapDom(selector: Selector): Promise<boolean> {
    const xFrame = await this.resolveCrossOriginFrame(selector);
    if (xFrame) {
      return this.client.evaluateInContext<boolean>(
        xFrame.contextId,
        buildDomTapScript(xFrame.innerSelector),
        false,
      );
    }
    return this.client.evaluate<boolean>(buildDomTapScript(selector), false);
  }

  async focusDom(selector: Selector): Promise<boolean> {
    const xFrame = await this.resolveCrossOriginFrame(selector);
    if (xFrame) {
      return this.client.evaluateInContext<boolean>(
        xFrame.contextId,
        buildDomFocusScript(xFrame.innerSelector),
        false,
      );
    }
    return this.client.evaluate<boolean>(buildDomFocusScript(selector), false);
  }

  async fillDom(selector: Selector, value: string, options?: DomFillOptions): Promise<boolean> {
    const timeoutMs = validDomTimeoutMs(options?.timeoutMs ?? 5000, "Bidi fillDom timeoutMs");
    return this.runInCrossOriginFrameWithRetry(
      selector,
      timeoutMs,
      (xFrame, remainingMs) =>
        this.client.evaluateInContext<boolean>(
          xFrame.contextId,
          buildDomFillScript(xFrame.innerSelector, value, { ...options, timeoutMs: remainingMs }),
          true,
        ),
      () => this.client.evaluate<boolean>(buildDomFillScript(selector, value, options), true),
    );
  }

  async waitForSelector(
    selector: Selector,
    options?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    const timeoutMs = validDomTimeoutMs(
      options?.timeoutMs ?? 5000,
      "Bidi waitForSelector timeoutMs",
    );
    return this.runInCrossOriginFrameWithRetry(
      selector,
      timeoutMs,
      async (xFrame, remainingMs) => {
        this.activeCrossOriginFrame = {
          contextId: xFrame.contextId,
          offsetX: xFrame.offsetX,
          offsetY: xFrame.offsetY,
          width: xFrame.width,
          height: xFrame.height,
        };
        const res = await this.client.evaluateInContext<DomElementMatch[]>(
          xFrame.contextId,
          buildDomWaitForSelectorScript(xFrame.innerSelector, {
            ...options,
            timeoutMs: remainingMs,
          }),
          true,
        );
        return Array.isArray(res)
          ? res.map((m) => offsetDomMatch(m, xFrame.offsetX, xFrame.offsetY))
          : [];
      },
      async () => {
        this.activeCrossOriginFrame = undefined;
        const res = await this.client.evaluate<DomElementMatch[]>(
          buildDomWaitForSelectorScript(selector, options),
          true,
        );
        return Array.isArray(res) ? res : [];
      },
    );
  }

  async waitForHidden(selector: Selector, options?: DomWaitForHiddenOptions): Promise<boolean> {
    const timeoutMs = validDomTimeoutMs(options?.timeoutMs ?? 5000, "Bidi waitForHidden timeoutMs");
    return this.runInCrossOriginFrameWithRetry(
      selector,
      timeoutMs,
      (xFrame, remainingMs) =>
        this.client.evaluateInContext<boolean>(
          xFrame.contextId,
          buildDomWaitForHiddenScript(xFrame.innerSelector, { ...options, timeoutMs: remainingMs }),
          true,
        ),
      () => this.client.evaluate<boolean>(buildDomWaitForHiddenScript(selector, options), true),
    );
  }

  async waitForMatch(
    selector: Selector,
    options: DomWaitForMatchOptions,
  ): Promise<DomWaitForMatchResult> {
    const timeoutMs = validDomTimeoutMs(options.timeoutMs ?? 5000, "Bidi waitForMatch timeoutMs");
    return this.runInCrossOriginFrameWithRetry(
      selector,
      timeoutMs,
      (xFrame, remainingMs) =>
        this.client.evaluateInContext<DomWaitForMatchResult>(
          xFrame.contextId,
          buildDomWaitForMatchScript(xFrame.innerSelector, { ...options, timeoutMs: remainingMs }),
          true,
        ),
      () =>
        this.client.evaluate<DomWaitForMatchResult>(
          buildDomWaitForMatchScript(selector, options),
          true,
        ),
    );
  }

  async setStorage(entries: DomStorageEntries): Promise<void> {
    const serialized = JSON.stringify(entries);
    await this.client.evaluate(
      `((payload) => {
        if (payload.localStorage) {
          for (const [k, v] of Object.entries(payload.localStorage)) window.localStorage.setItem(k, String(v));
        }
        if (payload.sessionStorage) {
          for (const [k, v] of Object.entries(payload.sessionStorage)) window.sessionStorage.setItem(k, String(v));
        }
        if (payload.cookies) {
          for (const c of payload.cookies) {
            document.cookie = encodeURIComponent(c.name) + "=" + encodeURIComponent(c.value) + "; path=" + (c.path || "/");
          }
        }
      })(${serialized})`,
      false,
    );
  }

  async clearStorage(options?: DomClearStorageOptions): Promise<void> {
    const serialized = JSON.stringify(options ?? {});
    await this.client.evaluate(
      `((opts) => {
        if (opts.localStorage !== false) { try { window.localStorage.clear(); } catch {} }
        if (opts.sessionStorage !== false) { try { window.sessionStorage.clear(); } catch {} }
      })(${serialized})`,
      false,
    );
  }

  async runBatch(ops: readonly BatchStepOp[], defaultTimeoutMs = 5_000): Promise<BatchRunResponse> {
    const callExpr = buildInjectedCallScript("runBatch", ops, defaultTimeoutMs);
    const res = await this.client.evaluate<
      BatchRunResponse | typeof SPANA_RUNTIME_MISSING_SENTINEL
    >(callExpr, true);
    if (res !== SPANA_RUNTIME_MISSING_SENTINEL) return res;
    await this.client.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT, false);
    return this.client.evaluate<BatchRunResponse>(callExpr, true);
  }

  async reload(): Promise<void> {
    await this.client.reload("interactive");
  }
}

export function createBidiDomChannel(options: BidiDomChannelOptions): BidiDomChannel {
  return new BidiDomChannel(options);
}
