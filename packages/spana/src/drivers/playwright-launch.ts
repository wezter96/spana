import { ifDefined, ifTruthy, whenObj } from "../core/compact.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { serializeEvaluateArg } from "../channels/dom-channel.js";
import { allocateFreePort } from "../core/port-allocator.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../runtime/daemon-manager.js";
import type { Browser, Page, Route } from "playwright-core";
import { buildDirectChromiumLaunchArgs, resolveDirectCdpExecutable } from "./cdp-browser.js";
import {
  isHeadlessShellPath,
  resolveChromiumBinary,
  type ChromiumBinaryChoice,
} from "./chromium-binary.js";
import type { BrowserName, WebContextIsolation, WebViewportConfig } from "../schemas/config.js";
import type {
  BrowserMockResponse,
  BrowserRouteHandler,
  HttpCredentials,
  BrowserRouteMatcher,
  VirtualAuthenticatorOptions,
} from "./raw-driver.js";

export type RouteDefinition =
  | { kind: "mock"; matcher: BrowserRouteMatcher; response: BrowserMockResponse }
  | { kind: "block"; matcher: BrowserRouteMatcher }
  | { kind: "handler"; matcher: BrowserRouteMatcher; handler: BrowserRouteHandler };

export interface AppliedRoute {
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
export type DynamicCdpEventListener = (params: object | undefined) => void;

export interface DynamicCdpSession {
  send(method: string, params?: object): Promise<object | undefined>;
  on(event: string, listener: DynamicCdpEventListener): void;
  off(event: string, listener: DynamicCdpEventListener): void;
}

export const PlaywrightJsonSchema = Schema.fromJsonString(Schema.Json);
export const CookieListJsonSchema = Schema.fromJsonString(Schema.Array(Schema.Json));

export async function evaluateOnPage<T = unknown>(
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
export async function loadPlaywrightCore() {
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

export async function getBrowserLauncher(browserName: BrowserName) {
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

export const browserLabels: Record<BrowserName, string> = {
  chromium: "Chromium",
  firefox: "Firefox",
  webkit: "WebKit",
  safari: "Safari",
};
