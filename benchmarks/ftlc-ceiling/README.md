# FTLC (`0.4.22`) Ceiling Benchmarks

Evaluates [`rysana-os/ftlc`](https://github.com/rysana-os/ftlc) as an optional zero-dependency
static C++23 compiler/accelerator alongside Rust (`packages/spana-native`), Blood v0.0.22
(`packages/spana-blood`), Clang++, G++, and Bun on `AMD Ryzen 9 9950X3D` (16C/32T, AVX-512,
AVX2, SHA-NI; Linux x64, Bun `1.5.0`).

Raw numbers: [`results.json`](./results.json) (recorded under shared-host
`loadAverageStart: 78.56`, `loadAverageEnd: 70.34`).

## Build & Run

```bash
curl -fsSL https://ftlc.sh | bash
export PATH="$HOME/.ftlc/bin:$PATH"
ftlc -O3 -march=native --facts=packages/spana-ftlc/build/facts.json -o packages/spana-ftlc/build/spana-ftlc packages/spana-ftlc/src/main.cpp
ftlc -O3 -march=native -o packages/spana-ftlc/build/spana-ftlc-server packages/spana-ftlc/src/mock_server.cpp
bun benchmarks/ftlc-ceiling/run.ts
```

## 1. Compile Speed & Binary Size (`packages/spana-ftlc/src/main.cpp`)

| Compiler                                          |            Compile Time |         Output Size | `--self-test` Parity                                   |
| ------------------------------------------------- | ----------------------: | ------------------: | ------------------------------------------------------ |
| **FTLC `0.4.22` (`-O3 -march=native --facts`)**   |               **44 ms** | 251 KB (static ELF) | PASS (`20271`, `2e15c97cd1e54c25`, `aebad73ce7bef7be`) |
| **FTLC `0.4.22` (`mock_server.cpp`)**             |               **21 ms** |  94 KB (static ELF) | —                                                      |
| Clang++ (`-std=c++23 -O3 -march=native -pthread`) | 2,570 ms (58.4× slower) |    212 KB (dynamic) | PASS                                                   |
| G++ (`-std=c++23 -O3 -march=native -pthread`)     | 3,245 ms (73.8× slower) |    197 KB (dynamic) | PASS                                                   |

## 2. 1080p Raw-RGBA Kernels (`1920×1080`, 8.29 MB)

| Operation (median ms)                       |       FTLC |  FTLC-PGO |   Clang++ |    G++ | Rust (`spana-native`, 64 B skip) | Blood v0.0.22 (prior) | Pure JS (prior) |
| ------------------------------------------- | ---------: | --------: | --------: | -----: | -------------------------------: | --------------------: | --------------: |
| Diff (identical, AVX-512 / skip)            |  **0.056** |     0.067 |     0.081 |  0.074 |                            0.077 |                 1.199 |           1.246 |
| Diff (~1% changed, AVX-512)                 |  **0.161** |     0.198 |     1.064 |  0.557 |                                — |                     — |               — |
| Diff (~1% changed, AVX2 / 64 B skip)        |  **0.274** | **0.208** |     0.761 |  0.631 |      **0.400** (down from 0.438) |                 1.277 |           1.336 |
| Diff (~1% changed, scalar)                  |      1.532 | **0.538** |     1.234 |  1.285 |                                — |                     — |               — |
| Fingerprint (FNV-1a 64 + dHash)             |      6.385 |     6.408 |     6.405 |  6.346 |                            6.451 |                 6.100 |         237.982 |
| Fingerprint (4-lane AVX2 fast hash + dHash) |      0.429 |     0.426 | **0.272** |  0.434 |                                — |                     — |               — |
| Fingerprint (SHA-256 + dHash)               | **18.955** |    19.029 |    27.899 | 24.642 |                                — |                     — |               — |
| Annotate 36 px HUD + click ring             |      0.489 |     0.414 | **0.229** |  1.049 |                    0.122 (prior) |         0.188 (prior) |               — |

_`ftlc --facts` explained why `diff_rgba_scalar` did not auto-vectorize: `"control flow in its body (7 blocks; the vectorizers take one block, or one if under AVX2)"` — explaining why explicit AVX2/AVX-512 intrinsics beat scalar by 5×–9×. Note: Rust's `64 B` chunk-skip optimization cut `diff_1080p_1pct` from `0.438 ms` (prior quiet run) to `0.400 ms`._

## 3. Cold-Process 800-Flow Result Cache Check (80 unique files)

| Verifier                                                                  |             Median Wall Time | Internal Time | Result                       |
| ------------------------------------------------------------------------- | ---------------------------: | ------------: | ---------------------------- |
| **FTLC `spana-ftlc cache-check` (`sharedWatchFiles` + parallel SHA-256)** | **9.24 ms** (best `7.26 ms`) |   **6.41 ms** | `800 / 800` (`allHit: true`) |
| Bun `--result-cache` (`FlowCacheKeyMemo`, full CLI)                       |                       114 ms |             — | `800 / 800`                  |

## 4. 800-Flow / 16,240-State Context Manager Ceiling Ladder (Blood Browser v0.1.1)

Same run (`loadAverage: 78.56 → 70.34`):

| Rung                                     | Config         |  Launch |       Run |    Total Wall |  Passed |                           Throughput |
| ---------------------------------------- | -------------- | ------: | --------: | ------------: | ------: | -----------------------------------: |
| A: Bun Spana CLI + Bun SQLite/SSE        | `w=16, ctx=8`  |       — |         — |  **1,582 ms** | 800/800 |     505.7 flows/s · 10,265.5 steps/s |
| A: Bun Spana CLI + Bun SQLite/SSE        | `w=16, ctx=16` |       — |         — |      1,702 ms | 800/800 |      470.0 flows/s · 9,541.7 steps/s |
| A: Bun Spana CLI + Bun SQLite/SSE        | `w=32, ctx=8`  |       — |         — |      1,614 ms | 800/800 |     495.7 flows/s · 10,062.0 steps/s |
| A: Bun Spana CLI + Bun SQLite/SSE        | `w=32, ctx=32` |       — |         — |      1,705 ms | 800/800 |      469.2 flows/s · 9,524.9 steps/s |
| B: FTLC `cdp-batch` + Bun SQLite/SSE     | `b=4, w=16`    | 5.20 ms | 832.20 ms | **854.08 ms** | 800/800 |       936.7 flows/s · 17,141.3 ops/s |
| B: FTLC `cdp-batch` + Bun SQLite/SSE     | `b=1, w=16`    | 4.59 ms | 852.84 ms |     875.03 ms | 800/800 |       914.3 flows/s · 16,730.8 ops/s |
| C: FTLC `cdp-batch` + FTLC native server | `b=1, w=16`    | 8.84 ms | 740.59 ms | **768.07 ms** | 800/800 | **1,041.6 flows/s · 19,060.7 ops/s** |

_(Note: `cdp-batch` counts the `14,640` granular `BatchStepOp` ops inside each flow; the Bun CLI counts `16,240` including `app.launch` + `app.batch` wrapper steps. Under quiet load `1.67`, Bun Spana CLI + Blood Browser ran in **555 ms** in [`benchmarks/platform-speedups/`](../platform-speedups/).)_

## 5. How much a native runner still gains (2026-12-29)

The same 800 flows on a second machine (Ryzen 7 255, 8 pinned CPUs, offline container, load 5,
median of 5 interleaved rounds), one browser process unless noted:

| Runner                                     |       Wall | Flows/s |
| ------------------------------------------ | ---------: | ------: |
| Spana CLI at `c67bb62`, 8 workers          |   1,689 ms |     474 |
| Spana CLI with the browser-first start, 8  |   1,453 ms |     551 |
| Spana CLI with the browser-first start, 16 |   1,335 ms |     599 |
| FTLC `cdp-batch`, 8 workers                |     841 ms |     952 |
| FTLC `cdp-batch`, 8, minified page script  | **812 ms** | **986** |
| FTLC `cdp-batch`, 2 browsers, 16 workers   |     862 ms |     928 |

A native runner is about 1.6× faster than the CLI here, and more browsers or workers do not help
it: the browser is the limit. That gain only exists for flows that are known batches of steps
before the run. A normal flow is a JavaScript function, so its steps cannot be handed to a native
program ahead of time. FTLC therefore stays an optional tool for precompiled batches, not a part of
`spana test`.

## 6. FTLC `0.5.5` verification (2026-12-29)

Verified `packages/spana-ftlc/src/main.cpp` and `mock_server.cpp` with **FTLC `0.5.5`** (`x64-linux`,
SHA-256 verified): `--self-test` passes (`parityOk: true`, `jsonOk: true`, `diffCount: 20271`,
`hasFtlSha256: true`, `hasAvx512: true`), `diff_1080p_identical_avx512` runs in `0.097 ms`,
`diff_1080p_1pct_avx512` in `0.308 ms`, and `fingerprint_1080p_fast4_avx2_dhash` in `0.219 ms`
(median of 200 iterations on Ryzen 7 255).

## Where FTLC Fits — and Where It Doesn't

- **Best fit:** Optional standalone static accelerator (`packages/spana-ftlc/`, wrapped by `src/core/ftlc-accel.ts`) for sub-10 ms cold-process 800-flow SHA-256 cache checks, ultra-fast compiles (44 ms vs 2.6–3.2 s), `--facts` vectorization diagnostics, and native C++23 multi-threaded CDP batch execution.
- **Does NOT replace Rust `spana-native`:** FTLC emits **static executables only** (no `.so`/`.dylib`/`.dll` shared libraries for `bun:ffi` `dlopen`), and only `x64-linux` is stable (arm64 Linux, macOS, Windows, and WASI are marked experimental). Spana keeps Rust for cross-platform in-process FFI and ships FTLC strictly as an optional zero-runtime-dependency sidecar.
