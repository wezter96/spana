#!/usr/bin/env bun
import { dlopen, FFIType, ptr } from "bun:ffi";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PNG } from "../../packages/spana/node_modules/pngjs/lib/png.js";
import {
  annotateFrameNative,
  annotateRgbaNative,
  comparePngNative,
  diffRgbaNative,
  fingerprintPngNative,
  fingerprintRgbaNative,
} from "../../packages/spana/src/core/native-accel.js";

const W = 1920;
const H = 1080;
const BYTE_LEN = W * H * 4;
const WARMUP = 5;
const ITERS = 30;
const THRESHOLD = 0.2;
const THRESHOLD_Q16 = Math.round(THRESHOLD * 65536);
const LABEL = "Spana / Context Manager / Step 042  Click: btn-save-context";
const LABEL_BYTES = new TextEncoder().encode(LABEL);

const bloodLibPath = resolve(import.meta.dir, "../../packages/spana-blood/build/libspana_blood.so");
const blood = dlopen(bloodLibPath, {
  spana_blood_diff_rgba: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u32,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.u64,
  },
  spana_blood_fingerprint_rgba: {
    args: [FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u64],
    returns: FFIType.u32,
  },
  spana_blood_annotate_rgba: {
    args: [
      FFIType.ptr,
      FFIType.u64,
      FFIType.u32,
      FFIType.u32,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u32,
      FFIType.i32,
      FFIType.i32,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.u32,
  },
}).symbols;

function makeFrames(): {
  base: Uint8Array;
  diff1Pct: Uint8Array;
  basePng: Buffer;
  diffPng: Buffer;
} {
  const base = new Uint8Array(BYTE_LEN);
  for (let y = 0; y < H; y++) {
    const row = y * W * 4;
    for (let x = 0; x < W; x++) {
      const i = row + x * 4;
      base[i] = (x * 13 + y * 3) & 255;
      base[i + 1] = (y * 7 + 40) & 255;
      base[i + 2] = (x + y) & 255;
      base[i + 3] = 255;
    }
  }
  const diff1Pct = base.slice();
  // Flip ~1% of pixels (top 11 rows ≈ 21,120 px)
  for (let y = 0; y < 11; y++) {
    const row = y * W * 4;
    for (let x = 0; x < W; x++) {
      const i = row + x * 4;
      diff1Pct[i] = 255 - (diff1Pct[i] ?? 0);
      diff1Pct[i + 1] = 255 - (diff1Pct[i + 1] ?? 0);
      diff1Pct[i + 2] = 0;
    }
  }
  const pngA = new PNG({ width: W, height: H });
  pngA.data.set(base);
  const pngB = new PNG({ width: W, height: H });
  pngB.data.set(diff1Pct);
  return {
    base,
    diff1Pct,
    basePng: PNG.sync.write(pngA),
    diffPng: PNG.sync.write(pngB),
  };
}

function jsDiffRgba(a: Uint8Array, b: Uint8Array, threshold: number): number {
  const maxDelta = 35215 * threshold * threshold;
  let diffs = 0;
  for (let i = 0; i < a.byteLength; i += 4) {
    const r1 = a[i] ?? 0;
    const g1 = a[i + 1] ?? 0;
    const b1 = a[i + 2] ?? 0;
    const a1 = a[i + 3] ?? 255;
    const r2 = b[i] ?? 0;
    const g2 = b[i + 1] ?? 0;
    const b2 = b[i + 2] ?? 0;
    const a2 = b[i + 3] ?? 255;
    if (r1 === r2 && g1 === g2 && b1 === b2 && a1 === a2) continue;
    const dr = r1 - r2;
    const dg = g1 - g2;
    const db = b1 - b2;
    const y = dr * 0.2988953 + dg * 0.5866225 + db * 0.11448223;
    const iv = dr * 0.595978 - dg * 0.2741761 - db * 0.3218019;
    const q = dr * 0.21147017 - dg * 0.5226171 + db * 0.31114695;
    if (0.5053 * y * y + 0.299 * iv * iv + 0.1957 * q * q > maxDelta) diffs++;
  }
  return diffs;
}

function jsFnvAndDhash(rgba: Uint8Array): { fnv64: bigint; dhash64: bigint } {
  let h = 0xcbf29ce484222325n;
  const prime = 0x0100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < rgba.byteLength; i++) {
    h = ((h ^ BigInt(rgba[i] ?? 0)) * prime) & mask;
  }
  const grid = new Uint32Array(72);
  for (let gy = 0; gy < 8; gy++) {
    const sy = Math.floor((gy * H) / 8);
    for (let gx = 0; gx < 9; gx++) {
      const sx = Math.floor((gx * W) / 9);
      const idx = (sy * W + sx) * 4;
      grid[gy * 9 + gx] =
        (77 * (rgba[idx] ?? 0) + 150 * (rgba[idx + 1] ?? 0) + 29 * (rgba[idx + 2] ?? 0)) >> 8;
    }
  }
  let dhash = 0n;
  let bit = 0n;
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      if ((grid[gy * 9 + gx] ?? 0) > (grid[gy * 9 + gx + 1] ?? 0)) dhash |= 1n << bit;
      bit++;
    }
  }
  return { fnv64: h, dhash64: dhash };
}

function bench(
  name: string,
  fn: () => void,
  iters = ITERS,
): { name: string; medianMs: number; p95Ms: number; iters: number } {
  for (let i = 0; i < WARMUP; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  const sorted = times.toSorted((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
  return { name, medianMs: Number(med.toFixed(3)), p95Ms: Number(p95.toFixed(3)), iters };
}

const { base, diff1Pct, basePng, diffPng } = makeFrames();
const emptyOut = new Uint8Array(4);
const dstRust = new Uint8Array(W * (H + 36) * 4);
const dstBlood = new Uint8Array(W * (H + 36) * 4);
const bloodHashes = new Uint8Array(16);
const bloodHashesView = new DataView(bloodHashes.buffer);

// Correctness parity check (must be bit-exact between Blood and Rust!)
const rustDiffCnt = diffRgbaNative(base, diff1Pct, W, H, THRESHOLD) ?? -1;
const bloodDiffCnt = Number(
  blood.spana_blood_diff_rgba(
    ptr(base),
    base.byteLength,
    ptr(diff1Pct),
    diff1Pct.byteLength,
    THRESHOLD_Q16,
    ptr(emptyOut),
    0,
  ),
);
const rustDiffId = diffRgbaNative(base, base, W, H, THRESHOLD) ?? -1;
const bloodDiffId = Number(
  blood.spana_blood_diff_rgba(
    ptr(base),
    base.byteLength,
    ptr(base),
    base.byteLength,
    THRESHOLD_Q16,
    ptr(emptyOut),
    0,
  ),
);
const jsDiffCnt = jsDiffRgba(base, diff1Pct, THRESHOLD);

const rustFp = fingerprintRgbaNative(base, W, H);
blood.spana_blood_fingerprint_rgba(ptr(base), base.byteLength, W, H, ptr(bloodHashes), 16);
const bloodFp = {
  fnv64: bloodHashesView.getBigUint64(0, true),
  dhash64: bloodHashesView.getBigUint64(8, true),
};
annotateRgbaNative(base, W, H, LABEL, true, 960, 540, dstRust);
blood.spana_blood_annotate_rgba(
  ptr(base),
  base.byteLength,
  W,
  H,
  ptr(LABEL_BYTES),
  LABEL_BYTES.byteLength,
  1,
  960,
  540,
  ptr(dstBlood),
  dstBlood.byteLength,
);

const dotIdx = ((H + 18) * W + 18) * 4;
const parity = {
  diffCountMatch: rustDiffCnt === bloodDiffCnt && bloodDiffCnt === jsDiffCnt,
  diffCountRust: rustDiffCnt,
  diffCountBlood: bloodDiffCnt,
  diffCountJs: jsDiffCnt,
  identicalDiffMatch: rustDiffId === 0 && bloodDiffId === 0,
  fnvMatch: rustFp?.fnv64 === bloodFp.fnv64,
  dhashMatch: rustFp?.dhash64 === bloodFp.dhash64,
  rustFnvHex: rustFp?.fnv64.toString(16),
  bloodFnvHex: bloodFp.fnv64.toString(16),
  rustDhashHex: rustFp?.dhash64.toString(16),
  bloodDhashHex: bloodFp.dhash64.toString(16),
  hudDotMatch:
    dstRust[dotIdx] === dstBlood[dotIdx] &&
    dstRust[dotIdx + 1] === dstBlood[dotIdx + 1] &&
    dstRust[dotIdx + 2] === dstBlood[dotIdx + 2],
};

console.log("=== BIT-EXACT PARITY CHECK ===");
console.log(JSON.stringify(parity, null, 2));

const benchmarks = [
  // Diff 1080p identical
  bench("diff_1080p_identical_rust_rgba", () => {
    diffRgbaNative(base, base, W, H, THRESHOLD);
  }),
  bench("diff_1080p_identical_blood_rgba", () => {
    blood.spana_blood_diff_rgba(
      ptr(base),
      base.byteLength,
      ptr(base),
      base.byteLength,
      THRESHOLD_Q16,
      ptr(emptyOut),
      0,
    );
  }),
  bench("diff_1080p_identical_js_rgba", () => {
    jsDiffRgba(base, base, THRESHOLD);
  }, 10),
  // Diff 1080p ~1% changed
  bench("diff_1080p_1pct_rust_rgba", () => {
    diffRgbaNative(base, diff1Pct, W, H, THRESHOLD);
  }),
  bench("diff_1080p_1pct_blood_rgba", () => {
    blood.spana_blood_diff_rgba(
      ptr(base),
      base.byteLength,
      ptr(diff1Pct),
      diff1Pct.byteLength,
      THRESHOLD_Q16,
      ptr(emptyOut),
      0,
    );
  }),
  bench("diff_1080p_1pct_rust_png", () => {
    comparePngNative(basePng, diffPng, THRESHOLD, 0.01, false);
  }, 10),
  bench("diff_1080p_1pct_js_rgba", () => {
    jsDiffRgba(base, diff1Pct, THRESHOLD);
  }, 10),
  // Fingerprint (FNV-1a 64 + dHash 9x8)
  bench("fingerprint_1080p_rust_rgba", () => {
    fingerprintRgbaNative(base, W, H);
  }),
  bench("fingerprint_1080p_blood_rgba", () => {
    blood.spana_blood_fingerprint_rgba(ptr(base), base.byteLength, W, H, ptr(bloodHashes), 16);
  }),
  bench("fingerprint_1080p_rust_png", () => {
    fingerprintPngNative(basePng);
  }, 10),
  bench("fingerprint_1080p_js_rgba", () => {
    jsFnvAndDhash(base);
  }, 5),
  // Annotate HUD + click ring
  bench("annotate_1080p_rust_rgba", () => {
    annotateRgbaNative(base, W, H, LABEL, true, 960, 540, dstRust);
  }),
  bench("annotate_1080p_blood_rgba", () => {
    blood.spana_blood_annotate_rgba(
      ptr(base),
      base.byteLength,
      W,
      H,
      ptr(LABEL_BYTES),
      LABEL_BYTES.byteLength,
      1,
      960,
      540,
      ptr(dstBlood),
      dstBlood.byteLength,
    );
  }),
  bench("annotate_1080p_rust_png", () => {
    annotateFrameNative(basePng, LABEL, true, 960, 540);
  }, 10),
];

console.log("\n=== 1080p (1920x1080, 8.29 MB RGBA) BLOOD v0.0.22 vs RUST vs PNG vs JS ===");
for (const b of benchmarks) {
  console.log(
    `  ${b.name.padEnd(36)} median=${b.medianMs.toFixed(3).padStart(7)} ms   p95=${b.p95Ms.toFixed(3).padStart(7)} ms`,
  );
}

const out = {
  recordedAt: new Date().toISOString(),
  resolution: { width: W, height: H, rgbaBytes: BYTE_LEN },
  bloodCompiler: "blood 0.0.22 (--release --emit cdylib --opt 3 --lto full)",
  rustCompiler: "cargo build --release",
  bloodLibBytes: Bun.file(bloodLibPath).size,
  parity,
  benchmarks,
};
writeFileSync(
  resolve(import.meta.dir, "blood-vs-rust.json"),
  JSON.stringify(out, null, 2) + "\n",
  "utf8",
);
