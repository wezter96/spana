/**
 * Batched zero-PNG RGBA8888 perceptual visual diffing with automatic backend selection and
 * optional parallel CPU+GPU hybrid execution:
 *   1. Persistent Apple Silicon Metal GPU daemon (`SpanaGpuDiff daemon`, zero-copy unified memory)
 *      — runs off-CPU so browser workers keep 100% of CPU cores, or pairs with Rust MT-SIMD in
 *      `hybrid` mode to split large batches across both GPU and CPU concurrently.
 *   2. Multi-threaded Rust 64-byte SIMD batch diff (`spana_diff_rgba_batch`).
 *   3. Single-frame native Rust SIMD loop (`spana_diff_rgba`).
 *   4. Pure TypeScript YIQ perceptual fallback.
 */
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { diffRgbaBatchNative, diffRgbaNative } from "./native-accel.js";

export type RgbaBatchBackend = "hybrid-cpu-gpu" | "metal-gpu" | "rust-mt-simd" | "rust-simd" | "js";

export interface RgbaBatchDiffResult {
  backend: RgbaBatchBackend;
  diffCounts: number[];
}

export interface RgbaBatchDiffOptions {
  /** Per-pixel YIQ sensitivity 0–1 (default: 0.2). */
  threshold?: number;
  /** Prefer Metal GPU on macOS even for small batches (default: auto when frameCount >= 8). */
  preferGpu?: boolean;
  /** Fraction of frames routed to GPU in `hybrid` mode (default: 0.75). */
  gpuSplitRatio?: number;
}

function findMetalDiffBinary(): string | null {
  if (process.platform !== "darwin") return null;
  const envPath = process.env["SPANA_GPU_DIFF_BIN"];
  if (envPath && existsSync(envPath)) return envPath;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../macos-daemon/spana-gpu-diff"),
    resolve(here, "../macos-daemon/spana-gpu-diff"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

interface GpuDaemonClient {
  child: ChildProcessByStdio<Writable, Readable, null>;
  ready: Promise<boolean>;
  pending: Array<(line: string | null) => void>;
  buffer: string;
}

let activeDaemon: GpuDaemonClient | null = null;

function getOrStartGpuDaemon(): GpuDaemonClient | null {
  if (activeDaemon && !activeDaemon.child.killed && activeDaemon.child.exitCode === null) {
    return activeDaemon;
  }
  const bin = findMetalDiffBinary();
  if (!bin) return null;
  try {
    const child = spawn(bin, ["daemon"], { stdio: ["pipe", "pipe", "ignore"] });
    child.unref();
    const pending: Array<(line: string | null) => void> = [];
    const client: GpuDaemonClient = {
      child,
      ready: Promise.resolve(false),
      pending,
      buffer: "",
    };
    const flushLines = () => {
      for (;;) {
        const nl = client.buffer.indexOf("\n");
        if (nl < 0) break;
        const line = client.buffer.slice(0, nl).trim();
        client.buffer = client.buffer.slice(nl + 1);
        const resolver = client.pending.shift();
        if (resolver) resolver(line);
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      client.buffer += chunk;
      flushLines();
    });
    const onDone = () => {
      while (client.pending.length > 0) {
        client.pending.shift()?.(null);
      }
      if (activeDaemon === client) activeDaemon = null;
    };
    child.once("exit", onDone);
    child.once("error", onDone);
    client.ready = new Promise<boolean>((resolveReady) => {
      client.pending.push((line) => {
        if (!line) {
          resolveReady(false);
          return;
        }
        try {
          const parsed: unknown = JSON.parse(line);
          resolveReady(
            typeof parsed === "object" &&
              parsed !== null &&
              "ready" in parsed &&
              parsed.ready === true,
          );
        } catch {
          resolveReady(false);
        }
      });
    });
    activeDaemon = client;
    return client;
  } catch {
    return null;
  }
}

/** Stop the persistent Metal GPU diff daemon if one was started in this process. */
export function shutdownGpuDiffDaemon(): void {
  const client = activeDaemon;
  activeDaemon = null;
  if (!client) return;
  try {
    client.child.stdin.end("quit\n");
    client.child.kill("SIGTERM");
  } catch {
    // ignore already-exited daemon
  }
}

async function tryMetalDaemonBatchDiff(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  frameCount: number,
  threshold: number,
): Promise<number[] | null> {
  const client = getOrStartGpuDaemon();
  if (!client || !(await client.ready)) return null;
  const dir = mkdtempSync(join(tmpdir(), "spana-gpu-diff-"));
  try {
    const fileA = join(dir, "a.rgba");
    const fileB = join(dir, "b.rgba");
    writeFileSync(fileA, a);
    writeFileSync(fileB, b);
    const line = await new Promise<string | null>((resolveLine) => {
      client.pending.push(resolveLine);
      client.child.stdin.write(
        `${width}\t${height}\t${frameCount}\t${threshold}\t${fileA}\t${fileB}\n`,
      );
    });
    if (!line) return null;
    const parsed: unknown = JSON.parse(line);
    if (
      Array.isArray(parsed) &&
      parsed.length === frameCount &&
      parsed.every((v) => typeof v === "number")
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tryMetalBatchDiffSync(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  frameCount: number,
  threshold: number,
): number[] | null {
  const bin = findMetalDiffBinary();
  if (!bin) return null;
  const dir = mkdtempSync(join(tmpdir(), "spana-gpu-diff-"));
  try {
    const fileA = join(dir, "a.rgba");
    const fileB = join(dir, "b.rgba");
    writeFileSync(fileA, a);
    writeFileSync(fileB, b);
    const stdout = execFileSync(
      bin,
      ["batch", String(width), String(height), String(frameCount), String(threshold), fileA, fileB],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const parsed: unknown = JSON.parse(stdout);
    if (
      Array.isArray(parsed) &&
      parsed.length === frameCount &&
      parsed.every((v) => typeof v === "number")
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function diffOneFrameJs(
  a: Uint8Array,
  b: Uint8Array,
  offset: number,
  frameBytes: number,
  maxDelta: number,
): number {
  let diff = 0;
  const end = offset + frameBytes;
  for (let i = offset; i < end; i += 4) {
    let r1 = a[i] ?? 0;
    let g1 = a[i + 1] ?? 0;
    let b1 = a[i + 2] ?? 0;
    const a1 = a[i + 3] ?? 255;
    let r2 = b[i] ?? 0;
    let g2 = b[i + 1] ?? 0;
    let b2 = b[i + 2] ?? 0;
    const a2 = b[i + 3] ?? 255;
    if (r1 === r2 && g1 === g2 && b1 === b2 && a1 === a2) continue;
    if (a1 < 255) {
      const alpha = a1 / 255;
      r1 = 255 + (r1 - 255) * alpha;
      g1 = 255 + (g1 - 255) * alpha;
      b1 = 255 + (b1 - 255) * alpha;
    }
    if (a2 < 255) {
      const alpha = a2 / 255;
      r2 = 255 + (r2 - 255) * alpha;
      g2 = 255 + (g2 - 255) * alpha;
      b2 = 255 + (b2 - 255) * alpha;
    }
    const dr = r1 - r2;
    const dg = g1 - g2;
    const db = b1 - b2;
    const y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
    const ii = dr * 0.59597799 - dg * 0.2741761 - db * 0.32180189;
    const q = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694;
    if (0.5053 * y * y + 0.299 * ii * ii + 0.1957 * q * q > maxDelta) {
      diff += 1;
    }
  }
  return diff;
}

function diffBatchCpu(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  frameCount: number,
  threshold: number,
): RgbaBatchDiffResult {
  const frameBytes = width * height * 4;
  const mtCounts = diffRgbaBatchNative(a, b, width, height, frameCount, threshold);
  if (mtCounts) return { backend: "rust-mt-simd", diffCounts: mtCounts };

  const singleFirst = diffRgbaNative(
    a.subarray(0, frameBytes),
    b.subarray(0, frameBytes),
    width,
    height,
    threshold,
  );
  if (singleFirst !== null) {
    const counts = [singleFirst];
    for (let f = 1; f < frameCount; f++) {
      const off = f * frameBytes;
      const c = diffRgbaNative(
        a.subarray(off, off + frameBytes),
        b.subarray(off, off + frameBytes),
        width,
        height,
        threshold,
      );
      counts.push(c ?? 0);
    }
    return { backend: "rust-simd", diffCounts: counts };
  }

  const maxDelta = 35215 * threshold * threshold;
  const counts: number[] = [];
  for (let f = 0; f < frameCount; f++) {
    counts.push(diffOneFrameJs(a, b, f * frameBytes, frameBytes, maxDelta));
  }
  return { backend: "js", diffCounts: counts };
}

/**
 * Synchronous batched zero-PNG RGBA8888 perceptual diff across `frameCount` contiguous frames,
 * picking the fastest available backend (Metal GPU -> Rust MT SIMD -> Rust SIMD -> JS).
 */
export function diffRgbaBatch(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  frameCount: number,
  options: RgbaBatchDiffOptions = {},
): RgbaBatchDiffResult {
  const threshold = options.threshold ?? 0.2;
  if (frameCount <= 0 || width <= 0 || height <= 0) {
    return { backend: "js", diffCounts: [] };
  }
  const wantGpu = options.preferGpu ?? (process.env["SPANA_GPU_DIFF"] === "1" || frameCount >= 8);
  if (wantGpu) {
    const gpuCounts = tryMetalBatchDiffSync(a, b, width, height, frameCount, threshold);
    if (gpuCounts) return { backend: "metal-gpu", diffCounts: gpuCounts };
  }
  return diffBatchCpu(a, b, width, height, frameCount, threshold);
}

/**
 * Async batched RGBA8888 perceptual diff that leverages a warm persistent Metal GPU daemon and,
 * for large batches (`frameCount >= 16`), splits work concurrently across BOTH GPU and multi-threaded
 * CPU SIMD (`hybrid-cpu-gpu`) so the entire machine executes in parallel.
 */
export async function diffRgbaBatchAsync(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  frameCount: number,
  options: RgbaBatchDiffOptions = {},
): Promise<RgbaBatchDiffResult> {
  const threshold = options.threshold ?? 0.2;
  if (frameCount <= 0 || width <= 0 || height <= 0) {
    return { backend: "js", diffCounts: [] };
  }
  const wantGpu = options.preferGpu ?? (process.env["SPANA_GPU_DIFF"] === "1" || frameCount >= 8);
  if (wantGpu && findMetalDiffBinary()) {
    const ratio = Math.min(0.95, Math.max(0.1, options.gpuSplitRatio ?? 0.75));
    const gpuFrames = frameCount >= 16 ? Math.floor(frameCount * ratio) : frameCount;
    const cpuFrames = frameCount - gpuFrames;
    const frameBytes = width * height * 4;
    const gpuBytes = gpuFrames * frameBytes;
    const gpuPromise = tryMetalDaemonBatchDiff(
      a.subarray(0, gpuBytes),
      b.subarray(0, gpuBytes),
      width,
      height,
      gpuFrames,
      threshold,
    );
    if (cpuFrames > 0) {
      const cpuRes = diffBatchCpu(
        a.subarray(gpuBytes, frameCount * frameBytes),
        b.subarray(gpuBytes, frameCount * frameBytes),
        width,
        height,
        cpuFrames,
        threshold,
      );
      const gpuCounts = await gpuPromise;
      if (gpuCounts) {
        return {
          backend: "hybrid-cpu-gpu",
          diffCounts: [...gpuCounts, ...cpuRes.diffCounts],
        };
      }
      // Daemon failed mid-flight: compute the first slice on CPU too.
      const rest = diffBatchCpu(
        a.subarray(0, gpuBytes),
        b.subarray(0, gpuBytes),
        width,
        height,
        gpuFrames,
        threshold,
      );
      return {
        backend: rest.backend,
        diffCounts: [...rest.diffCounts, ...cpuRes.diffCounts],
      };
    }
    const gpuCounts = await gpuPromise;
    if (gpuCounts) return { backend: "metal-gpu", diffCounts: gpuCounts };
  }
  return diffBatchCpu(a, b, width, height, frameCount, threshold);
}
