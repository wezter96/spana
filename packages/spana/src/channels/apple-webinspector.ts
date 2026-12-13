import { Predicate } from "effect";
import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { isBinaryPlist, parseBinaryPlist } from "./bplist.js";
import { asOptString, isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

/**
 * Zero-dependency Apple WebInspector RPC framing over Unix domain sockets
 * (iOS Simulator `com.apple.webinspector` / CoreSimulator tmp sockets).
 *
 * Apple's `webinspectord` exchanges length-prefixed XML or binary (`bplist00`)
 * plist envelopes:
 *   - 4-byte big-endian uint32 byte length
 *   - XML or binary plist payload containing `__selector` + `__argument` dictionary
 *
 * Supports both legacy direct-page RPC and modern WebKit's `PID:<n>` app IDs
 * + `Target.sendMessageToTarget` / `Target.dispatchMessageFromTarget` protocol.
 *
 * This lets Spana evaluate JS and query WKWebView DOMs on iOS Simulators even
 * when `ios_webkit_debug_proxy` is not installed.
 */

export interface WebInspectorListingPage {
  appId: string;
  pageId: number;
  title?: string;
  url?: string;
  type?: string;
}

export interface WebInspectorConnectedApp {
  appId: string;
  bundleId?: string;
  name?: string;
  isProxy?: boolean;
}

export type PlistValue =
  | string
  | number
  | boolean
  | Buffer
  | Uint8Array
  | readonly PlistValue[]
  | PlistDict
  | null
  | undefined;

export interface PlistDict {
  readonly [key: string]: PlistValue;
}

export interface WebInspectorJsonRpcMessage {
  id?: number;
  method?: string;
  params?: {
    targetId?: string;
    message?: string;
    targetInfo?: {
      targetId?: string;
      type?: string;
    };
  };
  result?: unknown;
  error?: unknown;
}

export interface WebInspectorRpcMessage {
  selector: string;
  args: PlistDict;
}

export interface ParsedWebInspectorFrame {
  selector: string | null;
  appId?: string;
  bundleId?: string;
  connectedApps?: WebInspectorConnectedApp[];
  messageDataJson?: WebInspectorJsonRpcMessage;
  pages?: WebInspectorListingPage[];
}

function parseJsonRpcMessage(value: unknown): WebInspectorJsonRpcMessage | undefined {
  if (!isRecord(value)) return undefined;
  const msg: WebInspectorJsonRpcMessage = {};
  if (typeof value["id"] === "number") msg.id = value["id"];
  if (typeof value["method"] === "string") msg.method = value["method"];
  const rawParams = value["params"];
  if (isRecord(rawParams)) {
    const params: NonNullable<WebInspectorJsonRpcMessage["params"]> = {};
    const targetId = asOptString(rawParams["targetId"]);
    if (targetId !== undefined) params.targetId = targetId;
    const message = asOptString(rawParams["message"]);
    if (message !== undefined) params.message = message;
    const rawInfo = rawParams["targetInfo"];
    if (isRecord(rawInfo)) {
      params.targetInfo = {
        targetId: asOptString(rawInfo["targetId"]),
        type: asOptString(rawInfo["type"]),
      };
    }
    msg.params = params;
  }
  if ("result" in value) msg.result = value["result"];
  if ("error" in value) msg.error = value["error"];
  return msg;
}

function formatRpcError(err: unknown): string {
  if (isRecord(err) && typeof err["message"] === "string") {
    return err["message"];
  }
  return JSON.stringify(err);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function encodePlistValue(value: unknown): string {
  if (typeof value === "string") {
    return `<string>${escapeXml(value)}</string>`;
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? `<integer>${value}</integer>` : `<real>${value}</real>`;
  }
  if (typeof value === "boolean") {
    return value ? "<true/>" : "<false/>";
  }
  if (Buffer.isBuffer(value) || Predicate.isUint8Array(value)) {
    return `<data>${Buffer.from(value).toString("base64")}</data>`;
  }
  if (Array.isArray(value)) {
    return `<array>${value.map(encodePlistValue).join("")}</array>`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .map(([k, v]) => `<key>${escapeXml(k)}</key>${encodePlistValue(v)}`)
      .join("");
    return `<dict>${entries}</dict>`;
  }
  return "<string></string>";
}

/** Encode an Apple WebInspector RPC message into a 4-byte length-prefixed XML plist frame. */
export function encodeWebInspectorPacket(selector: string, args: PlistDict): Buffer {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "<key>__selector</key>",
    `<string>${escapeXml(selector)}</string>`,
    "<key>__argument</key>",
    encodePlistValue(args),
    "</dict>",
    "</plist>",
  ].join("");

  const payload = Buffer.from(xml, "utf-8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/**
 * Decode complete 4-byte length-prefixed raw payload buffers from a streaming byte buffer.
 * Preserves binary plist payloads without corrupting them via UTF-8 decoding.
 */
export function decodeWebInspectorRawFrames(buffer: Buffer): {
  frames: Buffer[];
  remaining: Buffer;
} {
  const frames: Buffer[] = [];
  let offset = 0;

  while (buffer.length - offset >= 4) {
    const len = buffer.readUInt32BE(offset);
    if (buffer.length - offset < 4 + len) break;
    frames.push(Buffer.from(buffer.subarray(offset + 4, offset + 4 + len)));
    offset += 4 + len;
  }

  return {
    frames,
    remaining: buffer.subarray(offset),
  };
}

/**
 * Decode complete 4-byte length-prefixed frames from a streaming byte buffer.
 * Returns decoded UTF-8 XML strings plus any trailing incomplete bytes.
 */
export function decodeWebInspectorFrames(buffer: Buffer): {
  frames: string[];
  remaining: Buffer;
} {
  const { frames: rawFrames, remaining } = decodeWebInspectorRawFrames(buffer);
  return {
    frames: rawFrames.map((f) => f.toString("utf-8")),
    remaining,
  };
}

function parseConnectedAppEntry(
  fallbackAppId: string | undefined,
  raw: unknown,
): WebInspectorConnectedApp | null {
  if (!isRecord(raw)) return null;
  const obj = raw;
  const appId =
    typeof obj["WIRApplicationIdentifierKey"] === "string"
      ? obj["WIRApplicationIdentifierKey"]
      : fallbackAppId;
  if (!appId) return null;
  return {
    appId,
    bundleId:
      typeof obj["WIRApplicationBundleIdentifierKey"] === "string"
        ? obj["WIRApplicationBundleIdentifierKey"]
        : undefined,
    name:
      typeof obj["WIRApplicationNameKey"] === "string" ? obj["WIRApplicationNameKey"] : undefined,
    isProxy:
      typeof obj["WIRIsApplicationProxyKey"] === "boolean"
        ? obj["WIRIsApplicationProxyKey"]
        : undefined,
  };
}

/**
 * Extract fields from a decoded binary plist dictionary (`__selector` + `__argument`).
 */
export function parseWebInspectorBinaryFrame(raw: Buffer | Uint8Array): ParsedWebInspectorFrame {
  const decoded = parseBinaryPlist(raw);
  if (!isRecord(decoded)) {
    return { selector: null };
  }
  const root = decoded;
  const selector = typeof root["__selector"] === "string" ? root["__selector"] : null;
  const arg = isRecord(root["__argument"]) ? root["__argument"] : {};

  const appId =
    typeof arg["WIRApplicationIdentifierKey"] === "string"
      ? arg["WIRApplicationIdentifierKey"]
      : undefined;
  const bundleId =
    typeof arg["WIRApplicationBundleIdentifierKey"] === "string"
      ? arg["WIRApplicationBundleIdentifierKey"]
      : undefined;

  let connectedApps: WebInspectorConnectedApp[] | undefined;
  const appDict = arg["WIRApplicationDictionaryKey"];
  if (selector === "_rpc_reportConnectedApplicationList:" && isRecord(appDict)) {
    connectedApps = [];
    for (const [key, val] of Object.entries(appDict)) {
      const entry = parseConnectedAppEntry(key, val);
      if (entry) connectedApps.push(entry);
    }
  } else if (selector === "_rpc_applicationConnected:" || selector === "_rpc_applicationUpdated:") {
    const entry = parseConnectedAppEntry(appId, arg);
    if (entry) connectedApps = [entry];
  }

  let messageDataJson: WebInspectorJsonRpcMessage | undefined;
  const msgData = arg["WIRMessageDataKey"];
  if (Buffer.isBuffer(msgData) || Predicate.isUint8Array(msgData)) {
    try {
      const parsedMsg: unknown = JSON.parse(Buffer.from(msgData).toString("utf-8"));
      messageDataJson = parseJsonRpcMessage(parsedMsg);
    } catch {
      // malformed JSON inside data block
    }
  } else if (typeof msgData === "string") {
    try {
      const parsedMsg: unknown = JSON.parse(msgData);
      messageDataJson = parseJsonRpcMessage(parsedMsg);
    } catch {
      // malformed JSON
    }
  }

  let pages: WebInspectorListingPage[] | undefined;
  if (selector === "_rpc_applicationSentListing:" && appId) {
    pages = [];
    const listing = arg["WIRListingKey"];
    if (isRecord(listing)) {
      for (const value of Object.values(listing)) {
        if (!isRecord(value)) continue;
        const pageObj = value;
        const pageId = pageObj["WIRPageIdentifierKey"];
        if (typeof pageId !== "number") continue;
        pages.push({
          appId,
          pageId,
          url: typeof pageObj["WIRURLKey"] === "string" ? pageObj["WIRURLKey"] : undefined,
          title: typeof pageObj["WIRTitleKey"] === "string" ? pageObj["WIRTitleKey"] : undefined,
          type:
            typeof pageObj["WIRTypeKey"] === "string" ? pageObj["WIRTypeKey"] : "WIRTypeWebPage",
        });
      }
    }
  }

  return { selector, appId, bundleId, connectedApps, messageDataJson, pages };
}

/**
 * Extract the `__selector` and key fields (`WIRApplicationIdentifierKey`,
 * `WIRMessageDataKey`, `WIRListingKey`) from a decoded XML plist frame.
 */
export function parseWebInspectorXmlFrame(xml: string): ParsedWebInspectorFrame {
  const selectorMatch = xml.match(/<key>__selector<\/key>\s*<string>([^<]+)<\/string>/);
  const selector = selectorMatch?.[1] ?? null;

  const appIdMatch = xml.match(
    /<key>WIRApplicationIdentifierKey<\/key>\s*<string>([^<]+)<\/string>/,
  );
  const appId = appIdMatch?.[1];

  const bundleIdMatch = xml.match(
    /<key>WIRApplicationBundleIdentifierKey<\/key>\s*<string>([^<]+)<\/string>/,
  );
  const bundleId = bundleIdMatch?.[1];

  let connectedApps: WebInspectorConnectedApp[] | undefined;
  if (selector === "_rpc_reportConnectedApplicationList:") {
    connectedApps = [];
    const appIds = [
      ...xml.matchAll(/<key>WIRApplicationIdentifierKey<\/key>\s*<string>([^<]+)<\/string>/g),
    ];
    const bundleIds = [
      ...xml.matchAll(/<key>WIRApplicationBundleIdentifierKey<\/key>\s*<string>([^<]*)<\/string>/g),
    ];
    for (let i = 0; i < appIds.length; i++) {
      const matchedAppId = appIds[i]?.[1];
      if (!matchedAppId) continue;
      connectedApps.push({
        appId: matchedAppId,
        bundleId: bundleIds[i]?.[1] || undefined,
      });
    }
  } else if (
    (selector === "_rpc_applicationConnected:" || selector === "_rpc_applicationUpdated:") &&
    appId
  ) {
    connectedApps = [{ appId, bundleId }];
  }

  let messageDataJson: WebInspectorJsonRpcMessage | undefined;
  const dataMatch = xml.match(/<key>WIRMessageDataKey<\/key>\s*<data>([\s\S]*?)<\/data>/);
  if (dataMatch?.[1]) {
    try {
      const decoded = Buffer.from(dataMatch[1].replaceAll(/\s+/g, ""), "base64").toString("utf-8");
      const parsedMsg: unknown = JSON.parse(decoded);
      messageDataJson = parseJsonRpcMessage(parsedMsg);
    } catch {
      // malformed JSON inside data block
    }
  }

  let pages: WebInspectorListingPage[] | undefined;
  if (selector === "_rpc_applicationSentListing:" && appId) {
    pages = [];
    const pageIdMatches = [
      ...xml.matchAll(/<key>WIRPageIdentifierKey<\/key>\s*<integer>(\d+)<\/integer>/g),
    ];
    const urlMatches = [...xml.matchAll(/<key>WIRURLKey<\/key>\s*<string>([^<]*)<\/string>/g)];
    const titleMatches = [...xml.matchAll(/<key>WIRTitleKey<\/key>\s*<string>([^<]*)<\/string>/g)];
    for (let i = 0; i < pageIdMatches.length; i++) {
      const rawPageId = pageIdMatches[i]?.[1];
      if (!rawPageId) continue;
      pages.push({
        appId,
        pageId: Number.parseInt(rawPageId, 10),
        url: urlMatches[i]?.[1],
        title: titleMatches[i]?.[1],
        type: "WIRTypeWebPage",
      });
    }
  }

  return { selector, appId, bundleId, connectedApps, messageDataJson, pages };
}

/** Parse either a binary (`bplist00`) or XML Apple WebInspector frame. */
export function parseWebInspectorFrame(frame: Buffer | string): ParsedWebInspectorFrame {
  if (Buffer.isBuffer(frame) && isBinaryPlist(frame)) {
    return parseWebInspectorBinaryFrame(frame);
  }
  const xml = Buffer.isBuffer(frame) ? frame.toString("utf-8") : frame;
  return parseWebInspectorXmlFrame(xml);
}

/**
 * Parse `ps -axo pid=,args=` output to find the `launchd_sim` PID belonging to
 * a booted iOS simulator (matching `udid` when provided).
 */
export function parseLaunchdSimPid(psOutput: string, udid?: string): number | null {
  let fallbackPid: number | null = null;
  for (const rawLine of psOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line || !line.includes("launchd_sim")) continue;
    const match = line.match(/^(\d+)\s+(.+)$/);
    const rawPid = match?.[1];
    const args = match?.[2];
    if (!rawPid || !args) continue;
    const pid = Number.parseInt(rawPid, 10);
    if (!Number.isFinite(pid)) continue;
    if (udid && args.includes(udid)) {
      return pid;
    }
    if (fallbackPid === null) {
      fallbackPid = pid;
    }
  }
  return udid ? null : fallbackPid;
}

/**
 * Parse `lsof -a -U -p <pid> -Fn` output to extract the simulator's
 * `com.apple.webinspectord_sim.socket` Unix domain socket path.
 */
export function parseWebInspectorSocketFromLsof(lsofOutput: string): string | null {
  let fallback: string | null = null;
  for (const rawLine of lsofOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("n/")) continue;
    const path = line.slice(1);
    if (path.includes("com.apple.webinspectord_sim.socket")) {
      return path;
    }
    if (fallback === null && path.includes("webinspector")) {
      fallback = path;
    }
  }
  return fallback;
}

/**
 * Discover a running iOS Simulator's `com.apple.webinspector` Unix domain
 * socket path (no external binaries required).
 */
export function findSimulatorWebInspectorSocket(udid?: string): string | null {
  if (process.env["SIMULATOR_WEBINSPECTOR_SOCKET"]) {
    const envSock = process.env["SIMULATOR_WEBINSPECTOR_SOCKET"];
    if (existsSync(envSock)) return envSock;
  }

  // Ask launchctl for CoreSimulator webinspector socket path
  try {
    const out = execSync("launchctl getenv SIMULATOR_WEBINSPECTOR_SOCKET 2>/dev/null || true", {
      encoding: "utf-8",
      timeout: 2000,
    }).trim();
    if (out && existsSync(out)) return out;
  } catch {
    // ignore
  }

  // Check CoreSimulator device tmp directory
  if (udid && process.env["HOME"]) {
    const tmpDir = join(
      process.env["HOME"],
      "Library/Developer/CoreSimulator/Devices",
      udid,
      "data/tmp",
    );
    if (existsSync(tmpDir)) {
      try {
        const entry = readdirSync(tmpDir).find((f) => f.includes("webinspector"));
        if (entry) return join(tmpDir, entry);
      } catch {
        // ignore
      }
    }
  }

  // Modern Xcode (Xcode 16+/26+/27+): each booted simulator's `launchd_sim`
  // (whose argv names the device's CoreSimulator data directory) listens on
  // `/private/var/tmp/com.apple.launchd.<rand>/com.apple.webinspectord_sim.socket`.
  try {
    const psOut = execFileSync("ps", ["-axo", "pid=,args="], {
      encoding: "utf-8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const launchdPid = parseLaunchdSimPid(psOut, udid);
    if (launchdPid !== null) {
      const lsofOut = execFileSync("lsof", ["-a", "-U", "-p", String(launchdPid), "-Fn"], {
        encoding: "utf-8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const sockPath = parseWebInspectorSocketFromLsof(lsofOut);
      if (sockPath && existsSync(sockPath)) {
        return sockPath;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

export interface AppleWebInspectorClientOptions {
  socketPath: string;
  bundleId?: string;
  timeoutMs?: number;
  /** How long (ms) to wait after `_rpc_forwardSocketSetup:` for a WebKit `Target.targetCreated` event. Default: 120. */
  targetAttachWaitMs?: number;
  /** Injectable socket connector for unit tests */
  connectSocket?: (socketPath: string) => Socket;
}

/**
 * Direct Apple `webinspectord` Unix-socket client implementing the
 * `_rpc_reportIdentifier:` → `_rpc_forwardSocketSetup:` → `_rpc_forwardSocketData:`
 * JSON-RPC flow without `ios_webkit_debug_proxy` or Appium.
 */
export class AppleWebInspectorClient {
  private readonly socketPath: string;
  private readonly bundleId?: string;
  private readonly timeoutMs: number;
  private readonly targetAttachWaitMs: number;
  private readonly connectSocket: (path: string) => Socket;

  private readonly connectionId = randomUUID().toUpperCase();
  private readonly senderKey = randomUUID().toUpperCase();
  private socket: Socket | null = null;
  private readBuffer: Buffer = Buffer.alloc(0);
  private connected = false;
  private nextRpcId = 1;
  private pagesByAppId = new Map<string, WebInspectorListingPage[]>();
  private appIdByBundleId = new Map<string, string>();
  private bundleIdByAppId = new Map<string, string>();
  private activePage: WebInspectorListingPage | null = null;
  private activeTargetId: string | null = null;
  private outerToInnerRpc = new Map<number, number>();
  private pendingRpc = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private listingWaiters: Array<(pages: WebInspectorListingPage[]) => void> = [];
  private targetWaiters: Array<(targetId: string) => void> = [];

  constructor(options: AppleWebInspectorClientOptions) {
    this.socketPath = options.socketPath;
    this.bundleId = options.bundleId;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.targetAttachWaitMs = options.targetAttachWaitMs ?? 120;
    this.connectSocket = options.connectSocket ?? ((p) => createConnection(p));
  }

  isConnected(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  private hasActiveTarget(): boolean {
    return this.activeTargetId !== null;
  }

  private requireSocket(): Socket {
    if (!this.socket || this.socket.destroyed) {
      throw new Error(`Apple webinspectord socket is not connected (${this.socketPath})`);
    }
    return this.socket;
  }

  /** Diagnostics snapshot for actionable error messages on simulators. */
  getDiagnostics(): { socketPath: string; pages: WebInspectorListingPage[] } {
    return {
      socketPath: this.socketPath,
      pages: this.getAllKnownPages(),
    };
  }

  private getAllKnownPages(): WebInspectorListingPage[] {
    const all: WebInspectorListingPage[] = [];
    for (const list of this.pagesByAppId.values()) {
      all.push(...list);
    }
    return all;
  }

  private resolveTargetAppId(): string | undefined {
    if (!this.bundleId) return undefined;
    return this.appIdByBundleId.get(this.bundleId) ?? this.bundleId;
  }

  private getMatchingPages(): WebInspectorListingPage[] {
    if (!this.bundleId) {
      return this.getAllKnownPages();
    }
    const mapped = this.appIdByBundleId.get(this.bundleId);
    if (mapped) {
      return this.pagesByAppId.get(mapped) ?? [];
    }
    // Legacy protocol where appId IS the bundleId
    const direct = this.pagesByAppId.get(this.bundleId);
    if (direct && direct.length > 0) {
      return direct;
    }
    return [];
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;

    await new Promise<void>((resolve, reject) => {
      const sock = this.connectSocket(this.socketPath);
      this.socket = sock;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(new Error(`Apple webinspectord socket connect timed out (${this.socketPath})`));
      }, this.timeoutMs);

      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connected = true;
        // Announce our inspector connection identifier
        sock.write(
          encodeWebInspectorPacket("_rpc_reportIdentifier:", {
            WIRConnectionIdentifierKey: this.connectionId,
          }),
        );
        resolve();
      });

      sock.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      sock.on("data", (chunk: Buffer) => {
        this.readBuffer = Buffer.concat([this.readBuffer, chunk]);
        const { frames, remaining } = decodeWebInspectorRawFrames(this.readBuffer);
        this.readBuffer = remaining;
        for (const frame of frames) {
          this.handleFrame(frame);
        }
      });

      sock.on("close", () => {
        this.connected = false;
        this.activePage = null;
        this.activeTargetId = null;
        this.rejectAllPending(new Error("Apple webinspectord socket closed"));
      });
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [, p] of this.pendingRpc) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pendingRpc.clear();
    this.outerToInnerRpc.clear();
  }

  private resolvePendingRpc(msg: WebInspectorJsonRpcMessage): void {
    const id = msg.id;
    if (typeof id !== "number") return;
    const entry = this.pendingRpc.get(id);
    if (!entry) {
      // Check if an outer Target.sendMessageToTarget call itself failed
      const innerId = this.outerToInnerRpc.get(id);
      if (innerId !== undefined) {
        this.outerToInnerRpc.delete(id);
        if (msg.error) {
          const innerEntry = this.pendingRpc.get(innerId);
          if (innerEntry) {
            this.pendingRpc.delete(innerId);
            clearTimeout(innerEntry.timer);
            innerEntry.reject(new Error(formatRpcError(msg.error)));
          }
        }
      }
      return;
    }
    this.pendingRpc.delete(id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(formatRpcError(msg.error)));
    } else {
      entry.resolve(msg.result);
    }
  }

  private handleFrame(raw: Buffer): void {
    let parsed: ParsedWebInspectorFrame;
    try {
      parsed = parseWebInspectorFrame(raw);
    } catch {
      return;
    }

    // Track PID:<n> <-> bundleId mappings
    if (parsed.connectedApps && parsed.connectedApps.length > 0) {
      for (const app of parsed.connectedApps) {
        if (app.bundleId) {
          this.appIdByBundleId.set(app.bundleId, app.appId);
          this.bundleIdByAppId.set(app.appId, app.bundleId);
          // If this is our target app and someone is waiting for its listing, request it now
          if (
            this.bundleId &&
            app.bundleId === this.bundleId &&
            this.listingWaiters.length > 0 &&
            this.isConnected() &&
            this.socket
          ) {
            this.socket.write(
              encodeWebInspectorPacket("_rpc_forwardGetListing:", {
                WIRConnectionIdentifierKey: this.connectionId,
                WIRApplicationIdentifierKey: app.appId,
              }),
            );
          }
        }
      }
      return;
    }

    // Handle app termination / disconnect without closing the webinspectord socket
    if (parsed.selector === "_rpc_applicationDisconnected:" && parsed.appId) {
      const disconnectedAppId = parsed.appId;
      const prevBundle = this.bundleIdByAppId.get(disconnectedAppId);
      if (prevBundle && this.appIdByBundleId.get(prevBundle) === disconnectedAppId) {
        this.appIdByBundleId.delete(prevBundle);
      }
      this.bundleIdByAppId.delete(disconnectedAppId);
      this.pagesByAppId.delete(disconnectedAppId);
      if (this.activePage?.appId === disconnectedAppId) {
        this.activePage = null;
        this.activeTargetId = null;
        this.rejectAllPending(
          new Error(`WebInspector application ${disconnectedAppId} disconnected`),
        );
      }
      return;
    }

    if (parsed.selector === "_rpc_applicationSentListing:" && parsed.appId && parsed.pages) {
      // Ignore stale listing for an app we know is not our target bundleId
      const appBundle = this.bundleIdByAppId.get(parsed.appId);
      const isTargetApp =
        !this.bundleId ||
        parsed.appId === this.bundleId ||
        appBundle === this.bundleId ||
        this.appIdByBundleId.get(this.bundleId) === parsed.appId;

      if (parsed.pages.length === 0) {
        this.pagesByAppId.delete(parsed.appId);
      } else {
        this.pagesByAppId.set(parsed.appId, parsed.pages);
      }

      if (isTargetApp && parsed.pages.length > 0) {
        const matching = this.getMatchingPages();
        if (matching.length > 0) {
          while (this.listingWaiters.length > 0) {
            this.listingWaiters.shift()?.(matching);
          }
        }
      }
      return;
    }

    const msg = parsed.messageDataJson;
    if (!msg) return;

    // Modern WebKit Target model events
    if (msg.method === "Target.targetCreated") {
      const info = msg.params?.targetInfo;
      if (info) {
        const targetId = info.targetId;
        const targetType = info.type;
        if (targetId) {
          const isPage = targetType === "page" || targetType === "web-page" || !targetType;
          if (!this.activeTargetId || isPage) {
            this.activeTargetId = targetId;
            while (this.targetWaiters.length > 0) {
              this.targetWaiters.shift()?.(targetId);
            }
          }
        }
      }
      return;
    }

    if (msg.method === "Target.targetDestroyed") {
      const destroyedId = msg.params?.targetId;
      if (typeof destroyedId === "string" && destroyedId === this.activeTargetId) {
        this.activeTargetId = null;
      }
      return;
    }

    if (msg.method === "Target.dispatchMessageFromTarget") {
      const rawInner = msg.params?.message;
      if (typeof rawInner === "string") {
        try {
          const inner = parseJsonRpcMessage(JSON.parse(rawInner));
          if (inner) {
            this.resolvePendingRpc(inner);
          }
        } catch {
          // ignore malformed inner JSON
        }
      }
      return;
    }

    this.resolvePendingRpc(msg);
  }

  async listPages(): Promise<WebInspectorListingPage[]> {
    if (!this.isConnected()) await this.connect();
    const existing = this.getMatchingPages();
    if (existing.length > 0) return existing;

    const targetAppId = this.resolveTargetAppId();
    if (targetAppId) {
      this.requireSocket().write(
        encodeWebInspectorPacket("_rpc_forwardGetListing:", {
          WIRConnectionIdentifierKey: this.connectionId,
          WIRApplicationIdentifierKey: targetAppId,
        }),
      );
    }

    return new Promise<WebInspectorListingPage[]>((resolve) => {
      const timer = setTimeout(() => resolve(this.getMatchingPages()), 1500);
      this.listingWaiters.push((pages) => {
        clearTimeout(timer);
        resolve(pages);
      });
    });
  }

  async ensurePageAttached(): Promise<WebInspectorListingPage> {
    if (this.activePage) return this.activePage;
    const pages = await this.listPages();
    const chosen = pages.find((p) => p.url && p.url !== "about:blank") ?? pages[0];
    if (!chosen) {
      const seen = this.getAllKnownPages();
      const seenSummary =
        seen.length > 0
          ? ` (seen pages: ${seen.map((p) => `${p.appId}#${p.pageId} ${p.url ?? ""}`).join(", ")})`
          : " (no inspectable pages seen)";
      throw new Error(
        `No inspectable WKWebView pages reported by webinspectord (${this.socketPath})${seenSummary}`,
      );
    }
    this.activePage = chosen;
    this.activeTargetId = null;
    this.requireSocket().write(
      encodeWebInspectorPacket("_rpc_forwardSocketSetup:", {
        WIRConnectionIdentifierKey: this.connectionId,
        WIRApplicationIdentifierKey: chosen.appId,
        WIRPageIdentifierKey: chosen.pageId,
        WIRSenderKey: this.senderKey,
        WIRAutomaticallyPause: false,
      }),
    );

    // Give modern WebKit a brief window to deliver `Target.targetCreated` after
    // socket setup. Resolves immediately once received; legacy WebKit / mocks
    // that never send `Target.targetCreated` fall through after `targetAttachWaitMs`.
    if (!this.hasActiveTarget() && this.targetAttachWaitMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = this.targetWaiters.indexOf(onTarget);
          if (idx >= 0) this.targetWaiters.splice(idx, 1);
          resolve();
        }, this.targetAttachWaitMs);
        const onTarget = () => {
          clearTimeout(timer);
          resolve();
        };
        this.targetWaiters.push(onTarget);
      });
    }

    return chosen;
  }

  async sendInspectorCommand<T = unknown>(method: string, params: object = {}): Promise<T> {
    const page = await this.ensurePageAttached();
    const innerId = this.nextRpcId++;
    const wirePayload = this.activeTargetId
      ? (() => {
          const outerId = this.nextRpcId++;
          this.outerToInnerRpc.set(outerId, innerId);
          return {
            id: outerId,
            method: "Target.sendMessageToTarget",
            params: {
              targetId: this.activeTargetId,
              message: JSON.stringify({ id: innerId, method, params }),
            },
          };
        })()
      : { id: innerId, method, params };
    const payload = Buffer.from(JSON.stringify(wirePayload), "utf-8");

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(innerId);
        reject(new Error(`webinspectord command "${method}" timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      this.pendingRpc.set(innerId, {
        resolve: (val) => resolve(uncheckedCast<T>(val)),
        reject,
        timer,
      });
      this.requireSocket().write(
        encodeWebInspectorPacket("_rpc_forwardSocketData:", {
          WIRConnectionIdentifierKey: this.connectionId,
          WIRApplicationIdentifierKey: page.appId,
          WIRPageIdentifierKey: page.pageId,
          WIRSenderKey: this.senderKey,
          WIRSocketDataKey: payload,
        }),
      );
    });
  }

  /**
   * Detach from the current WKWebView page without closing the `webinspectord`
   * Unix socket. Keeping the socket alive across app relaunches prevents
   * `webinspectord` from idling out and stalling the next reconnect.
   */
  detachPage(): void {
    const prevAppId = this.activePage?.appId;
    this.activePage = null;
    this.activeTargetId = null;
    if (prevAppId) {
      this.pagesByAppId.delete(prevAppId);
    }
    if (this.bundleId) {
      const mapped = this.appIdByBundleId.get(this.bundleId);
      if (mapped) {
        this.pagesByAppId.delete(mapped);
      }
      this.pagesByAppId.delete(this.bundleId);
    }
    this.rejectAllPending(new Error("WebInspector page detached"));
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.activePage = null;
    this.activeTargetId = null;
    this.pagesByAppId.clear();
    this.appIdByBundleId.clear();
    this.bundleIdByAppId.clear();
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
