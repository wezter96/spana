import { ifDefined } from "../core/compact.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { Option, Predicate, Schema } from "effect";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { Selector } from "../schemas/selector.js";
import { AppleWebInspectorClient, findSimulatorWebInspectorSocket } from "./apple-webinspector.js";
import type { MinimalWebSocket, WebSocketFactory } from "./cdp-client.js";
import {
  buildDomQueryScript,
  buildDomScrollIntoViewScript,
  buildDomTapScript,
  buildEvaluateExpression,
  type DomChannel,
  type DomElementMatch,
  type DomTargetInfo,
} from "./dom-channel.js";

export interface WebKitInspectorTarget {
  id: string;
  title?: string;
  url?: string;
  type?: string;
  webSocketDebuggerUrl?: string;
  appId?: string;
}

export interface WebKitInspectorOptions {
  /** Base HTTP URL of the WebKit inspector proxy (e.g. `http://127.0.0.1:9221` or `27753`) */
  endpointUrl?: string;
  /** Port for ios-webkit-debug-proxy / simulator webinspectord bridge (default: 9221) */
  port?: number;
  /** Direct WebSocket URL (skips `/json` target listing) */
  webSocketUrl?: string;
  /** Target device / simulator UDID (used when auto-starting ios_webkit_debug_proxy) */
  udid?: string;
  /** Optional bundleId / URL filter to pick the right WKWebView page */
  bundleId?: string;
  /** Automatically spawn `ios_webkit_debug_proxy` if installed and endpoint isn't up */
  autoStartProxy?: boolean;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  createWebSocket?: WebSocketFactory;
}

type WebKitRpcValue = Schema.Json | undefined;

interface PendingRpc {
  resolve: (value: WebKitRpcValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WebKitRuntimeEvalResponse {
  result?: { type?: string; value?: WebKitRpcValue; description?: string; objectId?: string };
  wasThrown?: boolean;
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

type TargetFetchAttempt =
  | { readonly ok: true; readonly targets: WebKitInspectorTarget[] }
  | { readonly ok: false; readonly reason: string };

type ProxyProbeResult =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: string };

const WS_OPEN = 1;
const WebKitRpcMessageFromJson = Schema.fromJsonString(Schema.JsonObject);
const WebKitJsonFromString = Schema.fromJsonString(Schema.Json);

function asOptionalString(value: Schema.Json | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseWebKitTargetRecord(obj: Schema.JsonObject): WebKitInspectorTarget | undefined {
  const rawId = obj["id"] ?? obj["pageId"] ?? obj["devtoolsFrontendUrl"];
  const id = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : "";
  const wsUrl = asOptionalString(obj["webSocketDebuggerUrl"]) ?? asOptionalString(obj["wsUrl"]);
  const resolvedId = id || wsUrl;
  if (!resolvedId) return undefined;
  return {
    id: resolvedId,
    ...ifDefined(asOptionalString(obj["title"]), (defined) => ({ title: defined })),
    ...ifDefined(asOptionalString(obj["url"]), (defined) => ({ url: defined })),
    type: asOptionalString(obj["type"]) ?? "page",
    ...ifDefined(wsUrl, (defined) => ({ webSocketDebuggerUrl: defined })),
    ...ifDefined(asOptionalString(obj["appId"]), (defined) => ({ appId: defined })),
  };
}

/**
 * Parse target listings returned by `ios_webkit_debug_proxy` (`/json`) or a
 * simulator `webinspectord` bridge.
 */
export function parseWebKitTargetListing(payload: unknown): WebKitInspectorTarget[] {
  if (!Array.isArray(payload)) return [];
  const results: WebKitInspectorTarget[] = [];
  for (const item of payload) {
    const decoded = Schema.decodeUnknownOption(Schema.JsonObject)(item);
    if (Option.isNone(decoded)) continue;
    const target = parseWebKitTargetRecord(decoded.value);
    if (target) results.push(target);
  }
  return results;
}

export function selectWebKitTarget(
  targets: WebKitInspectorTarget[],
  bundleId?: string,
): WebKitInspectorTarget | undefined {
  const attachable = targets.filter((t) => Boolean(t.webSocketDebuggerUrl));
  if (attachable.length === 0) return undefined;

  if (bundleId) {
    const exactBundle = attachable.find((t) => t.appId === bundleId);
    if (exactBundle) return exactBundle;
    const byBundle = attachable.find(
      (t) => (t.url ?? "").includes(bundleId) || (t.title ?? "").includes(bundleId),
    );
    if (byBundle) return byBundle;
  }

  // Prefer Capacitor / http(s) / localhost pages over about:blank
  const nonBlank = attachable.find(
    (t) => t.url && t.url !== "about:blank" && !t.url.startsWith("webkit-"),
  );
  return nonBlank ?? attachable[0];
}

/** Check whether `ios_webkit_debug_proxy` is available on PATH. */
export function isWebKitDebugProxyInstalled(): boolean {
  return spawnSync("which", ["ios_webkit_debug_proxy"], { stdio: "ignore" }).status === 0;
}

function isSyntaxErrorMessage(msg: string | undefined): boolean {
  return typeof msg === "string" && /\bSyntaxError\b/i.test(msg);
}

function extractEvalError(
  resp: WebKitRuntimeEvalResponse | undefined,
  fallback = "Evaluation threw",
): string | null {
  if (resp?.wasThrown) {
    return resp.result?.description ?? fallback;
  }
  if (resp?.exceptionDetails) {
    return resp.exceptionDetails.exception?.description ?? resp.exceptionDetails.text ?? fallback;
  }
  return null;
}

function buildWrappedEvalExpression(rawExpression: string, token: string): string {
  const encodedToken = JSON.stringify(token);
  return `(() => {
    const __v = (${rawExpression});
    if (__v !== null && (typeof __v === "object" || typeof __v === "function") && typeof __v.then === "function") {
      const __bag = (globalThis.__spanaPendingPromises ||= Object.create(null));
      __bag[${encodedToken}] = __v;
      return { __spanaAsync: true, token: ${encodedToken} };
    }
    return { __spanaAsync: false, value: __v };
  })()`;
}

function buildTakeParkedPromiseExpression(token: string): string {
  const encodedToken = JSON.stringify(token);
  return `(() => { const __b = globalThis.__spanaPendingPromises; const __p = __b && __b[${encodedToken}]; if (__b) delete __b[${encodedToken}]; return __p; })()`;
}

function formatRpcError(err: Schema.Json): string {
  return isRecord(err) && typeof err["message"] === "string" ? err["message"] : JSON.stringify(err);
}

function validateInspectorPort(port: number): void {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(
      `WebKit Inspector port must be an integer between 1 and 65535, got ${String(port)}`,
    );
  }
}

function validateInspectorTimeout(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError(
      `WebKit Inspector timeoutMs must be between 1 and 2147483647 milliseconds, got ${String(timeoutMs)}`,
    );
  }
}

/**
 * Direct WebKit Remote Inspector channel for iOS `WKWebView` (iOS 16.4+
 * `webView.isInspectable = true`) and macOS WKWebView — without Appium.
 */
export class WebKitInspectorChannel implements DomChannel {
  readonly kind = "webkit-inspector" as const;

  private readonly endpointUrl: string;
  private readonly explicitWsUrl: string | undefined;
  private readonly udid: string | undefined;
  private readonly bundleId: string | undefined;
  private readonly port: number;
  private readonly autoStartProxy: boolean;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly createWebSocket: WebSocketFactory;

  private ws: MinimalWebSocket | null = null;
  private nativeInspector: AppleWebInspectorClient | null = null;
  private proxyProcess: ChildProcess | null = null;
  private connected = false;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private currentTargetId: string | null = null;

  constructor(options: WebKitInspectorOptions = {}) {
    this.port = options.port ?? 9221;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    validateInspectorPort(this.port);
    validateInspectorTimeout(this.timeoutMs);
    if (options.endpointUrl !== undefined && options.endpointUrl.trim().length === 0) {
      throw new RangeError("WebKit Inspector endpointUrl must not be blank");
    }
    this.endpointUrl = (options.endpointUrl ?? `http://127.0.0.1:${this.port}`).replace(/\/+$/, "");
    this.explicitWsUrl = options.webSocketUrl;
    this.udid = options.udid;
    this.bundleId = options.bundleId;
    this.autoStartProxy = options.autoStartProxy ?? false;
    this.fetchFn = options.fetchFn ?? fetch;
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
  }

  isConnected(): boolean {
    return (
      (this.connected && this.ws !== null && this.ws.readyState === WS_OPEN) ||
      (this.nativeInspector?.isConnected() ?? false)
    );
  }

  private async probeProxyEndpoint(): Promise<ProxyProbeResult> {
    try {
      const res = await this.fetchFn(`${this.endpointUrl}/json`);
      return res.ok ? { ready: true } : { ready: false, reason: `HTTP ${res.status}` };
    } catch (err) {
      return { ready: false, reason: Predicate.isError(err) ? err.message : String(err) };
    }
  }

  private async pollProxyReady(remainingAttempts: number): Promise<void> {
    if (remainingAttempts <= 0) return;
    const probe = await this.probeProxyEndpoint();
    if (probe.ready) return;
    await new Promise((r) => setTimeout(r, 150));
    await this.pollProxyReady(remainingAttempts - 1);
  }

  private async ensureProxyIfNeeded(): Promise<void> {
    if (!this.autoStartProxy || this.proxyProcess || !this.udid) return;
    if (!isWebKitDebugProxyInstalled()) return;
    if ((await this.probeProxyEndpoint()).ready) return;

    const proc = spawn("ios_webkit_debug_proxy", ["-c", `${this.udid}:${this.port}`, "-d"], {
      stdio: "ignore",
      detached: true,
    });
    proc.unref();
    this.proxyProcess = proc;
    await this.pollProxyReady(20);
  }

  private async tryFetchTargetsAt(path: string): Promise<TargetFetchAttempt> {
    try {
      const res = await this.fetchFn(`${this.endpointUrl}${path}`);
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      const decoded = Schema.decodeOption(WebKitJsonFromString)(await res.text());
      if (Option.isNone(decoded)) return { ok: false, reason: "invalid JSON" };
      const parsed = parseWebKitTargetListing(decoded.value);
      if (parsed.length > 0 || Array.isArray(decoded.value)) {
        return { ok: true, targets: parsed };
      }
      return { ok: false, reason: "unexpected payload" };
    } catch (err) {
      return { ok: false, reason: Predicate.isError(err) ? err.message : String(err) };
    }
  }

  private async fetchTargets(): Promise<WebKitInspectorTarget[]> {
    const primary = await this.tryFetchTargetsAt("/json");
    if (primary.ok) return primary.targets;
    const secondary = await this.tryFetchTargetsAt("/json/list");
    if (secondary.ok) return secondary.targets;
    throw new Error(
      `WebKit Inspector unreachable at ${this.endpointUrl}. ` +
        `Ensure WKWebView.isInspectable = true (iOS 16.4+) and start ios_webkit_debug_proxy ` +
        `(or use spana-bridge for zero-protocol DOM access).`,
    );
  }

  async listTargets(): Promise<DomTargetInfo[]> {
    await this.ensureProxyIfNeeded();
    const targets = await this.fetchTargets();
    return targets.map((t) => ({ id: t.id, title: t.title, url: t.url, type: t.type }));
  }

  async selectTarget(targetId: string): Promise<void> {
    const targets = await this.fetchTargets();
    const match = targets.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
    if (!match?.webSocketDebuggerUrl) {
      throw new Error(`WebKit Inspector: target "${targetId}" not found`);
    }
    await this.disconnectSocketOnly();
    this.currentTargetId = match.id;
    await this.openSocket(match.webSocketDebuggerUrl);
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;

    let wsUrl = this.explicitWsUrl;
    if (!wsUrl) {
      await this.ensureProxyIfNeeded();
      try {
        const targets = await this.fetchTargets();
        const chosen = selectWebKitTarget(targets, this.bundleId);
        if (!chosen?.webSocketDebuggerUrl) {
          throw new Error(
            `WebKit Inspector: no inspectable WKWebView page found at ${this.endpointUrl}. ` +
              `Verify webView.isInspectable = true on iOS 16.4+.`,
          );
        }
        this.currentTargetId = chosen.id;
        wsUrl = chosen.webSocketDebuggerUrl;
      } catch (proxyErr) {
        const nativeSock = findSimulatorWebInspectorSocket(this.udid);
        if (!nativeSock) throw proxyErr;
        this.nativeInspector = new AppleWebInspectorClient({
          socketPath: nativeSock,
          bundleId: this.bundleId,
          timeoutMs: this.timeoutMs,
        });
        await this.nativeInspector.connect();
        await this.nativeInspector.ensurePageAttached();
        return;
      }
    }

    await this.openSocket(wsUrl);
  }

  private handleRpcPayload(raw: string): void {
    const decoded = Schema.decodeOption(WebKitRpcMessageFromJson)(raw);
    if (Option.isNone(decoded)) return;
    const msg = decoded.value;
    const id = msg["id"];
    if (typeof id !== "number") return;

    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);

    const err = msg["error"];
    if (err) {
      entry.reject(new Error(`WebKit Inspector error: ${formatRpcError(err)}`));
    } else {
      entry.resolve(msg["result"]);
    }
  }

  private async openSocket(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(wsUrl);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* best effort */
        }
        reject(
          new Error(`WebKit Inspector connection to ${wsUrl} timed out after ${this.timeoutMs}ms`),
        );
      }, this.timeoutMs);

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connected = true;
        resolve();
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", (err) => {
        const error = new Error(
          `WebKit Inspector WebSocket error: ${Predicate.isError(err) ? err.message : typeof err.message === "string" ? err.message : "connection failed"}`,
        );
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
      ws.addEventListener("close", () => {
        this.connected = false;
        this.rejectAllPending(new Error("WebKit Inspector WebSocket closed"));
      });
      ws.addEventListener("message", (event) => {
        const data = isRecord(event) ? event["data"] : undefined;
        const raw =
          typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
        this.handleRpcPayload(raw);
      });

      if (ws.readyState === WS_OPEN) onOpen();
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async sendCommand<T = unknown>(method: string, params: object = {}): Promise<T> {
    if (!this.isConnected()) await this.connect();
    if (this.nativeInspector?.isConnected()) {
      return this.nativeInspector.sendInspectorCommand<T>(method, params);
    }
    const ws = this.ws;
    if (!ws) {
      throw new Error(`WebKit Inspector WebSocket is not connected for command "${method}"`);
    }
    const id = this.nextId++;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`WebKit Inspector command "${method}" timed out after ${this.timeoutMs}ms`),
        );
      }, this.timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(uncheckedCast<T>(value)),
        reject,
        timer,
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evaluate<T = unknown>(
    script: string | ((...args: never[]) => T),
    ...args: unknown[]
  ): Promise<T> {
    const rawExpression = buildEvaluateExpression(script, args);
    return uncheckedCast<T>(
      await this.evaluateRawExpression(rawExpression, typeof script === "string"),
    );
  }

  private async evaluateDirectExpression(rawExpression: string): Promise<WebKitRpcValue> {
    const directResp = await this.sendCommand<WebKitRuntimeEvalResponse | undefined>(
      "Runtime.evaluate",
      { expression: rawExpression, returnByValue: true, includeCommandLineAPI: false },
    );
    const directErr = extractEvalError(directResp);
    if (directErr !== null) throw new Error(`WebKit Inspector evaluate failed: ${directErr}`);
    return directResp?.result?.value;
  }

  private async awaitParkedPromise(token: string): Promise<WebKitRpcValue> {
    const refResp = await this.sendCommand<WebKitRuntimeEvalResponse | undefined>(
      "Runtime.evaluate",
      {
        expression: buildTakeParkedPromiseExpression(token),
        returnByValue: false,
        includeCommandLineAPI: false,
      },
    );
    const promiseObjectId = refResp?.result?.objectId;
    if (!promiseObjectId) {
      throw new Error("WebKit Inspector evaluate failed: could not obtain Promise objectId");
    }

    try {
      const awaited = await this.sendCommand<WebKitRuntimeEvalResponse | undefined>(
        "Runtime.awaitPromise",
        { promiseObjectId, returnByValue: true },
      );
      const awaitErr = extractEvalError(awaited, "Promise rejected");
      if (awaitErr !== null) throw new Error(`WebKit Inspector evaluate failed: ${awaitErr}`);
      return awaited?.result?.value;
    } finally {
      await this.sendCommand("Runtime.releaseObject", { objectId: promiseObjectId }).catch(
        () => {},
      );
    }
  }

  private async evaluateRawExpression(
    rawExpression: string,
    isStringScript: boolean,
  ): Promise<WebKitRpcValue> {
    const token = `__sp_${this.nextId}_${Date.now()}`;
    const response = await this.sendCommand<WebKitRuntimeEvalResponse | undefined>(
      "Runtime.evaluate",
      {
        expression: buildWrappedEvalExpression(rawExpression, token),
        returnByValue: true,
        includeCommandLineAPI: false,
      },
    );

    const initialErr = extractEvalError(response);
    if (initialErr !== null) {
      if (isStringScript && isSyntaxErrorMessage(initialErr)) {
        return this.evaluateDirectExpression(rawExpression);
      }
      throw new Error(`WebKit Inspector evaluate failed: ${initialErr}`);
    }

    const envelope = response?.result?.value;
    if (isRecord(envelope) && "__spanaAsync" in envelope) {
      return envelope["__spanaAsync"] ? this.awaitParkedPromise(token) : envelope["value"];
    }
    return envelope;
  }

  async query(selector: Selector): Promise<DomElementMatch[]> {
    const result = await this.evaluate<DomElementMatch[]>(buildDomQueryScript(selector));
    return Array.isArray(result) ? result : [];
  }

  async tapDom(selector: Selector): Promise<boolean> {
    return this.evaluate<boolean>(buildDomTapScript(selector));
  }

  async scrollIntoView(selector: Selector): Promise<DomElementMatch | null> {
    const result = await this.evaluate<DomElementMatch | null>(
      buildDomScrollIntoViewScript(selector),
    );
    return result ?? null;
  }

  async reload(): Promise<void> {
    await this.sendCommand("Page.reload", { ignoreCache: false }).catch(async () => {
      await this.evaluate("window.location.reload()");
    });
  }

  private async disconnectSocketOnly(): Promise<void> {
    this.connected = false;
    this.rejectAllPending(new Error("WebKit Inspector disconnected"));
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    const inspector = this.nativeInspector;
    this.nativeInspector = null;
    if (inspector) await inspector.disconnect();
  }

  detachPage(): void {
    this.nativeInspector?.detachPage();
  }

  getSimulatorDiagnostics() {
    if (this.nativeInspector) return this.nativeInspector.getDiagnostics();
    const pages: Array<{ appId: string; pageId: number; url?: string }> = [];
    return { socketPath: findSimulatorWebInspectorSocket(this.udid), pages };
  }

  async disconnect(): Promise<void> {
    await this.disconnectSocketOnly();
    const proc = this.proxyProcess;
    this.proxyProcess = null;
    if (proc) {
      try {
        proc.kill();
      } catch {
        /* already exited */
      }
    }
  }

  get targetId(): string | null {
    return this.currentTargetId;
  }
}

export function createWebKitInspectorChannel(
  options: WebKitInspectorOptions = {},
): WebKitInspectorChannel {
  return new WebKitInspectorChannel(options);
}
