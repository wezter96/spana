# Blood / O-negative & Blood WASM Benchmark

Live verification and performance measurements against real **Blood / O-negative** native Linux binaries (`gallery`, `notes`, `workbench` via `--platform linux` and `engine: "o-negative"` under shared headless `Xvfb`) and a real **Blood WebAssembly** library (`bloodver.wasm` via `--platform wasm` with cached compilation and in-place linear-memory snapshots).

## O-negative Protocol v1 Latency (Headless Xvfb, Linux x64)

| App                        |   Launch |   `tree` (p50/p95) |    `tap` (p50/p95) |   `dark` (p50/p95) |   `shot` (p50/p95) | `reset` (p50/p95) | Doubled IDs | `EyeSeen` Frames (avg / p95 / slow)      |
| -------------------------- | -------: | -----------------: | -----------------: | -----------------: | -----------------: | ----------------: | ----------: | ---------------------------------------- |
| `gallery` (19.9 KB tree)   | 2,372 ms | **0.92 / 1.26 ms** | **4.41 / 6.23 ms** | **0.57 / 0.65 ms** | **4.47 / 5.30 ms** |    5.07 / 8.74 ms |       **0** | 18 frames · **3.08 / 4.34 ms** · 0 slow  |
| `notes` (0.6 KB tree)      | 2,373 ms | **0.16 / 0.34 ms** | **1.83 / 2.85 ms** | **0.21 / 0.38 ms** | **1.03 / 1.17 ms** |    2.05 / 3.70 ms |       **0** | 400 frames · **1.26 / 2.58 ms** · 0 slow |
| `workbench` (10.5 KB tree) | 2,349 ms | **0.30 / 0.44 ms** | **2.37 / 4.32 ms** | **0.21 / 0.28 ms** | **2.74 / 3.06 ms** |  21.87 / 25.80 ms |       **0** | 40 frames · **2.31 / 3.70 ms** · 0 slow  |

## Spana CLI Runs

| Target                               | Mode                                    |         Flows |    Wall Time | Notes                                                   |
| ------------------------------------ | --------------------------------------- | ------------: | -----------: | ------------------------------------------------------- |
| `gallery.flow.ts`                    | `linux`, `1w` (`reuseRunningApp: true`) |         3 / 4 |     3,313 ms | Flow 4 (`icon-Check`) hit search filter left by Flow 3  |
| `gallery.flow.ts`                    | `linux`, `4w` (shared `Xvfb`)           |     **4 / 4** | **3,358 ms** | Isolated `ONEG_DIR` per worker                          |
| `gallery.flow.ts`                    | `linux`, `8w` (shared `Xvfb`)           |     **4 / 4** | **3,518 ms** | Isolated `ONEG_DIR` per worker                          |
| `gallery.flow.ts`                    | `linux`, `1w`, `--filmstrip`            |         3 / 4 |     4,565 ms | **28 PNG frames** (6 deduped), Rust HUD annotated       |
| `notes.flow.ts`                      | `linux`, `1w`                           |     **4 / 4** | **3,828 ms** | Real note editor navigation & input                     |
| `workbench.flow.ts`                  | `linux`, `1w`                           |     **4 / 4** | **2,766 ms** | Real topic switching & panel toggles                    |
| `bloodver.flow.ts` (`bloodver.wasm`) | `wasm`, `1w`, `snapshotMemory: true`    | **576 / 576** |   **236 ms** | **2,440.7 flows/s** (`bv_tag`, `bv_compare`, `bv_test`) |

## Reproduce

```bash
bun benchmarks/blood-oneg/run.ts
```

Override binary paths with `ONEG_DIST_DIR` and `BLOODVER_WASM_PATH`; missing binaries skip gracefully.
