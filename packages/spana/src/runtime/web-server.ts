import { ifDefined } from "../core/compact.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { killProcessTree, trackLiveProcess, untrackLiveProcess } from "../core/live-processes.js";
import { isRecord } from "../core/type-guards.js";
import type { ProvConfig, WorkerHookContext } from "../schemas/config.js";

export interface WebServerConfig {
  /** Shell command to boot the dev/preview server (e.g. `"bun run dev"` or `"npm start"`). */
  command: string;
  /** HTTP(S) URL to poll until a response is received (e.g. `"http://127.0.0.1:3000/health"`). */
  url?: string;
  /** TCP port to poll on localhost when `url` is omitted. */
  port?: number;
  /** Working directory for the spawned server process (defaults to `process.cwd()`). */
  cwd?: string;
  /** Extra environment variables merged into `process.env` (or standalone when `inheritEnv: false`). */
  env?: Record<string, string>;
  /** Whether to inherit host `process.env` (default: `true`). Set `false` for clean env isolation. */
  inheritEnv?: boolean;
  /** Host env variable names to forward when `inheritEnv: false` (default: `["PATH"]`). */
  inheritEnvKeys?: string[];
  /** Maximum ms to wait for the server to become ready (default: 60_000). */
  timeout?: number;
  /** If true (default when not in CI), skip spawning if `url`/`port` is already reachable. */
  reuseExistingServer?: boolean;
  /** Pipe server stdout (`"pipe"` captures silently, `"inherit"` streams to console). Default: `"pipe"`. */
  stdout?: "pipe" | "ignore" | "inherit";
  /** Pipe server stderr. Default: `"pipe"`. */
  stderr?: "pipe" | "ignore" | "inherit";
  /** Accept any HTTP status < 500 as ready instead of only 2xx-3xx (default: false). */
  ignoreHTTPSErrors?: boolean;
  /** Graceful shutdown timeout in ms before escalating to SIGKILL (default: 3_000). */
  gracefulShutdownMs?: number;
}

/** One set of servers per worker, for suites whose flows write to the app's data. */
export type WorkerWebServerResolver = (
  ctx: Pick<WorkerHookContext, "workerIndex" | "parallelIndex">,
) => WebServerConfig | WebServerConfig[];

export interface RunningWebServer {
  config: WebServerConfig;
  url?: string;
  port?: number;
  reused: boolean;
  pid?: number;
  /** Stop the spawned server cleanly (no-op when reused). */
  stop(): Promise<void>;
}

export interface StartWebServersOptions {
  cwd?: string;
  /** Override `process.env.CI` detection for `reuseExistingServer`. */
  isCI?: boolean;
  /** Poll interval in ms (default: 150). */
  pollIntervalMs?: number;
}

interface SpawnLifecycle {
  spawnError: Error | null;
  exitedEarly: { code: number | null; signal: NodeJS.Signals | null } | null;
}

interface SpawnedWebServer {
  child: ChildProcess;
  lifecycle: SpawnLifecycle;
}

interface ResolvedWebServerSettings {
  reuse: boolean;
  timeoutMs: number;
  pollIntervalMs: number;
  gracefulShutdownMs: number;
  targetUrl: string | undefined;
  cwd: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function isTcpPortOpen(
  port: number,
  host = "127.0.0.1",
  timeoutMs = 400,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function isHttpUrlReady(
  url: string,
  timeoutMs = 1_000,
  ignoreHTTPSErrors = false,
): Promise<boolean> {
  return fetch(url, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  }).then(
    (res) => (ignoreHTTPSErrors ? res.status < 500 : res.status >= 200 && res.status < 400),
    () => false,
  );
}

export async function checkServerReady(config: WebServerConfig): Promise<boolean> {
  if (config.url) {
    return isHttpUrlReady(config.url, 1_000, config.ignoreHTTPSErrors ?? false);
  }
  if (typeof config.port === "number" && config.port > 0) {
    return isTcpPortOpen(config.port);
  }
  return false;
}

function processGroupAlive(child: ChildProcess): boolean {
  const pid = child.pid;
  if (!pid || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = isRecord(err) ? err["code"] : undefined;
    return code === "EPERM";
  }
}

async function pollUntilTreeExits(treeAlive: () => boolean, deadline: number): Promise<void> {
  if (!treeAlive() || Date.now() >= deadline) return;
  await delay(20);
  return pollUntilTreeExits(treeAlive, deadline);
}

/**
 * Stop the server and resolve only once the whole process tree is gone, so
 * the port it held is released by the time callers continue. The shell
 * wrapper usually exits before the dev server it spawned, so waiting on the
 * direct child alone is not enough.
 */
async function stopChildProcess(child: ChildProcess, gracefulMs: number): Promise<void> {
  const treeAlive = () =>
    (child.exitCode === null && child.signalCode === null) || processGroupAlive(child);
  if (!treeAlive()) return;
  killProcessTree(child, "SIGTERM");
  await pollUntilTreeExits(treeAlive, Date.now() + gracefulMs);
  if (treeAlive()) {
    killProcessTree(child, "SIGKILL");
    await pollUntilTreeExits(treeAlive, Date.now() + 1_000);
  }
}

function buildSpawnEnv(config: WebServerConfig): NodeJS.ProcessEnv {
  if (config.inheritEnv !== false) {
    return { ...process.env, ...config.env };
  }
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const key of config.inheritEnvKeys ?? ["PATH"]) {
    if (process.env[key] !== undefined) {
      spawnEnv[key] = process.env[key];
    }
  }
  if (config.env) {
    Object.assign(spawnEnv, config.env);
  }
  return spawnEnv;
}

function spawnWebServerChild(
  config: WebServerConfig,
  cwd: string,
  outputTail: string[],
): SpawnedWebServer {
  const pushOutput = (chunk: Buffer | string) => {
    outputTail.push(chunk.toString());
    if (outputTail.length > 40) outputTail.shift();
  };
  const stdoutMode = config.stdout ?? "pipe";
  const stderrMode = config.stderr ?? "pipe";

  const child = spawn(config.command, {
    cwd,
    env: buildSpawnEnv(config),
    shell: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", stdoutMode, stderrMode],
  });

  if (stdoutMode === "pipe" && child.stdout) {
    child.stdout.on("data", pushOutput);
  }
  if (stderrMode === "pipe" && child.stderr) {
    child.stderr.on("data", pushOutput);
  }

  const lifecycle: SpawnLifecycle = { spawnError: null, exitedEarly: null };
  child.once("error", (err) => {
    lifecycle.spawnError = err;
  });
  child.once("exit", (code, signal) => {
    lifecycle.exitedEarly = { code, signal };
  });

  return { child, lifecycle };
}

function assertServerAlive(
  lifecycle: SpawnLifecycle,
  command: string,
  exitReason: string,
  outputTail: readonly string[],
): void {
  if (lifecycle.spawnError) {
    throw new Error(`webServer failed to spawn "${command}": ${String(lifecycle.spawnError)}`);
  }
  if (lifecycle.exitedEarly !== null) {
    const { code, signal } = lifecycle.exitedEarly;
    throw new Error(
      `webServer "${command}" ${exitReason} (code=${code}, signal=${signal}).\n${outputTail.join("")}`,
    );
  }
}

async function pollServerReady(
  config: WebServerConfig,
  lifecycle: SpawnLifecycle,
  targetUrl: string | undefined,
  deadline: number,
  pollIntervalMs: number,
  outputTail: readonly string[],
): Promise<boolean> {
  if (Date.now() >= deadline) return false;
  assertServerAlive(
    lifecycle,
    config.command,
    `exited before ${targetUrl} became ready`,
    outputTail,
  );
  if (await checkServerReady(config)) return true;
  await delay(pollIntervalMs);
  return pollServerReady(config, lifecycle, targetUrl, deadline, pollIntervalMs, outputTail);
}

function resolveWebServerSettings(
  config: WebServerConfig,
  opts: StartWebServersOptions,
): ResolvedWebServerSettings {
  const isCI = opts.isCI ?? Boolean(process.env["CI"]);
  const targetUrl = config.url ?? (config.port ? `http://127.0.0.1:${config.port}` : undefined);
  return {
    reuse: config.reuseExistingServer ?? !isCI,
    timeoutMs: config.timeout ?? 60_000,
    pollIntervalMs: opts.pollIntervalMs ?? 150,
    gracefulShutdownMs: config.gracefulShutdownMs ?? 3_000,
    targetUrl,
    cwd: config.cwd ?? opts.cwd ?? process.cwd(),
  };
}

async function tryReuseExistingServer(
  config: WebServerConfig,
  settings: ResolvedWebServerSettings,
): Promise<RunningWebServer | null> {
  if (!settings.reuse || (!config.url && !config.port)) return null;
  if (!(await checkServerReady(config))) return null;
  return {
    config,
    ...ifDefined(settings.targetUrl, (defined) => ({ url: defined })),
    ...ifDefined(config.port, (defined) => ({ port: defined })),
    reused: true,
    stop: async () => {},
  };
}

function validateWebServerInputs(config: WebServerConfig, opts: StartWebServersOptions): void {
  if (
    config.port !== undefined &&
    (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535)
  ) {
    throw new Error(`webServer.port must be an integer between 1 and 65535, got ${config.port}`);
  }
  if (config.url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(config.url);
    } catch {
      throw new Error(`webServer.url must be a valid URL, got ${config.url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`webServer.url must use http or https, got ${config.url}`);
    }
  }
  if (config.timeout !== undefined && (!Number.isFinite(config.timeout) || config.timeout < 0)) {
    throw new Error(
      `webServer.timeout must be a non-negative finite number, got ${config.timeout}`,
    );
  }
  if (
    config.gracefulShutdownMs !== undefined &&
    (!Number.isFinite(config.gracefulShutdownMs) || config.gracefulShutdownMs < 0)
  ) {
    throw new Error(
      `webServer.gracefulShutdownMs must be a non-negative finite number, got ${config.gracefulShutdownMs}`,
    );
  }
  if (
    opts.pollIntervalMs !== undefined &&
    (!Number.isFinite(opts.pollIntervalMs) || opts.pollIntervalMs <= 0)
  ) {
    throw new Error(
      `webServer pollIntervalMs must be a positive finite number, got ${opts.pollIntervalMs}`,
    );
  }
}

/**
 * Start a single configured dev server, waiting until `url` or `port` becomes reachable.
 * Respects `reuseExistingServer` (defaults to `!isCI`).
 */
export async function startWebServer(
  config: WebServerConfig,
  opts: StartWebServersOptions = {},
): Promise<RunningWebServer> {
  if (!config.command || config.command.trim().length === 0) {
    throw new Error("webServer.command must be a non-empty string.");
  }
  validateWebServerInputs(config, opts);

  const settings = resolveWebServerSettings(config, opts);
  const reused = await tryReuseExistingServer(config, settings);
  if (reused) return reused;

  const outputTail: string[] = [];
  const { child, lifecycle } = spawnWebServerChild(config, settings.cwd, outputTail);
  trackLiveProcess(child);
  const stop = async () => {
    await stopChildProcess(child, settings.gracefulShutdownMs);
    untrackLiveProcess(child);
  };

  // If neither url nor port was specified, wait briefly to ensure the process didn't immediately crash.
  if (!config.url && !config.port) {
    await delay(Math.min(300, settings.timeoutMs));
    assertServerAlive(lifecycle, config.command, "exited immediately", outputTail);
    return {
      config,
      reused: false,
      ...ifDefined(child.pid, (defined) => ({ pid: defined })),
      stop,
    };
  }

  const ready = await pollServerReady(
    config,
    lifecycle,
    settings.targetUrl,
    Date.now() + settings.timeoutMs,
    settings.pollIntervalMs,
    outputTail,
  );
  if (ready) {
    return {
      config,
      ...ifDefined(settings.targetUrl, (defined) => ({ url: defined })),
      ...ifDefined(config.port, (defined) => ({ port: defined })),
      reused: false,
      ...ifDefined(child.pid, (defined) => ({ pid: defined })),
      stop,
    };
  }

  await stop();
  throw new Error(
    `Timed out after ${settings.timeoutMs}ms waiting for webServer "${config.command}" at ${settings.targetUrl}.\n${outputTail.join("")}`,
  );
}

async function startConfigsSequentially(
  configs: readonly WebServerConfig[],
  index: number,
  opts: StartWebServersOptions,
  started: RunningWebServer[],
): Promise<void> {
  const cfg = configs[index];
  if (!cfg) return;
  const handle = await startWebServer(cfg, opts);
  started.push(handle);
  return startConfigsSequentially(configs, index + 1, opts, started);
}

/**
 * Start one or more configured web servers in sequence, rolling back already-started
 * servers if a later one fails to become ready.
 */
export async function startWebServers(
  input: WebServerConfig | WebServerConfig[] | undefined,
  opts: StartWebServersOptions = {},
): Promise<{ servers: RunningWebServer[]; stopAll(): Promise<void> }> {
  if (!input) {
    return { servers: [], stopAll: async () => {} };
  }
  const configs = Array.isArray(input) ? input : [input];
  const started: RunningWebServer[] = [];

  try {
    await startConfigsSequentially(configs, 0, opts, started);
  } catch (err) {
    await Promise.all(started.toReversed().map((handle) => handle.stop().catch(() => {})));
    throw err;
  }

  return {
    servers: started,
    stopAll: async () => {
      await Promise.all(started.toReversed().map((handle) => handle.stop().catch(() => {})));
    },
  };
}

/** The run's shared servers. Worker processes use the parent's; per-worker servers start in `withWorkerServers`. */
export async function startSharedWebServers(
  webServer: ProvConfig["webServer"],
  cwd: string,
): Promise<{ stopAll(): Promise<void> }> {
  if (process.env.SPANA_WORKER_PROCESS || typeof webServer === "function") {
    return { stopAll: async () => {} };
  }
  return startWebServers(webServer, { cwd });
}

async function startWorkerServers(input: WebServerConfig | WebServerConfig[], cwd: string) {
  const configs = Array.isArray(input) ? input : [input];
  for (const config of configs) {
    // A server that already answers here is another worker's or another run's: its data is not ours.
    if (!config.reuseExistingServer && (await checkServerReady(config))) {
      throw new Error(
        `webServer "${config.command}": ${config.url ?? `port ${config.port}`} is already in use. Give each worker its own port.`,
      );
    }
  }
  // `isCI` makes not reusing a server the default.
  return startWebServers(configs, { cwd, isCI: true });
}

/**
 * Turn a per-worker `webServer` function into worker hooks: a worker's servers start after its first
 * `beforeWorker` and stop before its last `afterWorker`. Projects that share a worker share its servers.
 */
export function withWorkerServers(config: ProvConfig, cwd: string): ProvConfig {
  const { webServer, hooks, ...rest } = config;
  if (typeof webServer !== "function") return config;
  const running = new Map<
    number,
    { users: number; servers: ReturnType<typeof startWorkerServers> }
  >();
  const stopping = new Map<number, Promise<void>>();
  return {
    ...rest,
    hooks: {
      ...hooks,
      beforeWorker: async (ctx) => {
        const { workerIndex, parallelIndex } = ctx;
        await hooks?.beforeWorker?.(ctx);
        await stopping.get(workerIndex);
        let entry = running.get(workerIndex);
        if (!entry) {
          const servers = startWorkerServers(webServer({ workerIndex, parallelIndex }), cwd);
          entry = { users: 0, servers };
          running.set(workerIndex, entry);
        }
        entry.users++;
        try {
          await entry.servers;
        } catch (error) {
          running.delete(workerIndex);
          throw error;
        }
      },
      afterWorker: async (ctx) => {
        const entry = running.get(ctx.workerIndex);
        if (entry && --entry.users === 0) {
          running.delete(ctx.workerIndex);
          const stopped = entry.servers.then((servers) => servers.stopAll());
          stopping.set(ctx.workerIndex, stopped);
          await stopped;
        }
        await hooks?.afterWorker?.(ctx);
      },
    },
  };
}
