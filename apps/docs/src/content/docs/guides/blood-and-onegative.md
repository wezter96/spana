---
title: Blood & O-negative Apps
description: Test native Blood / O-negative desktop & mobile binaries over protocol v1 and Blood WebAssembly modules with linear-memory snapshots.
---

Spana supports native **Blood / O-negative** applications directly through `engine: "o-negative"`
(protocol v1 `ONEG_TEST` JSON-lines TCP) and compiled **Blood WebAssembly** modules through
`--platform wasm` with cached `WebAssembly.Module` compilation and in-place linear-memory
snapshots.

No Appium server, XCUITest, or UiAutomator2 APK is required.

## O-negative native driver (`--platform linux`)

Configure `apps.linux` (or `apps.macos`, `apps.ios`, `apps.android` with `engine: "o-negative"`):

```ts
// spana.config.ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    linux: {
      appPath: "./dist/linux/gallery/gallery",
      engine: "o-negative",
      headless: true,
      xvfb: true,
      reuseRunningApp: true,
    },
  },
  flowDir: "./flows",
  platforms: ["linux"],
  defaults: {
    waitTimeout: 10_000,
    workers: 4,
  },
  artifacts: {
    outputDir: ".spana/o-negative",
    stepFrames: {
      enabled: true,
      mode: "all",
      format: "png",
      deduplicate: true,
      annotate: true,
      appLabel: "O-negative Gallery",
    },
  },
});
```

Write standard cross-platform Spana flows — selectors, scrolling, input, and assertions work the
same way as on web and mobile:

```ts
// flows/gallery.flow.ts
import { flow } from "spana-test";

export default [
  flow("gallery: theme toggle and core widgets", async ({ app, expect }) => {
    await expect({ testID: "dark" }).toBeVisible();
    await expect({ testID: "main" }).toBeVisible();
    await app.tap({ testID: "dark" });
    await app.tap({ testID: "more" });
    await app.tap({ testID: "sync" });
    await expect({ testID: "sync" }).toBeVisible();
  }),
  flow("gallery: scroll to icon section", async ({ app, expect }) => {
    // Dispatches O-negative's native `reach` scroll command.
    await app.scrollUntilVisible({ testID: "icon-Check" }, { maxScrolls: 6 });
    await expect({ testID: "icon-Check" }).toBeVisible();
  }),
];
```

Run it with:

```bash
npx spana test --platform linux --workers 4
```

### How the `ONEG_TEST` v1 driver works

- **Protocol v1 over loopback TCP:** Spana spawns the binary with an ephemeral port and a CSPRNG
  auth token (at least 16 characters) on `127.0.0.1`, speaking JSON-lines commands: `tree`, `tap`,
  `reach`, `type`, `key`, `dark`, `idle`, `reset`, `shot`, and `pictures`.
- **Isolated `ONEG_DIR` per worker:** Each worker gets a private temporary data directory unless
  `dataDir` is set explicitly, so parallel workers (`--workers 4`, `--workers 8`) never collide.
- **Ref-counted shared headless `Xvfb`:** On Linux without `DISPLAY` or `WAYLAND_DISPLAY`, Spana
  manages one shared `Xvfb` display across workers (`xvfb: "auto" | true | false`) and tears it
  down once the last worker exits.
- **Live process reuse:** With `reuseRunningApp: true` (default), flows reuse the running binary
  and issue protocol `reset` between flows instead of relaunching on every test.
- **X11 screenshot fallback:** If protocol `shot` returns `NO_SHOT` under headless `Xvfb`, the
  driver falls back to X11 `import` capture so `--filmstrip` and screenshot assertions still work.
- **Cycle-safe tree parsing & `doubled` testID detection:** `parseONegativeTree()` guards against
  cyclic trees, and `extractDoubledTestIds()` surfaces duplicate `testID`s reported by the app.
- **`EyeSeen` frame-phase profiling:** `pictures` returns per-frame timing phases exposed via
  `buildONegativeProfileReport()` with `source: "o-negative"`.

### `ONegativeOptions` reference

| Field             | Default     | Description                                                                                            |
| ----------------- | ----------- | ------------------------------------------------------------------------------------------------------ |
| `remoteHost`      | `127.0.0.1` | Loopback host for the `ONEG_TEST` socket                                                               |
| `remotePort`      | —           | Attach to an already-listening `ONEG_TEST` port instead of launching                                   |
| `remoteToken`     | generated   | Auth token paired with `remotePort` (at least 16 characters)                                           |
| `dataDir`         | temp dir    | Explicit `ONEG_DIR` override (defaults to an isolated directory per worker)                            |
| `idleTimeoutMs`   | `10000`     | Default timeout for `idle` and `reset` requests                                                        |
| `reuseRunningApp` | `true`      | Keep the process alive across flows and call `reset` between them                                      |
| `viewport`        | `1280×820`  | Window / headless `Xvfb` viewport dimensions                                                           |
| `xvfb`            | `"auto"`    | Shared headless `Xvfb` on Linux (`"auto"` activates when headless with no `DISPLAY`/`WAYLAND_DISPLAY`) |

## Blood WebAssembly (`--platform wasm`)

For Blood modules compiled to `.wasm`, Spana caches `WebAssembly.Module` compilation across flows
and snapshots initial linear memory after instantiation so each flow restores clean state in-place:

```ts
// spana.config.ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    wasm: {
      modulePath: "./bloodver.wasm",
      runtime: "in-process", // or "wasi" | "wasmtime"
      snapshotMemory: true, // default true for in-process
    },
  },
  platforms: ["wasm"],
});
```

With `snapshotMemory: true`, Spana avoids re-compiling or re-allocating the module between flows,
making hundreds of deterministic state checks finish in a fraction of a second.

## Live Measured Benchmarks

Measured on Linux x64 (32-core Ryzen 9 9950X3D, Bun 1.5.0) against real Blood / O-negative Linux
binaries (`gallery`, `notes`, `workbench`) and `bloodver.wasm` (raw output in
[`benchmarks/blood-oneg/results.json`](https://github.com/wezter96/spana/blob/main/benchmarks/blood-oneg/results.json)):

### O-negative protocol v1 latency (headless `Xvfb`)

| App                        |   Launch | `tree` (p50 / p95) |  `tap` (p50 / p95) | `dark` (p50 / p95) | `shot` (p50 / p95) | `reset` (p50 / p95) | Doubled IDs | `EyeSeen` frames (avg / p95 / slow)      |
| -------------------------- | -------: | -----------------: | -----------------: | -----------------: | -----------------: | ------------------: | ----------: | ---------------------------------------- |
| `gallery` (19.9 KB tree)   | 2,372 ms | **0.92 / 1.26 ms** | **4.41 / 6.23 ms** | **0.57 / 0.65 ms** | **4.47 / 5.30 ms** |      5.07 / 8.74 ms |       **0** | 18 frames · **3.08 / 4.34 ms** · 0 slow  |
| `notes` (0.6 KB tree)      | 2,373 ms | **0.16 / 0.34 ms** | **1.83 / 2.85 ms** | **0.21 / 0.38 ms** | **1.03 / 1.17 ms** |      2.05 / 3.70 ms |       **0** | 400 frames · **1.26 / 2.58 ms** · 0 slow |
| `workbench` (10.5 KB tree) | 2,349 ms | **0.30 / 0.44 ms** | **2.37 / 4.32 ms** | **0.21 / 0.28 ms** | **2.74 / 3.06 ms** |    21.87 / 25.80 ms |       **0** | 40 frames · **2.31 / 3.70 ms** · 0 slow  |

### Spana CLI runs

| Target                               | Mode                                 |         Flows |    Wall time | Notes                                                   |
| ------------------------------------ | ------------------------------------ | ------------: | -----------: | ------------------------------------------------------- |
| `gallery.flow.ts`                    | `linux`, `4w` (shared `Xvfb`)        |     **4 / 4** | **3,358 ms** | Isolated `ONEG_DIR` per worker                          |
| `gallery.flow.ts`                    | `linux`, `8w` (shared `Xvfb`)        |     **4 / 4** | **3,518 ms** | Isolated `ONEG_DIR` per worker                          |
| `notes.flow.ts`                      | `linux`, `1w`                        |     **4 / 4** | **3,828 ms** | Real note editor navigation & input                     |
| `workbench.flow.ts`                  | `linux`, `1w`                        |     **4 / 4** | **2,766 ms** | Real topic switching & panel toggles                    |
| `gallery.flow.ts`                    | `linux`, `1w`, `--filmstrip`         |         3 / 4 |     4,565 ms | 28 PNG frames (6 deduped), Rust HUD annotated           |
| `bloodver.flow.ts` (`bloodver.wasm`) | `wasm`, `1w`, `snapshotMemory: true` | **576 / 576** |   **236 ms** | **2,440.7 flows/s** (`bv_tag`, `bv_compare`, `bv_test`) |

## Warm O-negative Daemons & Coalesced `runBatch`

Set `warmApp: true` (and optional `warmAppScope`) on `apps.linux` (`engine: "o-negative"`) to keep
the Blood / O-negative binary running across CLI invocations via Spana's daemon registry (`probeTcpPort`
health checks; tear down with `spana daemon stop`). On `gallery`, launch dropped from **2,348 ms**
(cold) to **6 ms** (**391.3× faster**), and coalesced 3-assertion `app.batch()` dropped from
**3.02 ms** to **0.77 ms** (**3.92× faster**).

## Web Apps on Blood Browser (`engine: "blood-browser"`)

You can also run standard web tests inside **Blood Browser** (`context-dot-dev/blood-browser`
`v0.1.1`, MIT, ~26 MB browser written from scratch in Blood, zero Chromium):

```bash
npx spana install blood-browser
```

```ts
export default defineConfig({
  execution: {
    web: { engine: "blood-browser", headless: true }, // defaults to maxContextsPerBrowser: 8
  },
});
```

On the 800-flow / 16,240-state matrix, Blood Browser completed in **555 ms** (`app.batch()`,
**2.02× faster** than Chromium's `1,123 ms`), **1,808 ms** step-by-step (**4.75× faster** than
Chromium's `8,586 ms`), and **4,147 ms** with full every-step `--filmstrip` `screencast` (**3.14×
faster** than Chromium's `13,007 ms`). On the 20-flow mini app, peak RSS dropped from `486.6 MiB`
to **`43.5 MiB`** (**91.1% less RAM**) with **4.64 ms** PNG screenshots (`10×` faster). Note that
`blood-browser v0.1.1` is early-stage (no audio/video, no bot-evasion, no Windows/Intel Mac builds,
no security audit yet), so keep Chromium for full Chrome pixel parity and media tests.

:::note[Single-worker reset caveat]
In the `gallery` 1-worker `reuseRunningApp: true` run, 3 of 4 flows passed (the 4th looked for
`icon-Check` while a search filter from flow 3 remained active). With isolated per-worker processes
(`4w` / `8w`), all 4/4 flows pass.
:::

## Runnable example

See [`examples/o-negative/`](https://github.com/wezter96/spana/tree/main/examples/o-negative) and
[`benchmarks/blood-oneg/`](https://github.com/wezter96/spana/tree/main/benchmarks/blood-oneg) for
runnable configs, flows, and reproduction commands.
