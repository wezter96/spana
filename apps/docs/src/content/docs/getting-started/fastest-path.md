---
title: Optimize your E2E suite
description: A practical, step-by-step playbook to make any team's web, mobile, or desktop E2E suite 3–10× faster with Spana — ordered by real-world payoff.
---

Most E2E suites do not spend their time rendering pages or running assertions. In real suites we
profiled, **50–70% of wall time was dead waiting** (fixed `sleep()` calls, UI sign-ins repeated on
every test, client-side debounces/toasts, or under-utilized CI cores).

Follow the five steps below **in order** — each step gives an immediate, measurable drop before you
touch advanced knobs.

## 5-step team optimization playbook

| Step                             | What to do                                                                                                                                                                                                                            | Command / Config                                                                        | Typical payoff                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------- |
| **1. Measure**                   | Run your suite once and read the **time-sink report** printed at the end (lists exact `file:line` of sleeps, timed-out waits, and slow evaluates).                                                                                    | `npx spana test --reporter console,time-sinks:sinks.json`                               | Finds 50–70% of wasted wait time in 1 run   |
| **2. Kill dead waits**           | Replace `sleep()` with `expect()`, turn on `instantAnimations`, skip client debounces/toasts with `--virtual-clock`, and reuse auth via `storageState`.                                                                               | `npx spana test --virtual-clock` + `instantAnimations: true` + `storageState`           | **2–4× faster** per flow, zero flakes       |
| **3. Scale across cores**        | Keep Direct CDP's default `"hot-cache"` isolation, raise `--workers` (or `--processes` for >8 workers), tune `--max-contexts-per-browser`, and pass `--bail` in CI.                                                                   | `npx spana test --workers 8 --processes 2 --bail 1`                                     | **2–6× faster** wall time on multi-core CI  |
| **4. Run only what changed**     | Filter PRs fail-open with `--changed-since origin/main` + `filters`, balance CI shards with `--timings`, and cache unchanged replays with `--result-cache`.                                                                           | `npx spana test --changed-since origin/main --shard 1/4 --timings ci.json`              | **5–20× less CI compute** on typical PRs    |
| **5. Accelerate mobile & scale** | Android: fast `--activity-clear-task` resets (default, **8.57 s** cold), warm mode (`reuseRunningApp` + `warmAgent`, **3.31 s**), or zero-VM `apksim` (**1.31 s**). High-scale web: `flowMatrix()` + `app.batch()` + `blood-browser`. | `apps.android: { reuseRunningApp: true, warmAgent: true }` or `engine: "blood-browser"` | **1.6–12.8× faster** than Appium / Chromium |

:::tip[Coming from Playwright?]
Convert your suite in minutes with `npx spana migrate --dry-run --out spana`, verify parity first
on `"fresh"` isolation, and then walk through Steps 1–4 above. See the
[Migrating from Playwright](/guides/migrating-from-playwright/) guide.
:::

---

## Copy-paste fast configs by team type

### 1. Standard web SaaS team (safe, zero app changes)

Best starting point for React, Next.js, Vue, Svelte, or Angular apps. Keeps full per-flow state
isolation (`"hot-cache"` wipes cookies, storage, IDB, service workers, and permissions while keeping
HTTP and V8 bytecode caches warm):

```ts title="spana.config.ts"
import { defineConfig } from "spana-test";

export default defineConfig({
  platforms: ["web"],
  apps: { web: { url: "http://127.0.0.1:3000" } },
  defaults: {
    instantAnimations: true, // ~6% faster with zero behavior change unless testing motion
    failFastWhenIdle: true, // fail bad selectors in ~1 s instead of waiting the full timeout
    virtualClock: true, // app.waitForIdle() skips client debounces & toasts (<= 5 s)
  },
  execution: {
    web: {
      engine: "auto", // Direct CDP on Chromium (zero Playwright pipe)
      contextIsolation: "hot-cache", // isolated state + warm HTTP/V8 cache
      warmBrowser: !process.env.CI, // instant local reruns
      storageState: "./auth/user.json", // skip UI sign-in on every flow
    },
  },
});
```

### 2. Large monorepo / CI-heavy team (PR filtering + balanced sharding)

Combines deterministic path rules, longest-first shard balancing, and multi-process scaling:

```ts title="spana.config.ts"
import { defineConfig, pathRuleFilter } from "spana-test";

export default defineConfig({
  platforms: ["web"],
  apps: { web: { url: "http://127.0.0.1:3000" } },
  defaults: {
    retries: process.env.CI ? 1 : 0,
    virtualClock: true,
  },
  execution: {
    web: {
      instantAnimations: true,
      contextIsolation: "hot-cache",
      maxContextsPerBrowser: 8, // tune per-browser memory vs parallelism on large runners
    },
  },
  filters: [
    pathRuleFilter({
      alwaysRunTags: ["smoke"],
      rules: [
        {
          matchFlow: { tag: "billing" },
          watchPaths: ["packages/billing/", "apps/web/src/billing/"],
        },
        { matchFlow: { tag: "auth" }, watchPaths: ["packages/auth/", "apps/web/src/login/"] },
      ],
    }),
  ],
});
```

```bash
# On PRs: run only affected flows across 4 balanced shards and stop early on failure
npx spana test --platform web --workers 8 --processes 2 --bail 3 \
  --changed-since origin/main \
  --shard 1/4 --timings ci-timings.json \
  --reporter console,junit,github
```

### 3. Mobile & hybrid team (Android + iOS without Appium)

```ts title="spana.config.ts"
import { defineConfig } from "spana-test";

export default defineConfig({
  defaults: {
    disableAnimations: true, // Web instantAnimations + Android animation_scale=0 + iOS ReduceMotion
  },
  apps: {
    android: {
      bundleId: "com.example.app",
      engine: "auto", // Spana Lean Agent (8.57 s cold per-flow; 3.31 s warm vs 16.8 s WDIO warm)
      screenshotFormat: "jpeg", // ~70 ms vs ~410 ms PNG
      reuseRunningApp: true, // optional: match WDIO warm session speed (5.07× faster than WDIO)
      warmAgent: true,
    },
    ios: {
      bundleId: "com.example.app",
      engine: "auto", // spana-ios-hid on macOS (38 ms taps), agent-sim on Linux CI
      reduceMotion: true,
    },
  },
});
```

---

## Choosing a run mode (fastest first)

```mermaid
flowchart TD
    S["Run E2E suite"] --> Q1{"Only changed flows?"}
    Q1 -- "yes" --> R1["--changed-since + filters / --result-cache"]
    Q1 -- "no" --> Q2{"100+ static web matrix?"}
    Q2 -- "yes" --> R2["flowMatrix.batch() + spana install ftlc"]
    Q2 -- "no" --> Q3{"Target platform?"}
    Q3 -- "Web" --> R3["Direct CDP hot-cache + --virtual-clock"]
    Q3 -- "Hybrid / Desktop" --> R4["spana-bridge (loopback auth)"]
    Q3 -- "Android / iOS" --> R5["Lean Agent / apksim / spana-ios-hid / agent-sim"]
```

Use the first option that fits your suite. Fall back to the next row only when the "Does not apply
when" column matches you.

| #   | Use this                                                 | How                                                                                                                                                                                                                                                                                                                                                                                                   | Does not apply when                                                                                                                    |
| --- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `spana test` with `.flow.ts` or Gherkin `.feature` files | `npx spana test`                                                                                                                                                                                                                                                                                                                                                                                      | Your team needs [Varar](/writing-tests/varar/) Markdown specs. They run in Vitest, so options 2–6 do not apply.                        |
| 2   | Only the flows a change can affect                       | Local: `spana test --changed` or `--last-failed`. CI: `--changed-since origin/main` **and** a `filters` list                                                                                                                                                                                                                                                                                          | No `filters` in `spana.config.ts`: then `--changed-since` runs every flow. A config or lockfile change runs every flow.                |
| 3   | Web: Direct CDP with `hot-cache` isolation (default)     | `spana test --platform web --workers 4` (or let headless local runs auto-pick half your logical CPUs). Wipes cookies, storage, IDB, service workers, and permissions per flow while keeping HTTP & V8 caches warm.                                                                                                                                                                                    | You need cold HTTP/V8 cache starts per flow (use #3b) or `engine: "lightpanda"` (one worker only).                                     |
| 3b  | Web: strict cold context per flow (`fresh`)              | `execution.web: { engine: "auto", freshContextPerFlow: true, contextIsolation: "fresh" }`. Defaults to `maxContextsPerBrowser: 2` so parallel workers open fresh contexts across multiple browsers concurrently.                                                                                                                                                                                      | You need `wsEndpoint`, a browser `channel`, or a non-Chromium browser (`"auto"` then uses BiDi / WebDriver / Playwright).              |
| 4   | Hybrid, Electron or Electrobun: `spana-bridge`           | Set `execution.bridge.enabled: true` and configure the authenticated bridge in the app's test build (see below).                                                                                                                                                                                                                                                                                      | You cannot change the app. Pure native React Native screens (no WebView DOM). Multi-worker web runs (use #3).                          |
| 5   | Skip UI sign-in                                          | Web: `execution.web.storageState: "./auth/user.json"`                                                                                                                                                                                                                                                                                                                                                 | Not web. On mobile and desktop, use the bridge (#4) or a seeded test database to inject sign-in state.                                 |
| 6   | Keep drivers warm between runs                           | Web: `execution.web.warmBrowser: true` (Chromium only). Mobile: `execution.warmDaemons.enabled: true` (6 ms warm Android agent reconnect)                                                                                                                                                                                                                                                             | Not Chromium (`cdpUrl` / `wsEndpoint` / `cdpPipe: true` disables warm reuse).                                                          |
| 7   | Fast mobile simulators & emulators (99% of runs)         | Android: `apps.android.engine: "auto"` (Lean Agent with fast `--activity-clear-task` resets: **8.57 s** cold / **3.31 s** warm with `reuseRunningApp: true, warmAgent: true`, or **1.31 s** zero-VM `apksim`). iOS macOS: `spana-ios-hid` (38 ms taps). iOS Linux CI: `agent-sim` ([guide](/guides/linux-mobile-ci/)).                                                                                | You need a real physical phone for hardware-specific checks (1% gate).                                                                 |
| 8   | Physical devices or device cloud (1% gate)               | USB: `spana test --platform android,ios` (direct Lean Agent / Direct UiAutomator2 / WDA). Cloud: `--driver appium --appium-url <url>`, or [BrowserStack / Sauce Labs](/guides/cloud-providers/)                                                                                                                                                                                                       | —                                                                                                                                      |
| 9   | High-scale combinatorial suites (100s–1,000s of flows)   | `flowMatrix.batch()` (or `flow.batch()`) with `affinityBy`, automatic native **`spana-ftlc`** handoff (`spana install ftlc`, **927 ms** best cold CLI for 800 flows on Blood Browser `0.1.12`, **1,310 ms** median on M4 Pro Chromium), `contextIsolation: "hydrated"`, `--result-cache` (**150–199 ms** warm hit), and built-in SQLite/AI emulators ([guide](/guides/scale-matrices-and-emulators/)) | You need strict cold-browser isolation (`"fresh"`), full Chrome-only pixel parity, or non-batchable dynamic JS closures on every step. |
| 10  | Blood / O-negative & Blood WASM apps                     | `--platform linux` (`engine: "o-negative"`, `warmApp: true`, shared `Xvfb`, `reuseRunningApp: true`, coalesced `app.batch()`) or `--platform wasm` (`snapshotMemory: true`) ([guide](/guides/blood-and-onegative/))                                                                                                                                                                                   | You are targeting standard web or OS-accessibility-only binaries.                                                                      |
| 11  | Sub-second web smoke checks (zero Chromium)              | `execution.web.engine: "blood-browser"` (`spana install blood-browser`, ~26 MB binary, 91% less RAM than Chromium) or `engine: "obscura"` (`spana install obscura`)                                                                                                                                                                                                                                   | You test audio/video, Chrome-specific rendering parity, or sites with bot protection.                                                  |
| 12  | Zero-wait unchanged replays                              | `spana test --result-cache` (fail-closed SHA-256 content-addressed cache; skips browser launch on 100% hit)                                                                                                                                                                                                                                                                                           | You want to re-verify live backend flakiness or pass `--update-baselines`.                                                             |

### Securing `spana-bridge`

The bridge listens on loopback only (`127.0.0.1` by default, or `::1`) and both sides
authenticate before RPCs can run. Launch Electron with `initElectronSpanaBridge()`
in its test preload; Spana passes the URL and a fresh token in `SPANA_BRIDGE_URL`
and `SPANA_BRIDGE_TOKEN`. For other test shells that read the launch environment,
pass those values to `initSpanaBridge({ url, token })` (or the Capacitor wrapper).

If the app is prebuilt or launched separately and cannot read that environment,
generate a fresh token (32 random bytes encoded as lowercase hex), set
`SPANA_BRIDGE_TOKEN` in the runner's environment, and pass the same token to the
app through its private test configuration. On Android use the runner's ADB port
forwarding rather than exposing the listener on the network. The app needs
Web Crypto in a secure context (for example, a loopback page). Update runner and
app together, and do not commit or include the token in a production build.

Measured on the 40-flow cross-platform benchmark (Linux x64, 4 workers, Chrome 147): Spana Direct
CDP **`hot-cache` 1,065 ms** (2.20× Playwright), **`fresh` 2,110 ms** (1.11× Playwright),
**`hydrated`\* 933 ms** (2.51× Playwright) vs Playwright Test 2,340 ms and WebdriverIO 4,126 ms.
See the [comparison page](/compare/) and [benchmark reproducibility guide](https://github.com/wezter96/spana/blob/main/benchmarks/enterprise-repro/README.md)
for every host, mode, and raw run.

---

## Tuning options reference

These options make each flow faster. Each one is safe to turn on unless your tests check the thing
it turns off.

| Option / Flag                                                  | What it does                                                                                                                                                                                                                                    | Leave it off when                                          |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `execution.web.instantAnimations: true`                        | Sets CSS transitions and animations to almost zero time. The single turn-off option that helped most on real suites (~6% faster per test).                                                                                                      | You test animations.                                       |
| `--virtual-clock` / `defaults.virtualClock: true`              | Installs a page-side virtual clock so `app.waitForIdle()` jumps client debounces & toasts (up to 5 s) while keeping Spana's own waits on real time ([guide](/guides/virtual-clock/)).                                                           | Flows assert exact wall-clock timing against a remote API. |
| `execution.web.contextIsolation`                               | `"hot-cache"` (default on Direct CDP) wipes cookies/storage/OPFS/IDB/permissions/geolocation/WebAuthn/flow hooks across visited, iframe, and fetch origins while keeping HTTP & V8 caches warm; `"fresh"` creates a brand-new context per flow. | You need strict per-flow cache cold-starts (`"fresh"`).    |
| `--max-contexts-per-browser <n>` / `maxContextsPerBrowser`     | Max worker contexts sharing one browser process under parallel runs (default `16` on Direct CDP `hot-cache`, `2` on `fresh`, `8` on `blood-browser`, `2` on `playwright`). Lower it if heavy SPA tabs contend on one renderer/CPU thread.       | —                                                          |
| `--processes <n>` + `--bail [n]`                               | Splits workers across `n` OS processes on large CI boxes (auto-enabled above 8 workers) with run-wide cross-process `--bail` and clean browser teardown on exit/`SIGINT`/`SIGTERM`.                                                             | Small suites (`<= 8` workers).                             |
| `execution.web.blockResources: ["image", "font", "media"]`     | Stops image, font and media downloads in Chromium's network stack. Helps when large uncached media dominates page load; with `"hot-cache"` assets mostly hit HTTP cache anyway.                                                                 | Your flows check images, fonts, media or visual snapshots. |
| `execution.web.waitUntil: "domcontentloaded"`                  | Continues as soon as HTML is parsed, not after every subresource loads (already the default in Direct CDP; Playwright defaults to `"load"`).                                                                                                    | Your app needs all assets before it can respond.           |
| `execution.web.readyExpression`                                | Injects `window.__SPANA_APP_READY__` from a config expression (no app code changes required) so actions and `failFastWhenIdle` wait for hydration/readiness.                                                                                    | Your app already sets `window.__SPANA_APP_READY__`.        |
| `defaults.failFastWhenIdle: true`                              | Fails a web element wait early when the page is idle and loaded, instead of waiting the full timeout.                                                                                                                                           | Elements appear late without network or DOM activity.      |
| `defaults.tapMode: "dom"`                                      | Taps found in the DOM use a synthetic click instead of a real native touch.                                                                                                                                                                     | You need real touch events (gestures, native sheets).      |
| `defaults.actionStableFrames`                                  | Consecutive animation frames an element's rect must stay still before clicking (default `2`; set `0` for static UIs).                                                                                                                           | Elements slide/animate into place before clicks.           |
| `defaults.fillVerifyMs`                                        | Post-fill remount verification delay in ms (default `12`; set `0` for synchronous verify on static forms).                                                                                                                                      | Controlled inputs remount right after input events.        |
| `--timings <path>` / `--write-timings <path>`                  | Feeds portable per-flow durations into longest-first balanced `--shard i/N` across CI runners (accepts a JSON file or directory of shard files). Pass the same file to every shard.                                                             | Single-machine runs without `--shard`.                     |
| Programmatic `runTestCommand()` / `runTestCommandWithResult()` | `import { runTestCommand, runTestCommandWithResult } from "spana-test"` runs flows in-process (and safely spawns Spana's CLI when `processes > 1`).                                                                                             | —                                                          |

What these options gave on a real suite (a 424-flow, 7-app suite on 16-core CI runners, 8 shards
× 4 workers, compared one option at a time): `instantAnimations` made each test 6% faster.
`failFastWhenIdle`, `actionStableFrames: 0` and `fillVerifyMs: 0` made no measurable difference on
already-passing static tests: they save time on failing waits, animated layouts, and remounting
inputs. If you turn on one config toggle first, make it `instantAnimations` (plus `--virtual-clock`
if your pages use debounces or toast timers).

In your app, set `window.__SPANA_APP_READY__ = false` at start and `true` when the app is ready (a
function that returns a boolean also works), **or** configure `execution.web.readyExpression` in
`spana.config.ts` without modifying app source. When defined, Spana waits for it before DOM actions
and before `failFastWhenIdle` triggers, instead of acting on a loading screen. See
[Debugging](/guides/debugging/).

## Scaling past 4–8 workers

Measured on a 468-flow web suite on one 32-core machine (full breakdown in
[Write fast flows](/guides/fast-flows/)):

1. **Remove fixed sleeps first.** They were 56% of all flow time; removing them cut the suite from
   84 s to 46 s at 4 workers. Use the built-in time-sink report at the end of every run to find the
   exact `file:line`, and use `app.waitForImages()` instead of a timed image-decode race.
2. **Jump page timers with `--virtual-clock` / `app.clock`.** Unlike raw Chrome CDP
   `Emulation.setVirtualTimePolicy` (which broke transitions and timeouts in our tests), Spana's
   [Virtual Clock](/guides/virtual-clock/) jumps client timers cleanly during `app.waitForIdle()`
   or `app.clock.fastForwardIdle()` while keeping Spana's own waits on real time.
3. **Raise `--workers` and `--processes`.** Headless local web runs default to half your logical
   CPUs. The 468-flow suite dropped from 46 s at 4 workers to **18.7 s at 24 workers**.
4. **Isolate data before going past ~16 workers:** give each flow unique test data, or give each
   worker its own server & cloned database via `webServer: ({ workerIndex }) => [...]` (took a
   serial 200-flow suite from 104 s down to **11 s** at 16 workers).

## Coding agents: exploring a screen and writing tests

| #   | Use this                                               | Why                                                                                     | Does not apply when                                                                  |
| --- | ------------------------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1   | `spana mcp`                                            | One live session for all tool calls. The agent does not start a new browser each time.  | Your agent has no MCP support.                                                       |
| 2   | `spana selectors`, `spana hierarchy`, `spana validate` | Plain CLI. Works in any agent.                                                          | You call them many times in a row: each call starts a new browser or driver session. |
| 3   | `connect()` from `spana-test/agent`                    | Custom scripts, or other test runners such as [Varar](/writing-tests/varar/) in Vitest. | You want speed: no shared pool, no warm browser, no bridge.                          |

When the agent has a working flow, save it as a `.flow.ts` file and run it with `spana test`.
