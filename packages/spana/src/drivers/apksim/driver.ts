import { ifDefined } from "../../core/compact.js";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { BatchRunResponse, BatchStepOp, BatchStepResult } from "../../channels/dom-channel.js";
import { DriverError, formatError } from "../../errors.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import type { RawDriverService } from "../raw-driver.js";
import { allocateFreePort, releasePort } from "../../core/port-allocator.js";
import { isRecord } from "../../core/type-guards.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../../runtime/daemon-manager.js";

type ApkSimSender = (command: string, timeoutMs?: number) => Promise<string>;

export interface ApkSimDriverOptions {
  /** Path to the `.apk` to launch in `apksim` (required unless attaching via `controlPort`). */
  appPath?: string;
  /** Path to the `apksim` binary (default: `"apksim"` on PATH). */
  binaryPath?: string;
  /** Attach to an already-running `apksim --control <port>` instance. */
  controlPort?: number;
  /** Run headless (`--headless`, default: `true`). */
  headless?: boolean;
  /** Keep `apksim` running across CLI runs via warm daemon registry. */
  warmApksim?: boolean;
  /** Optional DOM channel (e.g. `spana-bridge`). */
  domChannel?: DomChannel;
  /** Injectable command sender for unit tests. */
  sender?: ApkSimSender;
}

interface ApkSimState {
  packageName: string;
  send: ApkSimSender;
  closeSocket?: () => void;
  port: number;
  ownedPort: number | null;
  child: ChildProcess | null;
  warm: boolean;
  screenSize: { width: number; height: number };
  currentContext: string;
  closed: boolean;
  domChannel: DomChannel | undefined;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 30_000;

const APKSIM_KEYS: Record<string, string> = {
  back: "back",
  home: "home",
  enter: "key ENTER",
  return: "key ENTER",
  backspace: "key DEL",
  delete: "key DEL",
  tab: "key TAB",
  escape: "key ESCAPE",
  esc: "key ESCAPE",
};

/** Persistent keep-alive TCP client for `apksim --control`, falling back cleanly on reconnect. */
export function createApkSimTcpClient(port: number): {
  send: ApkSimSender;
  close: () => void;
} {
  let socket: Socket | null = null;
  let buffer = "";
  let queue: Array<{
    resolve: (val: string) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const failQueue = (err: Error) => {
    const old = queue;
    queue = [];
    for (const item of old) {
      clearTimeout(item.timer);
      item.reject(err);
    }
  };

  const dropSocket = () => {
    const s = socket;
    socket = null;
    buffer = "";
    s?.destroy();
  };

  const ensureSocket = (): Promise<Socket> => {
    if (socket && !socket.destroyed) return Promise.resolve(socket);
    return new Promise<Socket>((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port });
      sock.setNoDelay(true);
      let connected = false;
      sock.once("error", (err) => {
        if (!connected) {
          reject(err);
          return;
        }
        dropSocket();
        failQueue(err);
      });
      sock.once("connect", () => {
        connected = true;
        socket = sock;
        sock.on("data", (chunk: Buffer | string) => {
          buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            const waiter = queue.shift();
            if (waiter) {
              clearTimeout(waiter.timer);
              waiter.resolve(line);
            }
            nl = buffer.indexOf("\n");
          }
        });
        sock.once("close", () => {
          socket = null;
          buffer = "";
          if (queue.length > 0) {
            failQueue(new Error("apksim control socket closed"));
          }
        });
        resolve(sock);
      });
    });
  };

  const send: ApkSimSender = async (command, timeoutMs = DEFAULT_TIMEOUT_MS) => {
    const sendOnce = async (): Promise<string> => {
      const sock = await ensureSocket();
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = queue.findIndex((q) => q.timer === timer);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new Error(`apksim control command "${command}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        queue.push({ resolve, reject, timer });
        sock.write(`${command}\n`);
      });
    };
    try {
      return await sendOnce();
    } catch {
      dropSocket();
      return sendOnce();
    }
  };

  return {
    send,
    close: () => {
      failQueue(new Error("apksim client closed"));
      dropSocket();
    },
  };
}

function sendTcpControlCommand(
  port: number,
  command: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  const client = createApkSimTcpClient(port);
  return client.send(command, timeoutMs).finally(() => client.close());
}

async function waitForControlPort(
  port: number,
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `apksim exited with code ${child.exitCode} before control port ${port} opened`,
      );
    }
    const reply = await sendTcpControlCommand(port, "ui rev", 1500).catch(() => "");
    if (reply.startsWith("{")) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`apksim did not open control port ${port} within ${timeoutMs}ms`);
}

function mapKeyToApkSim(key: string): string {
  return APKSIM_KEYS[key.toLowerCase()] ?? `key ${key.toUpperCase()}`;
}

/** Spawn `apksim --control <port> <apk>` and wait until its control socket answers. */
async function launchApkSim(
  appPath: string | undefined,
  binaryPath: string,
  headless: boolean,
): Promise<{ port: number; child: ChildProcess }> {
  if (!appPath) {
    throw new Error(
      "apksim engine requires `apps.android.appPath` (path to .apk) or `apps.android.apksimControlPort`",
    );
  }
  const port = await allocateFreePort(7420);
  const args = [...(headless ? ["--headless"] : []), "--control", String(port), appPath];
  const child = spawn(binaryPath, args, { stdio: ["ignore", "ignore", "pipe"] });
  try {
    await waitForControlPort(port, child, LAUNCH_TIMEOUT_MS);
  } catch (err) {
    child.kill("SIGTERM");
    releasePort(port);
    throw err;
  }
  return { port, child };
}

function updateScreenSizeFromTree(state: ApkSimState, raw: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const display = isRecord(parsed) && isRecord(parsed["display"]) ? parsed["display"] : {};
  const { width, height } = display;
  if (typeof width === "number" && width > 0 && typeof height === "number" && height > 0) {
    state.screenSize = { width: Math.round(width), height: Math.round(height) };
  }
}

async function request(state: ApkSimState, command: string): Promise<string> {
  const reply = await state.send(command);
  if (reply.startsWith("error:")) throw new Error(reply);
  return reply;
}

async function sendChecked(state: ApkSimState, command: string): Promise<void> {
  await request(state, command);
}

/** Send a command whose failure does not matter (navigation hints like `home`, `resume`). */
async function sendQuietly(state: ApkSimState, command: string, timeoutMs?: number) {
  await state.send(command, timeoutMs).catch(() => "");
}

async function shutdownApkSim(state: ApkSimState): Promise<void> {
  if (state.closed) return;
  state.closed = true;
  const child = state.child;
  if (child) {
    await sendQuietly(state, "quit", 2000);
    if (child.exitCode === null) child.kill("SIGTERM");
    state.child = null;
  }
  if (state.ownedPort !== null) {
    releasePort(state.ownedPort);
    state.ownedPort = null;
  }
  await state.domChannel?.disconnect().catch(() => undefined);
}

function apkEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `apksim ${label} failed: ${formatError(e)}` }),
  });
}

async function captureScreenshot(state: ApkSimState): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "spana-apksim-"));
  const shotPath = join(dir, "screen.png");
  try {
    await sendChecked(state, `shot ${shotPath}`);
    return readFileSync(shotPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function round(n: number): number {
  if (!Number.isFinite(n)) {
    throw new Error("apksim gesture coordinates and durations must be finite");
  }
  return Math.round(n);
}

function buildApkSimService(state: ApkSimState): RawDriverService {
  const { domChannel } = state;
  const tap = (x: number, y: number) => sendChecked(state, `tap ${round(x)} ${round(y)}`);
  const drag = (x1: number, y1: number, x2: number, y2: number, ms: number) =>
    sendChecked(state, `drag ${round(x1)} ${round(y1)} ${round(x2)} ${round(y2)} ${round(ms)}`);

  return {
    ...(domChannel ? { domChannel } : {}),

    getDeviceInfo: Effect.sync(() => ({
      platform: "android" as const,
      deviceId: `apksim:${state.port || "injected"}`,
      name: "apksim",
      isEmulator: true,
      screenWidth: state.screenSize.width,
      screenHeight: state.screenSize.height,
      driverType: "apksim" as const,
    })),

    dumpHierarchy: apkEffect("dumpHierarchy", async () => {
      const raw = await request(state, "ui tree");
      updateScreenSizeFromTree(state, raw);
      return raw;
    }),

    takeScreenshot: apkEffect("takeScreenshot", () => captureScreenshot(state)),

    tapAtCoordinate: (x, y) => apkEffect("tap", () => tap(x, y)),
    doubleTapAtCoordinate: (x, y) =>
      apkEffect("doubleTap", async () => {
        await tap(x, y);
        await tap(x, y);
      }),
    longPressAtCoordinate: (x, y, durationMs) =>
      apkEffect("longPress", () => drag(x, y, x, y, durationMs)),
    swipe: (startX, startY, endX, endY, durationMs) =>
      apkEffect("swipe", () => drag(startX, startY, endX, endY, durationMs)),

    inputText: (text) =>
      apkEffect("inputText", async () => {
        // The control protocol is line-based, so newlines cannot pass through.
        const sanitized = text.replaceAll("\r", "").replaceAll("\n", " ");
        await sendChecked(state, `type ${sanitized}`);
      }),
    pressKey: (key) => apkEffect("pressKey", () => sendChecked(state, mapKeyToApkSim(key))),
    hideKeyboard: apkEffect("hideKeyboard", () => sendQuietly(state, "key ESCAPE")),

    launchApp: (_appId, launchOpts) =>
      apkEffect("launchApp", async () => {
        if (launchOpts?.deepLink) {
          await sendChecked(state, `open ${launchOpts.deepLink}`);
          return;
        }
        await sendQuietly(state, launchOpts?.clearState ? "recreate" : "resume");
      }),
    stopApp: () => apkEffect("stopApp", () => sendQuietly(state, "home")),
    // An empty appId is the runtime's cleanup call: shut the whole instance down (unless warm).
    killApp: (appId) =>
      apkEffect("killApp", async () => {
        if (appId) {
          await sendQuietly(state, "home");
          return;
        }
        state.closeSocket?.();
        if (!state.warm) {
          await shutdownApkSim(state);
        }
      }),
    runBatch: (ops: readonly BatchStepOp[]) =>
      apkEffect("runBatch", async (): Promise<BatchRunResponse> => {
        const steps: BatchStepResult[] = [];
        for (let i = 0; i < ops.length; i++) {
          const op = ops[i];
          if (!op) continue;
          const t0 = performance.now();
          try {
            if (op.op === "pressKey") {
              await sendChecked(state, mapKeyToApkSim(op.key));
            } else if (op.op === "fill") {
              await sendChecked(
                state,
                `type ${op.text.replaceAll("\r", "").replaceAll("\n", " ")}`,
              );
            } else if (op.op === "tap") {
              await sendChecked(state, "ui tree");
            } else {
              throw new Error(`unsupported apksim batch op: ${op.op}`);
            }
            steps.push({
              command: op.op,
              status: "passed",
              durationMs: performance.now() - t0,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            steps.push({
              command: op.op,
              status: "failed",
              durationMs: performance.now() - t0,
              error: msg,
            });
            return { ok: false, failedIndex: i, error: msg, steps };
          }
        }
        return { ok: true, steps };
      }),
    backgroundApp: () => apkEffect("backgroundApp", () => sendQuietly(state, "home")),
    activateApp: () => apkEffect("activateApp", () => sendQuietly(state, "resume")),
    openLink: (url) => apkEffect("openLink", () => sendChecked(state, `open ${url}`)),
    clearAppState: () => apkEffect("clearAppState", () => sendQuietly(state, "recreate")),
    back: apkEffect("back", () => sendChecked(state, "back")),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      apkEffect("evaluate", async () => {
        if (!domChannel?.isConnected()) {
          throw new Error(
            `apksim (${state.packageName}) has no WebView CDP bridge; attach spana-bridge for evaluate()`,
          );
        }
        return domChannel.evaluate<T>(script, ...args);
      }),

    getContexts: () => Effect.succeed(["NATIVE_APP"]),
    getCurrentContext: () => Effect.succeed(state.currentContext),
    setContext: (ctx) =>
      Effect.sync(() => {
        state.currentContext = ctx;
      }),
  };
}

/** Attach to `controlPort` or an injected sender, else launch our own instance (port + child). */
async function connectApkSim(
  packageName: string,
  options: ApkSimDriverOptions,
): Promise<{ port: number; child: ChildProcess | null }> {
  const { controlPort = 0, binaryPath = "apksim", headless = true } = options;
  if (options.sender || controlPort) return { port: controlPort, child: null };
  if (options.warmApksim) {
    const scope = `${packageName}:${options.appPath ?? "default"}`;
    const warm = await getHealthyWarmDaemon("apksim", scope);
    if (warm) {
      const alive = await sendTcpControlCommand(warm.port, "ui rev", 1_000).catch(() => "");
      if (alive.startsWith("{")) {
        return { port: warm.port, child: null };
      }
    }
    const launched = await launchApkSim(options.appPath, binaryPath, headless);
    registerWarmDaemon({
      kind: "apksim",
      deviceId: scope,
      host: "127.0.0.1",
      port: launched.port,
      ...ifDefined(launched.child.pid, (value) => ({ pid: value })),
      bundleId: packageName,
      startedAt: new Date().toISOString(),
    });
    return launched;
  }
  return launchApkSim(options.appPath, binaryPath, headless);
}

async function createApkSimState(
  packageName: string,
  options: ApkSimDriverOptions,
): Promise<ApkSimState> {
  const { port, child } = await connectApkSim(packageName, options);
  const persistent = options.sender ? null : createApkSimTcpClient(port);
  return {
    packageName,
    send: options.sender ?? persistent!.send,
    ...ifDefined(persistent?.close, (defined) => ({ closeSocket: defined })),
    port,
    ownedPort: child ? port : null,
    child,
    warm: Boolean(options.warmApksim),
    screenSize: { width: 822, height: 1782 },
    currentContext: "NATIVE_APP",
    closed: false,
    domChannel: options.domChannel,
  };
}

/**
 * Create a Spana `RawDriverService` backed by `aglose/apksim` (`--control <port>`), which runs
 * unmodified Android APKs in-process without an emulator VM or Appium server.
 */
export function createApkSimDriver(
  packageName: string,
  options: ApkSimDriverOptions = {},
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.tryPromise({
    try: async () => {
      const state = await createApkSimState(packageName, options);
      const initialTree = await state.send("ui tree").catch(() => "");
      if (initialTree) updateScreenSizeFromTree(state, initialTree);
      return buildApkSimService(state);
    },
    catch: (e) => new DriverError({ message: `Failed to start apksim: ${formatError(e)}` }),
  }).pipe(Effect.withSpan("Spana.createApkSimDriver"));
}
