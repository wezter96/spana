import { createBrowserLogs } from "./browser-logs.js";
import { ifDefined, ifTruthy, ifTruthyItems, whenObj } from "../core/compact.js";
import { spawn } from "node:child_process";
import { INSTANT_ANIMATIONS_INIT_SCRIPT } from "./instant-animations.js";
import { UNINSTALL_CLOCK_SNIPPET } from "./virtual-clock.js";
import { WEB_PERF_INIT_SCRIPT } from "../diagnostics/web-perf.js";
import { resourceBlockPatterns } from "./resource-block.js";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect, Option, Predicate, Schema } from "effect";
import {
  buildDomFillScript,
  buildDomFocusScript,
  buildDomFrameEvaluateScript,
  buildDomQueryScript,
  buildDomTapScript,
  buildDomWaitForMatchScript,
  buildInjectedCallScript,
  serializeEvaluateArg,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  SPANA_RUNTIME_MISSING_SENTINEL,
  type BatchRunResponse,
  type BatchStepOp,
  type DomChannel,
  type DomElementMatch,
  type DomWaitForMatchResult,
  type InjectedRuntimeMethod,
} from "../channels/dom-channel.js";
import { allocateFreePort } from "../core/port-allocator.js";
import { ignoreBestEffortFailure } from "../core/rejections.js";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../runtime/daemon-manager.js";
import type {
  Browser,
  BrowserContext,
  CDPSession,
  Download,
  Frame as PlaywrightFrame,
  FrameLocator,
  Locator,
  Page,
  Request,
  Response as PlaywrightResponse,
  Route,
} from "playwright-core";
import { DriverError, formatError } from "../errors.js";
import { firstEvent } from "../channels/first-event.js";
import { NetworkIdleTracker } from "../channels/network-idle-tracker.js";
import {
  buildDirectChromiumLaunchArgs,
  FILE_CHOOSER_TIMEOUT_MS,
  mapPermissionToCdpDescriptor,
  resolveDirectCdpExecutable,
} from "./cdp-browser.js";
import {
  isHeadlessShellPath,
  resolveChromiumBinary,
  type ChromiumBinaryChoice,
} from "./chromium-binary.js";
import { hasLaunchDeviceState } from "./launch-options.js";
import { deviceEffect } from "./device-controls.js";
import { resolveNetworkConditions } from "./network-profiles.js";
import type { BrowserName, WebContextIsolation, WebViewportConfig } from "../schemas/config.js";
import type { Selector } from "../schemas/selector.js";
import type {
  RawDriverService,
  RawHierarchy,
  LaunchOptions,
  BrowserDialogHandler,
  BrowserDialogInfo,
  BrowserDownloadInfo,
  BrowserEmulationOptions,
  BrowserMockResponse,
  BrowserRequestInfo,
  BrowserResponseInfo,
  BrowserRoute,
  BrowserRouteHandler,
  HttpCredentials,
  NetworkConditions,
  BrowserRouteMatcher,
  BrowserConsoleLog,
  BrowserHAR,
  BrowserHAREntry,
  BrowserHARHeader,
  BrowserHARPage,
  CdpSessionHandle,
  UploadFileInput,
  VirtualAuthenticatorOptions,
  VirtualCredential,
  VirtualCredentialInput,
} from "./raw-driver.js";

type RouteDefinition =
  | { kind: "mock"; matcher: BrowserRouteMatcher; response: BrowserMockResponse }
  | { kind: "block"; matcher: BrowserRouteMatcher }
  | { kind: "handler"; matcher: BrowserRouteMatcher; handler: BrowserRouteHandler };

interface AppliedRoute {
  matcher: BrowserRouteMatcher;
  handler: (route: Route) => Promise<void>;
  userHandler?: BrowserRouteHandler;
  definition: RouteDefinition;
}

export interface PlaywrightConfig {
  browser?: BrowserName | undefined;
  headless?: boolean;
  baseUrl?: string | undefined;
  storageState?: string | undefined;
  verboseLogging?: boolean | undefined;
  /** Optional pre-launched Browser instance shared across parallel BrowserContext workers. */
  sharedBrowser?: Browser | undefined;
  /** Optional browser channel (e.g. "chrome") or explicit executable path. */
  channel?: string | undefined;
  executablePath?: string | undefined;
  /** Which Chromium binary to launch when no `executablePath`/`channel` is given (default `"auto"`). */
  chromiumBinary?: ChromiumBinaryChoice;
  /** Extra browser launch arguments (forwarded to `browser.launch({ args })`). */
  args?: string[];
  /** Default viewport dimensions (and optional mobile/DPR/touch fields) for new contexts. */
  viewport?: WebViewportConfig;
  /** Device pixel ratio override (default: 1). */
  deviceScaleFactor?: number;
  /** Emulate mobile viewport meta tag & scrollbars. */
  mobile?: boolean;
  /** Playwright-compatible alias for `mobile`. */
  isMobile?: boolean;
  /** Enable touch event emulation (`'ontouchstart' in window`). */
  hasTouch?: boolean;
  /** HTTP Basic / Digest authentication credentials for new contexts. */
  httpCredentials?: HttpCredentials;
  /** Default locale (e.g. "en-US", "sv-SE") for new contexts. */
  locale?: string;
  /** Default User-Agent override for new contexts. */
  userAgent?: string;
  /** Default timezone ID for new contexts. */
  timezoneId?: string;
  /** Default prefers-color-scheme for new contexts. */
  colorScheme?: "light" | "dark" | "no-preference";
  /** Default prefers-reduced-motion for new contexts. */
  reducedMotion?: "reduce" | "no-preference";
  /** Navigation wait condition for launchApp / openLink (e.g. "domcontentloaded" for prefetch-heavy SSR apps). */
  waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
  /** Navigation timeout in ms for `launchApp`, `openLink`, `reload`, `back`, `forward`. */
  navigationTimeout?: number;
  /** Record per-request HAR metadata over CDP/IPC. Disable when `artifacts.har` is off for faster page loads. Default: true. */
  recordHar?: boolean;
  /** Optional Playwright video recording config (or `true` to force per-flow fresh context teardown). */
  recordVideo?: boolean | { dir: string; size?: { width: number; height: number } };
  /**
   * Context isolation strategy when `freshContextPerFlow` is enabled:
   * - `"hot-cache"` (default): keeps the BrowserContext & HTTP/bytecode caches warm while wiping
   *   cookies, localStorage, sessionStorage, IndexedDB, CacheStorage, service workers, extra tabs,
   *   and dirty emulation/routes between flows.
   * - `"fresh"`: creates a brand-new `BrowserContext` per flow (strictest isolation).
   * - `"hydrated"`: keeps the live SPA document and JS runtime across flows, clearing cookies,
   *   storage, and dirty emulation/routes, and running `hydratedResetScript` (or `window.__spanaReset()`).
   */
  contextIsolation?: WebContextIsolation | undefined;
  /**
   * JS expression evaluated on the live page between flows under `contextIsolation: "hydrated"`
   * (e.g. `"window.__spanaReset?.()"`). Defaults to calling `window.__spanaReset()` when defined.
   */
  hydratedResetScript?: string;
  /** Flashwright-inspired: speed up CSS transitions & animations to 0.001ms so actions never stall on transitions. */
  instantAnimations?: boolean;
  profiling?: boolean;
  /** Flashwright-inspired: abort specified resource types (e.g. ["image", "font", "media"]) before hitting the network. */
  blockResources?: Array<"image" | "font" | "media" | "stylesheet">;
  /** Connect to an already-running warm Chromium CDP endpoint instead of launching a new browser process. */
  cdpEndpoint?: string | undefined;
  /** Connect to a remote Playwright WebSocket server (e.g. BrowserStack Automate Web `wss://cdp.browserstack.com/playwright?...`). */
  wsEndpoint?: string | undefined;
  /** Reuse a persistent detached headless Chromium daemon across CLI runs (Flashwright-style warm session). */
  warmBrowser?: boolean;
  /** Scope key for isolating warm Chromium daemons across concurrent repos/runs (defaults to cwd hash). */
  warmBrowserScope?: string;
  /** Create a fresh isolated BrowserContext per flow via a pre-warmed context pool + background teardown. */
  freshContextPerFlow?: boolean;
  /** Automatically attach a CDP WebAuthn virtual authenticator (passkey) to every fresh context. */
  virtualAuthenticator?: boolean | VirtualAuthenticatorOptions;
  /** Optional JS expression evaluated before fail-fast idle checks (sets `window.__SPANA_APP_READY__`). */
  readyExpression?: string;
  /** Attach a built-in zero-setup Playwright DOM channel for ~1ms `{ testID }` queries without full DOM dumps. Default: true. */
  enableDomChannel?: boolean;
}

/**
 * Evaluate a string or function with arbitrary positional arguments on a Playwright Page.
 * Playwright's native `page.evaluate(fn, arg)` only accepts a single argument and silently
 * drops `args[1..]`. For 0–1 args we call `page.evaluate` directly (fast & mock-friendly);
 * for 2+ args we serialize a CSP-safe call expression evaluated via the browser protocol
 * (avoiding runtime `(0, eval)` which strict page CSP blocks).
 */
type DynamicCdpEventListener = (params: object | undefined) => void;

interface DynamicCdpSession {
  send(method: string, params?: object): Promise<object | undefined>;
  on(event: string, listener: DynamicCdpEventListener): void;
  off(event: string, listener: DynamicCdpEventListener): void;
}

const PlaywrightJsonSchema = Schema.fromJsonString(Schema.Json);
const CookieListJsonSchema = Schema.fromJsonString(Schema.Array(Schema.Json));

async function evaluateOnPage<T = unknown>(
  activePage: Page,
  script: string | ((...args: never[]) => T),
  args: unknown[],
): Promise<T> {
  if (typeof script === "string") {
    return uncheckedCast<T>(await activePage.evaluate(script));
  }
  if (args.length === 0) {
    const zeroArgFn = uncheckedCast<() => T>(script);
    return await activePage.evaluate<T>(zeroArgFn);
  }
  if (args.length === 1) {
    const oneArgFn = uncheckedCast<(arg: never) => T>(script);
    return await activePage.evaluate<T, never>(oneArgFn, uncheckedCast<never>(args[0]));
  }
  const serializedArgs = args.map((arg) => serializeEvaluateArg(arg)).join(", ");
  return uncheckedCast<T>(await activePage.evaluate(`(${script.toString()})(${serializedArgs})`));
}

function resolveWarmBrowserKey(scope?: string): string {
  if (scope && scope.trim().length > 0) return scope.trim();
  const cwdHash = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 10);
  return `scope-${cwdHash}`;
}

/**
 * Connect to an existing warm headless Chromium daemon or start a detached one
 * registered in Spana's warm daemon registry (`spana daemon status|stop`).
 */
async function loadPlaywrightCore() {
  try {
    const playwrightCore = await import("playwright-core");
    return playwrightCore;
  } catch (cause) {
    throw new Error(
      'This feature requires the optional "playwright-core" add-on (used for Firefox/WebKit, engine: "playwright", wsEndpoint, channel, and Electron). Install it with: npm install playwright-core — or set execution.web.engine = "cdp" for zero-dependency Direct CDP.',
      { cause },
    );
  }
}

type ChromiumLaunchPick = Pick<
  PlaywrightConfig,
  "browser" | "headless" | "channel" | "executablePath" | "chromiumBinary"
>;

interface PlaywrightChromiumLaunchOptions {
  readonly channel?: string;
  readonly executablePath?: string;
}

function shouldPassthroughChromiumLaunch(config: ChromiumLaunchPick): boolean {
  if ((config.browser ?? "chromium") !== "chromium") return true;
  if (config.channel || config.executablePath) return true;
  // Headed Playwright Chromium already launches the full build.
  return config.headless === false && (config.chromiumBinary ?? "auto") !== "headless-shell";
}

/**
 * `channel`/`executablePath` for a Playwright launch. Playwright's own default for headless Chromium
 * is already `chrome-headless-shell`; this pins full Chromium (`channel: "chromium"`) for
 * `chromiumBinary: "chrome"` or when the shell is not installed, and resolves the shell from
 * `SPANA_HEADLESS_SHELL_PATH` when set.
 */
export function resolvePlaywrightChromiumLaunch(
  config: ChromiumLaunchPick,
): PlaywrightChromiumLaunchOptions {
  if (shouldPassthroughChromiumLaunch(config)) {
    return {
      ...ifTruthy(config.channel, (v) => ({ channel: v })),
      ...ifTruthy(config.executablePath, (v) => ({ executablePath: v })),
    };
  }
  const picked = resolveChromiumBinary({
    ...ifDefined(config.chromiumBinary, (value) => ({ chromiumBinary: value })),
    headless: config.headless ?? true,
  });
  if (picked.kind === "chrome") return { channel: "chromium" };
  // Playwright finds its own shell build; only an env-pinned shell needs an explicit path.
  const envShell = process.env["SPANA_HEADLESS_SHELL_PATH"];
  return envShell && picked.executablePath === envShell ? { executablePath: envShell } : {};
}

async function getBrowserLauncher(browserName: BrowserName) {
  if (browserName === "safari") {
    throw new Error(
      'Playwright does not launch Safari directly. Use execution.web.engine: "safaridriver" (the default for browser: "safari").',
    );
  }
  const pw = await loadPlaywrightCore();
  return pw[browserName];
}

interface WarmBrowserDaemonHandle {
  readonly browser: Browser;
  readonly cdpUrl: string;
  readonly reused: boolean;
}

async function tryConnectExistingWarmDaemon(
  chromium: Awaited<ReturnType<typeof loadPlaywrightCore>>["chromium"],
  daemonKey: string,
): Promise<WarmBrowserDaemonHandle | undefined> {
  const existing = await getHealthyWarmDaemon("chromium", daemonKey, {
    statusPath: "/json/version",
  });
  if (!existing) return undefined;
  const cdpUrl = `http://${existing.host}:${existing.port}`;
  return chromium
    .connectOverCDP(cdpUrl)
    .then((browser): WarmBrowserDaemonHandle => ({ browser, cdpUrl, reused: true }))
    .catch(() => undefined);
}

async function probeWarmDaemonVersion(cdpUrl: string): Promise<boolean> {
  return fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(500) }).then(
    (res) => res.ok,
    () => false,
  );
}

async function waitForWarmDaemonReady(cdpUrl: string, deadline: number): Promise<boolean> {
  if (Date.now() >= deadline) return false;
  if (await probeWarmDaemonVersion(cdpUrl)) return true;
  await new Promise((r) => setTimeout(r, 80));
  return waitForWarmDaemonReady(cdpUrl, deadline);
}

function cleanupFailedWarmDaemon(child: ReturnType<typeof spawn>, userDataDir: string): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
  rmSync(userDataDir, { recursive: true, force: true });
}

export async function ensureWarmBrowserDaemon(
  config: Pick<
    PlaywrightConfig,
    "executablePath" | "chromiumBinary" | "headless" | "warmBrowserScope"
  > = {},
): Promise<WarmBrowserDaemonHandle> {
  const { chromium } = await loadPlaywrightCore();
  const daemonKey = resolveWarmBrowserKey(config.warmBrowserScope);
  const reused = await tryConnectExistingWarmDaemon(chromium, daemonKey);
  if (reused) return reused;

  const port = await allocateFreePort(9322);
  const rawTmp = tmpdir();
  const safeTmpDir =
    process.platform === "linux" && rawTmp.length > 50 && existsSync("/tmp") ? "/tmp" : rawTmp;
  const userDataDir = mkdtempSync(join(safeTmpDir, "spana-warm-chrome-"));
  const execPath = await resolveDirectCdpExecutable({
    executablePath: config.executablePath,
    chromiumBinary: config.chromiumBinary,
    headless: config.headless,
  });
  const child = spawn(
    execPath,
    buildDirectChromiumLaunchArgs({
      userDataDir,
      remoteDebuggingPort: port,
      headless: config.headless,
      headlessShell: isHeadlessShellPath(execPath),
    }),
    {
      detached: true,
      stdio: "ignore",
      ...whenObj(safeTmpDir !== rawTmp, { env: { ...process.env, TMPDIR: safeTmpDir } }),
    },
  );
  child.unref();

  const cdpUrl = `http://127.0.0.1:${port}`;
  const ready = await waitForWarmDaemonReady(cdpUrl, Date.now() + 10_000);
  if (!ready) {
    cleanupFailedWarmDaemon(child, userDataDir);
    throw new Error(`Warm Chromium daemon failed to start on ${cdpUrl}`);
  }

  registerWarmDaemon({
    kind: "chromium",
    deviceId: daemonKey,
    host: "127.0.0.1",
    port,
    ...ifDefined(child.pid, (value) => ({ pid: value })),
    userDataDir,
    startedAt: new Date().toISOString(),
  });

  const browser = await chromium.connectOverCDP(cdpUrl);
  return { browser, cdpUrl, reused: false };
}

export async function connectPlaywrightOverCDP(cdpEndpoint: string): Promise<Browser> {
  const { chromium } = await loadPlaywrightCore();
  return chromium.connectOverCDP(cdpEndpoint);
}

export async function connectPlaywrightOverWS(
  wsEndpoint: string,
  browserName: BrowserName = "chromium",
): Promise<Browser> {
  const launcher = await getBrowserLauncher(browserName);
  return launcher.connect(wsEndpoint);
}

export async function launchPlaywrightBrowser(
  config: Pick<
    PlaywrightConfig,
    "browser" | "headless" | "channel" | "executablePath" | "chromiumBinary" | "args"
  > = {},
): Promise<Browser> {
  const browserName = config.browser ?? "chromium";
  const launcher = await getBrowserLauncher(browserName);
  return launcher.launch({
    headless: config.headless ?? true,
    ...resolvePlaywrightChromiumLaunch(config),
    ...ifTruthy(config.args, (args) => whenObj(args.length > 0, { args })),
  });
}

const browserLabels: Record<BrowserName, string> = {
  chromium: "Chromium",
  firefox: "Firefox",
  webkit: "WebKit",
  safari: "Safari",
};

const CLEAR_STORAGE_SCRIPT = `
  (() => {
    try { localStorage.clear(); } catch {}
    try { sessionStorage.clear(); } catch {}
  })();
`;

const WIPE_ORIGIN_STATE_BODY = `
  try { localStorage.clear(); } catch {}
  try { sessionStorage.clear(); } catch {}
  try {
    if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
      const dbs = await indexedDB.databases();
      await Promise.all(
        (dbs || []).map((db) =>
          db && db.name
            ? new Promise((resolve) => {
                try {
                  const req = indexedDB.deleteDatabase(db.name);
                  req.onsuccess = () => resolve();
                  req.onerror = () => resolve();
                  req.onblocked = () => resolve();
                } catch {
                  resolve();
                }
              })
            : Promise.resolve(),
        ),
      );
    }
  } catch {}
  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      const keys = await caches.keys();
      await Promise.all((keys || []).map((key) => caches.delete(key).catch(() => false)));
    }
  } catch {}
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.serviceWorker &&
      typeof navigator.serviceWorker.getRegistrations === "function"
    ) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all((regs || []).map((reg) => reg.unregister().catch(() => false)));
    }
  } catch {}
`;

const WIPE_ORIGIN_STATE_SCRIPT = `(async () => {
  if (location.protocol !== "http:" && location.protocol !== "https:") return false;
  ${WIPE_ORIGIN_STATE_BODY}
  return true;
})()`;

function buildHydratedResetScript(customReset?: string): string {
  const hookSnippet = customReset
    ? `const hookResult = await (${customReset}); ranHook = Boolean(hookResult);`
    : `if (typeof window.__spanaReset === "function") { const hookResult = await window.__spanaReset(); ranHook = Boolean(hookResult); }`;
  return `(async () => {
    ${UNINSTALL_CLOCK_SNIPPET}
    const isHttp = location.protocol === "http:" || location.protocol === "https:";
    if (isHttp) {
      ${WIPE_ORIGIN_STATE_BODY}
    } else {
      try { localStorage.clear(); } catch {}
      try { sessionStorage.clear(); } catch {}
    }
    let ranHook = false;
    try {
      ${hookSnippet}
    } catch {
      return { ranHook: false, origin: null };
    }
    return { ranHook, origin: isHttp ? location.origin : null };
  })()`;
}

function extractHttpOrigin(url: string): string | null {
  if (!url.startsWith("http://") && !url.startsWith("https://")) return null;
  const parsed = URL.parse(url);
  if (!parsed) return null;
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
}

function isHttpOriginUrl(url: string): boolean {
  return extractHttpOrigin(url) !== null;
}

interface PlaywrightContextIsolationConfig {
  readonly enabled: boolean;
  readonly mode: WebContextIsolation;
}

function resolvePlaywrightContextIsolation(
  config: PlaywrightConfig,
): PlaywrightContextIsolationConfig {
  const enabled = Boolean(config.freshContextPerFlow) || config.contextIsolation !== undefined;
  const forcesFresh = Boolean(config.recordHar) || Boolean(config.recordVideo);
  const mode: WebContextIsolation = forcesFresh
    ? "fresh"
    : (config.contextIsolation ?? "hot-cache");
  return { enabled, mode };
}

function isDisposable(value: unknown): value is { dispose(): Promise<void> } {
  return isRecord(value) && typeof value["dispose"] === "function";
}

function parseHydratedResetResult(value: unknown): { ranHook: boolean; origin: string | null } {
  if (!isRecord(value)) return { ranHook: false, origin: null };
  const ranHook = value["ranHook"] === true;
  const origin = typeof value["origin"] === "string" ? value["origin"] : null;
  return { ranHook, origin };
}

function hasContentTypeHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === "content-type");
}

interface PlaywrightFulfillOptions {
  readonly status: number;
  readonly body?: string | Buffer;
  readonly json?: BrowserMockResponse["json"];
  readonly headers: Record<string, string>;
}

function buildMockResponse(response: BrowserMockResponse): PlaywrightFulfillOptions {
  if (response.body !== undefined && response.json !== undefined) {
    throw new DriverError({
      message: "mockNetwork() response cannot include both body and json.",
    });
  }

  const headers = { ...response.headers };
  if (response.contentType && !hasContentTypeHeader(headers)) {
    headers["content-type"] = response.contentType;
  }

  if (response.json !== undefined) {
    return {
      status: response.status ?? 200,
      json: response.json,
      headers,
    };
  }

  return {
    status: response.status ?? 200,
    body:
      response.bodyBase64 !== undefined
        ? Buffer.from(response.bodyBase64, "base64")
        : (response.body ?? ""),
    headers,
  };
}

function toBytesPerSecond(kbps: number): number {
  if (kbps < 0) {
    return -1;
  }

  return Math.max(Math.round((kbps * 1024) / 8), 0);
}

function currentPageUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return "about:blank";
  }
}

function toHarHeaders(headers: Record<string, string>): BrowserHARHeader[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function toHarQueryString(url: string): BrowserHARHeader[] {
  if (!URL.canParse(url)) return [];
  return Array.from(new URL(url).searchParams.entries()).map(([name, value]) => ({
    name,
    value,
  }));
}

function timingDuration(start: number, end: number): number {
  if (start < 0 || end < 0 || end < start) {
    return -1;
  }

  return Math.max(Math.round(end - start), 0);
}

type RequestTiming = ReturnType<Request["timing"]>;

function totalHarTime(timing: RequestTiming): number {
  if (timing.responseEnd >= 0) return Math.max(Math.round(timing.responseEnd), 0);
  if (timing.responseStart >= 0) return Math.max(Math.round(timing.responseStart), 0);
  if (timing.requestStart >= 0) return Math.max(Math.round(timing.requestStart), 0);
  return 0;
}

function selectorToFrameCss(frameSel: Selector): string {
  if (typeof frameSel === "string") return frameSel;
  if (typeof frameSel === "object") {
    if ("css" in frameSel && frameSel.css) return frameSel.css;
    if ("testID" in frameSel && frameSel.testID) return `[data-testid="${frameSel.testID}"]`;
    if ("accessibilityLabel" in frameSel && frameSel.accessibilityLabel) {
      return `[aria-label="${frameSel.accessibilityLabel}"], iframe[title="${frameSel.accessibilityLabel}"]`;
    }
  }
  return "iframe";
}

type PlaywrightAriaRole = Parameters<Page["getByRole"]>[0];

const PLAYWRIGHT_ARIA_ROLES: ReadonlySet<string> = new Set<PlaywrightAriaRole>([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "meter",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
]);

function isPlaywrightAriaRole(role: string): role is PlaywrightAriaRole {
  return PLAYWRIGHT_ARIA_ROLES.has(role);
}

function parseDialogType(type: string): BrowserDialogInfo["type"] {
  switch (type) {
    case "alert":
    case "beforeunload":
    case "confirm":
    case "prompt":
      return type;
    default:
      return "alert";
  }
}

type PlaywrightInputFiles =
  | string
  | ReadonlyArray<string>
  | { name: string; mimeType: string; buffer: Buffer }
  | ReadonlyArray<{ name: string; mimeType: string; buffer: Buffer }>;

function splitFrameSelector(selector: Selector): { frame: Selector; inner: Selector } | null {
  if (typeof selector !== "object" || !("frame" in selector) || !selector.frame) {
    return null;
  }
  const { frame, ...inner } = selector;
  return { frame, inner };
}

function frameHandleIndex(frameSel: Selector, count: number): number {
  if (typeof frameSel === "object" && !("point" in frameSel)) {
    if (frameSel.first) return 0;
    if (frameSel.last) return count - 1;
    if (typeof frameSel.nth === "number") {
      return frameSel.nth < 0 ? count + frameSel.nth : frameSel.nth;
    }
  }
  return 0;
}

function usesFrameSliceSelector(frameSel: Selector): boolean {
  return (
    typeof frameSel === "object" &&
    !("point" in frameSel) &&
    (frameSel.first === true || frameSel.last === true || typeof frameSel.nth === "number")
  );
}

async function waitForFrameMount(page: Page, frameSel: Selector): Promise<boolean> {
  const locator = page.locator(selectorToFrameCss(frameSel));
  let indexed = locator.first();
  if (typeof frameSel === "object" && !("point" in frameSel)) {
    if (frameSel.first === true) indexed = locator.first();
    else if (frameSel.last === true) indexed = locator.last();
    else if (typeof frameSel.nth === "number") indexed = locator.nth(frameSel.nth);
  }
  return indexed.waitFor({ state: "attached" }).then(
    () => true,
    () => false,
  );
}

async function frameElementHandle(
  page: Page,
  frameSel: Selector,
  opts?: { waitForMount?: boolean },
) {
  if (opts?.waitForMount === true && !(await waitForFrameMount(page, frameSel))) return null;
  const handles = await page
    .locator(selectorToFrameCss(frameSel))
    .elementHandles()
    .catch(() => []);
  let candidates = handles;
  if (
    usesFrameSliceSelector(frameSel) &&
    typeof frameSel === "object" &&
    !("point" in frameSel) &&
    !("includeHidden" in frameSel && frameSel.includeHidden)
  ) {
    const visibility = await Promise.all(
      handles.map((handle) => handle.isVisible().catch(() => false)),
    );
    const visibleHandles = handles.filter((_handle, index) => visibility[index] === true);
    if (visibleHandles.length > 0) candidates = visibleHandles;
  }
  const index = frameHandleIndex(frameSel, candidates.length);
  const selected = index >= 0 && index < candidates.length ? candidates[index] : undefined;
  await Promise.all(
    handles
      .filter((handle) => handle !== selected)
      .map((handle) => handle.dispose().catch(() => undefined)),
  );
  return selected ?? null;
}

function isDomElementMatch(value: unknown): value is DomElementMatch {
  if (!isRecord(value)) return false;
  const rect = value["rect"];
  return (
    isRecord(rect) &&
    typeof rect["x"] === "number" &&
    typeof rect["y"] === "number" &&
    typeof rect["width"] === "number" &&
    typeof rect["height"] === "number" &&
    typeof value["visible"] === "boolean" &&
    typeof value["enabled"] === "boolean"
  );
}

function parseDomElementMatches(
  value: DomElementMatch[] | object | string | boolean | null | undefined,
): DomElementMatch[] {
  if (!Array.isArray(value)) return [];
  const items: readonly unknown[] = value;
  return items.filter(isDomElementMatch);
}

function isDomWaitForMatchResult(value: unknown): value is DomWaitForMatchResult {
  return isRecord(value) && typeof value["matched"] === "boolean";
}

type PlaywrightLocatorScope = Page | Locator | FrameLocator;
type NonPointObjectSelector = Exclude<Selector, string | { point: unknown }>;

const ELEMENT_TYPE_CSS_MAP = new Map<string, string>([
  [
    "textField",
    'input:not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), textarea',
  ],
  ["secureTextField", 'input[type="password"]'],
  ["button", 'button, input[type="button"], input[type="submit"], [role="button"]'],
  ["switch", 'input[type="checkbox"], [role="switch"]'],
  ["link", 'a[href], [role="link"]'],
  ["text", "p, span, label, h1, h2, h3, h4, h5, h6"],
]);

function resolveRoleLocator(
  scope: PlaywrightLocatorScope,
  selector: Extract<NonPointObjectSelector, { role: string }>,
): Locator {
  if (!isPlaywrightAriaRole(selector.role)) {
    return scope.locator(`[role="${selector.role.replaceAll('"', '\\"')}"]`);
  }
  return scope.getByRole(selector.role, {
    ...ifDefined(selector.name, (v) => ({ name: v })),
    ...ifDefined(selector.exact, (v) => ({ exact: v })),
    ...ifDefined(selector.level, (v) => ({ level: v })),
    ...ifDefined(selector.pressed, (v) => ({ pressed: v })),
    ...ifDefined(selector.checked, (v) => ({ checked: v })),
    ...ifDefined(selector.selected, (v) => ({ selected: v })),
    ...ifDefined(selector.expanded, (v) => ({ expanded: v })),
    ...ifDefined(selector.disabled, (v) => ({ disabled: v })),
    ...ifDefined(selector.includeHidden, (v) => ({ includeHidden: v })),
  });
}

function resolveFormTextLocator(
  scope: PlaywrightLocatorScope,
  selector: NonPointObjectSelector,
): Locator | undefined {
  const exactOpts =
    "exact" in selector && selector.exact !== undefined ? { exact: selector.exact } : undefined;
  if ("label" in selector) return scope.getByLabel(selector.label, exactOpts);
  if ("placeholder" in selector) return scope.getByPlaceholder(selector.placeholder, exactOpts);
  if ("altText" in selector) return scope.getByAltText(selector.altText, exactOpts);
  if ("title" in selector) return scope.getByTitle(selector.title, exactOpts);
  return undefined;
}

function resolveSimpleAttributeLocator(
  scope: PlaywrightLocatorScope,
  selector: NonPointObjectSelector,
): Locator | undefined {
  const formLocator = resolveFormTextLocator(scope, selector);
  if (formLocator) return formLocator;
  if ("testID" in selector) return scope.getByTestId(selector.testID);
  if ("accessibilityLabel" in selector) {
    return scope.getByLabel(selector.accessibilityLabel, { exact: true });
  }
  if ("type" in selector) {
    return scope.locator(ELEMENT_TYPE_CSS_MAP.get(selector.type) ?? "*");
  }
  return undefined;
}

function resolveBaseLocator(
  scope: PlaywrightLocatorScope,
  selector: NonPointObjectSelector,
): Locator {
  if ("anyOf" in selector) {
    const branches = selector.anyOf.map((branch) => resolvePlaywrightLocator(scope, branch));
    return branches.reduce((acc, next) => acc.or(next));
  }
  if ("allOf" in selector) {
    const branches = selector.allOf.map((branch) => resolvePlaywrightLocator(scope, branch));
    return branches.reduce((acc, next) => acc.and(next));
  }
  if ("css" in selector) return scope.locator(selector.css);
  if ("role" in selector) return resolveRoleLocator(scope, selector);
  const simple = resolveSimpleAttributeLocator(scope, selector);
  if (simple) return simple;
  return "text" in selector ? scope.getByLabel(selector.text, { exact: true }) : scope.locator("*");
}

function applyLocatorModifiers(
  scope: PlaywrightLocatorScope,
  initial: Locator,
  selector: NonPointObjectSelector,
): Locator {
  let locator = initial;
  if (selector.hasText !== undefined) locator = locator.filter({ hasText: selector.hasText });
  if (selector.hasNotText !== undefined) {
    locator = locator.filter({ hasNotText: selector.hasNotText });
  }
  if (selector.has !== undefined) {
    locator = locator.filter({ has: resolvePlaywrightLocator(scope, selector.has) });
  }
  if (selector.hasNot !== undefined) {
    locator = locator.filter({ hasNot: resolvePlaywrightLocator(scope, selector.hasNot) });
  }
  if (selector.first) return locator.first();
  if (selector.last) return locator.last();
  if (typeof selector.nth === "number") return locator.nth(selector.nth);
  return locator;
}

function resolvePlaywrightLocator(root: PlaywrightLocatorScope, selector: Selector): Locator {
  if (typeof selector === "string") {
    return root.getByLabel(selector, { exact: true });
  }
  if ("point" in selector) {
    throw new DriverError({
      message:
        "uploadFile() does not support point selectors on the web platform. Use testID, css, role, text, or accessibilityLabel.",
    });
  }

  let scope: PlaywrightLocatorScope = root;
  if (selector.frame) {
    scope = scope.frameLocator(selectorToFrameCss(selector.frame));
  }
  if (selector.within) {
    scope = resolvePlaywrightLocator(scope, selector.within);
  }
  const base = resolveBaseLocator(scope, selector);
  return applyLocatorModifiers(scope, base, selector);
}

function acquirePlaywrightBrowser(
  config: PlaywrightConfig,
  browserName: BrowserName,
): Effect.Effect<Browser, DriverError> {
  if (config.sharedBrowser) return Effect.succeed(config.sharedBrowser);
  if (config.wsEndpoint) {
    const wsEndpoint = config.wsEndpoint;
    return Effect.tryPromise({
      try: async () => (await getBrowserLauncher(browserName)).connect(wsEndpoint),
      catch: (e) =>
        new DriverError({
          message: `Failed to connect to remote Playwright server (${wsEndpoint}): ${formatError(e)}`,
        }),
    });
  }
  if (config.cdpEndpoint) {
    const cdpEndpoint = config.cdpEndpoint;
    return Effect.tryPromise({
      try: async () => (await loadPlaywrightCore()).chromium.connectOverCDP(cdpEndpoint),
      catch: (e) =>
        new DriverError({
          message: `Failed to connect to browser over CDP (${cdpEndpoint}): ${formatError(e)}`,
        }),
    });
  }
  if (config.warmBrowser && browserName === "chromium") {
    return Effect.tryPromise({
      try: async () => (await ensureWarmBrowserDaemon(config)).browser,
      catch: (e) =>
        new DriverError({
          message: `Failed to connect to warm Chromium daemon: ${formatError(e)}`,
        }),
    });
  }
  return Effect.tryPromise({
    try: async () =>
      (await getBrowserLauncher(browserName)).launch({
        headless: config.headless ?? true,
        ...resolvePlaywrightChromiumLaunch(config),
        ...ifTruthy(config.args, (args) => whenObj(args.length > 0, { args })),
      }),
    catch: (e) => new DriverError({ message: `Failed to launch browser: ${formatError(e)}` }),
  });
}

function toBrowserRequestInfo(request: Request): BrowserRequestInfo {
  return {
    url: request.url(),
    method: request.method(),
    headers: request.headers(),
    resourceType: request.resourceType(),
    postData: () => request.postData(),
    postDataJSON: () => {
      const raw = request.postData();
      if (!raw) return null;
      const decoded = Schema.decodeOption(PlaywrightJsonSchema)(raw);
      return Option.isSome(decoded) ? uncheckedCast(decoded.value) : null;
    },
  };
}

function normalizePlaywrightFiles(input: UploadFileInput): PlaywrightInputFiles {
  if (typeof input === "string") return input;
  const items = Array.isArray(input) ? input : [input];
  if (items.every((item): item is string => typeof item === "string")) {
    return items;
  }
  return items.map((item) =>
    typeof item === "string"
      ? {
          name: basename(item),
          mimeType: "application/octet-stream",
          buffer: readFileSync(item),
        }
      : {
          name: item.name,
          mimeType: item.mimeType,
          buffer: Buffer.from(item.buffer),
        },
  );
}

function hasViewportMobileOptions(viewport: WebViewportConfig): boolean {
  return (
    viewport.deviceScaleFactor !== undefined ||
    viewport.mobile !== undefined ||
    viewport.isMobile !== undefined ||
    viewport.hasTouch !== undefined
  );
}

function buildViewportMetricsOverride(viewport: WebViewportConfig, config: PlaywrightConfig) {
  return {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor ?? config.deviceScaleFactor ?? 1,
    mobile: viewport.isMobile ?? viewport.mobile ?? config.isMobile ?? config.mobile ?? false,
  };
}

function hasSelectorModifiers(selector: NonPointObjectSelector): boolean {
  return Boolean(
    selector.within ||
    selector.frame ||
    selector.hasText !== undefined ||
    selector.hasNotText !== undefined ||
    selector.nth !== undefined ||
    selector.first ||
    selector.last,
  );
}

type PwDomResult = DomElementMatch[] | object | string | boolean | null | undefined;

interface PlaywrightDomEvalTarget {
  evaluate(script: string): Promise<PwDomResult>;
}

async function invokePwDom(
  target: PlaywrightDomEvalTarget,
  method: InjectedRuntimeMethod,
  args: unknown[],
): Promise<PwDomResult> {
  const callExpr = buildInjectedCallScript(method, ...args);
  const res = await target.evaluate(callExpr);
  if (res !== SPANA_RUNTIME_MISSING_SENTINEL) return res;
  await target.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
  return await target.evaluate(callExpr);
}

function isAbsoluteOrSpecialUrl(raw: string): boolean {
  return (
    raw.startsWith("http://") ||
    raw.startsWith("https://") ||
    raw === "about:blank" ||
    raw.startsWith("data:") ||
    raw.startsWith("file:")
  );
}

function resolveNavTargetUrl(raw: string, baseUrl: string | undefined, activePage: Page): string {
  if (isAbsoluteOrSpecialUrl(raw)) return raw;
  if (baseUrl && baseUrl !== "about:blank") {
    if (URL.canParse(raw, baseUrl)) return new URL(raw, baseUrl).toString();
    return `${baseUrl.replace(/\/$/, "")}/${raw.replace(/^\//, "")}`;
  }
  const cur = currentPageUrl(activePage);
  if ((cur.startsWith("http://") || cur.startsWith("https://")) && URL.canParse(cur)) {
    const origin = new URL(cur).origin;
    if (URL.canParse(raw, origin)) return new URL(raw, origin).toString();
  }
  return raw;
}

function buildNavigationOptions(
  waitUntil: PlaywrightConfig["waitUntil"],
  timeout: number | undefined,
) {
  const opts = {
    ...ifTruthy(waitUntil, (val) => ({ waitUntil: val })),
    ...ifDefined(timeout, (val) => ({ timeout: val })),
  };
  return Object.keys(opts).length > 0 ? opts : undefined;
}

function routeMatchersEqual(a: BrowserRouteMatcher, b: BrowserRouteMatcher): boolean {
  if (a === b) return true;
  if (Predicate.isRegExp(a) && Predicate.isRegExp(b)) {
    return a.source === b.source && a.flags === b.flags;
  }
  return false;
}

const isolatedUrlRegexes = new WeakMap<RegExp, RegExp>();

export function matchesPlaywrightUrl(matcher: string | RegExp, url: string): boolean {
  if (!Predicate.isRegExp(matcher)) return url.includes(matcher);
  let isolated = isolatedUrlRegexes.get(matcher);
  if (!isolated) {
    isolated = new RegExp(matcher.source, matcher.flags);
    isolatedUrlRegexes.set(matcher, isolated);
  }
  isolated.lastIndex = 0;
  return isolated.test(url);
}

function matchPlaywrightResponse(
  res: PlaywrightResponse,
  matcher: string | RegExp | ((res: BrowserResponseInfo) => boolean),
): BrowserResponseInfo | null {
  const info: BrowserResponseInfo = {
    url: res.url(),
    status: res.status(),
    statusText: res.statusText(),
    headers: res.headers(),
    method: res.request().method(),
    body: () => res.text(),
    json: async <T = unknown>(): Promise<T> =>
      uncheckedCast<T>(Schema.decodeSync(PlaywrightJsonSchema)(await res.text())),
  };
  const ok =
    typeof matcher === "function" ? matcher(info) : matchesPlaywrightUrl(matcher, info.url);
  return ok ? info : null;
}

interface HarFinishedMetadata {
  readonly pageref: string;
  readonly requestHeaders: Record<string, string>;
  readonly responseHeaders: Record<string, string>;
  readonly sizes: {
    readonly requestBodySize: number;
    readonly requestHeadersSize: number;
    readonly responseBodySize: number;
    readonly responseHeadersSize: number;
  };
  readonly httpVersion: string;
  readonly serverIp?: string;
}

function buildFinishedHarEntry(
  request: Request,
  response: PlaywrightResponse,
  meta: HarFinishedMetadata,
): BrowserHAREntry {
  const timing = request.timing();
  const responseContentType =
    meta.responseHeaders["content-type"] ??
    response.headers()["content-type"] ??
    "application/octet-stream";
  const redirectURL = meta.responseHeaders["location"] ?? response.headers()["location"] ?? "";
  const requestContentType = meta.requestHeaders["content-type"] ?? "";
  const postData = request.postData();
  return {
    pageref: meta.pageref,
    startedDateTime:
      timing.startTime > 0 ? new Date(timing.startTime).toISOString() : new Date().toISOString(),
    time: totalHarTime(timing),
    request: {
      method: request.method(),
      url: request.url(),
      httpVersion: meta.httpVersion,
      headers: toHarHeaders(meta.requestHeaders),
      queryString: toHarQueryString(request.url()),
      headersSize: meta.sizes.requestHeadersSize,
      bodySize: meta.sizes.requestBodySize,
      ...ifTruthy(postData, (val) => ({
        postData: {
          mimeType: requestContentType || "application/octet-stream",
          text: val,
        },
      })),
    },
    response: {
      status: response.status(),
      statusText: response.statusText(),
      httpVersion: meta.httpVersion,
      headers: toHarHeaders(meta.responseHeaders),
      redirectURL,
      headersSize: meta.sizes.responseHeadersSize,
      bodySize: meta.sizes.responseBodySize,
      content: {
        size: meta.sizes.responseBodySize,
        mimeType: responseContentType,
      },
    },
    cache: {},
    timings: {
      blocked: 0,
      dns: timingDuration(timing.domainLookupStart, timing.domainLookupEnd),
      connect: timingDuration(timing.connectStart, timing.connectEnd),
      ssl: timingDuration(timing.secureConnectionStart, timing.connectEnd),
      send: 0,
      wait: timingDuration(timing.requestStart, timing.responseStart),
      receive: timingDuration(timing.responseStart, timing.responseEnd),
    },
    ...ifTruthy(meta.serverIp, (serverIPAddress) => ({ serverIPAddress })),
    _resourceType: request.resourceType(),
  };
}

async function applyContextInitScripts(ctx: BrowserContext, config: PlaywrightConfig) {
  if (typeof ctx.addInitScript !== "function") return;
  // Inject Spana's DOM runtime once per document so DOM calls send ~100 B instead of ~85 KB.
  await ctx.addInitScript(SPANA_INJECTED_RUNTIME_SCRIPT).catch(ignoreBestEffortFailure);
  if (config.instantAnimations) {
    await ctx.addInitScript(INSTANT_ANIMATIONS_INIT_SCRIPT);
  }
  if (config.profiling) {
    await ctx.addInitScript(WEB_PERF_INIT_SCRIPT);
  }
  if (config.readyExpression) {
    const expr = config.readyExpression;
    await ctx.addInitScript(
      `(() => { window.__SPANA_APP_READY__ = () => { try { return Boolean(${expr}); } catch { return false; } }; })();`,
    );
  }
}

async function applyContextResourceBlocking(
  ctx: BrowserContext,
  config: PlaywrightConfig,
  pageBlockReady: WeakMap<Page, Promise<void>>,
): Promise<boolean> {
  if (
    !config.blockResources ||
    config.blockResources.length === 0 ||
    typeof ctx.route !== "function"
  ) {
    return false;
  }
  if ((config.browser ?? "chromium") === "chromium" && typeof ctx.newCDPSession === "function") {
    // Chromium: block in the network stack with Network.setBlockedURLs, per page. A
    // ctx.route("**/*") handler pauses EVERY request (Fetch interception) for a round trip
    // to Node just to let most of them continue, which made suites slower, not faster.
    const urls = resourceBlockPatterns(config.blockResources);
    const blockOn = async (p: Page) => {
      try {
        const session = await ctx.newCDPSession(p);
        await session.send("Network.enable");
        await session.send("Network.setBlockedURLs", { urls });
      } catch {
        // The page closed first: nothing to block.
      }
    };
    ctx.on("page", (p) => {
      pageBlockReady.set(p, blockOn(p));
    });
    await Promise.all(ctx.pages().map(blockOn));
    return false;
  }
  const blocked = new Set<string>(config.blockResources);
  await ctx.route("**/*", async (route) => {
    if (blocked.has(route.request().resourceType())) {
      await route.abort();
    } else {
      await route.continue();
    }
  });
  return true;
}

async function waitForIframeContentFrame(
  activePage: Page,
  frameCss: string,
  deadline: number,
): Promise<PlaywrightFrame | null> {
  if (Date.now() >= deadline) return null;
  const iframeHandle = await activePage
    .locator(frameCss)
    .first()
    .elementHandle()
    .catch(() => null);
  const cf = iframeHandle ? await iframeHandle.contentFrame().catch(() => null) : null;
  if (cf) return cf;
  await new Promise((r) => setTimeout(r, 40));
  return waitForIframeContentFrame(activePage, frameCss, deadline);
}

export const makePlaywrightDriver: (
  config: PlaywrightConfig,
) => Effect.Effect<RawDriverService, DriverError> = Effect.fn("Spana.makePlaywrightDriver")(
  function* (config: PlaywrightConfig) {
    const browserName = config.browser ?? "chromium";
    const ownsBrowser =
      !config.sharedBrowser && !config.cdpEndpoint && !config.wsEndpoint && !config.warmBrowser;
    const browser = yield* acquirePlaywrightBrowser(config, browserName);

    const isolation = resolvePlaywrightContextIsolation(config);
    let context!: BrowserContext;
    let page!: Page;
    let cdpSession: CDPSession | undefined;
    let activeAuthenticatorId: string | undefined;
    let hasRunFirstFlow = false;
    let contextHasPersistentBlockRoute = false;
    let isAtBlank = true;
    let hydratedReadyOrigin: string | null = null;
    let routesDirty = false;
    let viewportDirty = false;
    let chromiumViewportMetricsDirty = false;
    let mediaDirty = false;
    let chromiumEmulationDirty = false;
    let geolocationDirty = false;
    let permissionsDirty = false;
    let offlineDirty = false;
    let networkThrottlingDirty = false;
    let clockDirty = false;
    let prefetchedSlotPromise:
      | Promise<{
          context: BrowserContext;
          page: Page;
          cdpSession?: CDPSession | undefined;
          authenticatorId?: string | undefined;
        }>
      | undefined;
    const backgroundCloses: Array<Promise<unknown>> = [];
    const routeDefinitions: RouteDefinition[] = [];
    let appliedRoutes: AppliedRoute[] = [];
    let currentNetworkConditions: NetworkConditions = {};
    let currentFlowName = "unscoped";
    const browserLogs = createBrowserLogs();
    let tabIds = new Map<Page, string>();
    let nextTabId = 1;
    let harEntries: BrowserHAREntry[] = [];
    let harPages = new Map<Page, BrowserHARPage>();
    let queuedDownloads: Download[] = [];
    let downloadWaiters: Array<{
      resolve: (download: Download) => void;
      reject: (error: Error) => void;
    }> = [];
    let dialogHandler: BrowserDialogHandler | null = null;
    const attachedPages = new WeakSet<Page>();
    const navigationUrls: string[] = [];
    let lastNavigationStatus: number | null = null;
    let activeLocale = config.locale;
    let activeUserAgent = config.userAgent;
    const requestListeners = new Set<(req: BrowserRequestInfo) => void>();

    const resetWebDiagnostics = () => {
      browserLogs.clear();
    };

    const debugLog = (...parts: Array<string | number | boolean | undefined>) => {
      if (!config.verboseLogging) {
        return;
      }

      const rendered = parts.filter((part) => part !== undefined).map((part) => String(part));
      console.log("[spana:web]", `[${currentFlowName}]`, ...rendered);
    };

    const getTabId = (activePage: Page): string => {
      const existing = tabIds.get(activePage);
      if (existing) {
        return existing;
      }

      const id = `tab-${nextTabId++}`;
      tabIds.set(activePage, id);
      harPages.set(activePage, {
        id,
        title: currentPageUrl(activePage),
        startedDateTime: new Date().toISOString(),
        pageTimings: { onContentLoad: -1, onLoad: -1 },
      });
      return id;
    };

    const updateHarPage = (activePage: Page) => {
      const harPage = harPages.get(activePage);
      if (harPage) {
        harPage.title = currentPageUrl(activePage);
      }
    };

    const flushDownload = (download: Download) => {
      const waiter = downloadWaiters.shift();
      if (waiter) {
        waiter.resolve(download);
        return;
      }

      queuedDownloads.push(download);
    };

    const nextDownload = (): Promise<Download> => {
      const queued = queuedDownloads.shift();
      if (queued) {
        return Promise.resolve(queued);
      }

      return new Promise<Download>((resolve, reject) => {
        downloadWaiters.push({ resolve, reject });
      });
    };

    const defaultSizes = {
      requestBodySize: 0,
      requestHeadersSize: -1,
      responseBodySize: 0,
      responseHeadersSize: -1,
    };

    const recordRequestFinished = async (activePage: Page, request: Request) => {
      if (typeof activePage.isClosed === "function" && activePage.isClosed()) return;
      const response = await request.response().catch(() => null);
      if (!response || (typeof activePage.isClosed === "function" && activePage.isClosed())) {
        return;
      }

      const [requestHeaders, responseHeaders, sizes, httpVersion, serverAddr] = await Promise.all([
        request.allHeaders().catch(() => request.headers()),
        response.allHeaders().catch(() => Promise.resolve(response.headers())),
        request.sizes().catch(() => Promise.resolve(defaultSizes)),
        response.httpVersion().catch(() => Promise.resolve("HTTP/1.1")),
        response.serverAddr().catch(() => Promise.resolve(null)),
      ]);

      updateHarPage(activePage);
      harEntries.push(
        buildFinishedHarEntry(request, response, {
          pageref: getTabId(activePage),
          requestHeaders,
          responseHeaders,
          sizes,
          httpVersion,
          ...ifDefined(serverAddr?.ipAddress, (value) => ({ serverIp: value })),
        }),
      );

      debugLog("network", request.method(), response.status(), request.url());
    };

    const recordRequestFailed = async (activePage: Page, request: Request) => {
      const requestHeaders = await request
        .allHeaders()
        .catch(() => Promise.resolve(request.headers()));
      const requestContentType = requestHeaders["content-type"] ?? "";
      const postData = request.postData();
      const timing = request.timing();
      const failureText = request.failure()?.errorText ?? "Request failed";

      updateHarPage(activePage);
      harEntries.push({
        pageref: getTabId(activePage),
        startedDateTime:
          timing.startTime > 0
            ? new Date(timing.startTime).toISOString()
            : new Date().toISOString(),
        time: totalHarTime(timing),
        request: {
          method: request.method(),
          url: request.url(),
          httpVersion: "",
          headers: toHarHeaders(requestHeaders),
          queryString: toHarQueryString(request.url()),
          headersSize: -1,
          bodySize: postData ? Buffer.byteLength(postData) : 0,
          ...ifTruthy(postData, (val) => ({
            postData: {
              mimeType: requestContentType || "application/octet-stream",
              text: val,
            },
          })),
        },
        response: {
          status: 0,
          statusText: failureText,
          httpVersion: "",
          headers: [],
          redirectURL: "",
          headersSize: -1,
          bodySize: 0,
          content: {
            size: 0,
            mimeType: "application/octet-stream",
          },
        },
        cache: {},
        timings: {
          blocked: 0,
          dns: timingDuration(timing.domainLookupStart, timing.domainLookupEnd),
          connect: timingDuration(timing.connectStart, timing.connectEnd),
          ssl: timingDuration(timing.secureConnectionStart, timing.connectEnd),
          send: 0,
          wait: timing.requestStart >= 0 ? Math.max(Math.round(timing.requestStart), 0) : -1,
          receive: -1,
        },
        _resourceType: request.resourceType(),
        _failureText: failureText,
      });

      debugLog("network", request.method(), "FAILED", request.url(), failureText);
    };

    // failFastWhenIdle's network view per page, from the page's start (an SSE stream opened on
    // load must count). Chromium: Network.* over CDP, so stream messages are seen too; other
    // browsers: Playwright's request / WebSocket events (an EventSource then stays busy).
    const idleTrackers = new WeakMap<Page, Promise<NetworkIdleTracker>>();
    const idleTrackerFor = (activePage: Page): Promise<NetworkIdleTracker> => {
      let pending = idleTrackers.get(activePage);
      if (!pending) {
        pending = (async () => {
          const tracker = new NetworkIdleTracker();
          if (browserName === "chromium") {
            try {
              const s = await activePage.context().newCDPSession(activePage);
              s.on("Network.requestWillBeSent", (e) =>
                tracker.start(e.requestId, e.type ?? "", e.request.url),
              );
              s.on("Network.loadingFinished", (e) => tracker.end(e.requestId));
              s.on("Network.loadingFailed", (e) => tracker.end(e.requestId));
              s.on("Network.eventSourceMessageReceived", (e) => tracker.message(e.requestId));
              s.on("Network.webSocketCreated", (e) =>
                tracker.start(e.requestId, "websocket", e.url),
              );
              s.on("Network.webSocketFrameReceived", (e) => tracker.message(e.requestId));
              s.on("Network.webSocketClosed", (e) => tracker.end(e.requestId));
              await s.send("Network.enable");
              return tracker;
            } catch {
              // fall back to Playwright's events
            }
          }
          activePage.on("request", (r) => tracker.start(r, r.resourceType(), r.url()));
          activePage.on("requestfinished", (r) => tracker.end(r));
          activePage.on("requestfailed", (r) => tracker.end(r));
          activePage.on("websocket", (ws) => {
            tracker.start(ws, "websocket", ws.url());
            ws.on("framereceived", () => tracker.message(ws));
            ws.on("close", () => tracker.end(ws));
          });
          return tracker;
        })();
        idleTrackers.set(activePage, pending);
      }
      return pending;
    };

    const attachPageDiagnostics = (activePage: Page) => {
      if (attachedPages.has(activePage)) {
        return;
      }

      attachedPages.add(activePage);
      getTabId(activePage);
      void idleTrackerFor(activePage);

      activePage.on("console", (message) => {
        const location = message.location();
        const entry: BrowserConsoleLog = {
          type: message.type(),
          text: message.text(),
          argumentCount: message.args().length,
          timestampMs: Date.now(),
        };

        entry.location = {
          ...ifDefined(location.url || undefined, (value) => ({ url: value })),
          lineNumber: location.lineNumber,
          columnNumber: location.columnNumber,
        };

        const masked = browserLogs.log(entry);
        debugLog("console", masked.type, masked.text);
      });

      activePage.on("pageerror", (error) => {
        const masked = browserLogs.error({
          name: error.name,
          message: error.message,
          ...ifDefined(error.stack, (value) => ({ stack: value })),
        });
        debugLog("pageerror", masked.message);
      });

      activePage.on("download", (download) => {
        debugLog("download", getTabId(activePage), download.suggestedFilename(), download.url());
        flushDownload(download);
      });

      activePage.on("dialog", (dialog) => {
        const activeHandler = dialogHandler;
        if (!activeHandler) return;
        let handled = false;
        const info: BrowserDialogInfo = {
          type: parseDialogType(dialog.type()),
          message: dialog.message(),
          defaultValue: dialog.defaultValue(),
          accept: async (promptText?: string) => {
            if (handled) return;
            handled = true;
            await dialog.accept(promptText);
          },
          dismiss: async () => {
            if (handled) return;
            handled = true;
            await dialog.dismiss();
          },
        };
        void Promise.resolve(activeHandler(info))
          .catch((err) => {
            console.warn("[spana] Dialog handler failed:", err);
          })
          .finally(() => {
            if (!handled) {
              handled = true;
              void dialog.dismiss().catch(ignoreBestEffortFailure);
            }
          });
      });

      if (config.recordHar !== false) {
        // HAR capture is best effort: a request whose page closed mid-read is dropped from the HAR, not fatal to the flow.
        activePage.on("requestfinished", (request) => {
          void recordRequestFinished(activePage, request).catch(ignoreBestEffortFailure);
        });

        activePage.on("requestfailed", (request) => {
          void recordRequestFailed(activePage, request).catch(ignoreBestEffortFailure);
        });
      }

      activePage.on("framenavigated", (frame) => {
        if (frame === activePage.mainFrame()) {
          const u = frame.url();
          if (u) {
            navigationUrls.push(u);
            if (navigationUrls.length > 50) navigationUrls.shift();
          }
        }
      });

      activePage.on("response", (response) => {
        try {
          if (
            response.frame() === activePage.mainFrame() &&
            response.request().isNavigationRequest()
          ) {
            lastNavigationStatus = response.status();
          }
        } catch {
          // ignore response tracking errors on closing pages
        }
      });

      activePage.on("request", (request) => {
        if (requestListeners.size === 0) return;
        const info = toBrowserRequestInfo(request);
        for (const listener of requestListeners) {
          try {
            listener(info);
          } catch {
            // ignore listener errors
          }
        }
      });

      activePage.on("close", () => {
        debugLog("tabClosed", tabIds.get(activePage) ?? "untracked");
      });
    };

    const clearStorage = async () => {
      await context.clearCookies();
      await page.evaluate(CLEAR_STORAGE_SCRIPT);
    };

    const applyNetworkConditions = async () => {
      const resolved = resolveNetworkConditions(currentNetworkConditions);

      const needsThrottling =
        resolved.latencyMs > 0 ||
        resolved.downloadThroughputKbps >= 0 ||
        resolved.uploadThroughputKbps >= 0;

      if (browserName !== "chromium" && needsThrottling) {
        throw new DriverError({
          message:
            "setNetworkConditions() latency and throughput controls are only supported with the chromium browser. Use offline mode only for firefox or webkit.",
        });
      }

      await context.setOffline(resolved.offline);

      const shouldUseCDP =
        browserName === "chromium" && (needsThrottling || cdpSession !== undefined);

      if (resolved.offline || needsThrottling) {
        offlineDirty = true;
      }
      if (!shouldUseCDP) {
        return;
      }

      if (needsThrottling) {
        networkThrottlingDirty = true;
      }
      const session = cdpSession ?? (cdpSession = await context.newCDPSession(page));
      await session.send("Network.enable");
      await session.send("Network.emulateNetworkConditions", {
        offline: resolved.offline,
        latency: resolved.latencyMs,
        downloadThroughput: toBytesPerSecond(resolved.downloadThroughputKbps),
        uploadThroughput: toBytesPerSecond(resolved.uploadThroughputKbps),
      });
    };

    const applyRouteDefinition = async (definition: RouteDefinition) => {
      const handler = (() => {
        if (definition.kind === "mock") {
          return async (route: Route) => {
            await route.fulfill(buildMockResponse(definition.response));
          };
        }
        if (definition.kind === "block") {
          return async (route: Route) => {
            await route.abort();
          };
        }
        return async (route: Route) => {
          const state = { handled: false };
          const reqInfo = toBrowserRequestInfo(route.request());
          const wrapped: BrowserRoute = {
            request: () => reqInfo,
            continue: async (overrides) => {
              if (state.handled) return;
              state.handled = true;
              await route.continue(overrides);
            },
            fallback: async (overrides) => {
              if (state.handled) return;
              state.handled = true;
              await route.fallback(overrides);
            },
            abort: async (errorCode) => {
              if (state.handled) return;
              state.handled = true;
              await route.abort(errorCode);
            },
            fulfill: async (response) => {
              if (state.handled) return;
              state.handled = true;
              await route.fulfill(buildMockResponse(response));
            },
            fetch: async (overrides) => {
              const res = await route.fetch(overrides);
              return {
                url: res.url(),
                status: res.status(),
                statusText: res.statusText(),
                headers: res.headers(),
                method: overrides?.method ?? reqInfo.method,
                body: () => res.text(),
                json: async <T = unknown>(): Promise<T> =>
                  uncheckedCast<T>(Schema.decodeSync(PlaywrightJsonSchema)(await res.text())),
              };
            },
          };
          try {
            await definition.handler(wrapped);
          } finally {
            if (!state.handled) {
              state.handled = true;
              await route.continue().catch(() => {});
            }
          }
        };
      })();

      await context.route(definition.matcher, handler);
      appliedRoutes.push({
        matcher: definition.matcher,
        handler,
        ...ifDefined(definition.kind === "handler" ? definition.handler : undefined, (value) => ({
          userHandler: value,
        })),
        definition,
      });
    };

    /** Register and apply a route; a definition that fails to apply is not kept. */
    const addRouteDefinition = async (definition: RouteDefinition) => {
      routeDefinitions.push(definition);
      try {
        await applyRouteDefinition(definition);
        routesDirty = true;
      } catch (error) {
        const index = routeDefinitions.lastIndexOf(definition);
        if (index !== -1) routeDefinitions.splice(index, 1);
        throw error;
      }
    };

    const reapplyRoutes = async () => {
      appliedRoutes = [];
      await routeDefinitions.reduce<Promise<void>>(
        (chain, definition) => chain.then(() => applyRouteDefinition(definition)),
        Promise.resolve(),
      );
    };

    // Playwright's setInputFiles takes an <input type=file> or the <label> of one. Like the Direct
    // CDP engine, spana also takes a wrapper holding a file input, or anything that opens a file
    // chooser when clicked (a button over a hidden input).
    const setFilesOn = async (target: Locator, pwFiles: PlaywrightInputFiles) => {
      try {
        await target.setInputFiles(pwFiles);
        return;
      } catch (e) {
        if (!/not an HTMLInputElement|Not an input\[type=file\]/i.test(String(e))) throw e;
      }
      const inner = target.locator("input[type=file]").first();
      if ((await inner.count()) > 0) {
        await inner.setInputFiles(pwFiles);
        return;
      }
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: FILE_CHOOSER_TIMEOUT_MS }),
        target.click(),
      ]);
      await chooser.setFiles(pwFiles);
    };

    const setFilesByLabelOrText = async (label: string | RegExp, pwFiles: PlaywrightInputFiles) => {
      try {
        await setFilesOn(page.getByLabel(label, { exact: true }), pwFiles);
      } catch {
        await setFilesOn(page.getByText(label, { exact: true }), pwFiles);
      }
    };

    const trySetFilesSimpleSelector = async (
      selector: NonPointObjectSelector,
      pwFiles: PlaywrightInputFiles,
    ): Promise<boolean> => {
      if (hasSelectorModifiers(selector)) return false;
      if ("testID" in selector) {
        await setFilesOn(page.getByTestId(selector.testID), pwFiles);
        return true;
      }
      if ("accessibilityLabel" in selector) {
        await setFilesOn(page.getByLabel(selector.accessibilityLabel, { exact: true }), pwFiles);
        return true;
      }
      if ("text" in selector) {
        await setFilesByLabelOrText(selector.text, pwFiles);
        return true;
      }
      return false;
    };

    const setInputFiles = async (selector: Selector, path: UploadFileInput) => {
      const pwFiles = normalizePlaywrightFiles(path);
      if (typeof selector === "string") {
        await setFilesByLabelOrText(selector, pwFiles);
        return;
      }
      if ("point" in selector) {
        throw new DriverError({
          message:
            "uploadFile() does not support point selectors on the web platform. Use testID, css, role, text, or accessibilityLabel.",
        });
      }
      if (await trySetFilesSimpleSelector(selector, pwFiles)) return;
      await setFilesOn(resolvePlaywrightLocator(page, selector), pwFiles);
    };

    // Resolves once a new page's resource blocking is in place (before spana navigates it).
    const pageBlockReady = new WeakMap<Page, Promise<void>>();
    const applyContextSpeedOptions = async (ctx: BrowserContext): Promise<boolean> => {
      await applyContextInitScripts(ctx, config);
      return await applyContextResourceBlocking(ctx, config, pageBlockReady);
    };

    const ensureCdpSession = async (
      targetCtx: BrowserContext = context,
      targetPage: Page = page,
    ): Promise<CDPSession> => {
      if (targetCtx === context && targetPage === page && cdpSession) {
        return cdpSession;
      }
      const session = await targetCtx.newCDPSession(targetPage);
      if (targetCtx === context && targetPage === page) {
        cdpSession = session;
      }
      return session;
    };

    const attachVirtualAuthenticatorOn = async (
      targetCtx: BrowserContext,
      targetPage: Page,
      opts?: VirtualAuthenticatorOptions,
    ): Promise<{ session: CDPSession; authenticatorId: string }> => {
      if (browserName !== "chromium") {
        throw new DriverError({
          message: "enableVirtualAuthenticator() is only supported on Chromium browsers.",
        });
      }
      const session = await ensureCdpSession(targetCtx, targetPage);
      await session.send("WebAuthn.enable", { enableUI: false });
      const res: unknown = await session.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: opts?.protocol ?? "ctap2",
          transport: opts?.transport ?? "internal",
          hasResidentKey: opts?.hasResidentKey ?? true,
          hasUserVerification: opts?.hasUserVerification ?? true,
          isUserVerified: opts?.isUserVerified ?? true,
          automaticPresenceSimulation: opts?.automaticPresenceSimulation ?? true,
        },
      });
      const authenticatorId =
        isRecord(res) && typeof res["authenticatorId"] === "string"
          ? res["authenticatorId"]
          : "virtual-auth-1";
      return { session, authenticatorId };
    };

    const closeContextInBackground = (oldContext: BrowserContext, oldPage?: Page, delayMs = 0) => {
      const trigger =
        delayMs > 0 ? new Promise<void>((r) => setTimeout(r, delayMs)) : Promise.resolve();
      const p = trigger
        .then(() =>
          Promise.allSettled([...ifTruthyItems(oldPage, (pg) => [pg.close()]), oldContext.close()]),
        )
        .catch(() => {})
        .finally(() => {
          const idx = backgroundCloses.indexOf(p);
          if (idx >= 0) void backgroundCloses.splice(idx, 1);
        });
      backgroundCloses.push(p);
    };

    const prepareContextSlot = async (storageStatePath?: string) => {
      const effectiveDpr = config.deviceScaleFactor ?? config.viewport?.deviceScaleFactor;
      const effectiveIsMobile =
        config.isMobile ?? config.mobile ?? config.viewport?.isMobile ?? config.viewport?.mobile;
      const effectiveHasTouch = config.hasTouch ?? config.viewport?.hasTouch;
      const videoOpts = typeof config.recordVideo === "object" ? config.recordVideo : undefined;
      const nextCtx = await browser.newContext({
        acceptDownloads: true,
        ...ifTruthy(storageStatePath, (val) => ({ storageState: val })),
        ...ifTruthy(config.viewport, (v) => ({ viewport: { width: v.width, height: v.height } })),
        ...ifDefined(effectiveDpr, (v) => ({ deviceScaleFactor: v })),
        ...ifDefined(effectiveIsMobile, (v) => ({ isMobile: v })),
        ...ifDefined(effectiveHasTouch, (v) => ({ hasTouch: v })),
        ...ifTruthy(config.httpCredentials, (v) => ({ httpCredentials: v })),
        ...ifTruthy(config.locale, (v) => ({ locale: v })),
        ...ifTruthy(config.userAgent, (v) => ({ userAgent: v })),
        ...ifTruthy(config.timezoneId, (v) => ({ timezoneId: v })),
        ...ifTruthy(config.colorScheme, (v) => ({ colorScheme: v })),
        ...ifTruthy(config.reducedMotion, (v) => ({ reducedMotion: v })),
        ...ifTruthy(videoOpts, (v) => ({ recordVideo: v })),
      });
      contextHasPersistentBlockRoute = await applyContextSpeedOptions(nextCtx);
      const nextPage = await nextCtx.newPage();
      await pageBlockReady.get(nextPage);
      let nextCdp: CDPSession | undefined;
      let nextAuthId: string | undefined;
      if (config.virtualAuthenticator && browserName === "chromium") {
        const authOpts =
          typeof config.virtualAuthenticator === "object" ? config.virtualAuthenticator : undefined;
        const attached = await attachVirtualAuthenticatorOn(nextCtx, nextPage, authOpts);
        nextCdp = attached.session;
        nextAuthId = attached.authenticatorId;
      }
      return {
        context: nextCtx,
        page: nextPage,
        cdpSession: nextCdp,
        authenticatorId: nextAuthId,
      };
    };

    const schedulePrefetchNextContext = () => {
      if (!isolation.enabled || isolation.mode !== "fresh" || prefetchedSlotPromise) return;
      prefetchedSlotPromise = prepareContextSlot(config.storageState);
      prefetchedSlotPromise.catch(() => {
        prefetchedSlotPromise = undefined;
      });
    };

    const clearAllDirtyFlags = () => {
      routesDirty = false;
      viewportDirty = false;
      chromiumViewportMetricsDirty = false;
      mediaDirty = false;
      chromiumEmulationDirty = false;
      geolocationDirty = false;
      permissionsDirty = false;
      offlineDirty = false;
      networkThrottlingDirty = false;
      clockDirty = false;
    };

    const createContextAndPage = async (storageStatePath?: string) => {
      const slot = await prepareContextSlot(storageStatePath);
      context = slot.context;
      page = slot.page;
      cdpSession = slot.cdpSession;
      activeAuthenticatorId = slot.authenticatorId;
      isAtBlank = true;
      hydratedReadyOrigin = null;
      clearAllDirtyFlags();
      attachPageDiagnostics(page);
      // failFastWhenIdle must see requests from the first navigation on (an EventSource opened
      // by an inline script would otherwise start before the tracker's Network.enable).
      await idleTrackerFor(page);

      await reapplyRoutes();
      if (Object.keys(currentNetworkConditions).length > 0) {
        await applyNetworkConditions();
      }
    };

    const replaceContext = async (storageStatePath?: string) => {
      const previousContext = context;
      const previousPage = page;
      const url = currentPageUrl(page);

      await createContextAndPage(storageStatePath);

      if (url && url !== "about:blank") {
        await page.goto(url);
        isAtBlank = false;
      }

      closeContextInBackground(previousContext, previousPage);
    };

    const closeExtraPagesAndWipeOrigins = async (): Promise<void> => {
      const [firstPage, ...extraPages] = context.pages();
      if (!firstPage) {
        page = await context.newPage();
        await pageBlockReady.get(page);
        isAtBlank = true;
        return;
      }
      page = firstPage;
      if (extraPages.length === 0) return;
      const primaryOrigin = extractHttpOrigin(currentPageUrl(firstPage));
      await Promise.all(
        extraPages.map(async (extraPage) => {
          const extraOrigin = extractHttpOrigin(currentPageUrl(extraPage));
          if (extraOrigin && extraOrigin !== primaryOrigin) {
            await extraPage.evaluate(WIPE_ORIGIN_STATE_SCRIPT).catch(() => {});
          }
          await extraPage.close().catch(() => {});
        }),
      );
    };

    const pushDirtyStateResets = (resetOps: Array<Promise<unknown>>) => {
      if (routesDirty) {
        routesDirty = false;
        const toUnroute = appliedRoutes;
        appliedRoutes = [];
        routeDefinitions.length = 0;
        if (!contextHasPersistentBlockRoute && typeof context.unrouteAll === "function") {
          resetOps.push(context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {}));
        } else if (toUnroute.length > 0) {
          resetOps.push(
            Promise.all(
              toUnroute.map((appliedRoute) =>
                context.unroute(appliedRoute.matcher, appliedRoute.handler).catch(() => {}),
              ),
            ),
          );
        }
      }
      if (viewportDirty) {
        viewportDirty = false;
        const defaultViewport = config.viewport
          ? { width: config.viewport.width, height: config.viewport.height }
          : { width: 1280, height: 720 };
        if (typeof page.setViewportSize === "function") {
          resetOps.push(page.setViewportSize(defaultViewport).catch(() => {}));
        }
        if (chromiumViewportMetricsDirty) {
          chromiumViewportMetricsDirty = false;
          if (cdpSession) {
            resetOps.push(cdpSession.send("Emulation.clearDeviceMetricsOverride").catch(() => {}));
            resetOps.push(
              cdpSession
                .send("Emulation.setTouchEmulationEnabled", { enabled: Boolean(config.hasTouch) })
                .catch(() => {}),
            );
          }
        }
      }
      if (mediaDirty) {
        mediaDirty = false;
        if (typeof page.emulateMedia === "function") {
          resetOps.push(
            page
              .emulateMedia({
                colorScheme: config.colorScheme ?? null,
                reducedMotion: config.reducedMotion ?? null,
              })
              .catch(() => {}),
          );
        }
      }
      if (chromiumEmulationDirty) {
        chromiumEmulationDirty = false;
        if (cdpSession) {
          resetOps.push(
            cdpSession
              .send("Emulation.setLocaleOverride", { locale: config.locale ?? "" })
              .catch(() => {}),
          );
          resetOps.push(
            cdpSession
              .send("Emulation.setTimezoneOverride", { timezoneId: config.timezoneId ?? "" })
              .catch(() => {}),
          );
          if (config.userAgent !== undefined) {
            resetOps.push(
              cdpSession
                .send("Emulation.setUserAgentOverride", {
                  userAgent: config.userAgent,
                  ...ifTruthy(config.locale, (val) => ({ acceptLanguage: val })),
                })
                .catch(() => {}),
            );
          }
        }
      }
      if (geolocationDirty) {
        geolocationDirty = false;
        if (typeof context.setGeolocation === "function") {
          resetOps.push(context.setGeolocation(null).catch(() => {}));
        }
      }
      if (permissionsDirty) {
        permissionsDirty = false;
        if (typeof context.clearPermissions === "function") {
          resetOps.push(context.clearPermissions().catch(() => {}));
        }
      }
      if (offlineDirty) {
        offlineDirty = false;
        currentNetworkConditions = {};
        if (typeof context.setOffline === "function") {
          resetOps.push(context.setOffline(false).catch(() => {}));
        }
        if (networkThrottlingDirty) {
          networkThrottlingDirty = false;
          if (cdpSession) {
            resetOps.push(
              cdpSession
                .send("Network.emulateNetworkConditions", {
                  offline: false,
                  latency: 0,
                  downloadThroughput: -1,
                  uploadThroughput: -1,
                })
                .catch(() => {}),
            );
          }
        }
      }
      if (clockDirty) {
        clockDirty = false;
        if (page.clock) {
          if (typeof page.clock.setSystemTime === "function") {
            resetOps.push(page.clock.setSystemTime(Date.now()).catch(() => {}));
          }
          if (typeof page.clock.resume === "function") {
            resetOps.push(page.clock.resume().catch(() => {}));
          }
        }
      }
    };

    const navigateToBlank = async () => {
      await page.goto("about:blank");
      isAtBlank = true;
      hydratedReadyOrigin = null;
    };

    const resetHotCacheContext = async () => {
      await closeExtraPagesAndWipeOrigins();
      const resetOps: Array<Promise<unknown>> = [context.clearCookies().catch(() => {})];
      pushDirtyStateResets(resetOps);
      const curUrl = currentPageUrl(page);
      const onHttp = !isAtBlank && isHttpOriginUrl(curUrl);
      if (onHttp) {
        resetOps.push(page.evaluate(WIPE_ORIGIN_STATE_SCRIPT).catch(() => {}));
      }
      await Promise.all(resetOps);
      if (!isAtBlank || (curUrl && curUrl !== "about:blank")) {
        await navigateToBlank();
      }
    };

    const resetHydratedContext = async () => {
      await closeExtraPagesAndWipeOrigins();
      const resetOps: Array<Promise<unknown>> = [context.clearCookies().catch(() => {})];
      pushDirtyStateResets(resetOps);
      const curUrl = currentPageUrl(page);
      const onHttp = !isAtBlank && isHttpOriginUrl(curUrl);
      if (!onHttp) {
        await Promise.all(resetOps);
        if (!isAtBlank || (curUrl && curUrl !== "about:blank")) {
          await navigateToBlank();
        }
        return;
      }
      const script = buildHydratedResetScript(config.hydratedResetScript);
      const [rawRes] = await Promise.all([
        page.evaluate<unknown>(script).catch(() => null),
        ...resetOps,
      ]);
      const parsed = parseHydratedResetResult(rawRes);
      if (parsed.ranHook && parsed.origin) {
        hydratedReadyOrigin = parsed.origin;
        isAtBlank = false;
      } else {
        await navigateToBlank();
      }
    };

    let hasFlowInitScripts = false;
    let clockInitScript: { dispose(): Promise<void> } | undefined;
    const setClockInitScript = async (script: string | null) => {
      const previous = clockInitScript;
      clockInitScript = undefined;
      await previous?.dispose().catch(ignoreBestEffortFailure);
      if (!script) return;
      const added: unknown = await context.addInitScript(script);
      if (isDisposable(added)) clockInitScript = added;
      // An older Playwright cannot take an init script back: it stays for the life of its context.
      else hasFlowInitScripts = true;
    };
    const rotateFreshContext = async () => {
      hasFlowInitScripts = false;
      clearAllDirtyFlags();
      isAtBlank = true;
      hydratedReadyOrigin = null;
      const previousContext = context;
      const pendingSlot = prefetchedSlotPromise;
      prefetchedSlotPromise = undefined;
      const slot = pendingSlot ? await pendingSlot : await prepareContextSlot(config.storageState);
      context = slot.context;
      page = slot.page;
      cdpSession = slot.cdpSession;
      activeAuthenticatorId = slot.authenticatorId;
      attachPageDiagnostics(page);
      await reapplyRoutes();
      if (Object.keys(currentNetworkConditions).length > 0) {
        await applyNetworkConditions();
      }
      // Close old context asynchronously after navigation settles (avoids colliding with next page load)
      closeContextInBackground(previousContext, undefined, 120);
    };

    const beginFlow = async (flowName: string) => {
      currentFlowName = flowName;
      hydratedReadyOrigin = null;
      await setClockInitScript(null);
      resetWebDiagnostics();
      navigationUrls.length = 0;
      lastNavigationStatus = null;
      activeLocale = config.locale;
      activeUserAgent = config.userAgent;
      harEntries = [];
      harPages = new Map();
      tabIds = new Map();
      nextTabId = 1;
      queuedDownloads = [];
      for (const waiter of downloadWaiters) {
        waiter.reject(
          new Error("A new flow started before downloadFile() received a download event."),
        );
      }
      downloadWaiters = [];

      if (
        hasRunFirstFlow &&
        (hasFlowInitScripts || (isolation.enabled && isolation.mode === "fresh"))
      ) {
        await rotateFreshContext();
      } else if (hasRunFirstFlow && isolation.enabled && isolation.mode === "hydrated") {
        await resetHydratedContext();
      } else if (hasRunFirstFlow && isolation.enabled) {
        await resetHotCacheContext();
      } else {
        const [firstPage, ...extraPages] = context.pages();
        if (!firstPage) {
          page = await context.newPage();
          await pageBlockReady.get(page);
          isAtBlank = true;
        } else {
          page = firstPage;
          await Promise.all(extraPages.map((extraPage) => extraPage.close()));
        }
      }

      hasRunFirstFlow = true;

      attachPageDiagnostics(page);
      await idleTrackerFor(page);
      getTabId(page);
      updateHarPage(page);
      debugLog("beginFlow", flowName);
    };

    yield* Effect.tryPromise({
      try: () => createContextAndPage(config.storageState),
      catch: (e) => new DriverError({ message: `Failed to create page: ${formatError(e)}` }),
    });

    const queryCrossOriginPlaywrightFrames = async (
      selector: Selector,
    ): Promise<DomElementMatch[]> => {
      const split = splitFrameSelector(selector);
      if (!split) return [];
      const { frame: frameSel, inner: innerSel } = split;
      const iframeHandle = await frameElementHandle(page, frameSel);
      if (!iframeHandle) return [];
      const [contentFrame, frameBox] = await Promise.all([
        iframeHandle.contentFrame().catch(() => null),
        iframeHandle.boundingBox().catch(() => null),
      ]);
      if (!contentFrame) return [];
      const rawMatches = await contentFrame
        .evaluate<PwDomResult>(buildDomQueryScript(innerSel))
        .catch(() => null);
      const matches = parseDomElementMatches(rawMatches);
      if (matches.length === 0) return [];
      const ox = frameBox?.x ?? 0;
      const oy = frameBox?.y ?? 0;
      return matches.map((m) =>
        Object.assign({}, m, {
          inIframe: true,
          rect: Object.assign({}, m.rect, { x: m.rect.x + ox, y: m.rect.y + oy }),
        }),
      );
    };

    const pollFrameSelector = async (
      selector: Selector,
      forAction: boolean,
      deadline: number,
    ): Promise<DomElementMatch[]> => {
      if (Date.now() >= deadline) return [];
      const res = parseDomElementMatches(await invokePwDom(page, "query", [selector]));
      const hits = res.length > 0 ? res : await queryCrossOriginPlaywrightFrames(selector);
      const filtered = hits.filter((m) => m.visible && (!forAction || m.enabled));
      if (filtered.length > 0) return filtered;
      await new Promise((r) => setTimeout(r, 50));
      return pollFrameSelector(selector, forAction, deadline);
    };

    const waitForSelectorWhenIdle = async (
      selector: Selector,
      opts: NonNullable<Parameters<NonNullable<DomChannel["waitForSelector"]>>[1]>,
      tracker: NetworkIdleTracker,
      deadline: number,
      quietMs: number,
    ): Promise<DomElementMatch[]> => {
      const hits = parseDomElementMatches(
        await invokePwDom(page, "waitForSelector", [
          selector,
          {
            ...opts,
            timeoutMs: Math.max(10, deadline - Date.now()),
            hostTracksNetwork: true,
          },
        ]),
      );
      if (hits.length > 0 || Date.now() >= deadline) return hits;
      const busyMs = tracker.busyForMs(quietMs, opts.idleStreams);
      if (busyMs <= 0) return hits;
      await new Promise((r) => setTimeout(r, Math.min(busyMs, Math.max(0, deadline - Date.now()))));
      return waitForSelectorWhenIdle(selector, opts, tracker, deadline, quietMs);
    };

    const waitForMatchInFrame = async (
      split: { frame: Selector; inner: Selector },
      opts: Parameters<NonNullable<DomChannel["waitForMatch"]>>[1],
    ): Promise<DomWaitForMatchResult> => {
      const timeoutMs = opts.timeoutMs ?? 5000;
      const deadline = Date.now() + timeoutMs;
      const cf = await waitForIframeContentFrame(page, selectorToFrameCss(split.frame), deadline);
      if (!cf) {
        throw new Error(
          `Iframe matching ${JSON.stringify(split.frame)} not found within ${timeoutMs}ms`,
        );
      }
      const remaining = Math.max(50, deadline - Date.now());
      const frameRes: unknown = await cf
        .evaluate(
          buildDomWaitForMatchScript(split.inner, {
            ...opts,
            timeoutMs: remaining,
          }),
        )
        .catch(() => null);
      return isDomWaitForMatchResult(frameRes) ? frameRes : { matched: false };
    };

    const domChannel: DomChannel | undefined =
      config.enableDomChannel === false
        ? undefined
        : {
            kind: "playwright",
            isConnected: () =>
              Boolean(page) && (typeof page.isClosed !== "function" || !page.isClosed()),
            connect: async () => {},
            disconnect: async () => {},
            evaluate: async <T = unknown>(
              script: string | ((...args: never[]) => T),
              ...args: unknown[]
            ): Promise<T> => evaluateOnPage<T>(page, script, args),
            evaluateInFrame: async <T = unknown>(
              frameSelector: Selector,
              script: string | ((doc: never, win: never, ...args: never[]) => T),
              ...args: unknown[]
            ): Promise<T> => {
              const rawScript =
                typeof script === "string"
                  ? script
                  : uncheckedCast<Parameters<typeof buildDomFrameEvaluateScript>[1]>(script);
              const parentRes = await page
                .evaluate<
                  { __spanaFrameEvalOk: true; value: T } | { __spanaFrameEvalOk?: false } | null
                >(buildDomFrameEvaluateScript(frameSelector, rawScript, args))
                .catch(() => null);
              if (
                parentRes !== null &&
                typeof parentRes === "object" &&
                parentRes["__spanaFrameEvalOk"] === true
              ) {
                return parentRes.value;
              }
              const iframeHandle = await frameElementHandle(page, frameSelector, {
                waitForMount: true,
              });
              const cf = iframeHandle ? await iframeHandle.contentFrame().catch(() => null) : null;
              if (!cf) {
                throw new Error(`Iframe matching ${JSON.stringify(frameSelector)} not found`);
              }
              const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
              const expr =
                typeof script === "function"
                  ? `(${script.toString()})(document, window${serializedArgs ? `, ${serializedArgs}` : ""})`
                  : script;
              return uncheckedCast<T>(await cf.evaluate(expr));
            },
            query: async (selector) => {
              const res = parseDomElementMatches(await invokePwDom(page, "query", [selector]));
              if (res.length > 0) return res;
              return queryCrossOriginPlaywrightFrames(selector);
            },
            waitForSelector: async (selector, opts) => {
              if (typeof selector === "object" && "frame" in selector && selector.frame) {
                const deadline = Date.now() + (opts?.timeoutMs ?? 5000);
                return pollFrameSelector(selector, Boolean(opts?.forAction), deadline);
              }
              if (!opts?.failFastWhenIdle) {
                return parseDomElementMatches(
                  await invokePwDom(page, "waitForSelector", [selector, opts ?? {}]),
                );
              }
              // The page reports DOM quiet; an early empty answer stands only once the network
              // (seen from the host, streams included) has been quiet too, as on Direct CDP (1.22).
              const tracker = await idleTrackerFor(page);
              const deadline = Date.now() + (opts.timeoutMs ?? 5000);
              const quietMs = Math.max(50, Math.round(opts.idleQuietMs ?? 250));
              return waitForSelectorWhenIdle(selector, opts, tracker, deadline, quietMs);
            },
            waitForHidden: async (selector, opts) =>
              Boolean(await invokePwDom(page, "waitForHidden", [selector, opts ?? {}])),
            supportsInlineTapGuard: () => true,
            checkTapGuard: async () =>
              page
                .evaluate(
                  `(() => {
                      const missed = Boolean(window.__spanaTapMissed);
                      if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
                      delete window.__spanaTapMissed;
                      return missed;
                    })()`,
                )
                .then(Boolean, () => false),
            waitForMatch: async (selector, opts) => {
              const split = splitFrameSelector(selector);
              if (split) return waitForMatchInFrame(split, opts);
              const res = await invokePwDom(page, "waitForMatch", [selector, opts]);
              return isDomWaitForMatchResult(res) ? res : { matched: false };
            },
            fillDom: async (selector, value, opts) => {
              const callExpr = buildInjectedCallScript("fill", selector, value, opts ?? {});
              let res = await page.evaluate(callExpr);
              if (res === SPANA_RUNTIME_MISSING_SENTINEL) {
                await page.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
                res = await page.evaluate(callExpr);
              }
              if (res) return true;
              const split = splitFrameSelector(selector);
              if (split) {
                const iframeHandle = await frameElementHandle(page, split.frame);
                const cf = iframeHandle
                  ? await iframeHandle.contentFrame().catch(() => null)
                  : null;
                if (cf) {
                  return Boolean(
                    await cf
                      .evaluate(buildDomFillScript(split.inner, value, opts))
                      .catch(() => false),
                  );
                }
              }
              return false;
            },
            scrollIntoView: async (selector) => {
              const callExpr = buildInjectedCallScript("scrollIntoView", selector);
              let res: unknown = await page.evaluate(callExpr);
              if (res === SPANA_RUNTIME_MISSING_SENTINEL) {
                await page.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
                res = await page.evaluate(callExpr);
              }
              return isDomElementMatch(res) ? res : null;
            },
            focusDom: async (selector) => {
              const callExpr = buildInjectedCallScript("focus", selector);
              let res = await page.evaluate(callExpr);
              if (res === SPANA_RUNTIME_MISSING_SENTINEL) {
                await page.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
                res = await page.evaluate(callExpr);
              }
              if (res) return true;
              const split = splitFrameSelector(selector);
              if (split) {
                const iframeHandle = await frameElementHandle(page, split.frame);
                const cf = iframeHandle
                  ? await iframeHandle.contentFrame().catch(() => null)
                  : null;
                if (cf) {
                  return Boolean(
                    await cf.evaluate(buildDomFocusScript(split.inner)).catch(() => false),
                  );
                }
              }
              return false;
            },
            tapDom: async (selector) => {
              const callExpr = buildInjectedCallScript("tap", selector);
              let res = await page.evaluate(callExpr);
              if (res === SPANA_RUNTIME_MISSING_SENTINEL) {
                await page.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
                res = await page.evaluate(callExpr);
              }
              if (res) return true;
              const split = splitFrameSelector(selector);
              if (split) {
                const iframeHandle = await frameElementHandle(page, split.frame);
                const cf = iframeHandle
                  ? await iframeHandle.contentFrame().catch(() => null)
                  : null;
                if (cf) {
                  return Boolean(
                    await cf.evaluate(buildDomTapScript(split.inner)).catch(() => false),
                  );
                }
              }
              return false;
            },
            runBatch: async (
              ops: readonly BatchStepOp[],
              defaultTimeoutMs = 5_000,
            ): Promise<BatchRunResponse> => {
              const callExpr = buildInjectedCallScript("runBatch", ops, defaultTimeoutMs);
              const res = await page.evaluate(callExpr);
              if (res !== SPANA_RUNTIME_MISSING_SENTINEL) {
                return uncheckedCast<BatchRunResponse>(res);
              }
              await page.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
              return uncheckedCast<BatchRunResponse>(await page.evaluate(callExpr));
            },
          };

    const applyChromiumViewportMetrics = async (viewport: WebViewportConfig) => {
      if (browserName !== "chromium" || !hasViewportMobileOptions(viewport)) return;
      chromiumViewportMetricsDirty = true;
      const session = await ensureCdpSession();
      await session
        .send("Emulation.setDeviceMetricsOverride", buildViewportMetricsOverride(viewport, config))
        .catch(() => {});
      if (viewport.hasTouch !== undefined) {
        await session
          .send("Emulation.setTouchEmulationEnabled", {
            enabled: viewport.hasTouch,
            ...whenObj(viewport.hasTouch, { maxTouchPoints: 5 }),
          })
          .catch(() => {});
      }
    };

    const resolveEffectiveUa = async (): Promise<string> => {
      if (activeUserAgent) return activeUserAgent;
      const currentUa = await page.evaluate(() => navigator.userAgent).catch(() => "");
      return currentUa ? currentUa.replaceAll("HeadlessChrome/", "Chrome/") : "";
    };

    const applyChromiumEmulationOverrides = async (emulationOpts: BrowserEmulationOptions) => {
      const hasCdpOverrides =
        emulationOpts.locale !== undefined ||
        emulationOpts.timezoneId !== undefined ||
        emulationOpts.userAgent !== undefined;
      if (browserName !== "chromium" || !hasCdpOverrides) return;
      chromiumEmulationDirty = true;
      const session = await ensureCdpSession();
      if (emulationOpts.locale !== undefined) {
        await session
          .send("Emulation.setLocaleOverride", { locale: emulationOpts.locale })
          .catch(() => {});
      }
      if (emulationOpts.timezoneId !== undefined) {
        await session
          .send("Emulation.setTimezoneOverride", { timezoneId: emulationOpts.timezoneId })
          .catch(() => {});
      }
      if (emulationOpts.userAgent !== undefined || emulationOpts.locale !== undefined) {
        const uaToUse = await resolveEffectiveUa();
        await session
          .send("Emulation.setUserAgentOverride", {
            userAgent: uaToUse,
            ...ifTruthy(activeLocale, (val) => ({ acceptLanguage: val })),
          })
          .catch(() => {});
      }
    };

    let coveragePage: Page | undefined;
    const service: RawDriverService = {
      ...ifTruthy(domChannel, (v) => ({ domChannel: v })),
      beginFlow: (flowName) =>
        Effect.tryPromise({
          try: () => beginFlow(flowName),
          catch: (e) =>
            new DriverError({ message: `Failed to prepare flow ${flowName}: ${formatError(e)}` }),
        }),

      dumpHierarchy: Effect.tryPromise({
        try: async (): Promise<RawHierarchy> => {
          // page.evaluate runs in the browser context — DOM types exist there, not in our TS
          // Stringified in the page: Playwright's own serializer takes ~15x longer for a
          // large tree (800 ms vs 50 ms for 16,000 elements), paid on every failure capture.
          const tree = await page.evaluate<string>(`
              (function() {
                function walk(el) {
                  var rect = el.getBoundingClientRect();
                  var style = window.getComputedStyle(el);
                  var isVisible = style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
                  return {
                    tag: el.tagName.toLowerCase(),
                    id: el.getAttribute("data-testid") || el.getAttribute("testID") || undefined,
                    text: el.childNodes.length === 1 && el.childNodes[0] && el.childNodes[0].nodeType === 3
                      ? (el.childNodes[0].textContent || "").trim() || undefined
                      : undefined,
                    value: (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") ? (el.value !== undefined ? String(el.value) : undefined) : undefined,
                    accessibilityLabel: el.getAttribute("aria-label") || undefined,
                    role: el.getAttribute("role") || undefined,
                    bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                    enabled: !el.hasAttribute("disabled"),
                    visible: isVisible && rect.width > 0 && rect.height > 0,
                    clickable: el.tagName === "BUTTON" || el.tagName === "A" || el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.getAttribute("role") === "button" || el.onclick !== null,
                    attributes: (function() { var a = {}; for (var i = 0; i < el.attributes.length; i++) { var attr = el.attributes[i]; a[attr.name] = attr.value; } return Object.keys(a).length > 0 ? a : undefined; })(),
                    children: Array.from(el.children).map(walk),
                  };
                }
                return JSON.stringify(walk(document.body));
              })()
            `);
          return tree;
        },
        catch: (e) => new DriverError({ message: `Failed to dump hierarchy: ${formatError(e)}` }),
      }),

      tapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: async () => {
            await page.mouse.click(x, y);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to tap at (${x}, ${y}): ${formatError(e)}` }),
        }),

      doubleTapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () => page.mouse.dblclick(x, y),
          catch: (e) =>
            new DriverError({ message: `Failed to double tap at (${x}, ${y}): ${formatError(e)}` }),
        }),

      longPressAtCoordinate: (x, y, duration) =>
        Effect.tryPromise({
          try: async () => {
            await page.mouse.move(x, y);
            await page.mouse.down();
            await new Promise<void>((r) => setTimeout(r, duration));
            await page.mouse.up();
          },
          catch: (e) =>
            new DriverError({ message: `Failed to long press at (${x}, ${y}): ${formatError(e)}` }),
        }),

      swipe: (startX, startY, endX, endY, duration) =>
        Effect.tryPromise({
          try: async () => {
            await page.evaluate(`
              (function() {
                function isScrollable(el) {
                  if (!el) return false;
                  var style = window.getComputedStyle(el);
                  var canScrollY = /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
                  var canScrollX = /(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
                  return canScrollY || canScrollX;
                }
                function findScrollable(el) {
                  var current = el;
                  while (current && current !== document.body) {
                    if (isScrollable(current)) return current;
                    current = current.parentElement;
                  }
                  return document.scrollingElement || document.documentElement || document.body;
                }
                var target = document.elementFromPoint(${startX}, ${startY});
                var scroller = findScrollable(target);
                var left = ${startX - endX};
                var top = ${startY - endY};
                if (scroller && typeof scroller.scrollBy === "function") {
                  scroller.scrollBy({ left: left, top: top, behavior: "auto" });
                  return;
                }
                if (scroller) {
                  scroller.scrollLeft += left;
                  scroller.scrollTop += top;
                }
              })()
            `);
            await new Promise<void>((resolve) => setTimeout(resolve, duration));
          },
          catch: (e) => new DriverError({ message: `Failed to swipe: ${formatError(e)}` }),
        }),

      inputText: (text) =>
        Effect.tryPromise({
          try: () => page.keyboard.insertText(text),
          catch: (e) => new DriverError({ message: `Failed to input text: ${formatError(e)}` }),
        }),

      typeText: (text, opts) =>
        Effect.tryPromise({
          try: () => page.keyboard.type(text, opts?.delay ? { delay: opts.delay } : undefined),
          catch: (e) => new DriverError({ message: `Failed to type text: ${formatError(e)}` }),
        }),

      pressKey: (key) =>
        Effect.tryPromise({
          try: () => page.keyboard.press(key),
          catch: (e) =>
            new DriverError({ message: `Failed to press key ${key}: ${formatError(e)}` }),
        }),

      keyDown: (key) =>
        Effect.tryPromise({
          try: () => page.keyboard.down(key),
          catch: (e) =>
            new DriverError({ message: `Failed to press keyDown ${key}: ${formatError(e)}` }),
        }),

      keyUp: (key) =>
        Effect.tryPromise({
          try: () => page.keyboard.up(key),
          catch: (e) =>
            new DriverError({ message: `Failed to release keyUp ${key}: ${formatError(e)}` }),
        }),

      mouseDown: (x, y, opts) =>
        Effect.tryPromise({
          try: async () => {
            const resolvedOpts = typeof x === "object" ? x : opts;
            if (typeof x === "number" && typeof y === "number") {
              await page.mouse.move(x, y);
            }
            await page.mouse.down({ button: resolvedOpts?.button ?? "left" });
          },
          catch: (e) =>
            new DriverError({
              message: `Failed to mouseDown${typeof x === "number" ? ` at (${x}, ${y})` : ""}: ${formatError(e)}`,
            }),
        }),

      mouseUp: (x, y, opts) =>
        Effect.tryPromise({
          try: async () => {
            const resolvedOpts = typeof x === "object" ? x : opts;
            if (typeof x === "number" && typeof y === "number") {
              await page.mouse.move(x, y);
            }
            await page.mouse.up({ button: resolvedOpts?.button ?? "left" });
          },
          catch: (e) =>
            new DriverError({
              message: `Failed to mouseUp${typeof x === "number" ? ` at (${x}, ${y})` : ""}: ${formatError(e)}`,
            }),
        }),

      mouseWheel: (x, y, deltaX, deltaY) =>
        Effect.tryPromise({
          try: async () => {
            await page.mouse.move(x, y);
            await page.mouse.wheel(deltaX, deltaY);
          },
          catch: (e) =>
            new DriverError({
              message: `Failed to mouseWheel (${deltaX}, ${deltaY}) at (${x}, ${y}): ${formatError(e)}`,
            }),
        }),

      hideKeyboard: Effect.void,

      takeScreenshot: Effect.tryPromise({
        try: async () => {
          const buffer = await page.screenshot();
          return new Uint8Array(buffer);
        },
        catch: (e) => new DriverError({ message: `Failed to take screenshot: ${formatError(e)}` }),
      }),

      takeFullPageScreenshot: () =>
        Effect.tryPromise({
          try: async () => {
            const buffer = await page.screenshot({ fullPage: true });
            return new Uint8Array(buffer);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to take fullPage screenshot: ${formatError(e)}` }),
        }),

      getDeviceInfo: Effect.tryPromise({
        try: async () => {
          const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
          return {
            platform: "web" as const,
            deviceId: `playwright-${browserName}`,
            name: browserLabels[browserName],
            isEmulator: false,
            screenWidth: viewport.width,
            screenHeight: viewport.height,
            driverType: "playwright" as const,
          };
        },
        catch: (e) => new DriverError({ message: `Failed to get device info: ${formatError(e)}` }),
      }),

      launchApp: (url, opts?: LaunchOptions) =>
        Effect.tryPromise({
          try: async () => {
            const rawTarget = opts?.deepLink || url || config.baseUrl || "about:blank";
            const targetUrl = resolveNavTargetUrl(rawTarget, config.baseUrl, page);
            const skipReload =
              isolation.mode === "hydrated" &&
              !opts?.clearState &&
              !opts?.deepLink &&
              !isAtBlank &&
              hydratedReadyOrigin !== null &&
              extractHttpOrigin(targetUrl) === hydratedReadyOrigin;
            hydratedReadyOrigin = null;
            if (opts?.clearState) {
              await clearStorage();
            }
            if (hasLaunchDeviceState(opts?.deviceState)) {
              console.warn(
                "deviceState launch overrides are ignored in web mode. " +
                  "Use browser-specific emulation when execution.web adds that support.",
              );
            }
            if (skipReload) {
              updateHarPage(page);
              debugLog("launchApp (hydrated skip)", targetUrl);
              return;
            }
            await page.goto(
              targetUrl,
              buildNavigationOptions(config.waitUntil, config.navigationTimeout),
            );
            isAtBlank = targetUrl === "about:blank";
            updateHarPage(page);
            schedulePrefetchNextContext();
            debugLog("launchApp", targetUrl);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to navigate to ${url}: ${formatError(e)}` }),
        }),

      stopApp: (_id) =>
        Effect.tryPromise({
          try: async () => {
            await page.goto("about:blank");
            isAtBlank = true;
            hydratedReadyOrigin = null;
            updateHarPage(page);
            debugLog("stopApp");
          },
          catch: (e) => new DriverError({ message: `Failed to stop app: ${formatError(e)}` }),
        }),

      killApp: (_id) =>
        Effect.tryPromise({
          try: async () => {
            const prefetched = prefetchedSlotPromise;
            prefetchedSlotPromise = undefined;
            if (ownsBrowser) {
              // Close the active page/context/browser directly without waiting on
              // background-closing contexts (which browser.close() tears down instantly).
              await Promise.race([
                Promise.allSettled([page.close(), context.close(), browser.close()]),
                new Promise((r) => setTimeout(r, 5000)),
              ]);
              return;
            }
            const prefetchedClose = prefetched
              ? prefetched.then((slot) => slot.context.close()).catch(() => {})
              : Promise.resolve();
            const drain = Promise.allSettled([
              page.close(),
              context.close(),
              prefetchedClose,
              ...backgroundCloses,
            ]);
            await Promise.race([drain, new Promise((r) => setTimeout(r, 3000))]);
          },
          catch: (e) => new DriverError({ message: `Failed to kill app: ${formatError(e)}` }),
        }),

      clearAppState: (_id) =>
        Effect.tryPromise({
          try: async () => {
            hydratedReadyOrigin = null;
            await clearStorage();
            debugLog("clearAppState");
          },
          catch: (e) =>
            new DriverError({ message: `Failed to clear app state: ${formatError(e)}` }),
        }),

      openLink: (url) =>
        Effect.tryPromise({
          try: async () => {
            const targetUrl = resolveNavTargetUrl(url, config.baseUrl, page);
            hydratedReadyOrigin = null;
            const navRes = await page.goto(
              targetUrl,
              buildNavigationOptions(config.waitUntil, config.navigationTimeout),
            );
            isAtBlank = targetUrl === "about:blank";
            lastNavigationStatus = navRes ? navRes.status() : null;
            updateHarPage(page);
            schedulePrefetchNextContext();
            debugLog("openLink", targetUrl);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to open link ${url}: ${formatError(e)}` }),
        }),

      back: Effect.tryPromise({
        try: async () => {
          const navRes = await page.goBack(
            config.navigationTimeout !== undefined
              ? { timeout: config.navigationTimeout }
              : undefined,
          );
          if (navRes) lastNavigationStatus = navRes.status();
          updateHarPage(page);
          debugLog("back", currentPageUrl(page));
        },
        catch: (e) => new DriverError({ message: `Failed to go back: ${formatError(e)}` }),
      }),

      forward: () =>
        Effect.tryPromise({
          try: async () => {
            const navRes = await page.goForward(
              config.navigationTimeout !== undefined
                ? { timeout: config.navigationTimeout }
                : undefined,
            );
            if (navRes) lastNavigationStatus = navRes.status();
            updateHarPage(page);
            debugLog("forward", currentPageUrl(page));
          },
          catch: (e) => new DriverError({ message: `Failed to go forward: ${formatError(e)}` }),
        }),

      reload: (reloadOpts) =>
        Effect.tryPromise({
          try: async () => {
            const waitUntil = reloadOpts?.waitUntil ?? config.waitUntil;
            const navRes = await page.reload(
              buildNavigationOptions(waitUntil, config.navigationTimeout),
            );
            if (navRes) lastNavigationStatus = navRes.status();
            updateHarPage(page);
            debugLog("reload", currentPageUrl(page));
          },
          catch: (e) => new DriverError({ message: `Failed to reload page: ${formatError(e)}` }),
        }),

      hoverAtCoordinate: (x, y, opts) =>
        Effect.tryPromise({
          try: async () => {
            await page.mouse.move(x, y, opts?.steps ? { steps: opts.steps } : undefined);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to hover at (${x}, ${y}): ${formatError(e)}` }),
        }),

      getUrl: () => Effect.sync(() => currentPageUrl(page)),

      getNavigationUrls: () => [...navigationUrls],

      getLastNavigationStatus: () => lastNavigationStatus,

      waitForLoadState: (state = "load", waitOpts) =>
        Effect.tryPromise({
          try: () => page.waitForLoadState(state, waitOpts),
          catch: (e) =>
            new DriverError({ message: `waitForLoadState() failed: ${formatError(e)}` }),
        }),

      waitForPopup: (triggerFn, waitOpts) =>
        Effect.tryPromise({
          try: async () => {
            const timeout = waitOpts?.timeout ?? 15_000;
            const popupPromise = page.waitForEvent("popup", { timeout });
            await triggerFn();
            const popup = await popupPromise;
            attachPageDiagnostics(popup);
            return getTabId(popup);
          },
          catch: (e) => new DriverError({ message: `waitForPopup() failed: ${formatError(e)}` }),
        }),

      evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
        Effect.tryPromise({
          try: () => evaluateOnPage<T>(page, script, args),
          catch: (e) => new DriverError({ message: `Evaluate failed: ${formatError(e)}` }),
        }),

      addInitScript: (script, ...args) =>
        Effect.tryPromise({
          try: async () => {
            hasFlowInitScripts = true;
            const source =
              typeof script === "string"
                ? script
                : `(${script.toString()})(${args.map((a) => serializeEvaluateArg(a)).join(", ")});`;
            await context.addInitScript(source);
          },
          catch: (e) => new DriverError({ message: `addInitScript() failed: ${formatError(e)}` }),
        }),

      setClockInitScript: (script) =>
        Effect.tryPromise({
          try: () => setClockInitScript(script),
          catch: (e) =>
            new DriverError({ message: `setClockInitScript() failed: ${formatError(e)}` }),
        }),

      exposeFunction: (name, fn) =>
        Effect.tryPromise({
          try: () => context.exposeFunction(name, fn),
          catch: (e) => new DriverError({ message: `exposeFunction() failed: ${formatError(e)}` }),
        }),

      getRawPage: () => page,

      getAriaSnapshot: (selector, timeout) =>
        deviceEffect("getAriaSnapshot", () => {
          if (typeof selector === "string") {
            return page
              .getByLabel(selector, { exact: true })
              .or(page.getByText(selector, { exact: true }))
              .ariaSnapshot({ ...ifDefined(timeout, (defined) => ({ timeout: defined })) });
          }
          if ("point" in selector) throw new Error("ARIA snapshots require a locator, not a point");
          return resolvePlaywrightLocator(
            page,
            "text" in selector
              ? { ...selector, css: `text=${JSON.stringify(selector.text)}` }
              : selector,
          ).ariaSnapshot({ ...ifDefined(timeout, (defined) => ({ timeout: defined })) });
        }),

      ...whenObj(browserName === "chromium", {
        startJSCoverage: () =>
          deviceEffect("startJSCoverage", async () => {
            const target = page;
            await target.coverage.startJSCoverage({ resetOnNavigation: false });
            coveragePage = target;
          }),
        stopJSCoverage: () =>
          deviceEffect("stopJSCoverage", async () => {
            const target = coveragePage;
            coveragePage = undefined;
            if (!target) throw new Error("JavaScript coverage was not started");
            return target.coverage.stopJSCoverage();
          }),
      }),

      setGeolocation: (point) =>
        deviceEffect("setGeolocation", async () => {
          geolocationDirty = true;
          await context.setGeolocation(point);
        }),

      setSystemTime: (time) =>
        deviceEffect("setSystemTime", async () => {
          clockDirty = true;
          await page.clock.setSystemTime(time);
        }),

      setPermission: (_appId, permission, state, options) =>
        deviceEffect("setPermission", async () => {
          permissionsDirty = true;
          if (state === "grant") {
            await context.grantPermissions([permission], options);
            return;
          }
          if (browserName !== "chromium")
            throw new Error(`Permission denial is not supported on ${browserName} (web)`);
          const session = await ensureCdpSession();
          const {
            targetInfo: { browserContextId },
          } = await session.send("Target.getTargetInfo");
          if (!browserContextId)
            throw new Error("Could not resolve Chromium's browser context for permission denial");
          const descriptor = mapPermissionToCdpDescriptor(permission);
          await session.send("Browser.setPermission", {
            permission: descriptor,
            setting: "denied",
            ...ifTruthy(options?.origin, (origin) => ({ origin })),
            browserContextId,
          });
        }),

      setOrientation: (orientation) =>
        deviceEffect("setOrientation", async () => {
          const viewport =
            page.viewportSize() ??
            (await page.evaluate<{ width: number; height: number }>(
              "({ width: window.innerWidth, height: window.innerHeight })",
            ));
          const { width, height } = viewport;
          if (
            (orientation === "portrait" && width > height) ||
            (orientation === "landscape" && height > width)
          ) {
            viewportDirty = true;
            await page.setViewportSize({ width: height, height: width });
          }
        }),

      getCdpSession: (): CdpSessionHandle | undefined => {
        if (browserName !== "chromium") return undefined;
        return {
          send: async (method, params) => {
            const raw = uncheckedCast<DynamicCdpSession>(await ensureCdpSession());
            const result =
              params !== undefined ? await raw.send(method, params) : await raw.send(method);
            return uncheckedCast(result);
          },
          on: (event, listener) => {
            let unsubscribed = false;
            let attachedSession: DynamicCdpSession | undefined;
            const wrapped: DynamicCdpEventListener = (params) => {
              if (!unsubscribed) listener(isRecord(params) ? params : {});
            };
            void ensureCdpSession()
              .then((session) => {
                if (unsubscribed) return undefined;
                const raw = uncheckedCast<DynamicCdpSession>(session);
                attachedSession = raw;
                raw.on(event, wrapped);
                return undefined;
              })
              .catch((err) => {
                console.debug("[spana] Failed to attach CDP event listener:", err);
              });
            return () => {
              unsubscribed = true;
              attachedSession?.off(event, wrapped);
            };
          },
        };
      },

      enableVirtualAuthenticator: (opts) =>
        Effect.tryPromise({
          try: async () => {
            const attached = await attachVirtualAuthenticatorOn(context, page, opts);
            activeAuthenticatorId = attached.authenticatorId;
            debugLog("enableVirtualAuthenticator", attached.authenticatorId);
            return attached.authenticatorId;
          },
          catch: (e) =>
            Schema.is(DriverError)(e)
              ? e
              : new DriverError({
                  message: `Failed to enable virtual authenticator: ${formatError(e)}`,
                }),
        }),

      removeVirtualAuthenticator: (authenticatorId) =>
        Effect.tryPromise({
          try: async () => {
            const id = authenticatorId ?? activeAuthenticatorId;
            if (!id) return;
            const session = await ensureCdpSession();
            await session.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: id });
            if (id === activeAuthenticatorId) activeAuthenticatorId = undefined;
            debugLog("removeVirtualAuthenticator", id);
          },
          catch: (e) =>
            new DriverError({
              message: `Failed to remove virtual authenticator: ${formatError(e)}`,
            }),
        }),

      getVirtualCredentials: (authenticatorId) =>
        Effect.tryPromise({
          try: async () => {
            const id = authenticatorId ?? activeAuthenticatorId;
            if (!id) return [];
            const session = await ensureCdpSession();
            // SAFETY: Chrome DevTools Protocol WebAuthn.getCredentials returns { credentials: VirtualCredential[] }.
            const res = (await session.send("WebAuthn.getCredentials", {
              authenticatorId: id,
            })) as { credentials?: VirtualCredential[] };
            return Array.isArray(res.credentials) ? res.credentials : [];
          },
          catch: (e) =>
            new DriverError({ message: `Failed to read virtual credentials: ${formatError(e)}` }),
        }),

      addVirtualCredential: (credential: VirtualCredentialInput, authenticatorId?: string) =>
        Effect.tryPromise({
          try: async () => {
            if (browserName !== "chromium") {
              throw new DriverError({
                message: "addVirtualCredential() is only supported on Chromium browsers.",
              });
            }
            let id = authenticatorId ?? activeAuthenticatorId;
            if (!id) {
              const attached = await attachVirtualAuthenticatorOn(context, page);
              id = attached.authenticatorId;
              activeAuthenticatorId = id;
            }
            const session = await ensureCdpSession();
            await session.send("WebAuthn.addCredential", {
              authenticatorId: id,
              credential: {
                credentialId: credential.credentialId,
                isResidentCredential: credential.isResidentCredential,
                privateKey: credential.privateKey,
                signCount: credential.signCount ?? 0,
                ...ifDefined(credential.rpId, (v) => ({ rpId: v })),
                ...ifDefined(credential.userHandle, (v) => ({ userHandle: v })),
                ...ifDefined(credential.userName, (v) => ({ userName: v })),
              },
            });
            debugLog("addVirtualCredential", id, credential.credentialId);
          },
          catch: (e) =>
            Schema.is(DriverError)(e)
              ? e
              : new DriverError({
                  message: `Failed to import virtual credential: ${formatError(e)}`,
                }),
        }),

      clearVirtualCredentials: (authenticatorId) =>
        Effect.tryPromise({
          try: async () => {
            const id = authenticatorId ?? activeAuthenticatorId;
            if (!id) return;
            const session = await ensureCdpSession();
            await session.send("WebAuthn.clearCredentials", { authenticatorId: id });
            debugLog("clearVirtualCredentials", id);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to clear virtual credentials: ${formatError(e)}` }),
        }),

      route: (matcher, handler) =>
        Effect.tryPromise({
          try: async () => {
            const definition: RouteDefinition = { kind: "handler", matcher, handler };
            await addRouteDefinition(definition);
            debugLog("route", typeof matcher === "string" ? matcher : matcher.toString());
          },
          catch: (e) => new DriverError({ message: `Failed to register route: ${formatError(e)}` }),
        }),

      unroute: (matcher, handler) =>
        Effect.tryPromise({
          try: async () => {
            const toRemove: AppliedRoute[] = [];
            const remainingApplied: AppliedRoute[] = [];
            const removedDefs = new Set<RouteDefinition>();
            for (const appliedRoute of appliedRoutes) {
              const sameMatcher = routeMatchersEqual(appliedRoute.matcher, matcher);
              const sameHandler = handler === undefined || appliedRoute.userHandler === handler;
              if (sameMatcher && sameHandler) {
                toRemove.push(appliedRoute);
                removedDefs.add(appliedRoute.definition);
              } else {
                remainingApplied.push(appliedRoute);
              }
            }
            await Promise.all(
              toRemove.map((appliedRoute) =>
                context.unroute(appliedRoute.matcher, appliedRoute.handler),
              ),
            );
            appliedRoutes = remainingApplied;
            for (let i = routeDefinitions.length - 1; i >= 0; i--) {
              const def = routeDefinitions[i];
              if (def && removedDefs.has(def)) {
                routeDefinitions.splice(i, 1);
              }
            }
            if (appliedRoutes.length === 0 && routeDefinitions.length === 0) {
              routesDirty = false;
            }
            debugLog("unroute", typeof matcher === "string" ? matcher : matcher.toString());
          },
          catch: (e) => new DriverError({ message: `Failed to unroute: ${formatError(e)}` }),
        }),

      mockNetwork: (matcher, response) =>
        Effect.tryPromise({
          try: async () => {
            buildMockResponse(response);
            const definition: RouteDefinition = { kind: "mock", matcher, response };
            await addRouteDefinition(definition);
            debugLog("mockNetwork", typeof matcher === "string" ? matcher : matcher.toString());
          },
          catch: (e) =>
            new DriverError({ message: `Failed to mock network route: ${formatError(e)}` }),
        }),

      blockNetwork: (matcher) =>
        Effect.tryPromise({
          try: async () => {
            const definition: RouteDefinition = { kind: "block", matcher };
            await addRouteDefinition(definition);
            debugLog("blockNetwork", typeof matcher === "string" ? matcher : matcher.toString());
          },
          catch: (e) =>
            new DriverError({ message: `Failed to block network route: ${formatError(e)}` }),
        }),

      clearNetworkMocks: () =>
        Effect.tryPromise({
          try: async () => {
            await Promise.all(
              appliedRoutes.map((appliedRoute) =>
                context.unroute(appliedRoute.matcher, appliedRoute.handler),
              ),
            );
            appliedRoutes = [];
            routeDefinitions.length = 0;
            routesDirty = false;
            debugLog("clearNetworkMocks");
          },
          catch: (e) =>
            new DriverError({ message: `Failed to clear network mocks: ${formatError(e)}` }),
        }),

      setNetworkConditions: (conditions) =>
        Effect.tryPromise({
          try: async () => {
            currentNetworkConditions = { ...conditions };
            await applyNetworkConditions();
            debugLog("setNetworkConditions", JSON.stringify(conditions));
          },
          catch: (e) =>
            new DriverError({ message: `Failed to set network conditions: ${formatError(e)}` }),
        }),

      saveCookies: (path) =>
        Effect.tryPromise({
          try: async () => {
            const cookies = await context.cookies();
            await writeFile(path, JSON.stringify(cookies, null, 2), "utf8");
            debugLog("saveCookies", path);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to save cookies to ${path}: ${formatError(e)}` }),
        }),

      loadCookies: (path) =>
        Effect.tryPromise({
          try: async () => {
            const contents = await readFile(path, "utf8");
            const decoded = Schema.decodeOption(CookieListJsonSchema)(contents);
            if (Option.isNone(decoded)) {
              throw new Error("Cookie file must contain an array of cookies.");
            }
            await context.addCookies(
              uncheckedCast<Parameters<BrowserContext["addCookies"]>[0]>(decoded.value),
            );
            debugLog("loadCookies", path);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to load cookies from ${path}: ${formatError(e)}` }),
        }),

      getCookies: (urls) =>
        Effect.tryPromise({
          try: async () => {
            const cookies = await (urls && urls.length > 0
              ? context.cookies(urls)
              : context.cookies());
            return cookies;
          },
          catch: (e) => new DriverError({ message: `Failed to read cookies: ${formatError(e)}` }),
        }),

      setCookies: (cookies) =>
        Effect.tryPromise({
          try: async () => {
            if (cookies.length === 0) return;
            await context.addCookies(cookies);
          },
          catch: (e) => new DriverError({ message: `Failed to set cookies: ${formatError(e)}` }),
        }),

      clearCookies: () =>
        Effect.tryPromise({
          try: async () => {
            await context.clearCookies();
          },
          catch: (e) => new DriverError({ message: `Failed to clear cookies: ${formatError(e)}` }),
        }),

      waitForResponse: (matcher, waitOpts) =>
        Effect.tryPromise({
          try: async () => {
            const timeout = waitOpts?.timeout ?? 15_000;
            return await new Promise<BrowserResponseInfo>((resolve, reject) => {
              const watchedPages = new Set<Page>();
              let settled = false;
              const onResponse = (res: PlaywrightResponse) => {
                if (settled) return;
                const hit = matchPlaywrightResponse(res, matcher);
                if (hit) {
                  cleanup();
                  resolve(hit);
                }
              };
              const attachPage = (p: Page) => {
                if (watchedPages.has(p)) return;
                watchedPages.add(p);
                p.on("response", onResponse);
              };
              const onNewPage = (p: Page) => {
                if (!settled) attachPage(p);
              };
              const cleanup = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                context.off("page", onNewPage);
                for (const p of watchedPages) {
                  p.off("response", onResponse);
                }
                watchedPages.clear();
              };
              const timer = setTimeout(() => {
                cleanup();
                reject(new Error(`Timed out waiting for response after ${timeout}ms`));
              }, timeout);

              for (const existingPage of context.pages()) {
                attachPage(existingPage);
              }
              attachPage(page);
              context.on("page", onNewPage);
            });
          },
          catch: (e) => new DriverError({ message: `waitForResponse() failed: ${formatError(e)}` }),
        }),

      onRequest: (listener) => {
        requestListeners.add(listener);
        return () => {
          requestListeners.delete(listener);
        };
      },

      waitForRequest: (matcher, waitOpts) =>
        Effect.gen(function* () {
          const timeout = waitOpts?.timeout ?? 15_000;
          const request = yield* firstEvent<BrowserRequestInfo>(
            (emit) => {
              requestListeners.add(emit);
              return () => {
                requestListeners.delete(emit);
              };
            },
            (req) =>
              typeof matcher === "function" ? matcher(req) : matchesPlaywrightUrl(matcher, req.url),
          ).pipe(Effect.timeoutOption(timeout));
          if (Option.isNone(request)) {
            return yield* new DriverError({
              message: `Timed out waiting for request after ${timeout}ms`,
            });
          }
          return request.value;
        }),

      createIsolatedContext: (ctxOpts) =>
        Effect.gen(function* () {
          const runtimeContext = yield* Effect.context();
          const childDriver = yield* makePlaywrightDriver({
            ...config,
            sharedBrowser: browser,
            freshContextPerFlow: false,
            contextIsolation: undefined,
            warmBrowser: false,
            cdpEndpoint: undefined,
            wsEndpoint: undefined,
            ...ifTruthy(ctxOpts?.viewport, (viewport) => ({ viewport })),
            ...ifDefined(ctxOpts?.deviceScaleFactor, (deviceScaleFactor) => ({
              deviceScaleFactor,
            })),
            ...ifDefined(ctxOpts?.mobile, (mobile) => ({ mobile })),
            ...ifDefined(ctxOpts?.isMobile, (isMobile) => ({ isMobile })),
            ...ifDefined(ctxOpts?.hasTouch, (hasTouch) => ({ hasTouch })),
            ...ifTruthy(ctxOpts?.httpCredentials, (httpCredentials) => ({ httpCredentials })),
            ...ifTruthy(ctxOpts?.locale, (locale) => ({ locale })),
            ...ifTruthy(ctxOpts?.userAgent, (userAgent) => ({ userAgent })),
          });
          if (ctxOpts?.url) {
            yield* childDriver.openLink(ctxOpts.url);
          }
          return {
            driver: childDriver,
            close: async () => {
              await Effect.runPromiseWith(runtimeContext)(
                childDriver.killApp("isolated-context"),
              ).catch(() => {});
            },
          };
        }).pipe(
          Effect.mapError(
            (e) =>
              new DriverError({ message: `createIsolatedContext() failed: ${formatError(e)}` }),
          ),
        ),

      saveAuthState: (path) =>
        Effect.tryPromise({
          try: async () => {
            await context.storageState({ path });
            debugLog("saveAuthState", path);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to save auth state to ${path}: ${formatError(e)}` }),
        }),

      loadAuthState: (path) =>
        Effect.tryPromise({
          try: async () => {
            await replaceContext(path);
            updateHarPage(page);
            debugLog("loadAuthState", path);
          },
          catch: (e) =>
            new DriverError({
              message: `Failed to load auth state from ${path}: ${formatError(e)}`,
            }),
        }),

      downloadFile: (path) =>
        Effect.tryPromise({
          try: async () => {
            const download = await nextDownload();
            await download.saveAs(path);
            debugLog("downloadFile", path, download.suggestedFilename());
          },
          catch: (e) =>
            new DriverError({ message: `Failed to download file to ${path}: ${formatError(e)}` }),
        }),

      dragAndDrop: (fromX, fromY, toX, toY, steps = 10) =>
        Effect.tryPromise({
          try: async () => {
            await page.mouse.move(fromX, fromY);
            await page.mouse.down();
            await page.mouse.move(toX, toY, { steps: Math.max(1, Math.round(steps)) });
            await page.mouse.up();
          },
          catch: (e) => new DriverError({ message: `Failed to dragAndDrop: ${formatError(e)}` }),
        }),

      setViewport: (viewport) =>
        Effect.tryPromise({
          try: async () => {
            viewportDirty = true;
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
            await applyChromiumViewportMetrics(viewport);
          },
          catch: (e) => new DriverError({ message: `Failed to set viewport: ${formatError(e)}` }),
        }),

      setEmulation: (emulationOpts: BrowserEmulationOptions) =>
        Effect.tryPromise({
          try: async () => {
            if (
              emulationOpts.colorScheme !== undefined ||
              emulationOpts.reducedMotion !== undefined
            ) {
              mediaDirty = true;
              await page.emulateMedia({
                ...ifDefined(emulationOpts.colorScheme, (v) => ({ colorScheme: v })),
                ...ifDefined(emulationOpts.reducedMotion, (v) => ({ reducedMotion: v })),
              });
            }
            if (emulationOpts.locale !== undefined) activeLocale = emulationOpts.locale;
            if (emulationOpts.userAgent !== undefined) activeUserAgent = emulationOpts.userAgent;
            await applyChromiumEmulationOverrides(emulationOpts);
          },
          catch: (e) => new DriverError({ message: `Failed to set emulation: ${formatError(e)}` }),
        }),

      setDialogHandler: (handler) =>
        Effect.sync(() => {
          dialogHandler = handler;
        }),

      getClipboard: () =>
        Effect.tryPromise({
          try: async () => {
            if (browserName === "chromium") {
              await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
            }
            const val = await page.evaluate<string>(`(async () => {
              if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
                try { return await navigator.clipboard.readText(); } catch {}
              }
              return typeof window.__spanaClipboardText === "string" ? window.__spanaClipboardText : "";
            })()`);
            return typeof val === "string" ? val : "";
          },
          catch: (e) => new DriverError({ message: `Failed to read clipboard: ${formatError(e)}` }),
        }),

      setClipboard: (text) =>
        Effect.tryPromise({
          try: async () => {
            if (browserName === "chromium") {
              await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
            }
            const encoded = JSON.stringify(text);
            await page.evaluate(`(async (txt) => {
              window.__spanaClipboardText = txt;
              if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                try { await navigator.clipboard.writeText(txt); } catch {}
              }
            })(${encoded})`);
          },
          catch: (e) =>
            new DriverError({ message: `Failed to write clipboard: ${formatError(e)}` }),
        }),

      waitForDownload: (triggerFn, dlOpts) =>
        Effect.tryPromise({
          try: async (): Promise<BrowserDownloadInfo> => {
            const timeout = dlOpts?.timeout ?? 15_000;
            const downloadPromise = page.waitForEvent("download", { timeout });
            await triggerFn();
            const download = await downloadPromise;
            const filePath =
              (await download.path()) || join(tmpdir(), download.suggestedFilename());
            return {
              suggestedFilename: download.suggestedFilename(),
              path: filePath,
              url: download.url(),
              text: async () => {
                const actualPath = await download.path();
                if (!actualPath) {
                  throw new Error("Download path unavailable (remote browser?)");
                }
                return readFile(actualPath, "utf8");
              },
              bytes: async () => {
                const actualPath = await download.path();
                if (!actualPath) {
                  throw new Error("Download path unavailable (remote browser?)");
                }
                return new Uint8Array(await readFile(actualPath));
              },
              saveAs: (destPath: string) => download.saveAs(destPath),
            };
          },
          catch: (e) => new DriverError({ message: `waitForDownload() failed: ${formatError(e)}` }),
        }),

      uploadFile: (selector, path) =>
        Effect.tryPromise({
          try: async () => {
            await setInputFiles(selector, path);
            const label = Array.isArray(path)
              ? path.map((p) => (typeof p === "string" ? p : p.name)).join(", ")
              : typeof path === "string"
                ? path
                : path.name;
            debugLog("uploadFile", label);
          },
          catch: (e) => {
            const label = Array.isArray(path)
              ? path.map((p) => (typeof p === "string" ? p : p.name)).join(", ")
              : typeof path === "string"
                ? path
                : path.name;
            return new DriverError({
              message: `Failed to upload file ${label}: ${formatError(e)}`,
            });
          },
        }),

      newTab: (url) =>
        Effect.tryPromise({
          try: async () => {
            const nextPage = await context.newPage();
            attachPageDiagnostics(nextPage);
            page = nextPage;
            if (url) {
              await nextPage.goto(url);
            }
            updateHarPage(nextPage);
            const tabId = getTabId(nextPage);
            debugLog("newTab", tabId, url ?? "about:blank");
            return tabId;
          },
          catch: (e) => new DriverError({ message: `Failed to open a new tab: ${formatError(e)}` }),
        }),

      switchToTab: (index) =>
        Effect.tryPromise({
          try: async () => {
            const openPages = context.pages();
            const nextPage = openPages[index];
            if (!nextPage) {
              throw new Error(
                `Tab index ${index} is out of range. Open tabs: ${Math.max(openPages.length - 1, 0)}.`,
              );
            }
            page = nextPage;
            attachPageDiagnostics(page);
            updateHarPage(page);
            debugLog("switchToTab", index, getTabId(page));
          },
          catch: (e) => new DriverError({ message: `Failed to switch tabs: ${formatError(e)}` }),
        }),

      closeTab: () =>
        Effect.tryPromise({
          try: async () => {
            const openPages = context.pages();
            if (openPages.length <= 1) {
              await page.goto("about:blank");
              isAtBlank = true;
              hydratedReadyOrigin = null;
              updateHarPage(page);
              debugLog("closeTab", "last-tab-reset");
              return;
            }

            const currentIndex = openPages.indexOf(page);
            const fallbackIndex =
              currentIndex <= 0 ? 1 : Math.min(currentIndex - 1, openPages.length - 1);
            const fallbackPage = openPages[fallbackIndex];
            if (!fallbackPage) {
              throw new Error("Unable to locate fallback tab after closing current tab.");
            }
            const closingTabId = getTabId(page);
            await page.close();
            page = fallbackPage;
            updateHarPage(page);
            debugLog("closeTab", closingTabId, "->", getTabId(page));
          },
          catch: (e) =>
            new DriverError({ message: `Failed to close the current tab: ${formatError(e)}` }),
        }),

      getTabIds: () =>
        Effect.sync(() => {
          const ids = context.pages().map((openPage) => getTabId(openPage));
          debugLog("getTabIds", ids.join(", "));
          return ids;
        }),

      ...browserLogs.driver,

      getHAR: () =>
        Effect.sync<BrowserHAR>(() => ({
          log: {
            version: "1.2",
            creator: {
              name: "spana",
              version: "dev",
            },
            browser: {
              name: browserLabels[browserName],
            },
            pages: Array.from(harPages.values(), (harPage) => Object.assign({}, harPage)),
            entries: [...harEntries],
          },
        })),
    };

    return service;
  },
);

export function createPlaywrightDriver(
  config: PlaywrightConfig = {},
): Effect.Effect<RawDriverService, DriverError> {
  return makePlaywrightDriver(config);
}
