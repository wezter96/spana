<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/spana-readme-banner-dark.svg" />
  <img src="./docs/assets/spana-readme-banner-light.svg" width="100%" alt="Spana. One test. Every screen." />
</picture>

<p align="center">
  <a href="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/spana-enterprise.mp4">
    <img src="./docs/assets/spana-enterprise-poster.png" width="100%" alt="Watch the 43.5-second Spana film: enterprise capabilities, startup speed. Spana ran 800 web flows with 14,640 steps in 4.49 seconds." />
  </a>
  <br />
  <a href="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/spana-enterprise.mp4"><strong>▶ Watch the film (43.5 s)</strong></a> ·
  <a href="#inside-the-film">How we measured it</a> ·
  <a href="https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/spana-launch.mp4">20 s speed reel</a>
</p>

<p align="center">
  <a href="https://github.com/wezter96/spana/actions/workflows/ci.yml"><img src="https://github.com/wezter96/spana/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="https://www.npmjs.com/package/spana-test"><img src="https://img.shields.io/npm/v/spana-test?color=f34120&amp;label=spana-test" alt="spana-test on npm" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-151616" alt="Apache 2.0 license" /></a>
  <a href="https://effect.website/"><img src="https://img.shields.io/badge/built%20with-Effect-151616" alt="Built with Effect" /></a>
  <a href="./packages/spana/package.json"><img src="https://img.shields.io/badge/runtime%20deps-0-151616" alt="0 required runtime dependencies" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="https://spana.antonwester.se/">Docs</a> ·
  <a href="https://spana.antonwester.se/getting-started/fastest-path/">Optimize E2E</a> ·
  <a href="https://spana.antonwester.se/guides/migrating-from-playwright/">Migrate from Playwright</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#agent-integration--mcp-server">MCP</a> ·
  <a href="https://spana.antonwester.se/llms.txt">llms.txt</a> ·
  <a href="./.agents/skills/spana-testing/SKILL.md">Agent Skill</a>
</p>

Write one end-to-end test in TypeScript for **Web, iOS, Android, macOS, Windows, Linux, Electron, Electrobun, and WASM** (plus Android TV, tvOS, and HarmonyOS). Use the same `testID` across platforms, or let a coding agent record a flow you can run in CI.

## Quick Start

Install Spana and its headless Chromium browser.

```bash
npm install --save-dev spana-test
npx spana install
```

Using Bun? Run `bun add -d spana-test` and `bunx spana install`.

Start your web app on port 3000 and create `spana.config.ts`.

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
  },
  platforms: ["web"],
  reporters: ["console", "html"],
  artifacts: {
    outputDir: ".spana/artifacts",
    captureOnFailure: true,
  },
});
```

Create `flows/login.flow.ts` using the test IDs from your login screen and a test account.

```ts
import { flow } from "spana-test";

export default flow("user can log in", async ({ app, expect }) => {
  await app.tap({ testID: "email-input" });
  await app.inputText("user@example.com");
  await app.dismissKeyboard();
  await app.tap({ testID: "password-input" });
  await app.inputText("secret");
  await app.dismissKeyboard();
  await app.tap({ testID: "login-button" });
  await expect({ testID: "home-screen" }).toBeVisible();
});
```

Validate the flow and run it in Chromium.

```bash
npx spana validate-config
npx spana validate ./flows
npx spana test
```

**Coming from Playwright?** Preview automatic conversion with `npx spana migrate --dry-run --out spana` ([migration guide](https://spana.antonwester.se/guides/migrating-from-playwright/)). Want to cut your existing suite's runtime by 3–10×? See the [5-step optimization playbook](https://spana.antonwester.se/getting-started/fastest-path/).

<details>
<summary>Optional dependencies and Chromium sandbox settings</summary>

> **Zero-dependency standalone install:** `spana-test` ships with **0 required runtime dependencies** (and 0 transitive packages) — safe for strict lockfile / SBOM audits in security-critical organizations. Direct CDP Chromium launches with `chromiumSandbox: false` by default (matching Playwright) so Ubuntu 23.10+ and GitHub Actions runners work out of the box. Install optional add-ons only when you need them:
>
> - `playwright-core` — Firefox / WebKit, `engine: "playwright"`, remote `wsEndpoint`, or a branded `channel` (chrome, msedge). Chromium and Electron run without it on Direct CDP; get a browser with `npx spana install`
> - `axe-core` — WCAG accessibility audits (`toPassAccessibilityAudit()` / `auditAccessibility()`)
> - `@cucumber/gherkin`, `@cucumber/messages`, `@cucumber/cucumber-expressions` — Gherkin `.feature` files
> - `effect` — optional TypeScript types only if authoring custom Effect-based `RawDriverService` drivers

</details>

---

## v0.46.0 highlights

- **Blood Browser 0.1.12.** Spana on Bun ran [60 fresh-context tests](./benchmarks/bloodwright/#follow-up-pass-on-blood-browser-0112-2026-12-29) in **327 ms** with four workers. Bloodwright on Node took 440 ms. That gives Spana **34.6% higher throughput** on this workload.
- **FTLC-native batch API (`flow.batch()` / `flowMatrix.batch()`).** Statically compiled flows automatically execute through `spana-ftlc` (`spana install ftlc`, FTLC `0.5.6`) over stdin JSON with transparent JS/TS fallback (`--no-ftlc`). On 800 flows (`14,640` ops), `spana test --ftlc` hit **927 ms best / 955 ms median** on Ryzen 7 255 + Blood Browser `0.1.12` (`16w, browsers: 2`, **1.40× faster** than `--no-ftlc`) and **1,310 ms median** on Apple M4 Pro + Chromium (`12w`, **1.29× faster** than `--no-ftlc`; warm `--result-cache` **150 ms**). See [FTLC ceiling benchmarks](./benchmarks/ftlc-ceiling/README.md).
- **Batch visual diffs.** On an Apple M4 Pro, multithreaded Rust SIMD compares **100 pairs of 1080p frames in 12.17 ms** at 1% changed (**34.70 ms** at 50% changed) end-to-end through the [batch API](./packages/spana/src/core/visual-gpu.ts) ([reproducible benchmark](./benchmarks/visual-gpu/README.md)). An experimental Metal compute helper (`preferGpu: true`) runs 64 frames in **4.33 ms** on GPU alone, but currently copies frames via temporary files, so Rust SIMD is the default.
- **Faster startup.** The `flow-core` entry for ordinary flows shrank from 1,562 KB to **71.8 KB**. Browser startup now overlaps with loading the runner.
- **Native XML indexing.** A zero-copy, 64-bit SWAR indexer scans an Android hierarchy of 2,000 nodes in **0.86 ms**.

**Upgrading strict replay?** Add a successful assertion or condition wait after `agent.act()` before recording again. See the [v0.46.0 release notes](./packages/spana/CHANGELOG.md#0460).

## Features

- **Effect-native core:** every driver operation returns an `Effect`, resources are acquired and released in `Scope`s, event sources are `Stream`s, and the Studio backend runs on `ManagedRuntime` + `Layer`; strict type-aware Effect lint keeps it idiomatic
- **One suite across web, mobile, and native desktop:** Web (Direct CDP, Blood Browser, Firefox BiDi, Safari WebDriver, Obscura, Lightpanda, or Playwright), Android (Lean Agent, `apksim`, or UiAutomator2), iOS (`spana-ios-hid`, `agent-sim`, or WDA), **native macOS** (persistent Swift AX/CGEvent daemon, JXA, `computer-use`, Appium Mac2, or `o-negative`), **native Windows** (persistent PowerShell UIA daemon, UIA, or WinAppDriver), **native Linux** (`o-negative` / Blood apps + shared headless `Xvfb`; generic AT-SPI not yet added), Electron, Electrobun, **WebAssembly** (`in-process` linear-memory snapshots / `wasi` / `wasmtime`), plus `android-tv`, `tvos`, and `harmonyos`
- **FTLC `0.5.6` native batch API (`flow.batch()` / `flowMatrix.batch()`):** compile deterministic flows once and stream them over stdin JSON to `spana-ftlc` (`spana install ftlc`), with automatic transparent JS/TS Direct CDP fallback (`--no-ftlc`)
- **Zero-LLM property fuzzing (`spana fuzz` / `spana-test/fuzz`):** extract DOM/runtime state, check 3-valued LTL temporal properties (`always`, `eventually().within()`, `next`, `until`), pick novelty-weighted actions, and shrink violations via `ddmin` into standalone `.flow.ts` regression tests
- **Playwright migration CLI (`spana migrate`):** zero-dep converter that turns Playwright suites into `.flow.ts` files and `spana.config.ts` with structured warnings and inline TODOs
- **Dual-channel web-first engine (zero Appium required):** ~1 ms DOM queries via built-in `PlaywrightDomChannel`, `spana-bridge`, Android CDP, iOS WebKit Inspector, or Apple `webinspectord` (with Shadow DOM & same-origin `<iframe>` piercing), paired with direct UiAutomator2 / WebDriverAgent for real native touches and OS sheets (`systemUI()`)
- **Engineered for raw speed:** `MutationObserver` reactive DOM waits + optional `failFastWhenIdle`, speculative CLI browser pre-launch, persistent warm Chromium / WDA / UiAutomator2 daemons (`spana daemon`), single-browser multi-context worker pools, `instantAnimations` / `blockResources`, auto-persisted longest-first `--parallel` scheduling, and byte-identical screenshot short-circuiting
- **Pluggable CI Filters API (`--changed-since <ref>`):** `decisionFilter` (including native 1-token KV-cache logprob judge `createLogprobDecisionJudge` and local Ollama batch judge `createOllamaDecisionJudge`) + `pathRuleFilter` with fail-open safety defaults so PRs only run affected flows
- **Model-free MCP server (`spana mcp`):** lets Claude Code, Codex, Cursor, and Antigravity drive live sessions across web, mobile and desktop, inspect unified diagnostics, and export verified `.flow.ts` code
- **Composable lazy fixtures, named setups & Verified Replay Cache:** `createFlowWithFixtures`, `defineSetup`, and `.spana/cache/` (`--strict-cache`) for 0-LLM deterministic CI replay
- **Pure TypeScript flows + optional Gherkin / BDD `.feature` parity** with smart waits, relative selectors, auto-scroll for offscreen DOM targets, and `layout-tolerant` visual diffing
- **Flow control and assertions:** per-flow `skip`, `only`, `fixme`, and retries; soft assertions and retryable checks with `expect.poll` and `toPass`
- **Device testing:** geolocation, permissions, orientation, browser clock, and simulator biometrics or iOS push, with [platform-specific support](https://spana.antonwester.se/writing-tests/platform-specific/)
- **Web diagnostics:** Playwright ARIA snapshots and opt-in Chromium JavaScript coverage (`--js-coverage`)
- **Rich reporters & diagnostics:** console, JSON, JUnit XML, HTML, Allure, and GitHub PR summary (`--reporter github`), plus self-contained `failure-bundle.json` with inline console logs & JS errors
- **Built-in cloud device farms:** direct W3C Appium client with first-class **BrowserStack** and **Sauce Labs** helpers (no WebdriverIO required)

---

## Benchmarks

### Inside the film

The [product film](https://raw.githubusercontent.com/wezter96/spana/main/docs/assets/spana-enterprise.mp4) opens with **800 web flows and 14,640 steps**. With a fresh browser context for each flow and a screenshot at every step, Spana finished in **4.49 s** and Playwright in **44.35 s**.

| Web workload                       |    Spana | Playwright | Throughput ratio |
| ---------------------------------- | -------: | ---------: | ---------------: |
| Fresh context, screenshot per step | 4,485 ms |  44,349 ms |             9.9× |
| Fresh context, no screenshots      |   665 ms |  14,084 ms |              21× |
| Reused page, no screenshots        |   363 ms |  10,167 ms |              28× |

Each row is a single wall-clock run of the [Context Manager workload](./benchmarks/playwright-scale/), including browser startup and shutdown. Both stacks used 16 workers on a Ryzen 9 9950X3D at 1280 × 720. Spana used the experimental native runner with Blood Browser 0.1.1. Playwright 1.66.1 used Chromium 161.

Spana stored 6,040 JPEGs and reused them for 8,600 identical captures. Playwright stored all 14,640 JPEGs. The **28×** result used page reuse with screenshots off. The film’s GPU segment uses a separate Apple M4 Pro image comparison, and the [cross-platform suite](./benchmarks/cross-platform-suite/) below measures the regular CLI.

### Cross-platform real-CLI suite (Spana vs Playwright Test, `e2e`, WebdriverIO, Cypress, Appium, Argent & Maestro)

December 21, 2026 — **3-run medians** using the real CLI of each framework (`spana test`, `playwright test`, `e2e run`, `wdio run`, `cypress run`, `argent e2e run`, `maestro test`) on identical apps and binaries ([full suite & raw JSON](./benchmarks/cross-platform-suite/)).

#### Web — 40 realistic multi-route flows (i18n, search/filters, auth, 3-step wizard, CRUD + scrollable modal, delayed API + SSE, same-origin & cross-origin OOPIF iframes, settings)

| Host & Browser                                | Runner                                      |    1w median |    4w median | vs Playwright (1w / 4w) |  vs WDIO (1w / 4w) |
| --------------------------------------------- | ------------------------------------------- | -----------: | -----------: | ----------------------: | -----------------: |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | **Spana Direct CDP (`fresh`)**              | **2,412 ms** | **2,107 ms** |       **2.22× / 1.11×** |  **4.69× / 1.96×** |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | **Spana Direct CDP (`hot-cache`)**          | **1,343 ms** | **1,066 ms** |       **3.99× / 2.20×** |  **8.43× / 3.87×** |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | **Spana Direct CDP (`hydrated`\*)**         | **1,061 ms** |   **933 ms** |       **5.05× / 2.51×** | **10.67× / 4.42×** |
| **Linux x64 Ryzen 9 9950X3D** (Chromium 159†) | `e2e` 0.26 (`@e2e-dev/web`, 0 LLM)          |     5,680 ms |     2,229 ms |           0.94× / 1.05× |      1.99× / 1.85× |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | Playwright Test (`@playwright/test` 1.66)   |     5,363 ms |     2,340 ms |                   1.00× |                  — |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | WebdriverIO (`wdio` 9.33, spec-level reuse) |    11,316 ms |     4,126 ms |                       — |              1.00× |
| **Linux x64 Ryzen 9 9950X3D** (Chrome 147)    | Cypress 16.6 (OSS serial, `40/40`‡)         |    13,623 ms |            — |               0.39× / — |          0.83× / — |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | **Spana Direct CDP (`fresh`)**              | **7,085 ms** | **6,100 ms** |       **1.36× / 1.36×** |  **2.15× / 1.31×** |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | **Spana Direct CDP (`hot-cache`)**          | **3,378 ms** | **2,171 ms** |       **2.84× / 3.83×** |  **4.51× / 3.68×** |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | **Spana Direct CDP (`hydrated`\*)**         | **1,635 ms** | **1,619 ms** |       **5.88× / 5.14×** |  **9.32× / 4.93×** |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | Playwright Test (`@playwright/test` 1.66)   |     9,608 ms |     8,317 ms |                   1.00× |                  — |
| **Apple M4 Pro** (Chrome 159.0.8154.110)      | WebdriverIO (`wdio` 9.32, spec-level reuse) |    15,232 ms |     7,985 ms |                       — |              1.00× |

#### Desktop & Mobile — Electron (10 flows), Android Jetpack Compose (6 flows), Linux iOS `x86Sim` (5 flows)

| Target & Suite                               | Runner / Simulator                         |        Median | Notes                                                                       |
| -------------------------------------------- | ------------------------------------------ | ------------: | --------------------------------------------------------------------------- |
| **Electron 35.7** (10 flows, M4 Pro)         | **Spana Electron Direct CDP**              |  **2,217 ms** | **2.50× faster** than WDIO; zero ChromeDriver                               |
| **Electron 35.7** (10 flows, M4 Pro)         | WebdriverIO `@wdio/electron-service`       |      5,537 ms | 10/10 pass                                                                  |
| **Android** (6 Jetpack Compose flows)        | **Spana + `apksim` (zero VM)**             |  **1,309 ms** | Skips 90 s AVD boot; Compose subset (no Play Services/WebView/NDK)          |
| **Android** (6 Jetpack Compose flows)        | **Spana Lean Agent** (warm AVD `sokhem35`) |  **3,313 ms** | **5.07× faster** than WDIO warm (`reuseRunningApp` + `warmAgent`; 6/6)      |
| **Android** (6 Jetpack Compose flows)        | **Spana Lean Agent** (AVD `sokhem35`)      |  **8,566 ms** | **1.96× faster** than WDIO warm; cold agent + per-flow activity reset (6/6) |
| **Android** (6 Jetpack Compose flows)        | **Spana Direct UiAutomator2** (AVD)        | **10,708 ms** | **1.57× faster** than WDIO warm; zero Appium server, per-flow reset (6/6)   |
| **Android** (6 Jetpack Compose flows)        | WebdriverIO + Appium UiAutomator2 (AVD)    |     16,800 ms | Warm median (`noReset: true`); **59.5 s** cold run 1; single shared session |
| **Android** (6 Jetpack Compose flows)        | Argent 0.39 (`argent e2e`, AVD)§           |     63,725 ms | Declarative v3 YAML, 6/6 ×3 (elevated macOS host load)                      |
| **Android** (6 Jetpack Compose flows)        | Maestro 1.40 (`maestro test`, AVD)§        |    109,465 ms | 85.8 s / 133.1 s on 2 passing runs; run 3 failed under host load            |
| **iOS 27.2 on Linux x64** (5 Settings flows) | **Spana + `agent-sim` (`x86Sim`)**         | **21,221 ms** | Zero Mac (subject to Apple EULA); 13 s boot; 5/5 pass                       |

_\*`hydrated` is opt-in via reset hook. †`e2e` pins `playwright-core 1.65.1` (Chromium 159) with no `executablePath` override. ‡Cypress passed 40/40 only with `chromeWebSecurity: false` (39/40 default security on cross-origin iframe `07.2`). §Argent and Maestro AVD runs were recorded under elevated macOS host load (~274)._

<p align="center">
  <img src="./docs/assets/benchmark-cross-platform.svg" alt="Cross-Platform E2E Benchmark — Spana vs Playwright Test vs WebdriverIO" width="100%" />
</p>

### Scale & FTLC `0.5.6` Native Batch API (800 Compiled Flows)

Measured 2026-12-30 using `flowMatrix.batch()` (`800` flows, `14,640` ops, `hydrated`, `800/800` passing; raw JSON in [benchmarks/ftlc-ceiling/results.json](./benchmarks/ftlc-ceiling/results.json)):

<p align="center">
  <img src="./docs/assets/benchmark-scale-ftlc.svg" alt="Scale and FTLC 0.5.6 Native Batch API 800-flow benchmark chart" width="100%" />
</p>

| Host & Browser                                        | Mode                      | Workers / Browsers |        Median | Notes                                             |
| ----------------------------------------------------- | ------------------------- | -----------------: | ------------: | ------------------------------------------------- |
| **Linux x64 Ryzen 7 255** (`blood-browser 0.1.12`)    | `--no-ftlc` (JS fallback) |         `16w / 1b` |      1,339 ms | `1,721 ms` at `8w / 1b`                           |
| **Linux x64 Ryzen 7 255** (`blood-browser 0.1.12`)    | `--ftlc` (`spana-ftlc`)   |         `16w / 1b` |  **1,069 ms** | **1.25×** vs JS (`1,303 ms` / **1.32×** at `8w`)  |
| **Linux x64 Ryzen 7 255** (`blood-browser 0.1.12`)    | `--ftlc` (`spana-ftlc`)   |         `16w / 2b` |  **954.5 ms** | **927 ms best** (`785 ms` runner, **1.40×** JS)   |
| **Linux x64 Ryzen 7 255** (`blood-browser 0.1.12`)    | Raw `cdp-batch` (Rung B)  |         `16w / 2b` | **794.35 ms** | **1,007.1 flows/s** · **18,430.1 states/s**       |
| **Linux x64 Ryzen 7 255** (`blood-browser 0.1.12`)    | Warm `--result-cache`     |         `16w / 1b` |    **199 ms** | **6.22×** vs `1,237 ms` cold seed (`800/800` hit) |
| **Apple M4 Pro** (`chrome-headless-shell 159`, `12c`) | `--no-ftlc` (JS fallback) |         `12w / 1b` |      1,685 ms | `1,380 ms` runner median                          |
| **Apple M4 Pro** (`chrome-headless-shell 159`, `12c`) | `--ftlc` (`spana-ftlc`)   |         `12w / 1b` |  **1,310 ms** | **1.29×** vs JS (`1,389 ms` at `12w / 2b`)        |
| **Apple M4 Pro** (`chrome-headless-shell 159`, `12c`) | Warm `--result-cache`     |         `12w / 1b` |    **150 ms** | **9.05×** vs `1,358 ms` cold seed (`800/800` hit) |

```bash
npx spana install ftlc
bun run benchmarks/ftlc-ceiling/run.ts
```

All web benchmarks below are measured live on Apple M4 Pro (Bun 1.4.5, Headless Chrome) with **full actionability checks enabled** (visibility, enabled, scroll-into-view, hit-test unobstructed, stability). We separate **strict apples-to-apples** runs from **optional speed tiers** and **PR subset filtering** so every number is transparent and reproducible.

### 1. Strict Apples-to-Apples (Fresh Context per Flow, Full Actionability, No Bridge)

Both Playwright and Spana open a **brand-new isolated browser context per flow**, run all flows with zero skipped tests, no app-side bridge script, and full actionability checks:

| Suite & Setup                                            | Workers | Isolation          | Flows | Total (ms) | Speedup vs Playwright |
| -------------------------------------------------------- | ------: | ------------------ | ----: | ---------: | --------------------- |
| **20-flow × 14-step local web app (280 steps)**          |         |                    |       |            |                       |
| Playwright (`storageState`, library mode)                |      1w | fresh context/flow |    20 |     17,710 | baseline (1w)         |
| **Spana Direct CDP (`engine: "cdp"`)**                   |      1w | fresh context/flow |    20 | **11,339** | **1.56× faster**      |
| Playwright (4 parallel workers)                          |      4w | fresh context/flow |    20 |     15,574 | baseline (4w)         |
| **Spana Direct CDP Pool (`engine: "cdp"`)**              |      4w | fresh context/flow |    20 |  **9,341** | **1.67× faster**      |
| **Spana Direct CDP + Video Playback**                    |      4w | fresh ctx + video  |    20 |  **9,725** | **1.60× faster**      |
| **24-flow realistic pilot (4,000-cell DOM + hydration)** |         |                    |       |            |                       |
| Playwright                                               |      4w | fresh context/flow |    24 |     11,910 | baseline (4w)         |
| **Spana Direct CDP (`contextIsolation: "fresh"`)**       |      4w | fresh context/flow |    24 |  **7,800** | **1.53× faster**      |

_(In an independent real-world pilot of 24 full-stack E2E tests — real backend, WebAuthn passkeys, SSE, file uploads, 4 workers — Spana finished at ~0.6× of Playwright's suite wall time.)_

### 2. Optional Speed Tiers & Utilities (Not Directly Comparable to Fresh Context)

When your suite can trade a fresh browser context for an in-context state wipe, use an app bridge, or filter PR diffs:

| Mode / Capability                                           | What changes vs strict fresh-context baseline                                       | Measured result                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| **Spana Direct CDP `contextIsolation: "hot-cache"`**        | Keeps HTTP & V8 bytecode cache warm; wipes cookies, localStorage, IDB, SWs per flow | **6,011 ms** (1w) · **4,057 ms** (4w) · **3,530 ms** on 24-flow pilot |
| **Spana + `spana-bridge`**                                  | Optional in-app WebSocket script (reuses session, injects storage directly)         | **3,100 ms** (1w, 20 flows)                                           |
| **Spana Shared Pool (4w)**                                  | Reuses warm contexts across flows (clears storage & reloads instead of new context) | **2,690 ms** (4w, 20 flows)                                           |
| **PR Subset Filter (`--changed-since` + `pathRuleFilter`)** | Runs only the **5 of 20** flows affected by a PR diff (not a full-suite comparison) | **2,759 ms** (5/20 flows)                                             |
| **Rust Native Visual Regression Diff (1920×1080 PNG)**      | Native Rust FFI vs pure-JS `pixelmatch` (`215.0 ms` → `11.2 ms`)                    | **19.2× faster**                                                      |
| **Verified Replay Cache (`--strict-cache`) vs Live LLM**    | Replays verified deterministic steps (`7,924 ms` → `27 ms`, 0 LLM calls)            | **293.5× faster**                                                     |

<p align="center">
  <img src="./docs/assets/benchmark-20flows.svg" alt="Spana vs Playwright vs WebdriverIO 20-flow benchmark" width="100%" />
</p>

```bash
bun run benchmarks/framework-comparison/benchmark.ts
```

_(Note: WebDriver HTTP rows in the script simulate W3C WebDriver protocol overhead against a local server rather than running the `webdriverio` npm package, and mobile iOS/Android timings require a connected simulator/emulator and are not measured by the web script.)_

### MCP Server Tool Latency & Live Agent Performance

<p align="center">
  <img src="./docs/assets/benchmark-mcp.svg" alt="Spana MCP tool latency and agent benchmark" width="100%" />
</p>

Benchmark Spana's stdio MCP server with **any** local Ollama, OpenAI-compatible, or hosted model:

```bash
bun run benchmarks/mcp-agent-bench/benchmark.ts --model ollama/qwen2.5:1.5b
bun run benchmarks/mcp-agent-bench/benchmark.ts --base-url http://127.0.0.1:8000/v1 --model openai/qwen3.8-27b
```

### High-Scale Matrices, Blood / O-negative & Every-Step Filmstrip

Inspired by agent-maintained interface test suites running hundreds of role/permission/data combinations against local stateful backends:

- **Scale Matrix (`800 flows · 16,240 UI states` in `1,377 ms` median cold CLI / `1,046 ms` best / `687 ms` in-runner):** `flowMatrix()` / `s.matrix()` expands cartesian or 2-wise pairwise combinations with automatic tags and worker-affinity scheduling, running against Spana's built-in **SQLite API emulator** (`createApiEmulator` — CRUD, RBAC, per-worker slots, cached prepared statements, sub-ms snapshot/restore) and **deterministic AI chat emulator** (`createAiChatEmulator` — OpenAI/Anthropic/Vercel AI SSE, tool calls, citations). Paired 3-run medians on 32-core Linux x64 (`hydrated`): step-by-step native `6,486 ms` → step-by-step DOM `3,464 ms` → **compiled `app.batch()` `1,377 ms` (`4.71×` speedup; `581.0 flows/s · 11,793.8 states/s`; `1,164.5 flows/s` in-runner)**; `hot-cache` compiled: `7,169 ms` ([benchmarks/scale-matrix/](./benchmarks/scale-matrix/), demo recording [spana-ceiling-demo.mp4](./benchmarks/scale-matrix/spana-ceiling-demo.mp4)).
- **First-class Blood / O-negative & WASM:** `--platform linux` and `engine: "o-negative"` speak O-negative's JSON-lines TCP protocol v1 (`ONEG_TEST`) with isolated `ONEG_DIR` state, shared headless `Xvfb`, native `reach` scrolling, `doubled` testID detection, and `EyeSeen` frame-phase profiling (`--platform wasm` adds cached module compilation and in-place linear-memory snapshot/restore; `bloodver.wasm` runs **576/576 SemVer flows in `236 ms` = `2,440.7 flows/s`**). See [examples/o-negative/](./examples/o-negative/) and [benchmarks/blood-oneg/](./benchmarks/blood-oneg/).
- **Every-step `--filmstrip`, Raw-RGBA Native Kernels & NVENC Recording:** captures every action/assertion frame (`--filmstrip` / `--step-frames`), deduplicates identical frames via FNV-1a + dHash (`spana_frame_fingerprint` / zero-PNG `spana_fingerprint_rgba`), renders Profound-style dark HUD overlays and click rings (`spana_annotate_rgba` in **0.122 ms** on 1080p vs `25.4 ms` PNG; Blood v0.0.22 `101 KB` cdylib shootout in [blood-vs-rust.json](./benchmarks/scale-matrix/blood-vs-rust.json)), runs zero-PNG raw-RGBA diffs (**0.438 ms** on 1080p vs `36.5 ms` PNG), and streams raw RGBA directly to `ffmpeg` (`h264_nvenc` with `libx264` fallback).

---

## Capability Matrix

| Capability                                                | Web | Local Android / iOS (Direct)         | Electron / Electrobun      | Appium cloud                               |
| --------------------------------------------------------- | --- | ------------------------------------ | -------------------------- | ------------------------------------------ |
| TypeScript `.flow.ts` & Gherkin `.feature` suites         | Yes | Yes                                  | Yes                        | Yes                                        |
| `{ testID }` DOM queries + Shadow DOM / `<iframe>` pierce | Yes | Yes (CDP / WebKit / `spana-bridge`)  | Yes (CDP / `spana-bridge`) | Via WebView context                        |
| Native OS sheets / OAuth (`systemUI(...)`)                | n/a | Yes (direct UiAutomator2 / WDA)      | Via native/bridge          | Yes                                        |
| Storage inject, fast reset, idle & network mock           | Yes | Yes (via `spana-bridge`)             | Yes (CDP / `spana-bridge`) | No                                         |
| Warm daemons / shared browser pool                        | Yes | Yes (`spana daemon` + session reuse) | Yes                        | Cloud-managed                              |
| HTML / JUnit / Allure reports & failure bundles           | Yes | Yes                                  | Yes                        | Yes                                        |
| App install / app reference handling                      | n/a | Yes, via `appPath`                   | Yes, via binary/entry path | Yes, via capabilities and provider helpers |

---

## Writing Flows

### Basic API

```ts
import { flow } from "spana-test";

export default flow(
  "checkout flow",
  {
    tags: ["smoke", "payments"],
    platforms: ["android", "ios"],
    timeout: 60_000,
    defaults: {
      waitForIdleTimeout: 250,
      typingDelay: 20,
    },
  },
  async ({ app, expect }) => {
    await app.tap({ text: "Sign In" });
    await app.inputText("hello@example.com");
    await app.dismissKeyboard();

    await app.scrollUntilVisible({ testID: "order-summary" });
    await app.doubleTap({ testID: "promo-card" });
    await app.longPress({ testID: "options-trigger" });
    await app.scroll("down");

    await expect({ testID: "welcome" }).toBeVisible();
    await expect({ text: "Welcome" }).toBeVisible();
  },
);
```

Use `scrollUntilVisible()` for off-screen targets instead of hand-written scroll loops. Use `dismissKeyboard()` for a platform-aware keyboard close path, and `backUntilVisible()` when you want system back navigation to stop on a known screen. Tap-like actions also prefer the nearest actionable container for nested label-inside-button layouts.

### FlowConfig options

| Option       | Type             | Default        | Description                                  |
| ------------ | ---------------- | -------------- | -------------------------------------------- |
| `tags`       | `string[]`       | -              | Tags for `--tag` filtering                   |
| `platforms`  | `Platform[]`     | all            | Restrict a flow to specific platforms        |
| `timeout`    | `number`         | config default | Flow timeout in ms                           |
| `autoLaunch` | `boolean`        | `true`         | Launch app before the flow starts            |
| `when`       | `WhenCondition`  | -              | Conditionally run by platform or env         |
| `artifacts`  | `ArtifactConfig` | config default | Per-flow artifact overrides                  |
| `defaults`   | `FlowDefaults`   | config default | Per-flow wait / typing / stability overrides |

### Compiled batch flows & zero-LLM fuzzing

```ts
import { flow, flowMatrix } from "spana-test";

export const smoke = flow.batch("create context", { url: "/" }, [
  { op: "expectVisible", selector: { testID: "cm-title" } },
  { op: "tap", selector: { testID: "btn-add-context" } },
  { op: "fill", selector: { testID: "input-ctx-title" }, text: "Spec #1" },
  { op: "tap", selector: { testID: "btn-save-context" } },
  { op: "expectText", selector: { testID: "toast" }, text: "Spec #1", exact: false },
]);

export default flowMatrix.batch(
  "Context Manager",
  {
    axes: { workspace: ["weyland", "tyrell"] as const, role: ["admin", "viewer"] as const },
    affinityBy: "workspace",
  },
  ({ case: c }) => [
    { op: "evaluate", label: "bootCase", expr: `window.__spanaBoot(${JSON.stringify(c)})` },
    { op: "expectVisible", selector: { testID: "cm-title" } },
    { op: "expectText", selector: { testID: "role-badge" }, text: c.role, exact: true },
  ],
);
```

```bash
# Auto-uses native spana-ftlc (0.5.6) when installed; transparent JS fallback via --no-ftlc
npx spana install ftlc
npx spana test --ftlc

# Zero-LLM property fuzzing with automatic ddmin shrink to .flow.ts
npx spana fuzz --url http://127.0.0.1:3000 --steps 200 --export-flow flows/fuzz-repro.flow.ts
```

### BDD parity

Spana can compile `.feature` files into the same runtime as `.flow.ts` files. Keep Gherkin scenarios for high-value readable coverage, and use step definitions for reuse:

```gherkin
Feature: Login
  Scenario: Signed-out user logs in
    Given I am on the login screen
    When I type valid credentials
    Then I should see the home screen
```

---

## CLI Commands

| Command                                         | Description                                              |
| ----------------------------------------------- | -------------------------------------------------------- |
| `spana test [path]`                             | Run test flows (default: `./flows`)                      |
| `spana migrate [--dry-run] [--out <dir>]`       | Convert an existing Playwright Test suite to `.flow.ts`  |
| `spana install [chromium\|blood-browser\|ftlc]` | Install managed Chromium, Blood Browser, or `spana-ftlc` |
| `spana fuzz --url <url> [--spec <file>]`        | Zero-LLM property fuzzing + `ddmin` shrink to `.flow.ts` |
| `spana explore "<charter>"`                     | Autonomous charter-driven bug-bash explorer              |
| `spana mcp [--compact]`                         | Start the model-free stdio MCP server for agents         |
| `spana daemon [status\|stop]`                   | Manage persistent warm Chromium / WDA / UA2 daemons      |
| `spana hierarchy`                               | Dump full element hierarchy as JSON                      |
| `spana selectors`                               | List actionable elements with suggested selectors        |
| `spana validate [path]`                         | Validate flow files without a device connection          |
| `spana validate-config [path]`                  | Validate `spana.config.ts` without running flows         |
| `spana doctor`                                  | Check environment readiness before a run                 |
| `spana test --ui`                               | Run flows, play recordings and inspect Spana traces      |
| `spana studio`                                  | Launch Spana Studio                                      |
| `spana init`                                    | Scaffold a new Spana project                             |
| `spana init-flow <name>`                        | Generate a starter `.flow.ts` file                       |
| `spana devices`                                 | List connected devices across all platforms              |
| `spana version`                                 | Show version                                             |

### test options

```bash
spana test flows/login.flow.ts                   # run a single file
spana test --platform android,ios               # target platforms
spana test --device emulator-5554               # target a specific local device
spana test --tag smoke --grep "log in"          # filter flows
spana test --changed-since origin/main          # run only PR-affected flows via CI filters
spana test --ftlc / --no-ftlc                   # force or bypass native spana-ftlc batch runner
spana test --virtual-clock                      # jump client debounces/toasts during waitForIdle()
spana test --result-cache                       # fail-closed SHA-256 skip for unchanged flows
spana test --processes 2 --max-contexts-per-browser 8  # multi-process scaling on large CI runners
spana test --strict-cache                       # fail on replay cache miss (0 LLM calls in CI)
spana test --reporter html,allure,github        # choose reporters (incl. GitHub PR summary)
spana test --retries 2 --shard 1/3 --bail 5     # CI-friendly execution
spana test --last-failed                        # rerun only previous failures
spana test --watch                              # rerun automatically on changes
spana test --parallel --workers 2               # parallelize across devices
spana test --update-baselines                   # record/refresh screenshot baselines (a missing baseline fails otherwise)
spana test --debug-on-failure                   # open REPL on the first failure
spana test --driver appium --appium-url $BROWSERSTACK_URL --caps ./caps/android.json --platform android
spana test --config ./spana.config.ts           # explicit config path
```

### inspection and debugging

```bash
spana hierarchy --platform android --pretty
spana selectors --platform ios
spana validate-config
spana doctor --platform android,ios
spana init-flow "checkout smoke" --preset smoke --platform web,android
spana studio --no-open
```

---

## Configuration

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
    android: {
      packageName: "com.example.app",
      appPath: "./builds/app.apk",
    },
    ios: {
      bundleId: "com.example.app",
      appPath: "./builds/MyApp.app",
      signing: { teamId: "ABCDE12345" },
    },
  },
  execution: {
    web: {
      browser: "chromium",
      // engine: "auto", // default: Direct CDP for Chromium; "playwright" for Firefox/WebKit;
      //                  // "lightpanda" with cdpUrl
      // warmBrowser: true, // default for local Direct CDP runs (off in CI); stops after 30 min idle
      headless: true,
      waitUntil: "domcontentloaded", // default: "domcontentloaded" on CDP, "load" on Playwright
      navigationTimeout: 30_000, // openLink/launchApp/reload/back/forward/waitForLoadState (default 30000ms, independent of defaults.waitTimeout)
      readyExpression: "Boolean(window.__APP_HYDRATED__)", // optional SSR hydration readiness signal (sets window.__SPANA_APP_READY__)
      warmBrowser: true, // reuse warm headless Chromium across runs
      instantAnimations: true, // collapse CSS transitions to 0.001ms
      blockResources: ["image", "font", "media"], // optional asset blocking
      storageState: "./auth/web-user.json",
      storybook: {
        url: "http://localhost:6006",
      },
    },
    appium: {
      serverUrl: process.env.BROWSERSTACK_URL,
      capabilitiesFile: "./caps/browserstack-android.json",
      reportToProvider: true,
      browserstack: {
        local: { enabled: true },
      },
    },
  },
  platforms: ["web", "android", "ios"],
  flowDir: "./flows",
  reporters: ["console", "json", "html", "allure"],
  defaults: {
    waitTimeout: 5000,
    pollInterval: 200,
    settleTimeout: 300,
    retries: 2,
    waitForIdleTimeout: 250,
    typingDelay: 20,
    initialPollInterval: 50,
    hierarchyCacheTtl: 100,
    retryDelay: 0,
    // failFastWhenIdle: false, // ends element waits early once document.readyState === "complete" and nothing happened for idleQuietMs: no DOM mutation, animation or network activity (Direct CDP also waits while an EventSource/WebSocket is open). UI shown by a timer later than idleQuietMs is not waited for.
    // idleQuietMs: 250,
    // idleStreams: "busy", // or "quiet-after-message": an open EventSource/WebSocket counts as quiet once it delivered a message and then stayed silent for idleQuietMs, so UI that a later push brings fails early
  },
  launchOptions: {
    clearState: false,
  },
  artifacts: {
    outputDir: ".spana/artifacts",
    captureOnFailure: true,
    captureOnSuccess: false,
    captureSteps: false,
    screenshot: true,
    uiHierarchy: true,
  },
  hooks: {
    beforeAll: async ({ app }) => {
      /* setup */
    },
    beforeEach: async ({ app }) => {
      /* reset state */
    },
    afterEach: async ({ app, result }) => {
      /* teardown */
    },
    afterAll: async ({ app, summary }) => {
      /* cleanup */
    },
  },
});
```

`appPath` lets Spana install the app automatically for local Android and iOS runs. `execution.appium.browserstack` and `execution.appium.saucelabs` can also manage uploaded app references plus BrowserStack Local / Sauce Connect lifecycles for cloud runs.

### Browser runtime helpers (web)

```ts
import { flow } from "spana-test";

export default flow("web dashboard", async ({ app, platform }) => {
  if (platform !== "web") return;

  await app.loadAuthState("./auth/web-user.json");
  await app.mockNetwork("**/api/dashboard", {
    json: { widgets: ["revenue", "alerts"] },
  });
  await app.blockNetwork("**/analytics/**");
  await app.setNetworkConditions({ offline: false, latencyMs: 120 });
  await app.evaluate(() => console.info("dashboard hydrated"));
  console.log(await app.getConsoleLogs());
  console.log(await app.getJSErrors());
  await app.saveCookies("./tmp/cookies.json");
});
```

Network mocks also work in debuggable Android WebViews and in Android/iOS WebViews using `spana-bridge`. They do not intercept traffic from native HTTP clients. Auth-state helpers are for browser runs. When artifact capture is enabled, web failures also include captured console logs and JavaScript errors in `spana-output/` and the HTML report.

### Playwright-style element helpers (web, 0.27)

```ts
import { byCss, byRole } from "spana-test";

// uploadFile takes the input, its <label>, a wrapper holding it, or a button that opens it
// (the file chooser it opens is filled) — like Playwright's setInputFiles + "filechooser".
await app.uploadFile(byRole("button", { name: "Upload document" }), "./fixtures/receipt.pdf");

// getByRole state options
await app.tap(byRole("checkbox", { name: "Terms", checked: false }));
await expect(byRole("tab", { name: "Billing", selected: true })).toBeVisible();
await app.count(byRole("button", { expanded: true, disabled: false }));

// page.$eval / page.$$eval (locator.evaluate / evaluateAll): JSON-serializable arg and result
const id = await app.$eval(byCss("li.row"), (el, suffix) => el.id + suffix, "-x");
const texts = await app.$$eval(byCss("li.row"), (els) => els.map((e) => e.textContent));

// URL predicates
await app.waitForURL((url) => url.searchParams.get("step") === "2");
await expect.toHaveURL((url) => url.pathname.startsWith("/settings"));
```

### Storybook component flows (web)

```ts
import { defineConfig, flow } from "spana-test";

// spana.config.ts
export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
  },
  execution: {
    web: {
      storybook: { url: "http://localhost:6006" },
    },
  },
});

// flows/button.flow.ts
export default flow("primary button story", async ({ app, expect, platform }) => {
  if (platform !== "web") return;

  await app.openStory("components-button--primary", {
    args: { disabled: false, size: "lg" },
    globals: { theme: "dark" },
  });

  await expect({ text: "Continue" }).toBeVisible();
});
```

`app.openStory()` opens Storybook's isolated `iframe.html` entry inside Spana's existing browser runtime. That makes Storybook a good component surface for Spana web flows, screenshots, and accessibility checks. `execution.web.storybook.url` is optional; when omitted, `openStory()` falls back to `apps.web.url`. `args` and `globals` support simple scalar values (`string`, `number`, `boolean`, `null`).

### Hybrid / WebView & `spana-bridge` helpers

The bridge is loopback-only and requires both peers to authenticate. See the
[test-build setup guide](https://spana.antonwester.se/getting-started/fastest-path/)
for how to pass the session token to Electron, Electrobun, or Capacitor.

With Spana's dual-channel resolver, you rarely need manual `switchToWebView()` calls. `{ testID }` queries resolve inside WebViews (including Shadow DOM and same-origin `<iframe>`s) over `spana-bridge`, Android CDP, iOS WebKit Inspector, or Apple `webinspectord`, while `systemUI(...)` targets native sheets like `SFSafariViewController`, Chrome Custom Tabs, or OS permission prompts:

```ts
import { flow, systemUI } from "spana-test";

export default flow("SSO sign-in across WebView and native sheet", async ({ app, expect }) => {
  await app.tap({ testID: "sign-in" }); // DOM lookup -> real native touch
  await app.tap(systemUI({ text: "Continue" })); // SFSafariViewController / Chrome Custom Tabs
  await expect({ testID: "profile-id" }).toBeVisible(); // ~1 ms DOM check, 0 native dumps
});
```

Legacy explicit context APIs (`getContexts()`, `switchToWebView()`, `switchToNativeApp()`) remain supported on direct Android/iOS drivers and Appium mode.

---

## Selectors

| Selector             | Example                           | Notes                                                                                                 |
| -------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `testID`             | `{ testID: "login-btn" }`         | Preferred - maps to `accessibilityIdentifier` (iOS), `resource-id` (Android), and `data-testid` (web) |
| `text`               | `{ text: "Sign In" }`             | Visible label text, partial match supported                                                           |
| `accessibilityLabel` | `{ accessibilityLabel: "Close" }` | OS accessibility label                                                                                |
| `point`              | `{ point: { x: 100, y: 200 } }`   | Absolute coordinate tap, use as a last resort                                                         |

Selectors can be combined. When multiple fields are set, all must match.

### Relative selectors

For actions that accept an extended selector, you can locate an element relative to another one:

```ts
await app.tap({
  selector: { testID: "confirm-button" },
  below: { text: "Delete account" },
});
```

Supported relations: `below`, `above`, `leftOf`, `rightOf`, and `childOf`.

---

## Tooling and Debugging

Spana ships a few built-in workflows that are easy to miss from the minimal quick start:

- `spana validate-config` catches config issues before a suite starts
- `spana init` scaffolds a starter project
- `spana devices` lists local execution targets
- `spana studio` launches a browser UI for inspection and test runs
- `spana test --ui` opens the runner directly. Use the play button next to a flow,
  select several flows or run all. The search box filters the list, preserving
  the checked selection. Expand a result to inspect it. Use **Re-run Failed**
  to run the failing flows again.
- **Video & trace** records single tests and failed reruns locally by default.
  Choose **All runs** to include suites. Use web Chromium with the CDP engine and
  ffmpeg on PATH for MP4. Selecting an action seeks to its estimated start.
  Step frames, network events, console messages, errors and DOM data are shown
  when captured. **Open trace** reads a Spana `trace.json` in the browser,
  including embedded frames. Video files stay separate. Playwright ZIP traces
  are unsupported.
- Recording adds overhead. Turn it off for fast feedback. The ordinary CLI
  keeps its configured artifact policy. Studio stores recordings under the
  configured artifact directory in a separate folder per run. Delete old runs
  when finished. Recordings and traces may include private page content.
- `--debug-on-failure` drops into an interactive REPL with bound `app` and driver context
- `--device`, `--shard`, and `--bail` help with targeted local runs and CI fan-out

---

## Agent Integration & MCP Server

Machine-readable docs and agent skills:

- **Concise LLM index:** [`https://spana.antonwester.se/llms.txt`](https://spana.antonwester.se/llms.txt)
- **Full single-file docs:** [`https://spana.antonwester.se/llms-full.txt`](https://spana.antonwester.se/llms-full.txt)
- **Agent skill (bundled in npm):** [`./.agents/skills/spana-testing/SKILL.md`](./.agents/skills/spana-testing/SKILL.md) (mirrored in `node_modules/spana-test/.agents/skills/spana-testing/SKILL.md`)

Run `spana mcp --compact` to expose one tool, `spana_step`. Pass a platform on the first call, then send actions and the last screen revision. Spana returns changed rows when that saves space. Use `observe: "full"` to refresh the screen or `stop: true` to export the verified flow.

- **`spana mcp`** starts a model-free stdio MCP server (`spana_session_start`, `spana_observe`, `spana_tap`, `spana_input_text`, `spana_assert_visible`, `spana_diagnostics`, `spana_screenshot`, `spana_export_flow`, etc.) that works with Claude Code, Codex, Cursor, and Antigravity across all 5 targets
- **CI Filters (`--changed-since <ref>`):** plug in `decisionFilter` with `createLogprobDecisionJudge()` (1-token calibrated logprobs with shared git-diff KV-cache prefix for OpenJev / JevK5 / Decider / Typesafe AI Jev) or `createOllamaDecisionJudge()`, plus deterministic `pathRuleFilter`
- **Verified Replay Cache (`.spana/cache/`):** `ReplaySession` records actions only after real assertions pass and replays them deterministically with `--strict-cache` (0 LLM calls in CI)
- **Structured CLI JSON:** `spana selectors`, `spana hierarchy`, `spana doctor`, and `spana validate` emit versioned JSON envelopes

```ts
// spana.config.ts — PR-aware CI test filtering with a 1-token logprob decision model
import { defineConfig, decisionFilter, createLogprobDecisionJudge } from "spana-test";

export default defineConfig({
  filters: [
    decisionFilter({
      alwaysRunTags: ["smoke"],
      judge: createLogprobDecisionJudge({
        provider: "openai",
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "typesafe-ai/jev",
      }),
    }),
  ],
});
```

```bash
# Run only affected flows on a PR (fail-open on config/lockfile/large diffs)
spana test --changed-since origin/main --parallel --workers 4 --reporter console,github

# Start the stdio MCP server for an AI coding agent
spana mcp
```

---

## Cloud Testing

Spana supports running the same TypeScript flows on cloud device farms via Appium mode.

```bash
# BrowserStack
spana test --driver appium --appium-url $BROWSERSTACK_URL --caps ./caps/browserstack-android.json --platform android

# Sauce Labs
spana test --driver appium --appium-url $SAUCE_URL --caps ./caps/saucelabs-android.json --platform android
```

Or configure it in `spana.config.ts`:

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  execution: {
    mode: "appium",
    appium: {
      serverUrl: process.env.BROWSERSTACK_URL,
      capabilitiesFile: "./caps/browserstack-android.json",
      reportToProvider: true,
      browserstack: {
        local: { enabled: true },
      },
    },
  },
  apps: {
    android: {
      packageName: "com.example.myapp",
      appPath: "./builds/app.apk",
    },
  },
});
```

Spana ships first-class helper services for **BrowserStack** and **Sauce Labs**:

- managed app upload and app reference resolution
- BrowserStack Local lifecycle management
- Sauce Connect lifecycle management
- provider result reporting

Generic Appium hubs still work even without provider-specific helpers.

Guides:

- [BrowserStack setup](https://github.com/wezter96/spana/blob/main/docs/cloud/browserstack.md)
- [Sauce Labs setup](https://github.com/wezter96/spana/blob/main/docs/cloud/saucelabs.md)
- [Example capabilities](https://github.com/wezter96/spana/tree/main/examples/caps)

---

## Example Reports

Real reports generated from the framework-app test suite are checked into
[`docs/examples/reports/`](./docs/examples/reports). They're regenerated from
an actual `spana test` run against the demo app and kept up to date with each
release. Use them as reference for wiring spana into CI or integrating with
existing reporting pipelines.

| File                                                                                                               | Reporter                | What it shows                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`framework-app-single-flow.json`](./docs/examples/reports/framework-app-single-flow.json)                         | `json` (pretty-printed) | A single flow's full structured output — steps, selectors, timings, and attachments. Start here if you want to understand the JSON schema.                                         |
| [`framework-app-web.ndjson`](./docs/examples/reports/framework-app-web.ndjson)                                     | `json` (streaming)      | Full suite in newline-delimited JSON — one event per line. This is what `--reporter json` emits to stdout, suitable for piping into CI dashboards.                                 |
| [`framework-app.junit.xml`](./docs/examples/reports/framework-app.junit.xml)                                       | `junit`                 | Standard JUnit XML. Drop straight into GitHub Actions, GitLab CI, Jenkins, or anything else that speaks JUnit.                                                                     |
| [E2E HTML report](https://htmlpreview.github.io/?https://github.com/wezter96/spana/blob/main/docs/e2e-report.html) | `html`                  | Full self-contained HTML report with embedded screenshots, hierarchy dumps, and step-by-step timelines. Hosted via htmlpreview.github.io so you can click through without cloning. |

Generate your own by passing `--reporter` to `spana test`:

```bash
# Streaming JSON events to stdout
spana test --platform web --reporter json > run.ndjson

# JUnit XML (writes spana-output/junit-report.xml)
spana test --platform android --reporter junit

# HTML (writes spana-output/report.html)
spana test --reporter html

# Multiple reporters at once
spana test --reporter console,junit,html
```

Reporters can also be pinned in `spana.config.ts` via the `reporters` array.

---

## Architecture

<p align="center">
  <img src="./docs/assets/spana-mechanism.webp" width="460" alt="Exploded view of Spana’s dual-channel engine with a brushed aluminium deck and a signal-red core" />
</p>

Spana separates **selector resolution** from **input dispatch** across a layered TypeScript core (`CLI -> TestRunner -> PlatformOrchestrator -> SmartLayer -> Dual-Channel Resolver -> RawDriver`):

- **Fast DOM Lane (~1 ms):** `{ testID }` queries pierce Shadow DOM and same-origin `<iframe>`s through `PlaywrightDomChannel`, `spana-bridge`, Android CDP, Lightpanda CDP, iOS WebKit Inspector, or Apple `webinspectord`, paired with `MutationObserver` reactive waits.
- **Native & System UI Lane:** Real OS touches and out-of-process system sheets (`systemUI()`) go straight to persistent warm UiAutomator2 / WebDriverAgent daemons (or Appium cloud hubs like BrowserStack / Sauce Labs) — with zero Appium required locally.

See [ARCHITECTURE.md](https://github.com/wezter96/spana/blob/main/ARCHITECTURE.md) for details.

---

## Platforms

<p align="center">
  <img src="./docs/assets/architecture-dual-channel.svg" alt="Spana routes a single flow through DOM and native channels to web, Android, iOS, Electron and Electrobun targets" width="100%" />
</p>

| Platform             | Driver / DOM Channel                                                                                                           | Companion binary                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Web / RN Web         | Direct CDP (default for Chromium), Firefox WebDriver BiDi, Safari WebDriver, Blood Browser, Obscura, Lightpanda, or Playwright | Headless Chromium (`spana install`), Blood Browser, Obscura, or PW |
| Android              | Spana Lean Agent (`app_process`, default), Direct UiAutomator2, or zero-VM `apksim` + Android CDP / `spana-bridge`             | Bundled `spana-android-agent.jar` & UiAutomator2 APK (zero Appium) |
| iOS Simulator        | Direct WDA + `spana-ios-hid` (macOS) or `agent-sim` (`x86Sim` on Linux CI) + WebKit Inspector / `spana-bridge`                 | Bundled unsigned WDA XCTest bundle; optional `simslim`             |
| iOS Device           | Direct WDA + `iproxy` + WebKit / `spana-bridge`                                                                                | Re-signed with `codesign`; requires `iproxy`                       |
| macOS (native)       | Persistent Swift AX/CGEvent daemon (`engine: "auto" \| "native"`), JXA, `computer-use`, Appium Mac2, or `o-negative`           | Bundled `SpanaMacDaemon.swift` + optional `spana-bridge`           |
| Windows (native)     | Persistent PowerShell UI Automation daemon (`engine: "auto" \| "daemon"`), per-call UIA, or WinAppDriver (`.exe` / UWP / MSIX) | PowerShell UIA / WinAppDriver + optional `spana-bridge`            |
| Linux (native)       | O-negative / Blood apps (`engine: "o-negative"`, `ONEG_TEST` v1) with shared headless `Xvfb` (generic AT-SPI not yet added)    | `Xvfb` + target binary + optional `spana-bridge`                   |
| Electron             | Direct Electron CDP (`--remote-debugging-port`) + `spana-bridge`                                                               | App binary / entry point (zero ChromeDriver)                       |
| Electrobun           | CEF / WebView2 CDP / WebKit Inspector + `spana-bridge`                                                                         | App binary / entry point                                           |
| WebAssembly (`wasm`) | Cached `in-process` with linear-memory snapshots (`snapshotMemory: true`), `wasi`, or `wasmtime`                               | Compiled `.wasm` module                                            |
| TV & HarmonyOS       | `android-tv` (`agent` / `uiautomator2`), `tvos` (`wda` / `simctl`), `harmonyos`                                                | Device / simulator + optional `spana-bridge`                       |
| Appium cloud         | Direct W3C Appium client (no WebdriverIO required)                                                                             | BrowserStack, Sauce Labs, or another W3C-compatible grid           |

---

## Releasing

Releases are gated on a client canary: the packed candidate runs a fixed subset of real-world
production suites and only a signed passing result for the exact sources lets `bun run release:tag`
and `release.yml` tag and publish. See [RELEASING.md](RELEASING.md).

## Roadmap

Next, in rough order. All open items and what has shipped: [ROADMAP.md](ROADMAP.md).

- **Faster visual diffs on Apple silicon:** send frames to Metal without temporary files.
- **Faster `fresh` isolation** with 4 or more workers.
- **Virtual clock everywhere:** in contexts from `app.newContext()`, and next to network waits.
- **`spana migrate`:** convert custom fixtures, downloads and popups.
- **Proof on real systems:** `spana explore` on physical devices, and smoke suites on device clouds.

## License

Apache-2.0
