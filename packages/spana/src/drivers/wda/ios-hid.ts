import { Option, Predicate, Result, Schema } from "effect";
import { ifDefined, ifTruthy } from "../../core/compact.js";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface IosHidReadyInfo {
  transport: "indigo" | "dtuhid";
  coreSimulatorVersion: string;
  screenWidth: number;
  screenHeight: number;
  scale: number;
}

export interface IosHidClientOptions {
  /** Override path to the compiled helper binary (used in tests or prebuilt setups; or `SPANA_IOS_HID_BINARY`). */
  binaryPath?: string;
  /** Override path to `SpanaIosHid.swift` source (or `SPANA_IOS_HID_SOURCE`). */
  sourcePath?: string;
  /** Override cache directory for the compiled binary (default: `~/.spana/cache/ios-hid`). */
  cacheDir?: string;
  /** Startup readiness timeout in ms (default: 5000). */
  startTimeoutMs?: number;
  /** Per-request timeout in ms (default: 10000). */
  requestTimeoutMs?: number;
}

export interface IosHidActionOptions {
  orientation?: "portrait" | "landscape";
  holdMs?: number;
}

type HidParamValue = string | number | boolean | undefined;
type HidParams = Record<string, HidParamValue>;

const DEFAULT_START_TIMEOUT_MS = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const HidPayloadJsonSchema = Schema.fromJsonString(Schema.JsonObject);

/** Resolve the bundled `SpanaIosHid.swift` source path from either `src/` or bundled `dist/chunk-*.js`. */
export function resolveIosHidSourcePath(
  fromUrl = import.meta.url,
  explicitSourcePath?: string,
): string | null {
  const override = explicitSourcePath ?? process.env["SPANA_IOS_HID_SOURCE"];
  if (override && existsSync(override)) return override;

  const here = dirname(fileURLToPath(fromUrl));
  const candidates = [
    // Bundled npm package: <pkg>/dist/chunk-*.js -> <pkg>/ios-hid/SpanaIosHid.swift
    resolve(here, "../ios-hid/SpanaIosHid.swift"),
    resolve(here, "../../ios-hid/SpanaIosHid.swift"),
    // Source checkout: packages/spana/src/drivers/wda/ios-hid.ts -> packages/spana/ios-hid/SpanaIosHid.swift
    resolve(here, "../../../ios-hid/SpanaIosHid.swift"),
    resolve(here, "../../../../ios-hid/SpanaIosHid.swift"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function isNonEmptyFile(filePath: string): boolean {
  const result = Result.try(() => statSync(filePath).size > 0);
  return Result.isSuccess(result) && result.success;
}

function compileIosHidBinary(sourcePath: string, binPath: string): string | null {
  const tmpPath = `${binPath}.${process.pid}.tmp`;
  const compile = spawnSync(
    "/usr/bin/swiftc",
    ["-O", "-parse-as-library", sourcePath, "-o", tmpPath],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (compile.status !== 0 || !existsSync(tmpPath)) {
    return null;
  }

  // Atomic rename into cache so concurrent workers never observe a half-written binary
  try {
    renameSync(tmpPath, binPath);
    return binPath;
  } catch {
    return existsSync(binPath) ? binPath : tmpPath;
  }
}

/**
 * Compile `SpanaIosHid.swift` once per source hash into `~/.spana/cache/ios-hid/` and return
 * the cached binary path. Returns `null` on non-macOS hosts or if `swiftc` is unavailable.
 */
function ensureIosHidBinary(options?: { sourcePath?: string; cacheDir?: string }): string | null {
  if (process.platform !== "darwin") return null;

  const sourcePath = options?.sourcePath ?? resolveIosHidSourcePath();
  if (!sourcePath || !existsSync(sourcePath)) return null;

  const source = readFileSync(sourcePath);
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const cacheDir = options?.cacheDir ?? join(homedir(), ".spana", "cache", "ios-hid");
  const binPath = join(cacheDir, `spana-ios-hid-${hash}`);

  if (isNonEmptyFile(binPath)) return binPath;

  mkdirSync(cacheDir, { recursive: true });
  return compileIosHidBinary(sourcePath, binPath);
}

interface PendingCall {
  resolve: (value: Schema.JsonObject) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent NDJSON client for `SpanaIosHid`, delivering direct CoreSimulator/SimulatorKit
 * HID touch & button events (~15–40 ms per tap vs ~350–500 ms through WDA/XCTest).
 *
 * Supports both legacy IndigoHID (`CoreSimulator < 1155.4`, Xcode 15–26) and modern
 * DTUHID (`CoreSimulator >= 1155.4`, Xcode 27+).
 */
export class IosHidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IosHidInputError";
  }
}

function finiteHidValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new IosHidInputError("iOS HID gesture coordinates and durations must be finite");
  }
  return value;
}

function finiteOptionalHidValue(value: number | undefined): void {
  if (value !== undefined) finiteHidValue(value);
}

export class IosHidClient {
  readonly info: IosHidReadyInfo;
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private closed = false;
  private buffer = "";
  private pending = new Map<number, PendingCall>();
  private requestTimeoutMs: number;

  private constructor(
    proc: ChildProcessWithoutNullStreams,
    info: IosHidReadyInfo,
    requestTimeoutMs: number,
  ) {
    this.proc = proc;
    this.info = info;
    this.requestTimeoutMs = requestTimeoutMs;

    proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) this.handleLine(line);
        idx = this.buffer.indexOf("\n");
      }
    });

    proc.on("exit", (code, signal) => {
      this.closed = true;
      const err = new Error(
        `spana-ios-hid exited (code=${code ?? "null"}, signal=${signal ?? "none"})`,
      );
      for (const [, call] of this.pending) {
        clearTimeout(call.timer);
        call.reject(err);
      }
      this.pending.clear();
    });
  }

  /**
   * Launch and connect `spana-ios-hid` to a booted iOS Simulator UDID.
   * Throws if the helper cannot start or connect (callers in `"auto"` mode catch and fall back to WDA).
   */
  static async connect(
    simulatorUdid: string,
    options?: IosHidClientOptions,
  ): Promise<IosHidClient> {
    const envBinary = process.env["SPANA_IOS_HID_BINARY"];
    const binaryPath =
      options?.binaryPath ??
      (envBinary && existsSync(envBinary) ? envBinary : undefined) ??
      ensureIosHidBinary({
        ...ifDefined(options?.cacheDir, (defined) => ({ cacheDir: defined })),
        ...ifDefined(options?.sourcePath, (defined) => ({ sourcePath: defined })),
      });
    if (!binaryPath) {
      throw new Error("spana-ios-hid binary unavailable on this host");
    }

    const startTimeoutMs = options?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const proc = spawn(binaryPath, [simulatorUdid], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const ready = await new Promise<IosHidReadyInfo>((resolveReady, rejectReady) => {
      let buf = "";
      let stderrBuf = "";
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stdout.off("data", onStdout);
        proc.stderr.off("data", onStderr);
        proc.off("error", onError);
        proc.off("exit", onExit);
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => {
          proc.kill("SIGKILL");
          rejectReady(new Error(`spana-ios-hid did not become ready within ${startTimeoutMs}ms`));
        });
      }, startTimeoutMs);

      const onStderr = (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      };

      const onError = (err: Error) => {
        finish(() => rejectReady(err));
      };

      const onExit = (code: number | null) => {
        finish(() =>
          rejectReady(
            new Error(
              `spana-ios-hid exited before ready (code=${code ?? "null"})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
            ),
          ),
        );
      };

      const onStdout = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const idx = buf.indexOf("\n");
        if (idx === -1) return;
        const line = buf.slice(0, idx).trim();
        const decoded = Schema.decodeOption(HidPayloadJsonSchema)(line);
        if (Option.isNone(decoded)) {
          finish(() => {
            proc.kill("SIGKILL");
            rejectReady(new Error(`spana-ios-hid invalid ready payload: ${line}`));
          });
          return;
        }
        const parsed = decoded.value;
        if (parsed["ready"] !== true) {
          finish(() => {
            proc.kill("SIGKILL");
            rejectReady(
              new Error(
                `spana-ios-hid startup failed: ${typeof parsed["error"] === "string" ? parsed["error"] : "unknown"}`,
              ),
            );
          });
          return;
        }
        finish(() =>
          resolveReady({
            transport: parsed["transport"] === "dtuhid" ? "dtuhid" : "indigo",
            coreSimulatorVersion:
              typeof parsed["coreSimulatorVersion"] === "string"
                ? parsed["coreSimulatorVersion"]
                : "unknown",
            screenWidth: Number(parsed["screenWidth"] ?? 0),
            screenHeight: Number(parsed["screenHeight"] ?? 0),
            scale: Number(parsed["scale"] ?? 1),
          }),
        );
      };

      proc.stdout.on("data", onStdout);
      proc.stderr.on("data", onStderr);
      proc.on("error", onError);
      proc.on("exit", onExit);
    });

    return new IosHidClient(proc, ready, requestTimeoutMs);
  }

  private handleLine(line: string): void {
    const decoded = Schema.decodeOption(HidPayloadJsonSchema)(line);
    if (Option.isNone(decoded)) return;
    const parsed = decoded.value;
    const id = Number(parsed["id"]);
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    if (parsed["ok"] === true) {
      call.resolve(parsed);
    } else {
      call.reject(
        new Error(
          `spana-ios-hid: ${typeof parsed["error"] === "string" ? parsed["error"] : "unknown error"}`,
        ),
      );
    }
  }

  private call(
    method: string,
    params: HidParams = {},
    timeoutMs?: number,
  ): Promise<Schema.JsonObject> {
    if (this.closed) {
      return Promise.reject(new Error("spana-ios-hid client is closed"));
    }
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`spana-ios-hid ${method} timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, method, ...params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        rejectCall(Predicate.isError(err) ? err : new Error(String(err)));
      }
    });
  }

  isAlive(): boolean {
    return !this.closed;
  }

  async ping(): Promise<void> {
    await this.call("ping");
  }

  async tap(x: number, y: number, opts?: IosHidActionOptions): Promise<void> {
    finiteHidValue(x);
    finiteHidValue(y);
    finiteOptionalHidValue(opts?.holdMs);
    await this.call("tap", {
      x,
      y,
      ...ifDefined(opts?.holdMs, (holdMs) => ({ holdMs })),
      ...ifTruthy(opts?.orientation, (orientation) => ({ orientation })),
    });
  }

  async doubleTap(x: number, y: number, opts?: IosHidActionOptions): Promise<void> {
    finiteHidValue(x);
    finiteHidValue(y);
    finiteOptionalHidValue(opts?.holdMs);
    await this.call("doubleTap", {
      x,
      y,
      ...ifTruthy(opts?.orientation, (orientation) => ({ orientation })),
    });
  }

  async longPress(
    x: number,
    y: number,
    durationMs: number,
    opts?: IosHidActionOptions,
  ): Promise<void> {
    finiteHidValue(x);
    finiteHidValue(y);
    finiteHidValue(durationMs);
    finiteOptionalHidValue(opts?.holdMs);
    await this.call(
      "longPress",
      {
        x,
        y,
        durationMs,
        ...ifTruthy(opts?.orientation, (orientation) => ({ orientation })),
      },
      Math.max(this.requestTimeoutMs, durationMs + 5000),
    );
  }

  async swipe(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs: number,
    opts?: IosHidActionOptions,
  ): Promise<void> {
    finiteHidValue(fromX);
    finiteHidValue(fromY);
    finiteHidValue(toX);
    finiteHidValue(toY);
    finiteHidValue(durationMs);
    finiteOptionalHidValue(opts?.holdMs);
    await this.call(
      "swipe",
      {
        fromX,
        fromY,
        toX,
        toY,
        durationMs,
        ...ifTruthy(opts?.orientation, (orientation) => ({ orientation })),
      },
      Math.max(this.requestTimeoutMs, durationMs + 5000),
    );
  }

  async pinch(
    cx: number,
    cy: number,
    r1: number,
    r2: number,
    durationMs: number,
    opts?: IosHidActionOptions,
  ): Promise<void> {
    finiteHidValue(cx);
    finiteHidValue(cy);
    finiteHidValue(r1);
    finiteHidValue(r2);
    finiteHidValue(durationMs);
    finiteOptionalHidValue(opts?.holdMs);
    await this.call(
      "pinch",
      {
        cx,
        cy,
        r1,
        r2,
        durationMs,
        ...ifTruthy(opts?.orientation, (orientation) => ({ orientation })),
      },
      Math.max(this.requestTimeoutMs, durationMs + 5000),
    );
  }

  async pressButton(name: string): Promise<void> {
    await this.call("button", { name });
  }

  async pressKey(usageCode: number, shift = false): Promise<void> {
    await this.call("key", { usageCode, shift });
  }

  async typeText(text: string, keyDelayMs = 12): Promise<void> {
    const estimatedMs = text.length * Math.max(12, keyDelayMs) + 5000;
    await this.call("type", { text, keyDelayMs }, Math.max(this.requestTimeoutMs, estimatedMs));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.call("quit", {}, 1000);
    } catch {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // already exited
      }
    } finally {
      this.closed = true;
    }
  }
}
