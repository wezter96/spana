import { ifDefined, ifTruthy, ifTruthyItems, optionalItems } from "../core/compact.js";
/**
 * Electron over Direct CDP, without playwright-core: start the Electron binary with
 * `--remote-debugging-port`, wait for its first window, and drive that window with spana's
 * Direct CDP driver (the same engine as web runs).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect, Option, Predicate, Schema } from "effect";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../runtime/daemon-manager.js";
import { DriverError, formatError } from "../errors.js";
import { createLightweightCdpDriver } from "./cdp-browser.js";
import type { ElectronDriverOptions } from "./electron.js";
import type { LaunchOptions, RawDriverService } from "./raw-driver.js";

const LAUNCH_TIMEOUT_MS = 30_000;

const CdpTargetEntrySchema = Schema.Struct({
  type: Schema.optional(Schema.String),
});
const CdpTargetListFromJson = Schema.fromJsonString(Schema.Array(CdpTargetEntrySchema));

function readElectronExecutableAtDir(dir: string): string | undefined {
  const electronPkgDir = join(dir, "node_modules", "electron");
  const pathFile = join(electronPkgDir, "path.txt");
  let relPath: string | undefined;
  try {
    relPath = readFileSync(pathFile, "utf-8").trim();
  } catch {
    relPath = undefined;
  }
  if (relPath === undefined) return undefined;
  const overrideDist = process.env["ELECTRON_OVERRIDE_DIST_PATH"];
  if (overrideDist) {
    return join(overrideDist, relPath || "electron");
  }
  return relPath ? join(electronPkgDir, "dist", relPath) : undefined;
}

function searchElectronExecutableUpwards(dir: string): string | undefined {
  const found = readElectronExecutableAtDir(dir);
  if (found) return found;
  const parent = dirname(dir);
  if (parent === dir) return undefined;
  return searchElectronExecutableUpwards(parent);
}

/** The `electron` package's binary, resolved from the app's folder (what `npx electron` runs). */
export function resolveElectronExecutable(cwd: string = process.cwd()): string | undefined {
  return searchElectronExecutableUpwards(resolve(cwd));
}

export interface ElectronCdpProcess {
  /** HTTP CDP endpoint, e.g. `http://127.0.0.1:9333`. */
  endpoint: string;
  pid?: number;
  close(): Promise<void>;
}

function waitForDevToolsWsUrl(child: ChildProcess): Promise<string> {
  const stderrStream = child.stderr;
  if (!stderrStream) {
    return Promise.reject(new Error("Electron process did not attach stderr pipe"));
  }
  return new Promise<string>((resolveUrl, rejectUrl) => {
    let stderr = "";
    const timer = setTimeout(
      () =>
        rejectUrl(new Error(`Electron did not open a DevTools port in ${LAUNCH_TIMEOUT_MS} ms`)),
      LAUNCH_TIMEOUT_MS,
    );
    stderrStream.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (m?.[1]) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      rejectUrl(e);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectUrl(
        new Error(
          `Electron exited (${signal ?? code}) before its DevTools port opened:\n${stderr.slice(-2000)}`,
        ),
      );
    });
  });
}

async function hasPageTarget(endpoint: string, fetchFn: typeof fetch): Promise<boolean> {
  const text = await fetchFn(`${endpoint}/json/list`)
    .then((res) => res.text())
    .catch(() => "");
  if (!text) return false;
  const targets = Option.getOrElse(Schema.decodeOption(CdpTargetListFromJson)(text), () => []);
  return targets.some((t) => t.type === "page");
}

async function waitForFirstElectronPage(
  endpoint: string,
  child: ChildProcess,
  deadline: number,
  fetchFn: typeof fetch,
): Promise<void> {
  if (await hasPageTarget(endpoint, fetchFn)) return;
  if (child.exitCode !== null) {
    throw new Error("Electron exited before it opened a window");
  }
  if (Date.now() > deadline) {
    throw new Error(`Electron opened no window in ${LAUNCH_TIMEOUT_MS} ms`);
  }
  await new Promise((r) => setTimeout(r, 50));
  return waitForFirstElectronPage(endpoint, child, deadline, fetchFn);
}

function validateElectronCdpPort(port: number | undefined): void {
  if (port === undefined) return;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(`cdpPort must be a safe integer between 0 and 65535, got ${port}`);
  }
}

function electronDevToolsHost(wsUrl: string): string {
  const parsed = URL.parse(wsUrl);
  const port = parsed?.port ? Number(parsed.port) : undefined;
  if (
    !parsed ||
    parsed.protocol !== "ws:" ||
    parsed.username ||
    parsed.password ||
    !["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname) ||
    (port !== undefined && (!Number.isSafeInteger(port) || port <= 0 || port > 65_535)) ||
    !parsed.pathname.startsWith("/devtools/")
  ) {
    throw new Error(`Electron reported an invalid local DevTools websocket URL: ${wsUrl}`);
  }
  return parsed.host;
}

/** Start Electron with remote debugging and wait until it has a page (its first window). */
export async function launchElectronForCdp(
  options: ElectronDriverOptions,
  fetchFn: typeof fetch = fetch,
): Promise<ElectronCdpProcess> {
  validateElectronCdpPort(options.cdpPort);
  const cwd = options.cwd ?? process.cwd();
  const exe = options.executablePath ?? resolveElectronExecutable(cwd);
  if (!exe) {
    throw new Error(
      'No Electron binary: set apps.electron.executablePath, or install the "electron" package in the app folder.',
    );
  }
  const args = [
    `--remote-debugging-port=${options.cdpPort ?? 0}`,
    ...ifTruthyItems(options.entry, (entry) => [entry]),
    ...optionalItems(options.args),
  ];
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  // Host Electron shells (e.g. VS Code / Cursor / T3 Code) often export ELECTRON_RUN_AS_NODE=1,
  // which forces the spawned Electron binary into plain Node.js mode and rejects Chromium flags.
  delete childEnv["ELECTRON_RUN_AS_NODE"];
  Object.assign(childEnv, options.env);
  const child: ChildProcess = spawn(exe, args, {
    cwd,
    env: childEnv,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
  };

  try {
    const wsUrl = await waitForDevToolsWsUrl(child);
    const endpoint = `http://${electronDevToolsHost(wsUrl)}`;
    // The first BrowserWindow shows up as a "page" target shortly after start.
    await waitForFirstElectronPage(endpoint, child, Date.now() + LAUNCH_TIMEOUT_MS, fetchFn);
    child.stderr?.resume();
    return { endpoint, ...ifDefined(child.pid, (defined) => ({ pid: defined })), close };
  } catch (e) {
    await close();
    throw e;
  }
}

export function resolveElectronAttachUrl(options: ElectronDriverOptions): string | undefined {
  if (options.cdpUrl) return options.cdpUrl;
  validateElectronCdpPort(options.cdpPort);
  if (options.cdpPort && !options.entry && !options.executablePath) {
    return `http://127.0.0.1:${options.cdpPort}`;
  }
  return undefined;
}

export function normalizeBrowserCdpEndpoint(rawEndpoint: string): string {
  // A browser-level ws:// URL would switch the CDP driver to new browser contexts; the app's
  // own window is wanted, so use the HTTP endpoint of that host instead.
  return /^wss?:\/\/[^/]+\/devtools\/browser\//.test(rawEndpoint)
    ? rawEndpoint.replace(/^ws(s?):\/\/([^/]+)\/.*$/, "http$1://$2")
    : rawEndpoint;
}

function runProcessCleanup(fn: () => Promise<void>): Effect.Effect<void> {
  return Effect.tryPromise({
    try: fn,
    catch: (error) =>
      new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
  }).pipe(Effect.orDie);
}

/**
 * Electron driver on Direct CDP. Launches the app (or attaches to `cdpUrl` / `cdpPort`), then
 * wraps the Direct CDP driver so it reports itself as Electron and keeps the app's own page:
 * `launchApp` navigates only when a URL is configured or given, like the Playwright Electron driver.
 */
export const makeElectronCdpDriver = Effect.fn("Spana.makeElectronCdpDriver")(function* (
  options: ElectronDriverOptions,
): Effect.fn.Return<RawDriverService, DriverError> {
  const attachUrl = yield* Effect.try({
    try: () => resolveElectronAttachUrl(options),
    catch: (e) => new DriverError({ message: formatError(e) }),
  });
  const warmScope =
    options.warmAppScope ?? `electron:${options.entry ?? options.executablePath ?? "default"}`;
  let warmAttachedUrl: string | undefined;
  if (!attachUrl && options.warmApp) {
    const existing = yield* Effect.tryPromise({
      try: () => getHealthyWarmDaemon("electron", warmScope),
      catch: (e) =>
        new DriverError({ message: `Failed to inspect warm Electron daemon: ${formatError(e)}` }),
    }).pipe(Effect.orElseSucceed(() => null));
    if (existing) {
      warmAttachedUrl = `http://${existing.host}:${existing.port}`;
    }
  }
  const effectiveAttach = attachUrl ?? warmAttachedUrl;
  if (!effectiveAttach && !options.entry && !options.executablePath) {
    return yield* new DriverError({
      message:
        "Electron target requires `apps.electron.entry`, `apps.electron.executablePath`, or `apps.electron.cdpUrl`/`cdpPort`.",
    });
  }
  const proc = effectiveAttach
    ? undefined
    : yield* Effect.tryPromise({
        try: () => launchElectronForCdp(options),
        catch: (e) =>
          new DriverError({ message: `Failed to launch Electron app: ${formatError(e)}` }),
      });
  if (proc && options.warmApp && proc.pid) {
    const u = new URL(proc.endpoint);
    registerWarmDaemon({
      kind: "electron",
      deviceId: warmScope,
      host: u.hostname,
      port: Number.parseInt(u.port, 10),
      pid: proc.pid,
      ...ifDefined(options.entry ?? options.executablePath, (value) => ({ bundleId: value })),
      startedAt: new Date().toISOString(),
    });
  }
  const rawEndpoint = effectiveAttach ?? proc?.endpoint;
  if (!rawEndpoint) {
    return yield* new DriverError({ message: "Failed to resolve Electron CDP endpoint." });
  }
  const base = yield* createLightweightCdpDriver({
    cdpUrl: normalizeBrowserCdpEndpoint(rawEndpoint),
    engineLabel: "electron",
    ...ifTruthy(options.url, (v) => ({ baseUrl: v })),
  }).pipe(Effect.tapError(() => runProcessCleanup(() => proc?.close() ?? Promise.resolve())));
  const domChannel = options.domChannel;
  const windowSize = base.evaluate<{ w: number; h: number }>("({ w: innerWidth, h: innerHeight })");

  return {
    ...base,
    ...ifTruthy(domChannel, (v) => ({ domChannel: v })),
    getDeviceInfo: windowSize.pipe(
      Effect.map(({ w, h }) => ({
        platform: "electron" as const,
        deviceId: attachUrl ?? options.entry ?? options.executablePath ?? "electron",
        name: "Electron",
        isEmulator: false,
        screenWidth: w,
        screenHeight: h,
        driverType: "electron" as const,
      })),
    ),
    launchApp: (appRef: string, opts?: LaunchOptions) =>
      Effect.gen(function* () {
        if (opts?.clearState) yield* base.clearAppState(appRef);
        const targetUrl =
          opts?.deepLink ??
          options.url ??
          (appRef && /^https?:\/\//.test(appRef) ? appRef : undefined);
        if (targetUrl) yield* base.openLink(targetUrl);
      }),
    // The app's window is its own page: never blank it between flows.
    stopApp: () => Effect.void,
    resetFast: () =>
      Effect.gen(function* () {
        yield* base.clearAppState("");
        yield* base.evaluate("location.reload(), 1");
      }),
    killApp: (appRef: string) =>
      Effect.gen(function* () {
        yield* runProcessCleanup(
          () => domChannel?.disconnect().catch(() => {}) ?? Promise.resolve(),
        );
        yield* base.killApp(appRef).pipe(Effect.ignore);
        // Attached or warm Electron apps stay running (`spana daemon stop` tears warm apps down).
        if (proc && !options.warmApp) yield* runProcessCleanup(() => proc.close());
      }),
  } satisfies RawDriverService;
});

export function createElectronCdpDriver(
  options: ElectronDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return makeElectronCdpDriver(options);
}
