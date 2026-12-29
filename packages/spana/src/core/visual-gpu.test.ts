import { describe, expect, test } from "bun:test";
import { diffRgbaBatch, diffRgbaBatchAsync, shutdownGpuDiffDaemon } from "./visual-gpu.js";

describe("diffRgbaBatch", () => {
  test("computes identical per-frame perceptual diff counts across a contiguous batch", async () => {
    const w = 32;
    const h = 32;
    const frameBytes = w * h * 4;
    const frames = 4;
    const a = new Uint8Array(frameBytes * frames).fill(100);
    const b = new Uint8Array(a);
    // Frame 0: identical (0 diffs)
    // Frame 1: 5 changed pixels
    // Frame 2: 12 changed pixels
    // Frame 3: 25 changed pixels
    const expectedChanged = [0, 5, 12, 25];
    for (let f = 0; f < frames; f++) {
      const base = f * frameBytes;
      for (let p = 0; p < (expectedChanged[f] ?? 0); p++) {
        b[base + p * 4] = 250;
        b[base + p * 4 + 1] = 10;
        b[base + p * 4 + 2] = 10;
        b[base + p * 4 + 3] = 255;
      }
    }

    const res = diffRgbaBatch(a, b, w, h, frames, { threshold: 0.2, preferGpu: false });
    expect(res.diffCounts).toEqual(expectedChanged);
    const asyncRes = await diffRgbaBatchAsync(a, b, w, h, frames, {
      threshold: 0.2,
      preferGpu: false,
    });
    expect(asyncRes.diffCounts).toEqual(expectedChanged);
    shutdownGpuDiffDaemon();
  });

  test("returns empty diffCounts for zero frames", () => {
    const empty = new Uint8Array(0);
    expect(diffRgbaBatch(empty, empty, 16, 16, 0).diffCounts).toEqual([]);
  });
});
