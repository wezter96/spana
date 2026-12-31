import { ifDefined } from "../core/compact.js";
import { Option, Predicate, Schema } from "effect";
import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { isBinaryPlist, parseBinaryPlist } from "./bplist.js";
import { asOptString } from "../core/type-guards.js";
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

type DecodedPlistValue =
  | string
  | number
  | boolean
  | Date
  | Buffer
  | Uint8Array
  | readonly DecodedPlistValue[]
  | DecodedPlistDict
  | null
  | undefined;

interface DecodedPlistDict {
  readonly [key: string]: DecodedPlistValue;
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
  result?: Schema.Json;
  error?: Schema.Json;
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

interface WebInspectorRawFramesResult {
  frames: Buffer[];
  remaining: Buffer;
}

interface WebInspectorFramesResult {
  frames: string[];
  remaining: Buffer;
}

interface WebInspectorDiagnostics {
  socketPath: string;
  pages: WebInspectorListingPage[];
}

const JsonFromString = Schema.fromJsonString(Schema.Json);

const PLIST_PRIMITIVE_TYPES = new Set(["string", "number", "boolean", "undefined"]);

function isDecodedPlistValue(input: unknown): input is DecodedPlistValue {
  if (input === null || PLIST_PRIMITIVE_TYPES.has(typeof input)) return true;
  if (Buffer.isBuffer(input) || Predicate.isUint8Array(input) || Predicate.isDate(input)) {
    return true;
  }
  if (Array.isArray(input)) return input.every(isDecodedPlistValue);
  return typeof input === "object" && Object.values(input).every(isDecodedPlistValue);
}

function isDecodedPlistDictInput(input: unknown): input is DecodedPlistDict {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    !Buffer.isBuffer(input) &&
    !Predicate.isUint8Array(input) &&
    !Predicate.isDate(input) &&
    Object.values(input).every(isDecodedPlistValue)
  );
}

const DecodedPlistDictSchema = Schema.declare(isDecodedPlistDictInput);

function isDecodedPlistDict(value: DecodedPlistValue): value is DecodedPlistDict {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !Buffer.isBuffer(value) &&
    !Predicate.isUint8Array(value) &&
    !Predicate.isDate(value)
  );
}

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRpcMessage(value: Schema.Json): WebInspectorJsonRpcMessage | undefined {
  if (!isJsonObject(value)) return undefined;
  const msg: WebInspectorJsonRpcMessage = {};
  if (typeof value["id"] === "number") msg.id = value["id"];
  if (typeof value["method"] === "string") msg.method = value["method"];
  const rawParams = value["params"];
  if (isJsonObject(rawParams)) {
    const params: NonNullable<WebInspectorJsonRpcMessage["params"]> = {};
    const targetId = asOptString(rawParams["targetId"]);
    if (targetId !== undefined) params.targetId = targetId;
    const message = asOptString(rawParams["message"]);
    if (message !== undefined) params.message = message;
    const rawInfo = rawParams["targetInfo"];
    if (isJsonObject(rawInfo)) {
      params.targetInfo = {
        ...ifDefined(asOptString(rawInfo["targetId"]), (defined) => ({ targetId: defined })),
        ...ifDefined(asOptString(rawInfo["type"]), (defined) => ({ type: defined })),
      };
    }
    msg.params = params;
  }
  if ("result" in value) msg.result = value["result"];
  if ("error" in value) msg.error = value["error"];
  return msg;
}

function parseJsonRpcText(text: string): WebInspectorJsonRpcMessage | undefined {
  const decoded = Schema.decodeOption(JsonFromString)(text);
  return Option.isSome(decoded) ? parseJsonRpcMessage(decoded.value) : undefined;
}

function formatRpcError(err: Schema.Json): string {
  if (isJsonObject(err) && typeof err["message"] === "string") {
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

function decodeXmlEntities(value: string): string {
  return value.replaceAll(
    /&(amp|lt|gt|quot|apos);|&#(\d+);|&#x([0-9a-fA-F]+);/g,
    (entity, named: string | undefined, decimal: string | undefined, hex: string | undefined) => {
      if (named === "amp") return "&";
      if (named === "lt") return "<";
      if (named === "gt") return ">";
      if (named === "quot") return '"';
      if (named === "apos") return "'";
      const codePoint = Number.parseInt(decimal ?? hex ?? "", decimal ? 10 : 16);
      if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return entity;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function encodePlistObjectValue(
  value: Buffer | Uint8Array | readonly PlistValue[] | PlistDict | null,
): string {
  if (value === null) return "<string></string>";
  if (Buffer.isBuffer(value) || Predicate.isUint8Array(value)) {
    return `<data>${Buffer.from(value).toString("base64")}</data>`;
  }
  if (Array.isArray(value)) {
    return `<array>${value.map(encodePlistValue).join("")}</array>`;
  }
  const entries = Object.entries(value)
    .map(([k, v]) => `<key>${escapeXml(k)}</key>${encodePlistValue(v)}`)
    .join("");
  return `<dict>${entries}</dict>`;
}

function encodePlistPrimitive(value: string | number | boolean): string {
  if (Predicate.isString(value)) return `<string>${escapeXml(value)}</string>`;
  if (Predicate.isNumber(value)) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Apple WebInspector plist numbers must be finite, got ${String(value)}`);
    }
    return Number.isInteger(value) ? `<integer>${value}</integer>` : `<real>${value}</real>`;
  }
  return value ? "<true/>" : "<false/>";
}

function encodePlistValue(value: PlistValue): string {
  if (Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value)) {
    return encodePlistPrimitive(value);
  }
  if (typeof value === "object") {
    return encodePlistObjectValue(value);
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
export function decodeWebInspectorRawFrames(buffer: Buffer): WebInspectorRawFramesResult {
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
export function decodeWebInspectorFrames(buffer: Buffer): WebInspectorFramesResult {
  const { frames: rawFrames, remaining } = decodeWebInspectorRawFrames(buffer);
  return {
    frames: rawFrames.map((f) => f.toString("utf-8")),
    remaining,
  };
}

function parseConnectedAppEntry(
  fallbackAppId: string | undefined,
  raw: DecodedPlistValue,
): WebInspectorConnectedApp | null {
  if (!isDecodedPlistDict(raw)) return null;
  const obj = raw;
  const appId =
    typeof obj["WIRApplicationIdentifierKey"] === "string"
      ? obj["WIRApplicationIdentifierKey"]
      : fallbackAppId;
  if (!appId) return null;
  return {
    appId,
    ...ifDefined(
      typeof obj["WIRApplicationBundleIdentifierKey"] === "string"
        ? obj["WIRApplicationBundleIdentifierKey"]
        : undefined,
      (defined) => ({ bundleId: defined }),
    ),
    ...ifDefined(
      typeof obj["WIRApplicationNameKey"] === "string" ? obj["WIRApplicationNameKey"] : undefined,
      (defined) => ({ name: defined }),
    ),
    ...ifDefined(
      typeof obj["WIRIsApplicationProxyKey"] === "boolean"
        ? obj["WIRIsApplicationProxyKey"]
        : undefined,
      (defined) => ({ isProxy: defined }),
    ),
  };
}

function extractBinaryConnectedApps(
  selector: string | null,
  appId: string | undefined,
  arg: DecodedPlistDict,
): WebInspectorConnectedApp[] | undefined {
  const appDict = arg["WIRApplicationDictionaryKey"];
  if (selector === "_rpc_reportConnectedApplicationList:" && isDecodedPlistDict(appDict)) {
    const connectedApps: WebInspectorConnectedApp[] = [];
    for (const [key, val] of Object.entries(appDict)) {
      const entry = parseConnectedAppEntry(key, val);
      if (entry) connectedApps.push(entry);
    }
    return connectedApps;
  }

  if (selector === "_rpc_applicationConnected:" || selector === "_rpc_applicationUpdated:") {
    const entry = parseConnectedAppEntry(appId, arg);
    return entry ? [entry] : undefined;
  }

  return undefined;
}

function extractBinaryMessageData(
  msgData: DecodedPlistValue,
): WebInspectorJsonRpcMessage | undefined {
  if (Buffer.isBuffer(msgData) || Predicate.isUint8Array(msgData)) {
    return parseJsonRpcText(Buffer.from(msgData).toString("utf-8"));
  }
  if (typeof msgData === "string") {
    return parseJsonRpcText(msgData);
  }
  return undefined;
}

function parseBinaryListingPage(
  appId: string,
  value: DecodedPlistValue,
): WebInspectorListingPage | null {
  if (!isDecodedPlistDict(value)) return null;
  const pageId = value["WIRPageIdentifierKey"];
  if (typeof pageId !== "number") return null;
  return {
    appId,
    pageId,
    ...ifDefined(asOptString(value["WIRURLKey"]), (defined) => ({ url: defined })),
    ...ifDefined(asOptString(value["WIRTitleKey"]), (defined) => ({ title: defined })),
    type: asOptString(value["WIRTypeKey"]) ?? "WIRTypeWebPage",
  };
}

function extractBinaryListingPages(
  selector: string | null,
  appId: string | undefined,
  arg: DecodedPlistDict,
): WebInspectorListingPage[] | undefined {
  if (selector !== "_rpc_applicationSentListing:" || !appId) {
    return undefined;
  }
  const pages: WebInspectorListingPage[] = [];
  const listing = arg["WIRListingKey"];
  if (!isDecodedPlistDict(listing)) return pages;

  for (const value of Object.values(listing)) {
    const page = parseBinaryListingPage(appId, value);
    if (page) pages.push(page);
  }
  return pages;
}

/**
 * Extract fields from a decoded binary plist dictionary (`__selector` + `__argument`).
 */
export function parseWebInspectorBinaryFrame(raw: Buffer | Uint8Array): ParsedWebInspectorFrame {
  const decodedOpt = Schema.decodeUnknownOption(DecodedPlistDictSchema)(parseBinaryPlist(raw));
  if (Option.isNone(decodedOpt)) {
    return { selector: null };
  }
  const decoded = decodedOpt.value;
  const selector = asOptString(decoded["__selector"]) ?? null;
  const rawArg = decoded["__argument"];
  const arg: DecodedPlistDict = isDecodedPlistDict(rawArg) ? rawArg : {};
  const appId = asOptString(arg["WIRApplicationIdentifierKey"]);
  const bundleId = asOptString(arg["WIRApplicationBundleIdentifierKey"]);

  return {
    selector,
    ...ifDefined(appId, (defined) => ({ appId: defined })),
    ...ifDefined(bundleId, (defined) => ({ bundleId: defined })),
    ...ifDefined(extractBinaryConnectedApps(selector, appId, arg), (defined) => ({
      connectedApps: defined,
    })),
    ...ifDefined(extractBinaryMessageData(arg["WIRMessageDataKey"]), (defined) => ({
      messageDataJson: defined,
    })),
    ...ifDefined(extractBinaryListingPages(selector, appId, arg), (defined) => ({
      pages: defined,
    })),
  };
}

function extractXmlConnectedApps(
  xml: string,
  selector: string | null,
  appId: string | undefined,
  bundleId: string | undefined,
): WebInspectorConnectedApp[] | undefined {
  if (selector === "_rpc_reportConnectedApplicationList:") {
    const connectedApps: WebInspectorConnectedApp[] = [];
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
        appId: decodeXmlEntities(matchedAppId),
        ...ifDefined(bundleIds[i]?.[1] || undefined, (defined) => ({
          bundleId: decodeXmlEntities(defined),
        })),
      });
    }
    return connectedApps;
  }

  if (
    (selector === "_rpc_applicationConnected:" || selector === "_rpc_applicationUpdated:") &&
    appId
  ) {
    return [{ appId, ...ifDefined(bundleId, (defined) => ({ bundleId: defined })) }];
  }

  return undefined;
}

function extractXmlMessageData(xml: string): WebInspectorJsonRpcMessage | undefined {
  const dataMatch = xml.match(/<key>WIRMessageDataKey<\/key>\s*<data>([\s\S]*?)<\/data>/);
  if (!dataMatch?.[1]) return undefined;
  const decoded = Buffer.from(dataMatch[1].replaceAll(/\s+/g, ""), "base64").toString("utf-8");
  return parseJsonRpcText(decoded);
}

function extractXmlListingPages(
  xml: string,
  selector: string | null,
  appId: string | undefined,
): WebInspectorListingPage[] | undefined {
  if (selector !== "_rpc_applicationSentListing:" || !appId) {
    return undefined;
  }
  const pages: WebInspectorListingPage[] = [];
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
      ...ifDefined(urlMatches[i]?.[1], (defined) => ({ url: decodeXmlEntities(defined) })),
      ...ifDefined(titleMatches[i]?.[1], (defined) => ({
        title: decodeXmlEntities(defined),
      })),
      type: "WIRTypeWebPage",
    });
  }
  return pages;
}

/**
 * Extract the `__selector` and key fields (`WIRApplicationIdentifierKey`,
 * `WIRMessageDataKey`, `WIRListingKey`) from a decoded XML plist frame.
 */
export function parseWebInspectorXmlFrame(xml: string): ParsedWebInspectorFrame {
  const selectorMatch = xml.match(/<key>__selector<\/key>\s*<string>([^<]+)<\/string>/);
  const selector = selectorMatch?.[1] ? decodeXmlEntities(selectorMatch[1]) : null;

  const appIdMatch = xml.match(
    /<key>WIRApplicationIdentifierKey<\/key>\s*<string>([^<]+)<\/string>/,
  );
  const appId = appIdMatch?.[1] ? decodeXmlEntities(appIdMatch[1]) : undefined;

  const bundleIdMatch = xml.match(
    /<key>WIRApplicationBundleIdentifierKey<\/key>\s*<string>([^<]+)<\/string>/,
  );
  const bundleId = bundleIdMatch?.[1] ? decodeXmlEntities(bundleIdMatch[1]) : undefined;

  return {
    selector,
    ...ifDefined(appId, (defined) => ({ appId: defined })),
    ...ifDefined(bundleId, (defined) => ({ bundleId: defined })),
    ...ifDefined(extractXmlConnectedApps(xml, selector, appId, bundleId), (defined) => ({
      connectedApps: defined,
    })),
    ...ifDefined(extractXmlMessageData(xml), (defined) => ({ messageDataJson: defined })),
    ...ifDefined(extractXmlListingPages(xml, selector, appId), (defined) => ({ pages: defined })),
  };
}

/** Parse either a binary (`bplist00`) or XML Apple WebInspector frame. */
export function parseWebInspectorFrame(frame: Buffer | string): ParsedWebInspectorFrame {
  if (Buffer.isBuffer(frame) && isBinaryPlist(frame)) {
    return parseWebInspectorBinaryFrame(frame);
  }
  const xml = Buffer.isBuffer(frame) ? frame.toString("utf-8") : frame;
  return parseWebInspectorXmlFrame(xml);
}

function parseLaunchdSimLine(rawLine: string): { pid: number; args: string } | null {
  const line = rawLine.trim();
  if (!line.includes("launchd_sim")) return null;
  const match = line.match(/^(\d+)\s+(.+)$/);
  if (!match || !match[1] || !match[2]) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isFinite(pid) ? { pid, args: match[2] } : null;
}

/**
 * Parse `ps -axo pid=,args=` output to find the `launchd_sim` PID belonging to
 * a booted iOS simulator (matching `udid` when provided).
 */
export function parseLaunchdSimPid(psOutput: string, udid?: string): number | null {
  let fallbackPid: number | null = null;
  for (const rawLine of psOutput.split("\n")) {
    const entry = parseLaunchdSimLine(rawLine);
    if (!entry) continue;
    if (udid && entry.args.includes(udid)) {
      return entry.pid;
    }
    fallbackPid ??= entry.pid;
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

function findSocketFromEnv(): string | null {
  const envSock = process.env["SIMULATOR_WEBINSPECTOR_SOCKET"];
  return envSock && existsSync(envSock) ? envSock : null;
}

function findSocketFromLaunchctl(): string | null {
  // Ask launchctl for CoreSimulator webinspector socket path
  let out = "";
  try {
    out = execSync("launchctl getenv SIMULATOR_WEBINSPECTOR_SOCKET 2>/dev/null || true", {
      encoding: "utf-8",
      timeout: 2000,
    }).trim();
  } catch {
    out = "";
  }
  return out && existsSync(out) ? out : null;
}

function findSocketFromDeviceTmpDir(udid: string | undefined): string | null {
  // Check CoreSimulator device tmp directory
  const home = process.env["HOME"];
  if (!udid || !home) return null;
  const tmpDir = join(home, "Library/Developer/CoreSimulator/Devices", udid, "data/tmp");
  if (!existsSync(tmpDir)) return null;
  let entries: string[] = [];
  try {
    entries = readdirSync(tmpDir);
  } catch {
    entries = [];
  }
  const entry = entries.find((f) => f.includes("webinspector"));
  return entry ? join(tmpDir, entry) : null;
}

function findSocketFromLaunchdSim(udid: string | undefined): string | null {
  // Modern Xcode (Xcode 16+/26+/27+): each booted simulator's `launchd_sim`
  // (whose argv names the device's CoreSimulator data directory) listens on
  // `/private/var/tmp/com.apple.launchd.<rand>/com.apple.webinspectord_sim.socket`.
  let sockPath: string | null = null;
  try {
    const psOut = execFileSync("ps", ["-axo", "pid=,args="], {
      encoding: "utf-8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const launchdPid = parseLaunchdSimPid(psOut, udid);
    if (launchdPid === null) return null;

    const lsofOut = execFileSync("lsof", ["-a", "-U", "-p", String(launchdPid), "-Fn"], {
      encoding: "utf-8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    sockPath = parseWebInspectorSocketFromLsof(lsofOut);
  } catch {
    sockPath = null;
  }
  return sockPath && existsSync(sockPath) ? sockPath : null;
}

/**
 * Discover a running iOS Simulator's `com.apple.webinspector` Unix domain
 * socket path (no external binaries required).
 */
export function findSimulatorWebInspectorSocket(udid?: string): string | null {
  return (
    findSocketFromEnv() ??
    findSocketFromLaunchctl() ??
    findSocketFromDeviceTmpDir(udid) ??
    findSocketFromLaunchdSim(udid)
  );
}

export interface AppleWebInspectorClientOptions {
  socketPath: string;
  bundleId?: string | undefined;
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
  private readonly bundleId: string | undefined;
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
      resolve: (val: Schema.Json | undefined) => void;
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
  getDiagnostics(): WebInspectorDiagnostics {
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
        if (msg.error !== undefined) {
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
    if (msg.error !== undefined) {
      entry.reject(new Error(formatRpcError(msg.error)));
    } else {
      entry.resolve(msg.result);
    }
  }

  private maybeRequestListingForConnectedApp(app: WebInspectorConnectedApp): void {
    // If this is our target app and someone is waiting for its listing, request it now
    if (
      !this.bundleId ||
      app.bundleId !== this.bundleId ||
      this.listingWaiters.length === 0 ||
      !this.isConnected() ||
      !this.socket
    ) {
      return;
    }
    this.socket.write(
      encodeWebInspectorPacket("_rpc_forwardGetListing:", {
        WIRConnectionIdentifierKey: this.connectionId,
        WIRApplicationIdentifierKey: app.appId,
      }),
    );
  }

  private handleConnectedApps(connectedApps: WebInspectorConnectedApp[]): void {
    // Track PID:<n> <-> bundleId mappings
    for (const app of connectedApps) {
      if (!app.bundleId) continue;
      this.appIdByBundleId.set(app.bundleId, app.appId);
      this.bundleIdByAppId.set(app.appId, app.bundleId);
      this.maybeRequestListingForConnectedApp(app);
    }
  }

  private handleApplicationDisconnected(disconnectedAppId: string): void {
    // Handle app termination / disconnect without closing the webinspectord socket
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
  }

  private isTargetApplication(appId: string): boolean {
    if (!this.bundleId) return true;
    const appBundle = this.bundleIdByAppId.get(appId);
    return (
      appId === this.bundleId ||
      appBundle === this.bundleId ||
      this.appIdByBundleId.get(this.bundleId) === appId
    );
  }

  private notifyListingWaiters(): void {
    const matching = this.getMatchingPages();
    if (matching.length === 0) return;
    while (this.listingWaiters.length > 0) {
      this.listingWaiters.shift()?.(matching);
    }
  }

  private handleApplicationListing(appId: string, pages: WebInspectorListingPage[]): void {
    if (pages.length === 0) {
      this.pagesByAppId.delete(appId);
      return;
    }
    this.pagesByAppId.set(appId, pages);
    // Ignore stale listing for an app we know is not our target bundleId
    if (this.isTargetApplication(appId)) {
      this.notifyListingWaiters();
    }
  }

  private handleTargetCreated(msg: WebInspectorJsonRpcMessage): void {
    const info = msg.params?.targetInfo;
    const targetId = info?.targetId;
    if (!targetId) return;
    const targetType = info.type;
    const isPage = targetType === "page" || targetType === "web-page" || !targetType;
    if (!isPage) return;

    this.activeTargetId = targetId;
    while (this.targetWaiters.length > 0) {
      this.targetWaiters.shift()?.(targetId);
    }
  }

  private handleTargetDestroyed(msg: WebInspectorJsonRpcMessage): void {
    const destroyedId = msg.params?.targetId;
    if (typeof destroyedId === "string" && destroyedId === this.activeTargetId) {
      this.activeTargetId = null;
    }
  }

  private handleDispatchMessageFromTarget(msg: WebInspectorJsonRpcMessage): void {
    const rawInner = msg.params?.message;
    if (typeof rawInner !== "string") return;
    const inner = parseJsonRpcText(rawInner);
    if (inner) {
      this.resolvePendingRpc(inner);
    }
  }

  private handleInspectorJsonRpcMessage(msg: WebInspectorJsonRpcMessage): void {
    // Modern WebKit Target model events
    if (msg.method === "Target.targetCreated") {
      this.handleTargetCreated(msg);
      return;
    }
    if (msg.method === "Target.targetDestroyed") {
      this.handleTargetDestroyed(msg);
      return;
    }
    if (msg.method === "Target.dispatchMessageFromTarget") {
      this.handleDispatchMessageFromTarget(msg);
      return;
    }
    this.resolvePendingRpc(msg);
  }

  private handleFrame(raw: Buffer): void {
    let parsed: ParsedWebInspectorFrame;
    try {
      parsed = parseWebInspectorFrame(raw);
    } catch {
      return;
    }

    if (parsed.connectedApps && parsed.connectedApps.length > 0) {
      this.handleConnectedApps(parsed.connectedApps);
      return;
    }

    if (parsed.selector === "_rpc_applicationDisconnected:" && parsed.appId) {
      this.handleApplicationDisconnected(parsed.appId);
      return;
    }

    if (parsed.selector === "_rpc_applicationSentListing:" && parsed.appId && parsed.pages) {
      this.handleApplicationListing(parsed.appId, parsed.pages);
      return;
    }

    if (parsed.messageDataJson) {
      this.handleInspectorJsonRpcMessage(parsed.messageDataJson);
    }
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
      const waiter = (pages: WebInspectorListingPage[]) => {
        clearTimeout(timer);
        resolve(pages);
      };
      const timer = setTimeout(() => {
        const index = this.listingWaiters.indexOf(waiter);
        if (index >= 0) this.listingWaiters.splice(index, 1);
        resolve(this.getMatchingPages());
      }, 1500);
      this.listingWaiters.push(waiter);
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
    this.rejectAllPending(new Error("Apple webinspectord socket closed"));
    this.pagesByAppId.clear();
    this.appIdByBundleId.clear();
    this.bundleIdByAppId.clear();
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
