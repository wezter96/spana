import { Option, Predicate, Schema } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { ifDefined, ifTruthy } from "../core/compact.js";
import { appendFileSync } from "node:fs";
import type { Selector } from "../schemas/selector.js";
import {
  buildDomFillScript,
  buildDomFrameEvaluateScript,
  buildDomQueryScript,
  buildDomScrollIntoViewScript,
  buildDomRevealScript,
  buildDomFocusScript,
  buildDomTapScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForMatchScript,
  buildDomWaitForSelectorScript,
  buildEvaluateExpression,
  buildInjectedCallScript,
  serializeEvaluateArg,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  SPANA_RUNTIME_MISSING_SENTINEL,
  type BatchRunResponse,
  type BatchStepOp,
  type DomChannel,
  type DomElementMatch,
  type DomFillOptions,
  type DomTargetInfo,
  type DomWaitForHiddenOptions,
  type DomWaitForMatchOptions,
  type DomWaitForMatchResult,
  type DomWaitForSelectorOptions,
  type InjectedRuntimeMethod,
} from "./dom-channel.js";
import { handledByLaterAwait, ignoreBestEffortFailure } from "../core/rejections.js";
import { addStepTiming } from "../core/step-timing.js";
import { isDevServerReloadChannel } from "./network-idle-tracker.js";
import { asOptString, isRecord } from "../core/type-guards.js";

/**
 * `SPANA_CDP_LOG=<file>`: append every CDP message this process sends and receives (long ones
 * cut at 2,000 characters), one JSON line each with a millisecond timestamp. For debugging hangs.
 */
const CDP_LOG_FILE = process.env["SPANA_CDP_LOG"];
function logCdp(
  direction: "send" | "recv",
  message: string | CdpJsonObject | CdpCommandPayload,
): void {
  if (!CDP_LOG_FILE) return;
  let text = typeof message === "string" ? message : JSON.stringify(message);
  if (text.length > 2_000) text = `${text.slice(0, 2_000)}…(${text.length})`;
  try {
    appendFileSync(CDP_LOG_FILE, `${Date.now()} ${direction} ${text}\n`);
  } catch {
    // debugging aid only
  }
}

interface CdpTargetInfo {
  readonly targetId?: string;
  readonly type?: string;
  readonly title?: string;
  readonly url?: string;
  readonly attached?: boolean;
  readonly openerId?: string;
  readonly browserContextId?: string;
}

type EvalCallback<T> = { bivariance(...args: readonly unknown[]): T }["bivariance"];

type CdpJsonPrimitive = string | number | boolean | null | undefined;
export type CdpJsonValue = CdpJsonPrimitive | readonly CdpJsonValue[] | CdpJsonObject;
export interface CdpJsonObject {
  [key: string]: CdpJsonValue;
}

interface CdpCommandPayload {
  id: number;
  method: string;
  params: object;
  sessionId?: string;
}

interface CdpRuntimeEvaluateParams {
  expression: string;
  returnByValue: boolean;
  awaitPromise?: boolean;
  contextId?: number;
}

export function isCdpJsonObject(value: unknown): value is CdpJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CdpFrameInfo {
  readonly id?: string;
  readonly parentId?: string;
  readonly loaderId?: string;
  readonly name?: string;
  readonly url?: string;
}

interface CdpRequestInfo {
  readonly url?: string;
  readonly method?: string;
  readonly headers?: CdpJsonObject;
  readonly postData?: string;
}

interface CdpResponseInfo {
  readonly url?: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly headers?: CdpJsonObject;
  readonly mimeType?: string;
  readonly fromDiskCache?: boolean;
  readonly fromServiceWorker?: boolean;
}

interface CdpRemoteObject {
  readonly type?: string;
  readonly className?: string;
  readonly value?: unknown;
  readonly description?: string;
}

interface CdpExceptionDetails {
  readonly text?: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly exception?: CdpRemoteObject;
  readonly stackTrace?: {
    readonly callFrames?: ReadonlyArray<{
      readonly functionName?: string;
      readonly url?: string;
      readonly lineNumber?: number;
      readonly columnNumber?: number;
    }>;
  };
}

interface CdpEventMap {
  "Browser.downloadWillBegin": {
    readonly guid?: string;
    readonly url?: string;
    readonly suggestedFilename?: string;
    readonly state?: string;
  };
  "Browser.downloadProgress": {
    readonly guid?: string;
    readonly state?: string;
    readonly totalBytes?: number;
    readonly receivedBytes?: number;
  };
  "Target.targetCreated": { readonly targetInfo?: CdpTargetInfo };
  "Target.attachedToTarget": {
    readonly sessionId?: string;
    readonly targetInfo?: CdpTargetInfo;
    readonly waitingForDebugger?: boolean;
  };
  "Target.targetInfoChanged": {
    readonly sessionId?: string;
    readonly targetInfo?: CdpTargetInfo;
  };
  "Target.detachedFromTarget": { readonly sessionId?: string; readonly targetId?: string };
  "Target.targetDestroyed": { readonly targetId?: string };
  "Target.targetCrashed": { readonly targetId?: string; readonly status?: string };
  "Page.javascriptDialogOpening": {
    readonly url?: string;
    readonly message?: string;
    readonly type?: string;
    readonly defaultPrompt?: string;
  };
  "Page.frameNavigated": { readonly frame?: CdpFrameInfo; readonly type?: string };
  "Page.frameStartedNavigating": {
    readonly frameId?: string;
    readonly url?: string;
    readonly loaderId?: string;
    readonly frame?: CdpFrameInfo;
  };
  "Page.navigatedWithinDocument": { readonly frameId?: string; readonly url?: string };
  "Page.domContentEventFired": { readonly timestamp?: number };
  "Page.loadEventFired": { readonly timestamp?: number };
  "Page.fileChooserOpened": {
    readonly frameId?: string;
    readonly backendNodeId?: number;
    readonly mode?: string;
  };
  "Page.screencastFrame": { readonly data?: string; readonly sessionId?: number };
  "Runtime.consoleAPICalled": {
    readonly type?: string;
    readonly args?: readonly CdpRemoteObject[];
    readonly timestamp?: number;
  };
  "Runtime.exceptionThrown": { readonly exceptionDetails?: CdpExceptionDetails };
  "Runtime.bindingCalled": { readonly name?: string; readonly payload?: string };
  "Runtime.executionContextsCleared": Record<string, never>;
  "Runtime.executionContextDestroyed": { readonly executionContextId?: number };
  "Network.requestWillBeSent": {
    readonly requestId?: string;
    readonly loaderId?: string;
    readonly frameId?: string;
    readonly type?: string;
    readonly timestamp?: number;
    readonly wallTime?: number;
    readonly request?: CdpRequestInfo;
    readonly redirectResponse?: CdpResponseInfo;
  };
  "Network.requestWillBeSentExtraInfo": {
    readonly requestId?: string;
    readonly headers?: CdpJsonObject;
  };
  "Network.responseReceived": {
    readonly requestId?: string;
    readonly loaderId?: string;
    readonly frameId?: string;
    readonly type?: string;
    readonly timestamp?: number;
    readonly response?: CdpResponseInfo;
  };
  "Network.responseReceivedExtraInfo": {
    readonly requestId?: string;
    readonly headers?: CdpJsonObject;
    readonly statusCode?: number;
  };
  "Network.loadingFinished": {
    readonly requestId?: string;
    readonly timestamp?: number;
    readonly encodedDataLength?: number;
  };
  "Network.loadingFailed": {
    readonly requestId?: string;
    readonly timestamp?: number;
    readonly errorText?: string;
    readonly canceled?: boolean;
  };
  "Fetch.requestPaused": {
    readonly requestId?: string;
    readonly frameId?: string;
    readonly resourceType?: string;
    readonly type?: string;
    readonly request?: CdpRequestInfo;
    readonly responseStatusCode?: number;
    readonly responseStatusText?: string;
    readonly responseHeaders?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly responseErrorReason?: string;
  };
  "Fetch.authRequired": {
    readonly requestId?: string;
    readonly frameId?: string;
    readonly request?: CdpRequestInfo;
  };
}

interface CdpFrameTreeNode {
  readonly frame?: {
    readonly id?: string;
    readonly parentId?: string;
    readonly url?: string;
    readonly name?: string;
  };
  readonly childFrames?: readonly CdpFrameTreeNode[];
}

export interface MinimalWebSocketEvent {
  readonly data?: unknown;
  readonly message?: unknown;
  readonly parsed?: CdpJsonObject;
}

export interface MinimalWebSocket {
  readonly readyState: number;
  send(data: string): void;
  /** Optional zero-copy fast path used by `CdpWebSocketMultiplexer` to avoid double JSON parse/stringify. */
  sendParsed?(payload: object): void;
  close(): void;
  addEventListener(type: string, listener: (event: MinimalWebSocketEvent) => void): void;
  removeEventListener?(type: string, listener: (event: MinimalWebSocketEvent) => void): void;
}

export type WebSocketFactory = (url: string) => MinimalWebSocket;

export interface CdpTargetDescriptor {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  /** Android WebView sends JSON here, e.g. `{"attached":true,"visible":true,...}`. */
  description?: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpDomChannelOptions {
  /** Base HTTP URL of the CDP debug endpoint, e.g. `http://127.0.0.1:9222` */
  endpointUrl: string;
  /** Optional direct WebSocket URL (skips `/json/list` discovery) */
  webSocketUrl?: string;
  /** Optional target filter (matches URL or title substring/RegExp) */
  targetFilter?: string | RegExp;
  /** Command timeout in ms. Default: 10_000. */
  timeoutMs?: number | undefined;
  /** Injectable fetch for testing */
  fetchFn?: typeof fetch | undefined;
  /** Injectable WebSocket factory for testing */
  createWebSocket?: WebSocketFactory | undefined;
}

interface CancellableEventWait<T> {
  readonly promise: Promise<T>;
  readonly cancel: () => void;
}

interface ContextDestroyedRace {
  readonly promise: Promise<never>;
  readonly cleanup: () => void;
}

interface PendingRequest {
  resolve: (value: CdpJsonValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
  /** Session the command went to (`null`: the browser session). */
  sessionId: string | null;
}

/**
 * Commands a crashed page still takes: a navigation reloads its renderer (Chrome answers it and
 * reports `Inspector.targetReloadedAfterCrash`), and target/browser commands do not need it.
 */
function reachesCrashedPage(method: string): boolean {
  return (
    method === "Page.navigate" ||
    method === "Page.reload" ||
    method === "Page.navigateToHistoryEntry" ||
    method === "Page.stopLoading" ||
    method === "Page.close" ||
    method.startsWith("Target.") ||
    method.startsWith("Browser.")
  );
}

const WS_OPEN = 1;
const WS_CLOSED = 3;

function isLoopbackWsUrl(url: string): boolean {
  return /^wss?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);
}

function isMinimalWebSocket(value: unknown): value is MinimalWebSocket {
  return (
    isRecord(value) &&
    typeof value["readyState"] === "number" &&
    typeof value["send"] === "function" &&
    typeof value["close"] === "function" &&
    typeof value["addEventListener"] === "function"
  );
}

function defaultWebSocketFactory(url: string): MinimalWebSocket {
  if (isLoopbackWsUrl(url)) {
    try {
      // Loopback CDP traffic has effectively infinite bandwidth; permessage-deflate only burns CPU.
      const ws: unknown = Reflect.construct(WebSocket, [url, { perMessageDeflate: false }]);
      if (isMinimalWebSocket(ws)) return ws;
    } catch {
      // Fallback for strict WHATWG WebSocket implementations that reject an options object.
    }
  }
  return new WebSocket(url);
}

function decodeWsEventData(event: MinimalWebSocketEvent): string {
  const evData = event.data;
  if (typeof evData === "string") return evData;
  return Buffer.isBuffer(evData) ? evData.toString("utf8") : "";
}

const CdpJsonFromString = Schema.fromJsonString(Schema.Json);

function parseJsonRecord(raw: string): CdpJsonObject | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isCdpJsonObject(parsed) ? parsed : null;
}

const MAX_CACHED_INIT_SCRIPTS = 16;
const cachedInitScriptSources = new Map<string, string>();

function serializeInitScriptSource(source: string): string {
  const hit = cachedInitScriptSources.get(source);
  if (hit !== undefined) return hit;
  const encoded = JSON.stringify(source);
  if (cachedInitScriptSources.size >= MAX_CACHED_INIT_SCRIPTS) {
    const oldest = cachedInitScriptSources.keys().next().value;
    if (oldest !== undefined) cachedInitScriptSources.delete(oldest);
  }
  cachedInitScriptSources.set(source, encoded);
  return encoded;
}

function serializeCdpCommandPayload(
  payload: CdpCommandPayload | CdpJsonObject,
  id: number,
  method: string,
  sessionId: string | undefined,
): string {
  if (method === "Page.addScriptToEvaluateOnNewDocument") {
    const rawParams: unknown = "params" in payload ? payload.params : undefined;
    if (isRecord(rawParams)) {
      const keys = Object.keys(rawParams);
      const source = rawParams["source"];
      if (
        keys.length === 1 &&
        keys[0] === "source" &&
        typeof source === "string" &&
        source.length >= 1024
      ) {
        const encodedSource = serializeInitScriptSource(source);
        return sessionId !== undefined
          ? `{"id":${id},"method":"Page.addScriptToEvaluateOnNewDocument","params":{"source":${encodedSource}},"sessionId":${JSON.stringify(sessionId)}}`
          : `{"id":${id},"method":"Page.addScriptToEvaluateOnNewDocument","params":{"source":${encodedSource}}}`;
      }
    }
  }
  if ("id" in payload) {
    payload.id = id;
  }
  return JSON.stringify(payload);
}

function extractParsedWsMessage(event: MinimalWebSocketEvent): CdpJsonObject | null {
  if (isCdpJsonObject(event.parsed)) {
    return event.parsed;
  }
  return parseJsonRecord(decodeWsEventData(event));
}

function parseCdpTargetList(data: Schema.Json): CdpTargetDescriptor[] | null {
  if (!Array.isArray(data)) return null;
  const targets: CdpTargetDescriptor[] = [];
  for (const item of data) {
    if (!isRecord(item)) continue;
    const id = asOptString(item["id"]);
    if (id === undefined) continue;
    targets.push({
      id,
      ...ifDefined(asOptString(item["type"]), (value) => ({ type: value })),
      ...ifDefined(asOptString(item["title"]), (value) => ({ title: value })),
      ...ifDefined(asOptString(item["url"]), (value) => ({ url: value })),
      ...ifDefined(asOptString(item["description"]), (value) => ({ description: value })),
      ...ifDefined(asOptString(item["webSocketDebuggerUrl"]), (value) => ({
        webSocketDebuggerUrl: value,
      })),
    });
  }
  return targets;
}

interface MultiplexerInFlight {
  client: VirtualCdpWebSocket;
  localId: number;
  method: string;
  sessionId?: string;
  browserContextId?: string;
}

class VirtualCdpWebSocket implements MinimalWebSocket {
  readyState: number;
  private readonly listeners = new Map<string, Set<(event: MinimalWebSocketEvent) => void>>();

  constructor(
    private readonly mux: CdpWebSocketMultiplexer,
    initialReadyState: number,
  ) {
    this.readyState = initialReadyState;
  }

  send(data: string): void {
    this.mux.handleClientSend(this, data);
  }

  sendParsed(payload: object): void {
    this.mux.handleClientSendParsed(this, payload);
  }

  close(): void {
    if (this.readyState === WS_CLOSED) return;
    this.readyState = WS_CLOSED;
    this.mux.handleClientClose(this);
    this.emit("close", {});
  }

  addEventListener(type: string, listener: (event: MinimalWebSocketEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: MinimalWebSocketEvent) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: MinimalWebSocketEvent): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch {
        // virtual listener error must not kill multiplexer loop
      }
    }
  }
}

/**
 * Multiplexes N independent `CdpDomChannel` workers over ONE real browser-level
 * CDP WebSocket connection.
 *
 * - Remaps JSON-RPC `id`s per virtual client and routes command responses directly
 *   back to the requesting client.
 * - Tracks `sessionId` ownership (from `Target.attachToTarget` responses,
 *   `Target.attachedToTarget` events, and client commands) and `browserContextId`
 *   ownership (from `Target.createBrowserContext` responses) for O(1) event routing
 *   with zero N× fan-out parsing overhead.
 * - Closes the underlying WebSocket automatically once the last virtual socket disconnects.
 */
export class CdpWebSocketMultiplexer {
  private readonly wsUrl: string;
  private readonly createWebSocket: WebSocketFactory;
  private realWs: MinimalWebSocket | null = null;
  private state = 0; // 0=connecting, 1=open, 3=closed
  private nextGlobalId = 1;
  private readonly clients = new Set<VirtualCdpWebSocket>();
  private readonly inFlight = new Map<number, MultiplexerInFlight>();
  private readonly sessionOwner = new Map<string, VirtualCdpWebSocket>();
  private readonly contextOwner = new Map<string, VirtualCdpWebSocket>();
  private readonly pendingFrames: string[] = [];

  constructor(wsUrl: string, createWebSocket: WebSocketFactory = defaultWebSocketFactory) {
    this.wsUrl = wsUrl;
    this.createWebSocket = createWebSocket;
  }

  get activeVirtualSockets(): number {
    return this.clients.size;
  }

  get underlyingSocketOpen(): boolean {
    return this.realWs !== null && this.state === WS_OPEN;
  }

  createVirtualSocket(): MinimalWebSocket {
    this.ensureConnected();
    const virtual = new VirtualCdpWebSocket(this, this.state);
    this.clients.add(virtual);
    return virtual;
  }

  private ensureConnected(): void {
    if (this.realWs && this.state !== WS_CLOSED) return;
    this.state = 0;
    const ws = this.createWebSocket(this.wsUrl);
    this.realWs = ws;

    const onOpen = () => {
      if (this.realWs !== ws) return;
      this.state = WS_OPEN;
      if (this.pendingFrames.length > 0) {
        const frames = this.pendingFrames.splice(0, this.pendingFrames.length);
        for (const frame of frames) {
          ws.send(frame);
        }
      }
      for (const client of this.clients) {
        if (client.readyState !== WS_CLOSED) {
          client.readyState = WS_OPEN;
          client.emit("open", {});
        }
      }
    };

    const onError = (err: MinimalWebSocketEvent) => {
      if (this.realWs !== ws) return;
      for (const client of this.clients) {
        if (client.readyState !== WS_CLOSED) {
          client.emit("error", err);
        }
      }
    };

    const onClose = () => {
      if (this.realWs !== ws) return;
      this.state = WS_CLOSED;
      this.realWs = null;
      this.inFlight.clear();
      this.sessionOwner.clear();
      this.contextOwner.clear();
      this.pendingFrames.length = 0;
      for (const client of Array.from(this.clients)) {
        if (client.readyState !== WS_CLOSED) {
          client.readyState = WS_CLOSED;
          client.emit("close", {});
        }
      }
      this.clients.clear();
    };

    const onMessage = (event: MinimalWebSocketEvent) => {
      this.handleMultiplexerMessage(event);
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
    ws.addEventListener("message", onMessage);

    if (ws.readyState === WS_OPEN) {
      onOpen();
    }
  }

  private handleMultiplexerMessage(event: MinimalWebSocketEvent): void {
    const raw = decodeWsEventData(event);
    const parsed = parseJsonRecord(raw);
    if (!parsed) return;
    const globalId = parsed["id"];
    if (typeof globalId === "number") {
      this.handleMultiplexerResponse(globalId, parsed);
      return;
    }
    const method = parsed["method"];
    if (typeof method === "string") {
      this.handleMultiplexerEvent(method, parsed, raw);
    }
  }

  private recordMultiplexerOwnership(entry: MultiplexerInFlight, parsed: CdpJsonObject): void {
    const res = isRecord(parsed["result"]) ? parsed["result"] : undefined;
    const resBcid = res ? asOptString(res["browserContextId"]) : undefined;
    const resSid = res ? asOptString(res["sessionId"]) : undefined;
    if (entry.method === "Target.createBrowserContext" && resBcid !== undefined) {
      this.contextOwner.set(resBcid, entry.client);
    } else if (entry.method === "Target.attachToTarget" && resSid !== undefined) {
      this.sessionOwner.set(resSid, entry.client);
    } else if (
      entry.method === "Target.disposeBrowserContext" &&
      typeof entry.browserContextId === "string"
    ) {
      this.contextOwner.delete(entry.browserContextId);
    }
  }

  private handleMultiplexerResponse(globalId: number, parsed: CdpJsonObject): void {
    const entry = this.inFlight.get(globalId);
    if (!entry) return;
    this.inFlight.delete(globalId);
    if (!parsed["error"]) {
      this.recordMultiplexerOwnership(entry, parsed);
    }
    if (entry.client.readyState === WS_CLOSED) return;
    parsed["id"] = entry.localId;
    entry.client.emit("message", { parsed });
  }

  private extractEventBrowserContextId(params: CdpJsonObject | undefined): string | undefined {
    if (!params) return undefined;
    const targetInfo = isRecord(params["targetInfo"]) ? params["targetInfo"] : undefined;
    const fromTarget = targetInfo ? asOptString(targetInfo["browserContextId"]) : undefined;
    return fromTarget ?? asOptString(params["browserContextId"]);
  }

  private lookupEventOwner(
    sid: string | undefined,
    bcid: string | undefined,
  ): VirtualCdpWebSocket | undefined {
    if (sid) {
      const bySid = this.sessionOwner.get(sid);
      if (bySid) return bySid;
    }
    return bcid ? this.contextOwner.get(bcid) : undefined;
  }

  private resolveEventOwner(
    method: string,
    parsed: CdpJsonObject,
  ): VirtualCdpWebSocket | undefined {
    const sid = asOptString(parsed["sessionId"]);
    const params = isCdpJsonObject(parsed["params"]) ? parsed["params"] : undefined;
    const bcid = this.extractEventBrowserContextId(params);
    let owner = this.lookupEventOwner(sid, bcid);
    const paramSid = params ? asOptString(params["sessionId"]) : undefined;
    if (paramSid === undefined) return owner;
    if (method === "Target.attachedToTarget" && owner) {
      this.sessionOwner.set(paramSid, owner);
    } else if (method === "Target.detachedFromTarget") {
      owner ??= this.sessionOwner.get(paramSid);
      this.sessionOwner.delete(paramSid);
    }
    return owner;
  }

  private handleMultiplexerEvent(method: string, parsed: CdpJsonObject, raw: string): void {
    const owner = this.resolveEventOwner(method, parsed);
    if (owner) {
      if (owner.readyState !== WS_CLOSED) {
        owner.emit("message", { parsed, data: raw });
      }
      return;
    }
    // Unscoped browser-level event without a known context/session owner: broadcast
    for (const client of this.clients) {
      if (client.readyState !== WS_CLOSED) {
        client.emit("message", { parsed, data: raw });
      }
    }
  }

  /** @internal */
  handleClientSend(client: VirtualCdpWebSocket, data: string): void {
    const parsed = parseJsonRecord(data);
    if (!parsed) return;
    this.handleClientSendParsed(client, parsed);
  }

  /** @internal */
  handleClientSendParsed(client: VirtualCdpWebSocket, payload: object): void {
    if (!isCdpJsonObject(payload)) return;
    const parsed = payload;
    const localId = parsed["id"];
    if (typeof localId !== "number") return;

    const method = typeof parsed["method"] === "string" ? parsed["method"] : "";
    const sessionId = typeof parsed["sessionId"] === "string" ? parsed["sessionId"] : undefined;
    const rawParams: unknown = parsed["params"];
    const browserContextId = isRecord(rawParams)
      ? asOptString(rawParams["browserContextId"])
      : undefined;

    if (sessionId && !this.sessionOwner.has(sessionId)) {
      this.sessionOwner.set(sessionId, client);
    }

    const globalId = this.nextGlobalId++;
    this.inFlight.set(globalId, {
      client,
      localId,
      method,
      ...ifDefined(sessionId, (value) => ({ sessionId: value })),
      ...ifDefined(browserContextId, (value) => ({ browserContextId: value })),
    });
    const serialized = serializeCdpCommandPayload(parsed, globalId, method, sessionId);

    if (this.realWs && this.state === WS_OPEN) {
      this.realWs.send(serialized);
    } else {
      this.pendingFrames.push(serialized);
    }
  }

  /** @internal */
  handleClientClose(client: VirtualCdpWebSocket): void {
    this.clients.delete(client);
    for (const [id, entry] of this.inFlight) {
      if (entry.client === client) this.inFlight.delete(id);
    }
    for (const [sid, owner] of this.sessionOwner) {
      if (owner === client) this.sessionOwner.delete(sid);
    }
    for (const [bcid, owner] of this.contextOwner) {
      if (owner === client) this.contextOwner.delete(bcid);
    }
    if (this.clients.size === 0 && this.realWs) {
      const ws = this.realWs;
      this.realWs = null;
      this.state = WS_CLOSED;
      this.pendingFrames.length = 0;
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

interface CdpEvalResponse<T> {
  result: { type?: string; value: T; description?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
  wasThrown?: boolean;
}

interface FlatCdpFrame {
  id: string;
  parentId?: string;
  url: string;
  name: string;
}

interface InspectedIframeMeta {
  frameId?: string;
  src: string;
  name: string;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  sameOriginAccessible: boolean;
  isSrcdoc?: boolean;
}

interface ResolvedInProcessFrame {
  frameId: string;
  url: string;
  offset: CdpFrameTransform;
}

const CONTEXT_DESTROYED_RE =
  /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i;

function isContextDestroyedMessage(msg: string): boolean {
  return CONTEXT_DESTROYED_RE.test(msg);
}

function matchesCdpSession(sid: string | undefined, targetSid: string | null): boolean {
  return (sid ?? null) === (targetSid ?? null) || (!targetSid && !sid);
}

function extractEvalResponseValue<T>(response: CdpEvalResponse<T>): T {
  if (response.exceptionDetails) {
    const detail =
      response.exceptionDetails.exception?.description ??
      response.exceptionDetails.text ??
      "Evaluation threw an exception";
    throw new Error(`CDP evaluate failed: ${detail}`);
  }
  if (response.wasThrown) {
    throw new Error(
      `CDP evaluate failed: ${response.result.description ?? "Evaluation threw an exception"}`,
    );
  }
  return response.result.value;
}

function flattenCdpFrameTree(
  nodes: readonly CdpFrameTreeNode[] | undefined,
  parentId?: string,
  out: FlatCdpFrame[] = [],
): FlatCdpFrame[] {
  if (!nodes) return out;
  for (const n of nodes) {
    const frame = n.frame;
    const frameId = frame?.id;
    if (frame && frameId) {
      out.push({
        id: frameId,
        ...ifDefined(frame.parentId ?? parentId, (value) => ({ parentId: value })),
        url: frame.url ?? "",
        name: frame.name ?? "",
      });
    }
    if (n.childFrames) {
      flattenCdpFrameTree(n.childFrames, frameId, out);
    }
  }
  return out;
}

function urlsShareOriginAndPath(src: string, targetUrl: string): boolean {
  try {
    const a = new URL(src);
    const b = new URL(targetUrl);
    return a.origin === b.origin && (b.pathname === a.pathname || targetUrl.startsWith(src));
  } catch {
    return targetUrl === src || targetUrl.startsWith(src);
  }
}

function urlsShareOrigin(src: string, targetUrl: string): boolean {
  const a = URL.parse(src);
  const b = URL.parse(targetUrl);
  return a !== null && b !== null && a.origin === b.origin;
}

function childUrlMatchesSrc(childUrl: string, src: string): boolean {
  try {
    const a = new URL(src);
    const b = new URL(childUrl);
    return a.origin === b.origin && (b.pathname === a.pathname || childUrl.startsWith(src));
  } catch {
    return childUrl.includes(src) || src.includes(childUrl);
  }
}

function matchInfoToFrame(
  info: { frameId?: string; src: string; name: string; isSrcdoc?: boolean },
  pool: readonly FlatCdpFrame[],
): FlatCdpFrame | undefined {
  if (info.frameId) {
    const exact = pool.find((f) => f.id === info.frameId);
    if (exact) return exact;
  }
  if (info.isSrcdoc) {
    const srcdocFrame = pool.find(
      (f) => f.url === "about:srcdoc" && (!info.name || f.name === info.name),
    );
    if (srcdocFrame) return srcdocFrame;
  }
  const byNameOrUrl = pool.find(
    (f) =>
      Boolean(info.name && f.name && f.name === info.name) ||
      Boolean(info.src && f.url && urlsShareOriginAndPath(info.src, f.url)),
  );
  if (byNameOrUrl) return byNameOrUrl;
  return pool.find((f) => Boolean(info.src && f.url && urlsShareOrigin(info.src, f.url)));
}

function composeFrameTransform(
  parentOffset: CdpFrameTransform,
  child?: { x: number; y: number; scaleX: number; scaleY: number },
): CdpFrameTransform {
  const pSx = parentOffset.scaleX ?? 1;
  const pSy = parentOffset.scaleY ?? 1;
  return {
    x: parentOffset.x + (child?.x ?? 0) * pSx,
    y: parentOffset.y + (child?.y ?? 0) * pSy,
    scaleX: pSx * (child?.scaleX ?? 1),
    scaleY: pSy * (child?.scaleY ?? 1),
  };
}

function pushUniqueResolvedFrame(
  out: ResolvedInProcessFrame[],
  match: FlatCdpFrame | undefined,
  offset: CdpFrameTransform,
): void {
  if (match && !out.some((x) => x.frameId === match.id)) {
    out.push({ frameId: match.id, url: match.url, offset });
  }
}

function pushIfNonEmptyString(out: string[], value: string | RegExp | undefined): void {
  if (typeof value === "string" && value.length > 0) out.push(value);
}

function extractFrameSelectorHints(frameSel: Selector): string[] {
  if (typeof frameSel === "string") return [frameSel];
  if (typeof frameSel !== "object") return [];
  const hints: string[] = [];
  if ("css" in frameSel) pushIfNonEmptyString(hints, frameSel.css);
  if ("testID" in frameSel) pushIfNonEmptyString(hints, frameSel.testID);
  if ("accessibilityLabel" in frameSel) pushIfNonEmptyString(hints, frameSel.accessibilityLabel);
  if ("text" in frameSel) pushIfNonEmptyString(hints, frameSel.text);
  return hints;
}

function filterChildSessionsBySpecs(
  all: CdpChildSessionInfo[],
  exactFrameIds: Set<string>,
  iframeSrcs: string[],
  hints: string[],
): CdpChildSessionInfo[] | null {
  if (exactFrameIds.size > 0) {
    const byExactId = all.filter((c) => Boolean(c.targetId && exactFrameIds.has(c.targetId)));
    if (byExactId.length > 0) return byExactId;
  }
  if (iframeSrcs.length > 0) {
    const bySrc = all.filter((c) => {
      const url = c.url;
      return Boolean(url && iframeSrcs.some((src) => childUrlMatchesSrc(url, src)));
    });
    if (bySrc.length > 0) return bySrc;
  }
  if (hints.length > 0) {
    const byHint = all.filter((c) => {
      const url = c.url;
      return Boolean(url && hints.some((h) => url.includes(h)));
    });
    if (byHint.length > 0) return byHint;
  }
  return null;
}

function buildFrameScriptExpression(
  script: string | EvalCallback<unknown>,
  args: unknown[],
): string {
  if (typeof script !== "function") return buildEvaluateExpression(script, args);
  const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
  return `(${script.toString()})(document, window${serializedArgs ? `, ${serializedArgs}` : ""})`;
}

function raceFirstNonEmptyMatches(
  racers: Array<Promise<DomElementMatch[]>>,
  raceState: { done: boolean },
): Promise<DomElementMatch[]> {
  return new Promise<DomElementMatch[]>((resolve) => {
    let remaining = racers.length;
    let resolved = false;
    const consumeRacer = async (p: Promise<DomElementMatch[]>): Promise<void> => {
      const matches = await p;
      if (resolved) return;
      if (Array.isArray(matches) && matches.length > 0) {
        resolved = true;
        raceState.done = true;
        resolve(matches);
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        resolved = true;
        raceState.done = true;
        resolve([]);
      }
    };
    for (const p of racers) {
      void consumeRacer(p);
    }
  });
}

export function selectCdpTarget(
  targets: CdpTargetDescriptor[],
  filter?: string | RegExp,
): CdpTargetDescriptor | undefined {
  const attachable = targets.filter((t) => Boolean(t.webSocketDebuggerUrl));
  if (attachable.length === 0) return undefined;

  if (filter) {
    const matched = attachable.find((t) => {
      const hay = `${t.title ?? ""} ${t.url ?? ""}`;
      return typeof filter === "string" ? hay.includes(filter) : filter.test(hay);
    });
    if (matched) return matched;
  }

  // Prefer visible page / webview targets over service workers or devtools
  const pages = attachable.filter(
    (t) =>
      (t.type === "page" || t.type === "webview" || !t.type) &&
      !(t.url ?? "").startsWith("devtools://"),
  );
  // An Android app can keep hidden WebViews alive; drive the one on screen.
  return pages.find(reportsVisible) ?? pages[0] ?? attachable[0];
}

function reportsVisible(target: CdpTargetDescriptor): boolean {
  if (!target.description?.startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(target.description);
    return isRecord(parsed) && parsed["visible"] === true;
  } catch {
    return false;
  }
}

export interface CdpChildSessionInfo {
  sessionId: string;
  targetId?: string;
  url?: string;
}

export interface CdpFrameTransform {
  x: number;
  y: number;
  scaleX?: number;
  scaleY?: number;
}

export type CdpFrameOffsetResolver = (child: CdpChildSessionInfo) => Promise<CdpFrameTransform>;

const EVAL_START_BINDING = "__spanaEvalStarted";
/** Called by the page's tap guard when an armed tap landed on its target (see checkTapGuard). */
const TAP_LANDED_BINDING = "__spanaTapLanded";

/**
 * Reports over Runtime.bindingCalled that user code began to run, then deletes the binding's
 * global here and in same-origin child frames (addBinding installs it in every context), so page
 * code never sees it (3.35).
 */
function buildEvalStartProbe(name: string, token: string, scopedToSingleContext = false): string {
  const n = JSON.stringify(name);
  if (scopedToSingleContext) {
    return `(() => { const f = globalThis[${n}]; try { delete globalThis[${n}]; } catch {} if (typeof f === "function") f(${JSON.stringify(token)}); })();\n`;
  }
  return `(() => { const f = globalThis[${n}]; const sweep = (w) => { try { delete w[${n}]; for (let i = 0; i < w.frames.length; i++) sweep(w.frames[i]); } catch {} }; sweep(globalThis); if (typeof f === "function") f(${JSON.stringify(token)}); })();\n`;
}

/**
 * After an action wait in an out-of-process frame, wait 2 frames there so its compositor has the
 * hit-test region before the click (8652226). The in-frame stability wait already waited frames,
 * so this only matters when it was off (stableFrames: 0, force): ~33 ms per framed tap saved.
 */
function needsCompositorSync(opts?: {
  forAction?: boolean;
  stableFrames?: number;
  force?: boolean;
}) {
  return Boolean(opts?.forAction) && (opts?.stableFrames === 0 || Boolean(opts?.force));
}

/** A frame that went away or is being replaced (reload, move out of process): look it up again. */
const FRAME_GONE_ERROR =
  /Execution context was destroyed|Cannot find context with specified id|No frame for given id|Session with given id not found|No target with given id|Target closed|Inspected target navigated or closed/i;

/** Events that mean a main-frame navigation started or committed (a tap that started one landed). */
const MAIN_FRAME_NAV_EVENTS = new Set([
  "Page.frameStartedNavigating",
  "Page.frameRequestedNavigation",
  "Page.frameStartedLoading",
  "Page.frameNavigated",
]);

/** The main frame waits alone at least this long before an out-of-process iframe may answer (2.39). */
const MAIN_FRAME_FIRST_MS = 1000;

/** User code was running when a navigation destroyed its document; it was not re-run. */
export class EvalInterruptedError extends Error {
  constructor(readonly detail: string) {
    super(
      `the page navigated while the function was running, so its execution context was destroyed (${detail}). The function was not re-run on the new page because it may have side effects. Wait for the navigation first (app.waitForURL() / app.waitForLoadState()), then evaluate.`,
    );
    this.name = "EvalInterruptedError";
  }
}

/**
 * The page's renderer process died (`Inspector.targetCrashed`). Chrome answers no command sent to
 * it until it is navigated again, so without this each one waited out its own timeout (10 s per
 * `Runtime.evaluate`, a 60 s wait for a minute). Playwright fails the same way ("Target crashed").
 */
export class PageCrashedError extends Error {
  constructor(readonly command: string) {
    super(
      `Page crashed: the browser's renderer process for this page died (Target crashed) while ` +
        `spana was running ${command}. Chrome answers nothing on a crashed page until it navigates ` +
        `again, so the step fails now instead of waiting out its timeout.`,
    );
    this.name = "PageCrashedError";
  }
}

const DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS: readonly number[] = [5_000, 10_000, 15_000];
interface LivenessProbeConfig {
  timeoutsMs: readonly number[];
}
const livenessProbeConfig: LivenessProbeConfig = {
  timeoutsMs: DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS,
};

/** Tests only (not exported from the package): shorten the liveness probe; `undefined` resets. */
export function setLivenessProbeTimeoutsForTesting(
  timeoutsMs: readonly number[] | undefined,
): void {
  livenessProbeConfig.timeoutsMs = timeoutsMs ?? DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS;
}

/** Message prefix of every error caused by a lost browser connection (matched by wait loops). */
export const BROWSER_CONNECTION_LOST = "Browser connection lost";

/** The message the channel fails every command with once its browser connection is gone. */
export function browserConnectionLostMessage(detail: string): string {
  return (
    `${BROWSER_CONNECTION_LOST}: ${detail}. The browser exited, crashed, was killed, or stopped ` +
    `answering, so this step fails now instead of waiting out its timeouts; the next flow gets a new browser.`
  );
}

export class CdpDomChannel implements DomChannel {
  readonly kind = "cdp" as const;

  private readonly endpointUrl: string;
  private readonly explicitWsUrl: string | undefined;
  private readonly targetFilter: string | RegExp | undefined;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly createWebSocket: WebSocketFactory;

  private ws: MinimalWebSocket | null = null;
  private connected = false;
  private permanentlyClosed = false;
  private closedReason = "Browser context closed";
  private connectionLost = false;
  private probingLiveness = false;
  /** When the socket last delivered any message (reply or event); proof the browser lives. */
  private lastInboundAt = 0;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  /** Sessions whose renderer crashed, until a navigation reloads it (or the session goes). */
  private crashedSessions = new Set<string>();
  private pendingEventCancels = new Set<(err: Error) => void>();
  private eventListeners = new Map<
    string,
    Set<(params: CdpJsonObject, sessionId?: string) => void>
  >();
  private currentTargetId: string | null = null;
  private activeSessionId: string | null = null;
  private childSessions = new Map<string, CdpChildSessionInfo>();
  private inProcessFrameWorlds = new Map<string, number>();
  /**
   * CDP frameId per matched `<iframe>` element (`<sessionId>:<page element id>`): the frameId of
   * an iframe stays the same across its navigations and process swaps, so only an iframe seen for
   * the first time costs the 2 `DOM.describeNode` round trips.
   */
  private iframeFrameIds = new Map<string, string>();
  private frameOffsetResolver: CdpFrameOffsetResolver | undefined;
  /** In-flight requests and open push channels (`<sessionId>:<requestId>`) seen over `Network.*` events. */
  private inflightRequests = new Map<string, string | undefined>();
  /** Open EventSource/WebSocket keys; true once the stream delivered a message (1.22). */
  private openStreams = new Map<string, boolean>();
  private lastNetworkActivityAt = 0;
  private hostNetworkTracking = false;

  constructor(options: CdpDomChannelOptions) {
    this.endpointUrl = options.endpointUrl.replace(/\/+$/, "");
    this.explicitWsUrl = options.webSocketUrl;
    this.targetFilter = options.targetFilter;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
  }

  isConnected(): boolean {
    return (
      !this.permanentlyClosed &&
      this.connected &&
      this.ws !== null &&
      this.ws.readyState === WS_OPEN
    );
  }

  /** Permanently close this channel so subsequent commands reject immediately instead of auto-reconnecting. */
  markClosed(reason = "Browser context closed"): void {
    this.permanentlyClosed = true;
    this.closedReason = reason;
    this.connected = false;
    this.inProcessFrameWorlds.clear();
    this.rejectAllPending(new Error(reason));
  }

  isPermanentlyClosed(): boolean {
    return this.permanentlyClosed;
  }

  /** True once the browser-level connection closed or the browser stopped answering. */
  isConnectionLost(): boolean {
    return this.connectionLost;
  }

  /** Fail everything in flight and everything after with "Browser connection lost". */
  markConnectionLost(detail: string): void {
    if (this.connectionLost || this.permanentlyClosed) return;
    this.connectionLost = true;
    this.markClosed(browserConnectionLostMessage(detail));
  }

  /** A browser-level socket (`/devtools/browser/…`) never closes while the browser lives. */
  private isBrowserLevelSocket(): boolean {
    return Boolean(this.explicitWsUrl?.includes("/devtools/browser/"));
  }

  /**
   * A command timed out: ask the browser process itself whether it is still there. A browser
   * that only stopped answering (frozen, or a half-open socket that never closes) fails
   * everything now instead of letting each step wait out its timeout.
   *
   * Only declare it lost when every attempt of {@link livenessProbeTimeoutsMs} (5 + 10 + 15 s) got
   * no answer AND nothing at all arrived on the socket during that attempt. A busy browser on a
   * loaded host can take longer than 5 s to answer `Browser.getVersion`, and a stalled Node event
   * loop runs an expired timer before it reads a reply already waiting on the socket; 0.29.0 failed
   * every flow on the worker after one 5 s miss. A closed socket is still lost at once (onClose).
   */
  private probeLiveness(): void {
    if (this.probingLiveness || !this.isBrowserLevelSocket() || this.permanentlyClosed) return;
    this.probingLiveness = true;
    void this.runLivenessProbe().finally(() => {
      this.probingLiveness = false;
    });
  }

  private async runLivenessProbe(): Promise<void> {
    for (const attemptMs of livenessProbeConfig.timeoutsMs) {
      if (this.permanentlyClosed) return;
      const startedAt = Date.now();
      try {
        await this.sendCommand("Browser.getVersion", {}, null, attemptMs);
        return;
      } catch (error) {
        if (!String(error).includes("timed out")) return;
      }
      // Any message (a late reply, an event) since the attempt began: the browser is alive.
      if (this.lastInboundAt >= startedAt) return;
    }
    this.markConnectionLost("the browser stopped answering CDP commands");
  }

  async listTargets(): Promise<DomTargetInfo[]> {
    const raw = await this.fetchTargets();
    return raw.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      type: t.type,
    }));
  }

  private async fetchTargetsFromPath(path: string): Promise<CdpTargetDescriptor[] | null> {
    const res = await this.fetchFn(`${this.endpointUrl}${path}`).catch(() => null);
    if (!res || !res.ok) return null;
    const text = await res.text().catch(() => null);
    if (text === null) return null;
    const data = Option.getOrNull(Schema.decodeOption(CdpJsonFromString)(text));
    return data !== null ? parseCdpTargetList(data) : null;
  }

  private async fetchTargets(): Promise<CdpTargetDescriptor[]> {
    for (const path of ["/json/list", "/json"]) {
      const targets = await this.fetchTargetsFromPath(path);
      if (targets !== null) return targets;
    }
    throw new Error(`CDP: unable to list targets from ${this.endpointUrl}`);
  }

  async selectTarget(targetId: string): Promise<void> {
    const targets = await this.fetchTargets();
    const target = targets.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
    if (!target || !target.webSocketDebuggerUrl) {
      throw new Error(`CDP: target "${targetId}" not found or has no webSocketDebuggerUrl`);
    }
    await this.disconnect();
    this.currentTargetId = target.id;
    await this.openSocket(target.webSocketDebuggerUrl);
  }

  async connect(): Promise<void> {
    if (this.permanentlyClosed) {
      throw new Error(this.closedReason);
    }
    if (this.isConnected()) return;

    let wsUrl = this.explicitWsUrl;
    if (!wsUrl) {
      const targets = await this.fetchTargets();
      const chosen = selectCdpTarget(targets, this.targetFilter);
      if (!chosen?.webSocketDebuggerUrl) {
        throw new Error(`CDP: no debuggable page/webview target found at ${this.endpointUrl}`);
      }
      this.currentTargetId = chosen.id;
      wsUrl = chosen.webSocketDebuggerUrl;
    }

    await this.openSocket(wsUrl);
  }

  private async openSocket(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(wsUrl);
      this.ws = ws;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(`CDP: WebSocket connection to ${wsUrl} timed out after ${this.timeoutMs}ms`),
        );
      }, this.timeoutMs);

      let opened = false;
      const onOpen = () => {
        if (settled) return;
        settled = true;
        opened = true;
        clearTimeout(timer);
        this.connected = true;
        resolve();
      };

      const onError = (err: MinimalWebSocketEvent) => {
        // A WebSocket ErrorEvent stringifies as "[object ErrorEvent]"; its message says what failed.
        const errMessage = asOptString(err.message);
        const detail = Predicate.isError(err)
          ? err.message
          : errMessage || Object.prototype.toString.call(err);
        const error = new Error(`CDP WebSocket error: ${detail}`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      };

      const onClose = () => {
        this.connected = false;
        // The live browser-level socket closed without spana closing it: the browser is gone.
        // Fail now (and every later command) instead of reconnecting to a dead endpoint per step.
        if (opened && this.ws === ws && this.isBrowserLevelSocket()) {
          this.markConnectionLost("the CDP WebSocket to the browser closed");
          return;
        }
        this.rejectAllPending(new Error("CDP WebSocket closed"));
      };

      const onMessage = (event: MinimalWebSocketEvent) => {
        this.handleSocketMessage(event);
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
      ws.addEventListener("message", onMessage);

      // Handle already-open mock sockets in synchronous unit tests
      if (ws.readyState === WS_OPEN) {
        onOpen();
      }
    });
  }

  private handleSocketMessage(event: MinimalWebSocketEvent): void {
    const parsed = extractParsedWsMessage(event);
    if (!parsed) return;
    this.lastInboundAt = Date.now();
    logCdp("recv", parsed);
    const id = parsed["id"];
    if (typeof id === "number") {
      this.handleRpcResponse(id, parsed);
      return;
    }
    const method = parsed["method"];
    if (typeof method === "string") {
      this.handleCdpEvent(method, parsed);
    }
  }

  private handleRpcResponse(id: number, parsed: CdpJsonObject): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    const rpcErr = parsed["error"];
    if (rpcErr) {
      const errMsg =
        isRecord(rpcErr) && typeof rpcErr["message"] === "string"
          ? rpcErr["message"]
          : JSON.stringify(rpcErr);
      entry.reject(new Error(`CDP error: ${errMsg}`));
      return;
    }
    entry.resolve(parsed["result"]);
  }

  private handleCdpEvent(method: string, parsed: CdpJsonObject): void {
    const eventParams: CdpJsonObject = isCdpJsonObject(parsed["params"]) ? parsed["params"] : {};
    const sessionId = asOptString(parsed["sessionId"]);
    const ctxSidKey = sessionId ?? this.activeSessionId ?? "";
    this.handleLifecycleEvent(method, eventParams, ctxSidKey);
    this.recordEvalStartBinding(method, eventParams);
    this.recordTapLanded(method, eventParams, sessionId);
    if (MAIN_FRAME_NAV_EVENTS.has(method)) {
      this.trackMainFrameNavigation(method, eventParams, sessionId);
    }
    if (
      method.startsWith("Network.") ||
      method === "Target.detachedFromTarget" ||
      method === "Page.frameNavigated"
    ) {
      this.trackNetworkEvent(method, eventParams, sessionId);
    }
    this.trackCrashEvent(method, eventParams, sessionId);
    this.dispatchEventListeners(method, eventParams, sessionId);
  }

  private clearSessionFrameWorlds(ctxSidKey: string): void {
    const prefix = `${ctxSidKey}:`;
    for (const key of this.inProcessFrameWorlds.keys()) {
      if (key.startsWith(prefix)) this.inProcessFrameWorlds.delete(key);
    }
    for (const key of this.iframeFrameIds.keys()) {
      if (key.startsWith(prefix)) this.iframeFrameIds.delete(key);
    }
    for (const key of this.childFrameIds) {
      if (key.startsWith(prefix)) this.childFrameIds.delete(key);
    }
  }

  private handleFrameNavigatedOrDetached(
    method: "Page.frameNavigated" | "Page.frameDetached",
    eventParams: CdpJsonObject,
    ctxSidKey: string,
  ): void {
    const frame = isRecord(eventParams["frame"]) ? eventParams["frame"] : undefined;
    const fid =
      (frame ? asOptString(frame["id"]) : undefined) ?? asOptString(eventParams["frameId"]);
    if (!fid) return;
    this.inProcessFrameWorlds.delete(`${ctxSidKey}:${fid}`);
    if (method === "Page.frameDetached") {
      this.childFrameIds.delete(`${ctxSidKey}:${fid}`);
      // An iframe element moved in the document gets a new frame.
      this.forgetIframeFrameId(fid);
      return;
    }
    // Main frame navigation destroys all child frame worlds on this session
    if (!frame?.["parentId"]) {
      this.mainFrameIds.set(ctxSidKey, fid);
      this.mainContextIds.delete(ctxSidKey);
      this.clearSessionFrameWorlds(ctxSidKey);
    }
  }

  private parseDefaultExecutionContext(
    eventParams: CdpJsonObject,
  ): { ctxId: number; frameId: string | undefined } | null {
    const ctx = isRecord(eventParams["context"]) ? eventParams["context"] : undefined;
    if (!ctx || typeof ctx["id"] !== "number") return null;
    const aux = isRecord(ctx["auxData"]) ? ctx["auxData"] : undefined;
    if (!aux || aux["isDefault"] !== true) return null;
    if (aux["type"] !== undefined && aux["type"] !== "default") return null;
    return { ctxId: ctx["id"], frameId: asOptString(aux["frameId"]) };
  }

  private handleExecutionContextCreated(eventParams: CdpJsonObject, ctxSidKey: string): void {
    const info = this.parseDefaultExecutionContext(eventParams);
    if (!info) return;
    const knownMain = this.mainFrameIds.get(ctxSidKey);
    if (knownMain) {
      if (info.frameId === knownMain) this.mainContextIds.set(ctxSidKey, info.ctxId);
      return;
    }
    if (
      info.frameId &&
      !this.childFrameIds.has(`${ctxSidKey}:${info.frameId}`) &&
      !this.mainContextIds.has(ctxSidKey)
    ) {
      this.mainFrameIds.set(ctxSidKey, info.frameId);
      this.mainContextIds.set(ctxSidKey, info.ctxId);
    }
  }

  private handleExecutionContextDestroyed(eventParams: CdpJsonObject, ctxSidKey: string): void {
    const destroyedId =
      typeof eventParams["executionContextId"] === "number"
        ? eventParams["executionContextId"]
        : undefined;
    if (destroyedId !== undefined && this.mainContextIds.get(ctxSidKey) === destroyedId) {
      this.mainContextIds.delete(ctxSidKey);
    }
  }

  private handleLifecycleEvent(
    method: string,
    eventParams: CdpJsonObject,
    ctxSidKey: string,
  ): void {
    if (method === "Page.frameNavigated" || method === "Page.frameDetached") {
      this.handleFrameNavigatedOrDetached(method, eventParams, ctxSidKey);
    } else if (method === "Page.frameAttached") {
      const fid = asOptString(eventParams["frameId"]);
      if (fid) this.childFrameIds.add(`${ctxSidKey}:${fid}`);
    } else if (method === "Runtime.executionContextCreated") {
      this.handleExecutionContextCreated(eventParams, ctxSidKey);
    } else if (method === "Runtime.executionContextDestroyed") {
      this.handleExecutionContextDestroyed(eventParams, ctxSidKey);
    } else if (method === "Runtime.executionContextsCleared") {
      this.mainContextIds.delete(ctxSidKey);
    } else if (method === "Target.detachedFromTarget") {
      const detachedSid = asOptString(eventParams["sessionId"]);
      if (detachedSid) {
        this.mainContextIds.delete(detachedSid);
        this.mainFrameIds.delete(detachedSid);
        this.tapLandedBindingSessions.delete(detachedSid);
      }
    }
  }

  private recordEvalStartBinding(method: string, eventParams: CdpJsonObject): void {
    if (method !== "Runtime.bindingCalled") return;
    const name = asOptString(eventParams["name"]);
    const payload = asOptString(eventParams["payload"]);
    if (name?.startsWith(EVAL_START_BINDING) && payload !== undefined) {
      this.evalStarts.add(payload);
    }
  }

  private isActiveSessionEvent(sessionId: string | undefined): boolean {
    return !this.activeSessionId || !sessionId || sessionId === this.activeSessionId;
  }

  private recordTapLanded(
    method: string,
    eventParams: CdpJsonObject,
    sessionId: string | undefined,
  ): void {
    if (method !== "Runtime.bindingCalled" || eventParams["name"] !== TAP_LANDED_BINDING) return;
    if (!this.isActiveSessionEvent(sessionId)) return;
    this.tapLandedToken = Number(eventParams["payload"]);
    this.tapLandedListener?.();
  }

  private trackMainFrameNavigation(
    method: string,
    eventParams: CdpJsonObject,
    sessionId: string | undefined,
  ): void {
    if (!this.isActiveSessionEvent(sessionId)) return;
    if (method === "Page.frameNavigated") {
      const frame = isRecord(eventParams["frame"]) ? eventParams["frame"] : undefined;
      if (frame?.["parentId"]) return;
    } else {
      const frameId = asOptString(eventParams["frameId"]);
      const knownMain = this.mainFrameIds.get(sessionId ?? this.activeSessionId ?? "");
      if (frameId && knownMain && frameId !== knownMain) return;
    }
    this.mainFrameNavSeq += 1;
  }

  private dispatchEventListeners(
    method: string,
    eventParams: CdpJsonObject,
    sessionId: string | undefined,
  ): void {
    const listeners = this.eventListeners.get(method);
    if (!listeners || listeners.size === 0) return;
    for (const fn of listeners) {
      try {
        fn(eventParams, sessionId);
      } catch {
        // listener error must not kill socket loop
      }
    }
  }

  private handleTargetCrashed(sessionId: string | undefined): void {
    const sid = sessionId ?? this.activeSessionId;
    if (!sid) return;
    this.crashedSessions.add(sid);
    for (const [id, entry] of this.pending) {
      if (entry.sessionId !== sid || reachesCrashedPage(entry.method)) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new PageCrashedError(entry.method));
    }
  }

  private trackCrashEvent(
    method: string,
    params: CdpJsonObject,
    sessionId: string | undefined,
  ): void {
    if (method === "Inspector.targetCrashed") {
      this.handleTargetCrashed(sessionId);
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const detachedSessionId = asOptString(params["sessionId"]);
      if (detachedSessionId) this.crashedSessions.delete(detachedSessionId);
      return;
    }
    const frame = isRecord(params["frame"]) ? params["frame"] : undefined;
    if (
      method === "Inspector.targetReloadedAfterCrash" ||
      (method === "Page.frameNavigated" && !frame?.["parentId"])
    ) {
      const sid = sessionId ?? this.activeSessionId;
      if (sid) this.crashedSessions.delete(sid);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    for (const cancel of Array.from(this.pendingEventCancels)) {
      cancel(error);
    }
    this.pendingEventCancels.clear();
  }

  setSessionId(sessionId: string | null): void {
    this.activeSessionId = sessionId;
    this.inProcessFrameWorlds.clear();
    this.iframeFrameIds.clear();
  }

  get sessionId(): string | null {
    return this.activeSessionId;
  }

  /** Register an attached cross-origin iframe (OOPIF) flattened CDP session. */
  addChildSession(sessionId: string, meta?: { targetId?: string; url?: string }): void {
    this.childSessions.set(sessionId, { sessionId, ...meta });
    this.frameLayoutChangedAt = Date.now();
  }

  /** Update cached URL metadata for an OOPIF child session when `Target.targetInfoChanged` fires. */
  updateChildSessionByTargetId(targetId: string, meta: { url?: string }): void {
    for (const entry of this.childSessions.values()) {
      if (entry.targetId === targetId && meta.url !== undefined) {
        entry.url = meta.url;
      }
    }
  }

  removeChildSession(sessionId: string): void {
    this.forgetIframeFrameId(this.childSessions.get(sessionId)?.targetId);
    this.childSessions.delete(sessionId);
  }

  private forgetIframeFrameId(frameId: string | undefined): void {
    if (!frameId) return;
    for (const [key, known] of this.iframeFrameIds) {
      if (known === frameId) this.iframeFrameIds.delete(key);
    }
  }

  clearChildSessions(): void {
    this.childSessions.clear();
    this.inProcessFrameWorlds.clear();
  }

  getChildSessions(): CdpChildSessionInfo[] {
    return Array.from(this.childSessions.values());
  }

  private useInjectedRuntime = false;
  private mainFrameNavSeq = 0;
  private tapGuardArmedNavSeq = -1;
  /** Numbers each armed tap; the page echoes the number of a tap that landed. */
  private tapGuardSeq = 0;
  private tapGuardArmedToken = 0;
  private tapLandedToken = 0;
  private tapLandedListener: (() => void) | null = null;
  private tapLandedBindingSessions = new Set<string>();

  private ensureTapLandedBinding(): void {
    const sid = this.activeSessionId;
    const key = sid ?? "";
    if (this.tapLandedBindingSessions.has(key)) return;
    this.tapLandedBindingSessions.add(key);
    // Sent ahead of the arming wait on the same session. The page calls it only when present, so
    // a binding that is not there yet only means the guard is asked afterwards, as before.
    void this.sendCommand("Runtime.addBinding", { name: TAP_LANDED_BINDING }, sid).catch(() => {
      this.tapLandedBindingSessions.delete(key);
    });
  }

  /** An armed tap gets its own number, which the page echoes over the binding when it lands. */
  private numberTapGuard(
    opts: DomWaitForSelectorOptions | undefined,
  ): DomWaitForSelectorOptions | undefined {
    if (!opts?.armTapGuard) return opts;
    this.ensureTapLandedBinding();
    return { ...opts, tapGuardToken: ++this.tapGuardSeq };
  }

  /**
   * Answer failFastWhenIdle's "is the network quiet?" from `Network.*` events instead of a
   * fetch/XHR wrapper in the page. Only for hosts that enable the Network domain on every
   * page and frame session.
   */
  enableHostNetworkTracking(enabled = true): void {
    this.hostNetworkTracking = enabled;
  }

  private trackRequestWillBeSent(key: string, params: CdpJsonObject): void {
    // Document loads are waited for through readyState; an OOPIF document request starts here
    // and ends in the iframe's session (or never), which would keep the page "busy" forever.
    const reqType = params["type"];
    if (reqType === "Document") return;
    const reqObj = isRecord(params["request"]) ? params["request"] : undefined;
    const reqUrl = reqObj ? asOptString(reqObj["url"]) : undefined;
    if (reqType === "EventSource" && isDevServerReloadChannel(reqUrl)) return;
    const loaderId = asOptString(params["loaderId"]);
    this.inflightRequests.set(key, loaderId);
    if (reqType === "EventSource") this.openStreams.set(key, false);
  }

  private trackWebSocketCreated(key: string, params: CdpJsonObject): void {
    const wsUrl = asOptString(params["url"]);
    if (isDevServerReloadChannel(wsUrl)) return;
    this.inflightRequests.set(key, undefined);
    this.openStreams.set(key, false);
  }

  private trackWebSocketHandshake(key: string, params: CdpJsonObject): void {
    const rawReq: unknown = params["request"];
    const rawHeaders: unknown = isRecord(rawReq) ? rawReq["headers"] : undefined;
    if (!isRecord(rawHeaders)) return;
    const protocol = Object.entries(rawHeaders).find(
      ([name]) => name.toLowerCase() === "sec-websocket-protocol",
    )?.[1];
    if (typeof protocol === "string" && /hmr|livereload/i.test(protocol)) {
      this.inflightRequests.delete(key);
    }
  }

  private clearSessionNetworkState(prefix: string, keepLoaderId?: string): void {
    for (const [id, loaderId] of this.inflightRequests) {
      if (!id.startsWith(prefix)) continue;
      if (keepLoaderId !== undefined && loaderId === keepLoaderId) continue;
      this.inflightRequests.delete(id);
      this.openStreams.delete(id);
    }
  }

  private trackFrameNavigatedNetwork(params: CdpJsonObject, sessionId?: string): void {
    // A new document: what the old one had open (an EventSource, a pending fetch) is gone,
    // and Chrome does not always report it as failed.
    const frame = isRecord(params["frame"]) ? params["frame"] : undefined;
    if (frame?.["parentId"]) return;
    const frameLoaderId = frame ? asOptString(frame["loaderId"]) : undefined;
    const prefix = `${sessionId ?? ""}:`;
    for (const [id, loaderId] of this.inflightRequests) {
      if (id.startsWith(prefix) && loaderId !== frameLoaderId) {
        this.inflightRequests.delete(id);
        this.openStreams.delete(id);
      }
    }
  }

  private handleNetworkActivityEvent(method: string, key: string, params: CdpJsonObject): boolean {
    if (method === "Network.requestWillBeSent") {
      this.trackRequestWillBeSent(key, params);
      return true;
    }
    if (method === "Network.webSocketCreated") {
      this.trackWebSocketCreated(key, params);
      return true;
    }
    if (method === "Network.webSocketWillSendHandshakeRequest") {
      this.trackWebSocketHandshake(key, params);
      return true;
    }
    if (
      method === "Network.loadingFinished" ||
      method === "Network.loadingFailed" ||
      method === "Network.webSocketClosed"
    ) {
      this.inflightRequests.delete(key);
      this.openStreams.delete(key);
      return true;
    }
    return this.handleNetworkStreamActivity(method, key);
  }

  private handleNetworkStreamActivity(method: string, key: string): boolean {
    if (
      method === "Network.eventSourceMessageReceived" ||
      method === "Network.webSocketFrameReceived"
    ) {
      if (this.openStreams.has(key)) this.openStreams.set(key, true);
      return true;
    }
    return method === "Network.webSocketFrameSent" || method === "Network.dataReceived";
  }

  private trackNetworkEvent(method: string, params: CdpJsonObject, sessionId?: string): void {
    if (method === "Target.detachedFromTarget") {
      const detachedSid = asOptString(params["sessionId"]) ?? "";
      this.clearSessionNetworkState(`${detachedSid}:`);
      return;
    }
    if (method === "Page.frameNavigated") {
      this.trackFrameNavigatedNetwork(params, sessionId);
      return;
    }
    const reqId = asOptString(params["requestId"]) ?? "";
    const key = `${sessionId ?? ""}:${reqId}`;
    if (this.handleNetworkActivityEvent(method, key, params)) {
      this.lastNetworkActivityAt = Date.now();
    }
  }

  /** Ms until the network has been quiet for `quietMs` (0 when it already has). */
  private networkBusyForMs(quietMs: number, idleStreams?: "busy" | "quiet-after-message"): number {
    for (const key of this.inflightRequests.keys()) {
      // A stream that already delivered a message is quiet once no message came for quietMs.
      if (idleStreams === "quiet-after-message" && this.openStreams.get(key) === true) continue;
      return 50;
    }
    return Math.max(0, this.lastNetworkActivityAt + quietMs - Date.now());
  }

  enableInjectedRuntime(enabled = true): void {
    this.useInjectedRuntime = enabled;
  }

  supportsInlineTapGuard(): boolean {
    return true;
  }

  async checkTapGuard(): Promise<boolean> {
    const armedSeq = this.tapGuardArmedNavSeq;
    this.tapGuardArmedNavSeq = -1;
    // The pointer events already started a main-frame navigation: the click landed and the
    // departing execution context is being torn down, so skip the Runtime.evaluate round trip.
    if (armedSeq >= 0 && this.mainFrameNavSeq !== armedSeq) return false;
    const evalPromise = this.evaluateOnSessionWithTimeout<boolean>(
      this.activeSessionId,
      "(window.__spanaRt&&window.__spanaRt.checkTapGuard?window.__spanaRt.checkTapGuard():(()=>{const m=!!window.__spanaTapMissed;if(window.__spanaTapGuardCleanup)window.__spanaTapGuardCleanup();delete window.__spanaTapMissed;return m;})())",
      1_500,
    ).catch(() => false);
    if (armedSeq < 0) return evalPromise;
    // A tap that landed reports so over the binding, with the number it was armed with, about
    // when the input is acknowledged: one round trip sooner than the eval's answer. The eval still
    // runs, and disarms the guard before any later command on this session does. A miss, a report
    // for another tap, or no report waits for the eval.
    const landed = this.waitTapLanded(this.tapGuardArmedToken);
    const navStarted = this.waitMainFrameNavigation(armedSeq);
    try {
      return await Promise.race([evalPromise, navStarted.promise, landed]);
    } finally {
      this.tapLandedListener = null;
      navStarted.cancel();
    }
  }

  private waitTapLanded(armedToken: number): Promise<false> {
    return new Promise<false>((resolve) => {
      const check = () => {
        if (this.tapLandedToken === armedToken) resolve(false);
      };
      this.tapLandedListener = check;
      check();
    });
  }

  /** Resolves once a main-frame navigation started after the tap was armed at `armedSeq`. */
  private waitMainFrameNavigation(armedSeq: number): {
    promise: Promise<false>;
    cancel: () => void;
  } {
    const offs: Array<() => void> = [];
    const cancel = () => {
      for (const off of offs.splice(0)) off();
    };
    const promise = new Promise<false>((resolve) => {
      const onNav = (_p: CdpJsonObject, sid?: string) => {
        if (!this.isActiveSessionEvent(sid) || this.mainFrameNavSeq === armedSeq) return;
        cancel();
        resolve(false);
      };
      for (const method of MAIN_FRAME_NAV_EVENTS) offs.push(this.onEvent(method, onNav));
    });
    return { promise, cancel };
  }

  private async invokeDom<T>(
    sessionId: string | null | undefined,
    method: InjectedRuntimeMethod,
    args: unknown[],
    fallbackScript: () => string,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.useInjectedRuntime) {
      return this.evaluateOnSessionWithTimeout<T>(sessionId, fallbackScript(), timeoutMs);
    }
    const callExpr = buildInjectedCallScript(method, ...args);
    const res = await this.evaluateOnSessionWithTimeout<T | typeof SPANA_RUNTIME_MISSING_SENTINEL>(
      sessionId,
      callExpr,
      timeoutMs,
    );
    if (res !== SPANA_RUNTIME_MISSING_SENTINEL) {
      return res;
    }
    // Runtime wasn't present on this execution context yet (e.g. already-loaded page) — install once & retry
    await this.evaluateOnSessionWithTimeout(sessionId, SPANA_INJECTED_RUNTIME_SCRIPT, timeoutMs);
    return this.evaluateOnSessionWithTimeout<T>(sessionId, callExpr, timeoutMs);
  }

  setFrameOffsetResolver(resolver: CdpFrameOffsetResolver | undefined): void {
    this.frameOffsetResolver = resolver;
  }

  onEvent<K extends keyof CdpEventMap>(
    method: K,
    listener: (params: CdpEventMap[K], sessionId?: string) => void,
  ): () => void;
  onEvent(
    method: string,
    listener: (params: CdpJsonObject, sessionId?: string) => void,
  ): () => void;
  onEvent(
    method: string,
    listener: {
      bivariance(params: CdpJsonObject, sessionId?: string): void;
    }["bivariance"],
  ): () => void {
    return this.addRawEventListener(method, listener);
  }

  private addRawEventListener(
    method: string,
    listener: {
      bivariance(params: CdpJsonObject, sessionId?: string): void;
    }["bivariance"],
  ): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  waitForEventCancellable<K extends keyof CdpEventMap>(
    method: K,
    timeoutMs?: number,
    predicate?: (params: CdpEventMap[K], sessionId?: string) => boolean,
  ): CancellableEventWait<CdpEventMap[K]>;
  waitForEventCancellable<T = CdpJsonObject>(
    method: string,
    timeoutMs?: number,
    predicate?: (params: T, sessionId?: string) => boolean,
  ): CancellableEventWait<T>;
  waitForEventCancellable<T = CdpJsonObject>(
    method: string,
    timeoutMs: number = this.timeoutMs,
    predicate?: (params: T, sessionId?: string) => boolean,
  ): CancellableEventWait<T> {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let off: (() => void) | undefined;
    let abortOnClose: ((err: Error) => void) | undefined;
    let rejectFn: ((err: Error) => void) | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (off) {
        off();
        off = undefined;
      }
      if (abortOnClose) {
        this.pendingEventCancels.delete(abortOnClose);
        abortOnClose = undefined;
      }
    };

    const promise = new Promise<T>((resolve, reject) => {
      rejectFn = reject;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`CDP event "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      abortOnClose = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      this.pendingEventCancels.add(abortOnClose);
      const onMatch = (rawParams: CdpJsonObject, sessionId?: string) => {
        if (settled) return;
        const params = uncheckedCast<T>(rawParams);
        if (predicate && !predicate(params, sessionId)) return;
        settled = true;
        cleanup();
        resolve(params);
      };
      off = this.addRawEventListener(method, onMatch);
    });

    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      promise.catch(handledByLaterAwait);
      rejectFn?.(new Error(`CDP event "${method}" cancelled`));
    };

    return { promise, cancel };
  }

  waitForEvent<T = CdpJsonObject>(
    method: string,
    timeoutMs: number = this.timeoutMs,
    predicate?: (params: T, sessionId?: string) => boolean,
  ): Promise<T> {
    return this.waitForEventCancellable<T>(method, timeoutMs, predicate).promise;
  }

  private deviceMetrics = new Map<string, object>();

  /**
   * Re-send a page's last viewport override. An out-of-process iframe that attaches after the
   * override routes input by stale data: on Linux a click below y=600 (the headless screen) went
   * to the parent's <iframe> element instead of into the frame (1.32). Re-sending fixes it.
   */
  async reapplyDeviceMetrics(sessionId: string | undefined): Promise<void> {
    const params = this.deviceMetrics.get(sessionId ?? this.activeSessionId ?? "");
    if (params) {
      await this.sendCommand("Emulation.setDeviceMetricsOverride", params, sessionId).catch(
        ignoreBestEffortFailure,
      );
    }
  }

  private prepareCommandSession(
    method: string,
    params: object,
    sessionId: string | null | undefined,
  ): string | null {
    const resolvedSessionId = sessionId === undefined ? this.activeSessionId : sessionId;
    if (
      resolvedSessionId &&
      this.crashedSessions.has(resolvedSessionId) &&
      !reachesCrashedPage(method)
    ) {
      throw new PageCrashedError(method);
    }
    if (method === "Emulation.setDeviceMetricsOverride") {
      this.deviceMetrics.set(resolvedSessionId ?? "", params);
    }
    return resolvedSessionId;
  }

  private transmitCommandPayload(ws: MinimalWebSocket, payload: CdpCommandPayload): void {
    logCdp("send", payload);
    if (ws.sendParsed) {
      ws.sendParsed(payload);
    } else {
      ws.send(serializeCdpCommandPayload(payload, payload.id, payload.method, payload.sessionId));
    }
  }

  async sendCommand<T = CdpJsonObject>(
    method: string,
    params: object = {},
    sessionId?: string | null,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.permanentlyClosed) {
      throw new Error(this.closedReason);
    }
    if (!this.isConnected()) {
      await this.connect();
    }
    const ws = this.ws;
    if (!ws) throw new Error("CDP WebSocket is not connected");
    const resolvedSessionId = this.prepareCommandSession(method, params, sessionId);
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${effectiveTimeout}ms`));
        if (method !== "Browser.getVersion") this.probeLiveness();
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: (value) => resolve(uncheckedCast<T>(value)),
        reject,
        timer,
        method,
        sessionId: resolvedSessionId,
      });
      const payload: CdpCommandPayload = { id, method, params };
      if (resolvedSessionId) {
        payload.sessionId = resolvedSessionId;
      }
      this.transmitCommandPayload(ws, payload);
    });
  }

  private createContextDestroyedRace(
    targetSid: string | null,
    contextId: number | undefined,
    startToken: string | undefined,
  ): ContextDestroyedRace {
    let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribers: Array<() => void> = [];
    const promise = new Promise<never>((_resolve, reject) => {
      const triggerAbort = (reason: string) => {
        if (abortGraceTimer !== undefined) return;
        abortGraceTimer = setTimeout(() => {
          // Code that never started is still queued: it runs on the new document (or Chrome
          // rejects it), so wait for Chrome's own answer instead of failing it here.
          if (startToken && !this.evalStarts.has(startToken)) return;
          reject(new Error(`Execution context was destroyed (${reason})`));
        }, 150);
      };
      unsubscribers.push(
        this.onEvent("Runtime.executionContextsCleared", (_p, sid) => {
          if (matchesCdpSession(sid, targetSid)) triggerAbort("executionContextsCleared");
        }),
      );
      unsubscribers.push(
        contextId !== undefined
          ? this.onEvent("Runtime.executionContextDestroyed", (p, sid) => {
              if (matchesCdpSession(sid, targetSid) && p.executionContextId === contextId) {
                triggerAbort("executionContextDestroyed");
              }
            })
          : this.onEvent("Page.frameNavigated", (p, sid) => {
              if (matchesCdpSession(sid, targetSid) && p.frame && !p.frame.parentId) {
                triggerAbort("mainFrameNavigated");
              }
            }),
      );
    });
    // Prevent unhandled rejection if evalPromise settles first
    promise.catch(handledByLaterAwait);
    return {
      promise,
      cleanup: () => {
        if (abortGraceTimer !== undefined) {
          clearTimeout(abortGraceTimer);
          abortGraceTimer = undefined;
        }
        for (const off of unsubscribers) off();
      },
    };
  }

  private async evaluateSingleAttempt<T>(
    expression: string,
    sessionId: string | null | undefined,
    targetSid: string | null,
    remaining: number,
    contextId: number | undefined,
    startToken: string | undefined,
  ): Promise<T> {
    const evalParams: CdpRuntimeEvaluateParams = {
      expression,
      returnByValue: true,
      awaitPromise: true,
    };
    if (contextId !== undefined) {
      evalParams.contextId = contextId;
    }
    const evalPromise = this.sendCommand<CdpEvalResponse<T>>(
      "Runtime.evaluate",
      evalParams,
      sessionId,
      remaining,
    );
    const race = this.createContextDestroyedRace(targetSid, contextId, startToken);
    try {
      const response = await Promise.race([evalPromise, race.promise]);
      return extractEvalResponseValue(response);
    } finally {
      race.cleanup();
    }
  }

  private buildProbedEvalExpression<T>(
    script: string | EvalCallback<T>,
    args: unknown[],
    contextId: number | undefined,
    startToken: string | undefined,
  ): string {
    const body = buildEvaluateExpression(script, args);
    if (!startToken) return body;
    // The probe statement reports (over Runtime.bindingCalled) that the code began to run.
    return (
      buildEvalStartProbe(
        `${EVAL_START_BINDING}_${startToken}`,
        startToken,
        contextId !== undefined,
      ) + body
    );
  }

  private async runEvaluateWithRetries<T>(
    expression: string,
    sessionId: string | null | undefined,
    targetSid: string | null,
    deadline: number,
    contextId: number | undefined,
    maxAttempts: number,
    startToken: string | undefined,
    attempt: number,
  ): Promise<T> {
    const remaining = Math.max(250, deadline - Date.now());
    try {
      return await this.evaluateSingleAttempt<T>(
        expression,
        sessionId,
        targetSid,
        remaining,
        contextId,
        startToken,
      );
    } catch (err) {
      const msg = Predicate.isError(err) ? err.message : String(err);
      if (!isContextDestroyedMessage(msg) || attempt >= maxAttempts - 1 || Date.now() >= deadline) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 80));
      return this.runEvaluateWithRetries<T>(
        expression,
        sessionId,
        targetSid,
        deadline,
        contextId,
        maxAttempts,
        startToken,
        attempt + 1,
      );
    }
  }

  private async evaluateOnSessionWithTimeout<T = unknown>(
    sessionId: string | null | undefined,
    script: string | EvalCallback<T>,
    timeoutMs?: number,
    args: unknown[] = [],
    contextId?: number,
    maxAttempts = 3,
    startToken?: string,
  ): Promise<T> {
    const expression = this.buildProbedEvalExpression(script, args, contextId, startToken);
    const deadline = Date.now() + (timeoutMs ?? this.timeoutMs);
    const targetSid = sessionId === undefined ? this.activeSessionId : sessionId;
    if (maxAttempts <= 0) {
      throw new Error("CDP evaluate failed: execution context was destroyed");
    }
    return this.runEvaluateWithRetries<T>(
      expression,
      sessionId,
      targetSid,
      deadline,
      contextId,
      maxAttempts,
      startToken,
      0,
    );
  }

  /** Single-attempt evaluate that fails immediately on navigation instead of sleeping/retrying. */
  async evaluateFast<T = unknown>(
    script: string | EvalCallback<T>,
    ...args: unknown[]
  ): Promise<T> {
    return this.evaluateOnSessionWithTimeout<T>(undefined, script, 2_000, args, undefined, 1);
  }

  /**
   * User code (`app.evaluate()`): runs at most once. When a navigation destroys the document
   * before the code started, it runs on the new document instead; when the code had started, it
   * fails with `EvalInterruptedError` and is not re-run (it may have side effects).
   */
  private async handleEvaluateOnceError(
    error: Error,
    bound: Promise<boolean>,
    token: string,
    sidKey: string,
    scopedCtxId: number | undefined,
    attempt: number,
  ): Promise<void> {
    const msg = error.message;
    const started = (await bound) ? this.evalStarts.has(token) : !/Cannot find context/i.test(msg);
    if (!isContextDestroyedMessage(msg)) throw error;
    if (started) throw new EvalInterruptedError(msg);
    if (scopedCtxId !== undefined && this.mainContextIds.get(sidKey) === scopedCtxId) {
      this.mainContextIds.delete(sidKey);
    }
    if (attempt >= 1) throw error;
    await new Promise((r) => setTimeout(r, 60));
  }

  private async runEvaluateOnceAttempt<T>(
    sid: string | null,
    sidKey: string,
    script: string | EvalCallback<T>,
    args: unknown[],
    attempt: number,
  ): Promise<T> {
    // Scope addBinding to the tracked main context when known (avoiding iframe broadcast and
    // removeBinding). One name per call so concurrent calls do not collide (3.35).
    const token = `e${++this.evalSeq}`;
    const name = `${EVAL_START_BINDING}_${token}`;
    const scopedCtxId = this.mainContextIds.get(sidKey);
    const addBindingParams =
      scopedCtxId !== undefined ? { name, executionContextId: scopedCtxId } : { name };
    const bound = this.sendCommand("Runtime.addBinding", addBindingParams, sid).then(
      () => true,
      () => false,
    );
    try {
      return await this.evaluateOnSessionWithTimeout<T>(
        sid,
        script,
        undefined,
        args,
        scopedCtxId,
        1,
        token,
      );
    } catch (err) {
      const error = Predicate.isError(err) ? err : new Error(String(err));
      await this.handleEvaluateOnceError(error, bound, token, sidKey, scopedCtxId, attempt);
      return this.runEvaluateOnceAttempt<T>(sid, sidKey, script, args, attempt + 1);
    } finally {
      this.evalStarts.delete(token);
      if (scopedCtxId === undefined) {
        this.sendCommand("Runtime.removeBinding", { name }, sid).catch(ignoreBestEffortFailure);
      }
    }
  }

  async evaluateOnce<T = unknown>(
    script: string | EvalCallback<T>,
    ...args: unknown[]
  ): Promise<T> {
    const sid = this.activeSessionId;
    return this.runEvaluateOnceAttempt<T>(sid, sid ?? "", script, args, 0);
  }

  private evalSeq = 0;
  private evalStarts = new Set<string>();
  private mainContextIds = new Map<string, number>();
  private mainFrameIds = new Map<string, string>();
  private childFrameIds = new Set<string>();

  async evaluateOnSession<T = unknown>(
    sessionId: string | null | undefined,
    script: string | EvalCallback<T>,
    ...args: unknown[]
  ): Promise<T> {
    return this.evaluateOnSessionWithTimeout<T>(sessionId, script, undefined, args, undefined, 3);
  }

  async evaluate<T = unknown>(script: string | EvalCallback<T>, ...args: unknown[]): Promise<T> {
    return this.evaluateOnSession<T>(undefined, script, ...args);
  }

  /** Each out-of-process frame's offset at its last framed action, to see whether it moved. */
  private childOffsets = new Map<string, string>();

  /**
   * `sync`: wait 2 animation frames inside the OOPIF so its compositor has the hit-test region
   * before the click — always (`true`), or only when the frame moved since its last framed action
   * or is new (`"if-moved"`: the page scrolled it, spana revealed it, it just attached).
   */
  private async applyChildOffset(
    matches: DomElementMatch[],
    child: CdpChildSessionInfo,
    sync: boolean | "if-moved" = false,
  ): Promise<DomElementMatch[]> {
    const resolve = () =>
      this.frameOffsetResolver
        ? this.frameOffsetResolver(child).catch(() => ({ x: 0, y: 0, scaleX: 1, scaleY: 1 }))
        : Promise.resolve({ x: 0, y: 0, scaleX: 1, scaleY: 1 });
    let offset = await resolve();
    if (sync && matches.length > 0) {
      const key = `${offset.x},${offset.y},${offset.scaleX ?? 1},${offset.scaleY ?? 1}`;
      const moved = this.childOffsets.get(child.sessionId) !== key;
      this.childOffsets.set(child.sessionId, key);
      if (sync === true || moved) {
        await this.evaluateOnSessionWithTimeout(
          child.sessionId,
          "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
          1000,
        ).catch(() => {});
        offset = await resolve();
      }
    }
    return this.applyFrameOffset(matches, offset);
  }

  private hasExplicitFrame(selector: Selector): boolean {
    return typeof selector === "object" && "frame" in selector && Boolean(selector.frame);
  }

  private getExplicitFrame(selector: Selector): Selector | undefined {
    if (typeof selector === "object" && "frame" in selector) {
      return selector.frame;
    }
    return undefined;
  }

  private stripFrameFromSelector(selector: Selector): Selector {
    if (typeof selector === "object" && "frame" in selector && selector.frame) {
      const copy = { ...selector };
      delete copy.frame;
      return copy;
    }
    return selector;
  }

  private applyFrameOffset(
    matches: DomElementMatch[],
    offset: CdpFrameTransform,
  ): DomElementMatch[] {
    const sx =
      offset.scaleX && Number.isFinite(offset.scaleX) && offset.scaleX > 0 ? offset.scaleX : 1;
    const sy =
      offset.scaleY && Number.isFinite(offset.scaleY) && offset.scaleY > 0 ? offset.scaleY : 1;
    return matches.map((m) => ({
      ...m,
      inIframe: true,
      rect: {
        ...m.rect,
        x: offset.x + m.rect.x * sx,
        y: offset.y + m.rect.y * sy,
        width: m.rect.width * sx,
        height: m.rect.height * sy,
      },
      ...ifTruthy(m.clickPoint, (v) => ({
        clickPoint: {
          x: offset.x + v.x * sx,
          y: offset.y + v.y * sy,
        },
      })),
    }));
  }

  private async inspectMatchingIframes(
    frameSel: Selector | undefined,
    contextId?: number,
    sessionId?: string | null,
  ): Promise<InspectedIframeMeta[]> {
    const matcherFn = `function __matchIframes(fSel) {
      var iframes = Array.from(document.querySelectorAll("iframe"));
      var matched = [];
      for (var i = 0; i < iframes.length; i++) {
        var el = iframes[i];
        var ok = false;
        if (typeof fSel === "string") {
          if (el.getAttribute("title") === fSel || el.getAttribute("aria-label") === fSel || el.getAttribute("name") === fSel) ok = true;
          else { try { if (el.matches(fSel)) ok = true; } catch (e) {} }
        } else if (fSel && typeof fSel === "object") {
          if (fSel.css) {
            try { if (el.matches(fSel.css)) ok = true; } catch (e) {}
          } else if (fSel.testID && (el.getAttribute("data-testid") === fSel.testID || el.getAttribute("testID") === fSel.testID)) {
            ok = true;
          } else if (fSel.accessibilityLabel && (el.getAttribute("aria-label") === fSel.accessibilityLabel || el.getAttribute("title") === fSel.accessibilityLabel)) {
            ok = true;
          } else if (fSel.text && (el.getAttribute("title") === fSel.text || el.getAttribute("aria-label") === fSel.text)) {
            ok = true;
          }
        }
        if (ok) matched.push(el);
      }
      return matched;
    }`;

    const metaList = await this.evaluateOnSessionWithTimeout<
      Array<Omit<InspectedIframeMeta, "frameId"> & { elId?: string }>
    >(
      sessionId,
      `((fSel) => {
        try {
          ${matcherFn}
          var reg = window.__spanaIframeIds || (window.__spanaIframeIds = { doc: Math.random().toString(36).slice(2), n: 0, ids: new WeakMap() });
          return __matchIframes(fSel).map((el) => {
            var elId = reg.ids.get(el);
            if (!elId) { elId = reg.doc + ":" + (++reg.n); reg.ids.set(el, elId); }
            var r = el.getBoundingClientRect();
            var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
            var cs = win && win.getComputedStyle ? win.getComputedStyle(el) : null;
            var bLeft = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0;
            var bTop = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0;
            var bRight = cs ? (parseFloat(cs.borderRightWidth) || 0) : 0;
            var bBottom = cs ? (parseFloat(cs.borderBottomWidth) || 0) : 0;
            var layoutW = el.offsetWidth || (el.clientWidth + bLeft + bRight);
            var layoutH = el.offsetHeight || (el.clientHeight + bTop + bBottom);
            var sx = layoutW > 0 ? (r.width / layoutW) : 1;
            var sy = layoutH > 0 ? (r.height / layoutH) : 1;
            if (!isFinite(sx) || sx <= 0) sx = 1;
            if (!isFinite(sy) || sy <= 0) sy = 1;
            var accessible = false;
            var isSrcdoc = el.hasAttribute("srcdoc");
            var sandboxAttr = el.getAttribute("sandbox");
            var sandboxNoScripts = sandboxAttr !== null && !/\\ballow-scripts\\b/i.test(sandboxAttr);
            try {
              var srcAttr = el.getAttribute("src") || "";
              var crossOriginSrc = false;
              if (srcAttr && !srcAttr.startsWith("about:") && !srcAttr.startsWith("javascript:")) {
                try {
                  var parsedSrc = new URL(srcAttr, window.location.href);
                  if (parsedSrc.origin !== window.location.origin) crossOriginSrc = true;
                } catch (e2) {}
              }
              accessible = !crossOriginSrc && Boolean(el.contentDocument && el.contentDocument.documentElement);
            } catch (e) {}
            return {
              elId: elId,
              src: el.src || "",
              name: el.getAttribute("name") || "",
              x: r.left + bLeft * sx,
              y: r.top + bTop * sy,
              scaleX: sx,
              scaleY: sy,
              sameOriginAccessible: accessible,
              sandboxNoScripts: sandboxNoScripts,
              isSrcdoc: isSrcdoc
            };
          });
        } catch (e) { return []; }
      })(${JSON.stringify(frameSel)})`,
      3_000,
      [],
      contextId,
      1,
    ).catch(() => []);

    if (!Array.isArray(metaList) || metaList.length === 0) return [];

    // Resolve exact CDP frameId for each matched <iframe> via DOM.describeNode so multiple
    // iframes sharing an origin never collide (2.18d). An iframe seen before is looked up in
    // the cache instead.
    const sidKey = sessionId ?? this.activeSessionId ?? "";
    return Promise.all(
      metaList.map(async ({ elId, ...info }, idx) => {
        const cacheKey = elId ? `${sidKey}:${elId}` : undefined;
        const item: InspectedIframeMeta = info;
        const known = cacheKey ? this.iframeFrameIds.get(cacheKey) : undefined;
        const frameId =
          known ??
          (await this.describeIframeFrameId(
            `((fSel, idx) => { ${matcherFn} return __matchIframes(fSel)[idx] || null; })(${JSON.stringify(frameSel)}, ${idx})`,
            contextId,
            sessionId,
          ));
        if (frameId) {
          item.frameId = frameId;
          if (cacheKey) this.iframeFrameIds.set(cacheKey, frameId);
        }
        return item;
      }),
    );
  }

  /** The CDP frameId of the `<iframe>` element `expression` evaluates to (2 round trips). */
  private async describeIframeFrameId(
    expression: string,
    contextId: number | undefined,
    sessionId: string | null | undefined,
  ): Promise<string | undefined> {
    try {
      const evalParams: CdpRuntimeEvaluateParams = { expression, returnByValue: false };
      if (contextId !== undefined) evalParams.contextId = contextId;
      const evalRes = await this.sendCommand<{ result?: { objectId?: string } }>(
        "Runtime.evaluate",
        evalParams,
        sessionId,
        2_000,
      );
      const objectId = evalRes.result?.objectId;
      if (!objectId) return undefined;
      const desc = await this.sendCommand<{
        node?: { frameId?: string; contentDocument?: { frameId?: string } };
      }>("DOM.describeNode", { objectId, depth: 1 }, sessionId, 2_000).catch(() => null);
      void this.sendCommand("Runtime.releaseObject", { objectId }, sessionId, 1_000).catch(
        ignoreBestEffortFailure,
      );
      return desc?.node?.contentDocument?.frameId ?? desc?.node?.frameId;
    } catch {
      return undefined; // Fall back to src/name matching if DOM.describeNode is unavailable
    }
  }

  /**
   * Resolve in-process cross-origin child frames (e.g. same-site subdomains such as
   * `notes.app.localhost` embedded in `studio.app.localhost`), including nested iframes.
   * Uses `DOM.describeNode` for exact `frameId` resolution + `Page.getFrameTree` +
   * `Page.createIsolatedWorld` so multiple iframes sharing an origin never collide.
   */
  private async inspectChildIframesInFrame(
    parentFrameId: string,
    topFrameId: string | undefined,
  ): Promise<InspectedIframeMeta[]> {
    if (parentFrameId === topFrameId) {
      return this.inspectMatchingIframes("iframe");
    }
    const ctxId = await this.getOrCreateFrameWorld(parentFrameId).catch(() => undefined);
    if (ctxId === undefined) return [];
    return this.inspectMatchingIframes("iframe", ctxId);
  }

  private async collectNestedMatchesInFrame(
    childFrame: FlatCdpFrame,
    childOffset: CdpFrameTransform,
    frameSel: Selector,
    flatFrames: readonly FlatCdpFrame[],
    out: ResolvedInProcessFrame[],
  ): Promise<void> {
    try {
      const ctxId = await this.getOrCreateFrameWorld(childFrame.id);
      const nestedInfos = await this.inspectMatchingIframes(frameSel, ctxId);
      const grandChildren = flatFrames.filter((f) => f.parentId === childFrame.id);
      const pool = grandChildren.length > 0 ? grandChildren : flatFrames;
      for (const nInfo of nestedInfos) {
        const match = matchInfoToFrame(nInfo, pool);
        pushUniqueResolvedFrame(out, match, composeFrameTransform(childOffset, nInfo));
      }
    } catch {
      // child frame may be out-of-process or detached
    }
  }

  private async searchNestedChildFrames(
    parentFrameId: string,
    topFrameId: string | undefined,
    parentOffset: CdpFrameTransform,
    depth: number,
    frameSel: Selector,
    flatFrames: readonly FlatCdpFrame[],
    visited: Set<string>,
    out: ResolvedInProcessFrame[],
  ): Promise<void> {
    if (depth > 4 || visited.has(parentFrameId)) return;
    visited.add(parentFrameId);
    const directChildren = flatFrames.filter((f) => f.parentId === parentFrameId);
    if (directChildren.length === 0) return;

    const childIframeRects = await this.inspectChildIframesInFrame(parentFrameId, topFrameId);
    for (const childFrame of directChildren) {
      const rectInfo = childIframeRects.find(
        (r) =>
          r.frameId === childFrame.id ||
          Boolean(r.name && childFrame.name && r.name === childFrame.name) ||
          Boolean(r.src && childFrame.url && childFrame.url.startsWith(r.src)),
      );
      const childOffset = composeFrameTransform(parentOffset, rectInfo);
      await this.collectNestedMatchesInFrame(childFrame, childOffset, frameSel, flatFrames, out);
      if (out.length === 0) {
        await this.searchNestedChildFrames(
          childFrame.id,
          topFrameId,
          childOffset,
          depth + 1,
          frameSel,
          flatFrames,
          visited,
          out,
        );
      }
    }
  }

  private collectTopLevelInProcessFrames(
    topInfos: readonly InspectedIframeMeta[],
    flatFrames: readonly FlatCdpFrame[],
  ): ResolvedInProcessFrame[] {
    const out: ResolvedInProcessFrame[] = [];
    for (const info of topInfos) {
      if (info.sameOriginAccessible) continue;
      const match = matchInfoToFrame(info, flatFrames);
      // A frame that just moved out of process answers on its own session, not here.
      if (match && this.isChildSessionFrame(match.id)) continue;
      pushUniqueResolvedFrame(out, match, {
        x: info.x,
        y: info.y,
        scaleX: info.scaleX,
        scaleY: info.scaleY,
      });
    }
    return out;
  }

  /** Same-origin iframes are reached from the parent realm, out-of-process ones on their session. */
  private needsFrameTree(known: readonly InspectedIframeMeta[] | undefined): boolean {
    if (!known || known.length === 0) return true;
    return !known.every((i) => i.sameOriginAccessible || this.isChildSessionFrame(i.frameId));
  }

  private isChildSessionFrame(frameId: string | undefined): boolean {
    if (!frameId) return false;
    for (const child of this.childSessions.values()) {
      if (child.targetId === frameId) return true;
    }
    return false;
  }

  /** `known`: the matching iframes when the caller already looked them up. */
  private async resolveInProcessChildFrames(
    selector: Selector,
    known?: readonly InspectedIframeMeta[],
  ): Promise<ResolvedInProcessFrame[]> {
    const frameSel = this.getExplicitFrame(selector);
    if (!frameSel || !this.needsFrameTree(known)) return [];

    const treeRes = await this.sendCommand<{
      frameTree?: {
        frame?: { id: string; url?: string; name?: string };
        childFrames?: readonly CdpFrameTreeNode[];
      };
    }>("Page.getFrameTree").catch(() => null);
    if (!treeRes?.frameTree?.childFrames?.length) return [];

    const topFrameId = treeRes.frameTree.frame?.id;
    const flatFrames = flattenCdpFrameTree(treeRes.frameTree.childFrames, topFrameId);
    if (flatFrames.length === 0) return [];

    const topInfos = known ?? (await this.inspectMatchingIframes(frameSel));
    // Same-origin accessible iframes (including `<iframe sandbox="allow-same-origin">` without
    // `allow-scripts`) are traversed directly in the parent realm via `iframe.contentDocument`.
    if (topInfos.length > 0 && topInfos.every((info) => info.sameOriginAccessible)) {
      return [];
    }

    const out = this.collectTopLevelInProcessFrames(topInfos, flatFrames);

    // Support nested iframes: if not matched directly in the top document, walk child frames recursively (2.18c)
    if (out.length === 0 && topInfos.length === 0 && topFrameId) {
      await this.searchNestedChildFrames(
        topFrameId,
        topFrameId,
        { x: 0, y: 0, scaleX: 1, scaleY: 1 },
        0,
        frameSel,
        flatFrames,
        new Set<string>(),
        out,
      );
    }
    return out;
  }

  private async getOrCreateFrameWorld(frameId: string, forceFresh = false): Promise<number> {
    const key = `${this.activeSessionId ?? ""}:${frameId}`;
    if (!forceFresh) {
      const cached = this.inProcessFrameWorlds.get(key);
      if (cached !== undefined) return cached;
    }
    const world = await this.sendCommand<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      {
        frameId,
        worldName: "spana-frame",
        grantUniveralAccess: false,
      },
    );
    this.inProcessFrameWorlds.set(key, world.executionContextId);
    return world.executionContextId;
  }

  private async invokeInProcessFrame<T>(
    frameId: string,
    method: InjectedRuntimeMethod,
    args: unknown[],
    fallbackScript: () => string,
    timeoutMs?: number,
  ): Promise<T> {
    const key = `${this.activeSessionId ?? ""}:${frameId}`;
    const runWithContext = async (contextId: number): Promise<T> => {
      if (!this.useInjectedRuntime) {
        return this.evaluateOnSessionWithTimeout<T>(
          undefined,
          fallbackScript(),
          timeoutMs,
          [],
          contextId,
          1,
        );
      }
      const callExpr = buildInjectedCallScript(method, ...args);
      const res = await this.evaluateOnSessionWithTimeout<
        T | typeof SPANA_RUNTIME_MISSING_SENTINEL
      >(undefined, callExpr, timeoutMs, [], contextId, 1);
      if (res !== SPANA_RUNTIME_MISSING_SENTINEL) {
        return res;
      }
      await this.evaluateOnSessionWithTimeout(
        undefined,
        SPANA_INJECTED_RUNTIME_SCRIPT,
        timeoutMs,
        [],
        contextId,
        1,
      );
      return this.evaluateOnSessionWithTimeout<T>(undefined, callExpr, timeoutMs, [], contextId, 1);
    };

    const contextId = await this.getOrCreateFrameWorld(frameId);
    try {
      return await runWithContext(contextId);
    } catch (err) {
      const msg = Predicate.isError(err) ? err.message : String(err);
      if (
        /Execution context was destroyed|Cannot find context with specified id|No frame for given id/i.test(
          msg,
        )
      ) {
        this.inProcessFrameWorlds.delete(key);
        const freshContextId = await this.getOrCreateFrameWorld(frameId, true);
        return runWithContext(freshContextId);
      }
      throw err;
    }
  }

  private async resolveMatchingChildSessions(
    selector: Selector,
    known?: readonly InspectedIframeMeta[],
  ): Promise<CdpChildSessionInfo[]> {
    const all = Array.from(this.childSessions.values());
    if (all.length === 0) return [];
    const frameSel = this.getExplicitFrame(selector);
    if (!frameSel) return all;

    const hints = extractFrameSelectorHints(frameSel);
    // Prefer exact CDP frameId matching via DOM.describeNode so multiple iframes sharing an origin never collide (2.18d)
    const inspected = known ?? (await this.inspectMatchingIframes(frameSel));
    const exactFrameIds = new Set(
      inspected.map((i) => i.frameId).filter((id): id is string => Boolean(id)),
    );
    const iframeSrcs = inspected.map((i) => i.src).filter(Boolean);
    const matched = filterChildSessionsBySpecs(all, exactFrameIds, iframeSrcs, hints);
    if (matched) return matched;

    // If the host DOM already has a matching iframe with a known frameId or non-blank src,
    // and NONE of the currently attached OOPIF sessions match it, the target OOPIF is still
    // attaching/navigating — return [] rather than returning unrelated sibling OOPIFs.
    const hasSpecificIdentity =
      exactFrameIds.size > 0 || iframeSrcs.some((src) => src !== "about:blank");
    return inspected.length === 0 || hasSpecificIdentity ? [] : all;
  }

  private async tryEvaluateFrameInParent<T>(
    frameSelector: Selector,
    script: string | ((doc: never, win: never, ...args: never[]) => T),
    args: unknown[],
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const parentExpr = buildDomFrameEvaluateScript(frameSelector, script, args);
    const res = await this.evaluateOnSession<
      { __spanaFrameEvalOk: true; value: T } | { __spanaFrameEvalOk?: false } | null | undefined
    >(undefined, parentExpr);
    return res?.["__spanaFrameEvalOk"] ? { ok: true, value: res.value } : { ok: false };
  }

  async evaluateInFrame<T = unknown>(
    frameSelector: Selector,
    script: string | ((doc: never, win: never, ...args: never[]) => T),
    ...args: unknown[]
  ): Promise<T> {
    // 1. Same-origin accessible iframes: evaluate in the parent realm bound to (contentDocument, contentWindow).
    const inspected = await this.inspectMatchingIframes(frameSelector);
    if (inspected.some((i) => i.sameOriginAccessible)) {
      const parentRes = await this.tryEvaluateFrameInParent<T>(frameSelector, script, args);
      if (parentRes.ok) return parentRes.value;
    }

    const frameExpr = buildFrameScriptExpression(script, args);
    const syntheticSel: Selector = { css: "*", frame: frameSelector };

    // 2. In-process cross-origin / opaque-sandboxed child frames (with `allow-scripts`)
    const [firstInProcess] = await this.resolveInProcessChildFrames(syntheticSel, inspected);
    if (firstInProcess) {
      const ctxId = await this.getOrCreateFrameWorld(firstInProcess.frameId);
      return this.evaluateOnSessionWithTimeout<T>(
        undefined,
        frameExpr,
        this.timeoutMs,
        [],
        ctxId,
        1,
      );
    }

    // 3. OOPIF child sessions
    if (this.childSessions.size > 0) {
      const [firstCandidate] = await this.resolveMatchingChildSessions(syntheticSel, inspected);
      if (firstCandidate) {
        return this.evaluateOnSession<T>(firstCandidate.sessionId, frameExpr);
      }
    }

    // 4. Final parent-realm attempt (e.g. iframe mounted between inspect and evaluate)
    const retryRes = await this.tryEvaluateFrameInParent<T>(frameSelector, script, args);
    if (retryRes.ok) return retryRes.value;
    throw new Error(`Iframe matching ${JSON.stringify(frameSelector)} not found`);
  }

  /**
   * Run `runMain` in the main frame in slices of {@link MAIN_FRAME_FIRST_MS}; between slices, when
   * the main frame still has no match but an attached OOPIF holds one, finish there. The main
   * frame always gets the first slice to render, so a cross-site iframe showing the same UI (same
   * test ids) cannot answer for a main page that is still rendering (2.39).
   */
  private async tryMainFrameSlice<T>(
    start: number,
    totalMs: number,
    deadline: number,
    runMain: (ms: number) => Promise<T>,
    done: (res: T) => boolean,
  ): Promise<{ finished: boolean; early: boolean; res: T }> {
    const settled = await this.mainFrameSettled(0);
    const remaining = Math.max(10, deadline - Date.now());
    const slice = Math.min(remaining, settled ? 100 : MAIN_FRAME_FIRST_MS);
    const sliceStarted = Date.now();
    let res = await runMain(slice);
    if (done(res) || Date.now() >= deadline) {
      return { finished: true, early: false, res };
    }
    const early = Date.now() - sliceStarted < slice - 50;
    if (!settled && (await this.mainFrameSettled(start + totalMs / 2 - Date.now()))) {
      res = await runMain(Math.min(Math.max(10, deadline - Date.now()), 100));
      if (done(res) || Date.now() >= deadline) {
        return { finished: true, early, res };
      }
    }
    return { finished: false, early, res };
  }

  private async mainFrameFirst<T>(
    selector: Selector,
    totalMs: number,
    runMain: (ms: number) => Promise<T>,
    done: (res: T) => boolean,
    runChild: (child: CdpChildSessionInfo, ms: number) => Promise<T>,
  ): Promise<T> {
    const start = Date.now();
    const deadline = start + totalMs;
    for (;;) {
      const mainAttempt = await this.tryMainFrameSlice(start, totalMs, deadline, runMain, done);
      if (mainAttempt.finished) return mainAttempt.res;

      const holder = await this.childSessionHolding(selector);
      if (!holder) {
        if (mainAttempt.early) return mainAttempt.res;
        continue;
      }
      // The iframe gets a slice too: a main page that renders later still gets the next look.
      const childRes = await runChild(
        holder,
        Math.min(Math.max(10, deadline - Date.now()), MAIN_FRAME_FIRST_MS),
      );
      if (done(childRes) || Date.now() >= deadline) return childRes;
    }
  }

  /**
   * The main frame in 1 s slices while no out-of-process frame is attached; once one attaches
   * (a cross-site iframe is often attached only after the page loaded), `mainFrameFirst` takes
   * over for the rest. Without this, a wait that started before the iframe attached never looked
   * into it (an un-framed tap or check of an iframe element timed out).
   */
  private async mainThenFrames<T>(
    selector: Selector,
    totalMs: number,
    timedMain: (ms: number) => Promise<T>,
    done: (res: T) => boolean,
    timedChild: (child: CdpChildSessionInfo, ms: number) => Promise<T>,
  ): Promise<T> {
    // The step's wait split by where it looked: the main frame or out-of-process iframes (3.38).
    const timed =
      <A extends unknown[]>(phase: string, fn: (...a: A) => Promise<T>) =>
      async (...a: A) => {
        const started = performance.now();
        try {
          return await fn(...a);
        } finally {
          addStepTiming(phase, performance.now() - started);
        }
      };
    const runMain = timed("mainFrame", timedMain);
    const runChild = timed("frames", timedChild);
    const deadline = Date.now() + totalMs;
    for (;;) {
      const remaining = Math.max(10, deadline - Date.now());
      if (this.childSessions.size > 0) {
        return this.mainFrameFirst(selector, remaining, runMain, done, runChild);
      }
      const slice = Math.min(remaining, MAIN_FRAME_FIRST_MS);
      const started = Date.now();
      const res = await runMain(slice);
      // An answer before the slice ended is final (e.g. a fill target that is present but not
      // fillable, which the caller then types into); only "still nothing" waits on.
      if (done(res) || Date.now() >= deadline || Date.now() - started < slice - 50) return res;
    }
  }

  /**
   * Whether the main frame has settled: load done, no DOM mutation for 500 ms (a persistent
   * observer in the page keeps the time of the last one) and, when the host tracks the network,
   * none of its own requests in flight (open streams excepted). Waits up to `maxMs` for that (0 = just look). A timer
   * that renders later is not seen.
   */
  private async mainFrameSettled(maxMs: number): Promise<boolean> {
    const wait = Math.max(0, Math.round(maxMs));
    const script = `new Promise((resolve) => {
      const quietMs = 500;
      const st = window.__spanaLastMutation || (window.__spanaLastMutation = (() => {
        const o = { t: performance.now() };
        new MutationObserver(() => { o.t = performance.now(); })
          .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        return o;
      })());
      const until = performance.now() + ${wait};
      const check = () => {
        const ok = document.readyState === "complete" && performance.now() - st.t >= quietMs;
        if (ok || performance.now() >= until) return resolve(ok);
        setTimeout(check, 50);
      };
      check();
    })`;
    const domQuiet = await this.evaluateOnSessionWithTimeout<boolean>(
      undefined,
      script,
      wait + 1000,
    ).catch(() => true);
    // Only the main frame's own requests: an iframe's traffic does not hold the main page back.
    const mainPrefix = `${this.activeSessionId ?? ""}:`;
    // An open EventSource / WebSocket never "finishes": counting it made every such check on a
    // page with a live push channel wait out half its timeout.
    const mainBusy = () =>
      [...this.inflightRequests.keys()].some(
        (k) => k.startsWith(mainPrefix) && !this.openStreams.has(k),
      );
    const deadline = Date.now() + wait;
    while (this.hostNetworkTracking && mainBusy()) {
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    return domQuiet;
  }

  /**
   * The attached OOPIF session that holds `selector` right now, when the main frame has no match.
   * Lets a waiting call go straight to that frame instead of first waiting out its whole timeout
   * in the main frame, which cannot see into a cross-origin iframe. The probes are short and run
   * side by side: a frame that is reloading or already gone counts as not holding it, and the
   * caller's usual main-frame-first path runs.
   */
  private async childSessionHolding(selector: Selector): Promise<CdpChildSessionInfo | undefined> {
    if (this.childSessions.size === 0 || this.hasExplicitFrame(selector)) return undefined;
    const probeMs = 300;
    const innerSel = this.stripFrameFromSelector(selector);
    const probe = (sessionId: string | undefined, sel: Selector) =>
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), probeMs);
        void this.invokeDom<DomElementMatch[]>(
          sessionId,
          "query",
          [sel],
          () => buildDomQueryScript(sel),
          probeMs,
        )
          .then(
            (hits) => resolve(Array.isArray(hits) && hits.length > 0),
            () => resolve(false),
          )
          .finally(() => clearTimeout(timer));
      });
    const children = await this.resolveMatchingChildSessions(selector);
    const [inMain, ...inChildren] = await Promise.all([
      probe(undefined, selector),
      ...children.map((child) => probe(child.sessionId, innerSel)),
    ]);
    if (inMain) return undefined;
    return children.find((_, i) => inChildren[i]);
  }

  private async queryChildSessions(
    selector: Selector,
    innerSel: Selector,
    childFallback: () => string,
  ): Promise<DomElementMatch[]> {
    const candidates = await this.resolveMatchingChildSessions(selector);
    for (const child of candidates) {
      const childRes = await this.invokeDom<DomElementMatch[]>(
        child.sessionId,
        "query",
        [innerSel],
        childFallback,
      ).catch(() => []);
      if (Array.isArray(childRes) && childRes.length > 0) {
        return this.applyChildOffset(childRes, child);
      }
    }
    return [];
  }

  private async queryInProcessFrames(
    selector: Selector,
    innerSel: Selector,
    childFallback: () => string,
  ): Promise<DomElementMatch[]> {
    const inProcessFrames = await this.resolveInProcessChildFrames(selector);
    for (const frame of inProcessFrames) {
      const frameRes = await this.invokeInProcessFrame<DomElementMatch[]>(
        frame.frameId,
        "query",
        [innerSel],
        childFallback,
      ).catch(() => []);
      if (Array.isArray(frameRes) && frameRes.length > 0) {
        return this.applyFrameOffset(frameRes, frame.offset);
      }
    }
    return [];
  }

  async query(selector: Selector): Promise<DomElementMatch[]> {
    const fallback = () => buildDomQueryScript(selector);
    const result = await this.invokeDom<DomElementMatch[]>(
      undefined,
      "query",
      [selector],
      fallback,
    );
    if (Array.isArray(result) && result.length > 0) return result;

    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = () => buildDomQueryScript(innerSel);

    if (this.childSessions.size > 0) {
      const childMatches = await this.queryChildSessions(selector, innerSel, childFallback);
      if (childMatches.length > 0) return childMatches;
    }

    if (this.hasExplicitFrame(selector)) {
      return this.queryInProcessFrames(selector, innerSel, childFallback);
    }
    return [];
  }

  async waitForSelector(
    selector: Selector,
    opts?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    if (!opts?.failFastWhenIdle || !this.hostNetworkTracking) {
      return this.waitForSelectorOnce(selector, opts);
    }
    // The page reports DOM quiet; an early empty answer only stands once the network has been
    // quiet for idleQuietMs too: no request in flight, no EventSource/WebSocket open (other than
    // a dev server's reload channel), no message or frame received.
    const deadline = Date.now() + (opts.timeoutMs ?? 5000);
    const quietMs = Math.max(50, Math.round(opts.idleQuietMs ?? 250));
    for (;;) {
      const matches = await this.waitForSelectorOnce(selector, {
        ...opts,
        timeoutMs: Math.max(10, deadline - Date.now()),
        hostTracksNetwork: true,
      });
      if (matches.length > 0 || Date.now() >= deadline) return matches;
      const busyMs = this.networkBusyForMs(quietMs, opts.idleStreams);
      if (busyMs <= 0) return matches;
      await new Promise((r) => setTimeout(r, Math.min(busyMs, Math.max(0, deadline - Date.now()))));
    }
  }

  /**
   * The in-frame actionability check only sees the frame's own viewport, so a target in an
   * iframe below the fold resolved to a click point outside the screen and the click went nowhere
   * (1.32). For a frame action, bring the target into the top viewport (scrollIntoView inside the
   * frame scrolls its ancestors too), and return no match when its point stays outside.
   */
  private async waitForSelectorOnce(
    selector: Selector,
    opts?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    const frameAction = Boolean(opts?.forAction) && this.hasExplicitFrame(selector);
    const knownViewport = frameAction ? await this.revealFrameElement(selector) : null;
    const waitOpts = this.numberTapGuard(opts);
    const matches = await this.waitForSelectorOnceRaw(selector, waitOpts);
    if (waitOpts?.armTapGuard && matches.length > 0) {
      this.tapGuardArmedNavSeq = this.mainFrameNavSeq;
      this.tapGuardArmedToken = waitOpts.tapGuardToken ?? 0;
    }
    if (!frameAction || matches.length === 0) return matches;
    if (await this.clickPointsOnScreen(matches, knownViewport)) return matches;
    await this.scrollIntoView(selector).catch(ignoreBestEffortFailure);
    this.frameLayoutChangedAt = Date.now();
    const again = await this.waitForSelectorOnceRaw(selector, {
      ...waitOpts,
      timeoutMs: Math.min(opts?.timeoutMs ?? 5000, 1000),
    });
    return again.length > 0 && (await this.clickPointsOnScreen(again, knownViewport)) ? again : [];
  }

  private async revealFrameElement(selector: Selector): Promise<[number, number] | null> {
    const frameSel = this.getExplicitFrame(selector);
    if (!frameSel) return null;
    const res = await this.evaluateOnSession<
      boolean | { scrolled?: boolean; viewport?: [number, number] | null }
    >(undefined, buildDomRevealScript(frameSel)).catch(() => false);
    const scrolled = typeof res === "boolean" ? res : Boolean(res.scrolled);
    if (scrolled) this.frameLayoutChangedAt = Date.now();
    const vp = typeof res === "object" ? res.viewport : null;
    return Array.isArray(vp) ? vp : null;
  }

  /** When spana last scrolled a frame into view or an out-of-process frame attached. */
  private frameLayoutChangedAt = 0;

  /**
   * Whether to wait for the frame's compositor before a framed click: only when the stability
   * wait was off, or the frame just moved or attached (its hit-test region may still be stale).
   */
  private compositorSyncNeeded(opts?: DomWaitForSelectorOptions): boolean | "if-moved" {
    if (!opts?.forAction) return false;
    return needsCompositorSync(opts) || Date.now() - this.frameLayoutChangedAt < 1000
      ? true
      : "if-moved";
  }

  private async clickPointsOnScreen(
    matches: DomElementMatch[],
    knownViewport?: [number, number] | null,
  ): Promise<boolean> {
    const vp = Array.isArray(knownViewport)
      ? knownViewport
      : await this.evaluateOnSession<[number, number]>(
          undefined,
          "[window.innerWidth, window.innerHeight]",
        ).catch(() => null);
    if (!Array.isArray(vp)) return true;
    return matches.every((m) => {
      const p = m.clickPoint ?? { x: m.rect.x + m.rect.width / 2, y: m.rect.y + m.rect.height / 2 };
      return p.x >= 0 && p.y >= 0 && p.x < vp[0] && p.y < vp[1];
    });
  }

  private async waitForSelectorMainOnlySlices(
    selector: Selector,
    opts?: DomWaitForSelectorOptions,
  ): Promise<
    | { done: true; matches: DomElementMatch[] }
    | { done: false; remainingOpts: DomWaitForSelectorOptions }
  > {
    // 1 s slices in the main frame until an out-of-process frame attaches (see mainThenFrames);
    // an answer that came early without a match (failFastWhenIdle) stands.
    const deadline = Date.now() + (opts?.timeoutMs ?? 5000);
    // A fail-fast wait needs its idle window inside one slice, or the idle timer restarts.
    const sliceMs = opts?.failFastWhenIdle
      ? Math.max(MAIN_FRAME_FIRST_MS, 2 * (opts.idleQuietMs ?? 250) + 250)
      : MAIN_FRAME_FIRST_MS;
    for (;;) {
      const slice = Math.min(Math.max(10, deadline - Date.now()), sliceMs);
      const sliceOpts = { ...opts, timeoutMs: slice };
      const started = Date.now();
      const result = await this.invokeDom<DomElementMatch[]>(
        undefined,
        "waitForSelector",
        [selector, sliceOpts],
        () => buildDomWaitForSelectorScript(selector, sliceOpts),
        Math.max(slice + 5000, this.timeoutMs),
      );
      const hits = Array.isArray(result) ? result : [];
      if (hits.length > 0 || Date.now() >= deadline || Date.now() - started < slice - 50) {
        return { done: true, matches: hits };
      }
      if (this.childSessions.size > 0) {
        return {
          done: false,
          remainingOpts: { ...opts, timeoutMs: Math.max(10, deadline - Date.now()) },
        };
      }
    }
  }

  private buildWaitForSelectorRacers(
    selector: Selector,
    innerSel: Selector,
    candidates: readonly CdpChildSessionInfo[],
    inProcessFrames: readonly ResolvedInProcessFrame[],
    rpcTimeout: number,
    opts?: DomWaitForSelectorOptions,
  ): Array<Promise<DomElementMatch[]>> {
    const fallback = () => buildDomWaitForSelectorScript(selector, opts);
    const childFallback = () => buildDomWaitForSelectorScript(innerSel, opts);
    return [
      this.invokeDom<DomElementMatch[]>(
        undefined,
        "waitForSelector",
        [selector, opts ?? {}],
        fallback,
        rpcTimeout,
      ).catch(() => []),
      ...candidates.map(async (child) => {
        const res = await this.invokeDom<DomElementMatch[]>(
          child.sessionId,
          "waitForSelector",
          [innerSel, opts ?? {}],
          childFallback,
          rpcTimeout,
        ).catch(() => []);
        return Array.isArray(res) && res.length > 0
          ? this.applyChildOffset(res, child, this.compositorSyncNeeded(opts))
          : [];
      }),
      ...inProcessFrames.map(async (frame) => {
        const res = await this.invokeInProcessFrame<DomElementMatch[]>(
          frame.frameId,
          "waitForSelector",
          [innerSel, opts ?? {}],
          childFallback,
          rpcTimeout,
        ).catch(() => []);
        return Array.isArray(res) && res.length > 0 ? this.applyFrameOffset(res, frame.offset) : [];
      }),
    ];
  }

  private async launchNewOopifWaiters(
    selector: Selector,
    innerSel: Selector,
    triedSessionIds: Set<string>,
    remaining: number,
    opts: DomWaitForSelectorOptions | undefined,
    finishPoller: (hits: DomElementMatch[]) => void,
    known?: readonly InspectedIframeMeta[],
  ): Promise<void> {
    if (this.childSessions.size === 0) return;
    const remOpts = { ...opts, timeoutMs: remaining };
    const appearedOopif = await this.resolveMatchingChildSessions(selector, known);
    for (const child of appearedOopif) {
      if (triedSessionIds.has(child.sessionId)) continue;
      triedSessionIds.add(child.sessionId);
      void (async () => {
        const res = await this.invokeDom<DomElementMatch[]>(
          child.sessionId,
          "waitForSelector",
          [innerSel, remOpts],
          () => buildDomWaitForSelectorScript(innerSel, remOpts),
          remaining + 2000,
        );
        if (Array.isArray(res) && res.length > 0) {
          finishPoller(await this.applyChildOffset(res, child, this.compositorSyncNeeded(opts)));
        }
      })().catch(ignoreBestEffortFailure);
    }
  }

  private async launchNewInProcessFrameWaiters(
    selector: Selector,
    innerSel: Selector,
    triedFrameIds: Set<string>,
    remaining: number,
    opts: DomWaitForSelectorOptions | undefined,
    finishPoller: (hits: DomElementMatch[]) => void,
    known?: readonly InspectedIframeMeta[],
  ): Promise<void> {
    const remOpts = { ...opts, timeoutMs: remaining };
    const appearedFrames = await this.resolveInProcessChildFrames(selector, known);
    for (const frame of appearedFrames) {
      if (triedFrameIds.has(frame.frameId)) continue;
      triedFrameIds.add(frame.frameId);
      void (async () => {
        const res = await this.invokeInProcessFrame<DomElementMatch[]>(
          frame.frameId,
          "waitForSelector",
          [innerSel, remOpts],
          () => buildDomWaitForSelectorScript(innerSel, remOpts),
          remaining + 2000,
        );
        if (Array.isArray(res) && res.length > 0) {
          finishPoller(this.applyFrameOffset(res, frame.offset));
        }
      })().catch(ignoreBestEffortFailure);
    }
  }

  private startDynamicFramePoller(
    selector: Selector,
    innerSel: Selector,
    candidates: readonly CdpChildSessionInfo[],
    inProcessFrames: readonly ResolvedInProcessFrame[],
    raceState: { done: boolean },
    opts?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    const triedSessionIds = new Set(candidates.map((c) => c.sessionId));
    const triedFrameIds = new Set(inProcessFrames.map((f) => f.frameId));
    const deadline = Date.now() + (opts?.timeoutMs ?? 5000);
    return new Promise<DomElementMatch[]>((resolvePoller) => {
      const pollerState = { done: false };
      const finishPoller = (hits: DomElementMatch[]) => {
        if (pollerState.done) return;
        pollerState.done = true;
        resolvePoller(hits);
      };
      void this.runDynamicFramePollLoop(
        selector,
        innerSel,
        triedSessionIds,
        triedFrameIds,
        deadline,
        raceState,
        pollerState,
        opts,
        finishPoller,
      );
    });
  }

  private async runDynamicFramePollLoop(
    selector: Selector,
    innerSel: Selector,
    triedSessionIds: Set<string>,
    triedFrameIds: Set<string>,
    deadline: number,
    raceState: { done: boolean },
    pollerState: { done: boolean },
    opts: DomWaitForSelectorOptions | undefined,
    finishPoller: (hits: DomElementMatch[]) => void,
  ): Promise<void> {
    const isDone = () => raceState.done || pollerState.done;
    while (!isDone() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      if (isDone()) break;
      const remaining = Math.max(200, deadline - Date.now());
      const polled = await this.inspectMatchingIframes(this.getExplicitFrame(selector));
      await this.launchNewOopifWaiters(
        selector,
        innerSel,
        triedSessionIds,
        remaining,
        opts,
        finishPoller,
        polled,
      );
      if (isDone()) break;
      await this.launchNewInProcessFrameWaiters(
        selector,
        innerSel,
        triedFrameIds,
        remaining,
        opts,
        finishPoller,
        polled,
      );
    }
    finishPoller([]);
  }

  private async verifyExplicitFramePresent(selector: Selector, timeoutMs: number): Promise<void> {
    const frameSel = this.getExplicitFrame(selector);
    const finalLook = await this.inspectMatchingIframes(frameSel);
    const stillMissing =
      finalLook.length === 0 &&
      (await this.resolveInProcessChildFrames(selector, finalLook)).length === 0 &&
      (await this.resolveMatchingChildSessions(selector, finalLook)).length === 0;
    if (stillMissing) {
      throw new Error(
        `Iframe matching ${JSON.stringify(frameSel)} not found within ${timeoutMs}ms`,
      );
    }
  }

  private async raceWaitForSelectorAcrossFrames(
    selector: Selector,
    explicitFrame: boolean,
    opts?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    const rpcTimeout = Math.max((opts?.timeoutMs ?? 5000) + 5000, this.timeoutMs);
    const innerSel = this.stripFrameFromSelector(selector);
    // One look at the matching iframes serves both resolvers.
    const inspected = explicitFrame
      ? await this.inspectMatchingIframes(this.getExplicitFrame(selector))
      : undefined;
    const candidates =
      this.childSessions.size > 0
        ? await this.resolveMatchingChildSessions(selector, inspected)
        : [];
    const inProcessFrames = explicitFrame
      ? await this.resolveInProcessChildFrames(selector, inspected)
      : [];

    const racers = this.buildWaitForSelectorRacers(
      selector,
      innerSel,
      candidates,
      inProcessFrames,
      rpcTimeout,
      opts,
    );
    const raceState = { done: false };
    if (explicitFrame) {
      racers.push(
        this.startDynamicFramePoller(
          selector,
          innerSel,
          candidates,
          inProcessFrames,
          raceState,
          opts,
        ),
      );
    }
    return raceFirstNonEmptyMatches(racers, raceState);
  }

  private async waitForSelectorOnceRaw(
    selector: Selector,
    opts?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    const explicitFrame = this.hasExplicitFrame(selector);
    let effectiveOpts = opts;
    if (this.childSessions.size === 0 && !explicitFrame) {
      const mainOnly = await this.waitForSelectorMainOnlySlices(selector, opts);
      if (mainOnly.done) return mainOnly.matches;
      effectiveOpts = mainOnly.remainingOpts;
    }

    // Fast immediate check on main frame first, then attached OOPIF / in-process frames. An action
    // waits for an actionable match below anyway, so it skips this look (up to 5 round trips in a frame).
    if (!effectiveOpts?.forAction) {
      const filtered = (await this.query(selector)).filter((m) => m.visible);
      if (filtered.length > 0) return filtered;
    }

    const finalMatches = await this.raceWaitForSelectorAcrossFrames(
      selector,
      explicitFrame,
      effectiveOpts,
    );
    if (finalMatches.length === 0 && explicitFrame) {
      await this.verifyExplicitFramePresent(selector, effectiveOpts?.timeoutMs ?? 5000);
    }
    return finalMatches;
  }

  async waitForHidden(selector: Selector, opts?: DomWaitForHiddenOptions): Promise<boolean> {
    const rpcTimeout = Math.max((opts?.timeoutMs ?? 5000) + 5000, this.timeoutMs);
    const fallback = () => buildDomWaitForHiddenScript(selector, opts);
    // Check in-process cross-origin frames BEFORE waiting on the main frame when `selector.frame` is set
    const explicitFrame = this.hasExplicitFrame(selector);
    const inProcessFrames = explicitFrame ? await this.resolveInProcessChildFrames(selector) : [];
    if (inProcessFrames.length > 0) {
      const innerSel = this.stripFrameFromSelector(selector);
      const childFallback = () => buildDomWaitForHiddenScript(innerSel, opts);
      const results = await Promise.all(
        inProcessFrames.map((frame) =>
          this.invokeInProcessFrame<boolean>(
            frame.frameId,
            "waitForHidden",
            [innerSel, opts ?? {}],
            childFallback,
            rpcTimeout,
          )
            .then(Boolean)
            .catch(() => true),
        ),
      );
      return results.every(Boolean);
    }

    const mainHidden = await this.invokeDom<boolean>(
      undefined,
      "waitForHidden",
      [selector, opts ?? {}],
      fallback,
      rpcTimeout,
    );
    if (!mainHidden || this.childSessions.size === 0) return mainHidden;
    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = () => buildDomWaitForHiddenScript(innerSel, opts);
    const candidates = await this.resolveMatchingChildSessions(selector);
    if (candidates.length === 0) return true;
    const childResults = await Promise.all(
      candidates.map((child) =>
        this.invokeDom<boolean>(
          child.sessionId,
          "waitForHidden",
          [innerSel, opts ?? {}],
          childFallback,
          rpcTimeout,
        )
          .then(Boolean)
          .catch(() => true),
      ),
    );
    return childResults.every(Boolean);
  }

  private async tryMatchExplicitFrameOnce(
    selector: Selector,
    innerSel: Selector,
    frameSel: Selector | undefined,
    remOpts: DomWaitForMatchOptions,
    remRpc: number,
  ): Promise<{ found: boolean; result: DomWaitForMatchResult }> {
    const inspected = await this.inspectMatchingIframes(frameSel);
    if (inspected.some((i) => i.sameOriginAccessible)) {
      const mainRes = await this.invokeDom<DomWaitForMatchResult>(
        undefined,
        "waitForMatch",
        [selector, remOpts],
        () => buildDomWaitForMatchScript(selector, remOpts),
        remRpc,
      ).catch(() => ({ matched: false }));
      return { found: true, result: mainRes };
    }

    const inProcessFrames = await this.resolveInProcessChildFrames(selector, inspected);
    if (inProcessFrames.length > 0) {
      let lastRes: DomWaitForMatchResult = { matched: false };
      for (const frame of inProcessFrames) {
        const frameRes = await this.invokeInProcessFrame<DomWaitForMatchResult>(
          frame.frameId,
          "waitForMatch",
          [innerSel, remOpts],
          () => buildDomWaitForMatchScript(innerSel, remOpts),
          remRpc,
        ).catch(() => ({ matched: false }));
        if (frameRes.matched) return { found: true, result: frameRes };
        lastRes = frameRes;
      }
      return { found: true, result: lastRes };
    }

    return this.tryMatchExplicitChildSessions(selector, innerSel, remOpts, remRpc, inspected);
  }

  private async tryMatchExplicitChildSessions(
    selector: Selector,
    innerSel: Selector,
    remOpts: DomWaitForMatchOptions,
    remRpc: number,
    known?: readonly InspectedIframeMeta[],
  ): Promise<{ found: boolean; result: DomWaitForMatchResult }> {
    const candidates =
      this.childSessions.size > 0 ? await this.resolveMatchingChildSessions(selector, known) : [];
    if (candidates.length === 0) return { found: false, result: { matched: false } };
    let lastRes: DomWaitForMatchResult = { matched: false };
    for (const child of candidates) {
      const childRes = await this.invokeDom<DomWaitForMatchResult>(
        child.sessionId,
        "waitForMatch",
        [innerSel, remOpts],
        () => buildDomWaitForMatchScript(innerSel, remOpts),
        remRpc,
      ).catch(() => ({ matched: false }));
      if (childRes.matched) return { found: true, result: childRes };
      lastRes = childRes;
    }
    return { found: true, result: lastRes };
  }

  private async waitForMatchInExplicitFrame(
    selector: Selector,
    innerSel: Selector,
    opts: DomWaitForMatchOptions,
    timeoutMs: number,
  ): Promise<DomWaitForMatchResult> {
    const deadline = Date.now() + timeoutMs;
    const frameSel = this.getExplicitFrame(selector);
    let frameEverFound = false;
    let lastRes: DomWaitForMatchResult = { matched: false };

    for (;;) {
      const remaining = Math.max(10, deadline - Date.now());
      const remOpts: DomWaitForMatchOptions = { ...opts, timeoutMs: remaining };
      const remRpc = Math.max(remaining + 5000, this.timeoutMs);
      const attempt = await this.tryMatchExplicitFrameOnce(
        selector,
        innerSel,
        frameSel,
        remOpts,
        remRpc,
      );
      if (attempt.found) {
        frameEverFound = true;
        if (attempt.result.matched) return attempt.result;
        lastRes = attempt.result;
      }
      if (Date.now() >= deadline) {
        if (!frameEverFound) {
          throw new Error(
            `Iframe matching ${JSON.stringify(frameSel)} not found within ${timeoutMs}ms`,
          );
        }
        return lastRes;
      }
      await new Promise((r) => setTimeout(r, attempt.found ? 50 : 60));
    }
  }

  private async waitForNegatedMatch(
    selector: Selector,
    innerSel: Selector,
    opts: DomWaitForMatchOptions,
    rpcTimeout: number,
  ): Promise<DomWaitForMatchResult> {
    const rawResult = await this.invokeDom<DomWaitForMatchResult | null | undefined>(
      undefined,
      "waitForMatch",
      [selector, opts],
      () => buildDomWaitForMatchScript(selector, opts),
      rpcTimeout,
    );
    const result: DomWaitForMatchResult =
      rawResult && typeof rawResult === "object" ? rawResult : { matched: false };
    if (result.matched || this.childSessions.size === 0) return result;

    // Negated: the main frame's answer stands while it has the element (2.39).
    const inMain = await this.invokeDom<DomElementMatch[]>(undefined, "query", [selector], () =>
      buildDomQueryScript(selector),
    ).catch(() => []);
    if (Array.isArray(inMain) && inMain.length > 0) return result;

    const childAttempt = await this.tryMatchExplicitChildSessions(
      selector,
      innerSel,
      opts,
      rpcTimeout,
    );
    return childAttempt.result.matched ? childAttempt.result : result;
  }

  async waitForMatch(
    selector: Selector,
    opts: DomWaitForMatchOptions,
  ): Promise<DomWaitForMatchResult> {
    const timeoutMs = opts.timeoutMs ?? 5000;
    const rpcTimeout = Math.max(timeoutMs + 5000, this.timeoutMs);
    const innerSel = this.stripFrameFromSelector(selector);

    if (this.hasExplicitFrame(selector)) {
      return this.waitForMatchInExplicitFrame(selector, innerSel, opts, timeoutMs);
    }

    // A negated check (not.*, toHaveCount(0)) is answered by the main frame alone: an iframe
    // that still shows the element must not fail it (2.39).
    const negated = Boolean(opts.negate) || (opts.kind === "count" && opts.expectedCount === 0);
    if (negated) {
      return this.waitForNegatedMatch(selector, innerSel, opts, rpcTimeout);
    }

    return this.mainThenFrames<DomWaitForMatchResult>(
      selector,
      timeoutMs,
      (ms) => {
        const sliceOpts = { ...opts, timeoutMs: ms };
        return this.invokeDom<DomWaitForMatchResult | null | undefined>(
          undefined,
          "waitForMatch",
          [selector, sliceOpts],
          () => buildDomWaitForMatchScript(selector, sliceOpts),
          Math.max(ms + 5000, this.timeoutMs),
        ).then((r) => (r && typeof r === "object" ? r : { matched: false }));
      },
      (r) => r.matched,
      (child, ms) => {
        const childOpts = { ...opts, timeoutMs: ms };
        return this.invokeDom<DomWaitForMatchResult>(
          child.sessionId,
          "waitForMatch",
          [innerSel, childOpts],
          () => buildDomWaitForMatchScript(innerSel, childOpts),
          Math.max(ms + 5000, this.timeoutMs),
        ).catch(() => ({ matched: false }));
      },
    );
  }

  private async fillChildSessions(
    selector: Selector,
    innerSel: Selector,
    value: string,
    rpcTimeout: number,
    opts?: DomFillOptions,
  ): Promise<{ tried: boolean; ok: boolean }> {
    if (this.childSessions.size === 0) return { tried: false, ok: false };
    const candidates = await this.resolveMatchingChildSessions(selector);
    if (candidates.length === 0) return { tried: false, ok: false };
    const childFallback = () => buildDomFillScript(innerSel, value, opts);
    for (const child of candidates) {
      const ok = await this.invokeDom<boolean>(
        child.sessionId,
        "fill",
        [innerSel, value, opts ?? {}],
        childFallback,
        rpcTimeout,
      ).catch(() => false);
      if (ok) return { tried: true, ok: true };
    }
    return { tried: true, ok: false };
  }

  /**
   * One fill attempt in each matching cross-origin frame: true filled, false a frame answered
   * (present but not fillable), undefined no frame answered (none yet, or gone mid-call).
   */
  private async tryFillCrossOriginFrames(
    selector: Selector,
    innerSel: Selector,
    value: string,
    inspected: readonly InspectedIframeMeta[],
    opts: DomFillOptions,
  ): Promise<boolean | undefined> {
    const rpc = Math.max((opts.timeoutMs ?? 5000) + 5000, this.timeoutMs);
    const fallback = () => buildDomFillScript(innerSel, value, opts);
    const inProcess = await this.resolveInProcessChildFrames(selector, inspected);
    const holders =
      this.childSessions.size > 0
        ? await this.resolveMatchingChildSessions(selector, inspected)
        : [];
    const attempts = [
      ...inProcess.map(
        (frame) => () =>
          this.invokeInProcessFrame<boolean>(
            frame.frameId,
            "fill",
            [innerSel, value, opts],
            fallback,
            rpc,
          ),
      ),
      ...holders.map(
        (child) => () =>
          this.invokeDom<boolean>(child.sessionId, "fill", [innerSel, value, opts], fallback, rpc),
      ),
    ];
    let answered = false;
    for (const attempt of attempts) {
      const ok = await attempt().then(Boolean, (err: unknown) =>
        FRAME_GONE_ERROR.test(err instanceof Error ? err.message : String(err)) ? undefined : false,
      );
      if (ok) return true;
      if (ok === false) answered = true;
    }
    return answered ? false : undefined;
  }

  private async fillExplicitFrame(
    selector: Selector,
    innerSel: Selector,
    value: string,
    rpcTimeout: number,
    opts?: DomFillOptions,
  ): Promise<boolean> {
    // A cross-origin frame: the main page's fill script cannot see into it and used to wait out
    // the whole timeout before the frame was tried. Only an answer from the frame ends this
    // (filled, or present but not fillable: the caller then types); a frame that throws
    // (reloading, or moving out of process right after load) is looked up again. A same-origin
    // frame is filled from the main page below.
    const deadline = Date.now() + (opts?.timeoutMs ?? 5000);
    const remaining = (): DomFillOptions => ({
      ...opts,
      timeoutMs: Math.max(10, deadline - Date.now()),
    });
    for (;;) {
      const inspected = await this.inspectMatchingIframes(this.getExplicitFrame(selector));
      if (inspected.some((i) => i.sameOriginAccessible)) break;
      const result = await this.tryFillCrossOriginFrames(
        selector,
        innerSel,
        value,
        inspected,
        remaining(),
      );
      if (result !== undefined) return result;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    const mainOpts = remaining();
    const mainFilled = await this.invokeDom<boolean>(
      undefined,
      "fill",
      [selector, value, mainOpts],
      () => buildDomFillScript(selector, value, mainOpts),
      Math.max((mainOpts.timeoutMs ?? 5000) + 5000, this.timeoutMs),
    );
    if (mainFilled) return true;
    return (await this.fillChildSessions(selector, innerSel, value, rpcTimeout, opts)).ok;
  }

  async runBatch(ops: readonly BatchStepOp[], defaultTimeoutMs = 5_000): Promise<BatchRunResponse> {
    const rpcTimeout = Math.max(defaultTimeoutMs + 10_000, this.timeoutMs, ops.length * 1_000);
    const callExpr = buildInjectedCallScript("runBatch", ops, defaultTimeoutMs);
    const res = await this.evaluateOnSessionWithTimeout<
      BatchRunResponse | typeof SPANA_RUNTIME_MISSING_SENTINEL
    >(undefined, callExpr, rpcTimeout);
    if (res !== SPANA_RUNTIME_MISSING_SENTINEL) return res;
    await this.evaluateOnSessionWithTimeout(undefined, SPANA_INJECTED_RUNTIME_SCRIPT, rpcTimeout);
    return this.evaluateOnSessionWithTimeout<BatchRunResponse>(undefined, callExpr, rpcTimeout);
  }

  async fillDom(selector: Selector, value: string, opts?: DomFillOptions): Promise<boolean> {
    const rpcTimeout = Math.max((opts?.timeoutMs ?? 5000) + 5000, this.timeoutMs);
    const innerSel = this.stripFrameFromSelector(selector);
    if (this.hasExplicitFrame(selector)) {
      return this.fillExplicitFrame(selector, innerSel, value, rpcTimeout, opts);
    }
    return this.mainThenFrames<boolean>(
      selector,
      opts?.timeoutMs ?? 5000,
      async (ms) => {
        const sliceOpts = { ...opts, timeoutMs: ms };
        return await this.invokeDom<boolean>(
          undefined,
          "fill",
          [selector, value, sliceOpts],
          () => buildDomFillScript(selector, value, sliceOpts),
          Math.max(ms + 5000, this.timeoutMs),
        ).catch(() => false);
      },
      (ok) => ok,
      async (child, ms) => {
        const childOpts = { ...opts, timeoutMs: ms };
        return await this.invokeDom<boolean>(
          child.sessionId,
          "fill",
          [innerSel, value, childOpts],
          () => buildDomFillScript(innerSel, value, childOpts),
          Math.max(ms + 5000, this.timeoutMs),
        ).catch(() => false);
      },
    );
  }

  async focusDom(selector: Selector): Promise<boolean> {
    const focused = await this.invokeDom<boolean>(undefined, "focus", [selector], () =>
      buildDomFocusScript(selector),
    ).catch(() => false);
    if (focused || !this.hasExplicitFrame(selector)) return focused;
    // A cross-origin frame is not reachable from the parent document: focus inside it.
    await this.revealFrameElement(selector);
    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = () => buildDomFocusScript(innerSel);
    for (const frame of await this.resolveInProcessChildFrames(selector)) {
      const ok = await this.invokeInProcessFrame<boolean>(
        frame.frameId,
        "focus",
        [innerSel],
        childFallback,
      ).catch(() => false);
      if (ok) return true;
    }
    if (this.childSessions.size > 0) {
      for (const child of await this.resolveMatchingChildSessions(selector)) {
        const ok = await this.invokeDom<boolean>(
          child.sessionId,
          "focus",
          [innerSel],
          childFallback,
        ).catch(() => false);
        if (ok) return true;
      }
    }
    return false;
  }

  async tapDom(selector: Selector): Promise<boolean> {
    const fallback = () => buildDomTapScript(selector);
    const mainTapped = await this.invokeDom<boolean>(undefined, "tap", [selector], fallback);
    const explicitFrame = this.hasExplicitFrame(selector);
    if (mainTapped || (this.childSessions.size === 0 && !explicitFrame)) return mainTapped;
    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = () => buildDomTapScript(innerSel);
    if (this.childSessions.size > 0) {
      const candidates = await this.resolveMatchingChildSessions(selector);
      for (const child of candidates) {
        const ok = await this.invokeDom<boolean>(
          child.sessionId,
          "tap",
          [innerSel],
          childFallback,
        ).catch(() => false);
        if (ok) return true;
      }
    }
    if (explicitFrame) {
      const inProcessFrames = await this.resolveInProcessChildFrames(selector);
      for (const frame of inProcessFrames) {
        const ok = await this.invokeInProcessFrame<boolean>(
          frame.frameId,
          "tap",
          [innerSel],
          childFallback,
        ).catch(() => false);
        if (ok) return true;
      }
    }
    return false;
  }

  async scrollIntoView(selector: Selector): Promise<DomElementMatch | null> {
    const fallback = () => buildDomScrollIntoViewScript(selector);
    const result = await this.invokeDom<DomElementMatch | null>(
      undefined,
      "scrollIntoView",
      [selector],
      fallback,
    );
    if (result) return result;
    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = () => buildDomScrollIntoViewScript(innerSel);
    if (this.childSessions.size > 0) {
      const candidates = await this.resolveMatchingChildSessions(selector);
      for (const child of candidates) {
        const childRes = await this.invokeDom<DomElementMatch | null>(
          child.sessionId,
          "scrollIntoView",
          [innerSel],
          childFallback,
        ).catch(() => null);
        if (childRes) {
          const adjusted = await this.applyChildOffset([childRes], child);
          return adjusted[0] ?? null;
        }
      }
    }
    if (this.hasExplicitFrame(selector)) {
      const inProcessFrames = await this.resolveInProcessChildFrames(selector);
      for (const frame of inProcessFrames) {
        const frameRes = await this.invokeInProcessFrame<DomElementMatch | null>(
          frame.frameId,
          "scrollIntoView",
          [innerSel],
          childFallback,
        ).catch(() => null);
        if (frameRes) {
          const adjusted = this.applyFrameOffset([frameRes], frame.offset);
          return adjusted[0] ?? null;
        }
      }
    }
    return null;
  }

  async reload(): Promise<void> {
    await this.sendCommand("Page.reload", { ignoreCache: false }).catch(async () => {
      await this.evaluate("window.location.reload()");
    });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.inProcessFrameWorlds.clear();
    this.tapLandedBindingSessions.clear();
    this.rejectAllPending(new Error("CDP channel disconnected"));
    if (this.ws) {
      const ws = this.ws;
      // Cleared first: the close this causes is ours, not a lost connection.
      this.ws = null;
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
    }
  }

  get targetId(): string | null {
    return this.currentTargetId;
  }
}

export function createCdpDomChannel(options: CdpDomChannelOptions): CdpDomChannel {
  return new CdpDomChannel(options);
}
