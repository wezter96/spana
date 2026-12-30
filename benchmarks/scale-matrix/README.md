# Scale Matrix Benchmark — 800 User Flows, 16,240 UI States

A self-contained, Profound-Desktop-inspired combinatorial benchmark validating **800 user flows and 16,240 granular UI states/assertions** against a real headless Chromium SPA backed by Spana's built-in **SQLite API emulator** (`createApiEmulator` with RBAC + CRUD, `PRAGMA synchronous=OFF/MEMORY`, cached prepared statements) and **OpenAI SSE AI chat emulator** (`createAiChatEmulator` with tool calls and citations) over native `Bun.serve`.

## Paired Performance Ceiling Ladder (32-core Ryzen 9 9950X3D, Bun 1.5.0, Direct CDP)

| Variant (`800 / 800` passed · `16,240` steps)                       | 3-run Median |         Best |                            Throughput |   Speedup |
| ------------------------------------------------------------------- | -----------: | -----------: | ------------------------------------: | --------: |
| Step-by-step `native` (`32w/16wpp/16ctx`, `hydrated`)               |     6,486 ms |     6,197 ms |      123.3 flows/s · 2,503.9 states/s |     1.00× |
| Step-by-step `dom` (`32w/32wpp/32ctx`, `hydrated`)                  |     3,464 ms |     3,449 ms |      230.9 flows/s · 4,688.2 states/s |     1.87× |
| **Compiled `app.batch()` cold CLI (`32w/32wpp/32ctx`, `hydrated`)** | **1,377 ms** | **1,311 ms** | **581.0 flows/s · 11,793.8 states/s** | **4.71×** |
| Compiled `app.batch()` warm daemon (`32w/32wpp/32ctx`, `hydrated`)  |     1,407 ms |     1,359 ms |     568.6 flows/s · 11,542.3 states/s |     4.61× |
| Compiled `app.batch()` cold CLI (`48w/24wpp/24ctx`, `hydrated`)     |     1,436 ms |     1,436 ms |     557.1 flows/s · 11,309.2 states/s |     4.52× |
| Compiled `app.batch()` cold CLI (`64w/32wpp/32ctx`, `hydrated`)     |     1,670 ms |     1,639 ms |      479.0 flows/s · 9,724.6 states/s |     3.88× |
| Compiled `app.batch()` `hot-cache` (`32w/16wpp/16ctx`)              |     7,169 ms |     7,148 ms |      111.6 flows/s · 2,265.3 states/s |         — |

On a clean single-run breakdown, compiled `app.batch()` hit **`1,046 ms` cold CLI** with **`687 ms` in-runner suite wall time** (`359 ms` Chromium/CLI startup + teardown): **98.3% 32-core parallel efficiency** (`27.00 ms` avg/flow ÷ 32 = `675 ms`), **`1,164.5 flows/s`**, **`23,639.0 states/s`**.

## Blood v0.0.22 vs Rust vs PNG vs JS (1080p Raw RGBA, 8.29 MB)

Bit-exact parity verified (`20,271` diff pixels, FNV-1a `2e15c97cd1e54c25`, dHash `aebad73ce7bef7be`, HUD dot match `true`). Raw measurements in [blood-vs-rust.json](./blood-vs-rust.json):

| Operation (1920×1080 RGBA)      | Rust raw RGBA | Blood v0.0.22 (`101 KB` cdylib) | Rust PNG round-trip | Pure JS raw RGBA |
| ------------------------------- | ------------: | ------------------------------: | ------------------: | ---------------: |
| Diff (identical)                |  **0.054 ms** |                        1.199 ms |                   — |         1.246 ms |
| Diff (~1% changed)              |  **0.438 ms** |                        1.277 ms |           36.484 ms |         1.336 ms |
| Fingerprint (FNV-1a 64 + dHash) |  **6.088 ms** |                    **6.100 ms** |           18.735 ms |       237.982 ms |
| Annotate 36px HUD + click ring  |  **0.122 ms** |                        0.188 ms |           25.405 ms |                — |

**Conclusion:** Switching native image kernels from Rust to Blood v0.0.22 ties Rust on serial FNV-1a hashing (`0.2%` difference, 39× faster than JS) but is slower on bulk `memcmp`/`memcpy`/diff where Rust uses SIMD vectorization and skips bounds checks. The real 83×–208× win came from bypassing PNG encode/decode (`raw RGBA`) and the 4.7×–6.2× flow speedup came from in-page compiled `app.batch()`.

## FTLC-Native `flowMatrix.batch()` Results (2026-12-30, FTLC `0.5.6`)

`scale-matrix-compiled.flow.ts` now uses `flowMatrix.batch()`, executing natively through
`spana-ftlc cdp-batch` (stdin JSON, zero temp files) when `spana-ftlc` is installed and falling
back to `app.batch()` on JS/TS otherwise. `800 / 800` passed in every run (`hydrated`, `14,640` ops;
raw runs in [`../ftlc-ceiling/results.json`](../ftlc-ceiling/results.json)):

| Machine & Browser                                 | Mode / Config                             |  Median Wall |  Best Wall |   Speedup |
| ------------------------------------------------- | ----------------------------------------- | -----------: | ---------: | --------: |
| Apple M4 Pro (12c), Chromium `headless-shell 159` | `spana test --no-ftlc` (`12w, b=1`)       |     1,685 ms |   1,624 ms |     1.00× |
| Apple M4 Pro (12c), Chromium `headless-shell 159` | **`spana test --ftlc` (`12w, b=1`)**      | **1,310 ms** |   1,236 ms | **1.29×** |
| Apple M4 Pro (12c), Chromium `headless-shell 159` | `spana test --ftlc --result-cache` (warm) |   **150 ms** |     150 ms |     9.05× |
| Ryzen 7 255 (16T), Blood Browser `0.1.12`         | `spana test --no-ftlc` (`8w, b=1`)        |     1,721 ms |   1,663 ms |     1.00× |
| Ryzen 7 255 (16T), Blood Browser `0.1.12`         | **`spana test --ftlc` (`8w, b=1`)**       | **1,303 ms** |   1,140 ms | **1.32×** |
| Ryzen 7 255 (16T), Blood Browser `0.1.12`         | `spana test --no-ftlc` (`16w, b=1`)       |     1,339 ms |   1,255 ms |     1.00× |
| Ryzen 7 255 (16T), Blood Browser `0.1.12`         | **`spana test --ftlc` (`16w, b=1`)**      | **1,069 ms** |   1,049 ms | **1.25×** |
| Ryzen 7 255 (16T), Blood Browser `0.1.12`         | **`spana test --ftlc` (`16w, b=2`)**      |   **955 ms** | **927 ms** | **1.40×** |
| Ryzen 7 255 (16T), Blood Browser `0.1.12`         | Raw `spana-ftlc cdp-batch` (`16w, b=2`)   |   **794 ms** |     794 ms |     1.69× |
| Ryzen 7 255 (16T), Blood Browser `0.1.12`         | `spana test --ftlc --result-cache` (warm) |   **199 ms** |     199 ms |     6.22× |

## Prior Modes & Video Recording

- Demo recording: generate `spana-ceiling-demo.mp4` locally with `bun benchmarks/scale-matrix/record-demo.ts` (uses `exportRawRgbaVideo`; output is gitignored).
- `hydrated` + `--profile` (pre-batch, 800 flows, 17,040 steps): `5,418 ms`.
- `fresh` (`--grep weyland`, 200-flow slice): `4,067 ms`.
- `hydrated` + `--filmstrip` (`--grep weyland/admin`, 50 flows, 1,015 steps): `3,990 ms` (`254.4 frames/s`).

## Reproduce

```bash
bun run --cwd packages/spana build
BENCH_REPEATS=3 BENCH_WORKERS=32 BENCH_MAX_WPP=32 BENCH_MAX_CTX=32 BENCH_ISOLATION=hydrated BENCH_FLOW_FILE=scale-matrix-compiled.flow.ts bun benchmarks/scale-matrix/run.ts
bun benchmarks/scale-matrix/blood-vs-rust-rgba.ts
bun benchmarks/scale-matrix/record-demo.ts
```

Note: These results are separate from `benchmarks/framework-comparison/` and do not modify `claims.test.ts`.
