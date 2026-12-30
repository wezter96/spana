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

## 7. FTLC `0.5.6` native API (`flowMatrix.batch` + automatic `spana test` handoff, 2026-12-30)

`spana` now exposes `flow.batch()` and `flowMatrix.batch()` with static `compiledPlan` metadata
that `spana test` executes automatically through `spana-ftlc cdp-batch` (stdin JSON, zero temp
files) when `spana-ftlc` is installed (`spana install ftlc`), falling back transparently to
`app.batch()` on JS/TS when absent or when `--no-ftlc` is passed.

### Linux x64 (`minipc`, AMD Ryzen 7 255, 16T, AVX-512 + SHA-NI, Blood Browser `0.1.12`)

Compile times with `ftlc-x64-linux 0.5.6`: `spana-ftlc` **67 ms** (285 KB static ELF),
`spana-ftlc-server` **32 ms** (95 KB static ELF). `--self-test` passes (`hasFtlSha256: true`,
`hasAvx512: true`). 40-iter RGBA medians: `diff_1080p_identical_avx512` **0.086 ms**,
`diff_1080p_1pct_avx2` **0.300 ms**, `diff_1080p_1pct_avx512` **0.302 ms**,
`fingerprint_1080p_fast4_avx2_dhash` **0.218 ms**, `annotate_1080p_rgba` **0.349 ms**.

800 flows (`14,640` ops; `15,440` with JS `launch` step), `hydrated`, interleaved rounds (`load 6.03–9.25`), `800/800` passed in every run:

| Runner (`Blood Browser 0.1.12`)                                 | Config      |             Runs (ms) |       Median | Runner median |          Speedup |
| --------------------------------------------------------------- | ----------- | --------------------: | -----------: | ------------: | ---------------: |
| `spana test --no-ftlc` (JS fallback)                            | `w=8, b=1`  | 1,739 / 1,663 / 1,721 |     1,721 ms |      1,526 ms |            1.00× |
| **`spana test --ftlc` (native `spana-ftlc`)**                   | `w=8, b=1`  | 1,303 / 1,140 / 1,403 | **1,303 ms** |  **1,112 ms** |        **1.32×** |
| `spana test --no-ftlc` (JS fallback)                            | `w=16, b=1` | 1,688 / 1,339 / 1,255 |     1,339 ms |      1,157 ms |            1.00× |
| **`spana test --ftlc` (native `spana-ftlc`)**                   | `w=16, b=1` | 1,082 / 1,069 / 1,049 | **1,069 ms** |    **907 ms** |        **1.25×** |
| **`spana test --ftlc` (`execution.ftlc.browsers: 2`)**          | `w=16, b=2` |             982 / 927 |   **955 ms** |   **785 ms*** |        **1.40×** |
| `spana test --ftlc --result-cache` (warm 800/800 hit)           | `w=16, b=1` |                   199 |   **199 ms** |      **0 ms** |        **6.22×** |
| Raw `spana-ftlc cdp-batch` + Bun SQLite/SSE server (Rung B)     | `w=8, b=1`  |                893.16 |   **893 ms** |     869.12 ms |     16,391 ops/s |
| Raw `spana-ftlc cdp-batch` + Bun SQLite/SSE server (Rung B)     | `w=16, b=1` |                800.13 |   **800 ms** |     769.78 ms |     18,297 ops/s |
| **Raw `spana-ftlc cdp-batch` + Bun SQLite/SSE server (Rung B)** | `w=16, b=2` |                794.35 |   **794 ms** |     762.89 ms | **18,430 ops/s** |
| Raw `spana-ftlc cdp-batch` + `spana-ftlc-server` (Rung C)       | `w=8, b=1`  |              1,053.01 |     1,053 ms |   1,030.37 ms |     13,903 ops/s |
| Raw `spana-ftlc cdp-batch` + `spana-ftlc-server` (Rung C)       | `w=16, b=1` |              1,105.58 |     1,106 ms |   1,084.00 ms |     13,242 ops/s |

_\*Best `runnerMs` across the 2 runs (`831 / 785 ms`). Cold `--result-cache` seed ran in `1,237 ms` (`956 ms` runner). For Blood Browser at 16+ workers, setting `execution.ftlc.browsers: 2` lets `spana-ftlc` spawn both browsers directly in ~4 ms and breaks the 1-second CLI barrier (`927 ms` best, `863.0 flows/s`)._

### macOS arm64 (Apple M4 Pro, 12 cores, macOS 27.3, Chromium `headless-shell 159`)

Compiled natively with `ftlc-a64-macos 0.5.6` (`--self-test` passed, `hasFtlSha256: true`,
`hasNeon: false` because FTLC `0.5.6` does not ship `<arm_neon.h>`, so RGBA diff/hash fall back to
scalar: identical `1.610 ms`, 1% `1.651 ms`, annotate `0.187 ms`, FNV-1a+dHash `12.883 ms`,
SHA-256+dHash `33.498 ms`).

800 flows, `12w`, `hydrated`, interleaved rounds (`load 4.46–7.86`), `800/800` passed:

| Runner (`Chromium headless-shell 159`)                | Config      |             Runs (ms) |       Median | Runner median |   Speedup |
| ----------------------------------------------------- | ----------- | --------------------: | -----------: | ------------: | --------: |
| `spana test --no-ftlc` (JS fallback)                  | `w=12, b=1` | 1,685 / 1,624 / 1,729 |     1,685 ms |      1,380 ms |     1.00× |
| **`spana test --ftlc` (native `spana-ftlc`)**         | `w=12, b=1` | 1,236 / 1,450 / 1,310 | **1,310 ms** |  **1,081 ms** | **1.29×** |
| `spana test --ftlc` (`execution.ftlc.browsers: 2`)    | `w=12, b=2` |         1,485 / 1,293 |     1,389 ms |             — |     1.21× |
| `spana test --ftlc --result-cache` (warm 800/800 hit) | `w=12, b=1` |                   150 |   **150 ms** |      **0 ms** | **9.05×** |

_Cold `--result-cache` seed ran in `1,358 ms`. On Chromium 12w, keeping `execution.ftlc.browsers: 1` (default) outperformed `browsers: 2`._

## Where FTLC Fits — and Where It Doesn't

- **Best fit:** Native execution engine behind `flow.batch()` and `flowMatrix.batch()` (`execution.ftlc: "auto"`, default when `spana-ftlc` is installed), parallel SHA-256 `--result-cache` checks, ultra-fast compiles (67 ms on Ryzen 7 255), `--facts` vectorization diagnostics, and optional C++23 header SDK (`packages/spana-ftlc/include/spana/ftlc.hpp`).
- **Does NOT replace Rust `spana-native` or dynamic JS flows:** FTLC emits **static executables only** (no `.so`/`.dylib`/`.dll` for `bun:ffi` `dlopen`) and cannot execute arbitrary JavaScript closures/assertions inside normal `flow()` bodies. Spana keeps Rust for cross-platform in-process FFI and automatically falls back to the JS/TS runner whenever a flow is dynamic or `spana-ftlc` is absent.
