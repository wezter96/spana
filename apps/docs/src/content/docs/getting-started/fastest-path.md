---
title: Run it the fastest way
description: The order to try Spana's run modes in, fastest first, and when to fall back to a slower one.
---

Spana can run the same tests in several ways. Use the first option that fits your case. Fall back
to the next one only when the "Does not apply when" column matches you.

## Running a test suite

| #   | Use this                                                 | How                                                                                                                                                                                                                                                                                         | Does not apply when                                                                                                                          |
| --- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `spana test` with `.flow.ts` or Gherkin `.feature` files | `npx spana test`                                                                                                                                                                                                                                                                            | Your team needs [Varar](/writing-tests/varar/) Markdown specs. They run in Vitest, so options 2–6 do not apply.                              |
| 2   | Only the flows a change can affect                       | Local: `spana test --changed` or `--last-failed`. CI: `--changed-since origin/main` **and** a `filters` list                                                                                                                                                                                | No `filters` in `spana.config.ts`: then `--changed-since` runs every flow. A config or lockfile change runs every flow.                      |
| 3   | Web: shared browser pool                                 | `spana test --platform web --workers 4` (or `defaults.workers: 4`). Flows reuse warm browser contexts.                                                                                                                                                                                      | Flows must not share any browser state: use #3b. `engine: "lightpanda"` (one worker only). `--parallel` without `--workers` uses one worker. |
| 3b  | Web, fully isolated flows                                | `execution.web.engine: "auto"` (direct CDP for Chromium) plus `execution.web.freshContextPerFlow: true` (defaults to fast `"hot-cache"` isolation; set `contextIsolation: "fresh"` for brand-new browser contexts)                                                                          | You need `wsEndpoint`, a browser `channel`, HAR artifacts or a non-Chromium browser: `"auto"` then falls back to Playwright.                 |
| 4   | Hybrid, Electron or Electrobun: spana-bridge             | Set `execution.bridge.enabled: true` and configure the authenticated bridge in the app's test build (see below).                                                                                                                                                                            | You cannot change the app. Pure native React Native screens (no WebView DOM). Multi-worker web runs (use #3).                                |
| 5   | Skip UI sign-in                                          | Web: `execution.web.storageState: "./auth/user.json"`                                                                                                                                                                                                                                       | Not web. On mobile and desktop, use the bridge (#4) to inject sign-in state.                                                                 |
| 6   | Keep drivers warm between runs                           | Web: `execution.web.warmBrowser: true` (Chromium only). Mobile: `execution.warmDaemons.enabled: true` (6 ms warm Android agent reconnect)                                                                                                                                                   | Not Chromium. `cdpUrl` or `wsEndpoint` is set.                                                                                               |
| 7   | Fast mobile simulators & emulators (99% of runs)         | Android: `apps.android.engine: "auto"` (lean `app_process` agent, `syncInput: false`, `screenshotFormat: "jpeg"`). iOS macOS: `inputEngine: "auto"` (`spana-ios-hid`, 38 ms taps) + `reduceMotion: true`. iOS Linux CI: `apps.ios.engine: "agent-sim"` ([guide](/guides/linux-mobile-ci/)). | You need a real physical phone for hardware-specific checks (1% gate).                                                                       |
| 8   | Physical devices or device cloud (1% gate)               | USB: `spana test --platform android,ios` (direct lean agent / WDA). Cloud: `--driver appium --appium-url <url>`, or [BrowserStack / Sauce Labs](/guides/cloud-providers/)                                                                                                                   | —                                                                                                                                            |
| 9   | High-scale combinatorial suites (100s–1,000s of flows)   | `flowMatrix()` with `affinityBy`, compiled `app.batch()` (1 CDP RTT/flow), `contextIsolation: "hydrated"`, `execution.web.engine: "blood-browser"` (`spana install blood-browser`), `--result-cache`, and built-in SQLite/AI emulators ([guide](/guides/scale-matrices-and-emulators/))     | You need strict cold-browser isolation (`"fresh"`), full Chrome-only pixel parity, or non-batchable dynamic waits on every step.             |
| 10  | Blood / O-negative & Blood WASM apps                     | `--platform linux` (`engine: "o-negative"`, `warmApp: true`, shared `Xvfb`, `reuseRunningApp: true`, coalesced `app.batch()`) or `--platform wasm` (`snapshotMemory: true`) ([guide](/guides/blood-and-onegative/))                                                                         | You are targeting standard web or OS-accessibility-only binaries.                                                                            |
| 11  | Sub-second web smoke checks (zero Chromium)              | `execution.web.engine: "blood-browser"` (`spana install blood-browser`, ~26 MB Blood binary, 91% less RAM than Chromium) or `engine: "obscura"` (`spana install obscura`)                                                                                                                   | You test audio/video, Chrome-specific rendering parity, or sites with bot protection.                                                        |
| 12  | Zero-wait unchanged replays                              | `spana test --result-cache` (fail-closed SHA-256 content-addressed cache; skips browser launch on 100% hit)                                                                                                                                                                                 | You want to re-verify live backend flakiness or pass `--update-baselines`.                                                                   |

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

Measured on the 20-flow web benchmark: shared pool with 4 workers 3.04 s, bridge with 1 worker
3.92 s, direct CDP with a fresh context per flow and 4 workers 7.66 s, Playwright with 4 workers
10.74 s. See the [comparison page](/compare/) for the method.

Example CI command that combines #2 and #3:

```bash
spana test --platform web --workers 4 --changed-since origin/main
```

The [CI/CD guide](/guides/ci-integration/) shows the `filters` config that `--changed-since`
needs.

## Tuning options

These options make each flow faster. Each one is safe to turn on unless your tests check the thing
it turns off.

| Option                                                         | What it does                                                                                                                                                                                                                                    | Leave it off when                                          |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `execution.web.instantAnimations: true`                        | Sets CSS transitions and animations to almost zero time. The turn-off option that helped most on a real suite (6% faster per test).                                                                                                             | You test animations.                                       |
| `execution.web.blockResources: ["image", "font", "media"]`     | Stops image, font and media downloads by URL extension. Helps only when those downloads are a real share of page load (a cold cache, big media); with the default `"hot-cache"` they mostly come from cache.                                    | Your flows check images, fonts, media or visual snapshots. |
| `execution.web.waitUntil: "domcontentloaded"`                  | Continues as soon as the HTML is parsed, not after every asset loads (already the default in Direct CDP browser-context mode; Playwright defaults to `"load"`).                                                                                 | Your app needs all assets before it can respond.           |
| `execution.web.readyExpression`                                | Injects `window.__SPANA_APP_READY__` from a config expression (no app code changes required) so actions and `failFastWhenIdle` wait for hydration/readiness.                                                                                    | Your app already sets `window.__SPANA_APP_READY__`.        |
| `defaults.failFastWhenIdle: true`                              | Fails a web element wait early when the page is idle and loaded, instead of waiting the full timeout.                                                                                                                                           | Elements appear late without network or DOM activity.      |
| `defaults.tapMode: "dom"`                                      | Taps found in the DOM use a synthetic click instead of a real native touch.                                                                                                                                                                     | You need real touch events (gestures, native sheets).      |
| `execution.web.contextIsolation`                               | `"hot-cache"` (default on Direct CDP) wipes cookies/storage/OPFS/IDB/permissions/geolocation/WebAuthn/flow hooks across visited, iframe, and fetch origins while keeping HTTP & V8 caches warm; `"fresh"` creates a brand-new context per flow. | You need strict per-flow cache cold-starts (`"fresh"`).    |
| `execution.web.maxContextsPerBrowser`                          | Contexts sharing one multiplexed browser process under parallel runs (default 16 with `engine: "cdp"`, 2 with `"fresh"`).                                                                                                                       | —                                                          |
| `defaults.actionStableFrames`                                  | Consecutive animation frames an element's rect must stay still before clicking (default `2`; set `0` for static UIs).                                                                                                                           | Elements slide/animate into place before clicks.           |
| `defaults.fillVerifyMs`                                        | Post-fill remount verification delay in ms (default `12`; set `0` for synchronous verify on static forms).                                                                                                                                      | Controlled inputs remount right after input events.        |
| `--timings <path>` / `--write-timings <path>`                  | Feeds portable per-flow durations into LPT balanced `--shard i/N` across CI runners (accepts a JSON file or directory of shard files). Pass the same file to every shard: `--shard` balances only from this file.                               | Single-machine runs without `--shard`.                     |
| Programmatic `runTestCommand()` / `runTestCommandWithResult()` | `import { runTestCommand, runTestCommandWithResult } from "spana-test"` runs flows in-process (and safely spawns Spana's CLI when `processes > 1`).                                                                                             | —                                                          |

What these options gave on a real suite (a 424-flow, 7-app suite on 16-core CI runners, 8 shards
× 4 workers, compared one option at a time): `instantAnimations` made each test 6% faster.
`failFastWhenIdle`, `actionStableFrames: 0` and `fillVerifyMs: 0` made no measurable difference:
they save time only on failing waits, animated layouts and re-mounting inputs. `blockResources`
made that suite 6% slower before 0.29 (see [Write fast flows](/guides/fast-flows/#7-turn-off-what-you-do-not-test)).
If you turn on one option, make it `instantAnimations`.

In your app, set `window.__SPANA_APP_READY__ = false` at start and `true` when the app is ready (a function that returns a boolean also works), **or** configure `execution.web.readyExpression` in `spana.config.ts` without modifying app source. When defined, Spana waits for it before DOM actions and before `failFastWhenIdle` triggers, instead of acting on a loading screen. See [Debugging](/guides/debugging/).

## Make the suite scale

Measured on a 468-flow web suite on one 32-core machine (details in
[Write fast flows](/guides/fast-flows/)):

1. **Remove fixed sleeps first.** They were 56% of all flow time; removing them took the suite from
   84 s to 46 s at 4 workers. The report at the end of every run (since 0.29) lists the most idle
   flows with the `file:line` to fix. Use `app.waitForImages()` instead of a timed image-decode race.
2. **Then raise `--workers`.** 0.29 uses half the logical CPUs by default on headless local web
   runs. The suite went from 46 s at 4 workers to 18.7 s at 24.
3. **Keep WebGL off the hot path.** On 0.29 the default `gpu` setting composites pages on the CPU,
   so this is automatic. On 0.28 and older, set `execution.web.gpu: "disabled"` and run the WebGL
   flows in their own project with `use: { gpu: "swiftshader" }`: otherwise one browser's GPU
   process caps the whole run at ~15 cores.
4. **Isolate data before going past ~16 workers**: unique data per flow, and for flows that write,
   a Postgres `CREATE DATABASE … TEMPLATE` copy plus a Redis key prefix per flow.

Virtual time, a microVM per flow and GPU rendering were measured and made the suite slower or
flakier.

## Coding agents: exploring a screen and writing tests

| #   | Use this                                               | Why                                                                                     | Does not apply when                                                                  |
| --- | ------------------------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1   | `spana mcp`                                            | One live session for all tool calls. The agent does not start a new browser each time.  | Your agent has no MCP support.                                                       |
| 2   | `spana selectors`, `spana hierarchy`, `spana validate` | Plain CLI. Works in any agent.                                                          | You call them many times in a row: each call starts a new browser or driver session. |
| 3   | `connect()` from `spana-test/agent`                    | Custom scripts, or other test runners such as [Varar](/writing-tests/varar/) in Vitest. | You want speed: no shared pool, no warm browser, no bridge.                          |

When the agent has a working flow, save it as a `.flow.ts` file and run it with `spana test`
(suite option #1).
