import { Predicate } from "effect";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { Selector } from "../schemas/selector.js";
import { maskError, maskLog } from "../drivers/browser-logs.js";
import type {
  BrowserConsoleLog,
  BrowserJSError,
  BrowserMockResponse,
  BrowserRouteMatcher,
} from "../drivers/raw-driver.js";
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
  type DomWaitForHiddenOptions,
  type DomWaitForMatchOptions,
  type DomWaitForMatchResult,
  type DomWaitForSelectorOptions,
} from "./dom-channel.js";
import { startMinimalWsServer, type MinimalWsServer, type WsConnection } from "./ws-server.js";

export interface SpanaBridgeServerOptions {
  host?: string;
  port?: number;
  token?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

type BridgeJsonPrimitive = string | number | boolean | null | undefined;
type BridgeJsonValue = BridgeJsonPrimitive | readonly BridgeJsonValue[] | BridgeJsonObject;
interface BridgeJsonObject {
  [key: string]: BridgeJsonValue;
}

function bridgeJsonObjectFromParsedJson(value: unknown): BridgeJsonObject {
  // parseBridgeMessage only produces JSON values. Copying them recursively can overflow on
  // deep client payloads and writes hostile own "__proto__" keys onto a fresh object's prototype.
  return isRecord(value) ? uncheckedCast<BridgeJsonObject>(value) : {};
}

interface PendingBridgeCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const AUTH_HEX = /^[0-9a-f]{64}$/;

function authProof(token: string, role: "runner" | "app", client: string, server: string): Buffer {
  return createHmac("sha256", token).update(`spana-bridge:v1:${role}:${client}:${server}`).digest();
}

function parseBridgeMessage(raw: string): Record<string, unknown> | null {
  try {
    const message: unknown = JSON.parse(raw);
    return isRecord(message) ? message : null;
  } catch {
    return null;
  }
}

function selectorContainsRegex(value: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Predicate.isRegExp(current)) return true;
    if (Array.isArray(current)) {
      if (!seen.has(current)) {
        seen.add(current);
        for (const child of current) stack.push(child);
      }
      continue;
    }
    if (isRecord(current) && !seen.has(current)) {
      seen.add(current);
      for (const child of Object.values(current)) stack.push(child);
    }
  }
  return false;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function validPort(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new RangeError(`${name} must be an integer between 0 and 65535`);
  }
  return value;
}

function validTimeoutMs(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
  return value;
}

/**
 * Selector subset implemented natively by the app-side bridge protocol. Anything richer
 * (css/role states/regexes/within/frame/filters/nth) uses the same generated DOM scripts
 * as the CDP and BiDi channels so selector semantics stay identical across drivers.
 */
function canUseNativeBridgeSelector(selector: Selector): boolean {
  if (typeof selector === "string") return true;
  if (!isRecord(selector) || selectorContainsRegex(selector)) return false;
  const objectSelector: Record<string, unknown> = selector;
  if (typeof objectSelector["testID"] === "string") {
    return hasOnlyKeys(objectSelector, ["testID"]);
  }
  if (typeof objectSelector["text"] === "string") return hasOnlyKeys(objectSelector, ["text"]);
  if (typeof objectSelector["accessibilityLabel"] === "string") {
    return hasOnlyKeys(objectSelector, ["accessibilityLabel"]);
  }
  if (typeof objectSelector["role"] === "string") {
    return (
      (objectSelector["name"] === undefined || typeof objectSelector["name"] === "string") &&
      hasOnlyKeys(objectSelector, ["role", "name"])
    );
  }
  const point = objectSelector["point"];
  if (isRecord(point)) {
    return (
      Number.isFinite(point["x"]) &&
      Number.isFinite(point["y"]) &&
      hasOnlyKeys(objectSelector, ["point"])
    );
  }
  return false;
}

/**
 * Runner-side WebSocket server that accepts connections from `spana-bridge`
 * running inside the app under test (web, Capacitor iOS/Android, Electron,
 * or Electrobun) and exposes the unified `DomChannel` interface.
 */
export class SpanaBridgeChannel implements DomChannel {
  readonly kind = "bridge" as const;
  readonly #token: string;

  private readonly host: string;
  private readonly requestedPort: number;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  private server: MinimalWsServer | null = null;
  private startInFlight: Promise<{ host: string; port: number; url: string }> | undefined;
  private activeConn: WsConnection | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingBridgeCall>();
  private connectionWaiters: Array<{
    resolve: (conn: WsConnection) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private helloMeta: BridgeJsonObject | null = null;

  constructor(options: SpanaBridgeServerOptions = {}) {
    const host = options.host ?? "127.0.0.1";
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
      throw new Error("spana-bridge must listen on localhost (127.0.0.1 or ::1)");
    }
    this.host = host === "localhost" ? "127.0.0.1" : host;
    this.#token = options.token ?? randomBytes(32).toString("hex");
    if (!AUTH_HEX.test(this.#token)) {
      throw new Error("spana-bridge token must be 32 random bytes encoded as lowercase hex");
    }
    this.requestedPort = validPort(options.port ?? 9333, "spana-bridge port");
    this.connectTimeoutMs = validTimeoutMs(
      options.connectTimeoutMs ?? 5000,
      "spana-bridge connectTimeoutMs",
    );
    this.requestTimeoutMs = validTimeoutMs(
      options.requestTimeoutMs ?? 15_000,
      "spana-bridge requestTimeoutMs",
    );
  }

  get url(): string | null {
    return this.server?.url ?? null;
  }

  get token(): string {
    return this.#token;
  }

  get port(): number | null {
    return this.server?.port ?? null;
  }

  get clientMetadata(): BridgeJsonObject | null {
    return this.helloMeta;
  }

  isConnected(): boolean {
    return this.activeConn !== null && this.activeConn.isOpen;
  }

  /** Start listening for an incoming `spana-bridge` WebSocket connection. */
  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server) {
      return { host: this.server.host, port: this.server.port, url: this.server.url };
    }
    if (!this.startInFlight) {
      this.startInFlight = (async () => {
        const server = await startMinimalWsServer(this.host, this.requestedPort);
        this.server = server;
        server.onConnection((conn) => this.authenticateConnection(conn));
        return { host: server.host, port: server.port, url: server.url };
      })().finally(() => {
        this.startInFlight = undefined;
      });
    }
    return this.startInFlight;
  }

  private authenticateConnection(conn: WsConnection): void {
    const timer = setTimeout(() => conn.close(1008), this.connectTimeoutMs);
    let expectedProof: Buffer | undefined;
    conn.onClose(() => {
      clearTimeout(timer);
      if (this.activeConn === conn) {
        this.activeConn = null;
        this.helloMeta = null;
        this.rejectAllPending(new Error("spana-bridge client disconnected"));
      }
    });
    conn.onMessage((raw) => {
      if (!conn.isOpen) return;
      const message = parseBridgeMessage(raw);
      if (this.activeConn === conn) {
        if (message) this.handleMessage(message);
        return;
      }
      if (!expectedProof && message?.["type"] === "auth-init") {
        const nonce = message["nonce"];
        if (typeof nonce === "string" && AUTH_HEX.test(nonce)) {
          const challenge = randomBytes(32).toString("hex");
          expectedProof = authProof(this.token, "app", nonce, challenge);
          const proof = authProof(this.token, "runner", nonce, challenge).toString("hex");
          conn.send(JSON.stringify({ type: "auth-challenge", challenge, proof }));
          return;
        }
      }
      const proof = message?.["proof"];
      if (
        !expectedProof ||
        message?.["type"] !== "auth-response" ||
        typeof proof !== "string" ||
        !AUTH_HEX.test(proof) ||
        !timingSafeEqual(expectedProof, Buffer.from(proof, "hex"))
      ) {
        conn.close(1008);
        return;
      }
      clearTimeout(timer);
      this.activeConn?.close();
      this.helloMeta = bridgeJsonObjectFromParsedJson(message["meta"]);
      this.activeConn = conn;
      conn.send(JSON.stringify({ type: "auth-ready" }));
      for (const waiter of this.connectionWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve(conn);
      }
    });
  }

  /** Wait until a `spana-bridge` client connects (starting the server if needed). */
  async connect(): Promise<void> {
    if (!this.server) {
      await this.start();
    }
    if (this.isConnected()) return;
    await this.waitForClient(this.connectTimeoutMs);
  }

  async waitForClient(timeoutMs = this.connectTimeoutMs): Promise<WsConnection> {
    validTimeoutMs(timeoutMs, "spana-bridge wait timeoutMs");
    if (this.activeConn && this.activeConn.isOpen) {
      return this.activeConn;
    }
    return this.waitForNextClient(timeoutMs);
  }

  /** Wait for a brand-new bridge client connection (e.g. after a page navigation or reload). */
  async waitForNextClient(timeoutMs = this.connectTimeoutMs): Promise<WsConnection> {
    validTimeoutMs(timeoutMs, "spana-bridge wait timeoutMs");
    return new Promise<WsConnection>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.connectionWaiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.connectionWaiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for spana-bridge client on ${this.url ?? `${this.host}:${this.requestedPort}`}`,
          ),
        );
      }, timeoutMs);
      this.connectionWaiters.push({ resolve, reject, timer });
    });
  }

  private handleMessage(parsedRaw: Record<string, unknown>): void {
    const id = parsedRaw["id"];
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);

    const err = parsedRaw["error"];
    if (err) {
      const errMsg =
        typeof err === "string"
          ? err
          : isRecord(err) && typeof err["message"] === "string"
            ? err["message"]
            : JSON.stringify(err);
      entry.reject(new Error(`spana-bridge error: ${errMsg}`));
    } else {
      entry.resolve(parsedRaw["result"]);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async call<T = unknown>(method: string, params?: object): Promise<T> {
    const conn =
      this.activeConn && this.activeConn.isOpen
        ? this.activeConn
        : await this.waitForClient(this.connectTimeoutMs);

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`spana-bridge "${method}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(uncheckedCast<T>(value)),
        reject,
        timer,
      });
      try {
        conn.send(JSON.stringify({ id, method, params: params ?? {} }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        throw error;
      }
    });
  }

  async evaluate<T = unknown>(
    script: string | ((...args: never[]) => T),
    ...args: unknown[]
  ): Promise<T> {
    const serializedScript = typeof script === "function" ? script.toString() : script;
    const isFunction = typeof script === "function";
    return this.call<T>("evaluate", { script: serializedScript, isFunction, args });
  }

  async query(selector: Selector): Promise<DomElementMatch[]> {
    if (canUseNativeBridgeSelector(selector)) {
      const res = await this.call<DomElementMatch[]>("query", { selector });
      return Array.isArray(res) ? res : [];
    }
    const res = await this.evaluate<DomElementMatch[]>(buildDomQueryScript(selector));
    return Array.isArray(res) ? res : [];
  }

  async tapDom(selector: Selector): Promise<boolean> {
    if (canUseNativeBridgeSelector(selector)) {
      return this.call<boolean>("tap", { selector });
    }
    return this.evaluate<boolean>(buildDomTapScript(selector));
  }

  async runBatch(ops: readonly BatchStepOp[], defaultTimeoutMs = 5_000): Promise<BatchRunResponse> {
    const callExpr = buildInjectedCallScript("runBatch", ops, defaultTimeoutMs);
    const res = await this.evaluate<BatchRunResponse | typeof SPANA_RUNTIME_MISSING_SENTINEL>(
      callExpr,
    );
    if (res !== SPANA_RUNTIME_MISSING_SENTINEL) return res;
    await this.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
    return this.evaluate<BatchRunResponse>(callExpr);
  }

  /**
   * Atomic fill in one round trip: the app-side bridge uses the prototype value
   * setter and dispatches real events, so controlled inputs (React, Leptos
   * signals, Vue) actually update.
   */
  async fillDom(selector: Selector, value: string, options?: DomFillOptions): Promise<boolean> {
    if (!options && canUseNativeBridgeSelector(selector)) {
      return this.call<boolean>("fill", { selector, value });
    }
    return this.evaluate<boolean>(buildDomFillScript(selector, value, options));
  }

  async focusDom(selector: Selector): Promise<boolean> {
    return this.evaluate<boolean>(buildDomFocusScript(selector));
  }

  async scrollIntoView(selector: Selector): Promise<DomElementMatch | null> {
    if (canUseNativeBridgeSelector(selector)) {
      const res = await this.call<DomElementMatch | null>("scrollIntoView", { selector });
      return res ?? null;
    }
    const res = await this.evaluate<DomElementMatch | null>(buildDomScrollIntoViewScript(selector));
    return res ?? null;
  }

  async waitForSelector(
    selector: Selector,
    options?: DomWaitForSelectorOptions,
  ): Promise<DomElementMatch[]> {
    const res = await this.evaluate<DomElementMatch[]>(
      buildDomWaitForSelectorScript(selector, options),
    );
    return Array.isArray(res) ? res : [];
  }

  async waitForHidden(selector: Selector, options?: DomWaitForHiddenOptions): Promise<boolean> {
    return this.evaluate<boolean>(buildDomWaitForHiddenScript(selector, options));
  }

  async waitForMatch(
    selector: Selector,
    options: DomWaitForMatchOptions,
  ): Promise<DomWaitForMatchResult> {
    const res = await this.evaluate<DomWaitForMatchResult>(
      buildDomWaitForMatchScript(selector, options),
    );
    return isRecord(res) ? res : { matched: false };
  }

  async dispatch(selector: Selector, eventType: string, eventInit?: object): Promise<boolean> {
    const res = await this.call<boolean>("dispatch", { selector, eventType, eventInit });
    return res;
  }

  async waitForIdle(opts?: DomIdleOptions): Promise<void> {
    await this.call("idle", {
      timeout: opts?.timeout ?? 5000,
      quietPeriodMs: opts?.quietPeriodMs ?? 50,
    });
  }

  async setStorage(entries: DomStorageEntries): Promise<void> {
    await this.call("setStorage", entries);
  }

  async clearStorage(opts?: DomClearStorageOptions): Promise<void> {
    await this.call("clearStorage", opts ?? {});
  }

  async reload(): Promise<void> {
    const nextConnPromise = this.waitForNextClient(this.connectTimeoutMs);
    await this.call("reload");
    await nextConnPromise;
  }

  async mockNetwork(matcher: BrowserRouteMatcher, response: BrowserMockResponse): Promise<void> {
    const serializedMatcher = Predicate.isRegExp(matcher)
      ? { type: "regexp", source: matcher.source, flags: matcher.flags }
      : { type: "string", pattern: matcher };
    await this.call("mockNetwork", { matcher: serializedMatcher, response });
  }

  async blockNetwork(matcher: BrowserRouteMatcher): Promise<void> {
    const serializedMatcher = Predicate.isRegExp(matcher)
      ? { type: "regexp", source: matcher.source, flags: matcher.flags }
      : { type: "string", pattern: matcher };
    await this.call("blockNetwork", { matcher: serializedMatcher });
  }

  async clearNetworkMocks(): Promise<void> {
    await this.call("clearNetworkMocks");
  }

  async getConsoleLogs(): Promise<BrowserConsoleLog[]> {
    const logs = await this.call<BrowserConsoleLog[]>("getConsoleLogs");
    return Array.isArray(logs) ? logs.map(maskLog) : [];
  }

  async getJSErrors(): Promise<BrowserJSError[]> {
    const errors = await this.call<BrowserJSError[]>("getJSErrors");
    return Array.isArray(errors) ? errors.map(maskError) : [];
  }

  async disconnect(): Promise<void> {
    if (this.startInFlight) {
      await this.startInFlight.catch(() => undefined);
    }
    for (const waiter of this.connectionWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("spana-bridge server stopped"));
    }
    this.connectionWaiters = [];
    this.rejectAllPending(new Error("spana-bridge server stopped"));
    this.activeConn = null;
    this.helloMeta = null;
    if (this.server) {
      await this.server.close();
      this.server = null;
    }
  }
}

export function createSpanaBridgeChannel(
  options: SpanaBridgeServerOptions = {},
): SpanaBridgeChannel {
  return new SpanaBridgeChannel(options);
}

/**
 * Composite channel that tries an ordered list of DOM channels (e.g. bridge
 * first, then WebKit Inspector or Android WebView CDP).
 */
export function createCompositeDomChannel(channels: DomChannel[]): DomChannel {
  const active = (): DomChannel | undefined => channels.find((c) => c.isConnected()) ?? channels[0];

  const ensureOneConnected = async (
    candidates = channels,
    unavailableMessage = "No DOM channel available",
  ): Promise<DomChannel> => {
    const already = candidates.find((c) => c.isConnected());
    if (already) return already;

    let lastError: unknown;
    for (const ch of candidates) {
      try {
        await ch.connect();
        return ch;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error(unavailableMessage);
  };

  return {
    get kind() {
      return active()?.kind ?? "bridge";
    },
    isConnected: () => channels.some((c) => c.isConnected()),
    connect: async () => {
      await ensureOneConnected();
    },
    disconnect: async () => {
      await Promise.allSettled(channels.map((c) => c.disconnect()));
    },
    detachPage: () => {
      for (const ch of channels) {
        ch.detachPage?.();
      }
    },
    evaluate: async (script, ...args) => {
      const ch = await ensureOneConnected();
      return ch.evaluate(script, ...args);
    },
    query: async (selector) => {
      const ch = await ensureOneConnected();
      return ch.query(selector);
    },
    tapDom: async (selector) => {
      const ch = await ensureOneConnected();
      return ch.tapDom(selector);
    },
    runBatch: async (ops, defaultTimeoutMs) => {
      const ch = await ensureOneConnected(
        channels.filter((c) => typeof c.runBatch === "function"),
        "No DOM channel supporting runBatch() is connected",
      );
      if (!ch.runBatch) {
        throw new Error(`DOM channel "${ch.kind}" does not support runBatch()`);
      }
      return ch.runBatch(ops, defaultTimeoutMs);
    },
    // Without these the composite drops back to tap-then-type, which cannot
    // drive a controlled input: the value lands but the app's state never does.
    fillDom: async (selector, value, opts) => {
      const ch = await ensureOneConnected();
      if (!ch.fillDom) return false;
      return ch.fillDom(selector, value, opts);
    },
    focusDom: async (selector) => {
      const ch = await ensureOneConnected();
      if (!ch.focusDom) return false;
      return ch.focusDom(selector);
    },
    scrollIntoView: async (selector) => {
      const ch = await ensureOneConnected();
      if (ch.scrollIntoView) return ch.scrollIntoView(selector);
      return null;
    },
    dispatch: async (selector, eventType, eventInit) => {
      const ch = await ensureOneConnected();
      if (ch.dispatch) return ch.dispatch(selector, eventType, eventInit);
      return false;
    },
    waitForIdle: async (opts) => {
      const ch = channels.find((c) => c.isConnected() && typeof c.waitForIdle === "function");
      if (ch?.waitForIdle) {
        await ch.waitForIdle(opts);
      }
    },
    waitForSelector: async (selector, opts) => {
      const ch = await ensureOneConnected(
        channels.filter((c) => typeof c.waitForSelector === "function"),
        "No DOM channel supporting waitForSelector() is connected",
      );
      if (!ch.waitForSelector) {
        throw new Error(`DOM channel "${ch.kind}" does not support waitForSelector()`);
      }
      return ch.waitForSelector(selector, opts);
    },
    waitForHidden: async (selector, opts) => {
      const ch = await ensureOneConnected(
        channels.filter((c) => typeof c.waitForHidden === "function"),
        "No DOM channel supporting waitForHidden() is connected",
      );
      if (!ch.waitForHidden) {
        throw new Error(`DOM channel "${ch.kind}" does not support waitForHidden()`);
      }
      return ch.waitForHidden(selector, opts);
    },
    waitForMatch: async (selector, opts) => {
      const ch = await ensureOneConnected(
        channels.filter((c) => typeof c.waitForMatch === "function"),
        "No DOM channel supporting waitForMatch() is connected",
      );
      if (!ch.waitForMatch) {
        throw new Error(`DOM channel "${ch.kind}" does not support waitForMatch()`);
      }
      return ch.waitForMatch(selector, opts);
    },
    setStorage: async (entries) => {
      const ch = await ensureOneConnected();
      if (!ch.setStorage) throw new Error(`DOM channel "${ch.kind}" does not support setStorage()`);
      await ch.setStorage(entries);
    },
    clearStorage: async (opts) => {
      const ch = await ensureOneConnected();
      if (!ch.clearStorage)
        throw new Error(`DOM channel "${ch.kind}" does not support clearStorage()`);
      await ch.clearStorage(opts);
    },
    reload: async () => {
      const ch = await ensureOneConnected();
      if (ch.reload) {
        await ch.reload();
      } else {
        await ch.evaluate("window.location.reload()");
      }
    },
    mockNetwork: async (matcher, response) => {
      const ch = await ensureOneConnected(
        channels.filter((c) => typeof c.mockNetwork === "function"),
        "mockNetwork() requires a WebView with spana-bridge or Android WebView debugging enabled",
      );
      if (!ch.mockNetwork) {
        throw new Error(
          "mockNetwork() requires a WebView with spana-bridge or Android WebView debugging enabled",
        );
      }
      await ch.mockNetwork(matcher, response);
    },
    blockNetwork: async (matcher) => {
      const ch = await ensureOneConnected(
        channels.filter((c) => typeof c.blockNetwork === "function"),
        "blockNetwork() requires a WebView with spana-bridge or Android WebView debugging enabled",
      );
      if (!ch.blockNetwork) {
        throw new Error(
          "blockNetwork() requires a WebView with spana-bridge or Android WebView debugging enabled",
        );
      }
      await ch.blockNetwork(matcher);
    },
    clearNetworkMocks: async () => {
      const pending: Array<Promise<void>> = [];
      for (const ch of channels) {
        if ((ch.isConnected() || ch.kind === "cdp") && ch.clearNetworkMocks) {
          pending.push(ch.clearNetworkMocks());
        }
      }
      await Promise.all(pending);
    },
    getConsoleLogs: async () => {
      const ch = await ensureOneConnected();
      if (!ch.getConsoleLogs) return [];
      return ch.getConsoleLogs();
    },
    getJSErrors: async () => {
      const ch = await ensureOneConnected();
      if (!ch.getJSErrors) return [];
      return ch.getJSErrors();
    },
    listTargets: async () => {
      for (const ch of channels) {
        if (ch.listTargets) {
          try {
            return await ch.listTargets();
          } catch {
            // try next channel
          }
        }
      }
      return [];
    },
    selectTarget: async (targetId) => {
      for (const ch of channels) {
        if (ch.selectTarget) {
          await ch.selectTarget(targetId);
          return;
        }
      }
    },
  };
}
