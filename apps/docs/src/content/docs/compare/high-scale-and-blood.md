---
title: High-Scale & Blood Benchmarks
description: Measured 800-flow / 16,240-state ceiling ladder, Rust vs Blood v0.0.22 raw-RGBA image kernel shootout, and live Blood / O-negative & WASM benchmarks.
---

This page records Spana's standalone high-scale, native image-kernel, and Blood / O-negative
benchmarks. These runs are separate from the [9-framework comparison suite](/compare/) and answer
three specific engineering questions:

1. How fast can Spana validate **800 combinatorial user flows (16,240 UI states/assertions)**
   against a real Chromium browser with SQLite CRUD/RBAC and streaming AI chat?
2. Is rewriting Spana's image-diff/HUD kernels from **Rust** to **Blood v0.0.22** faster?
3. How fast does Spana drive real **Blood / O-negative** native apps and **Blood WebAssembly**
   modules?

All numbers below were recorded on Linux x64 (AMD Ryzen 9 9950X3D, 32 threads, NVIDIA RTX 5090,
Bun 1.5.0). Raw data lives in
[`benchmarks/scale-matrix/`](https://github.com/wezter96/spana/tree/main/benchmarks/scale-matrix)
and [`benchmarks/blood-oneg/`](https://github.com/wezter96/spana/tree/main/benchmarks/blood-oneg).

## 1. 800 Flows / 16,240 UI States — Paired Ceiling Ladder

Inspired by large agent-maintained desktop interface suites (similar to custom Rust/Rune runners
validating 800 flows / 10k states in ~15 s against SQLite + mocked AI chats), this benchmark runs
`4 workspaces × 4 roles × 5 data states × 10 journeys` (**800 flows, 16,240 steps/assertions**) in
real headless Chromium backed by Spana's `createApiEmulator()` (SQLite CRUD/RBAC) and
`createAiChatEmulator()` (OpenAI SSE with tool calls and citations) over `Bun.serve`.

| Variant (`800 / 800` passed · `16,240` states)                      | 3-run median |         Best |                            Throughput | Speedup vs `native` |
| ------------------------------------------------------------------- | -----------: | -----------: | ------------------------------------: | ------------------: |
| Step-by-step `native` (`32w/16wpp/16ctx`, `hydrated`)               |     6,486 ms |     6,197 ms |      123.3 flows/s · 2,503.9 states/s |               1.00× |
| Step-by-step `dom` (`32w/32wpp/32ctx`, `hydrated`)                  |     3,464 ms |     3,449 ms |      230.9 flows/s · 4,688.2 states/s |               1.87× |
| **Compiled `app.batch()` cold CLI (`32w/32wpp/32ctx`, `hydrated`)** | **1,377 ms** | **1,311 ms** | **581.0 flows/s · 11,793.8 states/s** |           **4.71×** |
| Compiled `app.batch()` warm daemon (`32w/32wpp/32ctx`, `hydrated`)  |     1,407 ms |     1,398 ms |     568.6 flows/s · 11,542.3 states/s |               4.61× |
| Compiled `app.batch()` cold CLI (`48w/24wpp/24ctx`, `hydrated`)     |     1,436 ms |     1,436 ms |     557.1 flows/s · 11,309.2 states/s |               4.52× |
| Compiled `app.batch()` cold CLI (`64w/32wpp/32ctx`, `hydrated`)     |     1,670 ms |     1,639 ms |      479.0 flows/s · 9,724.6 states/s |               3.88× |
| Compiled `app.batch()` `hot-cache` (`32w/16wpp/16ctx`)              |     7,169 ms |     7,148 ms |      111.6 flows/s · 2,265.3 states/s |               0.90× |

On a clean single-run breakdown, compiled `app.batch()` cold CLI (`32w/32wpp/32ctx`, `hydrated`)
completed in **`1,046 ms` total wall time** (`687 ms` in-runner + `359 ms` Chromium/CLI startup and
teardown): **98.3% 32-core parallel efficiency** (`27.0 ms` avg/flow ÷ 32 = `675 ms`),
**`1,164.5 flows/s`**, and **`23,639.0 states/s`**.

:::tip[Honest caveats]
- **`hydrated` mode** keeps each worker's booted SPA runtime alive across flows while wiping cookies,
  storage, and state. For strict `hot-cache` storage wipes + reloads, the same 800-flow suite takes
  **7,169 ms** median (`app.batch()`), and a 200-flow `fresh` context slice takes **4,067 ms**.
- **Visual capture vs assertion speed:** In a 50-flow / 1,015-step `--filmstrip` slice (`16w`,
  `hydrated`), full PNG step capture ran in **3,990 ms** (**254.4 frames/s**), so capturing all
  16,240 individual step PNGs would take roughly **60 seconds**. Use `app.batch()` for fast
  every-commit validation and enable `--filmstrip` selectively on slices, failures, or release gates.
- **Comparison note:** Spana's benchmark runs inside real headless Chromium with TypeScript flows
  and zero external runtime dependencies — not a bespoke closed-source runner or a mock DOM.
:::

## 2. Raw-RGBA Image Kernels: Rust vs Blood v0.0.22 vs PNG vs Pure JS

To test whether moving native image kernels from Rust (`packages/spana-native`) to **Blood
v0.0.22** (`packages/spana-blood`, compiled `--release --emit cdylib --opt 3 --lto full`, `101 KB`
shared library) would accelerate frame diffing, hashing, and HUD annotation, both implementations
were benchmarked against identical **1920×1080 raw RGBA8888 buffers (8.29 MB)** alongside Rust PNG
round-trips and pure JS:

| Operation (1920×1080 RGBA)      | Rust raw RGBA | Blood v0.0.22 (`101 KB`) | Rust PNG round-trip | Pure JS raw RGBA |
| ------------------------------- | ------------: | -----------------------: | ------------------: | ---------------: |
| Diff (identical)                |  **0.054 ms** |                 1.199 ms |                   — |         1.246 ms |
| Diff (~1% changed)              |  **0.438 ms** |                 1.277 ms |           36.484 ms |         1.336 ms |
| Fingerprint (FNV-1a 64 + dHash) |  **6.088 ms** |             **6.100 ms** |           18.735 ms |       237.982 ms |
| Annotate 36 px HUD + click ring |  **0.122 ms** |                 0.188 ms |           25.405 ms |                — |

Bit-exact parity verified across implementations: `20,271` diff pixels, FNV-1a
`2e15c97cd1e54c25`, dHash `aebad73ce7bef7be`, HUD dot match `true`.

**Takeaway:**

- **Raw RGBA beat PNG codec overhead by 83×–208×** (`0.438 ms` vs `36.484 ms` diff; `0.122 ms` vs
  `25.405 ms` HUD annotation) — eliminating PNG encode/decode mattered far more than switching
  systems languages.
- **Blood v0.0.22 tied Rust within 0.2% on serial FNV-1a hashing** (`6.100 ms` vs `6.088 ms`, **39×
  faster than JS**) and trailed on bulk `memcmp`/diff (`0.054–0.438 ms` Rust SIMD vs
  `1.199–1.277 ms` Blood). Spana keeps **Rust** for its production cross-platform native library
  (`linux-x64/arm64`, `darwin-arm64/x64`, `win32-x64`) while maintaining `packages/spana-blood` as a
  working Blood v0.0.22 benchmark crate.

## 3. Blood / O-negative Native Protocol vs OS Accessibility Trees

Traditional mobile/desktop OS accessibility tree dumps (Android UiAutomator2, iOS WDA/XCTest)
typically take **200–566 ms per screen**. Blood / O-negative apps speaking `ONEG_TEST` protocol v1
over loopback TCP return structured JSON trees and dispatch input in low single-digit milliseconds:

| Target                                                  | Tree dump (median) | Tap / input (median) | Screenshot (median) | Notes                                               |
| ------------------------------------------------------- | -----------------: | -------------------: | ------------------: | --------------------------------------------------- |
| **Blood / O-negative `notes`** (Linux `Xvfb`)           |        **0.16 ms** |          **1.83 ms** |         **1.03 ms** | 0 doubled IDs · 400 `EyeSeen` frames avg 1.26 ms    |
| **Blood / O-negative `workbench`** (Linux `Xvfb`)       |        **0.30 ms** |          **2.37 ms** |         **2.74 ms** | 0 doubled IDs · 40 `EyeSeen` frames avg 2.31 ms     |
| **Blood / O-negative `gallery`** (Linux `Xvfb`)         |        **0.92 ms** |          **4.41 ms** |         **4.47 ms** | 0 doubled IDs · 18 `EyeSeen` frames avg 3.08 ms     |
| **Blood WASM `bloodver.wasm`** (`snapshotMemory: true`) |                  — |                    — |                   — | **576 / 576 flows in 236 ms** (**2,440.7 flows/s**) |
| Android Pixel 8 Pro (Direct UiAutomator2, Settings)     |             518 ms |                    — |              484 ms | OS accessibility XML dump                           |
| iPhone 17 Pro (Direct WDA, Settings)                    |             525 ms |                    — |              150 ms | OS accessibility XML dump                           |

_(Different app types and protocols — compare O-negative to OS AX drivers to understand protocol
ceiling, not feature parity. See [Blood & O-negative Apps](/guides/blood-and-onegative/) for setup
and reproduction steps.)_
