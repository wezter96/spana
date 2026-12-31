import { Schema } from "effect";
import { ifDefined } from "../core/compact.js";
import { asOptString, isRecord } from "../core/type-guards.js";
import { SPANA_INJECTED_RUNTIME_SCRIPT } from "./dom-channel.js";
import { loopbackWebSocket } from "./loopback-websocket.js";
import {
  isCdpJsonObject,
  type CdpCommandPayload,
  type CdpJsonObject,
  type CdpTargetDescriptor,
  type MinimalWebSocket,
  type MinimalWebSocketEvent,
  type WebSocketFactory,
} from "./cdp-client-types.js";

export const WS_OPEN = 1;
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

export function defaultWebSocketFactory(url: string): MinimalWebSocket {
  if (isLoopbackWsUrl(url)) {
    if (!process.versions["bun"] && url.startsWith("ws:")) return loopbackWebSocket(url);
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

export const CdpJsonFromString = Schema.fromJsonString(Schema.Json);

function parseJsonRecord(raw: string): CdpJsonObject | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isCdpJsonObject(parsed) ? parsed : null;
}

/** Params that register Spana's own runtime. Matched by identity, so it is encoded only once. */
export const INJECTED_RUNTIME_PARAMS = Object.freeze({ source: SPANA_INJECTED_RUNTIME_SCRIPT });
let encodedInjectedRuntimeParams: string | undefined;

export function serializeCdpCommandPayload(
  payload: CdpCommandPayload | CdpJsonObject,
  id: number,
  method: string,
  sessionId: string | undefined,
): string {
  if (payload.params === INJECTED_RUNTIME_PARAMS) {
    encodedInjectedRuntimeParams ??= JSON.stringify(INJECTED_RUNTIME_PARAMS);
    const session = sessionId === undefined ? "" : `,"sessionId":${JSON.stringify(sessionId)}`;
    return `{"id":${id},"method":${JSON.stringify(method)},"params":${encodedInjectedRuntimeParams}${session}}`;
  }
  if ("id" in payload) {
    payload.id = id;
  }
  return JSON.stringify(payload);
}

export function extractParsedWsMessage(event: MinimalWebSocketEvent): CdpJsonObject | null {
  if (isCdpJsonObject(event.parsed)) {
    return event.parsed;
  }
  return parseJsonRecord(decodeWsEventData(event));
}

export function parseCdpTargetList(data: Schema.Json): CdpTargetDescriptor[] | null {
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
    if (this.readyState === WS_CLOSED) return;
    this.mux.handleClientSend(this, data);
  }

  sendParsed(payload: object): void {
    if (this.readyState === WS_CLOSED) return;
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
