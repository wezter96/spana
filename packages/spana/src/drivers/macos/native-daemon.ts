import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isRecord } from "../../core/type-guards.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";

const execFileAsync = promisify(execFile);

export interface MacNativeDaemonClient {
  request<T extends Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  close(): Promise<void>;
}

export interface MacNativeDaemonOptions {
  /** Override precompiled binary path. */
  binaryPath?: string;
  /** Override Swift source path. */
  sourcePath?: string;
  /** Injectable spawn args for testing with a mock NDJSON stdio process. */
  command?: { file: string; args?: string[] };
  /** Request timeout in ms (default 15000). */
  timeoutMs?: number;
}

function defaultSourcePath(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    resolve(here, "../../../macos-daemon/SpanaMacDaemon.swift"),
    resolve(here, "../macos-daemon/SpanaMacDaemon.swift"),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

async function ensureMacDaemonBinary(options: MacNativeDaemonOptions = {}): Promise<string> {
  if (options.binaryPath && existsSync(options.binaryPath)) return options.binaryPath;
  if (process.platform !== "darwin") {
    throw new Error("Spana macOS native daemon requires macOS (darwin) with swiftc");
  }
  const srcPath = options.sourcePath ?? defaultSourcePath();
  if (!existsSync(srcPath)) {
    throw new Error(`SpanaMacDaemon.swift not found at ${srcPath}`);
  }
  const source = readFileSync(srcPath, "utf8");
  const digest = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const cacheDir = join(homedir(), ".cache", "spana", "macos-daemon");
  mkdirSync(cacheDir, { recursive: true });
  const binPath = join(cacheDir, `spana-mac-daemon-${digest}`);
  if (existsSync(binPath)) return binPath;
  await execFileAsync("swiftc", ["-O", "-o", binPath, srcPath], { timeout: 60_000 });
  return binPath;
}

/**
 * Create a persistent NDJSON stdio client talking to `SpanaMacDaemon` (single process,
 * ~1–5 ms per AX tree/input op instead of 150–400 ms `osascript` spawns).
 */
export function spawnMacNativeDaemonClient(
  file: string,
  args: string[] = [],
  defaultTimeoutMs = 15_000,
): MacNativeDaemonClient {
  const child: ChildProcess = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"] });
  let nextId = 1;
  let closed = false;
  const pending = new Map<
    number,
    {
      resolve: (val: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAll = (err: Error) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  if (child.stdout) {
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const id = typeof parsed["id"] === "number" ? parsed["id"] : -1;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      if (parsed["ok"] === false) {
        entry.reject(
          new Error(typeof parsed["error"] === "string" ? parsed["error"] : "macOS daemon error"),
        );
      } else {
        entry.resolve(parsed);
      }
    });
  }

  child.once("error", (err) => rejectAll(err));
  child.once("exit", (code, signal) => {
    closed = true;
    rejectAll(new Error(`macOS native daemon exited (${signal ?? code ?? "unknown"})`));
  });

  return {
    request<T extends Record<string, unknown>>(
      payload: Record<string, unknown>,
      timeoutMs = defaultTimeoutMs,
    ): Promise<T> {
      if (closed || !child.stdin?.writable) {
        return Promise.reject(new Error("macOS native daemon is closed"));
      }
      const id = nextId++;
      return new Promise<T>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectReq(new Error(`macOS daemon "${String(payload["op"])}" timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (val) => resolveReq(uncheckedCast<T>(val)),
          reject: rejectReq,
          timer,
        });
        child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`);
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      rejectAll(new Error("macOS native daemon closed"));
      child.stdin?.end();
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
          resolveExit();
        }, 1_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolveExit();
        }
      });
    },
  };
}

export async function createMacNativeDaemon(
  options: MacNativeDaemonOptions = {},
): Promise<MacNativeDaemonClient> {
  if (options.command) {
    return spawnMacNativeDaemonClient(
      options.command.file,
      options.command.args ?? [],
      options.timeoutMs,
    );
  }
  const bin = await ensureMacDaemonBinary(options);
  return spawnMacNativeDaemonClient(bin, [], options.timeoutMs);
}
