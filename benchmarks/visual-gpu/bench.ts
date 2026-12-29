#!/usr/bin/env bun
/**
 * Batch visual diff on 1920x1080 RGBA frames through Spana's public API: `diffRgbaBatch()` and
 * `diffRgbaBatchAsync()`. Backends are interleaved, so background load hits all of them.
 *
 *   bun benchmarks/visual-gpu/bench.ts [--frames 100] [--rounds 5] [--out results.json]
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  diffRgbaBatch,
  diffRgbaBatchAsync,
  shutdownGpuDiffDaemon,
  type RgbaBatchBackend,
  type RgbaBatchDiffResult,
} from "../../packages/spana/src/core/visual-gpu.js";
import { getNativeAcceleratorPath } from "../../packages/spana/src/core/native-accel.js";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { captureProvenance, median, repoRoot } from "../enterprise-repro/provenance.js";

const { values: flags } = parseArgs({
  options: {
    frames: { type: "string", default: "100" },
    rounds: { type: "string", default: "5" },
    out: { type: "string", default: join(import.meta.dir, "results.json") },
  },
});
const FRAMES = Number(flags.frames);
const ROUNDS = Number(flags.rounds);
if (!(FRAMES >= 16) || !(ROUNDS >= 1)) {
  throw new Error(
    "--frames must be 16 or more (the hybrid split starts there), --rounds 1 or more",
  );
}
const WIDTH = 1920;
const HEIGHT = 1080;
const PIXELS = WIDTH * HEIGHT;
const FRAME_BYTES = PIXELS * 4;
const THRESHOLD = 0.2;
const round = (ms: number) => Math.round(ms * 1000) / 1000;

const base = new Uint32Array(PIXELS * FRAMES);
for (let i = 0; i < base.length; i++) {
  // Opaque pixels with every channel below 128, from a fixed integer hash: the same on every host.
  base[i] = (Math.imul(i, 2_654_435_761) & 0x7f7f7f) | 0xff000000;
}

/** `base` with one run of changed pixels per frame, like a banner or panel that looks different. */
function changedCopy(changed: number): Uint32Array {
  const copy = base.slice();
  for (let f = 0; f < FRAMES; f++) {
    const start = f * PIXELS + ((Math.imul(f, 7919 * WIDTH) >>> 0) % (PIXELS - changed + 1));
    // Every channel moves by 128, far above the threshold, so no backend can round it away.
    for (let i = start; i < start + changed; i++) copy[i] = (copy[i] ?? 0) ^ 0x808080;
  }
  return copy;
}

interface Path {
  id: string;
  backend: RgbaBatchBackend;
  frames: number;
  diff: (a: Uint8Array, b: Uint8Array) => RgbaBatchDiffResult | Promise<RgbaBatchDiffResult>;
}

const cpuOnly = (frames: number): Path => ({
  id: frames === 1 ? "rust-single-frame" : "rust-mt-simd",
  backend: "rust-mt-simd",
  frames,
  diff: (a, b) =>
    diffRgbaBatch(a, b, WIDTH, HEIGHT, frames, { threshold: THRESHOLD, preferGpu: false }),
});
const paths: Path[] = [cpuOnly(FRAMES), cpuOnly(1)];
const skipped: { id: string; reason: string }[] = [];

if (!getNativeAcceleratorPath()) {
  throw new Error(
    "Build the Rust library first: (cd packages/spana-native && cargo build --release)",
  );
}
const temp = mkdtempSync(join(tmpdir(), "spana-visual-gpu-"));
if (process.platform === "darwin" && process.arch === "arm64") {
  if (!process.env["SPANA_GPU_DIFF_BIN"]) {
    const bin = join(temp, "spana-gpu-diff");
    const source = resolve(repoRoot, "packages/spana/macos-daemon/SpanaGpuDiff.swift");
    const frameworks = ["-framework", "Metal", "-framework", "Foundation"];
    execFileSync("swiftc", ["-O", ...frameworks, source, "-o", bin], { stdio: "inherit" });
    process.env["SPANA_GPU_DIFF_BIN"] = bin;
  }
  paths.push(
    {
      id: "metal-sync",
      backend: "metal-gpu",
      frames: FRAMES,
      diff: (a, b) =>
        diffRgbaBatch(a, b, WIDTH, HEIGHT, FRAMES, { threshold: THRESHOLD, preferGpu: true }),
    },
    {
      id: "hybrid-async",
      backend: "hybrid-cpu-gpu",
      frames: FRAMES,
      diff: (a, b) =>
        diffRgbaBatchAsync(a, b, WIDTH, HEIGHT, FRAMES, { threshold: THRESHOLD, preferGpu: true }),
    },
  );
} else {
  for (const id of ["metal-sync", "hybrid-async", "metal-kernel"]) {
    skipped.push({ id, reason: "needs macOS on Apple silicon" });
  }
}

async function timed(path: Path, a: Uint8Array, b: Uint8Array, changed: number): Promise<number> {
  const bytes = path.frames * FRAME_BYTES;
  const started = performance.now();
  const result = await path.diff(a.subarray(0, bytes), b.subarray(0, bytes));
  const ms = performance.now() - started;
  // Spana falls back to a slower backend without an error, so a wrong label must stop the run.
  if (result.backend !== path.backend) {
    throw new Error(`${path.id}: expected ${path.backend}, ran ${result.backend}`);
  }
  if (result.diffCounts.length !== path.frames || result.diffCounts.some((n) => n !== changed)) {
    throw new Error(`${path.id}: expected ${changed} changed pixels in every frame`);
  }
  return ms;
}

/** The kernel alone, from the helper's own `bench` command: buffers already sit in GPU memory. */
function metalKernel(frames: number, changedRatio: number) {
  const bin = process.env["SPANA_GPU_DIFF_BIN"];
  if (!bin || skipped.length > 0) return [];
  const args = ["--frames", frames, "--diff-pct", changedRatio, "--iters", 15].map(String);
  const parsed: unknown = JSON.parse(execFileSync(bin, ["bench", ...args], { encoding: "utf8" }));
  if (!isRecord(parsed)) throw new Error("metal-kernel: unexpected output");
  const medianMs = Number(parsed["medianMs"]);
  const perFrameMs = round(medianMs / frames);
  console.log(`metal-kernel       ${frames} frames ${changedRatio * 100}%: ${medianMs} ms`);
  return [{ device: String(parsed["device"]), frames, changedRatio, medianMs, perFrameMs }];
}

const provenance = captureProvenance();
const batches = [];
const kernel = [];
try {
  const a = new Uint8Array(base.buffer);
  for (const changedRatio of [0.01, 0.5]) {
    const changedPixelsPerFrame = Math.floor(PIXELS * changedRatio);
    const b = new Uint8Array(changedCopy(changedPixelsPerFrame).buffer);
    const series = paths.map((path) => ({ path, runs: Array.of<number>() }));
    // The first pass also starts the daemon and fills caches; it is reported apart.
    for (let r = 0; r <= ROUNDS; r++) {
      for (const { path, runs } of series) {
        runs.push(round(await timed(path, a, b, changedPixelsPerFrame)));
      }
    }
    for (const { path, runs } of series) {
      const [firstRunMs = 0, ...runsMs] = runs;
      const medianMs = round(median(runsMs));
      const { id, backend, frames } = path;
      const perFrameMs = round(medianMs / frames);
      console.log(`${id.padEnd(18)} ${frames} frames ${changedRatio * 100}%: ${medianMs} ms`);
      batches.push({
        id,
        backend,
        frames,
        changedRatio,
        changedPixelsPerFrame,
        firstRunMs,
        runsMs,
        medianMs,
        minMs: Math.min(...runsMs),
        maxMs: Math.max(...runsMs),
        perFrameMs,
      });
    }
    // 64 frames is the size of the earlier README and changelog snapshots.
    for (const frames of [64, FRAMES]) kernel.push(...metalKernel(frames, changedRatio));
  }
} finally {
  shutdownGpuDiffDaemon();
  rmSync(temp, { recursive: true, force: true });
}

const results = {
  schemaVersion: 1,
  suite: "benchmarks/visual-gpu",
  provenance,
  workload: { width: WIDTH, height: HEIGHT, threshold: THRESHOLD, rounds: ROUNDS },
  batches,
  metalKernel: kernel,
  skipped,
};
writeFileSync(flags.out, `${JSON.stringify(results, null, 2)}\n`);
console.log(`Saved ${flags.out}`);
