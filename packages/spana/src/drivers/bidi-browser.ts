import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Match } from "effect";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../runtime/daemon-manager.js";
import {
  BidiDomChannel,
  WebDriverBidiClient,
  deserializeBidiRemoteValue,
  type BidiJsonObject,
  type BidiWebSocketFactory,
} from "../channels/bidi-client.js";
import { buildDomAriaSnapshotScript } from "../channels/dom-channel.js";
import { ifDefined, ifTruthy } from "../core/compact.js";
import { maskError, maskLog } from "./browser-logs.js";
import { trackLiveProcess, untrackLiveProcess } from "../core/live-processes.js";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { DriverError, formatError } from "../errors.js";
import { PAGE_NATIVE, UNINSTALL_CLOCK_SNIPPET } from "./virtual-clock.js";
import {
  CDP_DUMP_HIERARCHY_SCRIPT,
  buildFulfillRequestHeaders,
  isDirectNavigationUrl,
  matchUrl,
  parseJsonOrNull,
  resolveAgainstBaseUrl,
  resolveMouseInputArgs,
} from "./cdp-browser-utils.js";
import type {
  BrowserConsoleLog,
  BrowserCookie,
  BrowserJSError,
  BrowserMockResponse,
  BrowserRequestInfo,
  BrowserRoute,
  BrowserRouteHandler,
  BrowserRouteMatcher,
  RawDriverService,
} from "./raw-driver.js";

const DEFAULT_BIDI_VIEWPORT = { width: 1280, height: 720 };
const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;
const BIDI_LISTENING_RE = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/;
const BIDI_SPECIAL_KEYS = new Map<string, string>([
  ["Cancel", "\uE001"],
  ["Help", "\uE002"],
  ["Backspace", "\uE003"],
  ["Tab", "\uE004"],
  ["Clear", "\uE005"],
  ["Return", "\uE006"],
  ["Enter", "\uE007"],
  ["Shift", "\uE008"],
  ["Control", "\uE009"],
  ["Ctrl", "\uE009"],
  ["Alt", "\uE00A"],
  ["Option", "\uE00A"],
  ["Pause", "\uE00B"],
  ["Escape", "\uE00C"],
  ["Space", " "],
  [" ", " "],
  ["PageUp", "\uE00E"],
  ["PageDown", "\uE00F"],
  ["End", "\uE010"],
  ["Home", "\uE011"],
  ["ArrowLeft", "\uE012"],
  ["ArrowUp", "\uE013"],
  ["ArrowRight", "\uE014"],
  ["ArrowDown", "\uE015"],
  ["Insert", "\uE016"],
  ["Delete", "\uE017"],
  ["Semicolon", ";"],
  ["Equal", "="],
  ["F1", "\uE031"],
  ["F2", "\uE032"],
  ["F3", "\uE033"],
  ["F4", "\uE034"],
  ["F5", "\uE035"],
  ["F6", "\uE036"],
  ["F7", "\uE037"],
  ["F8", "\uE038"],
  ["F9", "\uE039"],
  ["F10", "\uE03A"],
  ["F11", "\uE03B"],
  ["F12", "\uE03C"],
  ["Meta", "\uE03D"],
  ["Command", "\uE03D"],
  ["Cmd", "\uE03D"],
]);

const MODIFIER_NAMES = new Set([
  "shift",
  "control",
  "ctrl",
  "alt",
  "option",
  "meta",
  "cmd",
  "command",
  "controlormeta",
]);

const BIDI_WIPE_STORAGE_SCRIPT = `(async () => {
  try { window.localStorage.clear(); } catch {}
  try { window.sessionStorage.clear(); } catch {}
  try {
    if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
      const dbs = await indexedDB.databases();
      for (const db of dbs) {
        if (db && db.name) {
          await new Promise((resolve) => {
            try {
              const req = indexedDB.deleteDatabase(db.name);
              req.onsuccess = req.onerror = req.onblocked = () => resolve(undefined);
            } catch {
              resolve(undefined);
            }
          });
        }
      }
    }
  } catch {}
  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
    }
  } catch {}
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.getRegistrations === "function") {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
    }
  } catch {}
  return true;
})()`;

export interface DirectBidiFirefoxLaunchOptions {
  /** Explicit path to the Firefox binary. */
  executablePath?: string;
  /** Run Firefox headless (default: true). */
  headless?: boolean;
  /** Extra CLI flags passed to Firefox. */
  args?: readonly string[];
  /** Timeout in ms waiting for Firefox to print `WebDriver BiDi listening on ws://...` (default: 30_000). */
  launchTimeout?: number;
  /** Reduce motion via `ui.prefersReducedMotion = 1`. */
  instantAnimations?: boolean;
  /** Preferred Accept-Languages locale string (e.g. `"sv-SE"`). */
  locale?: string;
  /** Reuse a warm detached Firefox BiDi process across CLI runs (cuts ~1.5s startup to ~20ms). */
  warmBrowser?: boolean;
  /** Optional scope key for warm Firefox daemons. */
  warmBrowserScope?: string;
}

export interface DirectBidiFirefoxHandle {
  /** Normalized W3C WebDriver BiDi WebSocket URL (e.g. `ws://127.0.0.1:PORT/session`). */
  wsEndpoint: string;
  /** Browser process PID when spawned locally. */
  pid?: number;
  /** Temporary profile directory created for this launch. */
  profileDir: string;
  /** Idempotently terminates Firefox and removes its temp profile directory. */
  close(): Promise<void>;
}

export interface BidiBrowserDriverOptions extends DirectBidiFirefoxLaunchOptions {
  /** Connect to an existing W3C WebDriver BiDi WebSocket URL (skips launching Firefox). */
  wsEndpoint?: string;
  /** Base URL used when `launchApp()` receives a relative path. */
  baseUrl?: string;
  /** Default viewport dimensions (default: 1280×720). */
  viewport?: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
  };
  /** Device pixel ratio override. */
  deviceScaleFactor?: number;
  /** Navigation wait condition (default: `"complete"`). */
  waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
  /** Context isolation mode between flows (default: `"hot-cache"`). */
  contextIsolation?: "fresh" | "hot-cache" | "hydrated";
  /** Custom JS expression evaluated on the live page during `hydrated` resets. */
  hydratedResetScript?: string;
  /** Command timeout in ms (default: 15_000). */
  evaluateTimeout?: number | undefined;
  /** Navigation timeout in ms (default: 30_000). */
  navigationTimeout?: number;
  /** Custom WebSocket factory (for tests or alternate transports). */
  createWebSocket?: BidiWebSocketFactory;
}

interface BidiTabEntry {
  tabId: string;
  contextId: string;
}

interface BidiRouteRule {
  kind: "mock" | "block" | "handler";
  matcher: BrowserRouteMatcher;
  response?: BrowserMockResponse;
  handler?: BrowserRouteHandler;
}

interface BidiHeaderPair {
  name: string;
  value: { type: "string"; value: string };
}

function getPlaywrightCacheRoots(): string[] {
  const roots: string[] = [];
  const custom = process.env["PLAYWRIGHT_BROWSERS_PATH"];
  if (custom && custom !== "0") roots.push(custom);
  const home = homedir();
  roots.push(join(home, "Library", "Caches", "ms-playwright"));
  roots.push(join(home, ".cache", "ms-playwright"));
  const localAppData = process.env["LOCALAPPDATA"];
  if (localAppData) roots.push(join(localAppData, "ms-playwright"));
  return roots;
}

function findPlaywrightCachedFirefox(): string | undefined {
  const relCandidates = [
    join("firefox", "firefox"),
    join("firefox", "Nightly.app", "Contents", "MacOS", "firefox"),
    join("firefox", "Firefox.app", "Contents", "MacOS", "firefox"),
    join("firefox", "firefox.exe"),
  ];
  for (const root of getPlaywrightCacheRoots()) {
    if (!existsSync(root)) continue;
    let entries: string[];
    try {
      entries = readdirSync(root)
        .filter((name) => name.startsWith("firefox-"))
        .toSorted()
        .toReversed();
    } catch {
      continue;
    }
    for (const dir of entries) {
      for (const rel of relCandidates) {
        const candidate = join(root, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Locate a Firefox executable for standalone WebDriver BiDi launches.
 * Resolution order: `explicitPath`, `SPANA_FIREFOX_PATH`, OS standard paths, Playwright cache.
 */
export function resolveFirefoxExecutable(explicitPath?: string): string {
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      throw new Error(`Configured Firefox executable not found: ${explicitPath}`);
    }
    return explicitPath;
  }
  const envPath = process.env["SPANA_FIREFOX_PATH"];
  if (envPath && existsSync(envPath)) return envPath;

  const home = homedir();
  const candidates = [
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    join(home, "Applications", "Firefox.app", "Contents", "MacOS", "firefox"),
    "/Applications/Firefox Nightly.app/Contents/MacOS/firefox",
    "/usr/bin/firefox",
    "/usr/local/bin/firefox",
    "/snap/bin/firefox",
    "/usr/bin/firefox-esr",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const cached = findPlaywrightCachedFirefox();
  if (cached) return cached;

  throw new Error(
    "Firefox executable not found. Install Firefox, set SPANA_FIREFOX_PATH, or pass execution.web.executablePath.",
  );
}

function normalizeBidiWsEndpoint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.pathname || parsed.pathname === "/") {
      parsed.pathname = "/session";
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function buildFirefoxUserJs(options: DirectBidiFirefoxLaunchOptions): string {
  const lines = [
    'user_pref("remote.active-protocols", 1);',
    'user_pref("remote.enabled", true);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("browser.tabs.warnOnClose", false);',
    'user_pref("browser.sessionstore.resume_from_crash", false);',
    'user_pref("dom.webnotifications.enabled", false);',
  ];
  if (options.instantAnimations) {
    lines.push('user_pref("ui.prefersReducedMotion", 1);');
  }
  if (options.locale) {
    lines.push(`user_pref("intl.accept_languages", ${JSON.stringify(options.locale)});`);
  }
  return `${lines.join("\n")}\n`;
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function waitForBidiEndpoint(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let output = "";
    let settled = false;
    const finish = (err: Error | null, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr?.off("data", onData);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      if (err) reject(err);
      else resolve(url ?? "");
    };
    const onData = (chunk: Buffer | string) => {
      output += chunk.toString();
      const match = BIDI_LISTENING_RE.exec(output);
      if (match?.[1]) {
        finish(null, normalizeBidiWsEndpoint(match[1]));
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(
        new Error(
          `Firefox exited before starting WebDriver BiDi (code=${String(code)}, signal=${String(signal)}): ${output.slice(-600)}`,
        ),
      );
    };
    const onError = (err: Error) => finish(err);
    const timer = setTimeout(() => {
      finish(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for Firefox WebDriver BiDi endpoint: ${output.slice(-600)}`,
        ),
      );
    }, timeoutMs);
    child.stderr?.on("data", onData);
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

/**
 * Launch Firefox with a temporary profile configured for W3C WebDriver BiDi
 * (`remote.active-protocols = 1`) and wait for its WebSocket endpoint.
 */
export async function launchDirectBidiFirefox(
  options: DirectBidiFirefoxLaunchOptions = {},
): Promise<DirectBidiFirefoxHandle> {
  const scope =
    options.warmBrowserScope ??
    `firefox-bidi:${options.executablePath ?? "auto"}:${options.headless === false ? "headed" : "headless"}`;
  if (options.warmBrowser) {
    const existing = await getHealthyWarmDaemon("firefox", scope);
    if (existing?.wsPath) {
      const wsEndpoint = `ws://${existing.host}:${existing.port}${existing.wsPath}`;
      return {
        wsEndpoint,
        ...(existing.pid ? { pid: existing.pid } : {}),
        profileDir: existing.userDataDir ?? "",
        close: async () => {
          // Keep warm Firefox daemon running; `spana daemon stop` shuts it down.
        },
      };
    }
  }
  const executablePath = resolveFirefoxExecutable(options.executablePath);
  const profileDir = mkdtempSync(join(tmpdir(), "spana-firefox-"));
  let child: ChildProcess | undefined;
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (options.warmBrowser) return;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await waitForChildExit(child, 3_000);
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    writeFileSync(join(profileDir, "user.js"), buildFirefoxUserJs(options), "utf8");
    const args = [
      ...(options.headless === false ? [] : ["-headless"]),
      "-no-remote",
      "-profile",
      profileDir,
      "--remote-debugging-port=0",
      ...(options.args ?? []),
    ];
    child = spawn(executablePath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: Boolean(options.warmBrowser),
    });
    if (options.warmBrowser) child.unref();
    else {
      const firefox = child;
      trackLiveProcess(firefox);
      firefox.once("exit", () => untrackLiveProcess(firefox));
    }
    const wsEndpoint = await waitForBidiEndpoint(
      child,
      options.launchTimeout ?? DEFAULT_LAUNCH_TIMEOUT_MS,
    );
    if (options.warmBrowser && child.pid) {
      const parsed = new URL(wsEndpoint);
      registerWarmDaemon({
        kind: "firefox",
        deviceId: scope,
        host: parsed.hostname,
        port: Number.parseInt(parsed.port || "9222", 10),
        wsPath: parsed.pathname,
        pid: child.pid,
        userDataDir: profileDir,
        startedAt: new Date().toISOString(),
      });
    }
    return {
      wsEndpoint,
      ...ifDefined(child.pid, (pid) => ({ pid })),
      profileDir,
      close,
    };
  } catch (error) {
    closed = false;
    const oldChild = child;
    if (oldChild && oldChild.exitCode === null && oldChild.signalCode === null) {
      try {
        oldChild.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

function bidiWaitCondition(
  waitUntil: BidiBrowserDriverOptions["waitUntil"],
): "none" | "interactive" | "complete" {
  if (waitUntil === "commit") return "none";
  if (waitUntil === "domcontentloaded") return "interactive";
  return "complete";
}

function toBidiLocalValue(value: unknown, seen: WeakSet<object> = new WeakSet()): BidiJsonObject {
  if (value === undefined) return { type: "undefined" };
  if (value === null) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "bigint") return { type: "bigint", value: value.toString() };
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { type: "number", value: "NaN" };
    if (value === Infinity) return { type: "number", value: "Infinity" };
    if (value === -Infinity) return { type: "number", value: "-Infinity" };
    if (Object.is(value, -0)) return { type: "number", value: "-0" };
    return { type: "number", value };
  }
  if (typeof value !== "object") return { type: "undefined" };
  if (value instanceof Date) return { type: "date", value: value.toISOString() };
  if (value instanceof RegExp) {
    return { type: "regexp", value: { pattern: value.source, flags: value.flags } };
  }
  if (seen.has(value)) return { type: "null" };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return {
        type: "array",
        value: value.map((item) => toBidiLocalValue(item, seen)),
      };
    }
    const entries = Object.entries(value).map(([k, v]) => [k, toBidiLocalValue(v, seen)]);
    return { type: "object", value: uncheckedCast<BidiJsonObject[]>(entries) };
  } finally {
    seen.delete(value);
  }
}

function normalizeKeyToken(raw: string): string {
  if (raw.toLowerCase() === "controlormeta") {
    return process.platform === "darwin" ? "Meta" : "Control";
  }
  return BIDI_SPECIAL_KEYS.get(raw) ?? raw;
}

function buildKeyComboActions(combo: string): BidiJsonObject[] {
  const plusKey = combo.length > 1 && combo.endsWith("++");
  const parts = (plusKey ? combo.slice(0, -2) : combo).split("+");
  if (plusKey) parts.push("+");
  if (parts.length <= 1) {
    const val = normalizeKeyToken(combo);
    return [
      { type: "keyDown", value: val },
      { type: "keyUp", value: val },
    ];
  }
  const modifiers: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (part && MODIFIER_NAMES.has(part.toLowerCase())) {
      modifiers.push(normalizeKeyToken(part));
    }
  }
  const baseToken = parts[parts.length - 1] ?? combo;
  const baseVal = normalizeKeyToken(baseToken);
  const actions: BidiJsonObject[] = [];
  for (const mod of modifiers) actions.push({ type: "keyDown", value: mod });
  actions.push({ type: "keyDown", value: baseVal });
  actions.push({ type: "keyUp", value: baseVal });
  for (let i = modifiers.length - 1; i >= 0; i--) {
    const mod = modifiers[i];
    if (mod) actions.push({ type: "keyUp", value: mod });
  }
  return actions;
}

function toBidiHeaders(resp: BrowserMockResponse): BidiHeaderPair[] {
  return buildFulfillRequestHeaders(resp).map(({ name, value }) => ({
    name,
    value: { type: "string", value },
  }));
}

function buildMockResponseBody(resp: BrowserMockResponse): BidiJsonObject | undefined {
  if (resp.bodyBase64 !== undefined) {
    return { type: "base64", value: resp.bodyBase64 };
  }
  if (resp.json !== undefined) {
    return { type: "string", value: JSON.stringify(resp.json) };
  }
  if (resp.body !== undefined) {
    return { type: "string", value: resp.body };
  }
  return undefined;
}

function parseBidiHeadersToRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (!isRecord(item) || typeof item["name"] !== "string") continue;
    const valObj = item["value"];
    const valStr =
      isRecord(valObj) && typeof valObj["value"] === "string"
        ? valObj["value"]
        : typeof valObj === "string"
          ? valObj
          : "";
    out[item["name"].toLowerCase()] = valStr;
  }
  return out;
}

function extractBidiCookies(rawCookies: unknown): BrowserCookie[] {
  if (!Array.isArray(rawCookies)) return [];
  const out: BrowserCookie[] = [];
  for (const raw of rawCookies) {
    if (!isRecord(raw) || typeof raw["name"] !== "string") continue;
    const valObj = raw["value"];
    const value =
      isRecord(valObj) && typeof valObj["value"] === "string"
        ? valObj["value"]
        : typeof valObj === "string"
          ? valObj
          : "";
    const rawSameSite = typeof raw["sameSite"] === "string" ? raw["sameSite"].toLowerCase() : "";
    const sameSite: BrowserCookie["sameSite"] = Match.value(rawSameSite).pipe(
      Match.when("strict", () => "Strict" as const),
      Match.when("lax", () => "Lax" as const),
      Match.when("none", () => "None" as const),
      Match.orElse(() => undefined),
    );
    out.push({
      name: raw["name"],
      value,
      ...ifTruthy(typeof raw["domain"] === "string" ? raw["domain"] : undefined, (domain) => ({
        domain,
      })),
      ...ifTruthy(typeof raw["path"] === "string" ? raw["path"] : undefined, (path) => ({ path })),
      ...ifDefined(typeof raw["expiry"] === "number" ? raw["expiry"] : undefined, (expires) => ({
        expires,
      })),
      ...ifDefined(
        typeof raw["httpOnly"] === "boolean" ? raw["httpOnly"] : undefined,
        (httpOnly) => ({ httpOnly }),
      ),
      ...ifDefined(typeof raw["secure"] === "boolean" ? raw["secure"] : undefined, (secure) => ({
        secure,
      })),
      ...ifDefined(sameSite, (s) => ({ sameSite: s })),
    });
  }
  return out;
}

function toBidiSetCookiePayload(cookie: BrowserCookie): BidiJsonObject {
  let domain = cookie.domain;
  let path = cookie.path ?? "/";
  let secure = cookie.secure;
  if (!domain && cookie.url) {
    try {
      const parsed = new URL(cookie.url);
      domain = parsed.hostname;
      if (!cookie.path && parsed.pathname) path = parsed.pathname;
      if (secure === undefined) secure = parsed.protocol === "https:";
    } catch {
      // leave domain unset
    }
  }
  const sameSite = cookie.sameSite ? cookie.sameSite.toLowerCase() : undefined;
  return {
    cookie: {
      name: cookie.name,
      value: { type: "string", value: cookie.value },
      domain: domain ?? "localhost",
      path,
      ...ifDefined(cookie.httpOnly, (v) => ({ httpOnly: v })),
      ...ifDefined(secure, (v) => ({ secure: v })),
      ...ifDefined(sameSite, (v) => ({ sameSite: v })),
      ...ifDefined(cookie.expires, (v) => ({ expiry: Math.floor(v) })),
    },
  };
}

function extractFirstContextId(treeRes: BidiJsonObject): { contextId?: string; url?: string } {
  const contexts = treeRes["contexts"];
  if (!Array.isArray(contexts)) return {};
  const first = contexts[0];
  if (!isRecord(first)) return {};
  return {
    ...ifDefined(typeof first["context"] === "string" ? first["context"] : undefined, (value) => ({
      contextId: value,
    })),
    ...ifDefined(typeof first["url"] === "string" ? first["url"] : undefined, (value) => ({
      url: value,
    })),
  };
}

function parseOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function buttonIndex(button: "left" | "right" | "middle"): number {
  if (button === "right") return 2;
  if (button === "middle") return 1;
  return 0;
}

function makeBidiError(label: string, error: unknown): DriverError {
  return new DriverError({ message: `BiDi ${label} failed: ${formatError(error)}` });
}

function matchersEqual(a: BrowserRouteMatcher, b: BrowserRouteMatcher): boolean {
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }
  return a === b;
}

/**
 * Construct a standalone direct W3C WebDriver BiDi browser driver for Firefox
 * (zero `playwright-core` dependency) supporting `fresh`, `hot-cache`, and `hydrated`
 * isolation modes.
 */
const makeBidiBrowserDriver = Effect.fn("Spana.makeBidiBrowserDriver")(function* (
  options: BidiBrowserDriverOptions = {},
): Effect.fn.Return<RawDriverService, DriverError> {
  const commandTimeoutMs = options.evaluateTimeout ?? 15_000;
  if (!Number.isFinite(commandTimeoutMs) || commandTimeoutMs < 0) {
    return yield* makeBidiError(
      "client configuration",
      new RangeError("WebDriver BiDi evaluateTimeout must be a finite non-negative number"),
    );
  }
  const launchedHandle = options.wsEndpoint
    ? undefined
    : yield* Effect.tryPromise({
        try: () => launchDirectBidiFirefox(options),
        catch: (e) => makeBidiError("Firefox launch", e),
      });

  const wsEndpoint = normalizeBidiWsEndpoint(
    options.wsEndpoint ?? launchedHandle?.wsEndpoint ?? "",
  );
  const client = new WebDriverBidiClient({
    webSocketUrl: wsEndpoint,
    skipAutoContext: true,
    commandTimeoutMs,
    ...ifDefined(options.createWebSocket, (f) => ({ createWebSocket: f })),
  });
  const domChannel = new BidiDomChannel({
    webSocketUrl: wsEndpoint,
    client,
  });

  const contextIsolation = options.contextIsolation ?? "hot-cache";
  const baseUrl = options.baseUrl ?? "http://localhost:3000";
  const defaultWait = bidiWaitCondition(options.waitUntil);
  let width = options.viewport?.width ?? DEFAULT_BIDI_VIEWPORT.width;
  let height = options.viewport?.height ?? DEFAULT_BIDI_VIEWPORT.height;
  let deviceScaleFactor = options.deviceScaleFactor ?? options.viewport?.deviceScaleFactor;

  let activeUserContextId: string | undefined;
  let tabs: BidiTabEntry[] = [];
  let activeTabIndex = 0;
  let nextTabSeq = 1;
  let currentUrl = "about:blank";
  let isAtBlank = true;
  let hydratedResetReadyOrigin: string | null = null;
  let lastNavigationStatus: number | null = null;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let closed = false;

  const consoleLogs: BrowserConsoleLog[] = [];
  const jsErrors: BrowserJSError[] = [];
  const navigationUrls: string[] = [];
  const routeRules: BidiRouteRule[] = [];
  const interceptIds: string[] = [];
  const requestListeners = new Set<(req: BrowserRequestInfo) => void>();

  const requireContextId = (): string => {
    const id = client.contextId;
    if (!id) throw new Error("No active WebDriver BiDi browsing context.");
    return id;
  };

  const applyViewport = async (): Promise<void> => {
    const context = client.contextId;
    if (!context) return;
    await client
      .send("browsingContext.setViewport", {
        context,
        viewport: { width, height },
        ...ifDefined(deviceScaleFactor, (dpr) => ({ devicePixelRatio: dpr })),
      })
      .catch(() => {});
  };

  const cleanupResources = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await client.send("session.end", {}).catch(() => {});
    await client.disconnect().catch(() => {});
    if (launchedHandle) {
      await launchedHandle.close().catch(() => {});
    }
  };

  const ensureInterceptRegistered = async (): Promise<void> => {
    if (interceptIds.length > 0) return;
    const res = await client
      .send("network.addIntercept", { phases: ["beforeRequestSent"] })
      .catch(() => null);
    const id = res && typeof res["intercept"] === "string" ? res["intercept"] : undefined;
    if (id) interceptIds.push(id);
  };

  const clearIntercepts = async (): Promise<void> => {
    routeRules.length = 0;
    const ids = interceptIds.splice(0, interceptIds.length);
    for (const intercept of ids) {
      await client.send("network.removeIntercept", { intercept }).catch(() => {});
    }
  };

  const fulfillInterceptedRequest = async (
    requestId: string,
    resp: BrowserMockResponse,
  ): Promise<void> => {
    const body = buildMockResponseBody(resp);
    await client
      .send("network.provideResponse", {
        request: requestId,
        statusCode: resp.status ?? 200,
        reasonPhrase: resp.status && resp.status >= 400 ? "Error" : "OK",
        headers: uncheckedCast<BidiJsonObject[]>(toBidiHeaders(resp)),
        ...ifDefined(body, (b) => ({ body: b })),
      })
      .catch(() => {});
  };

  const handleBlockedRequest = async (
    requestId: string,
    reqInfo: BrowserRequestInfo,
  ): Promise<void> => {
    const matched = routeRules.toReversed().filter((r) => matchUrl(r.matcher, reqInfo.url));
    if (matched.length === 0) {
      await client.send("network.continueRequest", { request: requestId }).catch(() => {});
      return;
    }
    const runRule = async (idx: number): Promise<void> => {
      const rule = matched[idx];
      if (!rule) {
        await client.send("network.continueRequest", { request: requestId }).catch(() => {});
        return;
      }
      if (rule.kind === "block") {
        await client.send("network.failRequest", { request: requestId }).catch(() => {});
        return;
      }
      if (rule.kind === "mock") {
        await fulfillInterceptedRequest(requestId, rule.response ?? { status: 200 });
        return;
      }
      if (!rule.handler) {
        await runRule(idx + 1);
        return;
      }
      const route: BrowserRoute = {
        request: () => reqInfo,
        continue: async () => {
          await client.send("network.continueRequest", { request: requestId }).catch(() => {});
        },
        fallback: async () => {
          await runRule(idx + 1);
        },
        abort: async () => {
          await client.send("network.failRequest", { request: requestId }).catch(() => {});
        },
        fulfill: async (resp) => {
          await fulfillInterceptedRequest(requestId, resp);
        },
        fetch: async () => ({
          url: reqInfo.url,
          status: 200,
          statusText: "OK",
          headers: {},
        }),
      };
      await rule.handler(route);
    };
    await runRule(0);
  };

  const wireEventListeners = (): void => {
    client.onEvent("log.entryAdded", (params) => {
      const text = typeof params["text"] === "string" ? params["text"] : "";
      const level = typeof params["level"] === "string" ? params["level"] : "info";
      const type = typeof params["type"] === "string" ? params["type"] : "console";
      if (type === "javascript" && level === "error") {
        jsErrors.push(maskError({ message: text }));
      } else {
        const args = params["args"];
        consoleLogs.push(
          maskLog({
            type: level,
            text,
            ...ifDefined(Array.isArray(args) ? args.length : undefined, (argumentCount) => ({
              argumentCount,
            })),
            timestampMs: Date.now(),
          }),
        );
      }
    });

    client.onEvent("browsingContext.navigationStarted", (params) => {
      if (typeof params["url"] === "string" && params["url"]) {
        navigationUrls.push(params["url"]);
      }
    });

    client.onEvent("browsingContext.load", (params) => {
      if (typeof params["url"] === "string" && params["url"]) {
        currentUrl = params["url"];
        isAtBlank = currentUrl === "about:blank";
      }
    });

    client.onEvent("network.beforeRequestSent", (params) => {
      const requestObj = params["request"];
      if (!isRecord(requestObj)) return;
      const url = typeof requestObj["url"] === "string" ? requestObj["url"] : "";
      const requestId = typeof requestObj["request"] === "string" ? requestObj["request"] : "";
      const method = typeof requestObj["method"] === "string" ? requestObj["method"] : "GET";
      const headers = parseBidiHeadersToRecord(requestObj["headers"]);
      const reqInfo: BrowserRequestInfo = {
        url,
        method,
        headers,
        postData: () => null,
        postDataJSON: () => uncheckedCast(parseJsonOrNull(null)),
      };
      for (const listener of requestListeners) {
        try {
          listener(reqInfo);
        } catch {
          // isolate listener errors
        }
      }
      if (params["isBlocked"] === true && requestId) {
        void handleBlockedRequest(requestId, reqInfo);
      }
    });
  };

  const evaluateRaw = async <T = unknown>(
    script: string | ((...args: never[]) => T),
    args: readonly unknown[] = [],
  ): Promise<T> => {
    const context = requireContextId();
    const res =
      typeof script === "function"
        ? await client.send("script.callFunction", {
            functionDeclaration: script.toString(),
            arguments: args.map((arg) => toBidiLocalValue(arg)),
            target: { context },
            awaitPromise: true,
            resultOwnership: "none",
          })
        : await client.send("script.evaluate", {
            expression: script,
            target: { context },
            awaitPromise: true,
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
  };

  const closeExtraTabs = async (): Promise<void> => {
    if (tabs.length <= 1) return;
    const extras = tabs.slice(1);
    tabs = tabs.slice(0, 1);
    activeTabIndex = 0;
    const primary = tabs[0];
    if (primary) client.setContextId(primary.contextId);
    for (const extra of extras) {
      await client.send("browsingContext.close", { context: extra.contextId }).catch(() => {});
    }
  };

  const navigateTo = async (
    targetUrl: string,
    wait: "none" | "interactive" | "complete" = defaultWait,
  ): Promise<void> => {
    const context = requireContextId();
    await client.send("browsingContext.navigate", { context, url: targetUrl, wait });
    currentUrl = targetUrl;
    isAtBlank = targetUrl === "about:blank";
    navigationUrls.push(targetUrl);
    lastNavigationStatus = targetUrl.startsWith("http") ? 200 : null;
  };

  const resetFreshContext = async (): Promise<void> => {
    const prevUserContext = activeUserContextId;
    const prevTabs = [...tabs];
    const createdCtx = await client.send("browser.createUserContext", {});
    const newUserContext =
      typeof createdCtx["userContext"] === "string" ? createdCtx["userContext"] : undefined;
    const createdTab = await client.send("browsingContext.create", {
      type: "tab",
      ...ifTruthy(newUserContext, (uc) => ({ userContext: uc })),
    });
    const newContextId =
      typeof createdTab["context"] === "string" ? createdTab["context"] : undefined;
    if (!newContextId) {
      throw new Error("BiDi browsingContext.create did not return a context ID");
    }
    activeUserContextId = newUserContext;
    tabs = [{ tabId: `tab-${nextTabSeq++}`, contextId: newContextId }];
    activeTabIndex = 0;
    client.setContextId(newContextId);
    await applyViewport();

    if (prevUserContext) {
      await client
        .send("browser.removeUserContext", { userContext: prevUserContext })
        .catch(() => {});
    } else {
      for (const oldTab of prevTabs) {
        await client.send("browsingContext.close", { context: oldTab.contextId }).catch(() => {});
      }
    }
    currentUrl = "about:blank";
    isAtBlank = true;
    hydratedResetReadyOrigin = null;
  };

  const resetHotCacheContext = async (): Promise<void> => {
    await closeExtraTabs();
    if (!isAtBlank) {
      await evaluateRaw(BIDI_WIPE_STORAGE_SCRIPT).catch(() => {});
    }
    await client.send("storage.deleteCookies", {}).catch(() => {});
    if (!isAtBlank) {
      await navigateTo("about:blank", "complete").catch(() => {});
    }
    currentUrl = "about:blank";
    isAtBlank = true;
    hydratedResetReadyOrigin = null;
  };

  const resetHydratedContext = async (): Promise<void> => {
    await closeExtraTabs();
    await client.send("storage.deleteCookies", {}).catch(() => {});
    if (isAtBlank) {
      hydratedResetReadyOrigin = null;
      return;
    }
    const customReset = options.hydratedResetScript;
    const hookSnippet = customReset
      ? `await (${customReset}); ranHook = true;`
      : `if (typeof window.__spanaReset === "function") { await window.__spanaReset(); ranHook = true; }`;
    const res = await evaluateRaw<{ ranHook?: boolean; origin?: string | null } | null>(
      `(async () => {
        ${UNINSTALL_CLOCK_SNIPPET}
        try { window.localStorage.clear(); } catch {}
        try { window.sessionStorage.clear(); } catch {}
        try {
          if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
            const dbs = await indexedDB.databases();
            for (const db of dbs) {
              if (db && db.name) indexedDB.deleteDatabase(db.name);
            }
          }
        } catch {}
        try {
          if (typeof caches !== "undefined" && typeof caches.keys === "function") {
            const keys = await caches.keys();
            await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
          }
        } catch {}
        let ranHook = false;
        ${hookSnippet}
        const origin = location.protocol === "http:" || location.protocol === "https:" ? location.origin : null;
        return { ranHook, origin };
      })()`,
    ).catch(() => null);
    hydratedResetReadyOrigin = res?.ranHook && typeof res.origin === "string" ? res.origin : null;
  };

  const performPointerActions = async (actions: BidiJsonObject[]): Promise<void> => {
    let context = requireContextId();
    let dispatchedActions = actions;
    const xFrame = domChannel.lastCrossOriginFrame;
    const firstMove = actions.find(
      (a) =>
        a["type"] === "pointerMove" && typeof a["x"] === "number" && typeof a["y"] === "number",
    );
    if (
      xFrame &&
      firstMove &&
      typeof firstMove["x"] === "number" &&
      typeof firstMove["y"] === "number" &&
      firstMove["x"] >= xFrame.offsetX &&
      firstMove["x"] <= xFrame.offsetX + xFrame.width &&
      firstMove["y"] >= xFrame.offsetY &&
      firstMove["y"] <= xFrame.offsetY + xFrame.height
    ) {
      context = xFrame.contextId;
      const dx = Math.round(xFrame.offsetX);
      const dy = Math.round(xFrame.offsetY);
      dispatchedActions = actions.map((a) =>
        a["type"] === "pointerMove" && typeof a["x"] === "number" && typeof a["y"] === "number"
          ? { ...a, x: Math.max(0, a["x"] - dx), y: Math.max(0, a["y"] - dy) }
          : a,
      );
    }
    await client.send("input.performActions", {
      context,
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: dispatchedActions,
        },
      ],
    });
  };

  const performKeyActions = async (actions: BidiJsonObject[]): Promise<void> => {
    const context = requireContextId();
    await client.send("input.performActions", {
      context,
      actions: [{ type: "key", id: "keyboard", actions }],
    });
  };

  // Connect WebSocket and perform WebDriver BiDi session handshake
  yield* Effect.tryPromise({
    try: async () => {
      await client.connect();
      await client.send("session.new", {
        capabilities: { alwaysMatch: { webSocketUrl: true } },
      });
      const tree = await client.send("browsingContext.getTree", {}).catch(() => ({}));
      const discovered = extractFirstContextId(tree);
      let initialContextId = discovered.contextId;
      if (!initialContextId) {
        const created = await client.send("browsingContext.create", { type: "tab" });
        initialContextId = typeof created["context"] === "string" ? created["context"] : undefined;
      }
      if (!initialContextId) {
        throw new Error("Could not discover or create an initial BiDi browsing context");
      }
      client.setContextId(initialContextId);
      tabs = [{ tabId: `tab-${nextTabSeq++}`, contextId: initialContextId }];
      activeTabIndex = 0;
      currentUrl = discovered.url ?? "about:blank";
      isAtBlank = currentUrl === "about:blank";

      wireEventListeners();
      await client
        .subscribe([
          "log.entryAdded",
          "network.beforeRequestSent",
          "browsingContext.navigationStarted",
          "browsingContext.load",
        ])
        .catch(() => {});
      await applyViewport();
    },
    catch: (e) => makeBidiError("session handshake", e),
  }).pipe(
    Effect.tapError(() =>
      Effect.promise(async () => {
        await cleanupResources();
      }),
    ),
  );

  const tryBidi = <A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> =>
    Effect.tryPromise({
      try: fn,
      catch: (e) => makeBidiError(label, e),
    });

  const service: RawDriverService = {
    domChannel,

    beginFlow: () =>
      tryBidi("beginFlow", async () => {
        domChannel.clearLastCrossOriginFrame();
        consoleLogs.length = 0;
        jsErrors.length = 0;
        navigationUrls.length = 0;
        await clearIntercepts();
        if (contextIsolation === "fresh") {
          await resetFreshContext();
        } else if (contextIsolation === "hydrated") {
          await resetHydratedContext();
        } else {
          await resetHotCacheContext();
        }
      }),

    dumpHierarchy: tryBidi("dumpHierarchy", async () => {
      const raw = await evaluateRaw<string | undefined>(CDP_DUMP_HIERARCHY_SCRIPT);
      return typeof raw === "string"
        ? raw
        : JSON.stringify({ bounds: { x: 0, y: 0, width, height }, children: [] });
    }),

    tapAtCoordinate: (x, y) =>
      tryBidi("tapAtCoordinate", async () => {
        finiteBidiGestureValue(x);
        finiteBidiGestureValue(y);
        const px = Math.round(x);
        const py = Math.round(y);
        lastMouseX = px;
        lastMouseY = py;
        await performPointerActions([
          { type: "pointerMove", duration: 0, x: px, y: py },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ]);
      }),

    doubleTapAtCoordinate: (x, y) =>
      tryBidi("doubleTapAtCoordinate", async () => {
        finiteBidiGestureValue(x);
        finiteBidiGestureValue(y);
        const px = Math.round(x);
        const py = Math.round(y);
        lastMouseX = px;
        lastMouseY = py;
        await performPointerActions([
          { type: "pointerMove", duration: 0, x: px, y: py },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ]);
      }),

    longPressAtCoordinate: (x, y, duration) =>
      tryBidi("longPressAtCoordinate", async () => {
        finiteBidiGestureValue(x);
        finiteBidiGestureValue(y);
        finiteBidiGestureValue(duration);
        const px = Math.round(x);
        const py = Math.round(y);
        lastMouseX = px;
        lastMouseY = py;
        await performPointerActions([
          { type: "pointerMove", duration: 0, x: px, y: py },
          { type: "pointerDown", button: 0 },
          { type: "pause", duration: Math.max(0, Math.round(duration)) },
          { type: "pointerUp", button: 0 },
        ]);
      }),

    swipe: (startX, startY, endX, endY, duration) =>
      tryBidi("swipe", async () => {
        finiteBidiGestureValue(startX);
        finiteBidiGestureValue(startY);
        finiteBidiGestureValue(endX);
        finiteBidiGestureValue(endY);
        finiteBidiGestureValue(duration);
        const sx = Math.round(startX);
        const sy = Math.round(startY);
        const ex = Math.round(endX);
        const ey = Math.round(endY);
        lastMouseX = ex;
        lastMouseY = ey;
        await performPointerActions([
          { type: "pointerMove", duration: 0, x: sx, y: sy },
          { type: "pointerDown", button: 0 },
          { type: "pointerMove", duration: Math.max(0, Math.round(duration)), x: ex, y: ey },
          { type: "pointerUp", button: 0 },
        ]);
      }),

    hoverAtCoordinate: (x, y, opts) =>
      tryBidi("hoverAtCoordinate", async () => {
        const px = Math.round(x);
        const py = Math.round(y);
        lastMouseX = px;
        lastMouseY = py;
        await performPointerActions([
          { type: "pointerMove", duration: opts?.steps ? opts.steps * 16 : 0, x: px, y: py },
        ]);
      }),

    mouseDown: (x, y, opts) =>
      tryBidi("mouseDown", async () => {
        const resolved = resolveMouseInputArgs(x, y, opts, lastMouseX, lastMouseY);
        lastMouseX = resolved.targetX;
        lastMouseY = resolved.targetY;
        const actions: BidiJsonObject[] = [];
        if (resolved.hasExplicitCoords) {
          actions.push({
            type: "pointerMove",
            duration: 0,
            x: Math.round(resolved.targetX),
            y: Math.round(resolved.targetY),
          });
        }
        actions.push({ type: "pointerDown", button: buttonIndex(resolved.button) });
        await performPointerActions(actions);
      }),

    mouseUp: (x, y, opts) =>
      tryBidi("mouseUp", async () => {
        const resolved = resolveMouseInputArgs(x, y, opts, lastMouseX, lastMouseY);
        lastMouseX = resolved.targetX;
        lastMouseY = resolved.targetY;
        const actions: BidiJsonObject[] = [];
        if (resolved.hasExplicitCoords) {
          actions.push({
            type: "pointerMove",
            duration: 0,
            x: Math.round(resolved.targetX),
            y: Math.round(resolved.targetY),
          });
        }
        actions.push({ type: "pointerUp", button: buttonIndex(resolved.button) });
        await performPointerActions(actions);
      }),

    mouseWheel: (x, y, deltaX, deltaY) =>
      tryBidi("mouseWheel", async () => {
        const context = requireContextId();
        await client.send("input.performActions", {
          context,
          actions: [
            {
              type: "wheel",
              id: "wheel",
              actions: [
                {
                  type: "scroll",
                  x: Math.round(x),
                  y: Math.round(y),
                  deltaX: Math.round(deltaX),
                  deltaY: Math.round(deltaY),
                },
              ],
            },
          ],
        });
      }),

    inputText: (text) =>
      tryBidi("inputText", async () => {
        if (!text) return;
        const actions: BidiJsonObject[] = [];
        for (const ch of text) {
          actions.push({ type: "keyDown", value: ch });
          actions.push({ type: "keyUp", value: ch });
        }
        await performKeyActions(actions);
      }),

    typeText: (text, opts) =>
      tryBidi("typeText", async () => {
        if (!text) return;
        const delay = Math.max(0, Math.round(opts?.delay ?? 0));
        const actions: BidiJsonObject[] = [];
        for (const ch of text) {
          actions.push({ type: "keyDown", value: ch });
          if (delay > 0) actions.push({ type: "pause", duration: delay });
          actions.push({ type: "keyUp", value: ch });
        }
        await performKeyActions(actions);
      }),

    pressKey: (key) =>
      tryBidi("pressKey", async () => {
        await performKeyActions(buildKeyComboActions(key));
      }),

    keyDown: (key) =>
      tryBidi("keyDown", async () => {
        await performKeyActions([{ type: "keyDown", value: normalizeKeyToken(key) }]);
      }),

    keyUp: (key) =>
      tryBidi("keyUp", async () => {
        await performKeyActions([{ type: "keyUp", value: normalizeKeyToken(key) }]);
      }),

    hideKeyboard: Effect.void,

    takeScreenshot: tryBidi("takeScreenshot", async () => client.captureScreenshot()),

    takeVisualScreenshot: tryBidi("takeVisualScreenshot", async () => client.captureScreenshot()),

    takeFullPageScreenshot: () =>
      tryBidi("takeFullPageScreenshot", async () => {
        const context = requireContextId();
        const res = await client.send("browsingContext.captureScreenshot", {
          context,
          origin: "document",
        });
        return new Uint8Array(
          Buffer.from(typeof res["data"] === "string" ? res["data"] : "", "base64"),
        );
      }),

    takeClippedScreenshot: (clip) =>
      tryBidi("takeClippedScreenshot", async () => {
        const context = requireContextId();
        const res = await client.send("browsingContext.captureScreenshot", {
          context,
          clip: {
            type: "box",
            x: clip.x,
            y: clip.y,
            width: clip.width,
            height: clip.height,
          },
        });
        return new Uint8Array(
          Buffer.from(typeof res["data"] === "string" ? res["data"] : "", "base64"),
        );
      }),

    getDeviceInfo: Effect.sync(() => ({
      platform: "web" as const,
      deviceId: activeUserContextId ?? "bidi-firefox",
      name: "Firefox (WebDriver BiDi)",
      isEmulator: false,
      screenWidth: width,
      screenHeight: height,
      driverType: "bidi" as const,
    })),

    setViewport: (size) =>
      tryBidi("setViewport", async () => {
        width = size.width;
        height = size.height;
        if (size.deviceScaleFactor !== undefined) {
          deviceScaleFactor = size.deviceScaleFactor;
        }
        await applyViewport();
      }),

    launchApp: (bundleId, opts) =>
      tryBidi("launchApp", async () => {
        const rawTarget = opts?.deepLink ?? (bundleId || baseUrl);
        const targetUrl = isDirectNavigationUrl(rawTarget)
          ? rawTarget
          : resolveAgainstBaseUrl(rawTarget, baseUrl);
        if (opts?.clearState) {
          await client.send("storage.deleteCookies", {}).catch(() => {});
          if (!isAtBlank) {
            await evaluateRaw(BIDI_WIPE_STORAGE_SCRIPT).catch(() => {});
          }
          hydratedResetReadyOrigin = null;
        }
        const targetOrigin = parseOrigin(targetUrl);
        if (
          contextIsolation === "hydrated" &&
          hydratedResetReadyOrigin &&
          !opts?.deepLink &&
          !isAtBlank &&
          targetOrigin === hydratedResetReadyOrigin
        ) {
          return;
        }
        await navigateTo(targetUrl, "complete");
      }),

    stopApp: () => Effect.void,

    killApp: () => tryBidi("killApp", cleanupResources),

    clearAppState: () =>
      tryBidi("clearAppState", async () => {
        await client.send("storage.deleteCookies", {}).catch(() => {});
        if (!isAtBlank) {
          await evaluateRaw(BIDI_WIPE_STORAGE_SCRIPT).catch(() => {});
        }
      }),

    openLink: (url) =>
      tryBidi("openLink", async () => {
        const targetUrl = isDirectNavigationUrl(url) ? url : resolveAgainstBaseUrl(url, baseUrl);
        await navigateTo(targetUrl, "complete");
      }),

    back: tryBidi("back", async () => {
      const context = requireContextId();
      await client.send("browsingContext.traverseHistory", { context, delta: -1 });
    }),

    forward: () =>
      tryBidi("forward", async () => {
        const context = requireContextId();
        await client.send("browsingContext.traverseHistory", { context, delta: 1 });
      }),

    reload: (opts) =>
      tryBidi("reload", async () => {
        const wait =
          opts?.waitUntil === "domcontentloaded"
            ? "interactive"
            : opts?.waitUntil === "networkidle" || opts?.waitUntil === "load"
              ? "complete"
              : defaultWait;
        await client.reload(wait);
      }),

    getUrl: () =>
      tryBidi("getUrl", async () => {
        const url = await evaluateRaw<string>("window.location.href").catch(() => currentUrl);
        currentUrl = url;
        isAtBlank = url === "about:blank";
        return url;
      }),

    getNavigationUrls: () => [...navigationUrls],
    getLastNavigationStatus: () => lastNavigationStatus,

    waitForLoadState: () =>
      tryBidi("waitForLoadState", async () => {
        await evaluateRaw(
          `new Promise((resolve) => {
            if (document.readyState === "complete") { resolve(true); return; }
            window.addEventListener("load", () => resolve(true), { once: true });
            ${PAGE_NATIVE}.setTimeout(() => resolve(true), ${options.navigationTimeout ?? 30_000});
          })`,
        );
      }),

    evaluate: <T = unknown>(script: string | ((...args: never[]) => T), ...args: unknown[]) =>
      tryBidi("evaluate", async () => evaluateRaw<T>(script, args)),

    getAriaSnapshot: (selector) =>
      tryBidi("getAriaSnapshot", async () => {
        const res = await evaluateRaw<string>(buildDomAriaSnapshotScript(selector));
        return typeof res === "string" ? res : "";
      }),

    getCookies: (urls) =>
      tryBidi("getCookies", async () => {
        const res = await client.send("storage.getCookies", {});
        const cookies = extractBidiCookies(res["cookies"]);
        if (!urls || urls.length === 0) return cookies;
        return cookies.filter((c) => {
          if (!c.domain) return true;
          const bare = c.domain.replace(/^\./, "");
          return urls.some((u) => {
            try {
              const host = new URL(u).hostname;
              return host === bare || host.endsWith(`.${bare}`);
            } catch {
              return false;
            }
          });
        });
      }),

    setCookies: (cookies) =>
      tryBidi("setCookies", async () => {
        for (const cookie of cookies) {
          await client.send("storage.setCookie", toBidiSetCookiePayload(cookie));
        }
      }),

    clearCookies: () =>
      tryBidi("clearCookies", async () => {
        await client.send("storage.deleteCookies", {});
      }),

    newTab: (url) =>
      tryBidi("newTab", async () => {
        const created = await client.send("browsingContext.create", {
          type: "tab",
          ...ifTruthy(activeUserContextId, (uc) => ({ userContext: uc })),
        });
        const newContextId =
          typeof created["context"] === "string" ? created["context"] : undefined;
        if (!newContextId) {
          throw new Error("browsingContext.create returned no context ID");
        }
        const tabId = `tab-${nextTabSeq++}`;
        tabs.push({ tabId, contextId: newContextId });
        activeTabIndex = tabs.length - 1;
        client.setContextId(newContextId);
        await applyViewport();
        if (url) {
          await navigateTo(
            isDirectNavigationUrl(url) ? url : resolveAgainstBaseUrl(url, baseUrl),
            "complete",
          );
        }
        return tabId;
      }),

    switchToTab: (index) =>
      tryBidi("switchToTab", async () => {
        const entry = tabs[index];
        if (!entry) {
          throw new Error(`Tab index ${index} out of range (open tabs: ${tabs.length})`);
        }
        activeTabIndex = index;
        client.setContextId(entry.contextId);
        await client.send("browsingContext.activate", { context: entry.contextId });
      }),

    closeTab: () =>
      tryBidi("closeTab", async () => {
        const current = tabs[activeTabIndex];
        if (!current) return;
        await client.send("browsingContext.close", { context: current.contextId });
        tabs.splice(activeTabIndex, 1);
        if (tabs.length === 0) {
          const created = await client.send("browsingContext.create", {
            type: "tab",
            ...ifTruthy(activeUserContextId, (uc) => ({ userContext: uc })),
          });
          const replacementId =
            typeof created["context"] === "string" ? created["context"] : undefined;
          if (!replacementId) return;
          tabs.push({ tabId: `tab-${nextTabSeq++}`, contextId: replacementId });
          activeTabIndex = 0;
          client.setContextId(replacementId);
          return;
        }
        activeTabIndex = Math.max(0, Math.min(activeTabIndex, tabs.length - 1));
        const fallback = tabs[activeTabIndex];
        if (fallback) {
          client.setContextId(fallback.contextId);
          await client
            .send("browsingContext.activate", { context: fallback.contextId })
            .catch(() => {});
        }
      }),

    getTabIds: () => Effect.sync(() => tabs.map((t) => t.tabId)),

    mockNetwork: (matcher, response) =>
      tryBidi("mockNetwork", async () => {
        await ensureInterceptRegistered();
        routeRules.push({ kind: "mock", matcher, response });
      }),

    blockNetwork: (matcher) =>
      tryBidi("blockNetwork", async () => {
        await ensureInterceptRegistered();
        routeRules.push({ kind: "block", matcher });
      }),

    route: (matcher, handler) =>
      tryBidi("route", async () => {
        await ensureInterceptRegistered();
        routeRules.push({ kind: "handler", matcher, handler });
      }),

    unroute: (matcher, handler) =>
      tryBidi("unroute", async () => {
        for (let i = routeRules.length - 1; i >= 0; i--) {
          const rule = routeRules[i];
          if (!rule) continue;
          if (!matchersEqual(rule.matcher, matcher)) continue;
          if (handler && rule.handler !== handler) continue;
          routeRules.splice(i, 1);
        }
        if (routeRules.length === 0) {
          await clearIntercepts();
        }
      }),

    clearNetworkMocks: () => tryBidi("clearNetworkMocks", clearIntercepts),

    onRequest: (listener) => {
      requestListeners.add(listener);
      return () => {
        requestListeners.delete(listener);
      };
    },

    getConsoleLogs: () => Effect.sync(() => consoleLogs.map(maskLog)),
    getJSErrors: () => Effect.sync(() => jsErrors.map(maskError)),

    getContexts: () => Effect.sync(() => tabs.map((t) => t.contextId)),
    getCurrentContext: () => Effect.sync(() => client.contextId ?? ""),
    setContext: (contextId) =>
      tryBidi("setContext", async () => {
        const idx = tabs.findIndex((t) => t.contextId === contextId);
        if (idx >= 0) activeTabIndex = idx;
        client.setContextId(contextId);
        await client.send("browsingContext.activate", { context: contextId }).catch(() => {});
      }),
  };

  return service;
});

/**
 * Create a standalone direct W3C WebDriver BiDi browser driver (zero `playwright-core`
 * dependency) targeting Firefox or any WebDriver BiDi endpoint.
 */
function finiteBidiGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("BiDi gesture coordinates and durations must be finite");
  }
  return value;
}

export function createBidiBrowserDriver(
  options: BidiBrowserDriverOptions = {},
): Effect.Effect<RawDriverService, DriverError> {
  return makeBidiBrowserDriver(options);
}
