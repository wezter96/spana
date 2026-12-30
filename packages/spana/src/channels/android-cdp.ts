import { ifDefined } from "../core/compact.js";
import { execFileSync } from "node:child_process";
import { allocateFreePort, releasePort } from "../core/port-allocator.js";
import { findADB, adbShell, ADB_TIMEOUT_MS } from "../device/android.js";
import type { Selector } from "../schemas/selector.js";
import type { BrowserMockResponse, BrowserRouteMatcher } from "../drivers/raw-driver.js";
import { CdpDomChannel, type WebSocketFactory } from "./cdp-client.js";
import type { DomChannel, DomElementMatch, DomTargetInfo } from "./dom-channel.js";

export interface AndroidWebViewSocket {
  socketName: string; // e.g. "webview_devtools_remote_12345"
  pid?: number;
}

export interface AndroidWebViewCdpOptions {
  serial: string;
  packageName?: string | undefined;
  /** Optional explicit local TCP port to forward to */
  localPort?: number | undefined;
  /** Optional explicit abstract socket name (skips /proc/net/unix discovery) */
  socketName?: string;
  timeoutMs?: number;
  /** Injectable command runner for tests */
  runAdb?: (args: string) => string;
  fetchFn?: typeof fetch;
  createWebSocket?: WebSocketFactory;
}

/**
 * Parse `/proc/net/unix` output from an Android device and extract all
 * `webview_devtools_remote_*` abstract Unix domain sockets.
 */
export function parseAndroidWebViewSockets(procNetUnixOutput: string): AndroidWebViewSocket[] {
  const seen = new Set<string>();
  const sockets: AndroidWebViewSocket[] = [];

  for (const line of procNetUnixOutput.split("\n")) {
    const match = line.match(/@(webview_devtools_remote(?:_(\d+))?|chrome_devtools_remote)\b/);
    const socketName = match?.[1];
    if (!socketName) continue;
    if (seen.has(socketName)) continue;
    seen.add(socketName);
    const pid = match[2] ? Number.parseInt(match[2], 10) : undefined;
    if (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 1 || pid > 4_194_304)) {
      continue;
    }
    sockets.push({ socketName, ...ifDefined(pid, (value) => ({ pid: value })) });
  }

  return sockets;
}

/**
 * Select the best WebView DevTools socket for a given package PID list.
 *
 * When `strictPackageMatch` is true (used when `packageName` is known), only
 * sockets belonging to one of `packagePids` are returned — preventing a
 * relaunched app from accidentally attaching to Chrome's Custom Tab socket.
 */
export function selectAndroidWebViewSocket(
  sockets: AndroidWebViewSocket[],
  packagePids: number[] = [],
  strictPackageMatch = false,
): AndroidWebViewSocket | undefined {
  if (sockets.length === 0) return undefined;
  if (packagePids.length > 0) {
    const pidSet = new Set(packagePids);
    const exact = sockets.find((s) => s.pid !== undefined && pidSet.has(s.pid));
    if (exact) return exact;
  }
  if (strictPackageMatch) {
    return undefined;
  }
  return sockets.find((s) => s.socketName.startsWith("webview_devtools_remote")) ?? sockets[0];
}

export function discoverAndroidWebViewSockets(
  serial: string,
  runAdb?: (args: string) => string,
): AndroidWebViewSocket[] {
  const output = runAdb
    ? runAdb(`-s ${serial} shell cat /proc/net/unix`)
    : adbShell(serial, "cat /proc/net/unix");
  return parseAndroidWebViewSockets(output);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function resolveAndroidPackagePids(
  serial: string,
  packageName: string,
  runAdb?: (args: string) => string,
): number[] {
  if (!packageName) return [];
  let output = "";
  try {
    output = runAdb
      ? runAdb(`-s ${serial} shell pidof ${shellQuote(packageName)}`)
      : adbShell(serial, `pidof ${shellQuote(packageName)}`);
  } catch {
    output = "";
  }
  const trimmed = output.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/\s+/)
    .filter((token) => /^\d+$/.test(token))
    .map((token) => Number(token))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
}

/**
 * Direct Android System WebView CDP channel without Appium.
 *
 * Requires `WebView.setWebContentsDebuggingEnabled(true)` (Capacitor's
 * `webContentsDebuggingEnabled: true`). Discovers `webview_devtools_remote_<pid>`,
 * forwards it via `adb forward tcp:<port> localabstract:<socket>`, and speaks
 * CDP directly over WebSocket.
 */
export class AndroidWebViewCdpChannel implements DomChannel {
  readonly kind = "cdp" as const;

  private readonly options: AndroidWebViewCdpOptions;
  private forwardedPort: number | null = null;
  private allocatedByUs = false;
  private activeSocketName: string | null = null;
  private cdp: CdpDomChannel | null = null;
  private readonly routes: Array<{
    matches: (url: string) => boolean;
    response?: {
      responseCode: number;
      responseHeaders: Array<{ name: string; value: string }>;
      body: string;
    };
  }> = [];
  private enableInterception: Promise<unknown> | undefined;

  constructor(options: AndroidWebViewCdpOptions) {
    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)
    ) {
      throw new RangeError("Android WebView CDP timeoutMs must be a finite non-negative number");
    }
    if (
      options.localPort !== undefined &&
      (!Number.isInteger(options.localPort) || options.localPort < 1 || options.localPort > 65_535)
    ) {
      throw new RangeError("Android WebView CDP localPort must be an integer between 1 and 65535");
    }
    this.options = options;
  }

  private execAdb(args: string[]): string {
    if (this.options.runAdb) {
      return this.options.runAdb(args.join(" "));
    }
    const adb = findADB();
    if (!adb) {
      throw new Error("adb not found on PATH or ANDROID_HOME");
    }
    return execFileSync(adb, args, { encoding: "utf-8", timeout: ADB_TIMEOUT_MS });
  }

  isConnected(): boolean {
    return this.cdp?.isConnected() ?? false;
  }

  get socketName(): string | null {
    return this.activeSocketName;
  }

  get localPort(): number | null {
    return this.forwardedPort;
  }

  private async pollForWebViewSocket(
    deadline: number,
    hasPackage: boolean,
  ): Promise<AndroidWebViewSocket | undefined> {
    const sockets = discoverAndroidWebViewSockets(this.options.serial, this.options.runAdb);
    const pids = this.options.packageName
      ? resolveAndroidPackagePids(
          this.options.serial,
          this.options.packageName,
          this.options.runAdb,
        )
      : [];
    const chosen = selectAndroidWebViewSocket(sockets, pids, hasPackage);
    if (chosen || Date.now() >= deadline) return chosen;
    await new Promise((r) => setTimeout(r, 150));
    return this.pollForWebViewSocket(deadline, hasPackage);
  }

  private async resolveTargetSocketName(): Promise<string> {
    if (this.options.socketName) return this.options.socketName;
    const hasPackage = Boolean(this.options.packageName);
    // When a packageName is known, poll up to 5s for the app's own
    // `webview_devtools_remote_<pid>` socket (it typically appears ~0.9s after
    // launch) rather than falling back to Chrome's socket.
    const pollBudgetMs = hasPackage ? Math.min(this.options.timeoutMs ?? 5000, 5000) : 0;
    const chosen = await this.pollForWebViewSocket(Date.now() + pollBudgetMs, hasPackage);
    if (!chosen) {
      const pkgNote = this.options.packageName ? ` for package ${this.options.packageName}` : "";
      throw new Error(
        `No debuggable Android WebView socket found${pkgNote} on ${this.options.serial}. ` +
          `Enable WebView.setWebContentsDebuggingEnabled(true) (Capacitor: webContentsDebuggingEnabled: true) ` +
          `or use spana-bridge.`,
      );
    }
    return chosen.socketName;
  }

  private attachFetchInterceptor(cdp: CdpDomChannel): void {
    cdp.onEvent("Fetch.requestPaused", (params, sessionId) => {
      const requestId = params.requestId;
      if (typeof requestId !== "string") return;
      const route = this.routes.findLast((candidate) =>
        candidate.matches(params.request?.url ?? ""),
      );
      const resume = () => cdp.sendCommand("Fetch.continueRequest", { requestId }, sessionId);
      const operation = route
        ? route.response
          ? cdp.sendCommand("Fetch.fulfillRequest", { requestId, ...route.response }, sessionId)
          : cdp.sendCommand(
              "Fetch.failRequest",
              { requestId, errorReason: "BlockedByClient" },
              sessionId,
            )
        : resume();
      void operation.catch(() => (route ? resume().catch(() => {}) : undefined));
    });
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;

    const socketName = await this.resolveTargetSocketName();
    const port = this.options.localPort ?? (await allocateFreePort(9222));
    this.allocatedByUs = this.options.localPort === undefined;
    this.forwardedPort = port;
    this.activeSocketName = socketName;

    try {
      this.execAdb([
        "-s",
        this.options.serial,
        "forward",
        `tcp:${port}`,
        `localabstract:${socketName}`,
      ]);
      const cdp = new CdpDomChannel({
        endpointUrl: `http://127.0.0.1:${port}`,
        timeoutMs: this.options.timeoutMs,
        fetchFn: this.options.fetchFn,
        createWebSocket: this.options.createWebSocket,
      });
      this.cdp = cdp;
      this.attachFetchInterceptor(cdp);
      await cdp.connect();
      if (this.routes.length) await this.ensureInterception();
    } catch (error) {
      await this.disconnect();
      throw error;
    }
  }

  private async requireCdp(connectIfDisconnected = true): Promise<CdpDomChannel> {
    if (connectIfDisconnected ? !this.isConnected() : !this.cdp) {
      await this.connect();
    }
    if (!this.cdp) {
      throw new Error("Android WebView CDP channel is not initialized.");
    }
    return this.cdp;
  }

  async evaluate<T = unknown, Args extends readonly unknown[] = readonly unknown[]>(
    script: string | ((...args: Args) => T),
    ...args: Args
  ): Promise<T> {
    const cdp = await this.requireCdp();
    return cdp.evaluate<T>(script, ...args);
  }

  async query(selector: Selector): Promise<DomElementMatch[]> {
    const cdp = await this.requireCdp();
    return cdp.query(selector);
  }

  async tapDom(selector: Selector): Promise<boolean> {
    const cdp = await this.requireCdp();
    return cdp.tapDom(selector);
  }

  async scrollIntoView(selector: Selector): Promise<DomElementMatch | null> {
    const cdp = await this.requireCdp();
    return cdp.scrollIntoView(selector);
  }

  async listTargets(): Promise<DomTargetInfo[]> {
    const cdp = await this.requireCdp(false);
    return cdp.listTargets();
  }

  async selectTarget(targetId: string): Promise<void> {
    const cdp = await this.requireCdp(false);
    await cdp.selectTarget(targetId);
    this.enableInterception = undefined;
    if (this.routes.length) await this.ensureInterception();
  }

  private async ensureInterception(): Promise<void> {
    const cdp = await this.requireCdp(false);
    this.enableInterception ??= cdp.sendCommand("Fetch.enable", {
      patterns: [{ urlPattern: "*" }],
    });
    try {
      await this.enableInterception;
    } catch (error) {
      this.enableInterception = undefined;
      throw error;
    }
  }

  private async addRoute(
    matcher: BrowserRouteMatcher,
    response?: AndroidWebViewCdpChannel["routes"][number]["response"],
  ): Promise<void> {
    if (!this.isConnected()) await this.connect();
    await this.ensureInterception();
    if (typeof matcher === "string") {
      if (matcher.includes("*")) {
        const regex = new RegExp(
          matcher
            .split(/(\*\*|\*)/)
            .map((part) => {
              switch (part) {
                case "**":
                  return ".*";
                case "*":
                  return "[^/]*";
                default:
                  return part.replaceAll(/[.+?^${}()|[\]\\]/g, "\\$&");
              }
            })
            .join(""),
        );
        this.routes.push({
          matches: (url) => regex.test(url),
          ...ifDefined(response, (value) => ({ response: value })),
        });
      } else {
        this.routes.push({
          matches: (url) => url.includes(matcher),
          ...ifDefined(response, (value) => ({ response: value })),
        });
      }
      return;
    }
    const regex = new RegExp(matcher.source, matcher.flags);
    this.routes.push({
      matches: (url) => {
        regex.lastIndex = 0;
        return regex.test(url);
      },
      ...ifDefined(response, (value) => ({ response: value })),
    });
  }

  async mockNetwork(matcher: BrowserRouteMatcher, response: BrowserMockResponse): Promise<void> {
    const bodyForms =
      Number(response.body !== undefined) +
      Number(response.bodyBase64 !== undefined) +
      Number(response.json !== undefined);
    if (bodyForms > 1) {
      throw new Error("mockNetwork() response cannot include multiple body forms.");
    }
    const headers = { ...response.headers };
    const type =
      response.contentType ?? (response.json === undefined ? undefined : "application/json");
    if (type && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["content-type"] = type;
    }
    await this.addRoute(matcher, {
      responseCode: response.status ?? 200,
      responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
      body:
        response.bodyBase64 ??
        Buffer.from(
          response.json !== undefined ? JSON.stringify(response.json) : (response.body ?? ""),
        ).toString("base64"),
    });
  }

  async blockNetwork(matcher: BrowserRouteMatcher): Promise<void> {
    await this.addRoute(matcher);
  }

  async clearNetworkMocks(): Promise<void> {
    this.routes.length = 0;
    if (this.enableInterception && this.isConnected()) {
      await this.enableInterception;
      if (this.cdp) {
        await this.cdp.sendCommand("Fetch.disable");
      }
      this.enableInterception = undefined;
    }
  }

  async reload(): Promise<void> {
    const cdp = await this.requireCdp();
    await cdp.reload();
  }

  async disconnect(): Promise<void> {
    this.enableInterception = undefined;
    if (this.cdp) {
      await this.cdp.disconnect();
      this.cdp = null;
    }
    if (this.forwardedPort !== null) {
      const port = this.forwardedPort;
      this.forwardedPort = null;
      try {
        this.execAdb(["-s", this.options.serial, "forward", "--remove", `tcp:${port}`]);
      } catch {
        // best-effort forward cleanup
      }
      if (this.allocatedByUs) {
        releasePort(port);
        this.allocatedByUs = false;
      }
    }
    this.activeSocketName = null;
  }
}

export function createAndroidWebViewCdpChannel(
  options: AndroidWebViewCdpOptions,
): AndroidWebViewCdpChannel {
  return new AndroidWebViewCdpChannel(options);
}
