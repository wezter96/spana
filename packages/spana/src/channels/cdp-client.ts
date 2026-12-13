import { Predicate } from "effect";
import { ifTruthy } from "../core/compact.js";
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
function logCdp(direction: "send" | "recv", message: unknown): void {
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
  readonly headers?: Record<string, unknown>;
  readonly postData?: string;
}

interface CdpResponseInfo {
  readonly url?: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly headers?: Record<string, unknown>;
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
    readonly headers?: Record<string, unknown>;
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
    readonly headers?: Record<string, unknown>;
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

export interface MinimalWebSocket {
  readonly readyState: number;
  send(data: string): void;
  /** Optional zero-copy fast path used by `CdpWebSocketMultiplexer` to avoid double JSON parse/stringify. */
  sendParsed?(payload: Record<string, unknown>): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => MinimalWebSocket;

export interface CdpTargetDescriptor {
  id: string;
  type?: string;
  title?: string;
  url?: string;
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
  timeoutMs?: number;
  /** Injectable fetch for testing */
  fetchFn?: typeof fetch;
  /** Injectable WebSocket factory for testing */
  createWebSocket?: WebSocketFactory;
}

interface PendingRequest {
  resolve: { bivariance(value: unknown): void }["bivariance"];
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

function defaultWebSocketFactory(url: string): MinimalWebSocket {
  if (isLoopbackWsUrl(url)) {
    try {
      // Loopback CDP traffic has effectively infinite bandwidth; permessage-deflate only burns CPU.
      const ws: unknown = Reflect.construct(WebSocket, [url, { perMessageDeflate: false }]);
      if (ws instanceof WebSocket) return ws;
    } catch {
      // Fallback for strict WHATWG WebSocket implementations that reject an options object.
    }
  }
  return new WebSocket(url);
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
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    private readonly mux: CdpWebSocketMultiplexer,
    initialReadyState: number,
  ) {
    this.readyState = initialReadyState;
  }

  send(data: string): void {
    this.mux.handleClientSend(this, data);
  }

  sendParsed(payload: Record<string, unknown>): void {
    this.mux.handleClientSendParsed(this, payload);
  }

  close(): void {
    if (this.readyState === WS_CLOSED) return;
    this.readyState = WS_CLOSED;
    this.mux.handleClientClose(this);
    this.emit("close", {});
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown): void {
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

    const onError = (err: unknown) => {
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

    const onMessage = (event: unknown) => {
      const evData = isRecord(event) ? event["data"] : undefined;
      const raw =
        typeof evData === "string"
          ? evData
          : Buffer.isBuffer(evData)
            ? evData.toString("utf8")
            : "";
      let parsed: Record<string, unknown>;
      try {
        const rawParsed: unknown = JSON.parse(raw);
        if (!isRecord(rawParsed)) return;
        parsed = rawParsed;
      } catch {
        return;
      }

      const globalId = parsed["id"];
      if (typeof globalId === "number") {
        const entry = this.inFlight.get(globalId);
        if (!entry) return;
        this.inFlight.delete(globalId);
        if (!parsed["error"]) {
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
        if (entry.client.readyState === WS_CLOSED) return;
        parsed["id"] = entry.localId;
        entry.client.emit("message", { parsed });
        return;
      }

      const method = parsed["method"];
      if (typeof method !== "string") return;

      const sid = typeof parsed["sessionId"] === "string" ? parsed["sessionId"] : undefined;
      const params = isRecord(parsed["params"]) ? parsed["params"] : undefined;
      const targetInfo =
        params && isRecord(params["targetInfo"]) ? params["targetInfo"] : undefined;
      const bcid =
        (targetInfo ? asOptString(targetInfo["browserContextId"]) : undefined) ??
        (params ? asOptString(params["browserContextId"]) : undefined);

      let owner: VirtualCdpWebSocket | undefined =
        (sid ? this.sessionOwner.get(sid) : undefined) ??
        (bcid ? this.contextOwner.get(bcid) : undefined);

      const attachedSid = params ? asOptString(params["sessionId"]) : undefined;
      if (method === "Target.attachedToTarget" && attachedSid !== undefined) {
        if (owner) {
          this.sessionOwner.set(attachedSid, owner);
        }
      } else if (method === "Target.detachedFromTarget" && isRecord(params)) {
        const detachedSid = asOptString(params["sessionId"]);
        if (detachedSid !== undefined) {
          if (!owner) owner = this.sessionOwner.get(detachedSid);
          this.sessionOwner.delete(detachedSid);
        }
      }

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
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
    ws.addEventListener("message", onMessage);

    if (ws.readyState === WS_OPEN) {
      onOpen();
    }
  }

  /** @internal */
  handleClientSend(client: VirtualCdpWebSocket, data: string): void {
    let parsed: Record<string, any>;
    try {
      const rawParsed: unknown = JSON.parse(data);
      if (!isRecord(rawParsed)) return;
      parsed = rawParsed;
    } catch {
      return;
    }
    this.handleClientSendParsed(client, parsed);
  }

  /** @internal */
  handleClientSendParsed(client: VirtualCdpWebSocket, parsed: Record<string, any>): void {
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
    this.inFlight.set(globalId, { client, localId, method, sessionId, browserContextId });
    parsed["id"] = globalId;
    const serialized = JSON.stringify(parsed);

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
  const pageTarget = attachable.find(
    (t) =>
      (t.type === "page" || t.type === "webview" || !t.type) &&
      !(t.url ?? "").startsWith("devtools://"),
  );
  return pageTarget ?? attachable[0];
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
let livenessProbeTimeoutsMs: readonly number[] = DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS;

/** Tests only (not exported from the package): shorten the liveness probe; `undefined` resets. */
export function setLivenessProbeTimeoutsForTesting(
  timeoutsMs: readonly number[] | undefined,
): void {
  livenessProbeTimeoutsMs = timeoutsMs ?? DEFAULT_LIVENESS_PROBE_TIMEOUTS_MS;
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
  private readonly explicitWsUrl?: string;
  private readonly targetFilter?: string | RegExp;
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
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >();
  private currentTargetId: string | null = null;
  private activeSessionId: string | null = null;
  private childSessions = new Map<string, CdpChildSessionInfo>();
  private inProcessFrameWorlds = new Map<string, number>();
  private frameOffsetResolver?: CdpFrameOffsetResolver;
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
    for (const attemptMs of livenessProbeTimeoutsMs) {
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

  private async fetchTargets(): Promise<CdpTargetDescriptor[]> {
    for (const path of ["/json/list", "/json"]) {
      try {
        const res = await this.fetchFn(`${this.endpointUrl}${path}`);
        if (!res.ok) continue;
        const data: unknown = await res.json();
        if (Array.isArray(data)) {
          const targets: CdpTargetDescriptor[] = [];
          for (const item of data) {
            if (!isRecord(item)) continue;
            const id = asOptString(item["id"]);
            if (id === undefined) continue;
            targets.push({
              id,
              type: asOptString(item["type"]),
              title: asOptString(item["title"]),
              url: asOptString(item["url"]),
              webSocketDebuggerUrl: asOptString(item["webSocketDebuggerUrl"]),
            });
          }
          return targets;
        }
      } catch {
        // try next path
      }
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

      const onError = (err: unknown) => {
        // A WebSocket ErrorEvent stringifies as "[object ErrorEvent]"; its message says what failed.
        const errMessage = isRecord(err) ? asOptString(err["message"]) : undefined;
        const detail = Predicate.isError(err) ? err.message : errMessage || String(err);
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

      const onMessage = (event: unknown) => {
        const ev = isRecord(event) ? event : {};
        let parsed: Record<string, unknown>;
        if (isRecord(ev["parsed"])) {
          parsed = ev["parsed"];
        } else {
          const data = ev["data"];
          const raw =
            typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
          try {
            const rawParsed: unknown = JSON.parse(raw);
            if (!isRecord(rawParsed)) return;
            parsed = rawParsed;
          } catch {
            return;
          }
        }
        this.lastInboundAt = Date.now();
        logCdp("recv", parsed);
        const id = parsed["id"];
        if (typeof id === "number") {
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
          } else {
            entry.resolve(parsed["result"]);
          }
          return;
        }
        const method = parsed["method"];
        if (typeof method === "string") {
          const eventParams = isRecord(parsed["params"]) ? parsed["params"] : {};
          const sessionId =
            typeof parsed["sessionId"] === "string" ? parsed["sessionId"] : undefined;
          const ctxSidKey = sessionId ?? this.activeSessionId ?? "";
          if (method === "Page.frameNavigated" || method === "Page.frameDetached") {
            const frame = isRecord(eventParams["frame"]) ? eventParams["frame"] : undefined;
            const fid =
              typeof frame?.["id"] === "string"
                ? frame["id"]
                : typeof eventParams["frameId"] === "string"
                  ? eventParams["frameId"]
                  : undefined;
            if (fid) {
              this.inProcessFrameWorlds.delete(`${ctxSidKey}:${fid}`);
              if (method === "Page.frameDetached") {
                this.childFrameIds.delete(`${ctxSidKey}:${fid}`);
              }
              // Main frame navigation destroys all child frame worlds on this session
              if (method === "Page.frameNavigated" && !frame?.["parentId"]) {
                this.mainFrameIds.set(ctxSidKey, fid);
                this.mainContextIds.delete(ctxSidKey);
                const prefix = `${ctxSidKey}:`;
                for (const key of this.inProcessFrameWorlds.keys()) {
                  if (key.startsWith(prefix)) this.inProcessFrameWorlds.delete(key);
                }
                for (const key of this.childFrameIds) {
                  if (key.startsWith(prefix)) this.childFrameIds.delete(key);
                }
              }
            }
          } else if (method === "Page.frameAttached") {
            const fid =
              typeof eventParams["frameId"] === "string" ? eventParams["frameId"] : undefined;
            if (fid) this.childFrameIds.add(`${ctxSidKey}:${fid}`);
          } else if (method === "Runtime.executionContextCreated") {
            const ctx = isRecord(eventParams["context"]) ? eventParams["context"] : undefined;
            const ctxId = typeof ctx?.["id"] === "number" ? ctx["id"] : undefined;
            const aux = isRecord(ctx?.["auxData"]) ? ctx["auxData"] : undefined;
            if (
              ctxId !== undefined &&
              aux?.["isDefault"] === true &&
              (aux["type"] === undefined || aux["type"] === "default")
            ) {
              const frameId = typeof aux["frameId"] === "string" ? aux["frameId"] : undefined;
              const knownMain = this.mainFrameIds.get(ctxSidKey);
              if (knownMain) {
                if (frameId === knownMain) this.mainContextIds.set(ctxSidKey, ctxId);
              } else if (frameId && !this.childFrameIds.has(`${ctxSidKey}:${frameId}`)) {
                if (!this.mainContextIds.has(ctxSidKey)) {
                  this.mainFrameIds.set(ctxSidKey, frameId);
                  this.mainContextIds.set(ctxSidKey, ctxId);
                }
              }
            }
          } else if (method === "Runtime.executionContextDestroyed") {
            const destroyedId =
              typeof eventParams["executionContextId"] === "number"
                ? eventParams["executionContextId"]
                : undefined;
            if (destroyedId !== undefined && this.mainContextIds.get(ctxSidKey) === destroyedId) {
              this.mainContextIds.delete(ctxSidKey);
            }
          } else if (method === "Runtime.executionContextsCleared") {
            this.mainContextIds.delete(ctxSidKey);
          } else if (method === "Target.detachedFromTarget") {
            const detachedSid =
              typeof eventParams["sessionId"] === "string" ? eventParams["sessionId"] : undefined;
            if (detachedSid) {
              this.mainContextIds.delete(detachedSid);
              this.mainFrameIds.delete(detachedSid);
            }
          }
          if (
            method === "Runtime.bindingCalled" &&
            typeof eventParams["name"] === "string" &&
            eventParams["name"].startsWith(EVAL_START_BINDING) &&
            typeof eventParams["payload"] === "string"
          ) {
            this.evalStarts.add(eventParams["payload"]);
          }
          if (
            method.startsWith("Network.") ||
            method === "Target.detachedFromTarget" ||
            method === "Page.frameNavigated"
          ) {
            this.trackNetworkEvent(method, eventParams, sessionId);
          }
          this.trackCrashEvent(method, eventParams, sessionId);
          const listeners = this.eventListeners.get(method);
          if (listeners && listeners.size > 0) {
            for (const fn of listeners) {
              try {
                fn(eventParams, sessionId);
              } catch {
                // listener error must not kill socket loop
              }
            }
          }
        }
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

  private trackCrashEvent(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
  ): void {
    const frame = isRecord(params["frame"]) ? params["frame"] : undefined;
    const detachedSessionId = params["sessionId"];
    if (method === "Inspector.targetCrashed") {
      const sid = sessionId ?? this.activeSessionId;
      if (!sid) return;
      this.crashedSessions.add(sid);
      for (const [id, entry] of this.pending) {
        if (entry.sessionId !== sid || reachesCrashedPage(entry.method)) continue;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new PageCrashedError(entry.method));
      }
    } else if (
      method === "Inspector.targetReloadedAfterCrash" ||
      (method === "Page.frameNavigated" && !frame?.["parentId"])
    ) {
      const sid = sessionId ?? this.activeSessionId;
      if (sid) this.crashedSessions.delete(sid);
    } else if (method === "Target.detachedFromTarget" && typeof detachedSessionId === "string") {
      this.crashedSessions.delete(detachedSessionId);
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
      if (entry.targetId === targetId) {
        if (meta.url !== undefined) {
          entry.url = meta.url;
        }
      }
    }
  }

  removeChildSession(sessionId: string): void {
    this.childSessions.delete(sessionId);
  }

  clearChildSessions(): void {
    this.childSessions.clear();
    this.inProcessFrameWorlds.clear();
  }

  getChildSessions(): CdpChildSessionInfo[] {
    return Array.from(this.childSessions.values());
  }

  private useInjectedRuntime = false;

  /**
   * Answer failFastWhenIdle's "is the network quiet?" from `Network.*` events instead of a
   * fetch/XHR wrapper in the page. Only for hosts that enable the Network domain on every
   * page and frame session.
   */
  enableHostNetworkTracking(enabled = true): void {
    this.hostNetworkTracking = enabled;
  }

  private trackNetworkEvent(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): void {
    const reqId = typeof params["requestId"] === "string" ? params["requestId"] : "";
    const key = `${sessionId ?? ""}:${reqId}`;
    switch (method) {
      case "Network.requestWillBeSent": {
        // An open EventSource stream counts as pending for as long as it stays open: the server
        // may push the UI under test at any moment.
        // Document loads are waited for through readyState. An out-of-process iframe's document
        // request also starts here and ends in the iframe's session (or never, when the frame
        // changes process), which kept the page "busy" forever.
        const reqType = params["type"];
        if (reqType === "Document") break;
        const reqObj = isRecord(params["request"]) ? params["request"] : undefined;
        const reqUrl = typeof reqObj?.["url"] === "string" ? reqObj["url"] : undefined;
        if (reqType !== "EventSource" || !isDevServerReloadChannel(reqUrl)) {
          const loaderId = typeof params["loaderId"] === "string" ? params["loaderId"] : undefined;
          this.inflightRequests.set(key, loaderId);
          if (reqType === "EventSource") this.openStreams.set(key, false);
        }
        break;
      }
      case "Network.webSocketCreated": {
        const wsUrl = typeof params["url"] === "string" ? params["url"] : undefined;
        if (!isDevServerReloadChannel(wsUrl)) {
          this.inflightRequests.set(key, undefined);
          this.openStreams.set(key, false);
        }
        break;
      }
      case "Network.webSocketWillSendHandshakeRequest": {
        const rawReq: unknown = params["request"];
        const rawHeaders: unknown = isRecord(rawReq) ? rawReq["headers"] : undefined;
        const headers = isRecord(rawHeaders) ? rawHeaders : {};
        const protocol = Object.entries(headers).find(
          ([name]) => name.toLowerCase() === "sec-websocket-protocol",
        )?.[1];
        if (typeof protocol === "string" && /hmr|livereload/i.test(protocol)) {
          this.inflightRequests.delete(key);
        }
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed":
      case "Network.webSocketClosed":
        this.inflightRequests.delete(key);
        this.openStreams.delete(key);
        break;
      case "Network.eventSourceMessageReceived":
      case "Network.webSocketFrameReceived":
        if (this.openStreams.has(key)) this.openStreams.set(key, true);
        break;
      case "Network.webSocketFrameSent":
      case "Network.dataReceived":
        break;
      case "Target.detachedFromTarget": {
        const detachedSid = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
        const prefix = `${detachedSid}:`;
        for (const id of this.inflightRequests.keys()) {
          if (id.startsWith(prefix)) {
            this.inflightRequests.delete(id);
            this.openStreams.delete(id);
          }
        }
        return;
      }
      case "Page.frameNavigated": {
        // A new document: what the old one had open (an EventSource, a pending fetch) is gone,
        // and Chrome does not always report it as failed.
        const frame = isRecord(params["frame"]) ? params["frame"] : undefined;
        if (frame?.["parentId"]) return;
        const frameLoaderId =
          typeof frame?.["loaderId"] === "string" ? frame["loaderId"] : undefined;
        const prefix = `${sessionId ?? ""}:`;
        for (const [id, loaderId] of this.inflightRequests) {
          if (id.startsWith(prefix) && loaderId !== frameLoaderId) {
            this.inflightRequests.delete(id);
            this.openStreams.delete(id);
          }
        }
        return;
      }
      default:
        return;
    }
    this.lastNetworkActivityAt = Date.now();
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
    const res = await this.evaluateFast<boolean>(
      "(window.__spanaRt&&window.__spanaRt.checkTapGuard?window.__spanaRt.checkTapGuard():(()=>{const m=!!window.__spanaTapMissed;if(window.__spanaTapGuardCleanup)window.__spanaTapGuardCleanup();delete window.__spanaTapMissed;return m;})())",
    );
    return res;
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
    listener: (params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void;
  onEvent(
    method: string,
    listener: {
      bivariance(params: Record<string, unknown>, sessionId?: string): void;
    }["bivariance"],
  ): () => void {
    return this.addRawEventListener(method, listener);
  }

  private addRawEventListener(
    method: string,
    listener: {
      bivariance(params: unknown, sessionId?: string): void;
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
  ): { promise: Promise<CdpEventMap[K]>; cancel: () => void };
  waitForEventCancellable<T = Record<string, unknown>>(
    method: string,
    timeoutMs?: number,
    predicate?: (params: T, sessionId?: string) => boolean,
  ): { promise: Promise<T>; cancel: () => void };
  waitForEventCancellable<T = Record<string, unknown>>(
    method: string,
    timeoutMs: number = this.timeoutMs,
    predicate?: (params: T, sessionId?: string) => boolean,
  ): { promise: Promise<T>; cancel: () => void } {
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
      const onMatch: { bivariance(params: T, sessionId?: string): void }["bivariance"] = (
        params,
        sessionId,
      ) => {
        if (settled) return;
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

  waitForEvent<T = Record<string, unknown>>(
    method: string,
    timeoutMs: number = this.timeoutMs,
    predicate?: (params: T, sessionId?: string) => boolean,
  ): Promise<T> {
    return this.waitForEventCancellable<T>(method, timeoutMs, predicate).promise;
  }

  private deviceMetrics = new Map<string, Record<string, unknown>>();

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

  async sendCommand<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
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
    const id = this.nextId++;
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
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${effectiveTimeout}ms`));
        if (method !== "Browser.getVersion") this.probeLiveness();
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve,
        reject,
        timer,
        method,
        sessionId: resolvedSessionId ?? null,
      });
      const payload: Record<string, unknown> = { id, method, params };
      if (resolvedSessionId) {
        payload["sessionId"] = resolvedSessionId;
      }
      logCdp("send", payload);
      if (ws.sendParsed) {
        ws.sendParsed(payload);
      } else {
        ws.send(JSON.stringify(payload));
      }
    });
  }

  private async evaluateOnSessionWithTimeout<T = unknown>(
    sessionId: string | null | undefined,
    script: string | ((...args: any[]) => T),
    timeoutMs?: number,
    args: any[] = [],
    contextId?: number,
    maxAttempts = 3,
    startToken?: string,
  ): Promise<T> {
    const body = buildEvaluateExpression(script, args);
    // The probe statement reports (over Runtime.bindingCalled) that the code began to run.
    const expression = startToken
      ? buildEvalStartProbe(
          `${EVAL_START_BINDING}_${startToken}`,
          startToken,
          contextId !== undefined,
        ) + body
      : body;
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;
    const deadline = Date.now() + effectiveTimeout;
    let lastError: Error | undefined;

    const targetSid = sessionId === undefined ? this.activeSessionId : sessionId;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const remaining = Math.max(250, deadline - Date.now());
      let offDestroyed: (() => void) | undefined;
      let offCleared: (() => void) | undefined;
      let offNavigated: (() => void) | undefined;
      try {
        const evalParams: Record<string, unknown> = {
          expression,
          returnByValue: true,
          awaitPromise: true,
        };
        if (contextId !== undefined) {
          evalParams["contextId"] = contextId;
        }
        const evalPromise = this.sendCommand<{
          result: { type?: string; value: T; description?: string };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
          wasThrown?: boolean;
        }>("Runtime.evaluate", evalParams, sessionId, remaining);

        // Cancel a hung Runtime.evaluate shortly after navigation/reload destroys its execution context (2.21),
        // while giving Chromium a short 150ms grace window so normal evaluations queued right as a navigation
        // commits resolve cleanly on the new document without spurious `executionContextsCleared` errors.
        let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
        const contextDestroyedPromise = new Promise<never>((_resolve, reject) => {
          const matchesTargetSession = (sid?: string) =>
            (sid ?? null) === (targetSid ?? null) || (!targetSid && !sid);
          const triggerAbort = (reason: string) => {
            if (abortGraceTimer !== undefined) return;
            abortGraceTimer = setTimeout(() => {
              // Code that never started is still queued: it runs on the new document (or Chrome
              // rejects it), so wait for Chrome's own answer instead of failing it here.
              if (startToken && !this.evalStarts.has(startToken)) return;
              reject(new Error(`Execution context was destroyed (${reason})`));
            }, 150);
          };
          offCleared = this.onEvent("Runtime.executionContextsCleared", (_p, sid) => {
            if (matchesTargetSession(sid)) triggerAbort("executionContextsCleared");
          });
          if (contextId !== undefined) {
            offDestroyed = this.onEvent("Runtime.executionContextDestroyed", (p, sid) => {
              if (matchesTargetSession(sid) && p?.executionContextId === contextId) {
                triggerAbort("executionContextDestroyed");
              }
            });
          } else {
            offNavigated = this.onEvent("Page.frameNavigated", (p, sid) => {
              if (matchesTargetSession(sid) && p?.frame && !p.frame.parentId) {
                triggerAbort("mainFrameNavigated");
              }
            });
          }
        });
        // Prevent unhandled rejection if evalPromise settles first
        contextDestroyedPromise.catch(handledByLaterAwait);

        const response = await Promise.race([evalPromise, contextDestroyedPromise]).finally(() => {
          if (abortGraceTimer !== undefined) {
            clearTimeout(abortGraceTimer);
            abortGraceTimer = undefined;
          }
        });

        if (response?.exceptionDetails) {
          const detail =
            response.exceptionDetails.exception?.description ??
            response.exceptionDetails.text ??
            "Evaluation threw an exception";
          throw new Error(`CDP evaluate failed: ${detail}`);
        }
        if (response?.wasThrown) {
          throw new Error(
            `CDP evaluate failed: ${response.result?.description ?? "Evaluation threw an exception"}`,
          );
        }

        return response.result.value;
      } catch (err) {
        const msg = Predicate.isError(err) ? err.message : String(err);
        const isContextDestroyed =
          /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i.test(
            msg,
          );
        if (isContextDestroyed && attempt < maxAttempts - 1 && Date.now() < deadline) {
          lastError = new Error(
            `CDP evaluate failed because navigation destroyed the execution context: ${msg}`,
          );
          await new Promise((r) => setTimeout(r, 80));
          continue;
        }
        throw err;
      } finally {
        offDestroyed?.();
        offCleared?.();
        offNavigated?.();
      }
    }

    throw lastError ?? new Error("CDP evaluate failed: execution context was destroyed");
  }

  /** Single-attempt evaluate that fails immediately on navigation instead of sleeping/retrying. */
  async evaluateFast<T = unknown>(
    script: string | ((...args: any[]) => T),
    ...args: any[]
  ): Promise<T> {
    return this.evaluateOnSessionWithTimeout<T>(undefined, script, 2_000, args, undefined, 1);
  }

  /**
   * User code (`app.evaluate()`): runs at most once. When a navigation destroys the document
   * before the code started, it runs on the new document instead; when the code had started, it
   * fails with `EvalInterruptedError` and is not re-run (it may have side effects).
   */
  async evaluateOnce<T = unknown>(
    script: string | ((...args: any[]) => T),
    ...args: any[]
  ): Promise<T> {
    const sid = this.activeSessionId;
    const sidKey = sid ?? "";
    for (let attempt = 0; ; attempt++) {
      // The binding exists only for this call: when the main frame's default executionContextId
      // is tracked, scope addBinding strictly to that single context (no iframe broadcast, no
      // cross-frame sweep, no Runtime.removeBinding needed). Falls back to session-wide binding
      // when the context ID is not yet known (e.g. immediately after connect). One name per call,
      // so concurrent calls do not delete each other's probe (3.35).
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
        const msg = Predicate.isError(err) ? err.message : String(err);
        const destroyed =
          /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i.test(
            msg,
          );
        const started = (await bound)
          ? this.evalStarts.has(token)
          : !/Cannot find context/i.test(msg);
        if (!destroyed) throw err;
        if (started) throw new EvalInterruptedError(msg);
        if (scopedCtxId !== undefined && this.mainContextIds.get(sidKey) === scopedCtxId) {
          this.mainContextIds.delete(sidKey);
        }
        if (attempt >= 1) throw err;
        await new Promise((r) => setTimeout(r, 60));
      } finally {
        this.evalStarts.delete(token);
        if (scopedCtxId === undefined) {
          this.sendCommand("Runtime.removeBinding", { name }, sid).catch(ignoreBestEffortFailure);
        }
      }
    }
  }

  private evalSeq = 0;
  private evalStarts = new Set<string>();
  private mainContextIds = new Map<string, number>();
  private mainFrameIds = new Map<string, string>();
  private childFrameIds = new Set<string>();

  async evaluateOnSession<T = unknown>(
    sessionId: string | null | undefined,
    script: string | ((...args: any[]) => T),
    ...args: any[]
  ): Promise<T> {
    return this.evaluateOnSessionWithTimeout<T>(sessionId, script, undefined, args, undefined, 3);
  }

  async evaluate<T = unknown>(
    script: string | ((...args: any[]) => T),
    ...args: any[]
  ): Promise<T> {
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
    return (
      typeof selector === "object" &&
      selector !== null &&
      "frame" in selector &&
      Boolean(selector.frame)
    );
  }

  private getExplicitFrame(selector: Selector): Selector | undefined {
    if (typeof selector === "object" && selector !== null && "frame" in selector) {
      return selector.frame;
    }
    return undefined;
  }

  private stripFrameFromSelector(selector: Selector): Selector {
    if (
      typeof selector === "object" &&
      selector !== null &&
      "frame" in selector &&
      selector.frame
    ) {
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
    frameSel: unknown,
    contextId?: number,
    sessionId?: string | null,
  ): Promise<
    Array<{
      frameId?: string;
      src: string;
      name: string;
      x: number;
      y: number;
      scaleX: number;
      scaleY: number;
      sameOriginAccessible: boolean;
      isSrcdoc?: boolean;
    }>
  > {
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
      Array<{
        src: string;
        name: string;
        x: number;
        y: number;
        scaleX: number;
        scaleY: number;
        sameOriginAccessible: boolean;
        isSrcdoc?: boolean;
      }>
    >(
      sessionId,
      `((fSel) => {
        try {
          ${matcherFn}
          return __matchIframes(fSel).map((el) => {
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
    // iframes sharing an origin never collide (2.18d).
    return Promise.all(
      metaList.map(async (info, idx) => {
        let frameId: string | undefined;
        try {
          const evalParams: Record<string, unknown> = {
            expression: `((fSel, idx) => { ${matcherFn} return __matchIframes(fSel)[idx] || null; })(${JSON.stringify(frameSel)}, ${idx})`,
            returnByValue: false,
          };
          if (contextId !== undefined) evalParams["contextId"] = contextId;
          const evalRes = await this.sendCommand<{ result?: { objectId?: string } }>(
            "Runtime.evaluate",
            evalParams,
            sessionId,
            2_000,
          );
          const objectId = evalRes?.result?.objectId;
          if (objectId) {
            const desc = await this.sendCommand<{
              node?: { frameId?: string; contentDocument?: { frameId?: string } };
            }>("DOM.describeNode", { objectId, depth: 1 }, sessionId, 2_000).catch(() => null);
            frameId = desc?.node?.contentDocument?.frameId ?? desc?.node?.frameId;
            void this.sendCommand("Runtime.releaseObject", { objectId }, sessionId, 1_000).catch(
              ignoreBestEffortFailure,
            );
          }
        } catch {
          // Fall back to src/name matching if DOM.describeNode is unavailable
        }
        const item: {
          frameId?: string;
          src: string;
          name: string;
          x: number;
          y: number;
          scaleX: number;
          scaleY: number;
          sameOriginAccessible: boolean;
          isSrcdoc?: boolean;
        } = Object.assign({}, info);
        if (frameId) item.frameId = frameId;
        return item;
      }),
    );
  }

  /**
   * Resolve in-process cross-origin child frames (e.g. same-site subdomains such as
   * `notes.app.localhost` embedded in `studio.app.localhost`), including nested iframes.
   * Uses `DOM.describeNode` for exact `frameId` resolution + `Page.getFrameTree` +
   * `Page.createIsolatedWorld` so multiple iframes sharing an origin never collide.
   */
  private async resolveInProcessChildFrames(
    selector: Selector,
  ): Promise<Array<{ frameId: string; url: string; offset: CdpFrameTransform }>> {
    const frameSel = this.getExplicitFrame(selector);
    if (!frameSel) return [];

    const treeRes = await this.sendCommand<{
      frameTree?: {
        frame?: { id: string; url?: string; name?: string };
        childFrames?: readonly CdpFrameTreeNode[];
      };
    }>("Page.getFrameTree").catch(() => null);
    if (!treeRes?.frameTree?.childFrames?.length) return [];

    const flatFrames: Array<{ id: string; parentId?: string; url: string; name: string }> = [];
    const walk = (nodes: readonly CdpFrameTreeNode[] | undefined, parentId?: string) => {
      if (!Array.isArray(nodes)) return;
      for (const n of nodes) {
        if (n?.frame?.id) {
          flatFrames.push({
            id: n.frame.id,
            parentId: n.frame.parentId ?? parentId,
            url: n.frame.url ?? "",
            name: n.frame.name ?? "",
          });
        }
        if (n?.childFrames) walk(n.childFrames, n?.frame?.id);
      }
    };
    walk(treeRes.frameTree.childFrames, treeRes.frameTree.frame?.id);
    if (flatFrames.length === 0) return [];

    const matchInfoToFrame = (
      info: { frameId?: string; src: string; name: string; isSrcdoc?: boolean },
      pool: Array<{ id: string; url: string; name: string }>,
    ) => {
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
      return (
        pool.find((f) => {
          if (info.name && f.name && f.name === info.name) return true;
          if (!info.src || !f.url) return false;
          try {
            const a = new URL(info.src);
            const b = new URL(f.url);
            return (
              a.origin === b.origin && (b.pathname === a.pathname || f.url.startsWith(info.src))
            );
          } catch {
            return f.url === info.src || f.url.startsWith(info.src);
          }
        }) ??
        pool.find((f) => {
          if (!info.src || !f.url) return false;
          try {
            return new URL(info.src).origin === new URL(f.url).origin;
          } catch {
            return false;
          }
        })
      );
    };

    const out: Array<{ frameId: string; url: string; offset: CdpFrameTransform }> = [];
    const topInfos = await this.inspectMatchingIframes(frameSel);
    // Same-origin accessible iframes (including `<iframe sandbox="allow-same-origin">` without
    // `allow-scripts`) are traversed directly in the parent realm via `iframe.contentDocument` —
    // never route them through `Page.createIsolatedWorld`, which Chromium blocks without `allow-scripts`.
    if (topInfos.length > 0 && topInfos.every((info) => info.sameOriginAccessible)) {
      return [];
    }
    for (const info of topInfos) {
      if (info.sameOriginAccessible) continue;
      const match = matchInfoToFrame(info, flatFrames);
      if (match && !out.some((x) => x.frameId === match.id)) {
        out.push({
          frameId: match.id,
          url: match.url,
          offset: { x: info.x, y: info.y, scaleX: info.scaleX, scaleY: info.scaleY },
        });
      }
    }

    // Support nested iframes: if not matched directly in the top document, walk child frames recursively (2.18c)
    if (out.length === 0 && topInfos.length === 0) {
      const topFrameId = treeRes.frameTree.frame?.id;
      const visited = new Set<string>();
      const searchChildrenOf = async (
        parentFrameId: string,
        parentOffset: CdpFrameTransform,
        depth: number,
      ) => {
        if (depth > 4 || visited.has(parentFrameId)) return;
        visited.add(parentFrameId);
        const directChildren = flatFrames.filter((f) => f.parentId === parentFrameId);
        if (directChildren.length === 0) return;

        // First collect offsets of direct child iframes inside parentFrameId
        const childIframeRects = await (async () => {
          if (parentFrameId === topFrameId) {
            return this.inspectMatchingIframes("iframe");
          }
          try {
            const ctxId = await this.getOrCreateFrameWorld(parentFrameId);
            return await this.inspectMatchingIframes("iframe", ctxId);
          } catch {
            return [];
          }
        })();

        const pSx = parentOffset.scaleX ?? 1;
        const pSy = parentOffset.scaleY ?? 1;

        for (const childFrame of directChildren) {
          const rectInfo = childIframeRects.find(
            (r) =>
              r.frameId === childFrame.id ||
              (r.name && childFrame.name && r.name === childFrame.name) ||
              (r.src && childFrame.url && childFrame.url.startsWith(r.src)),
          );
          const childOffset: CdpFrameTransform = {
            x: parentOffset.x + (rectInfo?.x ?? 0) * pSx,
            y: parentOffset.y + (rectInfo?.y ?? 0) * pSy,
            scaleX: pSx * (rectInfo?.scaleX ?? 1),
            scaleY: pSy * (rectInfo?.scaleY ?? 1),
          };
          try {
            const ctxId = await this.getOrCreateFrameWorld(childFrame.id);
            const nestedInfos = await this.inspectMatchingIframes(frameSel, ctxId);
            for (const nInfo of nestedInfos) {
              const grandChildren = flatFrames.filter((f) => f.parentId === childFrame.id);
              const match = matchInfoToFrame(
                nInfo,
                grandChildren.length > 0 ? grandChildren : flatFrames,
              );
              if (match && !out.some((x) => x.frameId === match.id)) {
                out.push({
                  frameId: match.id,
                  url: match.url,
                  offset: {
                    x: childOffset.x + nInfo.x * (childOffset.scaleX ?? 1),
                    y: childOffset.y + nInfo.y * (childOffset.scaleY ?? 1),
                    scaleX: (childOffset.scaleX ?? 1) * nInfo.scaleX,
                    scaleY: (childOffset.scaleY ?? 1) * nInfo.scaleY,
                  },
                });
              }
            }
          } catch {
            // child frame may be out-of-process or detached
          }
          if (out.length === 0) {
            await searchChildrenOf(childFrame.id, childOffset, depth + 1);
          }
        }
      };
      if (topFrameId) {
        await searchChildrenOf(topFrameId, { x: 0, y: 0, scaleX: 1, scaleY: 1 }, 0);
      }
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

  private async resolveMatchingChildSessions(selector: Selector): Promise<CdpChildSessionInfo[]> {
    const all = Array.from(this.childSessions.values());
    if (all.length === 0) return [];
    if (
      typeof selector !== "object" ||
      selector === null ||
      !("frame" in selector) ||
      !selector.frame
    ) {
      return all;
    }
    const frameSel = selector.frame;
    const hints: string[] = [];
    if (typeof frameSel === "string") hints.push(frameSel);
    else if (typeof frameSel === "object" && frameSel !== null) {
      if ("css" in frameSel && frameSel.css) hints.push(frameSel.css);
      if ("testID" in frameSel && frameSel.testID) hints.push(frameSel.testID);
      if ("accessibilityLabel" in frameSel && frameSel.accessibilityLabel) {
        hints.push(frameSel.accessibilityLabel);
      }
      if ("text" in frameSel && typeof frameSel.text === "string" && frameSel.text) {
        hints.push(frameSel.text);
      }
    }
    // Prefer exact CDP frameId matching via DOM.describeNode so multiple iframes sharing an origin never collide (2.18d)
    const inspected = await this.inspectMatchingIframes(frameSel);
    const exactFrameIds = new Set(
      inspected.map((i) => i.frameId).filter((id): id is string => Boolean(id)),
    );
    if (exactFrameIds.size > 0) {
      const byExactId = all.filter((c) => c.targetId && exactFrameIds.has(c.targetId));
      if (byExactId.length > 0) return byExactId;
    }

    const iframeSrcs = inspected.map((i) => i.src).filter(Boolean);
    if (iframeSrcs.length > 0) {
      const matched = all.filter(
        (c) =>
          c.url &&
          iframeSrcs.some((src) => {
            try {
              const a = new URL(src);
              const b = new URL(c.url!);
              return a.origin === b.origin && (b.pathname === a.pathname || c.url!.startsWith(src));
            } catch {
              return c.url!.includes(src) || src.includes(c.url!);
            }
          }),
      );
      if (matched.length > 0) return matched;
    }

    if (hints.length > 0) {
      const byHint = all.filter((c) => {
        const u = c.url;
        return Boolean(u && hints.some((h) => u.includes(h)));
      });
      if (byHint.length > 0) return byHint;
    }
    // If the host DOM already has a matching iframe with a known frameId or non-blank src,
    // and NONE of the currently attached OOPIF sessions match it, the target OOPIF is still
    // attaching/navigating — return [] rather than returning unrelated sibling OOPIFs!
    const hasSpecificIdentity =
      exactFrameIds.size > 0 || iframeSrcs.some((src) => src && src !== "about:blank");
    if (inspected.length === 0 || hasSpecificIdentity) {
      return [];
    }
    return all;
  }

  async evaluateInFrame<T = unknown>(
    frameSelector: Selector,
    script: string | ((doc: any, win: any, ...args: any[]) => T),
    ...args: any[]
  ): Promise<T> {
    // 1. Same-origin accessible iframes (including `<iframe sandbox="allow-same-origin">`
    // without `allow-scripts`): evaluate in the parent realm bound to `(contentDocument, contentWindow)`.
    const inspected = await this.inspectMatchingIframes(frameSelector);
    if (inspected.some((i) => i.sameOriginAccessible)) {
      const parentExpr = buildDomFrameEvaluateScript(frameSelector, script, args);
      const res = await this.evaluateOnSession<
        { __spanaFrameEvalOk: true; value: T } | { __spanaFrameEvalOk?: false }
      >(undefined, parentExpr);
      if (res?.__spanaFrameEvalOk) {
        return res.value;
      }
    }

    const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
    const frameExpr =
      typeof script === "function"
        ? `(${script.toString()})(document, window${serializedArgs ? `, ${serializedArgs}` : ""})`
        : buildEvaluateExpression(script, args);

    // 2. In-process cross-origin / opaque-sandboxed child frames (with `allow-scripts`)
    const syntheticSel: Selector = { css: "*", frame: frameSelector };
    const inProcessFrames = await this.resolveInProcessChildFrames(syntheticSel);
    if (inProcessFrames.length > 0) {
      const firstInProcess = inProcessFrames[0];
      if (!firstInProcess) {
        throw new Error("No in-process frame matched selector");
      }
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
      const candidates = await this.resolveMatchingChildSessions(syntheticSel);
      if (candidates.length > 0) {
        const firstCandidate = candidates[0];
        if (!firstCandidate) throw new Error("No child frame candidate matched selector");
        return this.evaluateOnSession<T>(firstCandidate.sessionId, frameExpr);
      }
    }

    // 4. Final parent-realm attempt (e.g. iframe mounted between inspect and evaluate)
    const retryExpr = buildDomFrameEvaluateScript(frameSelector, script, args);
    const retryRes = await this.evaluateOnSession<
      { __spanaFrameEvalOk: true; value: T } | { __spanaFrameEvalOk?: false }
    >(undefined, retryExpr);
    if (retryRes?.__spanaFrameEvalOk) {
      return retryRes.value;
    }
    throw new Error(`Iframe matching ${JSON.stringify(frameSelector)} not found`);
  }

  /**
   * Run `runMain` in the main frame in slices of {@link MAIN_FRAME_FIRST_MS}; between slices, when
   * the main frame still has no match but an attached OOPIF holds one, finish there. The main
   * frame always gets the first slice to render, so a cross-site iframe showing the same UI (same
   * test ids) cannot answer for a main page that is still rendering (2.39).
   */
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
      // A main page that has long settled gets a short first look; one still loading or
      // rendering keeps the wait until it settles (capped at half the timeout), and is asked
      // once more before an iframe may answer.
      const settled = await this.mainFrameSettled(0);
      const remaining = Math.max(10, deadline - Date.now());
      const slice = Math.min(remaining, settled ? 100 : MAIN_FRAME_FIRST_MS);
      const sliceStarted = Date.now();
      let res = await runMain(slice);
      if (done(res) || Date.now() >= deadline) return res;
      // Answered before the slice ended: the main frame has the target, just not as asked
      // (an unfillable field the caller types into). Final unless an iframe holds it.
      const early = Date.now() - sliceStarted < slice - 50;
      if (!settled && (await this.mainFrameSettled(start + totalMs / 2 - Date.now()))) {
        res = await runMain(Math.min(Math.max(10, deadline - Date.now()), 100));
        if (done(res) || Date.now() >= deadline) return res;
      }
      const holder = await this.childSessionHolding(selector);
      if (!holder) {
        if (early) return res;
        continue;
      }
      // The iframe gets a slice too: a main page that renders later still gets the next look.
      res = await runChild(
        holder,
        Math.min(Math.max(10, deadline - Date.now()), MAIN_FRAME_FIRST_MS),
      );
      if (done(res) || Date.now() >= deadline) return res;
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
    }

    if (this.hasExplicitFrame(selector)) {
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
    const matches = await this.waitForSelectorOnceRaw(selector, opts);
    if (!frameAction || matches.length === 0) return matches;
    if (await this.clickPointsOnScreen(matches, knownViewport)) return matches;
    await this.scrollIntoView(selector).catch(ignoreBestEffortFailure);
    this.frameLayoutChangedAt = Date.now();
    const again = await this.waitForSelectorOnceRaw(selector, {
      ...opts,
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
    const scrolled = typeof res === "boolean" ? res : Boolean(res?.scrolled);
    if (scrolled) this.frameLayoutChangedAt = Date.now();
    const vp = typeof res === "object" && res !== null ? res.viewport : null;
    return Array.isArray(vp) && vp.length === 2 ? vp : null;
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
    const vp =
      Array.isArray(knownViewport) && knownViewport.length === 2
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

  private async waitForSelectorOnceRaw(
    selector: Selector,
    opts?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    const rpcTimeout = Math.max((opts?.timeoutMs ?? 5000) + 5000, this.timeoutMs);
    const fallback = () => buildDomWaitForSelectorScript(selector, opts);
    const explicitFrame = this.hasExplicitFrame(selector);
    if (this.childSessions.size === 0 && !explicitFrame) {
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
          return hits;
        }
        if (this.childSessions.size > 0) {
          opts = { ...opts, timeoutMs: Math.max(10, deadline - Date.now()) };
          break;
        }
      }
    }

    // Fast immediate check on main frame first, then attached OOPIF / in-process frames
    const immediate = await this.query(selector);
    const filtered = immediate.filter((m) => m.visible && (!opts?.forAction || m.enabled));
    if (filtered.length > 0 && !opts?.forAction) return filtered;

    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = () => buildDomWaitForSelectorScript(innerSel, opts);
    const candidates =
      this.childSessions.size > 0 ? await this.resolveMatchingChildSessions(selector) : [];
    const inProcessFrames = explicitFrame ? await this.resolveInProcessChildFrames(selector) : [];

    // Race reactive MutationObserver wait across main frame, OOPIF sessions, and in-process cross-origin frames
    const racers: Array<Promise<DomElementMatch[]>> = [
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

    const raceState = { done: false };
    // Poll continuously for newly mounted or process-swapped (about:blank -> OOPIF) child frames
    // without letting a transient in-process frame block discovery of an OOPIF childSession.
    if (explicitFrame) {
      const triedSessionIds = new Set(candidates.map((c) => c.sessionId));
      const triedFrameIds = new Set(inProcessFrames.map((f) => f.frameId));
      const deadline = Date.now() + (opts?.timeoutMs ?? 5000);
      racers.push(
        new Promise<DomElementMatch[]>((resolvePoller) => {
          const pollerState = { done: false };
          const finishPoller = (hits: DomElementMatch[]) => {
            if (pollerState.done) return;
            pollerState.done = true;
            resolvePoller(hits);
          };
          void (async () => {
            while (!raceState.done && !pollerState.done && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 50));
              if (raceState.done || pollerState.done) break;
              const remaining = Math.max(200, deadline - Date.now());
              const remOpts = { ...opts, timeoutMs: remaining };
              const appearedOopif =
                this.childSessions.size > 0
                  ? await this.resolveMatchingChildSessions(selector)
                  : [];
              for (const child of appearedOopif) {
                if (triedSessionIds.has(child.sessionId)) continue;
                triedSessionIds.add(child.sessionId);
                void this.invokeDom<DomElementMatch[]>(
                  child.sessionId,
                  "waitForSelector",
                  [innerSel, remOpts],
                  () => buildDomWaitForSelectorScript(innerSel, remOpts),
                  remaining + 2000,
                )
                  .then(async (res) => {
                    if (Array.isArray(res) && res.length > 0) {
                      finishPoller(
                        await this.applyChildOffset(res, child, this.compositorSyncNeeded(opts)),
                      );
                    }
                  })
                  .catch(ignoreBestEffortFailure);
              }
              if (raceState.done || pollerState.done) break;
              const appearedFrames = await this.resolveInProcessChildFrames(selector);
              for (const frame of appearedFrames) {
                if (triedFrameIds.has(frame.frameId)) continue;
                triedFrameIds.add(frame.frameId);
                void this.invokeInProcessFrame<DomElementMatch[]>(
                  frame.frameId,
                  "waitForSelector",
                  [innerSel, remOpts],
                  () => buildDomWaitForSelectorScript(innerSel, remOpts),
                  remaining + 2000,
                )
                  .then((res) => {
                    if (Array.isArray(res) && res.length > 0) {
                      finishPoller(this.applyFrameOffset(res, frame.offset));
                    }
                  })
                  .catch(ignoreBestEffortFailure);
              }
            }
            finishPoller([]);
          })();
        }),
      );
    }

    const finalMatches = await new Promise<DomElementMatch[]>((resolve) => {
      let remaining = racers.length;
      let resolved = false;
      for (const p of racers) {
        void p.then((matches) => {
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
        });
      }
    });
    if (finalMatches.length === 0 && explicitFrame) {
      const frameSel = this.getExplicitFrame(selector);
      const stillMissing =
        (await this.inspectMatchingIframes(frameSel)).length === 0 &&
        (await this.resolveInProcessChildFrames(selector)).length === 0 &&
        (await this.resolveMatchingChildSessions(selector)).length === 0;
      if (stillMissing) {
        throw new Error(
          `Iframe matching ${JSON.stringify(frameSel)} not found within ${opts?.timeoutMs ?? 5000}ms`,
        );
      }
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

  async waitForMatch(
    selector: Selector,
    opts: DomWaitForMatchOptions,
  ): Promise<DomWaitForMatchResult> {
    const timeoutMs = opts?.timeoutMs ?? 5000;
    const deadline = Date.now() + timeoutMs;
    const rpcTimeout = Math.max(timeoutMs + 5000, this.timeoutMs);
    const fallback = () => buildDomWaitForMatchScript(selector, opts);
    const explicitFrame = this.hasExplicitFrame(selector);
    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = (remOpts: DomWaitForMatchOptions) =>
      buildDomWaitForMatchScript(innerSel, remOpts);

    // Explicit frame handling with late-mounting frame polling & clear missing-frame diagnostic (2.18a, 2.18b)
    if (explicitFrame) {
      const frameSel = this.getExplicitFrame(selector);
      let frameEverFound = false;
      let lastRes: DomWaitForMatchResult = { matched: false };

      while (true) {
        const remaining = Math.max(10, deadline - Date.now());
        const remOpts: DomWaitForMatchOptions = { ...opts, timeoutMs: remaining };
        const remRpc = Math.max(remaining + 5000, this.timeoutMs);

        // 1. Check same-origin accessible iframe on main document
        const inspected = await this.inspectMatchingIframes(frameSel);
        if (inspected.some((i) => i.sameOriginAccessible)) {
          frameEverFound = true;
          const mainRes = await this.invokeDom<DomWaitForMatchResult>(
            undefined,
            "waitForMatch",
            [selector, remOpts],
            () => buildDomWaitForMatchScript(selector, remOpts),
            remRpc,
          ).catch(() => ({ matched: false }));
          if (mainRes?.matched) return mainRes;
          lastRes = mainRes;
          if (Date.now() >= deadline) return lastRes;
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }

        // 2. Check in-process cross-origin child frames (Page.getFrameTree + createIsolatedWorld)
        const inProcessFrames = await this.resolveInProcessChildFrames(selector);
        if (inProcessFrames.length > 0) {
          frameEverFound = true;
          for (const frame of inProcessFrames) {
            const frameRes = await this.invokeInProcessFrame<DomWaitForMatchResult>(
              frame.frameId,
              "waitForMatch",
              [innerSel, remOpts],
              () => childFallback(remOpts),
              remRpc,
            ).catch(() => ({ matched: false }));
            if (frameRes?.matched) return frameRes;
            lastRes = frameRes;
          }
          if (Date.now() >= deadline) return lastRes;
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }

        // 3. Check attached OOPIF child sessions
        const candidates =
          this.childSessions.size > 0 ? await this.resolveMatchingChildSessions(selector) : [];
        if (candidates.length > 0) {
          frameEverFound = true;
          for (const child of candidates) {
            const childRes = await this.invokeDom<DomWaitForMatchResult>(
              child.sessionId,
              "waitForMatch",
              [innerSel, remOpts],
              () => childFallback(remOpts),
              remRpc,
            ).catch(() => ({ matched: false }));
            if (childRes?.matched) return childRes;
            lastRes = childRes;
          }
          if (Date.now() >= deadline) return lastRes;
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }

        // Frame not mounted yet — poll until deadline
        if (Date.now() >= deadline) {
          if (!frameEverFound) {
            throw new Error(
              `Iframe matching ${JSON.stringify(frameSel)} not found within ${timeoutMs}ms`,
            );
          }
          return lastRes;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
    }

    // A negated check (not.*, toHaveCount(0)) is answered by the main frame alone: an iframe
    // that still shows the element must not fail it (2.39).
    const negated = Boolean(opts?.negate) || (opts?.kind === "count" && opts.expectedCount === 0);
    if (!negated) {
      return this.mainThenFrames<DomWaitForMatchResult>(
        selector,
        timeoutMs,
        (ms) => {
          const sliceOpts = { ...opts, timeoutMs: ms };
          return this.invokeDom<DomWaitForMatchResult>(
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
            () => childFallback(childOpts),
            Math.max(ms + 5000, this.timeoutMs),
          ).catch(() => ({ matched: false }));
        },
      );
    }
    const result = await this.invokeDom<DomWaitForMatchResult>(
      undefined,
      "waitForMatch",
      [selector, opts],
      fallback,
      rpcTimeout,
    );
    if (result && typeof result === "object" && result.matched) return result;
    if (this.childSessions.size > 0) {
      // Negated: the main frame's answer stands while it has the element (2.39).
      const inMain = await this.invokeDom<DomElementMatch[]>(undefined, "query", [selector], () =>
        buildDomQueryScript(selector),
      ).catch(() => []);
      if (Array.isArray(inMain) && inMain.length > 0) return result ?? { matched: false };
      const candidates = await this.resolveMatchingChildSessions(selector);
      for (const child of candidates) {
        const childRes = await this.invokeDom<DomWaitForMatchResult>(
          child.sessionId,
          "waitForMatch",
          [innerSel, opts],
          () => childFallback(opts),
          rpcTimeout,
        ).catch(() => ({ matched: false }));
        if (childRes?.matched) return childRes;
      }
    }
    return result && typeof result === "object" ? result : { matched: false };
  }

  async fillDom(selector: Selector, value: string, opts?: DomFillOptions): Promise<boolean> {
    const rpcTimeout = Math.max((opts?.timeoutMs ?? 5000) + 5000, this.timeoutMs);
    const fallback = () => buildDomFillScript(selector, value, opts);
    const explicitFrame = this.hasExplicitFrame(selector);
    const innerSel = this.stripFrameFromSelector(selector);
    const childFallback = () => buildDomFillScript(innerSel, value, opts);
    if (explicitFrame) {
      const inProcessFrames = await this.resolveInProcessChildFrames(selector);
      if (inProcessFrames.length > 0) {
        for (const frame of inProcessFrames) {
          const ok = await this.invokeInProcessFrame<boolean>(
            frame.frameId,
            "fill",
            [innerSel, value, opts ?? {}],
            childFallback,
            rpcTimeout,
          ).catch(() => false);
          if (ok) return true;
        }
        return false;
      }
      // An out-of-process frame: the main page's fill script cannot see into it and used to wait
      // out the whole timeout before the frame was tried (every fill after the first: 5 s).
      const holders =
        this.childSessions.size > 0 ? await this.resolveMatchingChildSessions(selector) : [];
      for (const child of holders) {
        const ok = await this.invokeDom<boolean>(
          child.sessionId,
          "fill",
          [innerSel, value, opts ?? {}],
          childFallback,
          rpcTimeout,
        ).catch(() => false);
        if (ok) return true;
      }
      if (holders.length > 0) return false;
    }
    if (!explicitFrame) {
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
    const mainFilled = await this.invokeDom<boolean>(
      undefined,
      "fill",
      [selector, value, opts ?? {}],
      fallback,
      rpcTimeout,
    );
    if (mainFilled || this.childSessions.size === 0) return mainFilled;
    const candidates = await this.resolveMatchingChildSessions(selector);
    for (const child of candidates) {
      const ok = await this.invokeDom<boolean>(
        child.sessionId,
        "fill",
        [innerSel, value, opts ?? {}],
        childFallback,
        rpcTimeout,
      ).catch(() => false);
      if (ok) return true;
    }
    return false;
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
