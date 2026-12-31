import { spawn, type ChildProcess } from "node:child_process";
import { Effect } from "effect";
import {
  buildDomAriaSnapshotScript,
  buildDomFillScript,
  buildDomFocusScript,
  buildDomFrameEvaluateScript,
  buildDomQueryScript,
  buildDomScrollIntoViewScript,
  buildDomTapScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForMatchScript,
  buildDomWaitForSelectorScript,
  buildEmbeddedEvaluateExpression,
  buildInjectedCallScript,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  SPANA_RUNTIME_MISSING_SENTINEL,
  type BatchRunResponse,
  type BatchStepOp,
  type DomChannel,
  type DomClearStorageOptions,
  type DomElementMatch,
  type DomFillOptions,
  type DomStorageEntries,
  type DomWaitForHiddenOptions,
  type DomWaitForMatchOptions,
  type DomWaitForMatchResult,
  type DomWaitForSelectorOptions,
} from "../channels/dom-channel.js";
import { ifDefined } from "../core/compact.js";
import { splitGraphemes } from "../core/graphemes.js";
import { allocateFreePort, releasePort } from "../core/port-allocator.js";
import { decodeScreenshot } from "../core/screenshot-format.js";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { DriverError, formatError } from "../errors.js";
import type { WebContextIsolation } from "../schemas/config.js";
import type { Selector } from "../schemas/selector.js";
import {
  extractErrorMessage,
  extractSessionId,
  extractValue,
  type DesktopFetchFn,
} from "./common/w3c-desktop.js";
import type { BrowserCookie, RawDriverService, RawHierarchy } from "./raw-driver.js";
import { UNINSTALL_CLOCK_SNIPPET } from "./virtual-clock.js";

const DEFAULT_SAFARIDRIVER_PATH = "/usr/bin/safaridriver";
const DEFAULT_LAUNCH_TIMEOUT_MS = 10_000;
const DEFAULT_EVALUATE_TIMEOUT_MS = 10_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const READY_POLL_INTERVAL_MS = 50;

const W3C_SPECIAL_KEYS = new Map<string, string>([
  ["enter", "\uE007"],
  ["return", "\uE006"],
  ["tab", "\uE004"],
  ["backspace", "\uE003"],
  ["delete", "\uE017"],
  ["escape", "\uE00C"],
  ["esc", "\uE00C"],
  ["space", " "],
  ["left", "\uE012"],
  ["arrowleft", "\uE012"],
  ["up", "\uE013"],
  ["arrowup", "\uE013"],
  ["right", "\uE014"],
  ["arrowright", "\uE014"],
  ["down", "\uE015"],
  ["arrowdown", "\uE015"],
  ["home", "\uE011"],
  ["end", "\uE010"],
  ["pageup", "\uE00E"],
  ["pagedown", "\uE00F"],
  ["shift", "\uE008"],
  ["control", "\uE009"],
  ["ctrl", "\uE009"],
  ["alt", "\uE00A"],
  ["option", "\uE00A"],
  ["meta", "\uE03D"],
  ["command", "\uE03D"],
  ["cmd", "\uE03D"],
]);

const DUMP_HIERARCHY_SCRIPT = `
  (function() {
    function walk(el) {
      var rect = el.getBoundingClientRect();
      var style = window.getComputedStyle(el);
      var isVisible = style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
      var attrs = {};
      for (var i = 0; i < el.attributes.length; i++) {
        var attr = el.attributes[i];
        attrs[attr.name] = attr.value;
      }
      var tag = el.tagName.toLowerCase();
      return {
        tag: tag,
        id: el.getAttribute("data-testid") || el.getAttribute("testID") || undefined,
        text: el.childNodes.length === 1 && el.childNodes[0] && el.childNodes[0].nodeType === 3
          ? (el.childNodes[0].textContent || "").trim() || undefined
          : undefined,
        value: (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")
          ? (el.value !== undefined ? String(el.value) : undefined)
          : undefined,
        accessibilityLabel: el.getAttribute("aria-label") || undefined,
        role: el.getAttribute("role") || undefined,
        bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        enabled: !el.hasAttribute("disabled"),
        visible: isVisible && rect.width > 0 && rect.height > 0,
        clickable: el.tagName === "BUTTON" || el.tagName === "A" || el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.getAttribute("role") === "button" || el.onclick !== null,
        attributes: Object.keys(attrs).length > 0 ? attrs : undefined,
        children: Array.from(el.children).map(walk),
      };
    }
    return JSON.stringify(document.body ? walk(document.body) : { bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [] });
  })()
`;

const CLEAR_ORIGIN_STORAGE_BODY = `
  try { localStorage.clear(); } catch (e) {}
  try { sessionStorage.clear(); } catch (e) {}
  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      var cacheNames = await caches.keys();
      await Promise.all(cacheNames.map(function(name) { return caches.delete(name).catch(function() { return false; }); }));
    }
  } catch (e) {}
  try {
    if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
      var dbs = await indexedDB.databases();
      await Promise.all(dbs.map(function(db) {
        if (!db || !db.name) return Promise.resolve();
        return new Promise(function(resolve) {
          try {
            var req = indexedDB.deleteDatabase(db.name);
            req.onsuccess = resolve;
            req.onerror = resolve;
            req.onblocked = resolve;
          } catch (e) { resolve(); }
        });
      }));
    }
  } catch (e) {}
`;

type SafariProcessSpawner = (executablePath: string, args: string[]) => ChildProcess;

export interface SafariWebDriverOptions {
  /** Explicit W3C WebDriver server URL. Falls back to `SAFARI_DRIVER_URL`, else spawns `/usr/bin/safaridriver`. */
  serverUrl?: string;
  /** Path to the `safaridriver` binary (default: `"/usr/bin/safaridriver"`). */
  executablePath?: string;
  /** Base URL used to resolve relative paths in `launchApp()` and `openLink()`. */
  baseUrl?: string;
  /** Request `"safari:automaticInspection"` when creating the Safari session. */
  automaticInspection?: boolean;
  /** Request `"safari:automaticProfiling"` when creating the Safari session. */
  automaticProfiling?: boolean;
  /** Flow isolation mode: `"fresh"`, `"hot-cache"` (default), or `"hydrated"`. */
  contextIsolation?: WebContextIsolation;
  /** JS expression evaluated on the live page between flows under `contextIsolation: "hydrated"`. */
  hydratedResetScript?: string;
  /** Initial viewport size applied after creating the Safari session. */
  viewport?: { width: number; height: number };
  /** Timeout in ms while waiting for spawned `safaridriver` to respond to `/status` (default: 10000). */
  launchTimeout?: number;
  /** Timeout in ms for JS evaluation calls (default: 10000). */
  evaluateTimeout?: number;
  /** Timeout in ms for page navigations (default: 30000). */
  navigationTimeout?: number;
  /** Injectable `fetch` function for unit tests. */
  fetchFn?: DesktopFetchFn;
  /** Injectable process spawner for unit tests. */
  spawnFn?: SafariProcessSpawner;
}

export interface SafariWebDriverService extends RawDriverService {
  /** Accept an open alert/confirm/prompt dialog (optionally entering prompt text). Returns `false` if no alert is open. */
  readonly acceptDialog: (promptText?: string) => Effect.Effect<boolean, DriverError>;
  /** Dismiss an open alert/confirm/prompt dialog. Returns `false` if no alert is open. */
  readonly dismissDialog: Effect.Effect<boolean, DriverError>;
  /** Read the message text of an open alert/confirm/prompt dialog, or `null` if no alert is open. */
  readonly getDialogText: Effect.Effect<string | null, DriverError>;
  /** Idempotently delete the W3C session and stop any spawned `safaridriver` child process. */
  readonly close: () => Promise<void>;
}

const DEFAULT_FETCH: DesktopFetchFn = (url, init) => fetch(url, init);

const DEFAULT_SPAWN: SafariProcessSpawner = (executablePath, args) =>
  spawn(executablePath, args, { stdio: ["ignore", "pipe", "pipe"] });

interface W3CErrorDetails {
  readonly status: number;
  readonly w3cError: string | undefined;
  readonly message: string;
}

class W3CHttpError extends Error {
  readonly status: number;
  readonly w3cError: string | undefined;

  constructor(details: W3CErrorDetails) {
    super(details.message);
    this.name = "W3CHttpError";
    this.status = details.status;
    this.w3cError = details.w3cError;
  }
}

function isRemoteAutomationError(errorCode: string | undefined, message: string): boolean {
  if (/allow remote automation|enable remote automation|safaridriver --enable/i.test(message)) {
    return true;
  }
  if (errorCode === "session not created" || /could not create a session/i.test(message)) {
    return /remote automation|automation|developer|must enable|not enabled|permission/i.test(
      message,
    );
  }
  return false;
}

function formatSessionError(err: unknown): string {
  const detail = formatError(err);
  const w3cError = err instanceof W3CHttpError ? err.w3cError : undefined;
  if (isRemoteAutomationError(w3cError, detail)) {
    return (
      `Safari Remote Automation is not enabled (${detail}). ` +
      `Run \`safaridriver --enable\` in Terminal (or open Safari and enable Develop → Allow Remote Automation).`
    );
  }
  return detail;
}

function isNoSuchAlertError(err: unknown): boolean {
  if (err instanceof W3CHttpError && err.w3cError === "no such alert") return true;
  return /no such alert/i.test(formatError(err));
}

function safariEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `Safari ${label} failed: ${formatError(e)}` }),
  });
}

function resolveTargetUrl(rawUrl: string, baseUrl: string | undefined): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawUrl)) return rawUrl;
  if (baseUrl) {
    return new URL(rawUrl, baseUrl).toString();
  }
  return rawUrl;
}

function extractHttpOrigin(url: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed) return null;
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
}

function roundedFiniteActionValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("W3C action coordinates and durations must be finite");
  }
  return Math.round(value);
}

function isAsyncEnvelope(
  value: unknown,
): value is { __spanaAsyncOk: boolean; value?: unknown; error?: unknown } {
  return isRecord(value) && typeof value["__spanaAsyncOk"] === "boolean";
}

function isLikelyAsyncScript(script: string | ((...args: never[]) => unknown)): boolean {
  const source = typeof script === "function" ? script.toString() : script;
  return /\basync\b|\bawait\b|\bnew\s+Promise\b|\.then\s*\(/.test(source);
}

function wrapAsyncScript(expr: string): string {
  return `
    var __done = arguments[arguments.length - 1];
    try {
      var __res = (function() { return (${expr}); })();
      if (__res && typeof __res.then === "function") {
        __res.then(
          function(v) { __done({ __spanaAsyncOk: true, value: v }); },
          function(e) { __done({ __spanaAsyncOk: false, error: e && e.message ? String(e.message) : String(e) }); }
        );
      } else {
        __done({ __spanaAsyncOk: true, value: __res });
      }
    } catch (e) {
      __done({ __spanaAsyncOk: false, error: e && e.message ? String(e.message) : String(e) });
    }
  `;
}

function resolveKeyValue(token: string): string {
  const mapped = W3C_SPECIAL_KEYS.get(token.trim().toLowerCase());
  if (mapped !== undefined) return mapped;
  return token;
}

function buildKeyActionsForPress(key: string): Array<{ type: "keyDown" | "keyUp"; value: string }> {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    throw new Error("Safari key combinations must not contain empty key names");
  }
  if (trimmed.includes("+") && trimmed.length > 1) {
    const plusKey = trimmed.endsWith("++");
    const prefix = plusKey ? trimmed.slice(0, -2) : trimmed;
    const parts = prefix.split("+").map((part) => part.trim());
    if (parts.some((part) => part.length === 0)) {
      throw new Error("Safari key combinations must not contain empty key names");
    }
    if (plusKey) parts.push("+");
    if (parts.length > 1) {
      const resolved = parts.map(resolveKeyValue);
      const downs = resolved.map((value) => ({ type: "keyDown" as const, value }));
      const ups = resolved.toReversed().map((value) => ({ type: "keyUp" as const, value }));
      return [...downs, ...ups];
    }
    const value = resolveKeyValue(parts[0] ?? trimmed);
    return [
      { type: "keyDown", value },
      { type: "keyUp", value },
    ];
  }
  const value = resolveKeyValue(trimmed);
  return [
    { type: "keyDown", value },
    { type: "keyUp", value },
  ];
}

function mapSameSite(raw: unknown): "Strict" | "Lax" | "None" | undefined {
  if (raw === "Strict" || raw === "Lax" || raw === "None") return raw;
  return undefined;
}

function parseW3CCookie(raw: unknown): BrowserCookie | undefined {
  if (!isRecord(raw)) return undefined;
  const name = asOptString(raw["name"]);
  const value = asOptString(raw["value"]);
  if (name === undefined || value === undefined) return undefined;
  const expires = asOptNumber(raw["expiry"]) ?? asOptNumber(raw["expires"]);
  const sameSite = mapSameSite(raw["sameSite"]);
  return {
    name,
    value,
    ...ifDefined(asOptString(raw["domain"]), (domain) => ({ domain })),
    ...ifDefined(asOptString(raw["path"]), (path) => ({ path })),
    ...ifDefined(expires, (exp) => ({ expires: exp })),
    ...ifDefined(asOptBoolean(raw["httpOnly"]), (httpOnly) => ({ httpOnly })),
    ...ifDefined(asOptBoolean(raw["secure"]), (secure) => ({ secure })),
    ...ifDefined(sameSite, (s) => ({ sameSite: s })),
  };
}

function serializeW3CCookie(cookie: BrowserCookie): Record<string, unknown> {
  return {
    name: cookie.name,
    value: cookie.value,
    ...ifDefined(cookie.domain, (domain) => ({ domain })),
    ...ifDefined(cookie.path, (path) => ({ path })),
    ...ifDefined(cookie.expires, (expiry) => ({ expiry: Math.round(expiry) })),
    ...ifDefined(cookie.httpOnly, (httpOnly) => ({ httpOnly })),
    ...ifDefined(cookie.secure, (secure) => ({ secure })),
    ...ifDefined(cookie.sameSite, (sameSite) => ({ sameSite })),
  };
}

function buildSafariCapabilities(options: SafariWebDriverOptions): Record<string, unknown> {
  return {
    browserName: "safari",
    ...ifDefined(options.automaticInspection, (v) => ({ "safari:automaticInspection": v })),
    ...ifDefined(options.automaticProfiling, (v) => ({ "safari:automaticProfiling": v })),
  };
}

function buildHydratedResetScript(customReset?: string): string {
  const hookSnippet = customReset
    ? `const hookResult = await (${customReset}); ranHook = Boolean(hookResult);`
    : `if (typeof window.__spanaReset === "function") { const hookResult = await window.__spanaReset(); ranHook = Boolean(hookResult); }`;
  return `(async function() {
    ${UNINSTALL_CLOCK_SNIPPET}
    var isHttp = location.protocol === "http:" || location.protocol === "https:";
    ${CLEAR_ORIGIN_STORAGE_BODY}
    var ranHook = false;
    try {
      ${hookSnippet}
    } catch (e) {
      return { ranHook: false, origin: null };
    }
    return { ranHook: ranHook, origin: isHttp ? location.origin : null };
  })()`;
}

function buildClearStorageScript(opts: DomClearStorageOptions = {}): string {
  const clearLocal = opts.localStorage ?? true;
  const clearSession = opts.sessionStorage ?? true;
  const clearCookies = opts.cookies ?? false;
  const clearIndexedDb = opts.indexedDB ?? true;
  return `(async function() {
    ${clearLocal ? "try { localStorage.clear(); } catch (e) {}" : ""}
    ${clearSession ? "try { sessionStorage.clear(); } catch (e) {}" : ""}
    ${
      clearCookies
        ? `try {
            var pairs = (document.cookie || "").split(";");
            for (var i = 0; i < pairs.length; i++) {
              var eq = pairs[i].indexOf("=");
              var name = (eq > -1 ? pairs[i].slice(0, eq) : pairs[i]).trim();
              if (name) document.cookie = name + "=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/";
            }
          } catch (e) {}`
        : ""
    }
    try {
      if (typeof caches !== "undefined" && typeof caches.keys === "function") {
        var names = await caches.keys();
        await Promise.all(names.map(function(n) { return caches.delete(n).catch(function() { return false; }); }));
      }
    } catch (e) {}
    ${
      clearIndexedDb
        ? `try {
            if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
              var dbs = await indexedDB.databases();
              await Promise.all(dbs.map(function(db) {
                if (!db || !db.name) return Promise.resolve();
                return new Promise(function(resolve) {
                  try {
                    var req = indexedDB.deleteDatabase(db.name);
                    req.onsuccess = resolve;
                    req.onerror = resolve;
                    req.onblocked = resolve;
                  } catch (e) { resolve(); }
                });
              }));
            }
          } catch (e) {}`
        : ""
    }
    return true;
  })()`;
}

function buildSetStorageScript(entries: DomStorageEntries): string {
  const payload = JSON.stringify(entries);
  return `(function(entries) {
    if (entries.localStorage) {
      var lk = Object.keys(entries.localStorage);
      for (var i = 0; i < lk.length; i++) localStorage.setItem(lk[i], entries.localStorage[lk[i]]);
    }
    if (entries.sessionStorage) {
      var sk = Object.keys(entries.sessionStorage);
      for (var j = 0; j < sk.length; j++) sessionStorage.setItem(sk[j], entries.sessionStorage[sk[j]]);
    }
    if (entries.cookies) {
      for (var c = 0; c < entries.cookies.length; c++) {
        var ck = entries.cookies[c];
        var str = encodeURIComponent(ck.name) + "=" + encodeURIComponent(ck.value) + ";path=" + (ck.path || "/");
        if (ck.domain) str += ";domain=" + ck.domain;
        document.cookie = str;
      }
    }
    return true;
  })(${payload})`;
}

async function waitForSafariDriverReady(
  baseUrl: string,
  fetchFn: DesktopFetchFn,
  timeoutMs: number,
  getExitInfo: () => string | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const exitInfo = getExitInfo();
    if (exitInfo !== null) {
      throw new Error(formatSessionError(new Error(`safaridriver exited early: ${exitInfo}`)));
    }
    try {
      const res = await fetchFn(`${baseUrl}/status`, { method: "GET" });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for safaridriver at ${baseUrl}/status (${formatError(lastError)})`,
  );
}

interface SafariHttpClient {
  readonly request: (
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly sessionRequest: (
    method: string,
    subpath: string,
    body?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly ensureSession: () => Promise<string>;
  readonly deleteSession: () => Promise<void>;
  readonly getSessionId: () => string | undefined;
  readonly executeSync: (script: string, args?: unknown[]) => Promise<unknown>;
  readonly executeAsync: (expr: string) => Promise<unknown>;
}

function createSafariHttpClient(
  baseUrl: string,
  capabilities: Record<string, unknown>,
  fetchFn: DesktopFetchFn,
  timeouts: { evaluateTimeout: number; navigationTimeout: number },
  viewport: { width: number; height: number } | undefined,
): SafariHttpClient {
  let sessionId: string | undefined;

  const request = async (
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> => {
    const res = await fetchFn(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      parsed = { value: text };
    }
    const value = extractValue(parsed);
    const w3cError = isRecord(value) ? asOptString(value["error"]) : undefined;
    if (!res.ok) {
      throw new W3CHttpError({
        status: res.status,
        w3cError,
        message: extractErrorMessage(
          parsed,
          text || `W3C ${method} ${path} failed (${res.status})`,
        ),
      });
    }
    if (w3cError !== undefined) {
      throw new W3CHttpError({
        status: res.status,
        w3cError,
        message: extractErrorMessage(parsed, w3cError),
      });
    }
    return parsed;
  };

  const applyInitialSessionConfig = async (sid: string): Promise<void> => {
    await request("POST", `/session/${encodeURIComponent(sid)}/timeouts`, {
      script: timeouts.evaluateTimeout,
      pageLoad: timeouts.navigationTimeout,
    }).catch(() => undefined);
    if (viewport) {
      await request("POST", `/session/${encodeURIComponent(sid)}/window/rect`, {
        width: Math.round(viewport.width),
        height: Math.round(viewport.height),
      }).catch(() => undefined);
    }
  };

  const ensureSession = async (): Promise<string> => {
    if (sessionId) return sessionId;
    let payload: unknown;
    try {
      payload = await request("POST", "/session", {
        capabilities: { alwaysMatch: capabilities },
      });
    } catch (err) {
      throw new Error(formatSessionError(err), { cause: err });
    }
    const sid = extractSessionId(payload);
    if (!sid) {
      throw new Error("Safari WebDriver session creation returned no sessionId");
    }
    sessionId = sid;
    await applyInitialSessionConfig(sid);
    return sid;
  };

  const sessionRequest = async (
    method: string,
    subpath: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> => {
    const sid = await ensureSession();
    return request(method, `/session/${encodeURIComponent(sid)}${subpath}`, body);
  };

  const deleteSession = async (): Promise<void> => {
    if (!sessionId) return;
    const sid = sessionId;
    sessionId = undefined;
    await request("DELETE", `/session/${encodeURIComponent(sid)}`).catch(() => undefined);
  };

  const executeSync = async (script: string, args: unknown[] = []): Promise<unknown> => {
    const payload = await sessionRequest("POST", "/execute/sync", { script, args });
    return extractValue(payload);
  };

  const executeAsync = async (expr: string): Promise<unknown> => {
    const payload = await sessionRequest("POST", "/execute/async", {
      script: wrapAsyncScript(expr),
      args: [],
    });
    const raw = extractValue(payload);
    if (isAsyncEnvelope(raw)) {
      if (!raw.__spanaAsyncOk) {
        throw new Error(formatError(raw.error ?? "Async script rejected"));
      }
      return raw.value;
    }
    return raw;
  };

  return {
    request,
    sessionRequest,
    ensureSession,
    deleteSession,
    getSessionId: () => sessionId,
    executeSync,
    executeAsync,
  };
}

function createSafariDomChannel(
  client: SafariHttpClient,
  evaluateScript: <T = unknown>(
    script: string | ((...args: never[]) => T),
    ...args: unknown[]
  ) => Promise<T>,
  defaultTimeoutMs: number,
): DomChannel {
  return {
    kind: "safaridriver",
    isConnected: () => client.getSessionId() !== undefined,
    connect: async () => {
      await client.ensureSession();
    },
    disconnect: async () => {
      // Lifecycle is owned by the driver's close().
    },
    evaluate: evaluateScript,
    evaluateInFrame: async <T = unknown>(
      frameSelector: Selector,
      script: string | ((doc: never, win: never, ...args: never[]) => T),
      ...args: unknown[]
    ): Promise<T> => {
      const expr = buildDomFrameEvaluateScript(frameSelector, script, args);
      const res = await evaluateScript(expr);
      if (!isRecord(res) || !res["__spanaFrameEvalOk"]) {
        throw new Error("Target iframe was not found or is cross-origin");
      }
      return uncheckedCast<T>(res["value"]);
    },
    query: async (selector: Selector): Promise<DomElementMatch[]> => {
      const result = await client.executeSync(`return (${buildDomQueryScript(selector)});`);
      return Array.isArray(result) ? uncheckedCast<DomElementMatch[]>(result) : [];
    },
    waitForSelector: async (
      selector: Selector,
      opts?: DomWaitForSelectorOptions,
    ): Promise<DomElementMatch[]> => {
      const result = await client.executeAsync(
        buildDomWaitForSelectorScript(selector, {
          timeoutMs: opts?.timeoutMs ?? defaultTimeoutMs,
          ...opts,
        }),
      );
      return Array.isArray(result) ? uncheckedCast<DomElementMatch[]>(result) : [];
    },
    waitForHidden: async (selector: Selector, opts?: DomWaitForHiddenOptions): Promise<boolean> => {
      const result = await client.executeAsync(
        buildDomWaitForHiddenScript(selector, {
          timeoutMs: opts?.timeoutMs ?? defaultTimeoutMs,
          ...opts,
        }),
      );
      return Boolean(result);
    },
    waitForMatch: async (
      selector: Selector,
      opts: DomWaitForMatchOptions,
    ): Promise<DomWaitForMatchResult> => {
      const result = await client.executeAsync(
        buildDomWaitForMatchScript(selector, {
          timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
          ...opts,
        }),
      );
      if (isRecord(result) && typeof result["matched"] === "boolean") {
        const actual = asOptString(result["actual"]);
        return actual !== undefined
          ? { matched: result["matched"], actual }
          : { matched: result["matched"] };
      }
      return { matched: false };
    },
    fillDom: async (selector: Selector, value: string, opts?: DomFillOptions): Promise<boolean> => {
      const result = await client.executeAsync(
        buildDomFillScript(selector, value, {
          timeoutMs: opts?.timeoutMs ?? defaultTimeoutMs,
          ...opts,
        }),
      );
      return Boolean(result);
    },
    tapDom: async (selector: Selector): Promise<boolean> =>
      Boolean(await client.executeSync(`return (${buildDomTapScript(selector)});`)),
    focusDom: async (selector: Selector): Promise<boolean> =>
      Boolean(await client.executeSync(`return (${buildDomFocusScript(selector)});`)),
    scrollIntoView: async (selector: Selector): Promise<DomElementMatch | null> => {
      const result = await client.executeSync(
        `return (${buildDomScrollIntoViewScript(selector)});`,
      );
      return isRecord(result) ? uncheckedCast<DomElementMatch>(result) : null;
    },
    setStorage: async (entries: DomStorageEntries): Promise<void> => {
      await client.executeSync(`return (${buildSetStorageScript(entries)});`);
    },
    clearStorage: async (opts?: DomClearStorageOptions): Promise<void> => {
      await client.executeAsync(buildClearStorageScript(opts));
    },
    reload: async (): Promise<void> => {
      await client.sessionRequest("POST", "/refresh");
    },
    runBatch: async (
      ops: readonly BatchStepOp[],
      batchTimeoutMs = defaultTimeoutMs,
    ): Promise<BatchRunResponse> => {
      const callExpr = buildInjectedCallScript("runBatch", ops, batchTimeoutMs);
      const res = await client.executeAsync(
        `var cb = arguments[arguments.length - 1]; Promise.resolve(${callExpr}).then(cb, function(e) { cb({ ok: false, failedIndex: 0, error: String(e), steps: [] }); });`,
      );
      if (res !== SPANA_RUNTIME_MISSING_SENTINEL) {
        return uncheckedCast<BatchRunResponse>(res);
      }
      await client.executeSync(SPANA_INJECTED_RUNTIME_SCRIPT);
      const retry = await client.executeAsync(
        `var cb = arguments[arguments.length - 1]; Promise.resolve(${callExpr}).then(cb, function(e) { cb({ ok: false, failedIndex: 0, error: String(e), steps: [] }); });`,
      );
      return uncheckedCast<BatchRunResponse>(retry);
    },
  };
}

function stopSpawnedProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.killed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      resolve();
    }, 1000);
    timer.unref?.();
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Create a standalone macOS Safari driver talking directly to Apple's built-in
 * `/usr/bin/safaridriver` over W3C WebDriver HTTP — zero npm dependencies and
 * zero `playwright-core`.
 */
export function createSafariWebDriver(
  options: SafariWebDriverOptions = {},
): Effect.Effect<SafariWebDriverService, DriverError> {
  return Effect.tryPromise({
    try: async (): Promise<SafariWebDriverService> => {
      const fetchFn = options.fetchFn ?? DEFAULT_FETCH;
      const spawnFn = options.spawnFn ?? DEFAULT_SPAWN;
      const launchTimeoutMs = options.launchTimeout ?? DEFAULT_LAUNCH_TIMEOUT_MS;
      const evaluateTimeoutMs = options.evaluateTimeout ?? DEFAULT_EVALUATE_TIMEOUT_MS;
      const navigationTimeoutMs = options.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
      const contextIsolation: WebContextIsolation = options.contextIsolation ?? "hot-cache";
      const explicitServerUrl = options.serverUrl ?? process.env["SAFARI_DRIVER_URL"];

      let childProcess: ChildProcess | undefined;
      let allocatedPort: number | undefined;
      let exitInfo: string | null = null;
      let serverUrl: string;

      if (explicitServerUrl) {
        serverUrl = explicitServerUrl.replace(/\/+$/, "");
      } else {
        const executablePath = options.executablePath ?? DEFAULT_SAFARIDRIVER_PATH;
        const port = await allocateFreePort(4444);
        allocatedPort = port;
        serverUrl = `http://127.0.0.1:${port}`;
        let stderrBuf = "";
        try {
          childProcess = spawnFn(executablePath, ["-p", String(port)]);
          childProcess.stderr?.on("data", (chunk: Buffer | string) => {
            stderrBuf += String(chunk);
          });
          childProcess.once("error", (err) => {
            exitInfo = formatError(err);
          });
          childProcess.once("exit", (code, signal) => {
            const detail = stderrBuf.trim() || `code=${code ?? "null"} signal=${signal ?? "null"}`;
            exitInfo = detail;
          });
          await waitForSafariDriverReady(serverUrl, fetchFn, launchTimeoutMs, () => exitInfo);
        } catch (err) {
          if (childProcess) await stopSpawnedProcess(childProcess);
          releasePort(port);
          throw err;
        }
      }

      const client = createSafariHttpClient(
        serverUrl,
        buildSafariCapabilities(options),
        fetchFn,
        { evaluateTimeout: evaluateTimeoutMs, navigationTimeout: navigationTimeoutMs },
        options.viewport,
      );

      let closePromise: Promise<void> | undefined;
      const close = (): Promise<void> => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          await client.deleteSession();
          if (childProcess) {
            await stopSpawnedProcess(childProcess);
          }
          if (allocatedPort !== undefined) {
            releasePort(allocatedPort);
          }
        })();
        return closePromise;
      };

      try {
        await client.ensureSession();
      } catch (err) {
        await close();
        throw err;
      }

      let isAtBlank = true;
      let hydratedReadyOrigin: string | null = null;
      let currentViewport = options.viewport ?? DEFAULT_VIEWPORT;

      const evaluateScript = async <T = unknown>(
        script: string | ((...args: never[]) => T),
        ...args: unknown[]
      ): Promise<T> => {
        const expr = buildEmbeddedEvaluateExpression(script, args);
        if (isLikelyAsyncScript(script)) {
          return uncheckedCast<T>(await client.executeAsync(expr));
        }
        return uncheckedCast<T>(await client.executeSync(`return (${expr});`));
      };

      const closeExtraTabs = async (): Promise<void> => {
        const handlesPayload = await client.sessionRequest("GET", "/window/handles");
        const rawHandles = extractValue(handlesPayload);
        if (!Array.isArray(rawHandles)) return;
        const handles = rawHandles.filter((h): h is string => typeof h === "string");
        if (handles.length <= 1) return;
        const primary = handles[0];
        if (!primary) return;
        for (let i = 1; i < handles.length; i++) {
          const extra = handles[i];
          if (!extra) continue;
          await client.sessionRequest("POST", "/window", { handle: extra }).catch(() => undefined);
          await client.sessionRequest("DELETE", "/window").catch(() => undefined);
        }
        await client.sessionRequest("POST", "/window", { handle: primary }).catch(() => undefined);
      };

      const getCurrentUrl = async (): Promise<string> => {
        const payload = await client.sessionRequest("GET", "/url");
        const value = extractValue(payload);
        return typeof value === "string" ? value : "";
      };

      const navigateTo = async (rawUrl: string): Promise<void> => {
        const target = resolveTargetUrl(rawUrl, options.baseUrl);
        await client.sessionRequest("POST", "/url", { url: target });
        isAtBlank = target === "about:blank";
      };

      const acceptDialog = (promptText?: string): Effect.Effect<boolean, DriverError> =>
        safariEffect("acceptDialog", async () => {
          try {
            if (promptText !== undefined) {
              await client.sessionRequest("POST", "/alert/text", { text: promptText });
            }
            await client.sessionRequest("POST", "/alert/accept", {});
            return true;
          } catch (err) {
            if (isNoSuchAlertError(err)) return false;
            throw err;
          }
        });

      const dismissDialog: Effect.Effect<boolean, DriverError> = safariEffect(
        "dismissDialog",
        async () => {
          try {
            await client.sessionRequest("POST", "/alert/dismiss", {});
            return true;
          } catch (err) {
            if (isNoSuchAlertError(err)) return false;
            throw err;
          }
        },
      );

      const getDialogText: Effect.Effect<string | null, DriverError> = safariEffect(
        "getDialogText",
        async () => {
          try {
            const payload = await client.sessionRequest("GET", "/alert/text");
            const value = extractValue(payload);
            return typeof value === "string" ? value : null;
          } catch (err) {
            if (isNoSuchAlertError(err)) return null;
            throw err;
          }
        },
      );

      const domChannel = createSafariDomChannel(client, evaluateScript, evaluateTimeoutMs);

      const service: SafariWebDriverService = {
        beginFlow: () =>
          safariEffect("beginFlow", async () => {
            if (contextIsolation === "fresh") {
              hydratedReadyOrigin = null;
              isAtBlank = true;
              await client.deleteSession();
              await client.ensureSession();
              return;
            }

            await client.ensureSession();
            await closeExtraTabs();
            await client.sessionRequest("DELETE", "/cookie").catch(() => undefined);

            if (contextIsolation === "hydrated") {
              const res = await client
                .executeAsync(buildHydratedResetScript(options.hydratedResetScript))
                .catch(() => null);
              if (isRecord(res) && res["ranHook"] && typeof res["origin"] === "string") {
                hydratedReadyOrigin = res["origin"];
                isAtBlank = false;
              } else {
                hydratedReadyOrigin = null;
              }
              return;
            }

            // Default: "hot-cache" — keep the Safari session alive while wiping state.
            hydratedReadyOrigin = null;
            await client.executeAsync(buildClearStorageScript()).catch(() => undefined);
            const currentUrl = await getCurrentUrl().catch(() => "");
            if (currentUrl !== "about:blank") {
              await client.sessionRequest("POST", "/url", { url: "about:blank" });
            }
            isAtBlank = true;
          }),

        dumpHierarchy: safariEffect("dumpHierarchy", async (): Promise<RawHierarchy> => {
          const result = await client.executeSync(`return (${DUMP_HIERARCHY_SCRIPT});`);
          return typeof result === "string" ? result : JSON.stringify(result);
        }),

        tapAtCoordinate: (x, y) =>
          safariEffect("tapAtCoordinate", async () => {
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "pointer",
                  id: "mouse",
                  parameters: { pointerType: "mouse" },
                  actions: [
                    {
                      type: "pointerMove",
                      duration: 0,
                      x: roundedFiniteActionValue(x),
                      y: roundedFiniteActionValue(y),
                    },
                    { type: "pointerDown", button: 0 },
                    { type: "pause", duration: 10 },
                    { type: "pointerUp", button: 0 },
                  ],
                },
              ],
            });
          }),

        doubleTapAtCoordinate: (x, y) =>
          safariEffect("doubleTapAtCoordinate", async () => {
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "pointer",
                  id: "mouse",
                  parameters: { pointerType: "mouse" },
                  actions: [
                    {
                      type: "pointerMove",
                      duration: 0,
                      x: roundedFiniteActionValue(x),
                      y: roundedFiniteActionValue(y),
                    },
                    { type: "pointerDown", button: 0 },
                    { type: "pointerUp", button: 0 },
                    { type: "pause", duration: 25 },
                    { type: "pointerDown", button: 0 },
                    { type: "pointerUp", button: 0 },
                  ],
                },
              ],
            });
          }),

        longPressAtCoordinate: (x, y, duration) =>
          safariEffect("longPressAtCoordinate", async () => {
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "pointer",
                  id: "mouse",
                  parameters: { pointerType: "mouse" },
                  actions: [
                    {
                      type: "pointerMove",
                      duration: 0,
                      x: roundedFiniteActionValue(x),
                      y: roundedFiniteActionValue(y),
                    },
                    { type: "pointerDown", button: 0 },
                    { type: "pause", duration: Math.max(0, roundedFiniteActionValue(duration)) },
                    { type: "pointerUp", button: 0 },
                  ],
                },
              ],
            });
          }),

        swipe: (startX, startY, endX, endY, duration) =>
          safariEffect("swipe", async () => {
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "pointer",
                  id: "mouse",
                  parameters: { pointerType: "mouse" },
                  actions: [
                    {
                      type: "pointerMove",
                      duration: 0,
                      x: roundedFiniteActionValue(startX),
                      y: roundedFiniteActionValue(startY),
                    },
                    { type: "pointerDown", button: 0 },
                    {
                      type: "pointerMove",
                      duration: Math.max(0, roundedFiniteActionValue(duration)),
                      x: roundedFiniteActionValue(endX),
                      y: roundedFiniteActionValue(endY),
                    },
                    { type: "pointerUp", button: 0 },
                  ],
                },
              ],
            });
          }),

        hoverAtCoordinate: (x, y) =>
          safariEffect("hoverAtCoordinate", async () => {
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "pointer",
                  id: "mouse",
                  parameters: { pointerType: "mouse" },
                  actions: [
                    {
                      type: "pointerMove",
                      duration: 0,
                      x: roundedFiniteActionValue(x),
                      y: roundedFiniteActionValue(y),
                    },
                  ],
                },
              ],
            });
          }),

        mouseWheel: (x, y, deltaX, deltaY) =>
          safariEffect("mouseWheel", async () => {
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "wheel",
                  id: "wheel",
                  actions: [
                    {
                      type: "scroll",
                      x: roundedFiniteActionValue(x),
                      y: roundedFiniteActionValue(y),
                      deltaX: roundedFiniteActionValue(deltaX),
                      deltaY: roundedFiniteActionValue(deltaY),
                      duration: 0,
                    },
                  ],
                },
              ],
            });
          }),

        inputText: (text) =>
          safariEffect("inputText", async () => {
            const graphemes = splitGraphemes(text);
            if (graphemes.length === 0) return;
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "key",
                  id: "keyboard",
                  actions: graphemes.flatMap((ch) => [
                    { type: "keyDown", value: ch },
                    { type: "keyUp", value: ch },
                  ]),
                },
              ],
            });
          }),

        pressKey: (key) =>
          safariEffect("pressKey", async () => {
            await client.sessionRequest("POST", "/actions", {
              actions: [
                {
                  type: "key",
                  id: "keyboard",
                  actions: buildKeyActionsForPress(key),
                },
              ],
            });
          }),

        hideKeyboard: Effect.void,

        takeScreenshot: safariEffect("takeScreenshot", async (): Promise<Uint8Array> => {
          const payload = await client.sessionRequest("GET", "/screenshot");
          const value = extractValue(payload);
          if (typeof value !== "string" || value.length === 0) {
            throw new Error("Safari screenshot returned empty payload");
          }
          return Buffer.from(decodeScreenshot(value));
        }),

        getDeviceInfo: safariEffect("getDeviceInfo", async () => {
          try {
            const payload = await client.sessionRequest("GET", "/window/rect");
            const value = extractValue(payload);
            if (isRecord(value)) {
              const width = asOptNumber(value["width"]);
              const height = asOptNumber(value["height"]);
              if (width !== undefined && height !== undefined && width > 0 && height > 0) {
                currentViewport = { width: Math.round(width), height: Math.round(height) };
              }
            }
          } catch {
            // Fall back to last known viewport.
          }
          return {
            deviceId: "safari-webdriver",
            name: "Safari (WebDriver)",
            platform: "web" as const,
            isEmulator: false,
            screenWidth: currentViewport.width,
            screenHeight: currentViewport.height,
            driverType: "safaridriver" as const,
          };
        }),

        setViewport: (size) =>
          safariEffect("setViewport", async () => {
            const width = Math.round(size.width);
            const height = Math.round(size.height);
            await client.sessionRequest("POST", "/window/rect", { width, height });
            currentViewport = { width, height };
          }),

        launchApp: (bundleId, opts) =>
          safariEffect("launchApp", async () => {
            const target = resolveTargetUrl(opts?.deepLink ?? bundleId, options.baseUrl);
            const targetOrigin = extractHttpOrigin(target);
            const readyOrigin = hydratedReadyOrigin;
            hydratedReadyOrigin = null;

            if (
              contextIsolation === "hydrated" &&
              readyOrigin &&
              targetOrigin === readyOrigin &&
              !opts?.clearState &&
              !opts?.deepLink &&
              !isAtBlank
            ) {
              return;
            }

            if (opts?.clearState) {
              await client.sessionRequest("DELETE", "/cookie").catch(() => undefined);
              await client.executeAsync(buildClearStorageScript()).catch(() => undefined);
            }
            await navigateTo(target);
          }),

        stopApp: () => Effect.void,

        killApp: () => safariEffect("killApp", close),

        clearAppState: () =>
          safariEffect("clearAppState", async () => {
            await client.sessionRequest("DELETE", "/cookie").catch(() => undefined);
            await client.executeAsync(buildClearStorageScript()).catch(() => undefined);
          }),

        openLink: (url) => safariEffect("openLink", () => navigateTo(url)),

        back: safariEffect("back", async () => {
          await client.sessionRequest("POST", "/back", {});
        }),

        forward: () =>
          safariEffect("forward", async () => {
            await client.sessionRequest("POST", "/forward", {});
          }),

        reload: () =>
          safariEffect("reload", async () => {
            await client.sessionRequest("POST", "/refresh", {});
          }),

        getUrl: () => safariEffect("getUrl", getCurrentUrl),

        evaluate: <T = unknown>(
          script: string | ((...args: never[]) => T),
          ...args: unknown[]
        ): Effect.Effect<T, DriverError> =>
          safariEffect("evaluate", () => evaluateScript<T>(script, ...args)),

        getCookies: () =>
          safariEffect("getCookies", async () => {
            const payload = await client.sessionRequest("GET", "/cookie");
            const raw = extractValue(payload);
            if (!Array.isArray(raw)) return [];
            const cookies: BrowserCookie[] = [];
            for (const item of raw) {
              const parsed = parseW3CCookie(item);
              if (parsed) cookies.push(parsed);
            }
            return cookies;
          }),

        setCookies: (cookies) =>
          safariEffect("setCookies", async () => {
            for (const cookie of cookies) {
              await client.sessionRequest("POST", "/cookie", {
                cookie: serializeW3CCookie(cookie),
              });
            }
          }),

        clearCookies: () =>
          safariEffect("clearCookies", async () => {
            await client.sessionRequest("DELETE", "/cookie");
          }),

        newTab: (url) =>
          safariEffect("newTab", async () => {
            const payload = await client.sessionRequest("POST", "/window/new", { type: "tab" });
            const value = extractValue(payload);
            const handle = isRecord(value) ? asOptString(value["handle"]) : undefined;
            if (!handle) {
              throw new Error("Safari window/new returned no handle");
            }
            await client.sessionRequest("POST", "/window", { handle });
            if (url) {
              await navigateTo(url);
            }
            return handle;
          }),

        switchToTab: (index) =>
          safariEffect("switchToTab", async () => {
            const payload = await client.sessionRequest("GET", "/window/handles");
            const raw = extractValue(payload);
            if (!Array.isArray(raw)) throw new Error("Safari window/handles returned non-array");
            const handle = raw[index];
            if (typeof handle !== "string") {
              throw new Error(`Tab index ${index} out of range (${raw.length} tabs open)`);
            }
            await client.sessionRequest("POST", "/window", { handle });
          }),

        closeTab: () =>
          safariEffect("closeTab", async () => {
            await client.sessionRequest("DELETE", "/window");
            const payload = await client.sessionRequest("GET", "/window/handles");
            const raw = extractValue(payload);
            if (Array.isArray(raw) && raw.length > 0) {
              const last = raw[raw.length - 1];
              if (typeof last === "string") {
                await client.sessionRequest("POST", "/window", { handle: last });
              }
            }
          }),

        getTabIds: () =>
          safariEffect("getTabIds", async () => {
            const payload = await client.sessionRequest("GET", "/window/handles");
            const raw = extractValue(payload);
            return Array.isArray(raw) ? raw.filter((h): h is string => typeof h === "string") : [];
          }),

        getAriaSnapshot: (selector) =>
          safariEffect("getAriaSnapshot", async () => {
            const res = await client.executeSync(
              `return (${buildDomAriaSnapshotScript(selector)});`,
            );
            if (!isRecord(res) || !res["ok"] || typeof res["yaml"] !== "string") {
              throw new Error("Element not found for ARIA snapshot");
            }
            return res["yaml"];
          }),

        acceptSystemAlert: () => acceptDialog(),
        dismissSystemAlert: () => dismissDialog,
        acceptDialog,
        dismissDialog,
        getDialogText,
        domChannel,
        close,
      };

      return service;
    },
    catch: (e) => new DriverError({ message: formatSafariRemoteAutomationErrorOrFallback(e) }),
  });
}

function formatSafariRemoteAutomationErrorOrFallback(err: unknown): string {
  const formatted = formatSessionError(err);
  return formatted.startsWith("Safari ") ? formatted : `Safari WebDriver init failed: ${formatted}`;
}
