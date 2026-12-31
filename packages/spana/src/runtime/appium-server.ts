import { Data, Option, Predicate, Schema } from "effect";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { optionalItems } from "../core/compact.js";

/**
 * Opt-in local Appium server lifecycle management.
 *
 * When `execution.appium.autoStart` is true (or `--appium-auto-start` is
 * passed), spana spawns a local `appium` subprocess, waits for it to
 * become ready, and returns a URL + cleanup function. The server is torn
 * down on process exit (including Ctrl-C and test failures) via the
 * runCleanups mechanism in test-command.ts.
 *
 * This is for dev iteration on Appium driver bugs without burning cloud
 * minutes. Never starts implicitly — opt-in only.
 */

export interface AutoStartedAppium {
  url: string;
  stop: () => Promise<void>;
}

export interface AutoStartOptions {
  /** Max ms to wait for the server to become ready. Default: 30000 */
  readyTimeout?: number;
  /** Executable name. Default: "appium" */
  binary?: string;
  /** Extra CLI args to pass through to appium. */
  extraArgs?: readonly string[];
  /** Optional logger for server stdout/stderr (default: noop). */
  log?: (line: string) => void;
}

class PortInUseError extends Data.TaggedError("PortInUseError")<{
  readonly message: string;
}> {}

interface ExitTracker {
  error: Error | null;
}

const AppiumStatusJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    value: Schema.optional(
      Schema.Struct({
        ready: Schema.optional(Schema.Boolean),
      }),
    ),
  }),
);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        server.close();
        reject(new Error("Failed to allocate free port for Appium"));
      }
    });
  });
}

function spawnAppiumChild(
  binary: string,
  port: number,
  extraArgs: readonly string[] | undefined,
): ChildProcess {
  try {
    return spawn(
      binary,
      ["--port", String(port), "--base-path", "/", ...optionalItems(extraArgs)],
      {
        stdio: ["ignore", "pipe", "pipe"],
        // Detach so we can kill the whole process group on teardown.
        detached: false,
      },
    );
  } catch (e) {
    throw new Error(
      `Failed to spawn \`${binary}\`: ${Predicate.isError(e) ? e.message : String(e)}. ` +
        `Install Appium globally (npm i -g appium) and its drivers, or point --appium-url at an existing server.`,
      { cause: e },
    );
  }
}

function attachProcessListeners(
  child: ChildProcess,
  binary: string,
  port: number,
  log: (line: string) => void,
): ExitTracker {
  child.stdout?.setEncoding("utf-8");
  child.stderr?.setEncoding("utf-8");
  let outputTail = "";
  const onOutput = (chunk: string) => {
    outputTail = (outputTail + chunk).slice(-4000);
    for (const line of chunk.split(/\r?\n/)) {
      if (line) log(`[appium] ${line}`);
    }
  };
  child.stdout?.on("data", onOutput);
  child.stderr?.on("data", onOutput);

  // Fail fast if the child exits before we see readiness. "close" comes after its output ended.
  const tracker: ExitTracker = { error: null };
  child.once("close", (code, signal) => {
    if (tracker.error) return;
    const message =
      code === null
        ? `Appium server exited early with signal ${signal ?? "unknown"}`
        : `Appium server exited early with code ${code}`;
    tracker.error = /EADDRINUSE|already in use|port \d+ in use/i.test(outputTail)
      ? new PortInUseError({ message: `${message}: port ${port} is in use` })
      : new Error(message);
  });
  child.once("error", (err) => {
    tracker.error = new Error(
      `Failed to spawn \`${binary}\`: ${err.message}. ` +
        `Install Appium globally (npm i -g appium) and its drivers, or point --appium-url at an existing server.`,
      { cause: err },
    );
  });

  return tracker;
}

async function isAppiumReady(url: string): Promise<boolean> {
  const res = await fetch(`${url}/status`, {
    signal: AbortSignal.timeout(500),
  }).catch(() => null);
  if (!res?.ok) return false;
  const text = await res.text().catch(() => "");
  const parsed = Schema.decodeOption(AppiumStatusJsonSchema)(text);
  if (Option.isNone(parsed)) return false;
  return parsed.value.value?.ready !== false;
}

async function pollUntilReady(
  url: string,
  deadline: number,
  tracker: ExitTracker,
  log: (line: string) => void,
): Promise<void> {
  if (tracker.error) throw tracker.error;
  if (Date.now() >= deadline) {
    throw new Error(`Local Appium server did not become ready`);
  }
  if (await isAppiumReady(url)) {
    log(`[appium] ready on ${url}`);
    return;
  }
  await delay(200);
  return pollUntilReady(url, deadline, tracker, log);
}

function killChildQuietly(child: ChildProcess): void {
  try {
    child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}

async function waitForChildExit(child: ChildProcess, deadline: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) {
    return;
  }
  await delay(100);
  return waitForChildExit(child, deadline);
}

function createStopHandler(
  child: ChildProcess,
  url: string,
  log: (line: string) => void,
): () => Promise<void> {
  let stopped = false;
  return async () => {
    if (stopped) return;
    stopped = true;
    log(`[appium] stopping ${url}`);
    child.kill("SIGTERM");
    // Wait up to 5s for graceful shutdown, then SIGKILL.
    await waitForChildExit(child, Date.now() + 5_000);
    if (child.exitCode === null && child.signalCode === null) {
      log(`[appium] forcing kill`);
      child.kill("SIGKILL");
    }
  };
}

async function startOnce(opts: AutoStartOptions): Promise<AutoStartedAppium> {
  const binary = opts.binary ?? "appium";
  const readyTimeout = opts.readyTimeout ?? 30_000;
  const log = opts.log ?? (() => {});

  const port = await findFreePort();
  const url = `http://127.0.0.1:${port}`;
  log(`[appium] starting on ${url}`);

  const child = spawnAppiumChild(binary, port, opts.extraArgs);
  const tracker = attachProcessListeners(child, binary, port, log);

  try {
    await pollUntilReady(url, Date.now() + readyTimeout, tracker, log);
  } catch (e) {
    killChildQuietly(child);
    if (Predicate.isError(e) && /did not become ready/i.test(e.message)) {
      throw new Error(
        `Local Appium server at ${url} did not become ready within ${readyTimeout}ms. ` +
          `Check that \`${binary}\` is installed and that required drivers (xcuitest, uiautomator2) are installed.`,
        { cause: e },
      );
    }
    throw e;
  }

  return { url, stop: createStopHandler(child, url, log) };
}

async function startWithPortRetries(
  opts: AutoStartOptions,
  attempt: number,
): Promise<AutoStartedAppium> {
  try {
    return await startOnce(opts);
  } catch (e) {
    if (!Predicate.isTagged(e, "PortInUseError") || attempt >= 3) throw e;
    return startWithPortRetries(opts, attempt + 1);
  }
}

/**
 * Spawns a local Appium server on a free port and waits for it to be ready.
 *
 * @throws if the `appium` binary is not found, or if the server doesn't
 *         become ready within the timeout.
 */
export async function startLocalAppium(opts: AutoStartOptions = {}): Promise<AutoStartedAppium> {
  // The free port is only reserved until findFreePort closes its probe: another socket (a client
  // connection's local port) can take it before the server listens. Then try a new port.
  return startWithPortRetries(opts, 1);
}
