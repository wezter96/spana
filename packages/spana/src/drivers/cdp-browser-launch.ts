import { whenItems, whenItemsLazy, whenObj } from "../core/compact.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asOptString, isRecord } from "../core/type-guards.js";
import {
  getHealthyWarmDaemon,
  registerWarmDaemon,
  spawnWarmDaemonReaper,
  touchWarmDaemon,
  withWarmDaemonLaunchLock,
} from "../runtime/daemon-manager.js";
import { applyExtensionChromeArgs, resolveBrowserExtensions } from "./browser-extensions.js";
import {
  headlessShellParityArgs,
  isHeadlessShellPath,
  resolveChromiumBinary,
  type ChromiumBinaryChoice,
} from "./chromium-binary.js";
import { resolveChromiumGpuArgs, type WebGpuMode } from "./wasm-utils.js";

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

interface BoundDevToolsEndpoint {
  port: number;
  wsPath: string;
  browserWsUrl: string;
  httpEndpoint: string;
}

interface ChildExitState {
  exited: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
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

export async function fetchBrowserWsUrl(httpEndpoint: string, timeoutMs = 10_000): Promise<string> {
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

function formatPrematureExitHint(tail: string): string {
  if (/no usable sandbox/i.test(tail)) {
    return '\nHint: Chromium\'s OS sandbox is blocked on this host (common on Ubuntu 23.10+ / GitHub Actions with AppArmor unprivileged userns restrictions). Either keep `execution.web.chromiumSandbox: false` (default), add `execution.web.args: ["--no-sandbox"]`, or allow unprivileged user namespaces via `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.';
  }
  if (/error while loading shared libraries/i.test(tail)) {
    return "\nHint: this Linux host is missing Chrome's system libraries. Run `sudo npx spana install --with-deps headless-shell` (Debian/Ubuntu), or install them with your package manager.";
  }
  return "";
}

function parseActivePortFile(activePortFile: string): { port: number; wsPath: string } | null {
  const lines = readFileSync(activePortFile, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const port = Number.parseInt(lines[0] ?? "", 10);
  const wsPath = lines[1] ?? "";
  if (!Number.isFinite(port) || port <= 0 || !wsPath.startsWith("/")) {
    return null;
  }
  return { port, wsPath };
}

async function tryReadActivePortEndpoint(
  activePortFile: string,
): Promise<BoundDevToolsEndpoint | null> {
  if (!existsSync(activePortFile)) return null;
  try {
    const parsed = parseActivePortFile(activePortFile);
    if (!parsed) return null;
    const { port, wsPath } = parsed;
    const httpEndpoint = `http://127.0.0.1:${port}`;
    const res = await fetch(`${httpEndpoint}/json/version`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const wsUrl =
      (isRecord(data) ? asOptString(data["webSocketDebuggerUrl"]) : undefined) ??
      `ws://127.0.0.1:${port}${wsPath}`;
    if (wsUrl.includes(wsPath) || wsUrl.startsWith(`ws://127.0.0.1:${port}/`)) {
      return { port, wsPath, browserWsUrl: wsUrl, httpEndpoint };
    }
  } catch {
    // file still being written or HTTP endpoint booting
  }
  return null;
}

async function waitForDevToolsActivePort(
  userDataDir: string,
  child: ChildProcess,
  getExitInfo: () => ChildExitState,
  getStderr: () => string,
  timeoutMs: number,
  isCancelled: () => boolean = () => false,
): Promise<BoundDevToolsEndpoint> {
  const activePortFile = join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline && !isCancelled()) {
    const exit = getExitInfo();
    if (exit.exited) {
      const tail = getStderr().trim();
      const hint = formatPrematureExitHint(tail);
      throw new Error(
        `Direct CDP browser exited prematurely (code=${exit.code}, signal=${exit.signal})${hint}${tail ? `\nstderr:\n${tail}` : ""}`,
      );
    }

    const endpoint = await tryReadActivePortEndpoint(activePortFile);
    if (endpoint) return endpoint;
    if (isCancelled()) return new Promise(() => {});
    await new Promise((r) => setTimeout(r, 40));
  }
  if (isCancelled()) return new Promise(() => {});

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

function startWarmKeepAlive(daemonKey: string): () => Promise<void> {
  const timer = setInterval(() => touchWarmDaemon("chromium", daemonKey), 60_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    touchWarmDaemon("chromium", daemonKey);
  };
}

async function tryAttachExistingWarmBrowser(
  options: DirectCdpBrowserLaunchOptions,
  daemonKey: string,
): Promise<DirectCdpBrowserHandle | null> {
  if (!options.warmBrowser) return null;
  const existing = await getHealthyWarmDaemon("chromium", daemonKey, {
    statusPath: "/json/version",
    stateFile: options.daemonStateFile,
  });
  if (!existing) return null;
  const httpEndpoint = `http://${existing.host}:${existing.port}`;
  try {
    const browserWsUrl = await fetchBrowserWsUrl(httpEndpoint, 1500);
    return {
      httpEndpoint,
      browserWsUrl,
      reused: true,
      pid: existing.pid,
      close: startWarmKeepAlive(daemonKey),
    };
  } catch {
    return null;
  }
}

function prepareLaunchProfile(
  options: DirectCdpBrowserLaunchOptions,
  execPath: string,
): { rawTmp: string; safeTmpDir: string; userDataDir: string; chromeArgs: string[] } {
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
  return { rawTmp, safeTmpDir, userDataDir, chromeArgs };
}

function attachChildProcessWatchers(child: ChildProcess): {
  stderrWsPromise: Promise<BoundDevToolsEndpoint>;
  exitPromise: Promise<void>;
  getExitState: () => ChildExitState;
  getStderr: () => string;
} {
  let stderrBuf = "";
  const MAX_STDERR = 8192;
  let resolveStderrWs: ((bound: BoundDevToolsEndpoint) => void) | undefined;
  const stderrWsPromise = new Promise<BoundDevToolsEndpoint>((resolve) => {
    resolveStderrWs = resolve;
  });

  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (stderrBuf.length > MAX_STDERR) {
      stderrBuf = stderrBuf.slice(-MAX_STDERR);
    }
    if (!resolveStderrWs) return;
    const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)(\/[^\s]+))/.exec(stderrBuf);
    if (m?.[1] && m[2] && m[3]) {
      const browserWsUrl = m[1];
      const port = Number.parseInt(m[2], 10);
      const wsPath = m[3];
      const done = resolveStderrWs;
      resolveStderrWs = undefined;
      done({ port, wsPath, browserWsUrl, httpEndpoint: `http://127.0.0.1:${port}` });
    }
  });

  let exitState: ChildExitState = { exited: false, code: null, signal: null };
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

  return {
    stderrWsPromise,
    exitPromise,
    getExitState: () => exitState,
    getStderr: () => stderrBuf,
  };
}

function finalizeWarmChildProcess(
  options: DirectCdpBrowserLaunchOptions,
  daemonKey: string,
  child: ChildProcess,
  port: number,
  userDataDir: string,
): () => Promise<void> {
  child.stderr?.removeAllListeners("data");
  child.stderr?.destroy();
  child.unref();
  registerWarmDaemon(
    {
      kind: "chromium",
      deviceId: daemonKey,
      host: "127.0.0.1",
      port,
      pid: child.pid,
      userDataDir,
      startedAt: new Date().toISOString(),
    },
    options.daemonStateFile,
  );
  if (!options.daemonStateFile) spawnWarmDaemonReaper("chromium", daemonKey);
  return startWarmKeepAlive(daemonKey);
}

function createChildBrowserCloser(
  child: ChildProcess,
  userDataDir: string,
  getExitState: () => ChildExitState,
  exitPromise: Promise<void>,
  releaseWarm: (() => Promise<void>) | undefined,
): () => Promise<void> {
  return async () => {
    if (releaseWarm) return releaseWarm();
    if (!getExitState().exited) {
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 500))]);
      if (!getExitState().exited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 150))]);
      }
    }
    rmSync(userDataDir, { recursive: true, force: true });
  };
}

async function launchDirectCdpBrowserUnlocked(
  options: DirectCdpBrowserLaunchOptions,
): Promise<DirectCdpBrowserHandle> {
  const { execPath, daemonKey } = await warmLaunchIdentity(options);
  const launchTimeoutMs = options.launchTimeout ?? 30_000;
  const reusedHandle = await tryAttachExistingWarmBrowser(options, daemonKey);
  if (reusedHandle) return reusedHandle;

  const { rawTmp, safeTmpDir, userDataDir, chromeArgs } = prepareLaunchProfile(options, execPath);
  const child: ChildProcess = spawn(execPath, chromeArgs, {
    detached: Boolean(options.warmBrowser),
    stdio: ["ignore", "ignore", "pipe"],
    ...whenObj(safeTmpDir !== rawTmp, { env: { ...process.env, TMPDIR: safeTmpDir } }),
  });

  const { stderrWsPromise, exitPromise, getExitState, getStderr } =
    attachChildProcessWatchers(child);

  let bound: BoundDevToolsEndpoint;
  let activePortCancelled = false;
  try {
    bound = await Promise.race([
      stderrWsPromise,
      waitForDevToolsActivePort(
        userDataDir,
        child,
        getExitState,
        getStderr,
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

  const releaseWarm = options.warmBrowser
    ? finalizeWarmChildProcess(options, daemonKey, child, bound.port, userDataDir)
    : undefined;

  return {
    httpEndpoint: bound.httpEndpoint,
    browserWsUrl: bound.browserWsUrl,
    reused: Boolean(options.warmBrowser),
    pid: child.pid,
    close: createChildBrowserCloser(child, userDataDir, getExitState, exitPromise, releaseWarm),
  };
}
