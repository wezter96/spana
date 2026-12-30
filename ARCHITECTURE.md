# spana Architecture

Spana keeps orchestration, selector matching, auto-waiting, assertions, fuzzing, and reporting in TypeScript on the host machine. Platform drivers stay thin (Direct CDP, W3C BiDi/WebDriver, HTTP to UiAutomator2/WDA/Appium, persistent stdio daemons for macOS/Windows, TCP JSON-lines for O-negative/Lean Agent), while optional native accelerators handle hot-path batching, XML indexing, and image diffing.

## 1. High-Level Architecture

```mermaid
graph TD
    A["flow() / flow.batch() / flowMatrix.batch() / .feature"] --> B["CLI: spana test / spana fuzz / spana migrate"]
    B --> C["TestRunner / multi-process queue"]
    B --> F1["ftlc-runner (spana-ftlc 0.5.6)"]
    B --> Z["Fuzz Runner (spana-test/fuzz + ddmin)"]
    C --> D["PlatformOrchestrator"]
    F1 --> E1
    Z --> D
    D --> E1["Web: Direct CDP, Blood Browser, BiDi, Safari, Obscura, Lightpanda, PW"]
    D --> E2["Mobile: Android (Lean Agent, apksim, UA2) · iOS (HID, agent-sim, WDA)"]
    D --> E3["Desktop: macOS (Swift AX), Windows (UIA daemon), Linux (O-negative)"]
    D --> E4["Electron / Electrobun / WASM / TV / HarmonyOS"]
    E1 --> R["Reporters"]
    E2 --> R
    E3 --> R
    E4 --> R
    R --> O1["console / json / junit / html / allure / github"]
```

Platforms can run sequentially or concurrently (`--parallel`, `--workers`, `--processes`, `--devices`, or `parallelPlatforms: true`). Multi-process runs share an authenticated local flow queue with run-wide cross-process `--bail` and clean browser teardown on exit/`SIGINT`/`SIGTERM`.

---

## 2. Layered Architecture

```mermaid
graph TD
    subgraph User API
        A1["flow() / flow.batch() / flowMatrix.batch()"]
        A2["app — launch, tap, swipe, fill, batch, clock"]
        A3["expect / spana-test/fuzz (3-valued LTL + ddmin)"]
    end

    subgraph Smart Layer ["Smart Layer — src/smart/ + src/cli/ftlc-runner.ts"]
        B1["coordinator.ts — action dispatch"]
        B2["auto-wait.ts — reactive waits + failFastWhenIdle"]
        B3["element-matcher.ts — client-side tree search + centerOf"]
        B4["channel-resolver.ts — dual-channel DOM/native routing"]
        B5["ftlc-runner.ts — stdin JSON handoff to spana-ftlc"]
    end

    subgraph Native Accelerators
        N1["packages/spana-native (Rust FFI + SWAR XML + RGBA diff)"]
        N2["packages/spana-ftlc (C++23 static batch + SHA-256 cache)"]
    end

    subgraph Raw Driver ["Raw Driver — src/drivers/raw-driver.ts"]
        C["RawDriverService interface (Effect-native)"]
        C1["tapAtCoordinate / swipe / inputText / runBatch"]
        C2["dumpHierarchy — raw XML or JSON"]
        C3["launchApp / stopApp / takeScreenshot"]
    end

    subgraph Platform Drivers
        D1["Web: cdp-browser, blood-browser, bidi, safari, obscura, playwright"]
        D2["Mobile: android-agent, apksim, uiautomator2, spana-ios-hid, agent-sim, wda"]
        D3["Desktop: macos (Swift AX), windows (UIA daemon), o-negative, electron, electrobun"]
        D4["Other: wasm (memory snapshots), harmony, android-tv, tvos, appium cloud"]
    end

    A1 --> B5
    A2 --> B1
    A3 --> B1
    B1 --> B2
    B2 --> B4
    B2 --> C2
    B2 --> B3
    B3 --> B1
    B1 --> C1
    B5 --> N2
    N2 --> D1
    C2 -. "XML / RGBA hot path" .-> N1
    C --> D1
    C --> D2
    C --> D3
    C --> D4
```

- **DOM Fast Lane (~1 ms):** `{ testID }` queries pierce Shadow DOM and same-origin `<iframe>`s through Direct CDP, `PlaywrightDomChannel`, `spana-bridge`, Android CDP, iOS WebKit Inspector, or Apple `webinspectord`, paired with `MutationObserver` reactive waits.
- **Native & System UI Lane:** Real OS touches and out-of-process system sheets (`systemUI()`) go straight to persistent warm Android/iOS/desktop daemons or W3C Appium cloud hubs (`BrowserStack` / `Sauce Labs`).

---

## 3. Native Accelerators (`spana-native` & `spana-ftlc`)

- **Rust `spana-native` (`packages/spana-native/`):** loaded in-process via FFI across platforms. Includes a zero-copy 64-bit SWAR single-pass XML indexer (`spana_tokenize_xml`, `0.86 ms` on a 2,000-node Android hierarchy, with `quick-xml` fallback), 64-byte-skip SIMD visual diffing, multi-threaded `spana_diff_rgba_batch`, FNV-1a + dHash deduplication, and raw-RGBA filmstrip HUD annotation.
- **Static FTLC `0.5.6` (`packages/spana-ftlc/`, `include/spana/ftlc.hpp`):** installed via `spana install ftlc` (`src/core/ftlc-installer.ts`). `src/cli/ftlc-runner.ts` streams `flow.batch()` and `flowMatrix.batch()` plans over stdin JSON (`src/core/ftlc-accel.ts`) for parallel `<ftl/sha256.h>` cache verification and multi-threaded Direct CDP execution, with transparent JS/TS fallback (`--no-ftlc`) when absent or incompatible.
- **Experimental Metal GPU helper (`macos-daemon/SpanaGpuDiff.swift`):** opt-in (`preferGpu: true`). Currently copies frames via temporary files, so Rust SIMD remains the default.

---

## 4. Platform Driver Matrix

| Platform     | Implementation (`packages/spana/src/drivers/`)                                                                | Notes                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Web          | `cdp-browser.ts`, `blood-browser.ts`, `bidi-browser.ts`, `safari-webdriver.ts`, `obscura.ts`, `playwright.ts` | Direct CDP default; `hot-cache`, `fresh`, `hydrated` isolation; virtual clock  |
| Android      | `android-agent/`, `apksim/`, `uiautomator2/`                                                                  | Lean Agent default (`app_process`), zero-VM `apksim`, Direct UA2 (zero Appium) |
| iOS          | `wda/`, `agent-sim/`                                                                                          | `spana-ios-hid` on macOS, `agent-sim` (`x86Sim`) on Linux CI, signed WDA       |
| macOS        | `macos/` (`driver.ts`, `native-daemon.ts`, `ax-tree.ts`, `background.ts`) + `o-negative/`                     | Persistent Swift AX/CGEvent daemon, JXA, `computer-use`, Appium Mac2           |
| Windows      | `windows/` (`driver.ts`, `uia-daemon.ts`, `uia-tree.ts`)                                                      | Persistent PowerShell UIA daemon, per-call UIA, WinAppDriver                   |
| Linux        | `o-negative/` (`ONEG_TEST` v1 + shared headless `Xvfb`)                                                       | Native Blood / O-negative apps; generic AT-SPI for GTK/Qt not yet implemented  |
| Electron     | `electron.ts`, `electron-cdp.ts`                                                                              | Direct CDP + optional `spana-bridge` (zero ChromeDriver)                       |
| Electrobun   | `electrobun.ts`                                                                                               | CEF / WebView2 CDP / WebKit Inspector + optional `spana-bridge`                |
| WASM         | `wasm.ts`, `wasm-utils.ts`                                                                                    | Cached `in-process` with linear-memory snapshots, `wasi`, or `wasmtime`        |
| TV & Harmony | `android-tv/`, `tvos/`, `harmony/`                                                                            | TV and HarmonyOS device/simulator drivers                                      |
| Cloud Appium | `appium/`                                                                                                     | Direct W3C client with BrowserStack & Sauce Labs helpers (no WDIO)             |

---

## 5. Parallel Execution & Multi-Process Scaling

```mermaid
graph TD
    subgraph Queue ["Shared flow queue (authenticated loopback)"]
        Q1["flow 1..N (affinityBy + longest-first timings)"]
    end

    subgraph Workers ["In-process workers or --processes N"]
        W1["Worker A (Web ctx / Blood Browser)"]
        W2["Worker B (Android device / avd)"]
        W3["Worker C (iOS sim / desktop daemon)"]
    end

    Q1 --> W1
    Q1 --> W2
    Q1 --> W3

    W1 --> R["Aggregated Results + run-wide --bail"]
    W2 --> R
    W3 --> R
```

In-process workers pull from a shared atomic index sorted longest-first by persisted `--timings` and grouped by `affinityBy` hints. Above 8 workers (or with `--processes N`), Spana spawns OS worker processes backed by a token-authenticated loopback queue, propagates `--bail` across all processes, and cleans up all child browsers on exit, `SIGINT`, or `SIGTERM`.

---

## 6. Agent, MCP & Fuzzing Loop

```mermaid
graph LR
    A["Coding Agent"] -- "spana mcp (--compact)" --> B["Live Session (spana_step / spana_observe)"]
    B -- "verified trace" --> C["Export .flow.ts"]
    C --> D["spana validate"]
    D --> E["spana test --reporter json"]
    E -- "failure-bundle.json" --> A
    F["spana fuzz"] -- "3-valued LTL violation" --> G["ddmin Shrinker"]
    G --> C
```

- `src/mcp/` backs the model-free stdio MCP server (`spana mcp`, `--compact` delta mode).
- `src/agent/session.ts` backs `spana selectors`, `spana hierarchy`, and `spana-test/agent`.
- `src/fuzz/` implements DOM/error/HTTP extractors, 3-valued LTL temporal properties, novelty-weighted action selection, and `ddmin` shrink-to-`.flow.ts`.
- `src/cli/migrate-command.ts` + `playwright-migrator.ts` power the lazy-loaded zero-dep `spana migrate` converter.

---

## 7. Monorepo Structure

```mermaid
graph TD
    Root["spana/"]
    Root --> Packages["packages/"]
    Root --> Apps["apps/"]
    Root --> Bench["benchmarks/"]

    Packages --> Core["spana/ — spana-test library & CLI"]
    Packages --> Native["spana-native/ — Rust FFI, SWAR XML, SIMD RGBA"]
    Packages --> Ftlc["spana-ftlc/ — optional static C++23 FTLC 0.5.6"]
    Packages --> Bridge["spana-bridge/ — loopback authenticated WS bridge"]
    Packages --> Shared["config/ · env/ · ui/"]

    Apps --> Docs["docs/ — Astro Starlight docs & interactive explorer"]
    Apps --> Studio["studio/ — Spana Studio inspector UI"]
    Apps --> WebApp["web/ · native/ · tui/ — demo apps under test"]
```

All TypeScript workspaces are managed with Bun and built with Turborepo; `packages/spana` ships the `spana-test` package and `spana` binary with zero required runtime dependencies.
