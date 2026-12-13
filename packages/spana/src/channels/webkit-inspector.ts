import { execSync, spawn, type ChildProcess } from "node:child_process";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { Selector } from "../schemas/selector.js";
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
import { AppleWebInspectorClient, findSimulatorWebInspectorSocket } from "./apple-webinspector.js";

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

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;

function defaultWebSocketFactory(url: string): MinimalWebSocket {
  return new WebSocket(url);
}

/**
 * Parse target listings returned by `ios_webkit_debug_proxy` (`/json`) or a
 * simulator `webinspectord` bridge.
 */
export function parseWebKitTargetListing(payload: unknown): WebKitInspectorTarget[] {
  if (!Array.isArray(payload)) return [];
  const results: WebKitInspectorTarget[] = [];
  for (const item of payload) {
    if (!isRecord(item)) continue;
    const obj = item;
    const rawId = obj["id"] ?? obj["pageId"] ?? obj["devtoolsFrontendUrl"];
    const id = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : "";
    const wsUrl =
      typeof obj["webSocketDebuggerUrl"] === "string"
        ? obj["webSocketDebuggerUrl"]
        : typeof obj["wsUrl"] === "string"
          ? obj["wsUrl"]
          : undefined;
    const resolvedId = id || wsUrl;
    if (!resolvedId) continue;
    results.push({
      id: resolvedId,
      title: typeof obj["title"] === "string" ? obj["title"] : undefined,
      url: typeof obj["url"] === "string" ? obj["url"] : undefined,
      type: typeof obj["type"] === "string" ? obj["type"] : "page",
      webSocketDebuggerUrl: wsUrl,
      appId: typeof obj["appId"] === "string" ? obj["appId"] : undefined,
    });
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
    const byBundle = attachable.find(
      (t) =>
        t.appId === bundleId ||
        (t.url ?? "").includes(bundleId) ||
        (t.title ?? "").includes(bundleId),
    );
    if (byBundle) return byBundle;
  }

  // Prefer Capacitor / http(s) / localhost pages over about:blank
  const nonBlank = attachable.find(
    (t) => t.url && t.url !== "about:blank" && !t.url.startsWith("webkit-"),
  );
  return nonBlank ?? attachable[0];
}

/**
 * Check whether `ios_webkit_debug_proxy` is available on PATH.
 */
export function isWebKitDebugProxyInstalled(): boolean {
  try {
    execSync("which ios_webkit_debug_proxy", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Direct WebKit Remote Inspector channel for iOS `WKWebView` (iOS 16.4+
 * `webView.isInspectable = true`) and macOS WKWebView — without Appium.
 *
 * Talks WebKit Inspector JSON-RPC (`Runtime.evaluate` with `returnByValue`)
 * over WebSocket via `ios_webkit_debug_proxy` or a simulator `webinspectord`
 * endpoint.
 */
export class WebKitInspectorChannel implements DomChannel {
  readonly kind = "webkit-inspector" as const;

  private readonly endpointUrl: string;
  private readonly explicitWsUrl?: string;
  private readonly udid?: string;
  private readonly bundleId?: string;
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
    this.endpointUrl = (options.endpointUrl ?? `http://127.0.0.1:${this.port}`).replace(/\/+$/, "");
    this.explicitWsUrl = options.webSocketUrl;
    this.udid = options.udid;
    this.bundleId = options.bundleId;
    this.autoStartProxy = options.autoStartProxy ?? false;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
  }

  isConnected(): boolean {
    return (
      (this.connected && this.ws !== null && this.ws.readyState === WS_OPEN) ||
      (this.nativeInspector?.isConnected() ?? false)
    );
  }

  private async ensureProxyIfNeeded(): Promise<void> {
    if (!this.autoStartProxy || this.proxyProcess || !this.udid) return;
    if (!isWebKitDebugProxyInstalled()) return;

    // Probe first — maybe a proxy is already running on this port
    try {
      const probe = await this.fetchFn(`${this.endpointUrl}/json`);
      if (probe.ok) return;
    } catch {
      // Not listening yet — spawn ios_webkit_debug_proxy
    }

    const proc = spawn("ios_webkit_debug_proxy", ["-c", `${this.udid}:${this.port}`, "-d"], {
      stdio: "ignore",
      detached: true,
    });
    proc.unref();
    this.proxyProcess = proc;

    // Wait briefly for proxy to bind
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        const res = await this.fetchFn(`${this.endpointUrl}/json`);
        if (res.ok) return;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  private async fetchTargets(): Promise<WebKitInspectorTarget[]> {
    for (const path of ["/json", "/json/list"]) {
      try {
        const res = await this.fetchFn(`${this.endpointUrl}${path}`);
        if (!res.ok) continue;
        const data = await res.json();
        const parsed = parseWebKitTargetListing(data);
        if (parsed.length > 0 || Array.isArray(data)) {
          return parsed;
        }
      } catch {
        // try next endpoint
      }
    }
    throw new Error(
      `WebKit Inspector unreachable at ${this.endpointUrl}. ` +
        `Ensure WKWebView.isInspectable = true (iOS 16.4+) and start ios_webkit_debug_proxy ` +
        `(or use spana-bridge for zero-protocol DOM access).`,
    );
  }

  async listTargets(): Promise<DomTargetInfo[]> {
    await this.ensureProxyIfNeeded();
    const targets = await this.fetchTargets();
    return targets.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      type: t.type,
    }));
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
        // Zero-dependency fallback: connect directly to Apple's simulator
        // `com.apple.webinspector` Unix socket when ios_webkit_debug_proxy is absent.
        const nativeSock = findSimulatorWebInspectorSocket(this.udid);
        if (!nativeSock) {
          throw proxyErr;
        }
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

  private async openSocket(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(wsUrl);
      this.ws = ws;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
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

      const onError = (err: unknown) => {
        const error = new Error(
          `WebKit Inspector WebSocket error: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      };

      const onClose = () => {
        this.connected = false;
        this.rejectAllPending(new Error("WebKit Inspector WebSocket closed"));
      };

      const onMessage = (event: unknown) => {
        const data = isRecord(event) ? event["data"] : undefined;
        const raw =
          typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
        let parsedRaw: unknown;
        try {
          parsedRaw = JSON.parse(raw);
        } catch {
          return;
        }
        if (!isRecord(parsedRaw)) return;
        const id = parsedRaw["id"];
        if (typeof id === "number") {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          const err = parsedRaw["error"];
          if (err) {
            const msg =
              isRecord(err) && typeof err["message"] === "string"
                ? err["message"]
                : JSON.stringify(err);
            entry.reject(new Error(`WebKit Inspector error: ${msg}`));
          } else {
            entry.resolve(parsedRaw["result"]);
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
    if (!this.isConnected()) {
      await this.connect();
    }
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
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = unknown>(
    script: string | ((...args: never[]) => T),
    ...args: unknown[]
  ): Promise<T> {
    return uncheckedCast<T>(await this.evaluateUnknown(script, ...args));
  }

  private async evaluateUnknown(
    script: string | ((...args: never[]) => unknown),
    ...args: unknown[]
  ): Promise<unknown> {
    const rawExpression = buildEvaluateExpression(script, args);
    const token = `__sp_${this.nextId}_${Date.now()}`;
    // Single-round-trip wrapper: synchronous values return directly via returnByValue: true;
    // only thenables (Promises) are parked on globalThis and awaited via Runtime.awaitPromise
    // because WebKit's Runtime.evaluate ignores awaitPromise.
    const wrappedExpression = `(() => {
      const __v = (${rawExpression});
      if (__v !== null && (typeof __v === "object" || typeof __v === "function") && typeof __v.then === "function") {
        const __bag = (globalThis.__spanaPendingPromises ||= Object.create(null));
        __bag[${JSON.stringify(token)}] = __v;
        return { __spanaAsync: true, token: ${JSON.stringify(token)} };
      }
      return { __spanaAsync: false, value: __v };
    })()`;

    const response = await this.sendCommand<{
      result?: { type?: string; value?: unknown; description?: string; objectId?: string };
      wasThrown?: boolean;
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression: wrappedExpression,
      returnByValue: true,
      includeCommandLineAPI: false,
    });

    const isSyntaxErr = (msg: string | undefined): boolean =>
      typeof msg === "string" && /\bSyntaxError\b/i.test(msg);

    const throwIfError = (resp: {
      result?: { description?: string };
      wasThrown?: boolean;
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }): string | null => {
      if (resp?.wasThrown) {
        return resp.result?.description ?? "Evaluation threw";
      }
      if (resp?.exceptionDetails) {
        return (
          resp.exceptionDetails.exception?.description ??
          resp.exceptionDetails.text ??
          "Evaluation threw"
        );
      }
      return null;
    };

    const initialErr = throwIfError(response);
    if (initialErr !== null) {
      // Program strings containing statements (e.g. `const x = 1; x + 2;`) are invalid inside `(...)`.
      // On a SyntaxError for a raw string script, retry once as-is so its completion value returns by value.
      // Never retry a function script's own SyntaxError.
      if (typeof script === "string" && isSyntaxErr(initialErr)) {
        const directResp = await this.sendCommand<{
          result?: { type?: string; value?: unknown; description?: string };
          wasThrown?: boolean;
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>("Runtime.evaluate", {
          expression: rawExpression,
          returnByValue: true,
          includeCommandLineAPI: false,
        });
        const directErr = throwIfError(directResp);
        if (directErr !== null) {
          throw new Error(`WebKit Inspector evaluate failed: ${directErr}`);
        }
        return directResp?.result?.value;
      }
      throw new Error(`WebKit Inspector evaluate failed: ${initialErr}`);
    }

    const envelope = response?.result?.value;
    if (isRecord(envelope) && "__spanaAsync" in envelope) {
      if (!envelope["__spanaAsync"]) {
        return envelope["value"];
      }

      // Await the parked Promise by reference via Runtime.awaitPromise
      const refResp = await this.sendCommand<{
        result?: { type?: string; objectId?: string; description?: string };
        wasThrown?: boolean;
      }>("Runtime.evaluate", {
        expression: `(() => { const __b = globalThis.__spanaPendingPromises; const __p = __b && __b[${JSON.stringify(token)}]; if (__b) delete __b[${JSON.stringify(token)}]; return __p; })()`,
        returnByValue: false,
        includeCommandLineAPI: false,
      });

      const promiseObjectId = refResp?.result?.objectId;
      if (!promiseObjectId) {
        throw new Error("WebKit Inspector evaluate failed: could not obtain Promise objectId");
      }

      try {
        const awaited = await this.sendCommand<{
          result?: { type?: string; value?: unknown; description?: string };
          wasThrown?: boolean;
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>("Runtime.awaitPromise", {
          promiseObjectId,
          returnByValue: true,
        });

        if (awaited?.wasThrown) {
          throw new Error(
            `WebKit Inspector evaluate failed: ${awaited.result?.description ?? "Promise rejected"}`,
          );
        }
        if (awaited?.exceptionDetails) {
          const detail =
            awaited.exceptionDetails.exception?.description ??
            awaited.exceptionDetails.text ??
            "Promise rejected";
          throw new Error(`WebKit Inspector evaluate failed: ${detail}`);
        }

        return awaited?.result?.value;
      } finally {
        await this.sendCommand("Runtime.releaseObject", { objectId: promiseObjectId }).catch(
          () => {},
        );
      }
    }

    return envelope;
  }

  async query(selector: Selector): Promise<DomElementMatch[]> {
    const result = await this.evaluate<DomElementMatch[]>(buildDomQueryScript(selector));
    return Array.isArray(result) ? result : [];
  }

  async tapDom(selector: Selector): Promise<boolean> {
    const result = await this.evaluate<boolean>(buildDomTapScript(selector));
    return result;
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
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.nativeInspector) {
      await this.nativeInspector.disconnect();
      this.nativeInspector = null;
    }
  }

  /**
   * Detach from the active WKWebView page while keeping the simulator
   * `webinspectord` Unix socket open across app relaunches.
   */
  detachPage(): void {
    this.nativeInspector?.detachPage();
  }

  /** Diagnostics about the simulator webinspectord socket and seen pages. */
  getSimulatorDiagnostics(): {
    socketPath: string | null;
    pages: Array<{ appId: string; pageId: number; url?: string }>;
  } {
    if (this.nativeInspector) {
      return this.nativeInspector.getDiagnostics();
    }
    return {
      socketPath: findSimulatorWebInspectorSocket(this.udid),
      pages: [],
    };
  }

  async disconnect(): Promise<void> {
    await this.disconnectSocketOnly();
    if (this.proxyProcess) {
      try {
        this.proxyProcess.kill();
      } catch {
        // already exited
      }
      this.proxyProcess = null;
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
