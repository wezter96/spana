import {
  ifDefined,
  ifTruthy,
  optionalItems,
  whenItems,
  whenItemsLazy,
  whenObj,
} from "../core/compact.js";
import { spawn, type ChildProcess } from "node:child_process";
import { INSTANT_ANIMATIONS_INIT_SCRIPT } from "./instant-animations.js";
import { WEB_PERF_INIT_SCRIPT } from "../diagnostics/web-perf.js";
import { resourceBlockPatterns } from "./resource-block.js";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Stream, Predicate } from "effect";
import { DriverError, formatError } from "../errors.js";
import { asOptString, isRecord } from "../core/type-guards.js";
import { fromListener } from "../channels/event-stream.js";
import {
  getHealthyWarmDaemon,
  registerWarmDaemon,
  spawnWarmDaemonReaper,
  touchWarmDaemon,
  withWarmDaemonLaunchLock,
} from "../runtime/daemon-manager.js";
import { resolveNetworkConditions } from "./network-profiles.js";
import type { Selector } from "../schemas/selector.js";
import type {
  BrowserConsoleLog,
  BrowserCookie,
  BrowserDialogHandler,
  BrowserDialogInfo,
  BrowserDownloadInfo,
  BrowserEmulationOptions,
  BrowserJSError,
  BrowserMockResponse,
  BrowserRequestInfo,
  BrowserResponseInfo,
  BrowserRoute,
  BrowserRouteHandler,
  BrowserRouteMatcher,
  CdpSessionHandle,
  HttpCredentials,
  NetworkConditions,
  RawDriverService,
  UploadFileInput,
  VirtualAuthenticatorOptions,
  VirtualCredential,
  VirtualCredentialInput,
} from "./raw-driver.js";
import { CdpDomChannel, type WebSocketFactory } from "../channels/cdp-client.js";
import { navigateWithStallRecovery } from "./cdp-navigate.js";
import {
  buildDomAriaSnapshotScript,
  buildDomFindUploadTargetScript,
  serializeEvaluateArg,
  SPANA_INJECTED_RUNTIME_SCRIPT,
} from "../channels/dom-channel.js";
import { applyExtensionChromeArgs, resolveBrowserExtensions } from "./browser-extensions.js";
import {
  headlessShellParityArgs,
  isHeadlessShellPath,
  resolveChromiumBinary,
  type ChromiumBinaryChoice,
} from "./chromium-binary.js";
import {
  isWasmTrapError,
  resolveChromiumGpuArgs,
  SPANA_WASM_HOOK_SCRIPT,
  type WasmMetrics,
  type WasmTrap,
  type WebGpuMode,
} from "./wasm-utils.js";
import { handledByLaterAwait, ignoreBestEffortFailure } from "../core/rejections.js";
import { CdpHarRecorder } from "./cdp-har.js";
import {
  WARM_DOCUMENT_PATH,
  WarmAssetList,
  buildWarmDocument,
  cacheableLifetimeMs,
  isCacheableRequest,
  lowerHeaders,
  type WarmResourceType,
} from "./cdp-static-cache.js";

export interface DirectCdpBrowserLaunchOptions {
  /**
   * Explicit Chromium/Chrome binary path. Omitted: `chrome-headless-shell` for headless runs (see
   * `chromiumBinary`), else Playwright's cached Chromium or system Chrome.
   */
  executablePath?: string;
  /** Which Chromium binary to launch when `executablePath` is omitted (default `"auto"`). */
  chromiumBinary?: ChromiumBinaryChoice;
  /** Run headless (default: true). */
  headless?: boolean;
  /** Enable Chromium OS sandbox (default: false — passes `--no-sandbox` for Ubuntu 23.10+/CI compatibility). */
  chromiumSandbox?: boolean;
  /** Reuse a detached warm Chromium daemon across CLI runs. */
  warmBrowser?: boolean;
  /** Isolation scope key for warm Chromium daemon (defaults to cwd hash). */
  warmBrowserScope?: string;
  /** Optional custom daemon state file path. */
  daemonStateFile?: string;
  /** Unpacked browser extension directories to load into Chromium. */
  extensions?: string[];
  /** GPU rendering mode (`"auto" | "swiftshader" | "hardware" | "disabled"`). */
  gpu?: WebGpuMode;
  /** Enable WebGPU flags (`--enable-unsafe-webgpu`, deterministic SwiftShader when headless). */
  webgpu?: boolean;
  /** Extra Chrome launch flags. */
  args?: string[];
  /** Browser startup timeout in ms (default: 30_000). */
  launchTimeout?: number;
  /**
   * Open Chromium's startup `about:blank` window (default: false). Spana drives its own browser
   * contexts, so the extra window only cost a renderer (~25–50 MiB headed). Set true when another
   * client expects a page in the default context.
   */
  startupWindow?: boolean;
}

export interface DirectCdpBrowserHandle {
  /** HTTP debugging endpoint, e.g. `http://127.0.0.1:9322`. */
  httpEndpoint: string;
  /** Browser-level CDP WebSocket URL (`ws://127.0.0.1:.../devtools/browser/...`). */
  browserWsUrl: string;
  /** True when attached to a pre-existing warm daemon (close will NOT kill it). */
  reused: boolean;
  pid?: number;
  close(): Promise<void>;
}

function resolveDirectCdpScopeKey(scope?: string): string {
  if (scope && scope.trim().length > 0) return scope.trim();
  const cwdHash = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 10);
  return `cdp-${cwdHash}`;
}

function resolveChromiumExecutable(explicit?: string): string {
  if (explicit && existsSync(explicit)) return explicit;
  const candidatesByPlatform: Record<string, string[]> = {
    darwin: [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ],
    linux: [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ],
  };
  const candidates = candidatesByPlatform[process.platform] ?? [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return explicit ?? "google-chrome";
}

async function fetchBrowserWsUrl(httpEndpoint: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${httpEndpoint}/json/version`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.ok) {
        const data: unknown = await res.json();
        const wsDebuggerUrl = isRecord(data)
          ? asOptString(data["webSocketDebuggerUrl"])
          : undefined;
        if (wsDebuggerUrl) return wsDebuggerUrl;
      }
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Direct CDP browser did not expose /json/version on ${httpEndpoint}`);
}

async function waitForDevToolsActivePort(
  userDataDir: string,
  child: ChildProcess,
  getExitInfo: () => { exited: boolean; code: number | null; signal: NodeJS.Signals | null },
  getStderr: () => string,
  timeoutMs: number,
  isCancelled: () => boolean = () => false,
): Promise<{ port: number; wsPath: string; browserWsUrl: string; httpEndpoint: string }> {
  const activePortFile = join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline && !isCancelled()) {
    const exit = getExitInfo();
    if (exit.exited) {
      const tail = getStderr().trim();
      const sandboxHint = /no usable sandbox/i.test(tail)
        ? '\nHint: Chromium\'s OS sandbox is blocked on this host (common on Ubuntu 23.10+ / GitHub Actions with AppArmor unprivileged userns restrictions). Either keep `execution.web.chromiumSandbox: false` (default), add `execution.web.args: ["--no-sandbox"]`, or allow unprivileged user namespaces via `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.'
        : /error while loading shared libraries/i.test(tail)
          ? "\nHint: this Linux host is missing Chrome's system libraries. Run `sudo npx spana install --with-deps headless-shell` (Debian/Ubuntu), or install them with your package manager."
          : "";
      throw new Error(
        `Direct CDP browser exited prematurely (code=${exit.code}, signal=${exit.signal})${sandboxHint}${tail ? `\nstderr:\n${tail}` : ""}`,
      );
    }

    if (existsSync(activePortFile)) {
      try {
        const lines = readFileSync(activePortFile, "utf8")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const port = Number.parseInt(lines[0] ?? "", 10);
        const wsPath = lines[1] ?? "";
        if (Number.isFinite(port) && port > 0 && wsPath.startsWith("/")) {
          const httpEndpoint = `http://127.0.0.1:${port}`;
          const res = await fetch(`${httpEndpoint}/json/version`, {
            signal: AbortSignal.timeout(1000),
          });
          if (res.ok) {
            const data: unknown = await res.json();
            const wsUrl =
              (isRecord(data) ? asOptString(data["webSocketDebuggerUrl"]) : undefined) ??
              `ws://127.0.0.1:${port}${wsPath}`;
            if (wsUrl.includes(wsPath) || wsUrl.startsWith(`ws://127.0.0.1:${port}/`)) {
              return { port, wsPath, browserWsUrl: wsUrl, httpEndpoint };
            }
          }
        }
      } catch {
        // file still being written or HTTP endpoint booting
      }
    }
    if (isCancelled()) {
      return new Promise(() => {});
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (isCancelled()) {
    return new Promise(() => {});
  }

  const tail = getStderr().trim();
  throw new Error(
    `Direct CDP browser did not expose DevToolsActivePort / /json/version within ${timeoutMs}ms (pid=${child.pid ?? "unknown"})${tail ? `\nstderr:\n${tail}` : ""}`,
  );
}

export interface DirectChromiumLaunchArgsOptions {
  /** Fresh throwaway profile directory path. */
  userDataDir: string;
  /** Remote debugging port (`0` lets Chromium pick a free ephemeral port). */
  remoteDebuggingPort?: number;
  /** Run headless (default: true). */
  headless?: boolean;
  /** Enable Chromium OS sandbox (default: false — passes `--no-sandbox`, matching Playwright's default). */
  chromiumSandbox?: boolean;
  /** GPU rendering mode (`"auto" | "swiftshader" | "hardware" | "disabled"`). */
  gpu?: WebGpuMode;
  /** Enable WebGPU flags (`--enable-unsafe-webgpu`, deterministic SwiftShader when headless). */
  webgpu?: boolean;
  /** Extra Chrome launch flags. */
  args?: string[];
  /** The binary is `chrome-headless-shell`: add the flags that make it behave like full Chrome. */
  headlessShell?: boolean;
  /** Open the startup `about:blank` window (default: true); false passes `--no-startup-window`. */
  startupWindow?: boolean;
}

/**
 * Build deterministic Chromium launch arguments for throwaway automation profiles.
 *
 * Always includes `--use-mock-keychain` and `--password-store=basic` so Chromium never
 * queries the macOS login keychain ("Chromium Safe Storage") or Linux Secret Service /
 * KWallet when initializing cookie/credential storage for an ephemeral test profile.
 */
export function buildDirectChromiumLaunchArgs(options: DirectChromiumLaunchArgsOptions): string[] {
  const extraArgs = options.args ?? [];
  const needNoSandbox = options.chromiumSandbox !== true && !extraArgs.includes("--no-sandbox");
  const needDisableSetuidSandbox =
    process.platform === "linux" &&
    options.chromiumSandbox !== true &&
    !extraArgs.includes("--disable-setuid-sandbox");
  const hasBlinkSettings = extraArgs.some((a) => a.startsWith("--blink-settings="));
  const isHeadless = options.headless !== false;
  return [
    ...whenItems(isHeadless, ["--headless=new"]),
    ...whenItems(needNoSandbox, ["--no-sandbox"]),
    ...whenItems(needDisableSetuidSandbox, ["--disable-setuid-sandbox"]),
    ...whenItems(!hasBlinkSettings, [
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    ]),
    ...whenItems(isHeadless && !extraArgs.includes("--hide-scrollbars"), ["--hide-scrollbars"]),
    ...whenItems(isHeadless && !extraArgs.includes("--mute-audio"), ["--mute-audio"]),
    `--remote-debugging-port=${options.remoteDebuggingPort ?? 0}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${options.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--use-mock-keychain",
    "--no-service-autorun",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-breakpad",
    "--disable-component-update",
    "--disable-renderer-backgrounding",
    "--disable-ipc-flooding-protection",
    "--disable-hang-monitor",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    ...resolveChromiumGpuArgs({
      headless: options.headless,
      gpu: options.gpu,
      webgpu: options.webgpu,
    }),
    "--metrics-recording-only",
    // These two and the feature list below match Playwright's launch: without them Chromium runs
    // two component-extension service workers, field-trial features and extra renderers (~110 MiB).
    "--disable-component-extensions-with-background-pages",
    "--disable-field-trial-config",
    "--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints," +
      "AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades," +
      "HttpsFirstBalancedModeAutoEnable,LensOverlay,PaintHolding,ThirdPartyStoragePartitioning," +
      "AvoidCorsURLLoaderRestartOnRedirect,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch",
    ...whenItemsLazy(options.headlessShell, () => headlessShellParityArgs(extraArgs)),
    ...extraArgs,
    options.startupWindow === false ? "--no-startup-window" : "about:blank",
  ];
}

/**
 * The binary a Direct CDP launch spawns: an explicit `executablePath`, `chrome-headless-shell` for
 * headless runs, else full Chromium from Playwright's cache / playwright-core / the system.
 */
export async function resolveDirectCdpExecutable(
  options: Pick<
    DirectCdpBrowserLaunchOptions,
    "executablePath" | "chromiumBinary" | "headless" | "extensions" | "gpu"
  >,
): Promise<string> {
  const picked = resolveChromiumBinary({
    chromiumBinary: options.chromiumBinary,
    executablePath: options.executablePath,
    headless: options.headless,
    extensions: options.extensions,
    gpu: options.gpu,
  });
  let execPath = picked.executablePath;
  if (!execPath) {
    try {
      const { chromium } = await import("playwright-core");
      const pwPath = chromium.executablePath();
      if (pwPath && existsSync(pwPath)) {
        execPath = pwPath;
      }
    } catch {
      // ignore — fall back to system Chrome
    }
  }
  return resolveChromiumExecutable(execPath);
}

/**
 * Launch (or attach to a warm) Chromium process directly over raw CDP WebSocket —
 * completely bypassing Playwright's Node client↔server IPC pipe!
 */
export async function launchDirectCdpBrowser(
  options: DirectCdpBrowserLaunchOptions = {},
): Promise<DirectCdpBrowserHandle> {
  if (!options.warmBrowser) return launchDirectCdpBrowserUnlocked(options);
  const { daemonKey } = await warmLaunchIdentity(options);
  // Processes starting together must share one warm browser rather than race to register theirs.
  return withWarmDaemonLaunchLock(
    "chromium",
    daemonKey,
    options.launchTimeout ?? 30_000,
    () => launchDirectCdpBrowserUnlocked(options),
    options.daemonStateFile,
  );
}

/** The warm-daemon scope a launch with these options shares (same binary, args and mode). */
async function warmLaunchIdentity(
  options: DirectCdpBrowserLaunchOptions,
): Promise<{ execPath: string; daemonKey: string }> {
  // A warm browser is reused only by runs with the same launch options: a run that changes
  // headless, args, extensions or the binary gets its own daemon instead of a stale one.
  const execPath = await resolveDirectCdpExecutable(options);
  const launchHash = createHash("sha256")
    .update(
      JSON.stringify([
        execPath,
        isHeadlessShellPath(execPath) ? headlessShellParityArgs(options.args) : [],
        options.headless ?? true,
        options.chromiumSandbox ?? false,
        options.extensions ?? [],
        options.gpu ?? "",
        options.webgpu ?? false,
        options.args ?? [],
      ]),
    )
    .digest("hex")
    .slice(0, 8);
  const daemonKey = `${resolveDirectCdpScopeKey(options.warmBrowserScope)}-${launchHash}`;
  return { execPath, daemonKey };
}

async function launchDirectCdpBrowserUnlocked(
  options: DirectCdpBrowserLaunchOptions,
): Promise<DirectCdpBrowserHandle> {
  const { execPath, daemonKey } = await warmLaunchIdentity(options);
  const launchTimeoutMs = options.launchTimeout ?? 30_000;
  // While this run uses the warm browser, keep its idle TTL from expiring under it.
  const keepWarmAlive = () => {
    const timer = setInterval(() => touchWarmDaemon("chromium", daemonKey), 60_000);
    timer.unref();
    return async () => {
      clearInterval(timer);
      touchWarmDaemon("chromium", daemonKey);
    };
  };
  if (options.warmBrowser) {
    const existing = await getHealthyWarmDaemon("chromium", daemonKey, {
      statusPath: "/json/version",
      stateFile: options.daemonStateFile,
    });
    if (existing) {
      const httpEndpoint = `http://${existing.host}:${existing.port}`;
      try {
        const browserWsUrl = await fetchBrowserWsUrl(httpEndpoint, 1500);
        return {
          httpEndpoint,
          browserWsUrl,
          reused: true,
          pid: existing.pid,
          close: keepWarmAlive(),
        };
      } catch {
        // Fall through to launch fresh browser
      }
    }
  }

  // Fresh throwaway profile: never expose the user's real Chrome profile (cookies, logins) over CDP.
  // Use `--remote-debugging-port=0` so Chromium atomically claims an OS-assigned port (zero TOCTOU race!).
  // On Linux, Chromium creates a `SingletonSocket` Unix domain socket under TMPDIR / userDataDir, which
  // crashes with SIGABRT ("Socket path too long") if TMPDIR exceeds ~50 chars (Linux 108-byte sun_path limit).
  const rawTmp = tmpdir();
  const safeTmpDir =
    process.platform === "linux" && rawTmp.length > 40 && existsSync("/tmp") ? "/tmp" : rawTmp;
  const userDataDir = mkdtempSync(join(safeTmpDir, "spana-cdp-"));
  const baseChromeArgs = buildDirectChromiumLaunchArgs({
    userDataDir,
    remoteDebuggingPort: 0,
    headless: options.headless,
    // Parity flags only for a shell spana picked: a binary the user pinned launches as given, the
    // way Playwright launches it (3.39).
    headlessShell: !options.executablePath && isHeadlessShellPath(execPath),
    chromiumSandbox: options.chromiumSandbox,
    gpu: options.gpu,
    webgpu: options.webgpu,
    args: options.args,
    startupWindow: options.startupWindow ?? false,
  });
  const resolvedExts =
    options.extensions && options.extensions.length > 0
      ? resolveBrowserExtensions(options.extensions)
      : [];
  const chromeArgs =
    resolvedExts.length > 0
      ? applyExtensionChromeArgs(baseChromeArgs, resolvedExts)
      : baseChromeArgs;

  const child: ChildProcess = spawn(execPath, chromeArgs, {
    detached: Boolean(options.warmBrowser),
    stdio: ["ignore", "ignore", "pipe"],
    ...whenObj(safeTmpDir !== rawTmp, { env: { ...process.env, TMPDIR: safeTmpDir } }),
  });

  let stderrBuf = "";
  const MAX_STDERR = 8192;
  let resolveStderrWs:
    | ((bound: {
        port: number;
        wsPath: string;
        browserWsUrl: string;
        httpEndpoint: string;
      }) => void)
    | undefined;
  const stderrWsPromise = new Promise<{
    port: number;
    wsPath: string;
    browserWsUrl: string;
    httpEndpoint: string;
  }>((resolve) => {
    resolveStderrWs = resolve;
  });

  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (stderrBuf.length > MAX_STDERR) {
      stderrBuf = stderrBuf.slice(-MAX_STDERR);
    }
    if (resolveStderrWs) {
      const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)(\/[^\s]+))/.exec(stderrBuf);
      if (m) {
        const browserWsUrl = m[1]!;
        const port = Number.parseInt(m[2]!, 10);
        const wsPath = m[3]!;
        const done = resolveStderrWs;
        resolveStderrWs = undefined;
        done({ port, wsPath, browserWsUrl, httpEndpoint: `http://127.0.0.1:${port}` });
      }
    }
  });

  let exitState: { exited: boolean; code: number | null; signal: NodeJS.Signals | null } = {
    exited: false,
    code: null,
    signal: null,
  };
  let resolveExit: (() => void) | undefined;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  child.once("exit", (code, signal) => {
    exitState = { exited: true, code, signal };
    resolveExit?.();
  });
  child.once("error", (err) => {
    stderrBuf += `\nspawn error: ${err.message}`;
    exitState = { exited: true, code: -1, signal: null };
    resolveExit?.();
  });

  let bound: { port: number; wsPath: string; browserWsUrl: string; httpEndpoint: string };
  let activePortCancelled = false;
  try {
    bound = await Promise.race([
      stderrWsPromise,
      waitForDevToolsActivePort(
        userDataDir,
        child,
        () => exitState,
        () => stderrBuf,
        launchTimeoutMs,
        () => activePortCancelled,
      ),
    ]);
  } catch (err) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  } finally {
    activePortCancelled = true;
  }

  if (options.warmBrowser) {
    child.stderr?.removeAllListeners("data");
    child.stderr?.destroy();
    child.unref();
    registerWarmDaemon(
      {
        kind: "chromium",
        deviceId: daemonKey,
        host: "127.0.0.1",
        port: bound.port,
        pid: child.pid,
        userDataDir,
        startedAt: new Date().toISOString(),
      },
      options.daemonStateFile,
    );
    if (!options.daemonStateFile) spawnWarmDaemonReaper("chromium", daemonKey);
  }
  const releaseWarm = options.warmBrowser ? keepWarmAlive() : undefined;

  return {
    httpEndpoint: bound.httpEndpoint,
    browserWsUrl: bound.browserWsUrl,
    reused: Boolean(options.warmBrowser),
    pid: child.pid,
    close: async () => {
      if (releaseWarm) return releaseWarm();
      if (!exitState.exited) {
        try {
          child.kill("SIGTERM");
        } catch {
          // already exited
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 500))]);
        if (!exitState.exited) {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 150))]);
        }
      }
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

/**
 * After back()/forward(): resolve once the DOM has had no change for 20 ms (at most 400 ms), so a page
 * that re-renders after a history navigation settles before the next step. The quiet window was
 * 80 ms until 0.31, which made every back() take at least 80 ms; 20 ms still covers re-rendering that
 * keeps the DOM busy, and later steps wait for their own elements anyway.
 */
const HISTORY_SETTLE_SCRIPT = `new Promise((resolve) => {
  let done = false;
  const finish = () => { if (!done) { done = true; clearTimeout(maxT); clearTimeout(idleT); obs.disconnect(); resolve(true); } };
  const maxT = setTimeout(finish, 400);
  let idleT = setTimeout(finish, 20);
  const obs = new MutationObserver(() => { clearTimeout(idleT); idleT = setTimeout(finish, 20); });
  try { obs.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true }); } catch { finish(); }
})`;

/**
 * Map Playwright / W3C permission names (e.g. `"camera"`, `"microphone"`, `"clipboard-read"`)
 * to Chromium CDP `Browser.grantPermissions` `PermissionType` enum values (3.29).
 */
const CDP_ERROR_REASONS = [
  "Failed",
  "Aborted",
  "TimedOut",
  "AccessDenied",
  "ConnectionClosed",
  "ConnectionReset",
  "ConnectionRefused",
  "ConnectionAborted",
  "ConnectionFailed",
  "NameNotResolved",
  "InternetDisconnected",
  "AddressUnreachable",
  "BlockedByClient",
  "BlockedByResponse",
];

/**
 * `route.abort(code)` takes Playwright's codes ("failed", "aborted", "blockedbyclient", …);
 * CDP's `Fetch.failRequest` only accepts its own names ("Failed", …), and an unknown one failed
 * the command. Unknown codes become "Failed".
 */
export function cdpErrorReason(errorCode?: string): string {
  const code = (errorCode ?? "failed").toLowerCase();
  return CDP_ERROR_REASONS.find((r) => r.toLowerCase() === code) ?? "Failed";
}

export function mapPermissionToCdpGrantName(permission: string): string {
  return mapPermissionToCdpGrantNames(permission)[0] ?? permission;
}

/**
 * Every CDP `PermissionType` a Playwright / W3C permission name needs. Local network access
 * needs three: without all of them a frame on a loopback address fails with
 * `net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS` (3.34).
 */
export function mapPermissionToCdpGrantNames(permission: string): string[] {
  switch (permission) {
    case "local-network-access":
    case "localNetworkAccess":
      return ["localNetworkAccess", "localNetwork", "loopbackNetwork"];
    default:
      return [mapPermissionToCdpGrantNameOne(permission)];
  }
}

function mapPermissionToCdpGrantNameOne(permission: string): string {
  switch (permission) {
    case "camera":
      return "videoCapture";
    case "microphone":
      return "audioCapture";
    case "clipboard-read":
      return "clipboardReadWrite";
    case "clipboard-write":
      return "clipboardSanitizedWrite";
    case "midi-sysex":
      return "midiSysex";
    case "background-sync":
      return "backgroundSync";
    case "ambient-light-sensor":
    case "accelerometer":
    case "gyroscope":
    case "magnetometer":
      return "sensors";
    case "accessibility-events":
      return "accessibilityEvents";
    case "payment-handler":
      return "paymentHandler";
    case "storage-access":
      return "storageAccess";
    case "top-level-storage-access":
      return "topLevelStorageAccess";
    case "local-fonts":
      return "localFonts";
    case "screen-wake-lock":
      return "wakeLockScreen";
    case "idle-detection":
      return "idleDetection";
    case "window-management":
      return "windowManagement";
    default:
      return permission;
  }
}

/**
 * Map Playwright / CDP permission names to Chromium CDP `Browser.setPermission`
 * `PermissionDescriptor` objects (which use W3C kebab-case names).
 */
export function mapPermissionToCdpDescriptor(permission: string): {
  name: string;
  sysex?: boolean;
} {
  switch (permission) {
    case "videoCapture":
      return { name: "camera" };
    case "audioCapture":
      return { name: "microphone" };
    case "clipboardReadWrite":
      return { name: "clipboard-read" };
    case "clipboardSanitizedWrite":
      return { name: "clipboard-write" };
    case "midi-sysex":
    case "midiSysex":
      return { name: "midi", sysex: true };
    case "backgroundSync":
      return { name: "background-sync" };
    case "accessibilityEvents":
      return { name: "accessibility-events" };
    case "paymentHandler":
      return { name: "payment-handler" };
    case "storageAccess":
      return { name: "storage-access" };
    case "localFonts":
      return { name: "local-fonts" };
    case "wakeLockScreen":
      return { name: "screen-wake-lock" };
    case "idleDetection":
      return { name: "idle-detection" };
    case "windowManagement":
      return { name: "window-management" };
    default:
      return { name: permission };
  }
}

export interface LightweightCdpDriverOptions {
  /**
   * HTTP CDP endpoint (e.g. `"http://127.0.0.1:9222"` for Lightpanda or Chrome `--remote-debugging-port`)
   * OR direct WebSocket debugger URL (`"ws://127.0.0.1:9222/devtools/page/..."` or `"/devtools/browser/..."`).
   */
  cdpUrl: string;
  /** Optional base URL used when `launchApp()` receives a relative path. */
  baseUrl?: string;
  /** Engine label reported in `getDeviceInfo()` (e.g. `"lightpanda"` or `"cdp"`). */
  engineLabel?: string;
  /** Record a HAR from Network events for `artifacts.har` and `app.getHAR()`. Default: false. */
  recordHar?: boolean;
  /** Optional viewport dimensions & mobile metrics reported to coordinator (default: 1280×720). */
  viewport?: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    isMobile?: boolean;
    hasTouch?: boolean;
  };
  /** Device pixel ratio override (default: `viewport.deviceScaleFactor ?? 1`). */
  deviceScaleFactor?: number;
  /** Emulate mobile device metrics (`isMobile` alias also accepted). */
  mobile?: boolean;
  /** Playwright-compatible alias for `mobile`. */
  isMobile?: boolean;
  /** Enable touch event emulation (`Emulation.setTouchEmulationEnabled`). */
  hasTouch?: boolean;
  /** HTTP Basic/Digest authentication credentials answered via CDP `Fetch.authRequired`. */
  httpCredentials?: HttpCredentials;
  /** Evaluation timeout in ms (default: 10_000). */
  evaluateTimeout?: number;
  /** Navigation timeout in ms for `openLink`, `launchApp`, `reload`, `back`, `forward` (default: 30_000). */
  navigationTimeout?: number;
  /**
   * Use isolated CDP browser contexts (`Target.createBrowserContext` + flattened CDP sessions)
   * on a browser-level WebSocket — zero Playwright Node client↔server pipe!
   * Auto-enabled when `cdpUrl` is a `/devtools/browser/` URL or `freshContextPerFlow` is true.
   */
  useBrowserContexts?: boolean;
  /** Pre-warm the next isolated CDP browser context while the current flow runs, and dispose old contexts asynchronously. */
  freshContextPerFlow?: boolean;
  /**
   * Context isolation mode when `freshContextPerFlow` is enabled:
   * - `"hot-cache"` (default in v0.14+): keeps Chromium's HTTP & V8 bytecode caches warm while
   *   wiping cookies, localStorage, sessionStorage, OPFS, IndexedDB, CacheStorage, and service
   *   workers (~4 ms reset).
   * - `"fresh"`: creates a brand-new `Target.createBrowserContext` per flow (strictest isolation).
   */
  contextIsolation?: "fresh" | "hot-cache";
  /**
   * With `contextIsolation: "fresh"`, fill each pre-created context's own HTTP cache with the
   * cacheable static assets (scripts, styles, fonts, images with `immutable`/`max-age` or a
   * hashed name; never `Set-Cookie`, `private`, `no-store`, `no-cache`, `Vary: Cookie`) that
   * earlier flows loaded, from a throwaway same-site tab closed before the flow starts, so a
   * fresh context does not download the app bundle again on the flow's critical path.
   * Experimental, default: false (`SPANA_FRESH_CACHE_WARM=1` also turns it on). On an idle host
   * fresh is already as fast as hot-cache; on a loaded one this moves the downloads off the
   * flow's critical path but does not remove them, and measured no clear gain (0.27.1 notes).
   */
  freshCacheWarm?: boolean;
  /** Install persistent `window.__spanaRt` once per document to cut CDP wire payload ~100× (default: true on live sockets). */
  useInjectedRuntime?: boolean;
  /** Navigation wait condition (`"domcontentloaded"`, `"load"`, or `"commit"`). Default: `"domcontentloaded"` in browser-context mode. */
  waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
  /** Collapse CSS transitions & animations to 0.001ms via `Page.addScriptToEvaluateOnNewDocument`. */
  instantAnimations?: boolean;
  profiling?: boolean;
  /** Abort specified resource types before hitting the network. */
  blockResources?: Array<"image" | "font" | "media" | "stylesheet">;
  /** Automatically attach a CDP WebAuthn virtual authenticator (passkey) to every context. */
  virtualAuthenticator?: boolean | VirtualAuthenticatorOptions;
  /** Optional Playwright-compatible storageState JSON path to preload into contexts. */
  storageState?: string;
  /** Emulate `prefers-color-scheme`, `prefers-reduced-motion`, `locale`, or `timezoneId` on every context. */
  emulation?: BrowserEmulationOptions;
  /**
   * Sanitize Chromium's default `HeadlessChrome/` User-Agent token to `Chrome/` when no
   * explicit `emulation.userAgent` (or `--user-agent=` flag) is provided. Default: `true`.
   */
  sanitizeHeadlessUserAgent?: boolean;
  /** Optional JS expression evaluated before fail-fast idle checks (sets `window.__SPANA_APP_READY__`). */
  readyExpression?: string;
  /** @internal Mark channel permanently closed on `killApp()` (used by `createIsolatedContext`). */
  _markClosedOnKill?: boolean;
  /** Injectable fetch & WebSocket factory for tests. */
  fetchFn?: typeof fetch;
  createWebSocket?: WebSocketFactory;
}

const CDP_DUMP_HIERARCHY_SCRIPT = `(() => {
  function walk(el) {
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
    const style = window.getComputedStyle ? window.getComputedStyle(el) : { display: "block", visibility: "visible", opacity: "1" };
    const visible = rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    const tag = (el.tagName || "").toLowerCase();
    return {
      id: el.getAttribute?.("data-testid") || el.getAttribute?.("testID") || el.id || undefined,
      text: el.children?.length === 0 ? (el.textContent || "").trim() || undefined : undefined,
      accessibilityLabel: el.getAttribute?.("aria-label") || undefined,
      elementType: tag,
      bounds: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      visible,
      enabled: !el.hasAttribute?.("disabled"),
      clickable: tag === "button" || tag === "a" || tag === "input" || el.getAttribute?.("role") === "button",
      children: Array.from(el.children || []).map(walk),
    };
  }
  return document.body ? JSON.stringify(walk(document.body)) : JSON.stringify({ bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [] });
})()`;

interface CdpTabEntry {
  tabId: string;
  targetId: string;
  sessionId: string;
  authenticatorId?: string;
}

interface CdpContextSlot {
  browserContextId: string;
  targetId: string;
  sessionId: string;
  authenticatorId?: string;
  tabs: CdpTabEntry[];
}

interface CdpRouteRule {
  kind: "mock" | "block" | "handler";
  matcher: BrowserRouteMatcher;
  response?: BrowserMockResponse;
  handler?: BrowserRouteHandler;
}

/**
 * A URL glob as a RegExp source: `**` spans path segments, `*` stays within one, everything else is
 * literal. (The old chained replace turned the `.*` from `**` into `.[^/]*`, so `**` matched one
 * segment only.) Unanchored, as spana's string matchers always were.
 */
function urlGlobToRegexSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? "";
    if (c === "*") {
      if (glob[i + 1] === "*") {
        while (glob[i + 1] === "*") i++;
        out += ".*";
      } else {
        out += "[^/]*";
      }
    } else {
      out += /[.+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c;
    }
  }
  return out;
}

const URL_GLOB_REGEX_CACHE_MAX = 512;
const urlGlobRegexCache = new Map<string, RegExp>();

function getCachedUrlGlobRegex(pattern: string): RegExp {
  let re = urlGlobRegexCache.get(pattern);
  if (!re) {
    re = new RegExp(urlGlobToRegexSource(pattern));
    if (urlGlobRegexCache.size >= URL_GLOB_REGEX_CACHE_MAX) {
      urlGlobRegexCache.clear();
    }
    urlGlobRegexCache.set(pattern, re);
  }
  return re;
}

/**
 * Convert a string route matcher into a sound superset CDP Fetch.RequestPattern urlPattern
 * so Chromium only pauses requests that could match, instead of pausing every asset on the page.
 */
function stringMatcherToCdpUrlPattern(matcher: string): string {
  // Collapse `**` to `*` (CDP urlPattern treats `*` as matching across `/`) and escape literal `?`.
  let p = matcher.replaceAll(/\*\*+/g, "*").replaceAll("?", "\\?");
  const hasSchemePrefix = /^(?:https?:\/\/|file:|data:|blob:|\*)/i.test(p);
  if (!hasSchemePrefix) p = `*${p}`;
  if (!p.endsWith("*")) p = `${p}*`;
  return p;
}

function matchUrl(matcher: BrowserRouteMatcher, url: string): boolean {
  if (Predicate.isRegExp(matcher)) return matcher.test(url);
  if (matcher.includes("*")) return getCachedUrlGlobRegex(matcher).test(url);
  return url.includes(matcher);
}

const CDP_SPECIAL_KEYS: Record<
  string,
  { key?: string; code: string; keyCode: number; text?: string }
> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Backspace: { code: "Backspace", keyCode: 8 },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Delete: { code: "Delete", keyCode: 46 },
  Insert: { code: "Insert", keyCode: 45 },
  CapsLock: { code: "CapsLock", keyCode: 20 },
  NumLock: { code: "NumLock", keyCode: 144 },
  ScrollLock: { code: "ScrollLock", keyCode: 145 },
  PrintScreen: { code: "PrintScreen", keyCode: 44 },
  Pause: { code: "Pause", keyCode: 19 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  F1: { code: "F1", keyCode: 112 },
  F2: { code: "F2", keyCode: 113 },
  F3: { code: "F3", keyCode: 114 },
  F4: { code: "F4", keyCode: 115 },
  F5: { code: "F5", keyCode: 116 },
  F6: { code: "F6", keyCode: 117 },
  F7: { code: "F7", keyCode: 118 },
  F8: { code: "F8", keyCode: 119 },
  F9: { code: "F9", keyCode: 120 },
  F10: { code: "F10", keyCode: 121 },
  F11: { code: "F11", keyCode: 122 },
  F12: { code: "F12", keyCode: 123 },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
  Backquote: { key: "`", code: "Backquote", keyCode: 192, text: "`" },
  Minus: { key: "-", code: "Minus", keyCode: 189, text: "-" },
  Equal: { key: "=", code: "Equal", keyCode: 187, text: "=" },
  BracketLeft: { key: "[", code: "BracketLeft", keyCode: 219, text: "[" },
  BracketRight: { key: "]", code: "BracketRight", keyCode: 221, text: "]" },
  Backslash: { key: "\\", code: "Backslash", keyCode: 220, text: "\\" },
  Semicolon: { key: ";", code: "Semicolon", keyCode: 186, text: ";" },
  Quote: { key: "'", code: "Quote", keyCode: 222, text: "'" },
  Comma: { key: ",", code: "Comma", keyCode: 188, text: "," },
  Period: { key: ".", code: "Period", keyCode: 190, text: "." },
  Slash: { key: "/", code: "Slash", keyCode: 191, text: "/" },
};

const CDP_PUNCTUATION_CHAR_MAP: Record<string, { code: string; keyCode: number }> = {
  "!": { code: "Digit1", keyCode: 49 },
  "@": { code: "Digit2", keyCode: 50 },
  "#": { code: "Digit3", keyCode: 51 },
  $: { code: "Digit4", keyCode: 52 },
  "%": { code: "Digit5", keyCode: 53 },
  "^": { code: "Digit6", keyCode: 54 },
  "&": { code: "Digit7", keyCode: 55 },
  "*": { code: "Digit8", keyCode: 56 },
  "(": { code: "Digit9", keyCode: 57 },
  ")": { code: "Digit0", keyCode: 48 },
  "`": { code: "Backquote", keyCode: 192 },
  "~": { code: "Backquote", keyCode: 192 },
  "-": { code: "Minus", keyCode: 189 },
  _: { code: "Minus", keyCode: 189 },
  "=": { code: "Equal", keyCode: 187 },
  "+": { code: "Equal", keyCode: 187 },
  "[": { code: "BracketLeft", keyCode: 219 },
  "{": { code: "BracketLeft", keyCode: 219 },
  "]": { code: "BracketRight", keyCode: 221 },
  "}": { code: "BracketRight", keyCode: 221 },
  "\\": { code: "Backslash", keyCode: 220 },
  "|": { code: "Backslash", keyCode: 220 },
  ";": { code: "Semicolon", keyCode: 186 },
  ":": { code: "Semicolon", keyCode: 186 },
  "'": { code: "Quote", keyCode: 222 },
  '"': { code: "Quote", keyCode: 222 },
  ",": { code: "Comma", keyCode: 188 },
  "<": { code: "Comma", keyCode: 188 },
  ".": { code: "Period", keyCode: 190 },
  ">": { code: "Period", keyCode: 190 },
  "/": { code: "Slash", keyCode: 191 },
  "?": { code: "Slash", keyCode: 191 },
};

/** US-layout Shift pairs for the unshifted punctuation and digit keys. */
const CDP_SHIFTED_CHAR: Record<string, string> = {
  "1": "!",
  "2": "@",
  "3": "#",
  "4": "$",
  "5": "%",
  "6": "^",
  "7": "&",
  "8": "*",
  "9": "(",
  "0": ")",
  "`": "~",
  "-": "_",
  "=": "+",
  "[": "{",
  "]": "}",
  "\\": "|",
  ";": ":",
  "'": '"',
  ",": "<",
  ".": ">",
  "/": "?",
};

/** Playwright's code names for the punctuation keys (`press("Comma")`). */
const CDP_CODE_TO_CHAR: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
};

function modifierBitForName(name: string): number {
  const lower = name.toLowerCase();
  if (lower === "alt" || lower === "option") return 1;
  if (lower === "control" || lower === "ctrl") return 2;
  if (lower === "meta" || lower === "cmd" || lower === "command") return 4;
  if (lower === "controlormeta") return process.platform === "darwin" ? 4 : 2;
  if (lower === "shift") return 8;
  return 0;
}

function parseCdpKeyDescriptor(
  rawKey: string,
  extraModifiers = 0,
): {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  commands?: string[];
} {
  // "Control++" / "Shift++" press "+" itself (Playwright): a trailing "+" after a "+" is the key.
  const plusKey = rawKey.length > 1 && rawKey.endsWith("++");
  const parts = (plusKey ? rawKey.slice(0, -2) : rawKey).split("+");
  if (plusKey) parts.push("+");
  let modifiers = extraModifiers;
  let baseKey = rawKey;
  if (parts.length > 1) {
    baseKey = parts[parts.length - 1] ?? rawKey;
    for (let i = 0; i < parts.length - 1; i++) {
      modifiers |= modifierBitForName(parts[i] ?? "");
    }
  }

  if (baseKey.toLowerCase() === "controlormeta") {
    baseKey = process.platform === "darwin" ? "Meta" : "Control";
  }

  const keyCodeMatch = /^Key([A-Z])$/.exec(baseKey);
  if (keyCodeMatch) {
    const letter = keyCodeMatch[1] ?? "";
    baseKey = (modifiers & 8) !== 0 ? letter : letter.toLowerCase();
  }
  const digitCodeMatch = /^Digit([0-9])$/.exec(baseKey);
  if (digitCodeMatch) {
    baseKey = digitCodeMatch[1] ?? baseKey;
  }

  // A held Shift types the shifted character (US layout), as Playwright's keyboard does:
  // "Shift+a" → "A", "Shift+1" → "!", "Shift+Comma" → "<".
  if ((modifiers & 8) !== 0) {
    if (CDP_CODE_TO_CHAR[baseKey]) baseKey = CDP_CODE_TO_CHAR[baseKey]!;
    if (/^[a-z]$/.test(baseKey)) baseKey = baseKey.toUpperCase();
    else if (CDP_SHIFTED_CHAR[baseKey]) baseKey = CDP_SHIFTED_CHAR[baseKey]!;
  } else if (CDP_CODE_TO_CHAR[baseKey]) {
    baseKey = CDP_CODE_TO_CHAR[baseKey]!;
  }

  const special = CDP_SPECIAL_KEYS[baseKey];
  if (special) {
    const emitText =
      special.text && (modifiers === 0 || modifiers === 8 || baseKey === "Enter")
        ? special.text
        : undefined;
    return {
      key: special.key ?? baseKey,
      code: special.code,
      windowsVirtualKeyCode: special.keyCode,
      modifiers,
      ...ifTruthy(emitText, (val) => ({ text: val })),
    };
  }

  if (baseKey.length === 1) {
    const upper = baseKey.toUpperCase();
    const charCode = upper.charCodeAt(0);
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    const punct = CDP_PUNCTUATION_CHAR_MAP[baseKey];
    const commands: string[] = [];
    if ((modifiers & (2 | 4)) !== 0) {
      if (baseKey.toLowerCase() === "a") commands.push("selectAll");
      else if (baseKey.toLowerCase() === "c") commands.push("copy");
      else if (baseKey.toLowerCase() === "v") commands.push("paste");
      else if (baseKey.toLowerCase() === "x") commands.push("cut");
      else if (baseKey.toLowerCase() === "z") commands.push("undo");
    }
    return {
      key: baseKey,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${baseKey}` : (punct?.code ?? ""),
      windowsVirtualKeyCode: isLetter || isDigit ? charCode : (punct?.keyCode ?? 0),
      modifiers,
      ...whenObj(modifiers === 0 || modifiers === 8, { text: baseKey }),
      ...whenObj(commands.length > 0, { commands }),
    };
  }

  return {
    key: baseKey,
    code: baseKey,
    windowsVirtualKeyCode: 0,
    modifiers,
  };
}

export const UPLOAD_ATTACH_TIMEOUT_MS = 30_000;
/** How long uploadFile() waits for a clicked non-input target to open a file chooser. */
export const FILE_CHOOSER_TIMEOUT_MS = 2_000;

/**
 * Direct CDP Chromium / Lightpanda driver speaking raw WebSocket CDP directly
 * from Bun/Node to the browser — completely eliminating Playwright's Node
 * client↔server IPC pipe!
 *
 * Supports:
 * - Page-level attach (Lightpanda or existing tab)
 * - Full browser-level isolated contexts (`Target.createBrowserContext`), pre-warmed
 *   context pooling (`freshContextPerFlow`), background async context disposal,
 *   built-in WebAuthn virtual passkeys, network mocking (`Fetch`), cookies/auth state,
 *   and single-round-trip MutationObserver actionability via `CdpDomChannel`.
 */
export function makeLightweightCdpDriver(
  options: LightweightCdpDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.gen(function* () {
    const isBrowserWs = options.cdpUrl.includes("/devtools/browser/");
    const useContexts =
      options.useBrowserContexts ||
      options.freshContextPerFlow ||
      options.contextIsolation !== undefined ||
      isBrowserWs;
    const effectiveFreshContextPerFlow =
      options.freshContextPerFlow ?? options.contextIsolation !== undefined;
    const isWs = options.cdpUrl.startsWith("ws://") || options.cdpUrl.startsWith("wss://");

    const httpEndpoint = isWs
      ? options.cdpUrl.replace(/^ws(s?):\/\//, "http$1://").replace(/\/devtools\/.*$/, "")
      : options.cdpUrl.replace(/\/+$/, "");

    let connectWsUrl: string | undefined = isWs ? options.cdpUrl : undefined;
    if (useContexts && !connectWsUrl) {
      connectWsUrl = yield* Effect.tryPromise({
        try: () => fetchBrowserWsUrl(httpEndpoint, 5000),
        catch: (e) =>
          new DriverError({
            message: `Failed to resolve browser CDP WebSocket at ${options.cdpUrl}: ${formatError(e)}`,
          }),
      });
    }

    const cdpChannel = new CdpDomChannel({
      endpointUrl: httpEndpoint,
      ...ifTruthy(connectWsUrl, (val) => ({ webSocketUrl: val })),
      timeoutMs: options.evaluateTimeout ?? 10_000,
      fetchFn: options.fetchFn,
      createWebSocket: options.createWebSocket,
    });

    yield* Effect.tryPromise({
      try: () => cdpChannel.connect(),
      catch: (e) =>
        new DriverError({
          message: `Failed to connect lightweight CDP browser at ${options.cdpUrl}: ${formatError(e)}`,
        }),
    });

    const initialWidth = options.viewport?.width ?? 1280;
    const initialHeight = options.viewport?.height ?? 720;
    const initialDeviceScaleFactor =
      options.deviceScaleFactor ?? options.viewport?.deviceScaleFactor ?? 1;
    const initialMobile =
      options.isMobile ??
      options.mobile ??
      options.viewport?.isMobile ??
      options.viewport?.mobile ??
      false;
    const initialHasTouch = options.hasTouch ?? options.viewport?.hasTouch ?? initialMobile;
    let width = initialWidth;
    let height = initialHeight;
    let currentDeviceScaleFactor = initialDeviceScaleFactor;
    let currentMobile = initialMobile;
    let currentHasTouch = initialHasTouch;
    let activeUserAgent: string | undefined = options.emulation?.userAgent;
    let activeLocale: string | undefined = options.emulation?.locale;
    const activeHttpCredentials: HttpCredentials | undefined = options.httpCredentials;
    let mainFrameId: string | null = null;
    let lastNavigationStatus: number | null = null;
    const authAttemptedRequestIds = new Set<string>();
    let hasDeviceMetricsDirty = false;
    let hasTouchEmulationDirty = false;
    let hasUserAgentDirty = false;
    let hasLocaleDirty = false;
    let hasEmulatedMediaDirty = false;
    let hasTimezoneDirty = false;
    let hasNetworkConditionsDirty = false;
    let hasSubframeNavigation = false;
    let slotNeedsHealthCheck = false;
    let geolocationMutated = false;
    let permissionsMutated = false;
    // Browser.grantPermissions replaces an origin's grants, so each call sends everything granted so far (3.34).
    const grantedPermissions = new Map<string, Set<string>>();
    const grantPermissionsMerged = async (names: string[], origin?: string) => {
      const ctxId = activeSlot?.browserContextId;
      const key = `${ctxId ?? ""}|${origin ?? ""}`;
      const existing = grantedPermissions.get(key);
      if (existing && names.every((n) => existing.has(n))) {
        return;
      }
      // Kept only once Chrome accepts it: a rejected name must not break later grants.
      const granted = new Set([...optionalItems(existing), ...names]);
      permissionsMutated = true;
      await cdpChannel.sendCommand(
        "Browser.grantPermissions",
        {
          permissions: [...granted],
          ...ifTruthy(origin, (v) => ({ origin: v })),
          ...ifTruthy(ctxId, (val) => ({ browserContextId: val })),
        },
        null,
      );
      grantedPermissions.set(key, granted);
    };
    const networkEnabledSessions = new Set<string | null>();
    const ensureNetworkEnabled = async (sid: string | null = null): Promise<void> => {
      if (networkEnabledSessions.has(sid)) return;
      await cdpChannel.sendCommand("Network.enable", {}, sid).catch(() => {});
      networkEnabledSessions.add(sid);
    };
    let slotHasCustomStorageState = false;
    let isAtBlank = true;
    const label = options.engineLabel ?? "cdp";
    const contextIsolation = options.contextIsolation ?? "hot-cache";
    // Static assets to pre-load into the next fresh context's HTTP cache (cdp-static-cache.ts).
    const warmList =
      useContexts &&
      effectiveFreshContextPerFlow &&
      contextIsolation === "fresh" &&
      (options.freshCacheWarm ?? process.env["SPANA_FRESH_CACHE_WARM"] === "1")
        ? new WarmAssetList()
        : undefined;
    const warmStats = { warmed: 0, assets: 0, totalMs: 0, waitedMs: 0 };
    let currentTopOrigin: string | undefined;
    // requestId → asset of a warmable request seen on the active slot, until its response arrives.
    const warmCandidates = new Map<
      string,
      {
        url: string;
        type: WarmResourceType;
        lifetime?: number;
        varies?: boolean;
        origin?: string;
        setsCookie?: boolean;
      }
    >();
    // URLs that ever answered with Set-Cookie: never warmed.
    const neverWarm = new Set<string>();
    // Warm-up tab sessions → the document Spana answers their navigation with.
    const warmSessions = new Map<string, string>();
    const warmsInFlight = new Set<Promise<void>>();
    const readyInitScript = options.readyExpression
      ? `(() => { window.__SPANA_APP_READY__ = () => { try { return Boolean(${options.readyExpression}); } catch { return false; } }; })();`
      : undefined;

    let activeSlot: CdpContextSlot | undefined;
    let prefetchedSlotPromise: Promise<CdpContextSlot> | undefined;
    let hasRunFirstFlow = false;
    let activeAuthenticatorId: string | undefined;
    const activateSlotTab = (slot: CdpContextSlot, tab: CdpTabEntry) => {
      slot.targetId = tab.targetId;
      slot.sessionId = tab.sessionId;
      slot.authenticatorId = tab.authenticatorId;
      activeAuthenticatorId = tab.authenticatorId;
      cdpChannel.setSessionId(tab.sessionId);
    };
    const setSlotAuthenticatorId = (slot: CdpContextSlot, authenticatorId: string | undefined) => {
      slot.authenticatorId = authenticatorId;
      const activeTab = slot.tabs.find((t) => t.sessionId === slot.sessionId);
      if (activeTab) activeTab.authenticatorId = authenticatorId;
      activeAuthenticatorId = authenticatorId;
    };
    let dialogHandler: BrowserDialogHandler | null = null;
    const backgroundDisposals: Array<Promise<unknown>> = [];
    const consoleLogs: BrowserConsoleLog[] = [];
    const jsErrors: BrowserJSError[] = [];
    const routeRules: CdpRouteRule[] = [];
    // route.fetch() continues a paused request with response interception and waits here for
    // its response stage (keyed by requestId).
    interface FetchPausedResponseParams {
      readonly requestId?: string;
      readonly responseStatusCode?: number;
      readonly responseStatusText?: string;
      readonly responseHeaders?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
      readonly responseErrorReason?: string;
    }
    const responseWaiters = new Map<string, (params: FetchPausedResponseParams) => void>();
    // Flow-scoped init scripts, fake-clock init script, and exposed bindings (cleared in beginFlow — 1.19)
    const flowInitScripts: string[] = [];
    const flowInitScriptIds = new Map<string | null, string[]>();
    let clockInitScript: string | null = null;
    const clockInitScriptIds = new Map<string | null, string[]>();
    const flowExposedFunctions = new Map<string, (...args: unknown[]) => unknown>();
    const flowExposedBindingNames = new Map<string | null, Set<string>>();
    const flowExposedScriptIds = new Map<string | null, string[]>();
    const requestListeners = new Set<(req: BrowserRequestInfo) => void>();
    const navigationUrls: string[] = [];
    const observedOrigins = new Set<string>();
    const observedStorageKeys = new Set<string>();
    const uploadTempDirs: string[] = [];

    const recordScriptId = (
      map: Map<string | null, string[]>,
      sessionId: string | null,
      res: unknown,
    ) => {
      const id = isRecord(res) ? res["identifier"] : undefined;
      if (typeof id === "string" && id.length > 0) {
        const list = map.get(sessionId) ?? [];
        list.push(id);
        map.set(sessionId, list);
      }
    };

    const removeTrackedScripts = async (map: Map<string | null, string[]>) => {
      const ops: Array<Promise<unknown>> = [];
      for (const [sid, ids] of map.entries()) {
        for (const identifier of ids) {
          ops.push(
            cdpChannel
              .sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sid)
              .catch(() => {}),
          );
        }
      }
      map.clear();
      if (ops.length > 0) {
        await Promise.all(ops);
      }
    };

    const cleanupFlowScopedHooks = async () => {
      if (
        flowInitScripts.length === 0 &&
        clockInitScript === null &&
        flowExposedFunctions.size === 0 &&
        flowExposedBindingNames.size === 0 &&
        flowInitScriptIds.size === 0 &&
        clockInitScriptIds.size === 0 &&
        flowExposedScriptIds.size === 0
      ) {
        return;
      }
      flowInitScripts.length = 0;
      clockInitScript = null;
      flowExposedFunctions.clear();
      const bindingOps: Array<Promise<unknown>> = [];
      for (const [sid, names] of flowExposedBindingNames.entries()) {
        for (const name of names) {
          bindingOps.push(
            cdpChannel.sendCommand("Runtime.removeBinding", { name }, sid).catch(() => {}),
          );
        }
      }
      flowExposedBindingNames.clear();
      await Promise.all([
        removeTrackedScripts(flowInitScriptIds),
        removeTrackedScripts(clockInitScriptIds),
        removeTrackedScripts(flowExposedScriptIds),
        ...bindingOps,
      ]);
    };
    let currentNetworkConditions: NetworkConditions | undefined;
    let cachedUserAgent: string | undefined;
    let defaultCleanUserAgent: string | undefined;
    const hasExplicitUserAgent = Boolean(
      options.emulation?.userAgent || options.sanitizeHeadlessUserAgent === false,
    );
    const sanitizeHeadlessUserAgent = (ua: string): string =>
      hasExplicitUserAgent ? ua : ua.replaceAll(/HeadlessChrome\//gi, "Chrome/");
    const fetchEnabledSessions = new Set<string | null>();
    let heldModifiers = 0;
    let pressedMouseButtons = 0;
    let lastMouseX = 0;
    let lastMouseY = 0;
    let activeResponseWatchers = 0;
    let nextTabSeq = 1;
    let downloadDir: string | undefined;
    const downloadConfiguredContexts = new Set<string>();
    const navigationTimeoutMs = options.navigationTimeout ?? 30_000;
    const popupWaiters: Array<{
      resolve: (tabId: string) => void;
      reject: (err: Error) => void;
    }> = [];
    interface CompletedCdpDownload {
      filePath: string;
      suggestedFilename: string;
      url: string;
    }
    const completedDownloads: CompletedCdpDownload[] = [];
    const downloadWaiters: Array<{
      resolve: (dl: CompletedCdpDownload) => void;
      reject: (err: Error) => void;
    }> = [];
    const pendingDownloadGuids = new Map<string, CompletedCdpDownload>();

    cdpChannel.onEvent("Browser.downloadWillBegin", (params) => {
      if (params.guid && downloadDir) {
        const guid = params.guid;
        pendingDownloadGuids.set(guid, {
          filePath: join(downloadDir, guid),
          suggestedFilename: params.suggestedFilename ?? guid,
          url: params.url ?? "",
        });
      }
    });

    cdpChannel.onEvent("Browser.downloadProgress", (params) => {
      if (params.state === "completed" && params.guid) {
        const guid = params.guid;
        const entry: CompletedCdpDownload | undefined =
          pendingDownloadGuids.get(guid) ??
          (downloadDir
            ? {
                filePath: join(downloadDir, guid),
                suggestedFilename: guid,
                url: "",
              }
            : undefined);
        pendingDownloadGuids.delete(guid);
        if (!entry) return;
        const waiter = downloadWaiters.shift();
        if (waiter) waiter.resolve(entry);
        else completedDownloads.push(entry);
      }
    });

    type ParsedStorageState = {
      cookies?: Array<Record<string, unknown>>;
      origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>;
    };
    const storageStateCache = new Map<
      string,
      { mtimeMs: number; size: number; value: ParsedStorageState }
    >();
    const loadStorageStateFile = async (path?: string): Promise<ParsedStorageState | null> => {
      if (!path) return null;
      try {
        const info = await stat(path);
        const cached = storageStateCache.get(path);
        if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
          return cached.value;
        }
        const raw = await readFile(path, "utf8");
        const parsed: ParsedStorageState = JSON.parse(raw);
        storageStateCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, value: parsed });
        return parsed;
      } catch {
        storageStateCache.delete(path);
        return null;
      }
    };

    const attachVirtualAuthenticatorForSession = async (
      sessionId: string | null,
      opts?: VirtualAuthenticatorOptions,
    ): Promise<string> => {
      await cdpChannel.sendCommand("WebAuthn.enable", { enableUI: false }, sessionId);
      const res = await cdpChannel.sendCommand<{ authenticatorId?: string }>(
        "WebAuthn.addVirtualAuthenticator",
        {
          options: {
            protocol: opts?.protocol ?? "ctap2",
            transport: opts?.transport ?? "internal",
            hasResidentKey: opts?.hasResidentKey ?? true,
            hasUserVerification: opts?.hasUserVerification ?? true,
            isUserVerified: opts?.isUserVerified ?? true,
            automaticPresenceSimulation: opts?.automaticPresenceSimulation ?? true,
          },
        },
        sessionId,
      );
      return res.authenticatorId ?? "cdp-virtual-auth-1";
    };

    const useInjectedRuntime = options.useInjectedRuntime ?? !options.createWebSocket;
    cdpChannel.enableInjectedRuntime(useInjectedRuntime);
    // Network.enable runs on every page and frame session (attach batch below), so the channel
    // can tell when the network is quiet without wrapping fetch/XHR in the page.
    cdpChannel.enableHostNetworkTracking();

    const buildAcceptLanguage = (locale: string | undefined): string | undefined => {
      if (!locale) return undefined;
      return locale.includes("-") ? `${locale},${locale.split("-")[0]};q=0.9` : locale;
    };

    const resolveEffectiveUserAgent = async (
      sessionId: string | null,
      explicitUserAgent?: string,
    ): Promise<string> => {
      if (explicitUserAgent) return explicitUserAgent;
      if (activeUserAgent) return activeUserAgent;
      if (options.emulation?.userAgent) return options.emulation.userAgent;
      if (defaultCleanUserAgent) return defaultCleanUserAgent;
      if (!cachedUserAgent) {
        const ua = await cdpChannel
          .evaluateOnSession<string>(sessionId, "navigator.userAgent")
          .catch(() => "");
        if (ua) cachedUserAgent = sanitizeHeadlessUserAgent(ua);
      }
      return cachedUserAgent || "Mozilla/5.0";
    };

    const applyLocaleOverride = async (
      sessionId: string | null,
      locale: string,
      explicitUserAgent?: string,
    ) => {
      await cdpChannel
        .sendCommand("Emulation.setLocaleOverride", { locale }, sessionId)
        .catch(() => {});
      const acceptLanguage = buildAcceptLanguage(locale);
      const effectiveUa = await resolveEffectiveUserAgent(sessionId, explicitUserAgent);
      await cdpChannel
        .sendCommand(
          "Emulation.setUserAgentOverride",
          {
            userAgent: effectiveUa,
            ...ifTruthy(acceptLanguage, (v) => ({ acceptLanguage: v })),
          },
          sessionId,
        )
        .catch(() => {});
    };

    const buildFetchEnableParams = (): Record<string, unknown> => {
      if (
        !activeHttpCredentials &&
        routeRules.length > 0 &&
        routeRules.every((r) => typeof r.matcher === "string")
      ) {
        const seen = new Set<string>();
        const patterns: Array<{ urlPattern: string }> = [];
        for (const r of routeRules) {
          if (typeof r.matcher !== "string") continue;
          const urlPattern = stringMatcherToCdpUrlPattern(r.matcher);
          if (!seen.has(urlPattern)) {
            seen.add(urlPattern);
            patterns.push({ urlPattern });
          }
        }
        if (patterns.length > 0) {
          return { patterns };
        }
      }
      const needsAllSchemes = routeRules.some((r) =>
        typeof r.matcher === "string"
          ? /^(?:file|data|blob):/i.test(r.matcher)
          : /file:|data:|blob:/i.test(r.matcher.source),
      );
      const patterns = needsAllSchemes
        ? [{ urlPattern: "*" }]
        : [{ urlPattern: "http://*" }, { urlPattern: "https://*" }];
      return {
        patterns,
        ...whenObj(activeHttpCredentials, { handleAuthRequests: true }),
      };
    };

    const applyNetworkConditionsToSession = async (
      sessionId: string | null,
      conditions: NetworkConditions,
    ) => {
      const resolved = resolveNetworkConditions(conditions);
      await ensureNetworkEnabled(sessionId);
      await cdpChannel
        .sendCommand(
          "Network.emulateNetworkConditions",
          {
            offline: resolved.offline,
            latency: resolved.latencyMs,
            downloadThroughput:
              resolved.downloadThroughputKbps < 0
                ? -1
                : Math.max(Math.round((resolved.downloadThroughputKbps * 1024) / 8), 0),
            uploadThroughput:
              resolved.uploadThroughputKbps < 0
                ? -1
                : Math.max(Math.round((resolved.uploadThroughputKbps * 1024) / 8), 0),
          },
          sessionId,
        )
        .catch(() => {});
    };

    const installExposeFunctionOnSession = async (sessionId: string | null, name: string) => {
      const bindingName = `__spana_bind_${name}`;
      await cdpChannel
        .sendCommand("Runtime.addBinding", { name: bindingName }, sessionId)
        .catch(() => {});
      const boundSet = flowExposedBindingNames.get(sessionId) ?? new Set<string>();
      boundSet.add(bindingName);
      flowExposedBindingNames.set(sessionId, boundSet);
      const wrapperSource = `(() => {
        if (window[${JSON.stringify(name)}]) return;
        let seq = 0;
        const pending = (window.__spanaBindPending = window.__spanaBindPending || {});
        window[${JSON.stringify(name)}] = (...args) => new Promise((resolve, reject) => {
          const id = ${JSON.stringify(name)} + ":" + (++seq);
          pending[id] = { resolve, reject };
          window[${JSON.stringify(bindingName)}](JSON.stringify({ id, name: ${JSON.stringify(name)}, args }));
        });
      })();`;
      const addRes = await cdpChannel
        .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: wrapperSource }, sessionId)
        .catch(() => null);
      recordScriptId(flowExposedScriptIds, sessionId, addRes);
      await cdpChannel.evaluateOnSession(sessionId, wrapperSource).catch(() => {});
    };

    const configureSession = async (
      sessionId: string | null,
      storageStatePath?: string,
      includeFlowState = false,
    ) => {
      const state = await loadStorageStateFile(storageStatePath);
      const targetWidth = includeFlowState ? width : initialWidth;
      const targetHeight = includeFlowState ? height : initialHeight;
      const targetDpr = includeFlowState ? currentDeviceScaleFactor : initialDeviceScaleFactor;
      const targetMobile = includeFlowState ? currentMobile : initialMobile;
      const targetHasTouch = includeFlowState ? currentHasTouch : initialHasTouch;
      await Promise.all([
        cdpChannel.sendCommand("Page.enable", {}, sessionId).catch(() => {}),
        cdpChannel.sendCommand("Runtime.enable", {}, sessionId).catch(() => {}),
        // Enable Network in the initial parallel batch (0 extra RTTs) so waitForResponse / app.cdp() never race fast localhost loads.
        ensureNetworkEnabled(sessionId),
        // Emulate focused page on headless Linux so :focus / focus-visible / hover states match desktop Chrome.
        cdpChannel
          .sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId)
          .catch(() => {}),
        ...whenItemsLazy(useInjectedRuntime, () => [
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: SPANA_INJECTED_RUNTIME_SCRIPT },
              sessionId,
            )
            .catch(() => {}),
        ]),
        ...whenItemsLazy(readyInitScript, () => [
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: readyInitScript },
              sessionId,
            )
            .catch(() => {}),
        ]),
        cdpChannel
          .sendCommand(
            "Target.setAutoAttach",
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            sessionId,
          )
          .catch(() => {}),
        cdpChannel
          .sendCommand(
            "Emulation.setDeviceMetricsOverride",
            {
              width: targetWidth,
              height: targetHeight,
              deviceScaleFactor: targetDpr,
              mobile: targetMobile,
            },
            sessionId,
          )
          .catch(() => {}),
        ...whenItemsLazy(targetHasTouch, () => [
          cdpChannel
            .sendCommand(
              "Emulation.setTouchEmulationEnabled",
              { enabled: true, maxTouchPoints: 5 },
              sessionId,
            )
            .catch(() => {}),
        ]),
        ...whenItemsLazy(
          !options.emulation?.userAgent && !options.emulation?.locale && defaultCleanUserAgent,
          () => [
            cdpChannel
              .sendCommand(
                "Emulation.setUserAgentOverride",
                { userAgent: defaultCleanUserAgent },
                sessionId,
              )
              .catch(() => {}),
          ],
        ),
      ]);

      // Pipeline independent CDP session setup commands over the ordered WebSocket so Chrome
      // processes them in 1 round-trip instead of 6-12 serial awaits (preserving init-script order).
      const setupTasks: Promise<unknown>[] = [];
      if (options.instantAnimations) {
        setupTasks.push(
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: INSTANT_ANIMATIONS_INIT_SCRIPT },
              sessionId,
            )
            .catch(() => {}),
        );
      }
      if (options.profiling) {
        setupTasks.push(
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: WEB_PERF_INIT_SCRIPT },
              sessionId,
            )
            .catch(() => {}),
        );
      }

      if (includeFlowState) {
        for (const scriptSource of flowInitScripts) {
          setupTasks.push(
            cdpChannel
              .sendCommand(
                "Page.addScriptToEvaluateOnNewDocument",
                { source: scriptSource },
                sessionId,
              )
              .then((res) => recordScriptId(flowInitScriptIds, sessionId, res))
              .catch(() => {}),
          );
        }
        if (clockInitScript) {
          setupTasks.push(
            cdpChannel
              .sendCommand(
                "Page.addScriptToEvaluateOnNewDocument",
                { source: clockInitScript },
                sessionId,
              )
              .then((res) => recordScriptId(clockInitScriptIds, sessionId, res))
              .catch(() => {}),
          );
        }
        for (const fnName of flowExposedFunctions.keys()) {
          setupTasks.push(installExposeFunctionOnSession(sessionId, fnName));
        }
        if (routeRules.length > 0 || activeHttpCredentials) {
          fetchEnabledSessions.add(sessionId);
          setupTasks.push(
            cdpChannel
              .sendCommand("Fetch.enable", buildFetchEnableParams(), sessionId)
              .catch(() => {}),
          );
        }
        if (currentNetworkConditions) {
          setupTasks.push(applyNetworkConditionsToSession(sessionId, currentNetworkConditions));
        }
      } else if (activeHttpCredentials) {
        fetchEnabledSessions.add(sessionId);
        setupTasks.push(
          cdpChannel
            .sendCommand("Fetch.enable", buildFetchEnableParams(), sessionId)
            .catch(() => {}),
        );
      }

      if (options.blockResources && options.blockResources.length > 0) {
        const urls = resourceBlockPatterns(options.blockResources);
        if (urls.length > 0) {
          setupTasks.push(
            cdpChannel.sendCommand("Network.setBlockedURLs", { urls }, sessionId).catch(() => {}),
          );
        }
      }

      if (state?.cookies && state.cookies.length > 0) {
        setupTasks.push(
          cdpChannel
            .sendCommand("Network.setCookies", { cookies: state.cookies }, sessionId)
            .catch(() => {}),
        );
      }
      if (state?.origins && state.origins.length > 0) {
        const originsJson = JSON.stringify(state.origins);
        setupTasks.push(
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              {
                source: `(() => {
                  try {
                    const seedKey = "__spana_storage_seeded__:" + window.location.origin;
                    if (window.sessionStorage.getItem(seedKey)) return;
                    const origins = ${originsJson};
                    const hit = origins.find((o) => o.origin === window.location.origin);
                    if (hit && Array.isArray(hit.localStorage)) {
                      for (const item of hit.localStorage) {
                        try { window.localStorage.setItem(item.name, item.value); } catch {}
                      }
                      window.sessionStorage.setItem(seedKey, "1");
                    }
                  } catch {}
                })();`,
              },
              sessionId,
            )
            .catch(() => {}),
        );
      }

      if (options.emulation) {
        const emuFeatures: Array<{ name: string; value: string }> = [];
        if (options.emulation.colorScheme !== undefined) {
          emuFeatures.push({
            name: "prefers-color-scheme",
            value:
              options.emulation.colorScheme === "no-preference"
                ? ""
                : options.emulation.colorScheme,
          });
        }
        if (options.emulation.reducedMotion !== undefined) {
          emuFeatures.push({
            name: "prefers-reduced-motion",
            value:
              options.emulation.reducedMotion === "no-preference"
                ? ""
                : options.emulation.reducedMotion,
          });
        }
        if (emuFeatures.length > 0) {
          setupTasks.push(
            cdpChannel
              .sendCommand("Emulation.setEmulatedMedia", { features: emuFeatures }, sessionId)
              .catch(() => {}),
          );
        }
        if (options.emulation.locale) {
          setupTasks.push(
            applyLocaleOverride(sessionId, options.emulation.locale, options.emulation.userAgent),
          );
        } else if (options.emulation.userAgent) {
          setupTasks.push(
            cdpChannel
              .sendCommand(
                "Emulation.setUserAgentOverride",
                { userAgent: options.emulation.userAgent },
                sessionId,
              )
              .catch(() => {}),
          );
        }
        if (options.emulation.timezoneId) {
          setupTasks.push(
            cdpChannel
              .sendCommand(
                "Emulation.setTimezoneOverride",
                { timezoneId: options.emulation.timezoneId },
                sessionId,
              )
              .catch(() => {}),
          );
        }
      }
      if (setupTasks.length > 0) {
        await Promise.all(setupTasks);
      }

      let authenticatorId: string | undefined;
      if (options.virtualAuthenticator) {
        const authOpts =
          typeof options.virtualAuthenticator === "object"
            ? options.virtualAuthenticator
            : undefined;
        authenticatorId = await attachVirtualAuthenticatorForSession(sessionId, authOpts).catch(
          () => undefined,
        );
      }
      return authenticatorId;
    };

    const createContextSlot = async (storageStatePath?: string): Promise<CdpContextSlot> => {
      const ctxRes = await cdpChannel.sendCommand<{ browserContextId: string }>(
        "Target.createBrowserContext",
        { disposeOnDetach: true },
        null,
      );
      const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
        "Target.createTarget",
        {
          url: "about:blank",
          browserContextId: ctxRes.browserContextId,
          width: initialWidth,
          height: initialHeight,
        },
        null,
      );
      const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: targetRes.targetId, flatten: true },
        null,
      );

      const authenticatorId = await configureSession(
        attachRes.sessionId,
        storageStatePath ?? options.storageState,
      );
      const firstTabId = `tab-${nextTabSeq++}`;
      return {
        browserContextId: ctxRes.browserContextId,
        targetId: targetRes.targetId,
        sessionId: attachRes.sessionId,
        authenticatorId,
        tabs: [
          {
            tabId: firstTabId,
            targetId: targetRes.targetId,
            sessionId: attachRes.sessionId,
            authenticatorId,
          },
        ],
      };
    };

    const disposeSlotInBackground = (slot: CdpContextSlot) => {
      downloadConfiguredContexts.delete(slot.browserContextId);
      const p = new Promise<void>((r) => setTimeout(r, 120))
        .then(() =>
          cdpChannel.sendCommand(
            "Target.disposeBrowserContext",
            { browserContextId: slot.browserContextId },
            null,
          ),
        )
        .catch(() => {})
        .finally(() => {
          const idx = backgroundDisposals.indexOf(p);
          if (idx >= 0) void backgroundDisposals.splice(idx, 1);
        });
      backgroundDisposals.push(p);
    };

    // Pre-load the assets earlier flows on `currentTopOrigin` kept using into `slot`'s HTTP cache,
    // from a throwaway background tab on that origin. The tab's fetches omit credentials, so they
    // neither send nor store cookies; the flow does not wait for them (Chromium's cache lock makes
    // a page request for an asset still in flight wait for that response instead of refetching).
    // Never throws.
    const warmSlotCache = async (slot: CdpContextSlot): Promise<void> => {
      const origin = currentTopOrigin;
      if (!warmList || !origin) return;
      const assets = warmList.get(origin);
      if (assets.length === 0) return;
      const t0 = Date.now();
      const phases: Array<[string, number]> = [];
      const mark = (n: string) => phases.push([n, Date.now() - t0]);
      let targetId: string | undefined;
      let sid: string | undefined;
      try {
        targetId = (
          await cdpChannel.sendCommand<{ targetId: string }>(
            "Target.createTarget",
            { url: "about:blank", background: true, browserContextId: slot.browserContextId },
            null,
            5_000,
          )
        ).targetId;
        sid = (
          await cdpChannel.sendCommand<{ sessionId: string }>(
            "Target.attachToTarget",
            { targetId, flatten: true },
            null,
            5_000,
          )
        ).sessionId;
        mark("target");
        const { html, identity } = buildWarmDocument(assets);
        warmSessions.set(sid, html);
        await Promise.all([
          cdpChannel.sendCommand(
            "Fetch.enable",
            {
              patterns: [
                { urlPattern: `${origin}${WARM_DOCUMENT_PATH}*`, requestStage: "Request" },
              ],
            },
            sid,
            5_000,
          ),
          // Uncompressed is cheaper for the server; only when no asset varies on encoding, so the
          // entry still answers the page's own `Accept-Encoding: br, gzip` request.
          identity
            ? cdpChannel
                .sendCommand("Network.enable", {}, sid, 5_000)
                .then(() =>
                  cdpChannel.sendCommand(
                    "Network.setExtraHTTPHeaders",
                    { headers: { "Accept-Encoding": "identity" } },
                    sid,
                    5_000,
                  ),
                )
                .catch(() => {})
            : undefined,
        ]);
        await cdpChannel.sendCommand(
          "Page.navigate",
          { url: `${origin}${WARM_DOCUMENT_PATH}` },
          sid,
          5_000,
        );
        mark("navigated");
        const deadline = t0 + 15_000;
        const warmAwaitExpr = `(async () => {
          if (!window.__spanaWarmDone && document.readyState === "loading") {
            await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
          }
          return window.__spanaWarmDone ? await window.__spanaWarmDone : null;
        })()`;
        while (Date.now() < deadline) {
          const res = await cdpChannel
            .sendCommand<{ result?: { value?: unknown } }>(
              "Runtime.evaluate",
              { expression: warmAwaitExpr, awaitPromise: true, returnByValue: true },
              sid,
              Math.max(100, deadline - Date.now()),
            )
            .catch(() => null);
          if (typeof res?.result?.value === "number") {
            mark("fetched");
            warmStats.warmed++;
            warmStats.assets += res.result.value;
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
      } catch {
        // best effort: the flow just starts with a colder cache
      } finally {
        if (sid) warmSessions.delete(sid);
        if (targetId) {
          await cdpChannel
            .sendCommand("Target.closeTarget", { targetId }, null, 5_000)
            .catch(() => {});
        }
        warmStats.totalMs += Date.now() - t0;
        mark("done");
        if (process.env["SPANA_DEBUG_CACHE_WARM"] === "1") {
          console.error(`[spana] warm ${assets.length}: ${JSON.stringify(phases)}`);
        }
      }
    };

    const schedulePrefetch = () => {
      if (
        !useContexts ||
        !effectiveFreshContextPerFlow ||
        contextIsolation === "hot-cache" ||
        prefetchedSlotPromise
      ) {
        return;
      }
      prefetchedSlotPromise = createContextSlot(options.storageState).then((slot) => {
        const warm = warmSlotCache(slot).finally(() => warmsInFlight.delete(warm));
        warmsInFlight.add(warm);
        return slot;
      });
      prefetchedSlotPromise.catch(() => {
        prefetchedSlotPromise = undefined;
      });
    };

    // Track Web Worker / Service Worker sessions so worker logs & WASM traps are captured cleanly
    const workerSessions = new Map<string, string>();

    /**
     * The flow-scoped emulation the flow changed (permissions, geolocation, viewport/touch,
     * locale, user agent, media, timezone, network conditions), back to the run's defaults. Used
     * by every beginFlow path that keeps the page: hot-cache, and the default reused context
     * (0.30.1: that path reset none of it, so a flow that ended offline left the next one offline).
     */
    const pushEmulationResets = (resetOps: Array<Promise<unknown>>) => {
      if (permissionsMutated) {
        permissionsMutated = false;
        grantedPermissions.clear();
        resetOps.push(
          cdpChannel
            .sendCommand(
              "Browser.resetPermissions",
              { browserContextId: activeSlot?.browserContextId },
              null,
            )
            .catch(() => {}),
        );
      }
      if (geolocationMutated) {
        geolocationMutated = false;
        resetOps.push(
          cdpChannel.sendCommand("Emulation.clearGeolocationOverride", {}).catch(() => {}),
        );
      }
      if (hasDeviceMetricsDirty || hasTouchEmulationDirty) {
        const needsTouchReset = hasTouchEmulationDirty;
        hasDeviceMetricsDirty = false;
        hasTouchEmulationDirty = false;
        width = initialWidth;
        height = initialHeight;
        currentDeviceScaleFactor = initialDeviceScaleFactor;
        currentMobile = initialMobile;
        currentHasTouch = initialHasTouch;
        if (needsTouchReset) {
          resetOps.push(
            (async () => {
              await cdpChannel
                .sendCommand("Emulation.clearDeviceMetricsOverride", {})
                .catch(() => {});
              await cdpChannel
                .sendCommand("Emulation.setTouchEmulationEnabled", {
                  enabled: initialHasTouch,
                  ...whenObj(initialHasTouch, { maxTouchPoints: 5 }),
                })
                .catch(() => {});
              if (!initialHasTouch && !initialMobile) {
                await cdpChannel
                  .sendCommand("Emulation.setEmitTouchEventsForMouse", {
                    enabled: false,
                    configuration: "desktop",
                  })
                  .catch(() => {});
              }
              await cdpChannel
                .sendCommand("Emulation.setDeviceMetricsOverride", {
                  width: initialWidth,
                  height: initialHeight,
                  deviceScaleFactor: initialDeviceScaleFactor,
                  mobile: initialMobile,
                })
                .catch(() => {});
            })(),
          );
        } else {
          resetOps.push(
            cdpChannel
              .sendCommand("Emulation.setDeviceMetricsOverride", {
                width: initialWidth,
                height: initialHeight,
                deviceScaleFactor: initialDeviceScaleFactor,
                mobile: initialMobile,
              })
              .catch(() => {}),
          );
        }
      }
      if (hasLocaleDirty) {
        hasLocaleDirty = false;
        activeLocale = options.emulation?.locale;
        const defaultLocale = options.emulation?.locale ?? "";
        resetOps.push(
          cdpChannel
            .sendCommand("Emulation.setLocaleOverride", { locale: defaultLocale })
            .catch(() => {}),
        );
      }
      if (hasUserAgentDirty) {
        hasUserAgentDirty = false;
        activeUserAgent = options.emulation?.userAgent;
        const defaultLocale = options.emulation?.locale ?? "";
        resetOps.push(
          cdpChannel
            .sendCommand("Emulation.setUserAgentOverride", {
              userAgent:
                options.emulation?.userAgent ||
                defaultCleanUserAgent ||
                cachedUserAgent ||
                "Mozilla/5.0",
              acceptLanguage: buildAcceptLanguage(defaultLocale) ?? "",
            })
            .catch(() => {}),
        );
      }
      if (hasEmulatedMediaDirty) {
        hasEmulatedMediaDirty = false;
        resetOps.push(
          cdpChannel
            .sendCommand("Emulation.setEmulatedMedia", {
              media: "",
              features: [
                {
                  name: "prefers-color-scheme",
                  value:
                    options.emulation?.colorScheme &&
                    options.emulation.colorScheme !== "no-preference"
                      ? options.emulation.colorScheme
                      : "",
                },
                {
                  name: "prefers-reduced-motion",
                  value:
                    options.emulation?.reducedMotion &&
                    options.emulation.reducedMotion !== "no-preference"
                      ? options.emulation.reducedMotion
                      : "",
                },
              ],
            })
            .catch(() => {}),
        );
      }
      if (hasTimezoneDirty) {
        hasTimezoneDirty = false;
        resetOps.push(
          cdpChannel
            .sendCommand("Emulation.setTimezoneOverride", {
              timezoneId: options.emulation?.timezoneId ?? "",
            })
            .catch(() => {}),
        );
      }
      if (hasNetworkConditionsDirty) {
        hasNetworkConditionsDirty = false;
        // The page and any worker still attached (a service worker outlives its page).
        for (const sid of [undefined, ...workerSessions.keys()]) {
          resetOps.push(
            cdpChannel
              .sendCommand(
                "Network.emulateNetworkConditions",
                {
                  offline: false,
                  latency: 0,
                  downloadThroughput: -1,
                  uploadThroughput: -1,
                },
                sid,
              )
              .catch(() => {}),
          );
        }
      }
    };

    const wasmTraps: WasmTrap[] = [];
    const handlingPopupTargets = new Set<string>();

    const setupPopupSession = async (
      targetId: string,
      childSid: string,
      waitingForDebugger: boolean,
    ) => {
      if (!activeSlot) {
        if (waitingForDebugger) {
          await cdpChannel
            .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
            .catch(() => {});
        }
        return;
      }
      const newTabId = `tab-${nextTabSeq++}`;
      if (!activeSlot.tabs.some((t) => t.targetId === targetId)) {
        activeSlot.tabs.push({ tabId: newTabId, targetId, sessionId: childSid });
      }
      const popupUa = activeUserAgent || options.emulation?.userAgent || defaultCleanUserAgent;
      const popupAcceptLang = buildAcceptLanguage(activeLocale || options.emulation?.locale);
      const setupCalls: Array<Promise<unknown>> = [
        // Enable Network FIRST unconditionally so fast popup fetch/XHR bodies are buffered before requestWillBeSent
        cdpChannel
          .sendCommand("Network.enable", {}, childSid)
          .catch(() => {})
          .finally(() => markPopupNetworkReady(targetId)),
        cdpChannel.sendCommand("Page.enable", {}, childSid).catch(() => {}),
        cdpChannel.sendCommand("Runtime.enable", {}, childSid).catch(() => {}),
        cdpChannel
          .sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }, childSid)
          .catch(() => {}),
        ...whenItemsLazy(popupUa, () => [
          cdpChannel
            .sendCommand(
              "Emulation.setUserAgentOverride",
              {
                userAgent: popupUa,
                ...ifTruthy(popupAcceptLang, (v) => ({ acceptLanguage: v })),
              },
              childSid,
            )
            .catch(() => {}),
        ]),
      ];
      if (currentNetworkConditions) {
        setupCalls.push(applyNetworkConditionsToSession(childSid, currentNetworkConditions));
      }
      if (routeRules.length > 0 || activeHttpCredentials) {
        fetchEnabledSessions.add(childSid);
        setupCalls.push(
          cdpChannel
            .sendCommand("Fetch.enable", buildFetchEnableParams(), childSid)
            .catch(() => {}),
        );
      }
      if (useInjectedRuntime) {
        setupCalls.push(
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: SPANA_INJECTED_RUNTIME_SCRIPT },
              childSid,
            )
            .catch(() => {}),
        );
      }
      if (readyInitScript) {
        setupCalls.push(
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: readyInitScript },
              childSid,
            )
            .catch(() => {}),
        );
      }
      for (const scriptSource of flowInitScripts) {
        setupCalls.push(
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: scriptSource },
              childSid,
            )
            .then((res) => recordScriptId(flowInitScriptIds, childSid, res))
            .catch(() => {}),
        );
      }
      if (clockInitScript) {
        setupCalls.push(
          cdpChannel
            .sendCommand(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: clockInitScript },
              childSid,
            )
            .then((res) => recordScriptId(clockInitScriptIds, childSid, res))
            .catch(() => {}),
        );
      }
      for (const fnName of flowExposedFunctions.keys()) {
        setupCalls.push(installExposeFunctionOnSession(childSid, fnName).catch(() => {}));
      }
      await Promise.all(setupCalls);
      if (waitingForDebugger) {
        await cdpChannel
          .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
          .catch(() => {});
      }
      if (popupWaiters.length > 0) {
        const waiter = popupWaiters.shift();
        if (waiter) waiter.resolve(newTabId);
      }
    };

    // A popup reached through the targetCreated fallback below gets its Network.enable on the
    // fallback's own (unpaused) session. The browser-level auto-attach pauses the same popup at
    // birth; it is resumed only once that Network.enable is in, so the popup's first requests are
    // tracked and their bodies buffered (#11e: "No resource with given identifier found").
    const popupNetworkReady = new Map<string, { promise: Promise<void>; resolve: () => void }>();
    const markPopupNetworkReady = (targetId: string) => {
      popupNetworkReady.get(targetId)?.resolve();
    };

    // Fallback popup discovery if Target.setAutoAttach did not pause/attach the popup first
    cdpChannel.onEvent("Target.targetCreated", (params) => {
      const targetInfo = params.targetInfo;
      if (
        targetInfo?.type !== "page" ||
        !targetInfo.targetId ||
        !targetInfo.openerId ||
        !activeSlot ||
        targetInfo.browserContextId !== activeSlot.browserContextId
      ) {
        return;
      }
      const targetId = targetInfo.targetId;
      if (
        handlingPopupTargets.has(targetId) ||
        activeSlot.tabs.some((t) => t.targetId === targetId)
      ) {
        return;
      }
      handlingPopupTargets.add(targetId);
      let resolveReady = () => {};
      const ready = new Promise<void>((r) => {
        resolveReady = r;
      });
      popupNetworkReady.set(targetId, { promise: ready, resolve: resolveReady });
      // Never hold a paused popup for long, whatever happens to the fallback attach.
      const readyTimer = setTimeout(() => resolveReady(), 2_000);
      (readyTimer as { unref?: () => void }).unref?.();
      void (async () => {
        try {
          const attachRes = await cdpChannel.sendCommand<{ sessionId?: string }>(
            "Target.attachToTarget",
            { targetId, flatten: true },
            null,
          );
          const childSid = attachRes.sessionId;
          if (!childSid) return;
          await setupPopupSession(targetId, childSid, false);
        } catch {
          // ignore popup attach errors if popup closed immediately
        } finally {
          resolveReady();
          clearTimeout(readyTimer);
          popupNetworkReady.delete(targetId);
        }
      })();
    });

    // Auto-track popup pages (paused at birth so Network.enable & init scripts never race),
    // cross-origin iframe (OOPIF) child targets, and Web Workers.
    // IMPORTANT: Never call Target.detachFromTarget on foreign contexts' pages — detaching
    // triggers Chromium's WebAuthnHandler::Disable() and wipes the foreign context's passkey (2.14, 1.26).
    cdpChannel.onEvent("Target.attachedToTarget", (params, parentSessionId) => {
      const targetInfo = params.targetInfo;
      const childSid = params.sessionId;
      const waiting = Boolean(params.waitingForDebugger);
      if (targetInfo?.type === "page" && typeof childSid === "string") {
        const targetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : "";
        const isOurPopup = Boolean(
          targetId &&
          targetInfo.openerId &&
          activeSlot &&
          targetInfo.browserContextId === activeSlot.browserContextId,
        );
        if (isOurPopup && !handlingPopupTargets.has(targetId)) {
          handlingPopupTargets.add(targetId);
          void setupPopupSession(targetId, childSid, waiting).catch(ignoreBestEffortFailure);
          return;
        }
        const networkReady = popupNetworkReady.get(targetId);
        if (waiting && networkReady) {
          void networkReady.promise.then(() =>
            cdpChannel
              .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
              .catch(ignoreBestEffortFailure),
          );
          return;
        }
        if (waiting) {
          void cdpChannel
            .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
            .catch(ignoreBestEffortFailure);
        }
        return;
      }
      if (
        (targetInfo?.type === "worker" || targetInfo?.type === "service_worker") &&
        typeof childSid === "string"
      ) {
        workerSessions.set(childSid, typeof targetInfo.url === "string" ? targetInfo.url : "");
        void (async () => {
          // A worker of an offline / throttled page is offline / throttled too, like Playwright's
          // context.setOffline (0.30.1): its own fetches do not go through the page's emulation.
          const conditions = currentNetworkConditions;
          await Promise.all([
            cdpChannel.sendCommand("Runtime.enable", {}, childSid).catch(() => {}),
            conditions ? applyNetworkConditionsToSession(childSid, conditions) : undefined,
          ]);
          await cdpChannel.evaluateOnSession(childSid, SPANA_WASM_HOOK_SCRIPT).catch(() => {});
          if (waiting) {
            await cdpChannel
              .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
              .catch(() => {});
          }
        })();
        return;
      }
      if (targetInfo?.type === "iframe" && typeof childSid === "string") {
        const frameTargetId =
          typeof targetInfo.targetId === "string" ? targetInfo.targetId : undefined;
        cdpChannel.addChildSession(childSid, {
          targetId: frameTargetId,
          url: typeof targetInfo.url === "string" ? targetInfo.url : undefined,
        });
        if (typeof targetInfo.url === "string") {
          try {
            const parsed = new URL(targetInfo.url);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
              observedOrigins.add(parsed.origin);
            }
          } catch {
            // ignore
          }
        }
        void (async () => {
          const initTasks: Promise<unknown>[] = [
            cdpChannel.sendCommand("Runtime.enable", {}, childSid).catch(() => {}),
          ];
          if (frameTargetId) {
            initTasks.push(
              cdpChannel
                .sendCommand<{ storageKey?: string }>(
                  "Storage.getStorageKeyForFrame",
                  { frameId: frameTargetId },
                  childSid,
                )
                .then((res) => {
                  const sk = res.storageKey;
                  if (sk) observedStorageKeys.add(sk);
                })
                .catch(() => {}),
            );
          }
          if (useInjectedRuntime) {
            initTasks.push(
              cdpChannel
                .sendCommand(
                  "Page.addScriptToEvaluateOnNewDocument",
                  { source: SPANA_INJECTED_RUNTIME_SCRIPT },
                  childSid,
                )
                .catch(() => {}),
            );
          }
          await Promise.all(initTasks);
          const postTasks: Promise<unknown>[] = [cdpChannel.reapplyDeviceMetrics(parentSessionId)];
          if (waiting) {
            postTasks.unshift(
              cdpChannel
                .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
                .catch(() => {}),
            );
          }
          await Promise.all(postTasks);
        })();
      } else if (waiting && typeof childSid === "string") {
        void cdpChannel
          .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
          .catch(ignoreBestEffortFailure);
      }
    });

    cdpChannel.onEvent("Target.targetInfoChanged", (params) => {
      const targetInfo = params.targetInfo;
      if (!targetInfo?.targetId || typeof targetInfo.url !== "string") return;
      cdpChannel.updateChildSessionByTargetId(targetInfo.targetId, {
        url: targetInfo.url,
      });
      try {
        const parsed = new URL(targetInfo.url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          observedOrigins.add(parsed.origin);
        }
      } catch {
        // ignore non-http(s) URLs
      }
    });

    cdpChannel.onEvent("Target.detachedFromTarget", (params) => {
      if (typeof params.sessionId === "string") {
        workerSessions.delete(params.sessionId);
        cdpChannel.removeChildSession(params.sessionId);
        fetchEnabledSessions.delete(params.sessionId);
        if (activeSlot) {
          const wasActive = activeSlot.sessionId === params.sessionId;
          activeSlot.tabs = activeSlot.tabs.filter((t) => t.sessionId !== params.sessionId);
          if (wasActive && activeSlot.tabs.length > 0) {
            const fallback = activeSlot.tabs[0];
            if (!fallback) return;
            activateSlotTab(activeSlot, fallback);
          } else if (wasActive) {
            slotNeedsHealthCheck = true;
          }
        }
      }
    });
    cdpChannel.onEvent("Target.targetDestroyed", (params) => {
      if (
        activeSlot &&
        typeof params.targetId === "string" &&
        params.targetId === activeSlot.targetId
      ) {
        slotNeedsHealthCheck = true;
      }
    });
    cdpChannel.onEvent("Target.targetCrashed", (params) => {
      if (
        activeSlot &&
        typeof params.targetId === "string" &&
        params.targetId === activeSlot.targetId
      ) {
        slotNeedsHealthCheck = true;
      }
    });

    // Handle JS dialogs (alert/confirm/prompt/beforeunload) via registered custom handler,
    // falling back to safe auto-handling so dialogs never freeze subsequent CDP commands.
    const toDialogType = (value: unknown): BrowserDialogInfo["type"] => {
      switch (value) {
        case "confirm":
        case "prompt":
        case "beforeunload":
        case "alert":
          return value;
        default:
          return "alert";
      }
    };
    cdpChannel.onEvent("Page.javascriptDialogOpening", (params, sid) => {
      const targetSid = sid ?? null;
      const dialogType = toDialogType(params.type);
      const message = params.message ?? "";
      const defaultValue = params.defaultPrompt ?? "";
      const activeHandler = dialogHandler;
      if (!activeHandler) {
        const accept = dialogType === "beforeunload";
        void cdpChannel
          .sendCommand("Page.handleJavaScriptDialog", { accept }, targetSid)
          .catch(ignoreBestEffortFailure);
        return;
      }

      let handled = false;
      const info: BrowserDialogInfo = {
        type: dialogType,
        message,
        defaultValue,
        accept: async (promptText?: string) => {
          if (handled) return;
          handled = true;
          await cdpChannel.sendCommand(
            "Page.handleJavaScriptDialog",
            {
              accept: true,
              ...ifDefined(promptText, (v) => ({ promptText: v })),
            },
            targetSid,
          );
        },
        dismiss: async () => {
          if (handled) return;
          handled = true;
          await cdpChannel.sendCommand("Page.handleJavaScriptDialog", { accept: false }, targetSid);
        },
      };

      void Promise.resolve(activeHandler(info))
        .catch((err) => {
          console.warn("[cdp-browser] dialog handler failed:", err);
        })
        .finally(() => {
          if (!handled) {
            handled = true;
            void cdpChannel
              .sendCommand(
                "Page.handleJavaScriptDialog",
                { accept: dialogType === "beforeunload" },
                targetSid,
              )
              .catch(ignoreBestEffortFailure);
          }
        });
    });

    cdpChannel.setFrameOffsetResolver(async (child) => {
      if (!child.targetId) return { x: 0, y: 0, scaleX: 1, scaleY: 1 };
      try {
        await cdpChannel.sendCommand("DOM.enable");
        const owner = await cdpChannel.sendCommand<{ backendNodeId?: number; nodeId?: number }>(
          "DOM.getFrameOwner",
          {
            frameId: child.targetId,
          },
        );
        const boxParams = owner.backendNodeId
          ? { backendNodeId: owner.backendNodeId }
          : { nodeId: owner.nodeId };
        // Prefer Runtime.callFunctionOn so CSS transform: scale(...) + border offsets are computed accurately
        const resolved = await cdpChannel
          .sendCommand<{ object?: { objectId?: string } }>("DOM.resolveNode", boxParams)
          .catch(() => null);
        if (resolved?.object?.objectId) {
          const objectId = resolved.object.objectId;
          try {
            const callRes = await cdpChannel.sendCommand<{
              result?: { value?: { x: number; y: number; scaleX: number; scaleY: number } };
            }>("Runtime.callFunctionOn", {
              objectId,
              functionDeclaration: `function() {
                var r = this.getBoundingClientRect();
                var win = (this.ownerDocument && this.ownerDocument.defaultView) || window;
                var cs = win && win.getComputedStyle ? win.getComputedStyle(this) : null;
                var bLeft = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0;
                var bTop = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0;
                var bRight = cs ? (parseFloat(cs.borderRightWidth) || 0) : 0;
                var bBottom = cs ? (parseFloat(cs.borderBottomWidth) || 0) : 0;
                var layoutW = this.offsetWidth || (this.clientWidth + bLeft + bRight);
                var layoutH = this.offsetHeight || (this.clientHeight + bTop + bBottom);
                var sx = layoutW > 0 ? (r.width / layoutW) : 1;
                var sy = layoutH > 0 ? (r.height / layoutH) : 1;
                if (!isFinite(sx) || sx <= 0) sx = 1;
                if (!isFinite(sy) || sy <= 0) sy = 1;
                return { x: r.left + bLeft * sx, y: r.top + bTop * sy, scaleX: sx, scaleY: sy };
              }`,
              returnByValue: true,
            });
            if (callRes.result?.value) {
              return callRes.result.value;
            }
          } finally {
            void cdpChannel
              .sendCommand("Runtime.releaseObject", { objectId })
              .catch(ignoreBestEffortFailure);
          }
        }
        const box = await cdpChannel.sendCommand<{
          model?: { content?: number[]; border?: number[] };
        }>("DOM.getBoxModel", boxParams);
        const quad = box.model?.content ?? box.model?.border;
        if (Array.isArray(quad) && quad.length >= 2) {
          return { x: quad[0] ?? 0, y: quad[1] ?? 0, scaleX: 1, scaleY: 1 };
        }
      } catch {
        // Cross-origin frame owner unavailable — default to (0, 0)
      }
      return { x: 0, y: 0, scaleX: 1, scaleY: 1 };
    });

    // Capture console logs, JS errors, worker WASM traps, and Fetch interception over the single raw WS
    cdpChannel.onEvent("Runtime.consoleAPICalled", (params, sid) => {
      const isWorker = typeof sid === "string" && workerSessions.has(sid);
      if (!isWorker && activeSlot && sid && sid !== activeSlot.sessionId) return;
      const args = Array.isArray(params.args)
        ? params.args.map((a) => String(a.value ?? a.description ?? "")).join(" ")
        : "";
      consoleLogs.push({
        type: params.type ?? "log",
        text: isWorker ? `[worker] ${args}` : args,
      });
    });

    cdpChannel.onEvent("Runtime.exceptionThrown", (params, sid) => {
      const isWorker = typeof sid === "string" && workerSessions.has(sid);
      if (!isWorker && activeSlot && sid && sid !== activeSlot.sessionId) return;
      const detail = params.exceptionDetails;
      const name = detail?.exception?.className ?? "Error";
      const message = detail?.exception?.description ?? detail?.text ?? "Uncaught exception";
      jsErrors.push({
        name,
        message: isWorker ? `[worker] ${message}` : message,
      });
      if (isWasmTrapError({ name, message })) {
        wasmTraps.push({
          name,
          message,
          source: isWorker ? "worker" : "main",
          ...ifDefined(isWorker ? workerSessions.get(sid) : undefined, (workerUrl) => ({
            workerUrl,
          })),
          timestamp: Date.now(),
        });
      }
    });

    // Track committed navigation URLs so waitForURL catches rapid redirects (2.13)
    const recordNavUrl = (url: unknown, sid?: string) => {
      if (activeSlot && sid && sid !== activeSlot.sessionId) return;
      if (typeof url === "string" && url.length > 0) {
        navigationUrls.push(url);
        if (navigationUrls.length > 50) navigationUrls.shift();
      }
    };
    cdpChannel.onEvent("Page.frameNavigated", (params, sid) => {
      if (!params.frame?.parentId) {
        if (warmList && activeSlot && sid === activeSlot.sessionId) {
          try {
            const u = new URL(params.frame?.url ?? "");
            if (u.protocol === "http:" || u.protocol === "https:") currentTopOrigin = u.origin;
          } catch {
            // about:blank and friends
          }
        }
        if (
          (!activeSlot || !sid || sid === activeSlot.sessionId) &&
          typeof params.frame?.id === "string"
        ) {
          mainFrameId = params.frame.id;
        }
        recordNavUrl(params.frame?.url, sid);
      } else {
        hasSubframeNavigation = true;
        if (typeof params.frame?.url === "string") {
          try {
            const parsed = new URL(params.frame.url);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
              observedOrigins.add(parsed.origin);
            }
          } catch {
            // ignore non-http(s) subframe URLs
          }
        }
      }
    });
    cdpChannel.onEvent("Page.navigatedWithinDocument", (params, sid) => {
      recordNavUrl(params.url, sid);
    });
    // Capture main-document HTTP navigation status (200, 404, 500, etc.) for app.lastNavigationStatus()
    if (warmList) {
      const onActiveSlot = (sid?: string) =>
        Boolean(
          activeSlot &&
          sid &&
          (sid === activeSlot.sessionId || activeSlot.tabs.some((t) => t.sessionId === sid)),
        );
      cdpChannel.onEvent("Network.requestWillBeSent", (params, sid) => {
        if (!onActiveSlot(sid) || !currentTopOrigin) return;
        const req = params.request;
        const type = params.type;
        if (
          !req?.url ||
          typeof params.requestId !== "string" ||
          (type !== "Script" && type !== "Stylesheet" && type !== "Font" && type !== "Image")
        ) {
          return;
        }
        const ok = isCacheableRequest({
          method: req.method ?? "GET",
          url: req.url,
          resourceType: typeof type === "string" ? type : undefined,
          headers: lowerHeaders(isRecord(req.headers) ? req.headers : undefined),
        });
        if (!ok) return;
        if (warmCandidates.size > 2_000) warmCandidates.clear();
        warmCandidates.set(params.requestId, { url: req.url, type });
      });
      // Decided at loadingFinished: Chromium reports Set-Cookie only in ...ExtraInfo, which can
      // come after responseReceived.
      cdpChannel.onEvent("Network.responseReceived", (params, sid) => {
        const reqId = params.requestId;
        if (!reqId) return;
        const cand = warmCandidates.get(reqId);
        if (!cand) return;
        if (!onActiveSlot(sid)) {
          warmCandidates.delete(reqId);
          return;
        }
        const res = params.response ?? {};
        const headers = lowerHeaders(isRecord(res.headers) ? res.headers : undefined);
        cand.lifetime = cacheableLifetimeMs({ status: Number(res.status), headers, url: cand.url });
        cand.varies = Boolean(headers["vary"]);
        cand.origin = currentTopOrigin;
      });
      cdpChannel.onEvent("Network.responseReceivedExtraInfo", (params) => {
        const cand = params.requestId ? warmCandidates.get(params.requestId) : undefined;
        if (!cand) return;
        const headers = lowerHeaders(isRecord(params.headers) ? params.headers : undefined);
        if (headers["set-cookie"] !== undefined) cand.setsCookie = true;
      });
      cdpChannel.onEvent("Network.loadingFinished", (params) => {
        const reqId = params.requestId;
        if (!reqId) return;
        const cand = warmCandidates.get(reqId);
        if (!cand) return;
        warmCandidates.delete(reqId);
        if (cand.setsCookie) neverWarm.add(cand.url);
        if (neverWarm.has(cand.url) || !cand.origin || !((cand.lifetime ?? 0) >= 60_000)) {
          warmList.remove(cand.url);
          return;
        }
        warmList.add(cand.origin, cand.url, cand.type, Boolean(cand.varies));
      });
      cdpChannel.onEvent("Network.loadingFailed", (params) => {
        if (params.requestId) warmCandidates.delete(params.requestId);
      });
      // The warm-up tab's own document never reaches the server.
      cdpChannel.onEvent("Fetch.requestPaused", (params, sid) => {
        const html = sid ? warmSessions.get(sid) : undefined;
        if (html === undefined || typeof params.requestId !== "string") return;
        void cdpChannel
          .sendCommand(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [
                { name: "Content-Type", value: "text/html; charset=utf-8" },
                { name: "Cache-Control", value: "no-store" },
              ],
              body: Buffer.from(html, "utf8").toString("base64"),
            },
            sid,
          )
          .catch(ignoreBestEffortFailure);
      });
    }

    cdpChannel.onEvent("Network.responseReceived", (params, sid) => {
      if (activeSlot && sid && sid !== activeSlot.sessionId) return;
      if (params.type !== "Document") return;
      if (mainFrameId && params.frameId && params.frameId !== mainFrameId) return;
      const status = params.response?.status;
      if (typeof status === "number" && Number.isFinite(status)) {
        lastNavigationStatus = status;
      }
    });

    // Dispatch exposed Node bindings called from browser code (3.6)
    cdpChannel.onEvent("Runtime.bindingCalled", (params, sid) => {
      const payloadRaw = params.payload;
      if (typeof payloadRaw !== "string") return;
      let parsed: { id?: string; name?: string; args?: unknown[] };
      try {
        parsed = JSON.parse(payloadRaw);
      } catch {
        return;
      }
      if (!parsed.id || !parsed.name) return;
      const fn = flowExposedFunctions.get(parsed.name);
      if (!fn) return;
      void (async () => {
        try {
          const val = await fn(...optionalItems(parsed.args));
          const serialized = val === undefined ? "undefined" : JSON.stringify(val);
          await cdpChannel.evaluateOnSession(
            sid ?? activeSlot?.sessionId ?? null,
            `(() => { const p = window.__spanaBindPending?.[${JSON.stringify(parsed.id)}]; if (p) { delete window.__spanaBindPending[${JSON.stringify(parsed.id)}]; p.resolve(${serialized}); } })()`,
          );
        } catch (err) {
          const errMsg = Predicate.isError(err) ? err.message : String(err);
          await cdpChannel
            .evaluateOnSession(
              sid ?? activeSlot?.sessionId ?? null,
              `(() => { const p = window.__spanaBindPending?.[${JSON.stringify(parsed.id)}]; if (p) { delete window.__spanaBindPending[${JSON.stringify(parsed.id)}]; p.reject(new Error(${JSON.stringify(errMsg)})); } })()`,
            )
            .catch(() => {});
        }
      })();
    });

    // Broadcast outgoing requests to app.onRequest / app.waitForRequest listeners (3.8, 3.25)
    // and track visited origins (including iframe/fetch origins) for hot-cache storage reset (1.24).
    cdpChannel.onEvent("Network.requestWillBeSent", (params, sid) => {
      if (
        activeSlot &&
        sid &&
        !activeSlot.tabs.some((t) => t.sessionId === sid) &&
        sid !== activeSlot.sessionId
      ) {
        return;
      }
      const req = params.request;
      if (!req?.url) return;
      try {
        const parsed = new URL(req.url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          observedOrigins.add(parsed.origin);
        }
      } catch {
        // ignore non-URL requests
      }
      if (requestListeners.size === 0) return;
      const rawHeaders = isRecord(req.headers) ? req.headers : {};
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        headers[k.toLowerCase()] = String(v);
      }
      const postDataStr = typeof req.postData === "string" ? req.postData : null;
      const info: BrowserRequestInfo = {
        url: req.url,
        method: req.method ?? "GET",
        headers,
        resourceType: typeof params.type === "string" ? params.type.toLowerCase() : undefined,
        postData: () => postDataStr,
        postDataJSON: () => {
          if (!postDataStr) return null;
          try {
            return JSON.parse(postDataStr);
          } catch {
            return null;
          }
        },
      };
      for (const listener of requestListeners) {
        try {
          listener(info);
        } catch {
          // ignore listener errors
        }
      }
    });

    // HAR (artifacts.har / app.getHAR) from Network events; requests of this driver's tabs and frames only.
    const har = new CdpHarRecorder();
    if (options.recordHar) {
      const harPage = (sid: string | undefined): string | undefined => {
        if (!activeSlot || !sid) return activeSlot?.tabs[0]?.tabId ?? "page_1";
        if (sid === activeSlot.sessionId) return activeSlot.tabs[0]?.tabId ?? "page_1";
        const tab = activeSlot.tabs.find((t) => t.sessionId === sid);
        if (tab) return tab.tabId;
        return cdpChannel.getChildSessions().some((c) => c.sessionId === sid)
          ? (activeSlot.tabs[0]?.tabId ?? "page_1")
          : undefined;
      };
      const key = (sid: string | undefined, reqId: string) => `${sid ?? ""}:${reqId}`;
      const on = (
        event: string,
        fn: (k: string, p: Record<string, unknown>, sid: string | undefined) => void,
      ) =>
        cdpChannel.onEvent(event, (p, sid) => {
          const reqId = p["requestId"];
          if (typeof reqId === "string" && reqId.length > 0) fn(key(sid, reqId), p, sid);
        });
      on("Network.requestWillBeSent", (k, p, sid) => {
        const page = harPage(sid);
        if (page) har.onRequestWillBeSent(k, page, p);
      });
      on("Network.requestWillBeSentExtraInfo", (k, p) => har.onRequestExtraInfo(k, p));
      on("Network.responseReceived", (k, p) => har.onResponseReceived(k, p));
      on("Network.responseReceivedExtraInfo", (k, p) => har.onResponseExtraInfo(k, p));
      on("Network.loadingFinished", (k, p) => har.onLoadingFinished(k, p));
      on("Network.loadingFailed", (k, p) => har.onLoadingFailed(k, p));
    }

    cdpChannel.onEvent("Fetch.authRequired", (params, sid) => {
      if (!activeHttpCredentials) return;
      const sessionKey = sid ?? null;
      if (!fetchEnabledSessions.has(sessionKey)) return;
      const reqId = params.requestId;
      if (!reqId) return;
      if (authAttemptedRequestIds.has(reqId)) {
        authAttemptedRequestIds.delete(reqId);
        void cdpChannel
          .sendCommand(
            "Fetch.continueWithAuth",
            {
              requestId: reqId,
              authChallengeResponse: { response: "CancelAuth" },
            },
            sessionKey,
          )
          .catch(ignoreBestEffortFailure);
        return;
      }
      authAttemptedRequestIds.add(reqId);
      if (authAttemptedRequestIds.size > 200) {
        const oldest = authAttemptedRequestIds.values().next().value;
        if (oldest !== undefined) authAttemptedRequestIds.delete(oldest);
      }
      void cdpChannel
        .sendCommand(
          "Fetch.continueWithAuth",
          {
            requestId: reqId,
            authChallengeResponse: {
              response: "ProvideCredentials",
              username: activeHttpCredentials.username,
              password: activeHttpCredentials.password,
            },
          },
          sessionKey,
        )
        .catch(ignoreBestEffortFailure);
    });

    cdpChannel.onEvent("Fetch.requestPaused", (params, sid) => {
      // Only handle Fetch.requestPaused on sessions where Spana itself enabled Fetch interception;
      // otherwise leave pauses alone for user `app.cdp().send("Fetch.enable", ...)` handlers! (2.17)
      const sessionKey = sid ?? null;
      if (!fetchEnabledSessions.has(sessionKey)) return;
      const reqId = params.requestId;
      const reqObj = params.request ?? {};
      const url = reqObj.url ?? "";
      if (!reqId) return;
      // A response-stage pause belongs to a route.fetch() that waits for it.
      if (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) {
        const waiter = responseWaiters.get(reqId);
        if (waiter) {
          responseWaiters.delete(reqId);
          waiter(params);
        } else {
          void cdpChannel
            .sendCommand("Fetch.continueResponse", { requestId: reqId }, sessionKey)
            .catch(ignoreBestEffortFailure);
        }
        return;
      }

      // Match routes newest-first (LIFO, matching Playwright semantics) so `route.fallback()` can chain cleanly.
      const matchingRules: CdpRouteRule[] = [];
      for (let ri = routeRules.length - 1; ri >= 0; ri--) {
        const candidate = routeRules[ri];
        if (!candidate) continue;
        if (matchUrl(candidate.matcher, url)) {
          matchingRules.push(candidate);
        }
      }
      if (matchingRules.length === 0) {
        void cdpChannel
          .sendCommand("Fetch.continueRequest", { requestId: reqId }, sessionKey)
          .catch(ignoreBestEffortFailure);
        return;
      }

      const fulfillWith = async (resp: BrowserMockResponse) => {
        const bodyStr = resp.json !== undefined ? JSON.stringify(resp.json) : (resp.body ?? "");
        const bodyB64 = resp.bodyBase64 ?? Buffer.from(bodyStr, "utf8").toString("base64");
        const headersObj: Record<string, string> = { ...resp.headers };
        if (
          resp.contentType &&
          !Object.keys(headersObj).some((k) => k.toLowerCase() === "content-type")
        ) {
          headersObj["content-type"] = resp.contentType;
        } else if (
          resp.json !== undefined &&
          !Object.keys(headersObj).some((k) => k.toLowerCase() === "content-type")
        ) {
          headersObj["content-type"] = "application/json";
        }
        const responseHeaders = Object.entries(headersObj).map(([name, value]) => ({
          name,
          value,
        }));
        await cdpChannel.sendCommand(
          "Fetch.fulfillRequest",
          {
            requestId: reqId,
            responseCode: resp.status ?? 200,
            responseHeaders,
            body: bodyB64,
          },
          sessionKey,
        );
      };

      let curUrl = url;
      let curMethod = reqObj.method ?? "GET";
      const rawHeaders = isRecord(reqObj.headers) ? reqObj.headers : {};
      let curHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        curHeaders[k.toLowerCase()] = String(v);
      }
      let curPostData: string | null = typeof reqObj.postData === "string" ? reqObj.postData : null;
      let hasOverrides = false;

      // Transparently answer CORS preflight OPTIONS requests on mocked/routed cross-origin fetches
      // (e.g. `file://` → `https://` POST with custom headers) so route handlers receive the real
      // request cleanly, matching Playwright `page.route()` semantics.
      if (
        curMethod.toUpperCase() === "OPTIONS" &&
        Boolean(curHeaders["access-control-request-method"]) &&
        matchingRules[0]?.kind !== "block"
      ) {
        const reqOrigin = curHeaders["origin"];
        const allowOrigin = reqOrigin && reqOrigin !== "null" ? reqOrigin : "*";
        const reqMethod =
          curHeaders["access-control-request-method"] || "GET, POST, PUT, PATCH, DELETE, OPTIONS";
        const reqHdrs = curHeaders["access-control-request-headers"] || "*";
        const preflightHeaders = [
          { name: "Access-Control-Allow-Origin", value: allowOrigin },
          {
            name: "Access-Control-Allow-Methods",
            value: `${reqMethod}, GET, POST, PUT, PATCH, DELETE, OPTIONS`,
          },
          { name: "Access-Control-Allow-Headers", value: reqHdrs },
          ...whenItems(allowOrigin !== "*", [
            { name: "Access-Control-Allow-Credentials", value: "true" },
          ]),
        ];
        void cdpChannel
          .sendCommand(
            "Fetch.fulfillRequest",
            {
              requestId: reqId,
              responseCode: 204,
              responsePhrase: "No Content",
              responseHeaders: preflightHeaders,
              body: "",
            },
            sessionKey,
          )
          .catch(ignoreBestEffortFailure);
        return;
      }

      // Set once route.fetch() got the response: continuing then passes that response on as it is.
      let atResponseStage = false;
      const continueRequest = async (
        overrides?: {
          url?: string;
          method?: string;
          headers?: Record<string, string>;
          postData?: string;
        },
        interceptResponse = false,
      ) => {
        if (atResponseStage) {
          await cdpChannel.sendCommand("Fetch.continueResponse", { requestId: reqId }, sessionKey);
          return;
        }
        const finalUrl = overrides?.url ?? (hasOverrides ? curUrl : undefined);
        const finalMethod = overrides?.method ?? (hasOverrides ? curMethod : undefined);
        const finalHeaders = overrides?.headers ?? (hasOverrides ? curHeaders : undefined);
        const finalPostData =
          overrides?.postData !== undefined
            ? overrides.postData
            : hasOverrides && curPostData !== null
              ? curPostData
              : undefined;
        await cdpChannel.sendCommand(
          "Fetch.continueRequest",
          {
            requestId: reqId,
            ...ifTruthy(finalUrl, (val) => ({ url: val })),
            ...ifTruthy(finalMethod, (val) => ({ method: val })),
            ...ifTruthy(finalHeaders, (val) => ({
              headers: Object.entries(val).map(([name, value]) => ({
                name,
                value,
              })),
            })),
            ...ifDefined(finalPostData, (val) => ({
              postData: Buffer.from(val, "utf8").toString("base64"),
            })),
            ...whenObj(interceptResponse, { interceptResponse: true }),
          },
          sessionKey,
        );
      };

      const dispatchRuleAt = async (idx: number): Promise<void> => {
        if (idx >= matchingRules.length) {
          await continueRequest().catch(() => {});
          return;
        }
        const rule = matchingRules[idx];
        if (!rule) return;
        if (rule.kind === "block") {
          await cdpChannel
            .sendCommand(
              "Fetch.failRequest",
              { requestId: reqId, errorReason: "BlockedByClient" },
              sessionKey,
            )
            .catch(() => {});
          return;
        }
        if (rule.kind === "mock") {
          await fulfillWith(rule.response ?? {}).catch(() => {});
          return;
        }
        if (rule.kind === "handler" && rule.handler) {
          const reqInfo: BrowserRequestInfo = {
            url: curUrl,
            method: curMethod,
            headers: { ...curHeaders },
            resourceType:
              typeof params.resourceType === "string"
                ? params.resourceType.toLowerCase()
                : undefined,
            postData: () => curPostData,
            postDataJSON: () => {
              if (!curPostData) return null;
              try {
                return JSON.parse(curPostData);
              } catch {
                return null;
              }
            },
          };
          let handled = false;
          let fellBack = false;
          const routeObj: BrowserRoute = {
            request: () => reqInfo,
            continue: async (overrides) => {
              if (handled) return;
              handled = true;
              await continueRequest(overrides);
            },
            fallback: async (overrides) => {
              if (handled) return;
              handled = true;
              fellBack = true;
              if (overrides) {
                hasOverrides = true;
                if (overrides.url) curUrl = overrides.url;
                if (overrides.method) curMethod = overrides.method;
                if (overrides.headers) curHeaders = { ...curHeaders, ...overrides.headers };
                if (overrides.postData !== undefined) curPostData = overrides.postData;
              }
              await dispatchRuleAt(idx + 1);
            },
            abort: async (errorCode) => {
              if (handled) return;
              handled = true;
              await cdpChannel.sendCommand(
                "Fetch.failRequest",
                { requestId: reqId, errorReason: cdpErrorReason(errorCode) },
                sessionKey,
              );
            },
            fulfill: async (response) => {
              if (handled) return;
              handled = true;
              await fulfillWith(response);
            },
            // Through the browser, as Playwright does: the request keeps the page's cookies, TLS
            // trust and proxy, and the response is read at the response stage. A later
            // route.continue() then hands that very response to the page, untouched.
            fetch: async (overrides) => {
              if (atResponseStage)
                throw new Error("route.fetch() was already called for this request");
              let timer: ReturnType<typeof setTimeout> | undefined;
              const response = new Promise<FetchPausedResponseParams>((resolve, reject) => {
                responseWaiters.set(reqId, resolve);
                timer = setTimeout(() => {
                  responseWaiters.delete(reqId);
                  reject(new Error(`route.fetch() got no response within 60 s for ${curUrl}`));
                }, 60_000);
              });
              await continueRequest(overrides, true);
              const paused = await response.finally(() => clearTimeout(timer));
              atResponseStage = true;
              if (paused.responseErrorReason !== undefined) {
                throw new Error(`route.fetch() failed: ${paused.responseErrorReason}`);
              }
              const got = await cdpChannel.sendCommand<{
                body: string;
                base64Encoded: boolean;
              }>("Fetch.getResponseBody", { requestId: reqId }, sessionKey);
              const bytes = Buffer.from(got.body, got.base64Encoded ? "base64" : "utf8");
              const outHeaders: Record<string, string> = {};
              const rawRespHeaders: unknown = paused.responseHeaders;
              if (Array.isArray(rawRespHeaders)) {
                for (const h of rawRespHeaders) {
                  if (!isRecord(h)) continue;
                  const name = asOptString(h["name"]);
                  const value = asOptString(h["value"]);
                  if (name === undefined || value === undefined) continue;
                  const key = name.toLowerCase();
                  outHeaders[key] =
                    outHeaders[key] === undefined
                      ? value
                      : `${outHeaders[key]}${key === "set-cookie" ? "\n" : ", "}${value}`;
                }
              }
              const text = bytes.toString("utf8");
              return {
                url: overrides?.url ?? curUrl,
                status: paused.responseStatusCode ?? 0,
                statusText: paused.responseStatusText ?? "",
                headers: outHeaders,
                method: overrides?.method ?? curMethod,
                body: async () => text,
                json: async () => JSON.parse(text),
                bodyBytes: async () => new Uint8Array(bytes),
              };
            },
          };
          try {
            await rule.handler(routeObj);
          } catch {
            // Fall through to continue if handler threw before resolving
          } finally {
            if (!handled && !fellBack) {
              handled = true;
              await continueRequest().catch(() => {});
            }
          }
        }
      };

      void dispatchRuleAt(0);
    });

    // Sanitize default headless `HeadlessChrome/` → `Chrome/` UA so sites using real-browser
    // UA detection / redirects / bot checks behave identically to regular Chrome unless the user
    // explicitly provided `emulation.userAgent` or `--user-agent=...`.
    if (!hasExplicitUserAgent) {
      const browserVer = yield* Effect.tryPromise({
        try: () =>
          cdpChannel.sendCommand<{ userAgent?: string }>("Browser.getVersion", {}, null, 2_000),
        catch: (error) =>
          new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
      }).pipe(
        Effect.tapError((error) =>
          Effect.logDebug(`cdp Browser.getVersion fallback: ${String(error)}`),
        ),
        Effect.orElseSucceed(() => null),
      );
      const rawUa = browserVer?.userAgent;
      if (rawUa && /HeadlessChrome\//i.test(rawUa)) {
        defaultCleanUserAgent = rawUa.replaceAll(/HeadlessChrome\//gi, "Chrome/");
        cachedUserAgent = defaultCleanUserAgent;
      }
    }

    if (useContexts) {
      yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            cdpChannel
              .sendCommand(
                "Target.setDiscoverTargets",
                {
                  discover: true,
                  filter: [{ type: "page" }, { type: "iframe" }],
                },
                null,
              )
              .catch(() => {}),
            // Auto-attach popup pages paused at birth (`waitForDebuggerOnStart: true`) on top-level
            // drivers so Network.enable, clean UA, routes, and init scripts install before byte 0.
            // Skip on ephemeral child contexts (`_markClosedOnKill`) so closing a child context's
            // WebSocket never detaches from the parent context's page (preserves WebAuthn — 2.14).
            ...whenItemsLazy(!options._markClosedOnKill, () => [
              cdpChannel
                .sendCommand(
                  "Target.setAutoAttach",
                  {
                    autoAttach: true,
                    waitForDebuggerOnStart: true,
                    flatten: true,
                    filter: [{ type: "page", exclude: false }],
                  },
                  null,
                )
                .catch(() => {}),
            ]),
          ]),
        catch: () => new DriverError({ message: "Failed to enable Target.setDiscoverTargets" }),
      }).pipe(
        Effect.tapError((error) => Effect.logDebug(error.message)),
        Effect.ignore,
      );
      activeSlot = yield* Effect.tryPromise({
        try: () => createContextSlot(options.storageState),
        catch: (e) =>
          new DriverError({
            message: `Failed to create direct CDP browser context: ${formatError(e)}`,
          }),
      });
      cdpChannel.setSessionId(activeSlot.sessionId);
      activeAuthenticatorId = activeSlot.authenticatorId;
    } else if (defaultCleanUserAgent) {
      yield* Effect.tryPromise({
        try: () =>
          cdpChannel.sendCommand(
            "Emulation.setUserAgentOverride",
            { userAgent: defaultCleanUserAgent },
            null,
          ),
        catch: (error) =>
          new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
      }).pipe(
        Effect.tapError((error) =>
          Effect.logDebug(`cdp Emulation.setUserAgentOverride fallback: ${String(error)}`),
        ),
        Effect.ignore,
      );
    }

    const resolveUrlAsync = async (rawUrl: string): Promise<string> => {
      if (
        rawUrl.startsWith("http://") ||
        rawUrl.startsWith("https://") ||
        rawUrl === "about:blank" ||
        rawUrl.startsWith("data:") ||
        rawUrl.startsWith("file:")
      ) {
        return rawUrl;
      }
      if (options.baseUrl && options.baseUrl !== "about:blank") {
        try {
          return new URL(rawUrl, options.baseUrl).toString();
        } catch {
          return `${options.baseUrl.replace(/\/$/, "")}/${rawUrl.replace(/^\//, "")}`;
        }
      }
      const cur = await cdpChannel
        .evaluate<string>(
          "typeof window !== 'undefined' && window.location ? String(window.location.href || '') : ''",
        )
        .catch(() => "");
      if (cur && (cur.startsWith("http://") || cur.startsWith("https://"))) {
        try {
          return new URL(rawUrl, new URL(cur).origin).toString();
        } catch {
          // fall through
        }
      }
      return rawUrl;
    };

    /**
     * Clicks `openerObjectId` (with a user gesture, so `input.click()` in its handler may open a
     * picker) while file choosers are intercepted, and returns the file input of the chooser it
     * opened. Throws when none opens within `timeoutMs`.
     */
    const objectIdOfFileChooserOpenedBy = async (
      openerObjectId: string,
      selector: Selector,
      timeoutMs: number,
    ): Promise<string> => {
      await cdpChannel.sendCommand("Page.enable").catch(() => {});
      await cdpChannel.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
      let off: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const opened = new Promise<number>((resolve, reject) => {
          off = cdpChannel.onEvent("Page.fileChooserOpened", (params) => {
            const backendNodeId = params.backendNodeId ?? 0;
            if (backendNodeId > 0) resolve(backendNodeId);
          });
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `uploadFile(): ${JSON.stringify(selector)} is not a file input or the label of one, has no file input inside, and opened no file chooser when clicked within ${timeoutMs}ms`,
                ),
              ),
            timeoutMs,
          );
        });
        opened.catch(handledByLaterAwait);
        await cdpChannel.sendCommand("Runtime.callFunctionOn", {
          objectId: openerObjectId,
          functionDeclaration: "function() { this.click(); }",
          userGesture: true,
          awaitPromise: false,
        });
        const backendNodeId = await opened;
        const resolved = await cdpChannel.sendCommand<{
          object?: { objectId?: string };
        }>("DOM.resolveNode", { backendNodeId });
        const inputObjectId = resolved?.object?.objectId;
        if (!inputObjectId)
          throw new Error("uploadFile(): the opened file chooser's input is gone");
        return inputObjectId;
      } finally {
        if (timer) clearTimeout(timer);
        off?.();
        await cdpChannel
          .sendCommand("Page.setInterceptFileChooserDialog", { enabled: false })
          .catch(() => {});
      }
    };

    const ensureDownloadBehaviorForActiveContext = async (): Promise<void> => {
      if (!downloadDir) {
        const dlBaseDir = process.platform === "linux" && tmpdir().length > 40 ? "/tmp" : tmpdir();
        downloadDir = mkdtempSync(join(dlBaseDir, "spana-cdp-dl-"));
      }
      const ctxId = activeSlot?.browserContextId;
      const ctxKey = ctxId ?? "__default__";
      if (downloadConfiguredContexts.has(ctxKey)) return;
      await cdpChannel.sendCommand(
        "Browser.setDownloadBehavior",
        {
          behavior: "allowAndName",
          downloadPath: downloadDir,
          eventsEnabled: true,
          ...ifTruthy(ctxId, (val) => ({ browserContextId: val })),
        },
        null,
      );
      downloadConfiguredContexts.add(ctxKey);
    };

    const warnNavigation = (message: string) => console.warn(message);
    const navigate = async (rawUrl: string) => {
      const target = await resolveUrlAsync(rawUrl);
      lastNavigationStatus = null;
      if (!useContexts) {
        await cdpChannel.sendCommand("Page.enable").catch(() => {});
        const navRes = await navigateWithStallRecovery(cdpChannel, target, {
          timeoutMs: navigationTimeoutMs,
          log: warnNavigation,
        });
        if (navRes?.frameId) mainFrameId = navRes.frameId;
        return;
      }

      const waitUntil = options.waitUntil ?? "domcontentloaded";
      const targetSid = activeSlot?.sessionId;
      if (target === "about:blank") {
        if (isAtBlank) return;
        await cdpChannel
          .sendCommand(
            "Page.navigate",
            { url: target },
            undefined,
            Math.min(4_000, navigationTimeoutMs),
          )
          .catch(() => {});
        isAtBlank = true;
        return;
      }
      isAtBlank = false;
      if (waitUntil === "commit") {
        const commitRes = await navigateWithStallRecovery(cdpChannel, target, {
          eventSessionId: targetSid,
          timeoutMs: navigationTimeoutMs,
          log: warnNavigation,
        });
        if (commitRes?.frameId) mainFrameId = commitRes.frameId;
        if (commitRes?.errorText && commitRes.errorText !== "net::ERR_ABORTED") {
          throw new Error(`Navigation to "${target}" failed: ${commitRes.errorText}`);
        }
        return;
      }

      const eventName =
        waitUntil === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired";
      let targetFrameCommitted = false;
      let expectedLoaderId: string | undefined;
      const seenLoaderIds = new Set<string>();
      const unsubNavCommit = cdpChannel.onEvent("Page.frameNavigated", (params, sid) => {
        if (targetSid && sid && sid !== targetSid) return;
        if (params.frame?.parentId) return;
        const loaderId =
          typeof params.frame?.loaderId === "string" ? params.frame.loaderId : undefined;
        if (loaderId) seenLoaderIds.add(loaderId);
        const frameUrl = typeof params.frame?.url === "string" ? params.frame.url : "";
        if (expectedLoaderId) {
          if (loaderId === expectedLoaderId || (frameUrl && frameUrl !== "about:blank")) {
            targetFrameCommitted = true;
          }
        } else if (frameUrl !== "about:blank") {
          targetFrameCommitted = true;
        }
      });
      const navStart = Date.now();
      const waiter = cdpChannel.waitForEventCancellable(
        eventName,
        navigationTimeoutMs,
        (_p, sid) => (!targetSid || !sid || sid === targetSid) && targetFrameCommitted,
      );
      waiter.promise.catch(handledByLaterAwait);
      try {
        const navRes = await navigateWithStallRecovery(cdpChannel, target, {
          eventSessionId: targetSid,
          timeoutMs: navigationTimeoutMs,
          log: warnNavigation,
        });
        if (navRes?.frameId) mainFrameId = navRes.frameId;
        if (navRes?.errorText && navRes.errorText !== "net::ERR_ABORTED") {
          throw new Error(`Navigation to "${target}" failed: ${navRes.errorText}`);
        }
        if (navRes?.loaderId) {
          expectedLoaderId = navRes.loaderId;
          if (seenLoaderIds.has(navRes.loaderId)) {
            targetFrameCommitted = true;
          }
          try {
            await waiter.promise;
          } catch (waitErr) {
            const elapsed = Date.now() - navStart;
            throw new Error(
              `Navigation to "${target}" timed out waiting for ${waitUntil} after ${elapsed}ms (navigationTimeout: ${navigationTimeoutMs}ms): ${waitErr instanceof Error ? waitErr.message : String(waitErr)}`,
              { cause: waitErr },
            );
          }
        }
      } finally {
        unsubNavCommit();
        waiter.cancel();
      }
      // Pre-warm the next fresh context AFTER navigation settles so renderer spawn
      // never contends with the active flow's page load!
      schedulePrefetch();
    };

    const ensureFetchIntercept = async () => {
      // Refresh every session where Spana enabled Fetch, not only the currently selected tab.
      // Otherwise removing a broad route can leave an already-enabled session over-intercepted.
      const sessions: Array<string | null> = Array.from(
        new Set([
          ...fetchEnabledSessions,
          ...(activeSlot
            ? [activeSlot.sessionId, ...activeSlot.tabs.map((t) => t.sessionId)]
            : [null]),
        ]),
      );
      const enableParams = buildFetchEnableParams();
      for (const sid of sessions) fetchEnabledSessions.add(sid);
      await Promise.all(
        sessions.map((sid) =>
          cdpChannel.sendCommand("Fetch.enable", enableParams, sid).catch(() => {
            fetchEnabledSessions.delete(sid);
          }),
        ),
      );
    };

    const disableAllFetchInterception = async () => {
      if (activeHttpCredentials) {
        // Keep Fetch enabled when httpCredentials is configured so authRequired keeps working across flows
        return;
      }
      if (fetchEnabledSessions.size === 0) return;
      const sessions = Array.from(fetchEnabledSessions);
      fetchEnabledSessions.clear();
      await Promise.all(
        sessions.map((sid) => cdpChannel.sendCommand("Fetch.disable", {}, sid).catch(() => {})),
      );
    };

    let coverageSession: string | null | undefined;
    const service: RawDriverService = {
      domChannel: cdpChannel,

      startJSCoverage: () =>
        Effect.tryPromise({
          try: async () => {
            const session = activeSlot?.sessionId ?? null;
            await cdpChannel.sendCommand("Profiler.enable", {}, session);
            try {
              await cdpChannel.sendCommand(
                "Profiler.startPreciseCoverage",
                { callCount: true, detailed: true },
                session,
              );
              coverageSession = session;
            } catch (error) {
              await cdpChannel.sendCommand("Profiler.disable", {}, session).catch(() => {});
              throw error;
            }
          },
          catch: (error) =>
            new DriverError({
              message: `CDP JavaScript coverage is unavailable: ${formatError(error)}`,
            }),
        }),

      stopJSCoverage: () =>
        Effect.tryPromise({
          try: async () => {
            const session = coverageSession;
            coverageSession = undefined;
            if (session === undefined) throw new Error("JavaScript coverage was not started");
            try {
              const { result } = await cdpChannel.sendCommand<{ result: Array<{ url: string }> }>(
                "Profiler.takePreciseCoverage",
                {},
                session,
              );
              return result.filter(({ url }) => url && !url.startsWith("extensions::"));
            } finally {
              await cdpChannel
                .sendCommand("Profiler.stopPreciseCoverage", {}, session)
                .catch(() => {});
              await cdpChannel.sendCommand("Profiler.disable", {}, session).catch(() => {});
            }
          },
          catch: (error) =>
            new DriverError({
              message: `CDP JavaScript coverage collection failed: ${formatError(error)}`,
            }),
        }),

      beginFlow: (_flowName) =>
        Effect.tryPromise({
          try: async () => {
            const ensureVirtualAuthenticatorForSlot = async (
              slot: CdpContextSlot,
              clearExisting: boolean,
            ) => {
              if (!options.virtualAuthenticator) {
                activeAuthenticatorId = slot.authenticatorId;
                return;
              }
              const authOpts =
                typeof options.virtualAuthenticator === "object"
                  ? options.virtualAuthenticator
                  : undefined;
              // Always ensure WebAuthn is enabled (idempotent in CDP) — 2.16
              await cdpChannel
                .sendCommand("WebAuthn.enable", { enableUI: false }, slot.sessionId)
                .catch(() => {});
              if (slot.authenticatorId) {
                if (clearExisting) {
                  try {
                    await cdpChannel.sendCommand(
                      "WebAuthn.clearCredentials",
                      { authenticatorId: slot.authenticatorId },
                      slot.sessionId,
                    );
                  } catch {
                    // Authenticator or WebAuthn domain was reset — disable first so no stray
                    // virtual authenticator can survive alongside the newly attached one.
                    await cdpChannel
                      .sendCommand("WebAuthn.disable", {}, slot.sessionId)
                      .catch(() => {});
                    slot.authenticatorId = await attachVirtualAuthenticatorForSession(
                      slot.sessionId,
                      authOpts,
                    ).catch(() => undefined);
                  }
                }
              } else {
                slot.authenticatorId = await attachVirtualAuthenticatorForSession(
                  slot.sessionId,
                  authOpts,
                ).catch(() => undefined);
              }
              setSlotAuthenticatorId(slot, slot.authenticatorId);
            };

            const ensureActiveSlotHealthy = async (): Promise<boolean> => {
              if (!activeSlot) return false;
              const checkSessionAlive = async (sid: string): Promise<boolean> => {
                try {
                  await cdpChannel.sendCommand(
                    "Runtime.evaluate",
                    { expression: "1", returnByValue: true },
                    sid,
                    2_000,
                  );
                  return true;
                } catch {
                  return false;
                }
              };
              if (activeSlot.tabs.length > 0 && (await checkSessionAlive(activeSlot.sessionId))) {
                return true;
              }
              // Try another surviving tab in the same slot first
              const survivingTabs = activeSlot.tabs.slice();
              for (const tab of survivingTabs) {
                if (
                  tab.sessionId !== activeSlot.sessionId &&
                  (await checkSessionAlive(tab.sessionId))
                ) {
                  activateSlotTab(activeSlot, tab);
                  return true;
                }
              }
              // Recreate tab-0 inside the existing browserContextId
              try {
                const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
                  "Target.createTarget",
                  {
                    url: "about:blank",
                    browserContextId: activeSlot.browserContextId,
                    width: initialWidth,
                    height: initialHeight,
                  },
                  null,
                );
                const existing = activeSlot.tabs.find((t) => t.targetId === targetRes.targetId);
                let sid = existing?.sessionId;
                if (!sid) {
                  const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
                    "Target.attachToTarget",
                    { targetId: targetRes.targetId, flatten: true },
                    null,
                  );
                  sid = attachRes.sessionId;
                }
                const authId = await configureSession(sid, options.storageState, false);
                const tabId = existing?.tabId ?? `tab-${nextTabSeq++}`;
                const recreatedTab: CdpTabEntry = {
                  tabId,
                  targetId: targetRes.targetId,
                  sessionId: sid,
                  authenticatorId: authId,
                };
                activeSlot.tabs = [recreatedTab];
                activateSlotTab(activeSlot, recreatedTab);
                isAtBlank = true;
                return false;
              } catch {
                // Browser context itself is gone — recreate the full slot
                activeSlot = await createContextSlot(options.storageState);
                cdpChannel.setSessionId(activeSlot.sessionId);
                activeAuthenticatorId = activeSlot.authenticatorId;
                isAtBlank = true;
                return false;
              }
            };

            const visitedOrigins = new Set<string>(observedOrigins);
            observedOrigins.clear();
            const visitedStorageKeys = new Set<string>(observedStorageKeys);
            observedStorageKeys.clear();
            const activeChildSessions = cdpChannel.getChildSessions();
            for (const u of navigationUrls) {
              try {
                const parsed = new URL(u);
                if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                  visitedOrigins.add(parsed.origin);
                }
              } catch {
                // ignore non-URL entries
              }
            }
            consoleLogs.length = 0;
            jsErrors.length = 0;
            wasmTraps.length = 0;
            har.reset();
            navigationUrls.length = 0;
            lastNavigationStatus = null;
            authAttemptedRequestIds.clear();
            dialogHandler = null;
            routeRules.length = 0;
            currentNetworkConditions = undefined;
            heldModifiers = 0;
            pressedMouseButtons = 0;
            lastMouseX = 0;
            lastMouseY = 0;
            width = initialWidth;
            height = initialHeight;
            currentDeviceScaleFactor = initialDeviceScaleFactor;
            currentMobile = initialMobile;
            currentHasTouch = initialHasTouch;
            activeUserAgent = options.emulation?.userAgent;
            activeLocale = options.emulation?.locale;

            const hadSubframeNavigation = hasSubframeNavigation;
            hasSubframeNavigation = false;
            const clearAllDirtyFlags = () => {
              hasDeviceMetricsDirty = false;
              hasTouchEmulationDirty = false;
              hasUserAgentDirty = false;
              hasLocaleDirty = false;
              hasEmulatedMediaDirty = false;
              hasTimezoneDirty = false;
              hasNetworkConditionsDirty = false;
              permissionsMutated = false;
              grantedPermissions.clear();
              geolocationMutated = false;
              slotNeedsHealthCheck = false;
            };

            // Remove all flow-scoped init scripts, fake clock init script, and exposed bindings (1.19)
            await cleanupFlowScopedHooks();

            if (useContexts && effectiveFreshContextPerFlow && hasRunFirstFlow) {
              if (contextIsolation === "hot-cache" && activeSlot && !slotHasCustomStorageState) {
                const slotWasHealthy =
                  slotNeedsHealthCheck || activeSlot.tabs.length === 0
                    ? await ensureActiveSlotHealthy()
                    : true;
                slotNeedsHealthCheck = false;
                if (slotWasHealthy && activeSlot) {
                  // Only query Page.getFrameTree + Storage.getStorageKeyForFrame when subframes or
                  // OOPIF child sessions actually existed in the prior flow (avoids 2 serial RTTs
                  // on 99% of flows where observedOrigins already captured all top-level origins).
                  if (hadSubframeNavigation || activeChildSessions.length > 0) {
                    const frameIdsToQuery: Array<{ frameId: string; sid: string }> = [];
                    interface FrameTreeEntry {
                      readonly frame?: { readonly id?: string; readonly url?: string };
                      readonly childFrames?: readonly FrameTreeEntry[];
                    }
                    const frameTreeRes = await cdpChannel
                      .sendCommand<{ frameTree?: FrameTreeEntry }>(
                        "Page.getFrameTree",
                        {},
                        activeSlot.sessionId,
                        1_500,
                      )
                      .catch(() => null);
                    const activeSid = activeSlot.sessionId;
                    const collectFrameOrigins = (node: FrameTreeEntry | undefined) => {
                      if (!node) return;
                      const u = node.frame?.url;
                      if (typeof node.frame?.id === "string") {
                        frameIdsToQuery.push({
                          frameId: node.frame.id,
                          sid: activeSid,
                        });
                      }
                      if (typeof u === "string") {
                        try {
                          const parsed = new URL(u);
                          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                            visitedOrigins.add(parsed.origin);
                          }
                        } catch {
                          // ignore
                        }
                      }
                      if (Array.isArray(node.childFrames)) {
                        for (const child of node.childFrames) collectFrameOrigins(child);
                      }
                    };
                    collectFrameOrigins(frameTreeRes?.frameTree);
                    for (const child of activeChildSessions) {
                      if (child.targetId) {
                        frameIdsToQuery.push({ frameId: child.targetId, sid: child.sessionId });
                      }
                      if (child.url) {
                        try {
                          const parsed = new URL(child.url);
                          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                            visitedOrigins.add(parsed.origin);
                          }
                        } catch {
                          // ignore
                        }
                      }
                    }
                    if (frameIdsToQuery.length > 0) {
                      const skResults = await Promise.all(
                        frameIdsToQuery.map(({ frameId, sid }) =>
                          cdpChannel
                            .sendCommand<{ storageKey?: string }>(
                              "Storage.getStorageKeyForFrame",
                              { frameId },
                              sid,
                              1_000,
                            )
                            .catch(() => null),
                        ),
                      );
                      for (const res of skResults) {
                        const sk = res?.storageKey;
                        if (sk) visitedStorageKeys.add(sk);
                      }
                    }
                  }

                  // 1. Wipe OOPIF in-page storage BEFORE navigating the main page to about:blank
                  // (navigating in parallel destroys the OOPIF renderer mid-evaluate and can stall for 10s).
                  if (activeChildSessions.length > 0) {
                    await Promise.all(
                      activeChildSessions.map((child) =>
                        cdpChannel
                          .sendCommand(
                            "Runtime.evaluate",
                            {
                              expression:
                                "try { localStorage.clear(); sessionStorage.clear(); } catch {}",
                              returnByValue: true,
                            },
                            child.sessionId,
                            500,
                          )
                          .catch(() => {}),
                      ),
                    );
                  }
                  // 2. Close any extra tabs opened by the prior flow and return to tab 0 BEFORE clearing page state.
                  const preResetOps: Array<Promise<unknown>> = [];
                  let blankNavFailed = false;
                  if (activeSlot.tabs.length > 1) {
                    const primaryTab = activeSlot.tabs[0]!;
                    const extraTabs = activeSlot.tabs.slice(1);
                    activeSlot.tabs = [primaryTab];
                    activateSlotTab(activeSlot, primaryTab);
                    for (const extra of extraTabs) {
                      preResetOps.push(
                        cdpChannel
                          .sendCommand("Target.closeTarget", { targetId: extra.targetId }, null)
                          .catch(() => {}),
                      );
                    }
                  }
                  if (!isAtBlank) {
                    // Restore any installed fake clock and clear in-page storage/OPFS first, then navigate to about:blank
                    // BEFORE calling Storage.clearDataForOrigin so no JS handle contends with CDP storage deletion.
                    preResetOps.push(
                      cdpChannel
                        .evaluateFast(
                          `(async () => {
                            try { if (window.__spanaClock && typeof window.__spanaClock.resume === "function") window.__spanaClock.resume(); } catch {}
                            try { localStorage.clear(); sessionStorage.clear(); } catch {}
                            try {
                              if (navigator.storage && typeof navigator.storage.getDirectory === "function") {
                                const root = await navigator.storage.getDirectory();
                                if (root && typeof root.entries === "function") {
                                  for await (const [name] of root.entries()) {
                                    await root.removeEntry(name, { recursive: true }).catch(() => {});
                                  }
                                }
                              }
                            } catch {}
                          })()`,
                        )
                        .catch(() => {})
                        .then(async () => {
                          const targetSid = activeSlot?.sessionId;
                          const blankWaiter = cdpChannel.waitForEventCancellable(
                            "Page.domContentEventFired",
                            1_500,
                            (_p, sid) => !targetSid || !sid || sid === targetSid,
                          );
                          blankWaiter.promise.catch(handledByLaterAwait);
                          try {
                            await cdpChannel.sendCommand(
                              "Page.navigate",
                              { url: "about:blank" },
                              undefined,
                              4_000,
                            );
                            await blankWaiter.promise.catch(() => {});
                            isAtBlank = true;
                          } catch {
                            blankNavFailed = true;
                          } finally {
                            blankWaiter.cancel();
                          }
                        }),
                    );
                  }
                  if (preResetOps.length > 0) {
                    await Promise.all(preResetOps);
                  }
                  if (blankNavFailed) {
                    const recovered = await ensureActiveSlotHealthy();
                    if (!recovered) {
                      cdpChannel.clearChildSessions();
                      await disableAllFetchInterception();
                      clearAllDirtyFlags();
                      if (activeSlot && options.virtualAuthenticator) {
                        await ensureVirtualAuthenticatorForSlot(activeSlot, true);
                      } else if (activeSlot) {
                        activeAuthenticatorId = activeSlot.authenticatorId;
                      }
                      hasRunFirstFlow = true;
                      return;
                    }
                  }
                  cdpChannel.clearChildSessions();
                  // 3. Now that the page is safely on about:blank (no active document holding storage locks),
                  // wipe cookies, per-origin & partitioned storage keys, and ONLY the dirty emulation/route/network
                  // overrides in parallel (zero redundant CDP round-trips for untouched state!).
                  const resetOps: Array<Promise<unknown>> = [
                    cdpChannel
                      .sendCommand("Network.clearBrowserCookies", {}, undefined, 2_000)
                      .catch(() => {}),
                  ];
                  const storageTypes =
                    "cookies,local_storage,session_storage,indexeddb,cache_storage,service_workers,file_systems";
                  for (const origin of visitedOrigins) {
                    resetOps.push(
                      cdpChannel
                        .sendCommand(
                          "Storage.clearDataForOrigin",
                          { origin, storageTypes },
                          undefined,
                          2_000,
                        )
                        .catch(() => {}),
                    );
                  }
                  for (const storageKey of visitedStorageKeys) {
                    resetOps.push(
                      cdpChannel
                        .sendCommand(
                          "Storage.clearDataForStorageKey",
                          {
                            storageKey,
                            storageTypes,
                          },
                          undefined,
                          2_000,
                        )
                        .catch(() => {}),
                    );
                  }
                  if (fetchEnabledSessions.size > 0 && !activeHttpCredentials) {
                    resetOps.push(disableAllFetchInterception());
                  }
                  pushEmulationResets(resetOps);
                  await Promise.all(resetOps);
                  if (options.storageState) {
                    const state = await loadStorageStateFile(options.storageState);
                    if (state?.cookies && state.cookies.length > 0) {
                      await cdpChannel
                        .sendCommand("Network.setCookies", { cookies: state.cookies })
                        .catch(() => {});
                    }
                  }
                } else {
                  cdpChannel.clearChildSessions();
                  await disableAllFetchInterception();
                  clearAllDirtyFlags();
                }
                if (activeSlot && options.virtualAuthenticator) {
                  await ensureVirtualAuthenticatorForSlot(activeSlot, true);
                } else if (activeSlot) {
                  activeAuthenticatorId = activeSlot.authenticatorId;
                }
              } else {
                cdpChannel.clearChildSessions();
                await disableAllFetchInterception();
                clearAllDirtyFlags();
                width = initialWidth;
                height = initialHeight;
                currentDeviceScaleFactor = initialDeviceScaleFactor;
                currentMobile = initialMobile;
                currentHasTouch = initialHasTouch;
                activeUserAgent = options.emulation?.userAgent;
                activeLocale = options.emulation?.locale;
                slotHasCustomStorageState = false;
                isAtBlank = true;
                const previousSlot = activeSlot;
                const pending = prefetchedSlotPromise;
                prefetchedSlotPromise = undefined;
                const waitStart = Date.now();
                activeSlot = pending
                  ? await pending
                  : await createContextSlot(options.storageState);
                warmStats.waitedMs += Date.now() - waitStart;
                warmList?.nextFlow();
                cdpChannel.setSessionId(activeSlot.sessionId);
                if (options.virtualAuthenticator) {
                  await ensureVirtualAuthenticatorForSlot(activeSlot, false);
                } else {
                  activeAuthenticatorId = activeSlot.authenticatorId;
                }
                if (previousSlot) {
                  disposeSlotInBackground(previousSlot);
                }
              }
            } else if (activeSlot) {
              cdpChannel.clearChildSessions();
              const resetOps: Array<Promise<unknown>> = [disableAllFetchInterception()];
              pushEmulationResets(resetOps);
              await Promise.all(resetOps);
              if (slotNeedsHealthCheck || activeSlot.tabs.length === 0) {
                await ensureActiveSlotHealthy();
                slotNeedsHealthCheck = false;
              }
              if (activeSlot && options.virtualAuthenticator) {
                await ensureVirtualAuthenticatorForSlot(activeSlot, false);
              } else if (activeSlot) {
                activeAuthenticatorId = activeSlot.authenticatorId;
              }
            }
            hasRunFirstFlow = true;
          },
          catch: (e) => new DriverError({ message: `CDP beginFlow failed: ${formatError(e)}` }),
        }),

      dumpHierarchy: Effect.tryPromise({
        try: async () => {
          const raw = await cdpChannel.evaluate<string>(CDP_DUMP_HIERARCHY_SCRIPT);
          return raw ?? "{}";
        },
        catch: (e) => new DriverError({ message: `CDP dumpHierarchy failed: ${formatError(e)}` }),
      }),

      tapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: async () => {
            lastMouseX = x;
            lastMouseY = y;
            // Pipeline move + down + up on the FIFO-ordered CDP WebSocket (1 RTT instead of 3).
            // Always send `buttons: 1` on mousePressed & `buttons: 0` on mouseReleased with
            // `pointerType: "mouse"` so UI libs like @base-ui/react don't misclassify it as a
            // virtual screen-reader press (`isVirtualPointerEvent`).
            await Promise.all([
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x,
                y,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x,
                y,
                button: "left",
                buttons: 1,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x,
                y,
                button: "left",
                buttons: 0,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            ]);
          },
          catch: (e) =>
            new DriverError({ message: `CDP tap failed at (${x}, ${y}): ${formatError(e)}` }),
        }),

      doubleTapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: async () => {
            lastMouseX = x;
            lastMouseY = y;
            // Pipeline all 5 events on the FIFO-ordered CDP WebSocket (1 RTT instead of 5).
            await Promise.all([
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x,
                y,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x,
                y,
                button: "left",
                buttons: 1,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x,
                y,
                button: "left",
                buttons: 0,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x,
                y,
                button: "left",
                buttons: 1,
                clickCount: 2,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x,
                y,
                button: "left",
                buttons: 0,
                clickCount: 2,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            ]);
          },
          catch: (e) => new DriverError({ message: `CDP doubleTap failed: ${formatError(e)}` }),
        }),

      longPressAtCoordinate: (x, y, duration) =>
        Effect.tryPromise({
          try: async () => {
            lastMouseX = x;
            lastMouseY = y;
            await Promise.all([
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x,
                y,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x,
                y,
                button: "left",
                buttons: 1,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            ]);
            await new Promise((r) => setTimeout(r, duration));
            await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x,
              y,
              button: "left",
              buttons: 0,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            });
          },
          catch: (e) => new DriverError({ message: `CDP longPress failed: ${formatError(e)}` }),
        }),

      swipe: (startX, startY, endX, endY, duration) =>
        Effect.tryPromise({
          try: async () => {
            const totalSteps = Math.max(4, Math.min(20, Math.round((duration || 300) / 20)));
            const stepDelayMs = duration > 0 ? Math.max(0, Math.floor(duration / totalSteps)) : 0;
            if (stepDelayMs <= 0) {
              const events: Array<Promise<unknown>> = [
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: startX,
                  y: startY,
                }),
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: startX,
                  y: startY,
                  button: "left",
                  buttons: 1,
                  clickCount: 1,
                }),
              ];
              for (let i = 1; i <= totalSteps; i++) {
                const t = i / totalSteps;
                events.push(
                  cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: startX + (endX - startX) * t,
                    y: startY + (endY - startY) * t,
                    button: "left",
                    buttons: 1,
                  }),
                );
              }
              events.push(
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: endX,
                  y: endY,
                  button: "left",
                  buttons: 0,
                  clickCount: 1,
                }),
              );
              await Promise.all(events);
            } else {
              await Promise.all([
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: startX,
                  y: startY,
                }),
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: startX,
                  y: startY,
                  button: "left",
                  buttons: 1,
                  clickCount: 1,
                }),
              ]);
              for (let i = 1; i <= totalSteps; i++) {
                const t = i / totalSteps;
                await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: startX + (endX - startX) * t,
                  y: startY + (endY - startY) * t,
                  button: "left",
                  buttons: 1,
                });
                await new Promise((r) => setTimeout(r, stepDelayMs));
              }
              await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: endX,
                y: endY,
                button: "left",
                buttons: 0,
                clickCount: 1,
              });
            }
          },
          catch: (e) => new DriverError({ message: `CDP swipe failed: ${formatError(e)}` }),
        }),

      inputText: (text) =>
        Effect.tryPromise({
          try: async () => {
            await cdpChannel.sendCommand("Input.insertText", { text });
          },
          catch: (e) => new DriverError({ message: `CDP inputText failed: ${formatError(e)}` }),
        }),

      typeText: (text, opts) =>
        Effect.tryPromise({
          try: async () => {
            const delay = opts?.delay ?? 0;
            const chars = Array.from(text);
            const dispatchChar = (ch: string): Array<Promise<unknown>> => {
              const cp = ch.codePointAt(0) ?? 0;
              if (cp > 0x7e) {
                // Non-ASCII characters (e.g. Swedish åäö, accented Latin, CJK, emoji) have no US
                // virtual keyCode and can be dropped by raw Input.dispatchKeyEvent on Linux Chromium.
                // Dispatch keyDown + Input.insertText + keyUp (matching Playwright CRKeyboard).
                return [
                  cdpChannel.sendCommand("Input.dispatchKeyEvent", {
                    type: "keyDown",
                    key: ch,
                    modifiers: 0,
                  }),
                  cdpChannel.sendCommand("Input.insertText", { text: ch }),
                  cdpChannel.sendCommand("Input.dispatchKeyEvent", {
                    type: "keyUp",
                    key: ch,
                    modifiers: 0,
                  }),
                ];
              }
              const desc = parseCdpKeyDescriptor(ch);
              return [
                cdpChannel.sendCommand("Input.dispatchKeyEvent", {
                  type: "keyDown",
                  key: desc.key,
                  ...ifTruthy(desc.code, (v) => ({ code: v })),
                  ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
                    windowsVirtualKeyCode: v,
                    nativeVirtualKeyCode: v,
                  })),
                  modifiers: desc.modifiers,
                  text: ch,
                  unmodifiedText: ch,
                }),
                cdpChannel.sendCommand("Input.dispatchKeyEvent", {
                  type: "keyUp",
                  key: desc.key,
                  ...ifTruthy(desc.code, (v) => ({ code: v })),
                  ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
                    windowsVirtualKeyCode: v,
                    nativeVirtualKeyCode: v,
                  })),
                  modifiers: desc.modifiers,
                }),
              ];
            };
            if (delay <= 0) {
              // Pipeline all key events in FIFO order over the CDP WebSocket (~1 RTT total).
              const pending: Array<Promise<unknown>> = [];
              for (const ch of chars) {
                pending.push(...dispatchChar(ch));
              }
              await Promise.all(pending);
            } else {
              for (const ch of chars) {
                await Promise.all(dispatchChar(ch));
                await new Promise((r) => setTimeout(r, delay));
              }
            }
          },
          catch: (e) => new DriverError({ message: `CDP typeText failed: ${formatError(e)}` }),
        }),

      pressKey: (key) =>
        Effect.tryPromise({
          try: async () => {
            const desc = parseCdpKeyDescriptor(key, heldModifiers);
            await Promise.all([
              cdpChannel.sendCommand("Input.dispatchKeyEvent", {
                type: desc.text ? "keyDown" : "rawKeyDown",
                key: desc.key,
                ...ifTruthy(desc.code, (v) => ({ code: v })),
                ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
                  windowsVirtualKeyCode: v,
                  nativeVirtualKeyCode: v,
                })),
                modifiers: desc.modifiers,
                ...ifTruthy(desc.text, (v) => ({ text: v, unmodifiedText: v })),
                ...ifTruthy(desc.commands, (v) => ({ commands: v })),
              }),
              cdpChannel.sendCommand("Input.dispatchKeyEvent", {
                type: "keyUp",
                key: desc.key,
                ...ifTruthy(desc.code, (v) => ({ code: v })),
                ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
                  windowsVirtualKeyCode: v,
                  nativeVirtualKeyCode: v,
                })),
                modifiers: desc.modifiers,
              }),
            ]);
          },
          catch: (e) => new DriverError({ message: `CDP pressKey failed: ${formatError(e)}` }),
        }),

      keyDown: (key) =>
        Effect.tryPromise({
          try: async () => {
            const modBit = modifierBitForName(key);
            if (modBit) heldModifiers |= modBit;
            const desc = parseCdpKeyDescriptor(key, heldModifiers);
            await cdpChannel.sendCommand("Input.dispatchKeyEvent", {
              type: desc.text ? "keyDown" : "rawKeyDown",
              key: desc.key,
              ...ifTruthy(desc.code, (v) => ({ code: v })),
              ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
                windowsVirtualKeyCode: v,
                nativeVirtualKeyCode: v,
              })),
              modifiers: desc.modifiers,
              ...ifTruthy(desc.text, (v) => ({ text: v, unmodifiedText: v })),
            });
          },
          catch: (e) => new DriverError({ message: `CDP keyDown failed: ${formatError(e)}` }),
        }),

      keyUp: (key) =>
        Effect.tryPromise({
          try: async () => {
            const modBit = modifierBitForName(key);
            if (modBit) heldModifiers &= ~modBit;
            const desc = parseCdpKeyDescriptor(key, heldModifiers);
            await cdpChannel.sendCommand("Input.dispatchKeyEvent", {
              type: "keyUp",
              key: desc.key,
              ...ifTruthy(desc.code, (v) => ({ code: v })),
              ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
                windowsVirtualKeyCode: v,
                nativeVirtualKeyCode: v,
              })),
              modifiers: desc.modifiers,
            });
          },
          catch: (e) => new DriverError({ message: `CDP keyUp failed: ${formatError(e)}` }),
        }),

      mouseDown: (x, y, opts) =>
        Effect.tryPromise({
          try: async () => {
            const resolvedOpts = typeof x === "object" && x !== null ? x : opts;
            const targetX = typeof x === "number" && Number.isFinite(x) ? x : lastMouseX;
            const targetY = typeof y === "number" && Number.isFinite(y) ? y : lastMouseY;
            const button = resolvedOpts?.button ?? "left";
            const mask = { left: 1, right: 2, middle: 4 }[button] ?? 4;
            pressedMouseButtons |= mask;
            lastMouseX = targetX;
            lastMouseY = targetY;
            const mouseTasks: Promise<unknown>[] = [];
            if (typeof x === "number" && typeof y === "number") {
              mouseTasks.push(
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: targetX,
                  y: targetY,
                  modifiers: heldModifiers,
                  pointerType: "mouse",
                }),
              );
            }
            mouseTasks.push(
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: targetX,
                y: targetY,
                button,
                buttons: pressedMouseButtons,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            );
            await Promise.all(mouseTasks);
          },
          catch: (e) => new DriverError({ message: `CDP mouseDown failed: ${formatError(e)}` }),
        }),

      mouseUp: (x, y, opts) =>
        Effect.tryPromise({
          try: async () => {
            const resolvedOpts = typeof x === "object" && x !== null ? x : opts;
            const targetX = typeof x === "number" && Number.isFinite(x) ? x : lastMouseX;
            const targetY = typeof y === "number" && Number.isFinite(y) ? y : lastMouseY;
            const button = resolvedOpts?.button ?? "left";
            const mask = { left: 1, right: 2, middle: 4 }[button] ?? 4;
            pressedMouseButtons &= ~mask;
            lastMouseX = targetX;
            lastMouseY = targetY;
            await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: targetX,
              y: targetY,
              button,
              buttons: pressedMouseButtons,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            });
          },
          catch: (e) => new DriverError({ message: `CDP mouseUp failed: ${formatError(e)}` }),
        }),

      mouseWheel: (x, y, deltaX, deltaY) =>
        Effect.tryPromise({
          try: async () => {
            lastMouseX = x;
            lastMouseY = y;
            await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x,
              y,
              deltaX,
              deltaY,
              modifiers: heldModifiers,
              pointerType: "mouse",
            });
          },
          catch: (e) =>
            new DriverError({
              message: `CDP mouseWheel (${deltaX}, ${deltaY}) failed at (${x}, ${y}): ${formatError(e)}`,
            }),
        }),

      getWasmTraps: () =>
        Effect.tryPromise({
          try: async () => {
            const pageTraps = await cdpChannel
              .evaluate<WasmTrap[]>(
                `(() => (globalThis.__spanaWasm ? globalThis.__spanaWasm.getMetrics().traps : []))()`,
              )
              .catch(() => [] as WasmTrap[]);
            const merged: WasmTrap[] = [...wasmTraps];
            const seen = new Set(merged.map((t) => `${t.source}:${t.name}:${t.message}`));
            for (const t of Array.isArray(pageTraps) ? pageTraps : []) {
              const key = `${t.source}:${t.name}:${t.message}`;
              if (!seen.has(key)) {
                seen.add(key);
                merged.push(t);
              }
            }
            return merged;
          },
          catch: (e) => new DriverError({ message: `CDP getWasmTraps failed: ${formatError(e)}` }),
        }),

      getWasmMetrics: () =>
        Effect.tryPromise({
          try: async () => {
            const raw = await cdpChannel
              .evaluate<WasmMetrics>(
                `(() => globalThis.__spanaWasm ? globalThis.__spanaWasm.getMetrics() : {
                  moduleCount: 0,
                  pendingCount: 0,
                  wasmMemoryBytes: 0,
                  wasmMemoryPages: 0,
                  peakWasmMemoryBytes: 0,
                  crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
                  sharedArrayBufferAvailable: typeof SharedArrayBuffer !== "undefined",
                  traps: [],
                  modules: []
                })()`,
              )
              .catch(() => ({
                moduleCount: 0,
                pendingCount: 0,
                wasmMemoryBytes: 0,
                wasmMemoryPages: 0,
                peakWasmMemoryBytes: 0,
                crossOriginIsolated: false,
                sharedArrayBufferAvailable: false,
                traps: [],
                modules: [],
              }));
            const mergedTraps: WasmTrap[] = [...wasmTraps];
            const seen = new Set(mergedTraps.map((t) => `${t.source}:${t.name}:${t.message}`));
            for (const t of raw.traps ?? []) {
              const key = `${t.source}:${t.name}:${t.message}`;
              if (!seen.has(key)) {
                seen.add(key);
                mergedTraps.push(t);
              }
            }
            return { ...raw, traps: mergedTraps };
          },
          catch: (e) =>
            new DriverError({ message: `CDP getWasmMetrics failed: ${formatError(e)}` }),
        }),

      hoverAtCoordinate: (x, y, opts) =>
        Effect.tryPromise({
          try: async () => {
            const steps = Math.max(1, Math.round(opts?.steps ?? 1));
            const startX = lastMouseX;
            const startY = lastMouseY;
            const activeButton =
              pressedMouseButtons & 1
                ? "left"
                : pressedMouseButtons & 2
                  ? "right"
                  : pressedMouseButtons & 4
                    ? "middle"
                    : "none";
            if (steps > 1 && !pressedMouseButtons) {
              const moves: Array<Promise<unknown>> = [];
              for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                moves.push(
                  cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: startX + (x - startX) * t,
                    y: startY + (y - startY) * t,
                    modifiers: heldModifiers,
                    pointerType: "mouse",
                  }),
                );
              }
              await Promise.all(moves);
            } else {
              for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                const cx = steps === 1 ? x : startX + (x - startX) * t;
                const cy = steps === 1 ? y : startY + (y - startY) * t;
                await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: cx,
                  y: cy,
                  ...whenObj(activeButton !== "none", { button: activeButton }),
                  ...ifTruthy(pressedMouseButtons, (val) => ({ buttons: val })),
                  modifiers: heldModifiers,
                  pointerType: "mouse",
                });
                if (steps > 1 && pressedMouseButtons) {
                  await new Promise((r) => setTimeout(r, 8));
                }
              }
            }
            lastMouseX = x;
            lastMouseY = y;
          },
          catch: (e) =>
            new DriverError({ message: `CDP hover failed at (${x}, ${y}): ${formatError(e)}` }),
        }),

      reload: (reloadOpts) =>
        Effect.tryPromise({
          try: async () => {
            const waitUntil = reloadOpts?.waitUntil ?? options.waitUntil ?? "domcontentloaded";
            const targetSid = activeSlot?.sessionId;
            if (waitUntil === "commit") {
              await cdpChannel.sendCommand("Page.reload", {}, undefined, navigationTimeoutMs);
              return;
            }
            const eventName =
              waitUntil === "domcontentloaded"
                ? "Page.domContentEventFired"
                : "Page.loadEventFired";
            const waiter = cdpChannel.waitForEventCancellable(
              eventName,
              navigationTimeoutMs,
              (_p, sid) => !targetSid || !sid || sid === targetSid,
            );
            waiter.promise.catch(handledByLaterAwait);
            try {
              await cdpChannel.sendCommand("Page.reload", {}, undefined, navigationTimeoutMs);
              try {
                await waiter.promise;
              } catch (waitErr) {
                throw new Error(
                  `Page reload timed out waiting for ${waitUntil} after ${navigationTimeoutMs}ms: ${waitErr instanceof Error ? waitErr.message : String(waitErr)}`,
                  { cause: waitErr },
                );
              }
            } finally {
              waiter.cancel();
            }
          },
          catch: (e) => new DriverError({ message: `CDP reload failed: ${formatError(e)}` }),
        }),

      getUrl: () =>
        Effect.tryPromise({
          try: async () => {
            const url = await cdpChannel.evaluate<string>(
              "typeof window !== 'undefined' && window.location ? String(window.location.href || '') : ''",
            );
            return url ?? "";
          },
          catch: (e) => new DriverError({ message: `CDP getUrl failed: ${formatError(e)}` }),
        }),

      getNavigationUrls: () => [...navigationUrls],
      getLastNavigationStatus: () => lastNavigationStatus,

      waitForLoadState: (state = "load", waitOpts) =>
        Effect.tryPromise({
          try: async () => {
            const timeoutMs = waitOpts?.timeout ?? navigationTimeoutMs;
            const targetSid = activeSlot?.sessionId;
            if (state === "domcontentloaded") {
              const ready = await cdpChannel
                .evaluate<string>("document.readyState")
                .catch(() => "");
              if (ready === "interactive" || ready === "complete") return;
              await cdpChannel
                .waitForEvent(
                  "Page.domContentEventFired",
                  timeoutMs,
                  (_p, sid) => !targetSid || !sid || sid === targetSid,
                )
                .catch(() => {});
              return;
            }
            if (state === "load") {
              const ready = await cdpChannel
                .evaluate<string>("document.readyState")
                .catch(() => "");
              if (ready === "complete") return;
              await cdpChannel
                .waitForEvent(
                  "Page.loadEventFired",
                  timeoutMs,
                  (_p, sid) => !targetSid || !sid || sid === targetSid,
                )
                .catch(() => {});
              return;
            }
            // networkidle: wait for 500ms with 0 inflight requests
            await cdpChannel.sendCommand("Network.enable").catch(() => {});
            await new Promise<void>((resolve) => {
              let inflight = 0;
              let settled = false;
              let idleTimer: ReturnType<typeof setTimeout> | undefined;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(maxTimer);
                if (idleTimer) clearTimeout(idleTimer);
                offStart();
                offEnd();
                offFail();
                resolve();
              };
              const armIdle = () => {
                if (idleTimer) clearTimeout(idleTimer);
                if (inflight <= 0) {
                  idleTimer = setTimeout(finish, 500);
                }
              };
              const maxTimer = setTimeout(finish, timeoutMs);
              const offStart = cdpChannel.onEvent("Network.requestWillBeSent", (_p, sid) => {
                if (targetSid && sid && sid !== targetSid) return;
                inflight += 1;
                if (idleTimer) clearTimeout(idleTimer);
              });
              const onDone = (_p: unknown, sid?: string) => {
                if (targetSid && sid && sid !== targetSid) return;
                inflight = Math.max(0, inflight - 1);
                armIdle();
              };
              const offEnd = cdpChannel.onEvent("Network.loadingFinished", onDone);
              const offFail = cdpChannel.onEvent("Network.loadingFailed", onDone);
              armIdle();
            });
          },
          catch: (e) =>
            new DriverError({ message: `CDP waitForLoadState failed: ${formatError(e)}` }),
        }),

      waitForPopup: (triggerFn, waitOpts) =>
        Effect.tryPromise({
          try: async () => {
            const timeoutMs = waitOpts?.timeout ?? 15_000;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let entry:
              | { resolve: (tabId: string) => void; reject: (err: Error) => void }
              | undefined;
            const cleanup = () => {
              if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
              }
              if (entry) {
                const idx = popupWaiters.indexOf(entry);
                if (idx >= 0) popupWaiters.splice(idx, 1);
                entry = undefined;
              }
            };
            const popupPromise = new Promise<string>((resolve, reject) => {
              timer = setTimeout(() => {
                cleanup();
                reject(new Error(`Timed out waiting for popup after ${timeoutMs}ms`));
              }, timeoutMs);
              entry = {
                resolve: (tabId) => {
                  cleanup();
                  resolve(tabId);
                },
                reject: (err) => {
                  cleanup();
                  reject(err);
                },
              };
              popupWaiters.push(entry);
            });
            popupPromise.catch(handledByLaterAwait);
            try {
              await triggerFn();
              return await popupPromise;
            } finally {
              cleanup();
            }
          },
          catch: (e) => new DriverError({ message: `CDP waitForPopup failed: ${formatError(e)}` }),
        }),

      hideKeyboard: Effect.void,

      takeScreenshot: Effect.tryPromise({
        try: async () => {
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const res = await cdpChannel.sendCommand<{ data?: string }>(
                "Page.captureScreenshot",
                {
                  format: "png",
                },
              );
              return new Uint8Array(Buffer.from(res.data ?? "", "base64"));
            } catch (err) {
              lastErr = err;
              const msg = Predicate.isError(err) ? err.message : String(err);
              if (
                attempt < 2 &&
                (msg.includes("Not attached to an active page") ||
                  msg.includes("Unable to capture screenshot"))
              ) {
                await new Promise((r) => setTimeout(r, 60));
                continue;
              }
              throw err;
            }
          }
          throw lastErr;
        },
        catch: (e) => new DriverError({ message: `CDP screenshot failed: ${formatError(e)}` }),
      }),

      takeFullPageScreenshot: () =>
        Effect.tryPromise({
          try: async () => {
            let lastErr: unknown;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                const res = await cdpChannel.sendCommand<{ data?: string }>(
                  "Page.captureScreenshot",
                  {
                    format: "png",
                    captureBeyondViewport: true,
                    fromSurface: true,
                  },
                );
                return new Uint8Array(Buffer.from(res.data ?? "", "base64"));
              } catch (err) {
                lastErr = err;
                const msg = Predicate.isError(err) ? err.message : String(err);
                if (
                  attempt < 2 &&
                  (msg.includes("Not attached to an active page") ||
                    msg.includes("Unable to capture screenshot"))
                ) {
                  await new Promise((r) => setTimeout(r, 60));
                  continue;
                }
                throw err;
              }
            }
            throw lastErr;
          },
          catch: (e) =>
            new DriverError({ message: `CDP fullPage screenshot failed: ${formatError(e)}` }),
        }),

      takeClippedScreenshot: (clip) =>
        Effect.tryPromise({
          try: async () => {
            const scroll = await cdpChannel
              .evaluate<{ x: number; y: number }>(
                "({ x: window.scrollX || 0, y: window.scrollY || 0 })",
              )
              .catch(() => ({ x: 0, y: 0 }));
            const res = await cdpChannel.sendCommand<{ data?: string }>("Page.captureScreenshot", {
              format: "png",
              fromSurface: true,
              clip: {
                x: Math.max(0, clip.x + scroll.x),
                y: Math.max(0, clip.y + scroll.y),
                width: Math.max(1, clip.width),
                height: Math.max(1, clip.height),
                scale: clip.scale ?? currentDeviceScaleFactor,
              },
            });
            return new Uint8Array(Buffer.from(res.data ?? "", "base64"));
          },
          catch: (e) =>
            new DriverError({ message: `CDP clipped screenshot failed: ${formatError(e)}` }),
        }),

      setGeolocation: (point) =>
        Effect.tryPromise({
          try: async () => {
            geolocationMutated = true;
            await cdpChannel.sendCommand("Emulation.setGeolocationOverride", {
              latitude: point.latitude,
              longitude: point.longitude,
              accuracy: point.accuracy ?? 1,
            });
          },
          catch: (e) =>
            new DriverError({ message: `CDP setGeolocation failed: ${formatError(e)}` }),
        }),

      setPermission: (_appId, permission, state, permOpts) =>
        Effect.tryPromise({
          try: async () => {
            permissionsMutated = true;
            const origin = permOpts?.origin;
            const ctxId = activeSlot?.browserContextId;
            if (state === "grant") {
              await grantPermissionsMerged(mapPermissionToCdpGrantNames(permission), origin);
            } else {
              const key = `${ctxId ?? ""}|${origin ?? ""}`;
              for (const n of mapPermissionToCdpGrantNames(permission)) {
                grantedPermissions.get(key)?.delete(n);
              }
              const descriptor = mapPermissionToCdpDescriptor(permission);
              await cdpChannel.sendCommand(
                "Browser.setPermission",
                {
                  permission: descriptor,
                  setting: "denied",
                  ...ifTruthy(origin, (v) => ({ origin: v })),
                  ...ifTruthy(ctxId, (val) => ({ browserContextId: val })),
                },
                null,
              );
            }
          },
          catch: (e) => new DriverError({ message: `CDP setPermission failed: ${formatError(e)}` }),
        }),

      getDeviceInfo: Effect.sync(() => ({
        platform: "web" as const,
        deviceId: `${label}:${options.cdpUrl}`,
        name: `${label} (CDP-direct)`,
        isEmulator: true,
        screenWidth: width,
        screenHeight: height,
        driverType: "cdp" as const,
      })),

      launchApp: (url, opts) =>
        Effect.tryPromise({
          try: async () => {
            if (opts?.clearState) {
              await cdpChannel.sendCommand("Network.clearBrowserCookies").catch(() => {});
              await cdpChannel.evaluate(
                "try { localStorage.clear(); sessionStorage.clear(); } catch {}",
              );
            }
            await navigate(opts?.deepLink || url || options.baseUrl || "about:blank");
          },
          catch: (e) => new DriverError({ message: `CDP launchApp failed: ${formatError(e)}` }),
        }),

      stopApp: () =>
        Effect.tryPromise({
          try: () => navigate("about:blank"),
          catch: (e) => new DriverError({ message: `CDP stopApp failed: ${formatError(e)}` }),
        }),

      killApp: () =>
        Effect.tryPromise({
          try: async () => {
            if (warmList && process.env["SPANA_DEBUG_CACHE_WARM"] === "1") {
              console.error(`[spana] fresh cache warm: ${JSON.stringify(warmStats)}`);
            }
            prefetchedSlotPromise = undefined;
            const slotToDispose = activeSlot;
            activeSlot = undefined;
            if (useContexts && slotToDispose) {
              await Promise.race([
                cdpChannel
                  .sendCommand(
                    "Target.disposeBrowserContext",
                    { browserContextId: slotToDispose.browserContextId },
                    null,
                  )
                  .catch(() => {}),
                new Promise<void>((r) => setTimeout(r, 1500)),
              ]);
            }
            if (downloadDir) {
              try {
                rmSync(downloadDir, { recursive: true, force: true });
              } catch {
                // ignore temp dir cleanup errors
              }
              downloadDir = undefined;
            }
            downloadConfiguredContexts.clear();
            for (const dir of uploadTempDirs.splice(0)) {
              try {
                rmSync(dir, { recursive: true, force: true });
              } catch {
                // ignore temp dir cleanup errors
              }
            }
            if (options._markClosedOnKill) {
              cdpChannel.markClosed("Browser context closed");
            }
            await cdpChannel.disconnect();
          },
          catch: (e) => new DriverError({ message: `CDP disconnect failed: ${formatError(e)}` }),
        }),

      clearAppState: () =>
        Effect.tryPromise({
          try: async () => {
            await cdpChannel.sendCommand("Network.clearBrowserCookies").catch(() => {});
            await cdpChannel.evaluate(
              "try { localStorage.clear(); sessionStorage.clear(); } catch {}",
            );
          },
          catch: (e) => new DriverError({ message: `CDP clearAppState failed: ${formatError(e)}` }),
        }),

      openLink: (url) =>
        Effect.tryPromise({
          try: () => navigate(url),
          catch: (e) => new DriverError({ message: `CDP openLink failed: ${formatError(e)}` }),
        }),

      back: Effect.tryPromise({
        try: async () => {
          const targetSid = activeSlot?.sessionId;
          const history = await cdpChannel
            .sendCommand<{
              currentIndex?: number;
              entries?: Array<{ id: number; url: string }>;
            }>("Page.getNavigationHistory", {})
            .catch(() => null);
          if (history?.entries && typeof history.currentIndex === "number") {
            const targetEntry = history.entries[history.currentIndex - 1];
            if (!targetEntry) return;
            const eventName =
              (options.waitUntil ?? "domcontentloaded") === "load"
                ? "Page.loadEventFired"
                : "Page.domContentEventFired";
            const w1 = cdpChannel.waitForEventCancellable(
              eventName,
              navigationTimeoutMs,
              (_p, sid) => !targetSid || !sid || sid === targetSid,
            );
            const w2 = cdpChannel.waitForEventCancellable(
              "Page.navigatedWithinDocument",
              navigationTimeoutMs,
              (_p, sid) => !targetSid || !sid || sid === targetSid,
            );
            const w3 = cdpChannel.waitForEventCancellable(
              "Page.frameNavigated",
              navigationTimeoutMs,
              (p, sid) =>
                (!targetSid || !sid || sid === targetSid) &&
                !p.frame?.parentId &&
                p.type === "BackForwardCacheRestore",
            );
            w1.promise.catch(handledByLaterAwait);
            w2.promise.catch(handledByLaterAwait);
            w3.promise.catch(handledByLaterAwait);
            const waiter = Promise.race([w1.promise, w2.promise, w3.promise]);
            waiter.catch(handledByLaterAwait);
            try {
              await cdpChannel.sendCommand(
                "Page.navigateToHistoryEntry",
                { entryId: targetEntry.id },
                undefined,
                navigationTimeoutMs,
              );
              try {
                await waiter;
              } catch (waitErr) {
                throw new Error(
                  `History back navigation timed out after ${navigationTimeoutMs}ms: ${waitErr instanceof Error ? waitErr.message : String(waitErr)}`,
                  { cause: waitErr },
                );
              }
            } finally {
              w1.cancel();
              w2.cancel();
              w3.cancel();
            }
            // Short non-fatal DOM-idle settle so back() re-rendering settles (1.16; see HISTORY_SETTLE_SCRIPT)
            await cdpChannel.evaluateFast(HISTORY_SETTLE_SCRIPT).catch(() => {});
            return;
          }
          await cdpChannel.evaluate("window.history.back()");
        },
        catch: (e) => new DriverError({ message: `CDP back failed: ${formatError(e)}` }),
      }),

      forward: () =>
        Effect.tryPromise({
          try: async () => {
            const targetSid = activeSlot?.sessionId;
            const history = await cdpChannel
              .sendCommand<{
                currentIndex?: number;
                entries?: Array<{ id: number; url: string }>;
              }>("Page.getNavigationHistory", {})
              .catch(() => null);
            if (history?.entries && typeof history.currentIndex === "number") {
              const targetEntry = history.entries[history.currentIndex + 1];
              if (!targetEntry) return;
              const eventName =
                (options.waitUntil ?? "domcontentloaded") === "load"
                  ? "Page.loadEventFired"
                  : "Page.domContentEventFired";
              const w1 = cdpChannel.waitForEventCancellable(
                eventName,
                navigationTimeoutMs,
                (_p, sid) => !targetSid || !sid || sid === targetSid,
              );
              const w2 = cdpChannel.waitForEventCancellable(
                "Page.navigatedWithinDocument",
                navigationTimeoutMs,
                (_p, sid) => !targetSid || !sid || sid === targetSid,
              );
              const w3 = cdpChannel.waitForEventCancellable(
                "Page.frameNavigated",
                navigationTimeoutMs,
                (p, sid) =>
                  (!targetSid || !sid || sid === targetSid) &&
                  !p.frame?.parentId &&
                  p.type === "BackForwardCacheRestore",
              );
              w1.promise.catch(handledByLaterAwait);
              w2.promise.catch(handledByLaterAwait);
              w3.promise.catch(handledByLaterAwait);
              const waiter = Promise.race([w1.promise, w2.promise, w3.promise]);
              waiter.catch(handledByLaterAwait);
              try {
                await cdpChannel.sendCommand(
                  "Page.navigateToHistoryEntry",
                  { entryId: targetEntry.id },
                  undefined,
                  navigationTimeoutMs,
                );
                try {
                  await waiter;
                } catch (waitErr) {
                  throw new Error(
                    `History forward navigation timed out after ${navigationTimeoutMs}ms: ${waitErr instanceof Error ? waitErr.message : String(waitErr)}`,
                    { cause: waitErr },
                  );
                }
              } finally {
                w1.cancel();
                w2.cancel();
                w3.cancel();
              }
              // Short non-fatal DOM-idle settle so forward() re-rendering settles (1.16; see HISTORY_SETTLE_SCRIPT)
              await cdpChannel.evaluateFast(HISTORY_SETTLE_SCRIPT).catch(() => {});
              return;
            }
            await cdpChannel.evaluate("window.history.forward()");
          },
          catch: (e) => new DriverError({ message: `CDP forward failed: ${formatError(e)}` }),
        }),

      evaluate: <T = unknown>(fn: string | ((...args: any[]) => T), ...args: unknown[]) =>
        Effect.tryPromise({
          try: async () => {
            const expr =
              typeof fn === "string"
                ? fn
                : `(${fn.toString()})(${args.map((a) => serializeEvaluateArg(a)).join(", ")})`;
            return await cdpChannel.evaluateOnce<T>(expr);
          },
          catch: (e) => new DriverError({ message: `CDP evaluate failed: ${formatError(e)}` }),
        }),

      addInitScript: (script, ...args) =>
        Effect.tryPromise({
          try: async () => {
            const source =
              typeof script === "string"
                ? script
                : `(${script.toString()})(${args.map((a) => serializeEvaluateArg(a)).join(", ")});`;
            flowInitScripts.push(source);
            const sessions: Array<string | null> = activeSlot
              ? Array.from(
                  new Set([activeSlot.sessionId, ...activeSlot.tabs.map((t) => t.sessionId)]),
                )
              : [null];
            await Promise.all(
              sessions.map((sid) =>
                cdpChannel
                  .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source }, sid)
                  .then((res) => recordScriptId(flowInitScriptIds, sid, res))
                  .catch(() => {}),
              ),
            );
          },
          catch: (e) => new DriverError({ message: `CDP addInitScript failed: ${formatError(e)}` }),
        }),

      setClockInitScript: (script: string | null) =>
        Effect.tryPromise({
          try: async () => {
            await removeTrackedScripts(clockInitScriptIds);
            clockInitScript = script;
            if (!script) return;
            const sessions: Array<string | null> = activeSlot
              ? Array.from(
                  new Set([activeSlot.sessionId, ...activeSlot.tabs.map((t) => t.sessionId)]),
                )
              : [null];
            await Promise.all(
              sessions.map((sid) =>
                cdpChannel
                  .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: script }, sid)
                  .then((res) => recordScriptId(clockInitScriptIds, sid, res))
                  .catch(() => {}),
              ),
            );
          },
          catch: (e) =>
            new DriverError({ message: `CDP setClockInitScript failed: ${formatError(e)}` }),
        }),

      exposeFunction: (name, fn) =>
        Effect.tryPromise({
          try: async () => {
            flowExposedFunctions.set(name, fn);
            const sessions = activeSlot
              ? activeSlot.tabs.map((t) => t.sessionId)
              : [null as string | null];
            await Promise.all(sessions.map((sid) => installExposeFunctionOnSession(sid, name)));
          },
          catch: (e) =>
            new DriverError({ message: `CDP exposeFunction failed: ${formatError(e)}` }),
        }),

      getRawPage: () => ({
        kind: "cdp",
        cdpChannel,
        sessionId: activeSlot?.sessionId ?? null,
        browserContextId: activeSlot?.browserContextId ?? null,
        freshCacheWarm: warmList ? { ...warmStats } : null,
        // Resolves once the next context is created and its warm-up (if any) has finished.
        freshCacheWarmSettled: async () => {
          await prefetchedSlotPromise?.catch(() => {});
          await Promise.all(warmsInFlight);
          return { ...warmStats };
        },
      }),

      getCdpSession: (): CdpSessionHandle => ({
        send: <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) =>
          cdpChannel.sendCommand<T>(method, params ?? {}),
        on: (event: string, listener: (params: Record<string, unknown>) => void) =>
          cdpChannel.onEvent(event, (params, sid) => {
            if (activeSlot && sid && sid !== activeSlot.sessionId) return;
            listener(isRecord(params) ? params : {});
          }),
        get sessionId() {
          return activeSlot?.sessionId;
        },
        get browserContextId() {
          return activeSlot?.browserContextId;
        },
      }),

      route: (matcher, handler) =>
        Effect.tryPromise({
          try: async () => {
            routeRules.push({ kind: "handler", matcher, handler });
            await ensureFetchIntercept();
          },
          catch: (e) => new DriverError({ message: `CDP route failed: ${formatError(e)}` }),
        }),

      unroute: (matcher, handler) =>
        Effect.tryPromise({
          try: async () => {
            const matchersEqual = (a: BrowserRouteMatcher, b: BrowserRouteMatcher) =>
              Predicate.isRegExp(a) && Predicate.isRegExp(b)
                ? a.source === b.source && a.flags === b.flags
                : a === b;
            const previousCount = routeRules.length;
            for (let i = routeRules.length - 1; i >= 0; i--) {
              const r = routeRules[i];
              if (!r) continue;
              if (matchersEqual(r.matcher, matcher) && (!handler || r.handler === handler)) {
                routeRules.splice(i, 1);
              }
            }
            if (routeRules.length === previousCount) return;
            if (routeRules.length === 0) {
              await disableAllFetchInterception();
            } else {
              await ensureFetchIntercept();
            }
          },
          catch: (e) => new DriverError({ message: `CDP unroute failed: ${formatError(e)}` }),
        }),

      mockNetwork: (matcher, response) =>
        Effect.tryPromise({
          try: async () => {
            routeRules.push({ kind: "mock", matcher, response });
            await ensureFetchIntercept();
          },
          catch: (e) => new DriverError({ message: `CDP mockNetwork failed: ${formatError(e)}` }),
        }),

      blockNetwork: (matcher) =>
        Effect.tryPromise({
          try: async () => {
            routeRules.push({ kind: "block", matcher });
            await ensureFetchIntercept();
          },
          catch: (e) => new DriverError({ message: `CDP blockNetwork failed: ${formatError(e)}` }),
        }),

      clearNetworkMocks: () =>
        Effect.tryPromise({
          try: async () => {
            routeRules.length = 0;
            await disableAllFetchInterception();
          },
          catch: (e) =>
            new DriverError({ message: `CDP clearNetworkMocks failed: ${formatError(e)}` }),
        }),

      saveCookies: (path) =>
        Effect.tryPromise({
          try: async () => {
            const cookies = await (async () => {
              if (activeSlot?.browserContextId) {
                const storageRes = await cdpChannel
                  .sendCommand<{ cookies?: unknown[] }>(
                    "Storage.getCookies",
                    { browserContextId: activeSlot.browserContextId },
                    null,
                  )
                  .catch(() => null);
                if (Array.isArray(storageRes?.cookies)) return storageRes.cookies;
              }
              const res = await cdpChannel.sendCommand<{
                cookies?: unknown[];
              }>("Network.getCookies");
              return res.cookies ?? [];
            })();
            await writeFile(path, JSON.stringify(cookies, null, 2), "utf8");
          },
          catch: (e) => new DriverError({ message: `CDP saveCookies failed: ${formatError(e)}` }),
        }),

      loadCookies: (path) =>
        Effect.tryPromise({
          try: async () => {
            const cookies = JSON.parse(await readFile(path, "utf8"));
            if (Array.isArray(cookies)) {
              await cdpChannel.sendCommand("Network.setCookies", { cookies });
            }
          },
          catch: (e) => new DriverError({ message: `CDP loadCookies failed: ${formatError(e)}` }),
        }),

      getCookies: (urls) =>
        Effect.tryPromise({
          try: async () => {
            if (urls && urls.length > 0) {
              const res = await cdpChannel.sendCommand<{
                cookies?: BrowserCookie[];
              }>("Network.getCookies", { urls });
              return Array.isArray(res.cookies) ? res.cookies : [];
            }
            // Return ALL cookies in the browser context regardless of current page URL (2.22)
            if (activeSlot?.browserContextId) {
              const storageRes = await cdpChannel
                .sendCommand<{ cookies?: BrowserCookie[] }>(
                  "Storage.getCookies",
                  { browserContextId: activeSlot.browserContextId },
                  null,
                )
                .catch(() => null);
              if (Array.isArray(storageRes?.cookies)) return storageRes.cookies;
            }
            const allRes = await cdpChannel
              .sendCommand<{ cookies?: BrowserCookie[] }>("Network.getAllCookies")
              .catch(() => null);
            if (Array.isArray(allRes?.cookies)) return allRes.cookies;
            const res = await cdpChannel.sendCommand<{
              cookies?: BrowserCookie[];
            }>("Network.getCookies", {});
            return Array.isArray(res.cookies) ? res.cookies : [];
          },
          catch: (e) => new DriverError({ message: `CDP getCookies failed: ${formatError(e)}` }),
        }),

      setCookies: (cookies) =>
        Effect.tryPromise({
          try: async () => {
            if (cookies.length === 0) return;
            await cdpChannel.sendCommand("Network.setCookies", { cookies });
          },
          catch: (e) => new DriverError({ message: `CDP setCookies failed: ${formatError(e)}` }),
        }),

      clearCookies: () =>
        Effect.tryPromise({
          try: async () => {
            await cdpChannel.sendCommand("Network.clearBrowserCookies");
          },
          catch: (e) => new DriverError({ message: `CDP clearCookies failed: ${formatError(e)}` }),
        }),

      waitForResponse: (matcher, waitOpts) =>
        Effect.tryPromise({
          try: async () => {
            const timeoutMs = waitOpts?.timeout ?? 15_000;
            const slotSessions = (): Set<string> | null => {
              if (!activeSlot) return null;
              const set = new Set<string>([activeSlot.sessionId]);
              for (const t of activeSlot.tabs) {
                if (t.sessionId) set.add(t.sessionId);
              }
              return set;
            };
            const matchesActiveSlot = (sid?: string): boolean => {
              const allowed = slotSessions();
              if (!allowed || !sid) return true;
              return allowed.has(sid);
            };
            activeResponseWatchers += 1;
            const initialSessions = slotSessions();
            if (initialSessions && initialSessions.size > 0) {
              await Promise.all(
                Array.from(initialSessions).map((sid) => ensureNetworkEnabled(sid)),
              );
            } else {
              await ensureNetworkEnabled(null);
            }
            const requestMethods = new Map<string, string>();
            return await new Promise<BrowserResponseInfo>((resolve, reject) => {
              let cleaned = false;
              const cleanup = () => {
                if (cleaned) return;
                cleaned = true;
                activeResponseWatchers = Math.max(0, activeResponseWatchers - 1);
                clearTimeout(timer);
                offReq();
                offRes();
              };
              const timer = setTimeout(() => {
                cleanup();
                reject(new Error(`Timed out waiting for response after ${timeoutMs}ms`));
              }, timeoutMs);
              const emitResponse = (
                resp: {
                  readonly url?: string;
                  readonly status?: number;
                  readonly statusText?: string;
                  readonly headers?: Record<string, unknown>;
                },
                requestId: string,
                sid?: string,
                explicitMethod?: string,
              ) => {
                const rawHeaders = isRecord(resp.headers) ? resp.headers : {};
                const headers: Record<string, string> = {};
                for (const [k, v] of Object.entries(rawHeaders)) {
                  headers[k.toLowerCase()] = String(v);
                }
                const responseSid = sid ?? activeSlot?.sessionId ?? null;
                const info: BrowserResponseInfo = {
                  url: typeof resp.url === "string" ? resp.url : "",
                  status: resp.status ?? 0,
                  statusText: typeof resp.statusText === "string" ? resp.statusText : "",
                  headers,
                  method: explicitMethod ?? requestMethods.get(`${sid ?? ""}:${requestId}`),
                  body: async () => {
                    let lastErr: unknown;
                    for (let attempt = 0; attempt < 60; attempt++) {
                      try {
                        const bodyRes = await cdpChannel.sendCommand<{
                          body?: string;
                          base64Encoded?: boolean;
                        }>("Network.getResponseBody", { requestId }, responseSid);
                        if (bodyRes?.base64Encoded && bodyRes.body) {
                          return Buffer.from(bodyRes.body, "base64").toString("utf8");
                        }
                        return bodyRes?.body ?? "";
                      } catch (err) {
                        lastErr = err;
                        const msg = Predicate.isError(err) ? err.message : String(err);
                        if (
                          !/No resource with given identifier|No data found/i.test(msg) ||
                          attempt >= 59
                        ) {
                          throw err;
                        }
                        await new Promise((r) => setTimeout(r, 25));
                      }
                    }
                    throw lastErr;
                  },
                  json: async () => {
                    const text = info.body ? await info.body() : "";
                    return JSON.parse(text);
                  },
                };
                const matched =
                  typeof matcher === "function" ? matcher(info) : matchUrl(matcher, info.url);
                if (matched) {
                  cleanup();
                  resolve(info);
                }
              };
              const offReq = cdpChannel.onEvent("Network.requestWillBeSent", (params, sid) => {
                if (!matchesActiveSlot(sid)) return;
                const reqId = params.requestId ?? "";
                const key = `${sid ?? ""}:${reqId}`;
                // CDP emits 3xx redirect responses via `redirectResponse` on the follow-up requestWillBeSent
                // rather than `Network.responseReceived`. Match them against the original request's method.
                if (params.redirectResponse) {
                  const origMethod = requestMethods.get(key);
                  emitResponse(params.redirectResponse, reqId, sid, origMethod);
                }
                if (params.requestId && params.request?.method) {
                  requestMethods.set(key, params.request.method);
                }
              });
              const offRes = cdpChannel.onEvent("Network.responseReceived", (params, sid) => {
                if (!matchesActiveSlot(sid)) return;
                const resp = params.response;
                if (!resp) return;
                emitResponse(resp, params.requestId ?? "", sid);
              });
            });
          },
          catch: (e) =>
            new DriverError({ message: `CDP waitForResponse failed: ${formatError(e)}` }),
        }),

      onRequest: (listener) => {
        requestListeners.add(listener);
        const sessions = activeSlot
          ? activeSlot.tabs.map((t) => t.sessionId)
          : [null as string | null];
        for (const sid of sessions) {
          void ensureNetworkEnabled(sid).catch(ignoreBestEffortFailure);
        }
        return () => {
          requestListeners.delete(listener);
        };
      },

      waitForRequest: (matcher, waitOpts) =>
        Effect.gen(function* () {
          const timeoutMs = waitOpts?.timeout ?? 15_000;
          const sessions = activeSlot
            ? activeSlot.tabs.map((t) => t.sessionId)
            : [null as string | null];
          yield* Effect.forEach(
            sessions,
            (sid) =>
              Effect.tryPromise({
                try: () => ensureNetworkEnabled(sid),
                catch: (error) => new DriverError({ message: String(error) }),
              }),
            {
              discard: true,
            },
          );
          const request = yield* fromListener<BrowserRequestInfo>((emit) => {
            const listener = (req: BrowserRequestInfo) => emit(req);
            requestListeners.add(listener);
            return () => requestListeners.delete(listener);
          }).pipe(
            Stream.filter((req) =>
              typeof matcher === "function" ? matcher(req) : matchUrl(matcher, req.url),
            ),
            Stream.take(1),
            Stream.runHead,
            Effect.timeoutOption(timeoutMs),
          );
          if (Option.isNone(request) || Option.isNone(request.value)) {
            return yield* new DriverError({
              message: `Timed out waiting for request after ${timeoutMs}ms`,
            });
          }
          return request.value.value;
        }),

      createIsolatedContext: (ctxOpts) =>
        Effect.gen(function* () {
          const runtimeContext = yield* Effect.context();
          const childEmulation =
            ctxOpts?.locale || ctxOpts?.userAgent
              ? {
                  ...options.emulation,
                  ...ifTruthy(ctxOpts.locale, (v) => ({ locale: v })),
                  ...ifTruthy(ctxOpts.userAgent, (v) => ({ userAgent: v })),
                }
              : options.emulation;
          const childDriver = yield* makeLightweightCdpDriver({
            ...options,
            cdpUrl: connectWsUrl ?? options.cdpUrl,
            useBrowserContexts: true,
            freshContextPerFlow: false,
            _markClosedOnKill: true,
            ...ifTruthy(ctxOpts?.viewport, (viewport) => ({ viewport })),
            ...ifDefined(ctxOpts?.deviceScaleFactor, (deviceScaleFactor) => ({
              deviceScaleFactor,
            })),
            ...ifDefined(ctxOpts?.mobile, (mobile) => ({ mobile })),
            ...ifDefined(ctxOpts?.isMobile, (isMobile) => ({ isMobile })),
            ...ifDefined(ctxOpts?.hasTouch, (hasTouch) => ({ hasTouch })),
            ...ifTruthy(ctxOpts?.httpCredentials, (httpCredentials) => ({ httpCredentials })),
            ...ifTruthy(childEmulation, (val) => ({ emulation: val })),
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
              new DriverError({ message: `CDP createIsolatedContext failed: ${formatError(e)}` }),
          ),
        ),

      saveAuthState: (path) =>
        Effect.tryPromise({
          try: async () => {
            const cookies = await (async () => {
              if (activeSlot?.browserContextId) {
                const storageRes = await cdpChannel
                  .sendCommand<{ cookies?: unknown[] }>(
                    "Storage.getCookies",
                    { browserContextId: activeSlot.browserContextId },
                    null,
                  )
                  .catch(() => null);
                if (Array.isArray(storageRes?.cookies)) return storageRes.cookies;
              }
              const res = await cdpChannel.sendCommand<{
                cookies?: unknown[];
              }>("Network.getCookies");
              return res.cookies ?? [];
            })();
            const originState = await cdpChannel
              .evaluate<{ origin: string; localStorage: Array<{ name: string; value: string }> }>(
                `(() => {
                  const entries = [];
                  try {
                    for (let i = 0; i < localStorage.length; i++) {
                      const k = localStorage.key(i);
                      if (k !== null) entries.push({ name: k, value: localStorage.getItem(k) ?? "" });
                    }
                  } catch {}
                  return { origin: window.location.origin, localStorage: entries };
                })()`,
              )
              .catch(() => null);
            const payload = {
              cookies,
              origins: originState && originState.origin !== "null" ? [originState] : [],
            };
            await writeFile(path, JSON.stringify(payload, null, 2), "utf8");
          },
          catch: (e) => new DriverError({ message: `CDP saveAuthState failed: ${formatError(e)}` }),
        }),

      loadAuthState: (path) =>
        Effect.tryPromise({
          try: async () => {
            if (useContexts) {
              const previousSlot = activeSlot;
              activeSlot = await createContextSlot(path);
              slotHasCustomStorageState = true;
              cdpChannel.setSessionId(activeSlot.sessionId);
              activeAuthenticatorId = activeSlot.authenticatorId;
              if (previousSlot) disposeSlotInBackground(previousSlot);
              return;
            }
            const state = await loadStorageStateFile(path);
            if (state?.cookies?.length) {
              await cdpChannel.sendCommand("Network.setCookies", { cookies: state.cookies });
            }
          },
          catch: (e) => new DriverError({ message: `CDP loadAuthState failed: ${formatError(e)}` }),
        }),

      enableVirtualAuthenticator: (opts) =>
        Effect.tryPromise({
          try: async () => {
            const authId = await attachVirtualAuthenticatorForSession(
              activeSlot?.sessionId ?? null,
              opts,
            );
            if (activeSlot) {
              setSlotAuthenticatorId(activeSlot, authId);
            } else {
              activeAuthenticatorId = authId;
            }
            return authId;
          },
          catch: (e) =>
            new DriverError({
              message: `CDP enableVirtualAuthenticator failed: ${formatError(e)}`,
            }),
        }),

      removeVirtualAuthenticator: (authenticatorId) =>
        Effect.tryPromise({
          try: async () => {
            const id = authenticatorId ?? activeAuthenticatorId;
            if (!id) return;
            await cdpChannel.sendCommand("WebAuthn.removeVirtualAuthenticator", {
              authenticatorId: id,
            });
            if (id === activeAuthenticatorId) activeAuthenticatorId = undefined;
            if (activeSlot) {
              if (activeSlot.authenticatorId === id) {
                activeSlot.authenticatorId = undefined;
              }
              for (const tab of activeSlot.tabs) {
                if (tab.authenticatorId === id) {
                  tab.authenticatorId = undefined;
                }
              }
            }
          },
          catch: (e) =>
            new DriverError({
              message: `CDP removeVirtualAuthenticator failed: ${formatError(e)}`,
            }),
        }),

      getVirtualCredentials: (authenticatorId) =>
        Effect.tryPromise({
          try: async () => {
            const id = authenticatorId ?? activeAuthenticatorId;
            if (!id) return [];
            const res = await cdpChannel.sendCommand<{ credentials?: VirtualCredential[] }>(
              "WebAuthn.getCredentials",
              {
                authenticatorId: id,
              },
            );
            return Array.isArray(res.credentials) ? res.credentials : [];
          },
          catch: (e) =>
            new DriverError({ message: `CDP getVirtualCredentials failed: ${formatError(e)}` }),
        }),

      addVirtualCredential: (credential: VirtualCredentialInput, authenticatorId?: string) =>
        Effect.tryPromise({
          try: async () => {
            let id = authenticatorId ?? activeAuthenticatorId;
            if (!id) {
              id = await attachVirtualAuthenticatorForSession(activeSlot?.sessionId ?? null);
              if (activeSlot) {
                setSlotAuthenticatorId(activeSlot, id);
              } else {
                activeAuthenticatorId = id;
              }
            }
            await cdpChannel.sendCommand("WebAuthn.addCredential", {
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
          },
          catch: (e) =>
            new DriverError({ message: `CDP addVirtualCredential failed: ${formatError(e)}` }),
        }),

      clearVirtualCredentials: (authenticatorId) =>
        Effect.tryPromise({
          try: async () => {
            const id = authenticatorId ?? activeAuthenticatorId;
            if (!id) return;
            await cdpChannel.sendCommand("WebAuthn.clearCredentials", { authenticatorId: id });
          },
          catch: (e) =>
            new DriverError({ message: `CDP clearVirtualCredentials failed: ${formatError(e)}` }),
        }),

      getConsoleLogs: () => Effect.succeed([...consoleLogs]),
      getJSErrors: () => Effect.succeed([...jsErrors]),

      getHAR: () => Effect.sync(() => har.toHAR()),

      // Same YAML as Playwright's locator.ariaSnapshot(); waits for the element like Playwright does.
      getAriaSnapshot: (selector, timeout) =>
        Effect.tryPromise({
          try: async () => {
            if (typeof selector === "object" && "point" in selector) {
              throw new Error("ARIA snapshots require a locator, not a point");
            }
            const expr = buildDomAriaSnapshotScript(selector);
            const deadline = Date.now() + (timeout ?? 5_000);
            for (;;) {
              const res = await cdpChannel.evaluate<{ ok: boolean; yaml?: string }>(expr);
              if (res.ok) return res.yaml ?? "";
              if (Date.now() >= deadline) throw new Error("no element matches the selector");
              await new Promise((r) => setTimeout(r, 50));
            }
          },
          catch: (e) =>
            new DriverError({ message: `CDP getAriaSnapshot failed: ${formatError(e)}` }),
        }),

      setNetworkConditions: (conditions: NetworkConditions) =>
        Effect.tryPromise({
          try: async () => {
            hasNetworkConditionsDirty = true;
            currentNetworkConditions = { ...conditions };
            // Apply to ALL tabs in the active browser context (3.16), and to their dedicated and
            // service workers (0.30.1): a worker's fetch is not covered by its page's emulation.
            const sessions = activeSlot
              ? Array.from(
                  new Set([
                    activeSlot.sessionId,
                    ...activeSlot.tabs.map((t) => t.sessionId),
                    ...workerSessions.keys(),
                  ]),
                )
              : [null as string | null, ...workerSessions.keys()];
            await Promise.all(
              sessions.map((sid) => applyNetworkConditionsToSession(sid, conditions)),
            );
          },
          catch: (e) =>
            new DriverError({ message: `CDP setNetworkConditions failed: ${formatError(e)}` }),
        }),

      uploadFile: (selector: Selector, filePath: UploadFileInput) =>
        Effect.tryPromise({
          try: async () => {
            const rawItems = Array.isArray(filePath) ? filePath : [filePath];
            const hasInMemoryPayload = rawItems.some((item) => typeof item !== "string");
            const expr = buildDomFindUploadTargetScript(selector);
            await cdpChannel.sendCommand("DOM.enable");
            await cdpChannel.sendCommand("DOM.getDocument", { depth: 0 }).catch(() => {});

            const envTimeout = Number(process.env["SPANA_UPLOAD_TIMEOUT_MS"]);
            const attachTimeout =
              Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : UPLOAD_ATTACH_TIMEOUT_MS;
            const deadline = Date.now() + attachTimeout;
            let objectId: string | undefined;
            while (Date.now() < deadline) {
              const evalRes = await cdpChannel.sendCommand<{ result?: { objectId?: string } }>(
                "Runtime.evaluate",
                {
                  expression: expr,
                  returnByValue: false,
                },
              );
              if (evalRes?.result?.objectId) {
                objectId = evalRes.result.objectId;
                break;
              }
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!objectId) {
              throw new Error(
                `No matching file input found within ${attachTimeout}ms for selector ${JSON.stringify(selector)}`,
              );
            }
            const isFileInput = await cdpChannel.sendCommand<{ result?: { value?: boolean } }>(
              "Runtime.callFunctionOn",
              {
                objectId,
                functionDeclaration:
                  "function() { return this.tagName === 'INPUT' && String(this.type).toLowerCase() === 'file'; }",
                returnByValue: true,
              },
            );
            if (isFileInput?.result?.value !== true) {
              // A button (or anything else) that opens a hidden file input: click it and fill the
              // file chooser it opens, as Playwright's waitForEvent("filechooser") + setFiles does.
              objectId = await objectIdOfFileChooserOpenedBy(
                objectId,
                selector,
                Math.min(attachTimeout, FILE_CHOOSER_TIMEOUT_MS),
              );
            }

            if (hasInMemoryPayload) {
              // Preserve explicit mimeType on in-memory UploadFilePayload items via DataTransfer + new File() (3.24)
              const serializedItems: Array<{ name: string; mimeType: string; bytes: number[] }> =
                await Promise.all(
                  rawItems.map(async (item) => {
                    if (typeof item === "string") {
                      const buf = await readFile(item);
                      const base = item.split(/[\\/]/).pop() || "upload.bin";
                      return {
                        name: base,
                        mimeType: "application/octet-stream",
                        bytes: Array.from(new Uint8Array(buf)),
                      };
                    }
                    return {
                      name: item.name || "upload.bin",
                      mimeType: item.mimeType || "application/octet-stream",
                      bytes: Array.from(new Uint8Array(item.buffer)),
                    };
                  }),
                );
              await cdpChannel.sendCommand("Runtime.callFunctionOn", {
                objectId,
                functionDeclaration: `function(items) {
                  var dt = new DataTransfer();
                  for (var i = 0; i < items.length; i++) {
                    var it = items[i];
                    var f = new File([new Uint8Array(it.bytes)], it.name, { type: it.mimeType });
                    dt.items.add(f);
                  }
                  this.files = dt.files;
                  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
                  this.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
                }`,
                arguments: [{ value: serializedItems }],
                returnByValue: true,
              });
              return;
            }

            const files = rawItems.filter((item): item is string => typeof item === "string");
            const nodeRes = await cdpChannel
              .sendCommand<{ nodeId?: number }>("DOM.requestNode", { objectId })
              .catch(() => ({ nodeId: undefined }));
            if (nodeRes?.nodeId && nodeRes.nodeId > 0) {
              await cdpChannel.sendCommand("DOM.setFileInputFiles", {
                nodeId: nodeRes.nodeId,
                files,
              });
            } else {
              await cdpChannel.sendCommand("DOM.setFileInputFiles", {
                objectId,
                files,
              });
            }
          },
          catch: (e) => new DriverError({ message: `CDP uploadFile failed: ${formatError(e)}` }),
        }),

      downloadFile: (destPath: string) =>
        Effect.tryPromise({
          try: async () => {
            await ensureDownloadBehaviorForActiveContext();
            const downloaded =
              completedDownloads.shift() ??
              (await new Promise<CompletedCdpDownload>((resolve, reject) => {
                const timer = setTimeout(() => {
                  reject(new Error("Timed out waiting for CDP file download"));
                }, 15_000);
                downloadWaiters.push({
                  resolve: (entry) => {
                    clearTimeout(timer);
                    resolve(entry);
                  },
                  reject: (err) => {
                    clearTimeout(timer);
                    reject(err);
                  },
                });
              }));
            await copyFile(downloaded.filePath, destPath);
          },
          catch: (e) => new DriverError({ message: `CDP downloadFile failed: ${formatError(e)}` }),
        }),

      dragAndDrop: (fromX: number, fromY: number, toX: number, toY: number, steps = 10) =>
        Effect.tryPromise({
          try: async () => {
            // Move real pointer to source first so hover-revealed drag handles stay mounted,
            // then check + start HTML5 Drag and Drop (`draggable="true"`) in a single evaluate.
            await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: fromX,
              y: fromY,
              modifiers: heldModifiers,
              pointerType: "mouse",
            });
            const startedHtml5Drag = await cdpChannel
              .evaluate<boolean>(
                `((fx, fy) => {
                  const hit = document.elementFromPoint(fx, fy);
                  const src = hit && hit.closest ? hit.closest('[draggable="true"]') : null;
                  if (!src) return false;
                  const dt = new DataTransfer();
                  window.__spanaDragState = { src, dt };
                  src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, clientX: fx, clientY: fy, dataTransfer: dt }));
                  return true;
                })(${fromX}, ${fromY})`,
              )
              .catch(() => false);
            if (startedHtml5Drag) {
              await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: toX,
                y: toY,
                modifiers: heldModifiers,
                pointerType: "mouse",
              });
              await cdpChannel.evaluate(
                `(async (tx, ty) => {
                  await new Promise((r) => requestAnimationFrame(r));
                  const st = window.__spanaDragState;
                  delete window.__spanaDragState;
                  if (!st) return false;
                  const dst = document.elementFromPoint(tx, ty) || document.body;
                  dst.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  dst.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  dst.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  st.src.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  return true;
                })(${toX}, ${toY})`,
              );
              lastMouseX = toX;
              lastMouseY = toY;
              return;
            }
            const totalSteps = Math.max(1, Math.round(steps));
            // Pipeline press + intermediate moves + release in FIFO order over CDP (~1 RTT instead of ~12 frames).
            const dragEvents: Array<Promise<unknown>> = [
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: fromX,
                y: fromY,
                button: "left",
                buttons: 1,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            ];
            for (let i = 1; i <= totalSteps; i++) {
              const t = i / totalSteps;
              dragEvents.push(
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: fromX + (toX - fromX) * t,
                  y: fromY + (toY - fromY) * t,
                  button: "left",
                  buttons: 1,
                  modifiers: heldModifiers,
                  pointerType: "mouse",
                }),
              );
            }
            dragEvents.push(
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: toX,
                y: toY,
                button: "left",
                buttons: 0,
                clickCount: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            );
            await Promise.all(dragEvents);
            lastMouseX = toX;
            lastMouseY = toY;
          },
          catch: (e) => new DriverError({ message: `CDP dragAndDrop failed: ${formatError(e)}` }),
        }),

      setViewport: (viewport) =>
        Effect.tryPromise({
          try: async () => {
            width = viewport.width;
            height = viewport.height;
            const wasMobileOrTouch = currentMobile || currentHasTouch;
            const nextDpr = viewport.deviceScaleFactor ?? currentDeviceScaleFactor;
            const nextMobile = viewport.isMobile ?? viewport.mobile ?? currentMobile;
            const nextHasTouch =
              viewport.hasTouch ??
              (viewport.isMobile !== undefined || viewport.mobile !== undefined
                ? nextMobile
                : currentHasTouch);
            currentDeviceScaleFactor = nextDpr;
            currentMobile = nextMobile;
            currentHasTouch = nextHasTouch;
            hasDeviceMetricsDirty = true;
            if (
              nextMobile !== initialMobile ||
              nextHasTouch !== initialHasTouch ||
              wasMobileOrTouch !== (initialMobile || initialHasTouch) ||
              viewport.hasTouch !== undefined ||
              viewport.mobile !== undefined ||
              viewport.isMobile !== undefined
            ) {
              hasTouchEmulationDirty = true;
            }
            if (wasMobileOrTouch && !nextMobile && !nextHasTouch) {
              await cdpChannel
                .sendCommand("Emulation.clearDeviceMetricsOverride", {})
                .catch(() => {});
              await cdpChannel
                .sendCommand("Emulation.setTouchEmulationEnabled", {
                  enabled: false,
                })
                .catch(() => {});
              await cdpChannel
                .sendCommand("Emulation.setEmitTouchEventsForMouse", {
                  enabled: false,
                  configuration: "desktop",
                })
                .catch(() => {});
            }
            await cdpChannel.sendCommand("Emulation.setDeviceMetricsOverride", {
              width: viewport.width,
              height: viewport.height,
              deviceScaleFactor: nextDpr,
              mobile: nextMobile,
            });
            if (nextHasTouch) {
              await cdpChannel
                .sendCommand("Emulation.setTouchEmulationEnabled", {
                  enabled: true,
                  maxTouchPoints: 5,
                })
                .catch(() => {});
            } else if (!wasMobileOrTouch && viewport.hasTouch === false) {
              await cdpChannel
                .sendCommand("Emulation.clearDeviceMetricsOverride", {})
                .catch(() => {});
              await cdpChannel
                .sendCommand("Emulation.setTouchEmulationEnabled", {
                  enabled: false,
                })
                .catch(() => {});
              await cdpChannel
                .sendCommand("Emulation.setEmitTouchEventsForMouse", {
                  enabled: false,
                  configuration: "desktop",
                })
                .catch(() => {});
              await cdpChannel.sendCommand("Emulation.setDeviceMetricsOverride", {
                width: viewport.width,
                height: viewport.height,
                deviceScaleFactor: nextDpr,
                mobile: nextMobile,
              });
            }
          },
          catch: (e) => new DriverError({ message: `CDP setViewport failed: ${formatError(e)}` }),
        }),

      // Same rule as the Playwright driver: swap width and height when they disagree with the asked orientation.
      setOrientation: (orientation) =>
        Effect.tryPromise({
          try: async () => {
            if (
              (orientation === "portrait" && width > height) ||
              (orientation === "landscape" && height > width)
            ) {
              [width, height] = [height, width];
              hasDeviceMetricsDirty = true;
              await cdpChannel.sendCommand("Emulation.setDeviceMetricsOverride", {
                width,
                height,
                deviceScaleFactor: currentDeviceScaleFactor,
                mobile: currentMobile,
                screenOrientation:
                  orientation === "portrait"
                    ? { type: "portraitPrimary", angle: 0 }
                    : { type: "landscapePrimary", angle: 90 },
              });
            }
          },
          catch: (e) =>
            new DriverError({ message: `CDP setOrientation failed: ${formatError(e)}` }),
        }),

      setEmulation: (emulationOpts: BrowserEmulationOptions) =>
        Effect.tryPromise({
          try: async () => {
            const features: Array<{ name: string; value: string }> = [];
            if (emulationOpts.colorScheme !== undefined) {
              hasEmulatedMediaDirty = true;
              features.push({
                name: "prefers-color-scheme",
                value:
                  emulationOpts.colorScheme === "no-preference" ? "" : emulationOpts.colorScheme,
              });
            }
            if (emulationOpts.reducedMotion !== undefined) {
              hasEmulatedMediaDirty = true;
              features.push({
                name: "prefers-reduced-motion",
                value:
                  emulationOpts.reducedMotion === "no-preference"
                    ? ""
                    : emulationOpts.reducedMotion,
              });
            }
            const emuOps: Array<Promise<unknown>> = [];
            if (features.length > 0) {
              emuOps.push(cdpChannel.sendCommand("Emulation.setEmulatedMedia", { features }));
            }
            if (emulationOpts.userAgent !== undefined) {
              hasUserAgentDirty = true;
              activeUserAgent = emulationOpts.userAgent;
            }
            if (emulationOpts.locale !== undefined) {
              hasLocaleDirty = true;
              hasUserAgentDirty = true;
              activeLocale = emulationOpts.locale;
              emuOps.push(
                cdpChannel
                  .sendCommand("Emulation.setLocaleOverride", { locale: emulationOpts.locale })
                  .catch(() => {}),
              );
            }
            if (emulationOpts.timezoneId !== undefined) {
              hasTimezoneDirty = true;
              emuOps.push(
                cdpChannel
                  .sendCommand("Emulation.setTimezoneOverride", {
                    timezoneId: emulationOpts.timezoneId,
                  })
                  .catch(() => {}),
              );
            }
            if (emulationOpts.locale !== undefined || emulationOpts.userAgent !== undefined) {
              const effectiveUa = await resolveEffectiveUserAgent(
                activeSlot?.sessionId ?? null,
                emulationOpts.userAgent,
              );
              const acceptLanguage = buildAcceptLanguage(activeLocale);
              emuOps.push(
                cdpChannel
                  .sendCommand("Emulation.setUserAgentOverride", {
                    userAgent: effectiveUa,
                    ...ifTruthy(acceptLanguage, (v) => ({ acceptLanguage: v })),
                  })
                  .catch(() => {}),
              );
            }
            if (emuOps.length > 0) {
              await Promise.all(emuOps);
            }
          },
          catch: (e) => new DriverError({ message: `CDP setEmulation failed: ${formatError(e)}` }),
        }),

      setDialogHandler: (handler) =>
        Effect.sync(() => {
          dialogHandler = handler;
        }),

      getClipboard: () =>
        Effect.tryPromise({
          try: async () => {
            if (activeSlot?.browserContextId) {
              await grantPermissionsMerged(["clipboardReadWrite", "clipboardSanitizedWrite"]).catch(
                () => {},
              );
            }
            const res = await cdpChannel.sendCommand<{ result?: { value?: unknown } }>(
              "Runtime.evaluate",
              {
                expression: `(async () => {
                if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
                  try { return await navigator.clipboard.readText(); } catch {}
                }
                return typeof window.__spanaClipboardText === "string" ? window.__spanaClipboardText : "";
              })()`,
                awaitPromise: true,
                returnByValue: true,
                userGesture: true,
              },
            );
            return typeof res.result?.value === "string" ? res.result.value : "";
          },
          catch: (e) => new DriverError({ message: `CDP getClipboard failed: ${formatError(e)}` }),
        }),

      setClipboard: (text: string) =>
        Effect.tryPromise({
          try: async () => {
            if (activeSlot?.browserContextId) {
              await grantPermissionsMerged(["clipboardReadWrite", "clipboardSanitizedWrite"]).catch(
                () => {},
              );
            }
            const encoded = JSON.stringify(text);
            await cdpChannel.sendCommand("Runtime.evaluate", {
              expression: `(async (txt) => {
                window.__spanaClipboardText = txt;
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                  try { await navigator.clipboard.writeText(txt); return; } catch {}
                }
              })(${encoded})`,
              awaitPromise: true,
              returnByValue: true,
              userGesture: true,
            });
          },
          catch: (e) => new DriverError({ message: `CDP setClipboard failed: ${formatError(e)}` }),
        }),

      waitForDownload: (triggerFn, dlOpts) =>
        Effect.tryPromise({
          try: async (): Promise<BrowserDownloadInfo> => {
            const timeoutMs = dlOpts?.timeout ?? 15_000;
            await ensureDownloadBehaviorForActiveContext();
            let timer: ReturnType<typeof setTimeout> | undefined;
            let waiterEntry:
              | {
                  resolve: (dl: CompletedCdpDownload) => void;
                  reject: (err: Error) => void;
                }
              | undefined;
            const cleanup = () => {
              if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
              }
              if (waiterEntry) {
                const idx = downloadWaiters.indexOf(waiterEntry);
                if (idx >= 0) downloadWaiters.splice(idx, 1);
                waiterEntry = undefined;
              }
            };
            const downloadPromise = new Promise<CompletedCdpDownload>((resolve, reject) => {
              timer = setTimeout(() => {
                cleanup();
                reject(new Error(`Timed out waiting for download after ${timeoutMs}ms`));
              }, timeoutMs);
              waiterEntry = {
                resolve: (entry) => {
                  cleanup();
                  resolve(entry);
                },
                reject: (err) => {
                  cleanup();
                  reject(err);
                },
              };
              downloadWaiters.push(waiterEntry);
            });
            downloadPromise.catch(handledByLaterAwait);
            let entry: CompletedCdpDownload;
            try {
              await triggerFn();
              entry = await downloadPromise;
            } finally {
              cleanup();
            }
            return {
              suggestedFilename: entry.suggestedFilename,
              path: entry.filePath,
              url: entry.url,
              text: () => readFile(entry.filePath, "utf8"),
              bytes: async () => new Uint8Array(await readFile(entry.filePath)),
              saveAs: async (destPath: string) => {
                await copyFile(entry.filePath, destPath);
              },
            };
          },
          catch: (e) =>
            new DriverError({ message: `CDP waitForDownload failed: ${formatError(e)}` }),
        }),

      newTab: (url?: string) =>
        Effect.tryPromise({
          try: async () => {
            if (!activeSlot) {
              throw new Error("newTab() requires browser-context mode (engine: 'cdp')");
            }
            const targetUrl = url ? await resolveUrlAsync(url) : "about:blank";
            const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
              "Target.createTarget",
              {
                url: targetUrl,
                browserContextId: activeSlot.browserContextId,
              },
              null,
            );
            // Target.setAutoAttach may have already attached & pushed this targetId — reuse it instead of duplicating! (1.26)
            const autoTracked = activeSlot.tabs.find((t) => t.targetId === targetRes.targetId);
            let sessionId = autoTracked?.sessionId;
            if (!sessionId) {
              const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
                "Target.attachToTarget",
                { targetId: targetRes.targetId, flatten: true },
                null,
              );
              sessionId = attachRes.sessionId;
            }
            const authenticatorId = await configureSession(sessionId, options.storageState, true);
            const existingAfter = activeSlot.tabs.find((t) => t.targetId === targetRes.targetId);
            const tabId = existingAfter?.tabId ?? `tab-${nextTabSeq++}`;
            const tabEntry: CdpTabEntry = {
              tabId,
              targetId: targetRes.targetId,
              sessionId,
              authenticatorId,
            };
            // Deduplicate by targetId so closeTab() never picks a duplicate entry for the closing target
            activeSlot.tabs = [
              ...activeSlot.tabs.filter((t) => t.targetId !== targetRes.targetId),
              tabEntry,
            ];
            activateSlotTab(activeSlot, tabEntry);
            return tabId;
          },
          catch: (e) => new DriverError({ message: `CDP newTab failed: ${formatError(e)}` }),
        }),

      switchToTab: (index: number) =>
        Effect.tryPromise({
          try: async () => {
            if (!activeSlot || !activeSlot.tabs[index]) {
              throw new Error(`Tab index ${index} is out of range.`);
            }
            const target = activeSlot.tabs[index];
            activateSlotTab(activeSlot, target);
            await cdpChannel
              .sendCommand("Target.activateTarget", { targetId: target.targetId }, null)
              .catch(() => {});
          },
          catch: (e) => new DriverError({ message: `CDP switchToTab failed: ${formatError(e)}` }),
        }),

      closeTab: () =>
        Effect.tryPromise({
          try: async () => {
            if (!activeSlot) return;
            if (activeSlot.tabs.length <= 1) {
              await navigate("about:blank");
              return;
            }
            const idx = activeSlot.tabs.findIndex((t) => t.sessionId === activeSlot!.sessionId);
            const closing = activeSlot.tabs[idx >= 0 ? idx : activeSlot.tabs.length - 1]!;
            activeSlot.tabs = activeSlot.tabs.filter(
              (t) => t.targetId !== closing.targetId && t.sessionId !== closing.sessionId,
            );
            if (activeSlot.tabs.length === 0) {
              // Ensure tab-0 always exists if all entries pointed at the same targetId
              const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
                "Target.createTarget",
                {
                  url: "about:blank",
                  browserContextId: activeSlot.browserContextId,
                  width: initialWidth,
                  height: initialHeight,
                },
                null,
              );
              const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
                "Target.attachToTarget",
                { targetId: targetRes.targetId, flatten: true },
                null,
              );
              const authenticatorId = await configureSession(
                attachRes.sessionId,
                options.storageState,
                true,
              );
              activeSlot.tabs = [
                {
                  tabId: `tab-${nextTabSeq++}`,
                  targetId: targetRes.targetId,
                  sessionId: attachRes.sessionId,
                  authenticatorId,
                },
              ];
            }
            const fallback =
              activeSlot.tabs[Math.max(0, Math.min(idx - 1, activeSlot.tabs.length - 1))]!;
            activateSlotTab(activeSlot, fallback);
            await cdpChannel
              .sendCommand("Target.closeTarget", { targetId: closing.targetId }, null)
              .catch(() => {});
          },
          catch: (e) => new DriverError({ message: `CDP closeTab failed: ${formatError(e)}` }),
        }),

      getTabIds: () =>
        Effect.sync(() => (activeSlot ? activeSlot.tabs.map((t) => t.tabId) : ["tab-1"])),
    };

    return service;
  }).pipe(Effect.withSpan("Spana.makeLightweightCdpDriver"));
}

export function createLightweightCdpDriver(
  options: LightweightCdpDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return makeLightweightCdpDriver(options);
}
