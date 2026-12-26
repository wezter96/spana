# Cross-Platform Speedup Benchmarks (`v0.45.0`)

Reproducible before/after suite measuring Spana's cross-platform acceleration work:
push-based Chromium screencast filmstrips, content-addressed `--result-cache`, warm
Firefox Direct W3C BiDi, Playwright WebKit `app.batch()`, Blood Browser v0.1.1 vs
Headless Chromium Direct CDP, Blood WASM linear-memory snapshots, Blood / O-negative
warm daemons + coalesced `runBatch`, `native-bridge` loopback transport, persistent
desktop NDJSON daemons, and persistent `apksim` TCP.

## Run

```bash
bun packages/spana/dist/cli.js install blood-browser
bun benchmarks/platform-speedups/run.ts
```

Optional overrides: `ONEG_DIST_DIR` (defaults to `../o-negative-2/dist/linux`) and
`BLOODVER_WASM_PATH` (defaults to `../bloodver/bloodver.wasm`).

## Host Context

Recorded in [`results.json`](./results.json) on Linux x64 (`AMD Ryzen 9 9950X3D`,
32 logical CPUs, Bun `1.5.0`, `loadAverageStart: 1.67`, `loadAverageEnd: 7.48`).

## Results

| Surface                                                             |               Before / Baseline |                                                  After |     Speedup | Notes                                                                                      |
| ------------------------------------------------------------------- | ------------------------------: | -----------------------------------------------------: | ----------: | ------------------------------------------------------------------------------------------ |
| Chromium every-step `--filmstrip` (50 flows / 1,015 steps)          |         4,656 ms (`screenshot`) |                            **1,333 ms** (`screencast`) |   **3.49×** | Push-based JPEG ring-buffer; 800 flows / 16,240 steps in **13,007 ms** (`1,248.6 steps/s`) |
| `--result-cache` (800-flow compiled)                                |                 1,123 ms (cold) |                                      **114 ms** (warm) |   **9.85×** | 10-flow partial (1 changed): `294 ms → 250 ms` (`9 hit(s), running 1 uncached`)            |
| Blood Browser vs Chromium `app.batch()` (800 flows / 16,240 states) |             1,123 ms (Chromium) |                      **555 ms** (Blood Browser, 16ctx) |   **2.02×** | `800/800` passed (`29,261.3 steps/s`); `maxContextsPerBrowser: 1` took `622 ms`            |
| Blood Browser vs Chromium step-by-step (800 flows / 16,240 states)  |    8,586 ms (Chromium, 799/800) |                  **1,808 ms** (Blood Browser, 800/800) |   **4.75×** | Zero Chromium; 1 Chromium visibility flake under parallel run                              |
| Blood Browser vs Chromium `--filmstrip` `screencast` (16,240 steps) |            13,007 ms (Chromium) |                           **4,147 ms** (Blood Browser) |   **3.14×** | `800/800` (`3,916.1 steps/s`); `screenshot` mode took `7,990 ms`                           |
| Blood Browser vs Chromium mini app (20 flows × 12 steps)            | 406 ms / 486.6 MiB / 400 ms CPU |                      **108 ms / 43.5 MiB / 70 ms CPU** |   **3.76×** | **91.1% less RAM**, **5.7× less CPU**, PNG shot **4.64 ms vs 46.63 ms** (`10.0×`)          |
| Firefox Direct W3C BiDi (`firefox-1572`, 20 flows × 12 steps)       |    2,607 ms (cold step-by-step) |                      **572 ms** (warm + `app.batch()`) |   **4.56×** | Seeded warm daemon in `872 ms`                                                             |
| Playwright WebKit (`webkit-2405`, 20 flows × 12 steps)              |           761 ms (step-by-step) |                             **455 ms** (`app.batch()`) |   **1.67×** | Same `webkit-2405` binary                                                                  |
| Blood WASM `bloodver.wasm` (576 isolated flows)                     |  1,015.29 ms (cold instantiate) |           **22.04 ms** (`snapshotMemory` + `runBatch`) |  **46.07×** | `26,134.3 flows/s`; 16w shared-compile startup `71 ms`                                     |
| Blood WASM `bloodver.wasm` (10,000 isolated flows)                  | ~19,349 ms (5× 2,000-flow cold) |          **220.25 ms** (`snapshotMemory` + `runBatch`) | **~87.85×** | `45,403 flows/s` single-process JS event loop                                              |
| Blood / O-negative `gallery` launch                                 |                 2,348 ms (cold) |                             **6 ms** (`warmApp: true`) | **391.33×** | Fixed `probeTcpPort` in `daemon-manager.ts`                                                |
| Blood / O-negative `gallery` (3 consecutive assertions)             |          3.02 ms (step-by-step) |                     **0.77 ms** (coalesced `runBatch`) |   **3.92×** | Single shared `tree` dump                                                                  |
| `native-bridge` loopback TCP NDJSON                                 |                               — | `0.02 ms` tree · `0.01 ms` tap · `0.02 ms` 10-op batch |           — | **Caveat:** mock loopback server; Swift/Kotlin adapters uncompiled on Linux                |
| Desktop persistent NDJSON daemon (50 ops)                           |      207.14 ms (50 cold spawns) |                     **12.67 ms** (1 persistent worker) |  **16.35×** | **Caveat:** mock stdio worker; macOS Swift / Windows PowerShell UIA require native OS      |
| `apksim` persistent keep-alive TCP (100 cmds)                       |             6.66 ms (ephemeral) |                               **1.38 ms** (persistent) |   **4.83×** | **Caveat:** mock TCP server; `apksim` binary not installed on Linux                        |

## Blood Browser v0.1.1 Caveats

`context-dot-dev/blood-browser` (`v0.1.1`, MIT, ~26 MB static binary) is early-stage:
it lacks audio/video playback, stealth/anti-bot evasion, Windows/Intel Mac builds, and a
formal security audit, and visual layout can differ from Chrome on complex sites. Use it
for fast CI smoke/matrix validation and keep Headless Chromium (`engine: "cdp"`) for
Chrome pixel parity and media tests.
