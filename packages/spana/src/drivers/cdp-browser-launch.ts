import { chromiumPipe } from "../channels/cdp-pipe.js";
import { CdpDomChannel, CdpWebSocketMultiplexer } from "../channels/cdp-client.js";
import { Effect, Option, Schedule, Schema } from "effect";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ifDefined, whenItems, whenItemsLazy, whenObj } from "../core/compact.js";
import { trackLiveProcess, untrackLiveProcess } from "../core/live-processes.js";
import { runEffectPromise } from "../effect/runtime.js";
import { DriverError } from "../errors.js";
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
  pipe?: boolean;
  /**
   * Explicit Chromium/Chrome binary path. Omitted: `chrome-headless-shell` for headless runs (see
   * `chromiumBinary`), else Playwright's cached Chromium or system Chrome.
   */
  executablePath?: string | undefined;
  /** Which Chromium binary to launch when `executablePath` is omitted (default `"auto"`). */
  chromiumBinary?: ChromiumBinaryChoice | undefined;
  /** Run headless (default: true). */
  headless?: boolean | undefined;
  /** Enable Chromium OS sandbox (default: false — passes `--no-sandbox` for Ubuntu 23.10+/CI compatibility). */
  chromiumSandbox?: boolean | undefined;
  /** Reuse a detached warm Chromium daemon across CLI runs. */
  warmBrowser?: boolean;
  /** Isolation scope key for warm Chromium daemon (defaults to cwd hash). */
  warmBrowserScope?: string;
  /** Optional custom daemon state file path. */
  daemonStateFile?: string | undefined;
  /** Unpacked browser extension directories to load into Chromium. */
  extensions?: string[] | undefined;
  /** GPU rendering mode (`"auto" | "swiftshader" | "hardware" | "disabled"`). */
  gpu?: WebGpuMode | undefined;
  /** Enable WebGPU flags (`--enable-unsafe-webgpu`, deterministic SwiftShader when headless). */
  webgpu?: boolean | undefined;
  /** Extra Chrome launch flags. */
  args?: string[] | undefined;
  /** Browser startup timeout in ms (default: 30_000). */
  launchTimeout?: number | undefined;
  /**
   * Open Chromium's startup `about:blank` window (default: false). Spana drives its own browser
   * contexts, so the extra window only cost a renderer (~25–50 MiB headed). Set true when another
   * client expects a page in the default context.
   */
  startupWindow?: boolean;
}

export interface DirectCdpBrowserHandle {
  pipeMux?: CdpWebSocketMultiplexer;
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

interface PreparedLaunchProfile {
  rawTmp: string;
  safeTmpDir: string;
  userDataDir: string;
  chromeArgs: string[];
}

interface ChildProcessWatchers {
  stderrWsPromise: Promise<BoundDevToolsEndpoint>;
  exitPromise: Promise<void>;
  getExitState: () => ChildExitState;
  getStderr: () => string;
}

interface ActivePortWaitContext {
  activePortFile: string;
  child: ChildProcess;
  watchers: ChildProcessWatchers;
  deadline: number;
  timeoutMs: number;
  isCancelled: () => boolean;
}

const CdpVersionFromJson = Schema.fromJsonString(
  Schema.Struct({ webSocketDebuggerUrl: Schema.optional(Schema.String) }),
);

const DISABLED_CHROMIUM_FEATURES =
  "Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints," +
  "AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades," +
  "HttpsFirstBalancedModeAutoEnable,LensOverlay,PaintHolding,ThirdPartyStoragePartitioning," +
  "AvoidCorsURLLoaderRestartOnRedirect,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch";

const BASE_AUTOMATION_FLAGS = (
  "--no-first-run --no-default-browser-check --password-store=basic --use-mock-keychain " +
  "--no-service-autorun --disable-background-networking --disable-background-timer-throttling " +
  "--disable-backgrounding-occluded-windows --disable-breakpad --disable-component-update " +
  "--disable-renderer-backgrounding --disable-ipc-flooding-protection --disable-hang-monitor " +
  "--disable-default-apps --disable-extensions --disable-sync"
).split(" ");

// Match Playwright's launch: without these Chromium runs two component-extension service workers,
// field-trial features and extra renderers (~110 MiB).
const EXTRA_PLAYWRIGHT_PARITY_FLAGS =
  `--metrics-recording-only --disable-component-extensions-with-background-pages --disable-field-trial-config --disable-features=${DISABLED_CHROMIUM_FEATURES}`.split(
    " ",
  );

const toDriverError = (cause: unknown): DriverError => new DriverError({ message: String(cause) });

function resolveDirectCdpScopeKey(scope?: string): string {
  const trimmed = scope?.trim();
  return trimmed || `cdp-${createHash("sha256").update(process.cwd()).digest("hex").slice(0, 10)}`;
}

function resolvePlatformChromeCandidates(platform: NodeJS.Platform): readonly string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (platform === "linux") {
    return [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ];
  }
  return [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
}

function resolveChromiumExecutable(explicit?: string): string {
  if (explicit && existsSync(explicit)) return explicit;
  return (
    resolvePlatformChromeCandidates(process.platform).find((path) => existsSync(path)) ??
    explicit ??
    "google-chrome"
  );
}

async function fetchVersionWsUrl(
  httpEndpoint: string,
  requestTimeoutMs: number,
): Promise<{ ok: boolean; wsUrl: string | undefined }> {
  const res = await fetch(`${httpEndpoint}/json/version`, {
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!res.ok) return { ok: false, wsUrl: undefined };
  const decoded = Schema.decodeOption(CdpVersionFromJson)(await res.text());
  return {
    ok: true,
    wsUrl: Option.isSome(decoded) ? decoded.value.webSocketDebuggerUrl : undefined,
  };
}

function pollBrowserWsUrlOption(
  httpEndpoint: string,
  timeoutMs: number,
): Effect.Effect<Option.Option<string>, DriverError> {
  return Effect.tryPromise({
    try: async () => {
      const version = await fetchVersionWsUrl(httpEndpoint, 500);
      if (!version.ok || !version.wsUrl) throw new Error("CDP /json/version not ready");
      return version.wsUrl;
    },
    catch: toDriverError,
  }).pipe(Effect.retry(Schedule.spaced("50 millis")), Effect.timeoutOption(timeoutMs));
}

export async function fetchBrowserWsUrl(httpEndpoint: string, timeoutMs = 10_000): Promise<string> {
  const found = await runEffectPromise(pollBrowserWsUrlOption(httpEndpoint, timeoutMs));
  if (Option.isSome(found)) return found.value;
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

export function parseActivePortContents(contents: string): { port: number; wsPath: string } | null {
  const [portLine, wsPath = ""] = contents
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!/^\d+$/.test(portLine ?? "")) return null;
  const port = Number(portLine);
  return !Number.isSafeInteger(port) || port <= 0 || port > 65535 || !wsPath.startsWith("/")
    ? null
    : { port, wsPath };
}

function parseActivePortFile(activePortFile: string): { port: number; wsPath: string } | null {
  return parseActivePortContents(readFileSync(activePortFile, "utf8"));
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
    const version = await fetchVersionWsUrl(httpEndpoint, 1000);
    if (!version.ok) return null;
    const wsUrl = version.wsUrl ?? `ws://127.0.0.1:${port}${wsPath}`;
    if (wsUrl.includes(wsPath) || wsUrl.startsWith(`ws://127.0.0.1:${port}/`)) {
      return { port, wsPath, browserWsUrl: wsUrl, httpEndpoint };
    }
  } catch {
    // file still being written or HTTP endpoint booting
  }
  return null;
}

async function pollActivePortEndpoint(ctx: ActivePortWaitContext): Promise<BoundDevToolsEndpoint> {
  if (ctx.isCancelled()) return new Promise(() => {});
  const exit = ctx.watchers.getExitState();
  if (exit.exited) {
    const tail = ctx.watchers.getStderr().trim();
    throw new Error(
      `Direct CDP browser exited prematurely (code=${exit.code}, signal=${exit.signal})${formatPrematureExitHint(tail)}${tail ? `\nstderr:\n${tail}` : ""}`,
    );
  }
  const endpoint = await tryReadActivePortEndpoint(ctx.activePortFile);
  if (endpoint) return endpoint;
  if (ctx.isCancelled()) return new Promise(() => {});
  if (Date.now() >= ctx.deadline) {
    const tail = ctx.watchers.getStderr().trim();
    throw new Error(
      `Direct CDP browser did not expose DevToolsActivePort / /json/version within ${ctx.timeoutMs}ms (pid=${ctx.child.pid ?? "unknown"})${tail ? `\nstderr:\n${tail}` : ""}`,
    );
  }
  await new Promise((r) => setTimeout(r, 40));
  return pollActivePortEndpoint(ctx);
}

export interface DirectChromiumLaunchArgsOptions extends Pick<
  DirectCdpBrowserLaunchOptions,
  "headless" | "chromiumSandbox" | "gpu" | "webgpu" | "args" | "startupWindow" | "pipe"
> {
  /** Fresh throwaway profile directory path. */
  userDataDir: string;
  /** Remote debugging port (`0` lets Chromium pick a free ephemeral port). */
  remoteDebuggingPort?: number;
  /** The binary is `chrome-headless-shell`: add the flags that make it behave like full Chrome. */
  headlessShell?: boolean;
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
    ...(options.pipe
      ? ["--remote-debugging-pipe"]
      : [
          `--remote-debugging-port=${options.remoteDebuggingPort ?? 0}`,
          "--remote-debugging-address=127.0.0.1",
        ]),
    `--user-data-dir=${options.userDataDir}`,
    ...BASE_AUTOMATION_FLAGS,
    ...resolveChromiumGpuArgs(options),
    ...EXTRA_PLAYWRIGHT_PARITY_FLAGS,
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
  let execPath = resolveChromiumBinary(options).executablePath;
  if (!execPath) {
    try {
      const { chromium } = await import("playwright-core");
      const pwPath = chromium.executablePath();
      if (pwPath && existsSync(pwPath)) execPath = pwPath;
    } catch {
      // ignore — fall back to system Chrome
    }
  }
  return resolveChromiumExecutable(execPath);
}

/**
 * Resolve the Chromium executable and launch flags for an external native runner (such as
 * `spana-ftlc`) without spawning a process. Caller owns cleanup of `userDataDir`.
 */
export async function resolveCdpBrowserLaunchSpec(
  options: Omit<
    DirectCdpBrowserLaunchOptions,
    "warmBrowser" | "warmBrowserScope" | "daemonStateFile"
  > = {},
): Promise<{ executablePath: string; args: string[] }> {
  const execPath = await resolveDirectCdpExecutable(options);
  const extraArgs = options.args ?? [];
  const needNoSandbox = options.chromiumSandbox !== true && !extraArgs.includes("--no-sandbox");
  const needDisableSetuidSandbox =
    process.platform === "linux" &&
    options.chromiumSandbox !== true &&
    !extraArgs.includes("--disable-setuid-sandbox");
  const hasBlinkSettings = extraArgs.some((a) => a.startsWith("--blink-settings="));
  const isHeadless = options.headless !== false;
  const headlessShell = !options.executablePath && isHeadlessShellPath(execPath);
  const baseArgs = [
    ...whenItems(isHeadless, ["--headless=new"]),
    ...whenItems(needNoSandbox, ["--no-sandbox"]),
    ...whenItems(needDisableSetuidSandbox, ["--disable-setuid-sandbox"]),
    ...whenItems(!hasBlinkSettings, [
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    ]),
    ...whenItems(isHeadless && !extraArgs.includes("--hide-scrollbars"), ["--hide-scrollbars"]),
    ...whenItems(isHeadless && !extraArgs.includes("--mute-audio"), ["--mute-audio"]),
    ...BASE_AUTOMATION_FLAGS,
    ...resolveChromiumGpuArgs(options),
    ...EXTRA_PLAYWRIGHT_PARITY_FLAGS,
    ...whenItemsLazy(headlessShell, () => headlessShellParityArgs(extraArgs)),
    ...extraArgs,
  ];
  const args = options.extensions?.length
    ? applyExtensionChromeArgs(baseArgs, resolveBrowserExtensions(options.extensions))
    : baseArgs;
  return { executablePath: execPath, args };
}

/**
 * Launch (or attach to a warm) Chromium process directly over raw CDP WebSocket —
 * completely bypassing Playwright's Node client↔server IPC pipe!
 */
export async function launchDirectCdpBrowser(
  options: DirectCdpBrowserLaunchOptions = {},
): Promise<DirectCdpBrowserHandle> {
  if (
    options.pipe &&
    (options.warmBrowser || options.args?.some((arg) => arg.startsWith("--remote-debugging-")))
  )
    throw new Error("Chromium pipe requires a fresh browser without debugging flags");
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
  const payload = JSON.stringify([
    execPath,
    isHeadlessShellPath(execPath) ? headlessShellParityArgs(options.args) : [],
    options.headless ?? true,
    options.chromiumSandbox ?? false,
    options.extensions ?? [],
    options.gpu ?? "",
    options.webgpu ?? false,
    options.args ?? [],
  ]);
  const launchHash = createHash("sha256").update(payload).digest("hex").slice(0, 8);
  return {
    execPath,
    daemonKey: `${resolveDirectCdpScopeKey(options.warmBrowserScope)}-${launchHash}`,
  };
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
    ...ifDefined(options.daemonStateFile, (defined) => ({ stateFile: defined })),
  });
  if (!existing) return null;
  const httpEndpoint = `http://${existing.host}:${existing.port}`;
  const wsUrl = await runEffectPromise(pollBrowserWsUrlOption(httpEndpoint, 1500));
  if (Option.isNone(wsUrl)) return null;
  return {
    httpEndpoint,
    browserWsUrl: wsUrl.value,
    reused: true,
    ...ifDefined(existing.pid, (defined) => ({ pid: defined })),
    close: startWarmKeepAlive(daemonKey),
  };
}

function prepareLaunchProfile(
  options: DirectCdpBrowserLaunchOptions,
  execPath: string,
): PreparedLaunchProfile {
  // Fresh throwaway profile: never expose the user's real Chrome profile (cookies, logins) over CDP.
  // Use `--remote-debugging-port=0` so Chromium atomically claims an OS-assigned port (zero TOCTOU race!).
  // On Linux, Chromium creates a `SingletonSocket` Unix domain socket under TMPDIR / userDataDir, which
  // crashes with SIGABRT ("Socket path too long") if TMPDIR exceeds ~50 chars (Linux 108-byte sun_path limit).
  const rawTmp = tmpdir();
  const safeTmpDir =
    process.platform === "linux" && rawTmp.length > 40 && existsSync("/tmp") ? "/tmp" : rawTmp;
  const userDataDir = mkdtempSync(join(safeTmpDir, "spana-cdp-"));
  const baseChromeArgs = buildDirectChromiumLaunchArgs({
    ...options,
    userDataDir,
    remoteDebuggingPort: 0,
    // Parity flags only for a shell spana picked: a binary the user pinned launches as given, the
    // way Playwright launches it (3.39).
    headlessShell: !options.executablePath && isHeadlessShellPath(execPath),
    startupWindow: options.startupWindow ?? false,
  });
  const chromeArgs = options.extensions?.length
    ? applyExtensionChromeArgs(baseChromeArgs, resolveBrowserExtensions(options.extensions))
    : baseChromeArgs;
  return { rawTmp, safeTmpDir, userDataDir, chromeArgs };
}

function attachChildProcessWatchers(child: ChildProcess): ChildProcessWatchers {
  let stderrBuf = "";
  const MAX_STDERR = 8192;
  let resolveStderrWs: ((bound: BoundDevToolsEndpoint) => void) | undefined;
  const stderrWsPromise = new Promise<BoundDevToolsEndpoint>((r) => {
    resolveStderrWs = r;
  });

  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (stderrBuf.length > MAX_STDERR) stderrBuf = stderrBuf.slice(-MAX_STDERR);
    if (!resolveStderrWs) return;
    const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)(\/[^\s]+))/.exec(stderrBuf);
    if (m?.[1] && m[2] && m[3]) {
      const port = Number.parseInt(m[2], 10);
      const done = resolveStderrWs;
      resolveStderrWs = undefined;
      done({ port, wsPath: m[3], browserWsUrl: m[1], httpEndpoint: `http://127.0.0.1:${port}` });
    }
  });

  let exitState: ChildExitState = { exited: false, code: null, signal: null };
  let resolveExit: (() => void) | undefined;
  const exitPromise = new Promise<void>((r) => {
    resolveExit = r;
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
      ...ifDefined(child.pid, (value) => ({ pid: value })),
      userDataDir,
      startedAt: new Date().toISOString(),
    },
    options.daemonStateFile,
  );
  if (!options.daemonStateFile) spawnWarmDaemonReaper("chromium", daemonKey);
  return startWarmKeepAlive(daemonKey);
}

function tryKillSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
}

async function killAndWait(
  child: ChildProcess,
  signal: NodeJS.Signals,
  exitPromise: Promise<void>,
  waitMs: number,
): Promise<void> {
  tryKillSignal(child, signal);
  await Promise.race([exitPromise, new Promise((r) => setTimeout(r, waitMs))]);
}

function createChildBrowserCloser(
  child: ChildProcess,
  userDataDir: string,
  watchers: ChildProcessWatchers,
  releaseWarm: (() => Promise<void>) | undefined,
): () => Promise<void> {
  return async () => {
    if (releaseWarm) {
      await releaseWarm();
      return;
    }
    if (!watchers.getExitState().exited) {
      await killAndWait(child, "SIGTERM", watchers.exitPromise, 500);
      if (!watchers.getExitState().exited) {
        await killAndWait(child, "SIGKILL", watchers.exitPromise, 150);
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
    stdio: options.pipe
      ? ["ignore", "ignore", "pipe", "pipe", "pipe"]
      : ["ignore", "ignore", "pipe"],
    ...whenObj(safeTmpDir !== rawTmp, { env: { ...process.env, TMPDIR: safeTmpDir } }),
  });

  // A signal sent to Spana alone (a cancelled CI job) must not leave the browser running.
  if (!options.warmBrowser) {
    trackLiveProcess(child, userDataDir);
    child.once("exit", () => untrackLiveProcess(child));
  }
  const watchers = attachChildProcessWatchers(child);
  let bound: BoundDevToolsEndpoint;
  let activePortCancelled = false;
  try {
    if (options.pipe) {
      const socket = chromiumPipe(child);
      // The URL only selects browser-level session routing. No network listener exists.
      const browserWsUrl = "ws://pipe.invalid/devtools/browser/pipe";
      const pipeMux = new CdpWebSocketMultiplexer(browserWsUrl, () => socket);
      // Keep the pipe open across worker waves and verify readiness before returning.
      const control = new CdpDomChannel({
        endpointUrl: "",
        webSocketUrl: browserWsUrl,
        createWebSocket: () => pipeMux.createVirtualSocket(),
        timeoutMs: launchTimeoutMs,
      });
      await control.connect();
      await control.sendCommand("Browser.getVersion");
      const shutdown = createChildBrowserCloser(child, userDataDir, watchers, undefined);
      return {
        browserWsUrl,
        httpEndpoint: "",
        pipeMux,
        reused: false,
        ...ifDefined(child.pid, (pid) => ({ pid })),
        close: async () => {
          await control.disconnect().finally(shutdown);
        },
      };
    }
    bound = await Promise.race([
      watchers.stderrWsPromise,
      pollActivePortEndpoint({
        activePortFile: join(userDataDir, "DevToolsActivePort"),
        child,
        watchers,
        deadline: Date.now() + launchTimeoutMs,
        timeoutMs: launchTimeoutMs,
        isCancelled: () => activePortCancelled,
      }),
    ]);
  } catch (err) {
    await killAndWait(child, "SIGKILL", watchers.exitPromise, 150);
    rmSync(userDataDir, { recursive: true, force: true });
    if (options.pipe) {
      const { code, signal } = watchers.getExitState();
      const tail = watchers.getStderr().trim();
      throw new Error(
        `Chromium pipe failed (code=${code}, signal=${signal}): ${String(err)}${formatPrematureExitHint(tail)}${tail ? "\nstderr:\n" + tail : ""}`,
        { cause: err },
      );
    }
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
    ...ifDefined(child.pid, (defined) => ({ pid: defined })),
    close: createChildBrowserCloser(child, userDataDir, watchers, releaseWarm),
  };
}
