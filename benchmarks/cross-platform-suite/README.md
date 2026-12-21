# Cross-Platform Real-CLI E2E Benchmark Suite

Apples-to-apples E2E benchmarks comparing **Spana**, **Playwright Test** (`@playwright/test`), and **WebdriverIO** (`wdio`) across **Web**, **Electron**, **Android**, and **iOS** using each tool's real CLI on identical applications and binaries.

## Applications Under Test

- **Web & Electron (`app/server.mjs`, `app/electron-main.mjs`)**: Multi-route SPA (~220 KB runtime) inspired by SökHem, Lingo, Collie, and Panorama — 40 Swedish real-estate listings, i18n toggle, dark theme persistence, multi-filter search & sort, detail drawer + favorites, knowledge bank, cookie auth + protected routes, 3-step application wizard, workspace CRUD board + delete confirmation + scrollable fixed modal, delayed `/api/stats` + city typeahead + live SSE `/api/events` + CSS slide panel, same-origin & cross-origin OOPIF calculator iframes, and ARIA settings tabs.
- **Android (`dev.apksim.composeapp`, `apksim-testapp-0.101.0.apk`)**: Real Jetpack Compose places app (FAB click counter, Saved/All filter chips, 100-item scrollable list, bottom tabs Home / Trips / Settings / Shader).
- **iOS (`com.apple.Preferences`)**: Real native iOS Settings navigation across General, About, Accessibility, and Language & Region.

## Measured Results (21 December 2026, 3-run medians)

Raw JSON: [`results.json`](./results.json)

### Web (40 flows, 8 feature files × 5 tests, same Chromium binary)

| Host & Browser                             | Runner                        |    1w median |    4w median |   vs PW (1w / 4w) |  vs WDIO (1w / 4w) | Pass  |
| ------------------------------------------ | ----------------------------- | -----------: | -----------: | ----------------: | -----------------: | :---: |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147) | **Spana CDP `hydrated`***     | **1,061 ms** |   **933 ms** | **5.05× / 2.51×** | **10.67× / 4.42×** | 40/40 |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147) | **Spana CDP `hot-cache`**     | **1,343 ms** | **1,066 ms** | **3.99× / 2.20×** |  **8.43× / 3.87×** | 40/40 |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147) | **Spana CDP `fresh`**         | **2,412 ms** | **2,107 ms** | **2.22× / 1.11×** |  **4.69× / 1.96×** | 40/40 |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147) | Playwright Test 1.66          |     5,363 ms |     2,340 ms |             1.00× |                  — | 40/40 |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147) | WebdriverIO 9.33 (spec reuse) |    11,316 ms |     4,126 ms |                 — |              1.00× | 40/40 |
| **Apple M4 Pro** (Chrome 159.0.8154.110)   | **Spana CDP `hydrated`***     | **1,635 ms** | **1,619 ms** | **5.88× / 5.14×** |  **9.32× / 4.93×** | 40/40 |
| **Apple M4 Pro** (Chrome 159.0.8154.110)   | **Spana CDP `hot-cache`**     | **3,378 ms** | **2,171 ms** | **2.84× / 3.83×** |  **4.51× / 3.68×** | 40/40 |
| **Apple M4 Pro** (Chrome 159.0.8154.110)   | **Spana CDP `fresh`**         | **7,085 ms** | **6,100 ms** | **1.36× / 1.36×** |  **2.15× / 1.31×** | 40/40 |
| **Apple M4 Pro** (Chrome 159.0.8154.110)   | Playwright Test 1.66          |     9,608 ms |     8,317 ms |             1.00× |                  — | 40/40 |
| **Apple M4 Pro** (Chrome 159.0.8154.110)   | WebdriverIO 9.32 (spec reuse) |    15,232 ms |     7,985 ms |                 — |              1.00× | 40/40 |

### Electron (10 flows, Electron 35.7.5, Apple M4 Pro)

| Runner                               | 3-run median | Runs (ms)             | Pass  |
| ------------------------------------ | -----------: | --------------------- | :---: |
| **Spana Electron Direct CDP**        | **2,217 ms** | 2,217 / 1,666 / 6,339 | 10/10 |
| WebdriverIO `@wdio/electron-service` |     5,537 ms | 5,406 / 5,834 / 5,537 | 10/10 |

### Android (6 Jetpack Compose flows, Apple M4 Pro)

| Runner & Backend                               | Boot overhead      |  3-run median | Runs (ms)                    | Pass |
| ---------------------------------------------- | ------------------ | ------------: | ---------------------------- | :--: |
| **Spana + `apksim` (`engine: "apksim"`)**      | **0 s** (included) |  **1,309 ms** | 1,309 / 1,997 / 1,077        | 6/6  |
| **Spana Lean Agent** (AVD `sokhem35`)          | 90 s AVD boot      | **17,872 ms** | 17,872 / 19,953 / 13,107     | 6/6  |
| **Spana Direct UiAutomator2** (AVD `sokhem35`) | 90 s AVD boot      | **19,309 ms** | 12,577 / 19,309 / 25,348     | 6/6  |
| WebdriverIO + Appium UiAutomator2 (AVD)        | 90 s AVD boot      |     16,800 ms | **59,503** / 16,800 / 13,341 | 6/6  |

### iOS (`x86Sim` on Linux + `simslim` on macOS)

- **Linux x64 (`agent-sim` / `x86Sim` 0.5.2, iOS 27.2, zero Mac)**: 13 s boot to Home; 5 Settings flows passed 5/5 in **21,221 ms** median (`20,871 / 21,221 / 22,061 ms`).
- **macOS M4 Pro (`simslim` 0.18.0 on iOS 26.4 Simulator)**: Stock boot **10.67 s** (`189` processes, **2.75 GiB**) → Slimmed reboot **9.55 s** (`61` processes, **839 MiB** — **3.36× less RAM**).

## Honest Caveats

- `*hydrated` mode is opt-in (`contextIsolation: "hydrated"` + `hydratedResetScript`) for SPAs that expose a reset hook. Compare `fresh` or `hot-cache` when requiring full document reloads between flows.
- `spana.web.config.mjs` sets `execution.web.autoLaunch: false` because every flow opens its own route via `openLink()` (matching Playwright's single `page.goto()` per test). Linux x64 rows reflect the post-`autoLaunch`/OOPIF-caching measurements; macOS rows were recorded prior to that pass on an uncontended M4 Pro.
- WebdriverIO reuses one browser session per spec file (5 tests per file on Web, 10 on Electron, 6 on Android AVD) with per-test cookie/storage clears, whereas Spana (`fresh`/`hot-cache`) and Playwright create an isolated context/lifecycle per test.

## Run It Yourself

```bash
cd benchmarks/cross-platform-suite
npm install
node node_modules/electron/install.js
node ./run.mjs --platform all --runs 3
node ./run.mjs --platform android-apksim --runs 3
```
