# Cross-Platform Real-CLI E2E Benchmark Suite

Apples-to-apples E2E benchmarks comparing **Spana**, **Playwright Test**, **`e2e` (`@e2e-dev/web`)**, **WebdriverIO**, **Cypress**, **Appium**, **Argent**, and **Maestro** across **Web**, **Electron**, **Android**, and **iOS** using each tool's real CLI on identical applications and binaries.

## Applications Under Test

- **Web & Electron (`app/server.mjs`, `app/electron-main.mjs`)**: Multi-route SPA (~220 KB runtime) inspired by SökHem, Lingo, Collie, and Panorama — 40 Swedish real-estate listings, i18n toggle, dark theme persistence, multi-filter search & sort, detail drawer + favorites, knowledge bank, cookie auth + protected routes, 3-step application wizard, workspace CRUD board + delete confirmation + scrollable fixed modal, delayed `/api/stats` + city typeahead + live SSE `/api/events` + CSS slide panel, same-origin & cross-origin OOPIF calculator iframes, and ARIA settings tabs.
- **Android (`dev.apksim.composeapp`, `apksim-testapp-0.101.0.apk`)**: Real Jetpack Compose places app (FAB click counter, Saved/All filter chips, 100-item scrollable list, bottom tabs Home / Trips / Settings / Shader).
- **iOS (`com.apple.Preferences`)**: Real native iOS Settings navigation across General, About, Accessibility, and Language & Region.

## Measured Results (21 December 2026, 3-run medians)

Raw JSON: [`results.json`](./results.json)

### Web (40 flows, 8 feature files × 5 tests)

| Host & Browser                                | Runner                             |    1w median |    4w median |   vs PW (1w / 4w) |  vs WDIO (1w / 4w) |  Pass  |
| --------------------------------------------- | ---------------------------------- | -----------: | -----------: | ----------------: | -----------------: | :----: |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | **Spana CDP `hydrated`***          | **1,061 ms** |   **933 ms** | **5.05× / 2.51×** | **10.67× / 4.42×** | 40/40  |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | **Spana CDP `hot-cache`**          | **1,343 ms** | **1,066 ms** | **3.99× / 2.20×** |  **8.43× / 3.87×** | 40/40  |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | **Spana CDP `fresh`**              | **2,412 ms** | **2,107 ms** | **2.22× / 1.11×** |  **4.69× / 1.96×** | 40/40  |
| **Linux x64 Ryzen 9 9950X3D** (Chromium 159†) | `e2e` 0.26 (`@e2e-dev/web`, 0 LLM) |     5,680 ms |     2,229 ms |     0.94× / 1.05× |      1.99× / 1.85× | 40/40  |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | Playwright Test 1.66               |     5,363 ms |     2,340 ms |             1.00× |                  — | 40/40  |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | WebdriverIO 9.33 (spec reuse)      |    11,316 ms |     4,126 ms |                 — |              1.00× | 40/40  |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | Cypress 16.6 (OSS serial)          |    13,623 ms |            — |         0.39× / — |          0.83× / — | 40/40‡ |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | **Spana CDP `hydrated`***          | **1,635 ms** | **1,619 ms** | **5.88× / 5.14×** |  **9.32× / 4.93×** | 40/40  |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | **Spana CDP `hot-cache`**          | **3,378 ms** | **2,171 ms** | **2.84× / 3.83×** |  **4.51× / 3.68×** | 40/40  |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | **Spana CDP `fresh`**              | **7,085 ms** | **6,100 ms** | **1.36× / 1.36×** |  **2.15× / 1.31×** | 40/40  |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | Playwright Test 1.66               |     9,608 ms |     8,317 ms |             1.00× |                  — | 40/40  |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | WebdriverIO 9.32 (spec reuse)      |    15,232 ms |     7,985 ms |                 — |              1.00× | 40/40  |

### Electron (10 flows, Electron 35.7.5, Apple M4 Pro)

| Runner                               | 3-run median | Runs (ms)             | Pass  |
| ------------------------------------ | -----------: | --------------------- | :---: |
| **Spana Electron Direct CDP**        | **2,217 ms** | 2,217 / 1,666 / 6,339 | 10/10 |
| WebdriverIO `@wdio/electron-service` |     5,537 ms | 5,406 / 5,834 / 5,537 | 10/10 |

### Android (6 Jetpack Compose flows, Apple M4 Pro)

| Runner & Backend                               | Boot overhead      |        Median | Runs (ms)                    |   Pass    |
| ---------------------------------------------- | ------------------ | ------------: | ---------------------------- | :-------: |
| **Spana + `apksim` (`engine: "apksim"`)**      | **0 s** (included) |  **1,309 ms** | 1,309 / 1,997 / 1,077        |    6/6    |
| **Spana Lean Agent** (AVD `sokhem35`, warm)    | 90 s AVD boot      |  **3,313 ms** | 3,313 / 2,824 / 6,758        |    6/6    |
| **Spana Lean Agent** (AVD `sokhem35`)          | 90 s AVD boot      |  **8,566 ms** | 7,849 / 10,517 / 8,566       |    6/6    |
| **Spana Direct UiAutomator2** (AVD `sokhem35`) | 90 s AVD boot      | **10,708 ms** | 10,708 / 11,305 / 9,373      |    6/6    |
| WebdriverIO + Appium UiAutomator2 (AVD)        | 90 s AVD boot      |     16,800 ms | **59,503** / 16,800 / 13,341 |    6/6    |
| Argent 0.39 (`argent e2e`, AVD `sokhem35`)§    | 90 s AVD boot      |     63,725 ms | 64,870 / 63,725 / 50,900     |    6/6    |
| Maestro 1.40 (`maestro test`, AVD `sokhem35`)§ | 90 s AVD boot      |    109,465 ms | 85,838 / 133,091             | 6/6 (2/3) |

### iOS (`x86Sim` on Linux + `simslim` on macOS)

- **Linux x64 (`agent-sim` / `x86Sim` 0.5.2, iOS 27.2, zero Mac)**: 13 s boot to Home; 5 Settings flows passed 5/5 in **21,221 ms** median (`20,871 / 21,221 / 22,061 ms`).
- **macOS M4 Pro (`simslim` 0.18.0 on iOS 26.4 Simulator)**: Stock boot **10.67 s** (`189` processes, **2.75 GiB**) → Slimmed reboot **9.55 s** (`61` processes, **839 MiB** — **3.36× less RAM**).

## Honest Caveats

- `*hydrated` mode is opt-in (`contextIsolation: "hydrated"` + `hydratedResetScript`) for SPAs that expose a reset hook. Compare `fresh` or `hot-cache` when requiring full document reloads between flows.
- `†e2e` (`@e2e-dev/web` 0.17.2) pins `playwright-core 1.65.1` without an `executablePath` override, so its Linux runs used Chromium 159.0.8154.6 rather than Chrome 147.0.7727.15; all 40 tests used deterministic locators (`cache: "off"`, 0 LLM calls).
- `‡Cypress` 16.6.0 passed `40/40` only with `chromeWebSecurity: false` so `07.2` could read the cross-origin iframe's `contentDocument`; under default security it passed `39/40`. Cypress OSS executes specs serially in one browser.
- `§Argent` and `Maestro` Android AVD runs were recorded during a period of elevated macOS host load (~274); Maestro passed 6/6 on runs 1–2 (63 s / 95 s reported flow time) and failed run 3 under that contention. `apksim` skips VM boot completely but only simulates a Compose/View subset (no Google Play Services, WebView, or NDK).
- WebdriverIO reuses one browser session per spec file (5 tests per file on Web, 10 on Electron, 6 on Android AVD) with per-test cookie/storage clears, whereas Spana (`fresh`/`hot-cache`), Playwright, and `e2e` isolate every test.
- `Detox` is not benchmarked because it requires compiling a React Native app with native Detox gray-box synchronization hooks.

## Run It Yourself

```bash
cd benchmarks/cross-platform-suite
npm install
node node_modules/electron/install.js
node ./run.mjs --platform all --runs 3
node ./run.mjs --platform android-apksim --runs 3
```

On an Android AVD, `BENCH_ANDROID_ENGINE=agent` (or `uiautomator2`) runs Spana against the emulator. Add `BENCH_ANDROID_WARM=1` to measure it the way WebdriverIO runs: flows share the running app (`apps.android.reuseRunningApp`) and the on-device agent stays up between runs (`apps.android.warmAgent`). Without it every flow force-stops and relaunches the app.
