# Changelog

## Unreleased

- **`app.clock`:** new `pendingTimers()`, `fastForwardIdle()` and `flushTimers()`. They jump over the page's debounces, toasts and polling delays, and let the page render after each jump.
- **`defaults.virtualClock` / `--virtual-clock`** (off by default): every web flow starts on `app.clock`, and `app.waitForIdle()` jumps over pending `setTimeout`s up to 5 s ahead. Direct CDP and Playwright.
- **`--max-contexts-per-browser <n>`** overrides `execution.web.maxContextsPerBrowser` for one run, in worker processes too.
- **`--bail` with `--processes`:** failures now count over all worker processes. Before, each process counted its own, so `--bail 1` with 8 processes could go on after 7 failures. A worker process that crashes counts as a failure too. With `projects`, each project has its own count.
- **`--processes`:** the summary shows how busy each worker process was and how long it waited for the flow queue.
- Fixed: a clock stopped in one flow could stay in the next flow with `contextIsolation: "hydrated"`, and `app.clock.install()` there did nothing.
- Fixed: a stopped `app.clock` also stopped Spana's own waits in the page, and `fastForward()` could end them early.
- Fixed: `--processes` left a browser per worker process running after the run, and after Ctrl-C or a cancelled CI job. Worker processes now close their browsers. Set `execution.web.warmBrowser: true` or `warmBrowserScope` to keep them.
- Fixed: `{ text }`, `hasText`, `hasNotText` and `toHaveText` no longer read the contents of an inline `<script>`, `<style>` or `<noscript>`. A page that embeds its data (Next.js, JSON-LD) could pass `expect({ text }).toBeVisible()` for text it never showed. **A test that passed only because of this will now fail.**
- Faster: waiting for a role and name on a page with thousands of controls no longer slows the page itself. With 2,000 buttons and a page that kept rendering, that render time went from 1523 to 230 ms.
- **Security:** the URL of the queue that worker processes share now holds a secret of the run, so a page in the browser cannot call it. State that `app.clock` reads back from a page can no longer run as code in the next page.
- Changed: an error thrown in a page timer under `app.clock` is now an uncaught page error (`app.getJSErrors()`), as with real timers. Before, it was dropped.

## 0.46.0

**Faster startup and web runs across Chromium and Blood Browser, upgraded Blood Browser `0.1.12` + `effect@4.2.2`, zero-copy structural XML indexing, batched SIMD/Metal GPU visual diffing, and hardened snapshot sanitization.**

- **Breaking (strict replay):** Replay cache writes now require a successful check after `agent.act()`. Flows that only complete will call the model again on the next run. Add a locator assertion such as `await expect({ testID: "welcome" }).toBeVisible()`, a condition wait such as `await app.waitForURL("/home")`, or `await agent.assert("Welcome screen is visible")` before recording again for strict replay.
- **Browser-first startup, bundle stripping & web Promise hot path:**
  - Starts the browser immediately after reading config while the runner loads (~90 KB loaded before browser spawn), replaces Zod on config startup with a zero-dep equivalent validator, eliminates full `effect` barrel bundling, adds a lightweight `flow-core` entry (`1,562 → 71.8 KB` for ordinary flow files), lazy-loads cold modules (`pngjs`, `trace-viewer`, `video-recorder`, `cdp-har`, `impact-map`, `network-cassette`, `failure-bundle`, `hermes`), and adds a lightweight loopback WebSocket client on Node.
  - Adds direct Promise fast paths bypassing Effect fiber overhead for web `openLink`, `tap`, `check`, `uncheck`, `pressKey`, `fill`, `evaluate`, and reactive assertions, plus zero-RTT tap-guard landing short-circuit, single-pass post-fill verification, and short-circuited tap-guard hit-testing.
  - On 60 fresh-context Blood Browser `0.1.12` tests: **693 → 610 ms** (1w), **444 → 393 ms** (2w, 26% faster than `bloodwright`), **361 → 327 ms** (4w, 35% faster than `bloodwright`). On Chromium, beats `bloodwright` at 1, 2, and 4 workers.
- **Blood Browser `v0.1.12` & dependency updates:**
  - Updated `spana install blood-browser` to pinned, SHA-256-verified `v0.1.12` (Linux x64/arm64, macOS arm64, and Windows x64 `.exe`), updated `effect` to `4.2.2`, `playwright-core` to `1.66.1`, and verified `spana-ftlc` with FTLC `0.5.5`.
- **Native SIMD & Metal GPU batch acceleration (`spana-native` & `diffRgbaBatch`):**
  - Replaced `quick-xml` + `BTreeMap` tree allocation in `spana_tokenize_xml` with a `gpucc`-inspired zero-copy 64-bit SWAR single-pass structural XML indexer streaming JSON directly (`0.86 ms` / `492 MB/s` on a 2,000-node Android hierarchy, with `quick-xml` fallback for exotic DTDs).
  - Added multi-threaded `spana_diff_rgba_batch` in `spana-native`, an Apple Silicon Metal compute kernel (`macos-daemon/SpanaGpuDiff.swift`, `4.75 ms` for 64× 1080p frames / `0.074 ms/frame` on Apple M4 Pro unified memory), and `diffRgbaBatch()` with automatic backend fallback.
- **Security:** Hardened the DOM snapshot sanitizer (`dom-snapshot.ts`) to match browser tag-splitting rules and preserve CSS style sheets safely.
- **`contextIsolation: "fresh"`:** Direct CDP now puts 2 workers in a browser instead of 16. One browser makes new contexts one at a time, so 16 workers waited for each other. Set `execution.web.maxContextsPerBrowser` to choose yourself.
- **Headless `gpu: "auto"`:** only WebGL runs on SwiftShader now, as in Playwright. Before, every new page also started a software GL context, about 40 ms of work in the browser's one GPU process. 200 `hydrated` flows went from 38 to 14 CPU-seconds, and 200 `fresh` flows from 83 to 61.
  - **You may need new baselines** if you compare screenshots of a 2D `<canvas>`: curves and shadows inside it get slightly different pixels, the same ones Playwright draws. HTML and CSS are identical, and WebGL differs by at most one color level. `gpu: "swiftshader"` keeps the old pixels, and `webgpu: true` still uses it.
- **`--filmstrip`:** an assertion no longer waits for the screenshot of the step before it. An action still does, so every frame shows its own step.
- Fixed: a signal sent only to Spana, such as a cancelled CI job, left its Chromium, Firefox or Blood Browser running.
- New benchmark `benchmarks/playwright-scale`: the same 800 flows in Playwright, Spana and Spana on Blood Browser, with a video of the two runs. The flows have 14,640 steps. Earlier notes say 16,240, because Spana also counts two launch steps per flow.

## 0.45.1

**Release fix: guard the optional native Rust filmstrip unit test when `libspana_native` is not prebuilt on disk so CI and release test shards pass on fresh checkouts.**

- No runtime changes (`0.45.0` failed CI shard 5/6 before publishing). `release.yml` continues to compile and bundle prebuilt `spana-native` binaries for all 5 targets (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64`).

## 0.45.0

- **Blood Browser engine (`engine: "blood-browser"` & `spana install blood-browser`):**
  - Added first-class pinned, SHA-256-verified installer and Direct CDP launcher for [`context-dot-dev/blood-browser`](https://github.com/context-dot-dev/blood-browser) `v0.1.1` (~26 MB MIT browser written from scratch in Blood, zero Chromium, `maxContextsPerBrowser: 8` default, `spana doctor` check, and live test coverage).
  - Measured on Linux x64 (`AMD Ryzen 9 9950X3D`, 32T): 800 flows / 16,240 states passed in **`555 ms`** (`app.batch()`, 2.02× faster than Chromium's `1,123 ms`), **`1,808 ms`** step-by-step (4.75× faster than Chromium's `8,586 ms`), **`4,147 ms`** with full 16,240-step `--filmstrip` `screencast` (3.14× faster than Chromium's `13,007 ms`); mini-app peak RSS **`43.5 MiB`** vs Chromium `486.6 MiB` (**91.1% less RAM**, 10× faster PNG screenshots).
- **Universal `app.batch()`, warm daemons, native bridges, screencast filmstrip & `--result-cache`:**
  - Added fluent `BatchBuilder` (`app.batch((b) => ...)`), `spana-test/effect` `batch()`, and `runBatch` implementations across Direct CDP, Firefox BiDi, Safari WebDriver, Playwright WebKit, Blood WASM, O-negative (coalesced assertions + direct named `tap`), `android-agent` (`SpanaAgent.java`), `apksim` (persistent keep-alive TCP), `wda`, `native-bridge`, and desktop persistent daemons.
  - Added push-based `Page.startScreencast` ring-buffer filmstrip capture (`artifacts.stepFrames.captureMode: "screencast"`, **3.49× faster** on Chromium 50-flow slices; 16,240 steps in `13.0 s` on Chromium and `4.1 s` on Blood Browser).
  - Added fail-closed SHA-256 content-addressed flow result caching (`--result-cache` / `--no-result-cache`, `execution.resultCache`, `FlowCacheKeyMemo`): skips browser launch on 100% cache hits (`1,123 ms → 114 ms` warm 800-flow replay, **9.85× faster**).
  - Added persistent warm daemon support for Firefox BiDi (`warmBrowser: true`, **4.56× faster** with `app.batch()`), Electron (`warmApp: true`), `apksim` (`warmApksim: true`), and O-negative (`warmApp: true` with TCP port health probing: **`2,348 ms → 6 ms`**, **391.3× faster** attach; `xwd` fast-frame fallback).
  - Added optional in-app `engine: "native-bridge"` (`SpanaNativeBridge.{swift,kt}`, loopback TCP NDJSON protocol v1) and persistent desktop daemons (`macos-daemon/SpanaMacDaemon.swift`, `drivers/windows/uia-daemon.ts`).
- **Rust 64-byte SIMD skip & optional FTLC `0.4.22` static accelerator (`packages/spana-ftlc`):**
  - Backported 64-byte chunk skip into `packages/spana-native/src/lib.rs` (`diff_1080p_1pct`: `0.438 ms → 0.400 ms`).
  - Added optional zero-dependency static C++23 sidecar `packages/spana-ftlc/` (wrapped by `src/core/ftlc-accel.ts` — `findFtlcBinary`, `checkResultCacheWithFtlc`, `runCdpBatchWithFtlc`): compiles in **44 ms** with FTLC `0.4.22` (vs Clang++ `2,570 ms` / G++ `3,245 ms`), runs `diff_1080p_1pct_avx512` in **`0.161 ms`**, checks 800-flow SHA-256 caches in **`9.24 ms`** cold process (`sharedWatchFiles` + parallel lookup), and reaches **`768.07 ms`** (`19,060.7 ops/s`) on the 800-flow Blood Browser ceiling ladder.
- **Blood / O-negative native driver & Blood WASM linear-memory snapshots:**
  - Added `"linux"` and `"wasm"` platforms, `"o-negative"` driver engine (`apps.linux`, `apps.macos`, `apps.ios`, `apps.android` with `oNegative: ONegativeOptions`), and `ONEG_TEST` JSON-lines TCP v1 client (`tree`, `tap`, `reach`, `type`, `key`, `dark`, `idle`, `reset`, `shot`, `pictures`).
  - Added per-worker isolated `ONEG_DIR`, ref-counted shared headless `Xvfb` on Linux, live process reuse with `reset`, X11 `import` screenshot fallback, cycle-safe `parseONegativeTree` (+ fast-check law test), `extractDoubledTestIds()`, and `EyeSeen` frame-phase profiling (`source: "o-negative"`).
  - Upgraded `createWasmDriver` with cached `WebAssembly.Module` compilation and in-place linear-memory snapshot/restore (`apps.wasm.snapshotMemory`, default `true` for `"in-process"`).
  - Measured live on Linux x64: `gallery` (`0.92 ms` tree / `4.41 ms` tap), `notes` (`0.16 ms` tree / `1.83 ms` tap), `workbench` (`0.30 ms` tree / `2.37 ms` tap), 0 doubled IDs, 0 slow `EyeSeen` frames; `bloodver.wasm` ran **576/576 flows in `236 ms`** (`2,440.7 flows/s`).
- **Combinatorial state-matrix specs & worker-affinity scheduling:**
  - Added `flowMatrix()` and `suite.matrix()` with `cartesian` and deterministic 2-wise `pairwise` expansion, `where`/`exclude` filters, and `affinityBy` worker-affinity lookahead scheduling across in-process and multi-process worker queues.
- **Zero-dependency SQLite API & deterministic AI chat emulators:**
  - Added `createApiEmulator()` backed by `bun:sqlite` (`PRAGMA synchronous=OFF; journal_mode=MEMORY; temp_store=MEMORY`, cached prepared statements, `node:sqlite`/memory fallbacks) with declarative CRUD, RBAC rules, per-worker isolated slots, sub-ms `serialize`/`deserialize` snapshots, and `/__spana/*` control endpoints.
  - Added `createAiChatEmulator()` supporting 5 wire formats (`"openai"`, `"anthropic"`, `"vercel-ai"`, `"raw-sse"`, `"ndjson"`), scripted tool calls, citations, error injection, and `toRouteHandler()`.
- **Compiled in-page step batching (`app.batch()`) & hydrated fixes:**
  - Added `app.batch(ops)` (`BatchStepOp`) executing actions and assertions in a single CDP round-trip via `window.__spanaRt.runBatch(...)` with automatic cross-platform fallback.
  - On the 800-flow / 16,240-state benchmark (32-core Linux, `hydrated`, real headless Chromium + SQLite + OpenAI SSE), suite wall time dropped from `6,486 ms` (`native`) and `3,464 ms` (`dom`) to **`1,377 ms` median** (**`1,046 ms` best cold CLI / `687 ms` in-runner**, `1,164.5 flows/s · 23,639.0 states/s`).
  - Fixed hydrated untouched-tab double-launch reload in `cdp-browser.ts` and switched worker process reports to compact JSON.
- **Every-step filmstrips & zero-PNG raw-RGBA native acceleration:**
  - Added `--filmstrip` / `--step-frames` and `artifacts.stepFrames` (`StepFramesConfig`) generating a dark HUD-annotated `filmstrip.html` viewer with FNV-1a deduplication, optional Rust visual diffing, multi-process worker forwarding/merging, and `exportRawRgbaVideo()` (`h264_nvenc` with `libx264` fallback).
  - Added Rust FFI exports (`spana_frame_fingerprint`, `spana_annotate_frame`, `spana_diff_rgba`, `spana_fingerprint_rgba`, `spana_annotate_rgba`) in `packages/spana-native` (eliminating PNG codec overhead for 83×–208× faster 1080p diff/HUD ops) plus the `packages/spana-blood` Blood v0.0.22 raw-RGBA benchmark crate.

## 0.44.0

- **`webServer` per worker:** `webServer` can be a function, `({ workerIndex }) => ({ command, url })`. Each worker then gets its own servers, from its first flow to its last, so flows that write to the same data can run in parallel. Creating the data stays in your command. A 200-flow suite that shared one database went from 104 s to about 11 s with 16 workers, a pre-built app and an in-memory Postgres (see [Write fast flows](https://spana.antonwester.se/guides/fast-flows/)).
- Fixed: `webServer` was never started with `--processes` when the config had no `projects`.
- Fixed: with `projects`, `--timings` was ignored when one project ran at a time, so the slowest flow could start last.
- Fixed: Ctrl-C could leave `webServer` processes running, and a signal sent only to the parent left `--processes` workers running.

## 0.43.0

- **Zero-Playwright standalone web browsers & native CDP HAR 1.2:**
  - **Direct W3C WebDriver BiDi Firefox (`execution.web.engine: "bidi"`):** standalone Firefox driver (`createBidiBrowserDriver`, `launchDirectBidiFirefox`, `resolveFirefoxExecutable`) built on `WebDriverBidiClient` with `fresh` / `hot-cache` / `hydrated` isolation, network interception (`network.addIntercept`), multi-tab, cookies, viewport, and cross-origin OOPIF iframe support (including Gecko child-context `input.performActions` routing; 40/40 live on Firefox 162 with zero `playwright-core`). Auto-selected for `browser: "firefox"` when `playwright-core` is absent.
  - **Standalone macOS Safari (`execution.web.browser: "safari"` / `engine: "safaridriver"`):** spawns Apple's built-in `/usr/bin/safaridriver` over W3C WebDriver with `domChannel`, W3C `/actions` pointer/keyboard, screenshots, cookies, dialogs, tabs, and `fresh` / `hot-cache` / `hydrated` isolation (zero `playwright-core`).
  - **Native Direct CDP HAR 1.2 (`channels/cdp-har.ts`):** upgraded `artifacts.har` to accept `boolean | { content: "embed" | "omit", urlFilter, redactHeaders, maxBodyBytes }` with embedded text & base64 binary response bodies via `Network.getResponseBody`, parsed request/`Set-Cookie` cookie lists, computed `timings.blocked`, `writeHar()`, and zero `playwright-core` fallback.
  - **Playwright driver isolation speedups (`drivers/playwright.ts`):** added `contextIsolation: "hot-cache" | "hydrated"`, `hydratedResetScript`, and dirty-tracked emulation/route resets for optional `playwright-core` (WebKit-on-Linux / Firefox fallback).
- **Warm Android AVD lifecycle & batched `adb` calls:**
  - Added `apps.android.reuseRunningApp`, `apps.android.warmAgent`, and `execution.android.autoLaunch`, plus batched `adb` state/installer commands (`adbAppState`, single-call hidden-API & UA2 setup/teardown). Cuts the 6-flow Jetpack Compose AVD suite from 17.9 s to **4.64 s** (**3.62× faster** than WDIO + Appium on the same warm AVD).
- **Live OS & native profiler hardening:**
  - Validated and updated iOS `xctrace` export schemas against Xcode 26.4 `Instruments.app` (`hitches-summary`, `hitches-lifetime-interval`, `coreanimation-lifetime-interval`, `<tagged-backtrace>` / `<kperf-bt>`, `--toc` table discovery).
  - Optimized macOS JXA AX walks (~5× faster via batched `el.properties()` IPC), fixed container `enabled` null coercion, and computed real window-union root bounds.
  - Hardened Android 12–16 23-column `gfxinfo framestats` (`INT64_MAX` sentinel handling) and live-tested `hermes.ts` against Node V8 inspector CDP.
- **Built-in API / HTTP request client with shared browser auth:**
  - Added `createRequestContext()` and upgraded `app.request` & `createApiFixture()` with RFC 6265 cookie parsing/matching and bidirectional browser cookie jar syncing (reads browser cookies into outgoing requests and writes `Set-Cookie` headers back into the live browser context across redirects).
- **Interactive DOM-snapshot time-travel traces in Studio:**
  - Added sanitized, content-hashed Before/Action/After DOM snapshot capture (`artifacts.domSnapshots`, enabled automatically with `--trace`) storing live form state, inlined CSS, Declarative Shadow DOM + `adoptedStyleSheets`, `<canvas>` PNG rasterization, same-origin `<iframe>` recursive sanitized `srcdoc`, inner-container & viewport horizontal/vertical scroll offsets, and clicked target rects in `trace.json` alongside step-synced console (CDP + Playwright) and network timestamps (hardened with a tag-aware HTML sanitizer).
  - Added the sandboxed `<iframe sandbox="">` Before/Action/After Time-Travel DOM Viewer (`apps/studio/src/components/dom-timetravel.tsx`) in `spana test --ui` and **Open trace**.
- **Direct Component Testing (`spana-test/component`):**
  - Added `mountComponent()`, `createComponentMounter()`, and `componentFlow()` for React, Vue 3, Svelte 4/5, and HTML/Web Components using an optional `vite` peer dependency (with a zero-Vite fallback server for Web Components/ESM) and live `rerender()` / `unmount()`.
  - Sequential `mount()` calls reuse the live harness page: the last component is unmounted and its styles removed, then the next mount module is `import()`ed, with no reload (about 4 ms per mount on the plain server). A changed `headHtml` or `importMap`, or `reusePage: false`, opens a fresh page.
  - Added Angular standalone components (`.component.ts` or `framework: "angular"`): `createApplication` + `createComponent`, `setInput` rerender, zoneless when zone.js is absent.
  - Vite paths from Windows drive and UNC paths (`toViteImportPath`). Parallel processes on one `rootDir` no longer share Vite's dep cache: the first holds `node_modules/.vite-spana-ct`, others get a private one.
  - `toMatchScreenshot()` takes `updateBaselines` and `baselinesDir` per call.
- **Native Desktop & TV drivers (`macos`, `windows`, `android-tv`, `tvos`):**
  - Added Effect-native drivers for `macos` (JXA System Events AX tree + Appium Mac2 fallback), `windows` (PowerShell UI Automation + WinAppDriver fallback), `android-tv` (D-pad spatial focus navigation + `LEANBACK_LAUNCHER`), and `tvos` (`xcrun simctl` + WDA Siri Remote), wired into device discovery and `spana test --platform`.
- **Native Profiling & Gray-Box Sync (`app.profiler` & `expect.profile()`):**
  - Added unified `ProfileReport` & `expect.profile(report).toMeetBudget(...)` assertions with backends for Chrome/Web CDP (`Performance` + long tasks + frame FPS), Hermes CDP + React Native `waitForReactNativeIdle()`, Android `dumpsys gfxinfo framestats` / `meminfo` / Perfetto, and iOS `xcrun xctrace` Instruments.
- **Mobile OS & hardware simulation parity:**
  - Added Android push notifications (`adbSendPushNotification`), Android emulator GPS (`adbSetLocation`), battery & status bar overrides, clipboard read/write, device shake, memory warnings, and unified `pressHardwareKey()` across Android and iOS drivers.
- **Agent steps and the replay cache from the CLI:**
  - `spana test --strict-cache` now reaches `--processes` worker processes. A missing recording throws `ReplayCacheError` with code `REPLAY_CACHE_MISS`, and a recording that no longer matches the screen throws `REPLAY_STALE`. Either way the model is not called and the cache is left unchanged.
  - New `--no-cache` (`replayCache.mode: "refresh"`) ignores recordings and runs agent steps live, then records them again once verified. New `--cache-dir <path>` sets `replayCache.dir`.
  - `ctx.agent` is built on first use. A `createFlowAgent()` called inside a flow inherits the run's cache settings and agent provider, and a strict run overrides its `cacheMode`.
  - New `agent.assert()`, the same as `agent.verify()`. `agent.extract(prompt, schema)` decodes the answer with an Effect Schema.
  - `spana cache ls` accepts `--cache-dir`, marks each recording as verified or unverified and lists files that are not recordings.
- **Direct CDP hot-path & iframe speedups:**
  - Enabled smart auto-stability (`defaultActionStableFrames() = -1`) so static, unobstructed elements skip unconditional `requestAnimationFrame` waits while scrolled or actively animating elements still wait 1–2 frames.
  - Made `app.fill()` remount verification adaptive (`DEFAULT_FILL_VERIFY_MS = 0`) with automatic 12 ms retry fallback when `input`/`change` listeners schedule timers or animation frames.
  - Guarded `hot-cache` `beginFlow()` OPFS directory traversal behind actual page OPFS usage while keeping `Storage.clearDataForOrigin` wiping `file_systems`.
  - Short-circuited post-click `checkTapGuard()` on observed main-frame navigation starts and added numbered page-binding landed-tap reporting so clean taps avoid stalling on post-click guard evals while preserving moved-target retries.
  - Eliminated explicit-iframe and cross-origin OOPIF round-trip overhead: retry on frame-gone OOPIF transitions instead of falling back to keyboard typing (`55 → 11` CDP commands on initial cross-origin fill), cache iframe frame IDs per element and element handles for live offset reads (`4 → 1` RTT), and skip redundant frame-tree walks.
- **Single-navigation flows (`autoLaunch` & per-flow `url`):**
  - Added `execution.web.autoLaunch?: boolean` (default `true`) and optional per-flow `url?: string` on `flow()` / `effectFlow()` so multi-route suites can navigate once directly to their start route instead of double-navigating through `apps.web.url`.
- **Opt-in hydrated SPA soft-reset (`execution.web.contextIsolation: "hydrated"`):** keeps tab-0's booted SPA runtime alive across flows while wiping cookies, storage, and emulation state and running `hydratedResetScript` (or `window.__spanaReset()`).
- **Lightweight mobile simulators (`apksim` & `simslim`) & faster native queries:**
  - Added native `apps.android.engine: "apksim"` driver (direct TCP `--control` socket against `aglose/apksim` for zero-VM Android APK testing on Apple Silicon macOS and Linux) with `--workers N` support.
  - Added optional `apps.ios.slim: true` macOS Simulator daemon trimming via `simslim` (~3.4× lower simulator RAM).
  - Extended iOS WDA `findNativeElement` (`buildWdaNativePredicate`) to ordinary selectors and added 1–2 RTT exact-selector `findNativeElement` to Android UiAutomator2.
- **Electron Direct CDP launch fix:** strip inherited `ELECTRON_RUN_AS_NODE` from host Electron terminals unless explicitly passed in `apps.electron.env`.
- **Native Rust RGBA diffing (`spana-native`):** fixed bundled `dist/` library lookup and added `compareRgbaNative()` for zero-PNG-encode raw RGBA frame diffing.
- **Cross-platform benchmark suite & interactive docs explorer:** added `benchmarks/cross-platform-suite/` (Spana vs Playwright Test vs WebdriverIO across Web, Electron, Android, and iOS) and interactive `<BenchmarkExplorer />` on the landing page and `/compare/`.

## 0.42.0

- **WASM replay assertions & native WASM UI hooks:**
  - Added `expect.wasmReplay(report, expected)` (and `expect.soft.wasmReplay(...)` / `assertWasmReplay`) to verify deterministic headless reducer states across required WASM runtimes, failing on missing, stale, or divergent steps.
  - Added optional WASM linear-memory UI exports (`spana_tree_json`, `spana_tree_len`, `spana_tap`, `spana_scratch`, `spana_type`) so compiled Rust/C++/Zig WASM apps can publish a logical tree and accept taps/text directly without a JS DOM shim.
- **Bridge & Electrobun fidelity:**
  - Added atomic `fill` RPC in `spana-bridge` and `createCompositeDomChannel` using native prototype value setters (`HTMLInputElement`/`HTMLTextAreaElement`) and real `input`/`change` events so controlled inputs (React, Leptos, Vue) update state reliably.
  - Derived implicit ARIA roles across `spana-bridge` and `electrobun` (`button`, `link`, `textbox`, `listitem`, `heading`, `checkbox`, etc.) to match CDP's `getImplicitRole()` across platforms.
- **Web execution & CI sharding:**
  - Balance CI shards by capacity and reuse compatible web drivers within each wave.
  - Scroll relative web targets into tap range before interaction.
  - Fall back to CDP `Network.emulateNetworkConditionsByRule` when `Network.emulateNetworkConditions` is unsupported on a target (fixing `setOffline` and network throttling for dedicated Web Workers on Chromium 161+).
  - Added automated benchmark claims verification (`benchmarks/framework-comparison/claims.test.ts`) and Studio playback/trace CI checks.

## 0.41.0

- `spana test --ui` opens Studio's test runner. Run one flow, a selection or the full suite, then rerun failures. Single tests and failed reruns record video and traces by default. Choose **All runs** or **Off** to change this.
- Expand a result to play video, inspect step frames, or search network and console events. **Open trace** reads a local Spana `trace.json`. Studio loads recordings on demand and fetches only new results during a run.
- Studio now listens on the loopback interface and accepts same-origin browser requests. Use Chromium CDP and ffmpeg for web video.

- `agent.act()` with `{ secrets }`:
  - Replaying a cached step typed the literal text `***REDACTED***`. Recordings now store `{{secret:name}}`, and replay types the real value.
  - New `exposeSecretNamesToModel: true` tells the model the secret names so it can type `{{secret:NAME}}`. It is off by default, because the screen text the model reads could ask it to type a secret into any field. Without it, a placeholder the model writes is typed as is.
  - Replay fills in only the secrets Spana masked itself, or those the caller exposed.
  - A replay with a missing secret fails instead of typing the placeholder.
  - Recordings from older versions are re-recorded once.
- `leftOf` and `rightOf` now pick the match whose centre is nearest the anchor's centre, as Maestro does. Before, they sorted on x alone, so `rightOf` could pick an element in another row. `below` and `above` are unchanged.
- Element and text waits no longer sleep past their timeout; they poll once more at the deadline. A failed visibility probe in `scrollUntilVisible` and `backUntilVisible` no longer sleeps a poll interval before giving up.
- Android, iOS and WebView port forwards now take a port the OS reports free. A run no longer takes over a port that another running Spana process is already forwarding. Two processes that start at the same moment can still collide.
- Every synchronous `adb` call has a timeout (30 s; installs 5 min), so a wedged adb server fails the run instead of freezing it.
- Android WebViews: Spana drives the page that reports itself visible, not the first page in the DevTools list.
- `execution.web.instantAnimations` now also reaches animations inside shadow roots made with `attachShadow`, including ones whose styles are set through `adoptedStyleSheets` (Lit, Stencil/Ionic). Declarative shadow DOM is not covered.
- Console logs from the Direct CDP engine print object and array previews (`{user: "ann"}`) instead of `Object`.

## 0.40.1

**Release fix: sync `bun.lock` with the cleaned-up catalog so CI and the release workflow install with `--frozen-lockfile`.**

- No product code changes. `dotenv` left the catalog in 0.40.0 but the lockfile was not refreshed, so the release workflow refused the tagged sources.

## 0.40.0

**Effect-native core: scoped resources, Stream events, Effect flows, and an Effect-based parallel runner.**

- **`effectFlow()` / `effectify()`** (new): author flows as Effect programs. Async `app` methods
  (and nested namespaces) become `yield*`-able with a typed `DriverError`, so `Effect.all`,
  `Effect.timeout` and `Effect.retry` compose with the flow API. The promise `flow()` API is unchanged.
- **Parallel runner on Effect fibers:** workers run through `Effect.forEach`, retry delays use
  `Effect.sleep`, leases and the scheduler close via `Effect.ensuring`, and worker failures are
  captured as `Cause`s. Scheduling, serial groups, remote claims and bail semantics are unchanged.
- **Scoped, idempotent cleanup:** runtime handles share one memoized cleanup, browser sessions and
  CLI run cleanups are registered on Effect `Scope`s, and repeated or concurrent cleanup calls run
  the finalizers once.
- **Event streams:** new `fromListener()` turns listener-style emitters into a `Stream` whose
  subscription is released on completion, failure or interruption; `waitForRequest` in the CDP and
  Playwright drivers uses it instead of a manual listener plus timer.
- **No nested Effect runtimes:** isolated browser contexts compose `make*Driver` and `openLink`
  with `yield*`, and coordinator pauses use `Effect.sleep` instead of `setTimeout` promises.
- **Development tooling:** Effect LSP configured once, type-aware oxlint through `@effect/tsgo`'s
  strict preset with a debt ratchet (`.oxlint-debt-baseline.json`), vendored anti-slop Effect
  rules, knip for unused files/dependencies, and Lean 4 proofs plus a differential attribute
  oracle under `verification/lean/` (`bun run lean:verify`).

## 0.39.0

**`spana explore` finds bugs, on web, iOS and Android, plus a bug-bash workflow.**

- `spana explore "<goal>"` now reports **findings** (`issue` / `warning`, with URL and screenshot)
  and an assessment, and writes `report.md` + `report.json` to `--output-dir`. It still emits the
  `.flow.ts` draft (stdout, or `--output`).
- Budget: `--max-steps` (default 8) and `--timeout` (default 10 min; a hung model call is aborted).
  Token use is printed, and cost when the provider reports one.
- `--platform ios|android` with `--device`: the same runtime as `spana test`, and the model sees the
  webview DOM plus the native hierarchy (system sheets included). Not yet run on a real device or
  simulator: please report what you hit.
- `--changed-since <ref>`: explore only what a branch changed; docs/test-only changes are skipped.
- `--session <file>` (web storage state), `--context`, `--json`.
- **Behaviour change:** `spana explore` exits 1 when it finds an `issue`.
- The `spana-testing` agent skill has a **Bug bash** section: charters, parallel explores, triage,
  and a `bugbash`-tagged repro flow per finding (`spana test --grep-invert @bugbash` keeps them out
  of the gate). Docs: `/cli/explore/`.
- The model is told to stop once a finding is clear (with qwen4-35b: 2 steps instead of 8, a fifth of
  the tokens) and can only open links on the origin the run started on; screen text and diffs are
  marked as untrusted data in the prompt.

**Parser fixes (found by new property and mutation tests):**

- Page-source XML (Android, iOS, Appium): the tokenizer **looped forever** on text between tags and
  on a `<!` with no closing `>`, which froze the run. An entity above U+10FFFF (`&#99999999;`) threw
  and failed the whole hierarchy parse; it now stays as text. A tag cut off at the end of the input
  kept its last attribute, and the closing wrapper is now detected.
- An attribute or binary-plist key named `__proto__` from the device is now stored as data instead
  of changing the object's prototype.
- Binary-plist dates round to the nearest millisecond instead of truncating.

**Testing:** fast-check law tests for the XML tokenizer, bplist decoder, selector matching, `safeLink`
and grapheme split, and `bun run --cwd packages/spana mutation` (Stryker) for those modules: mutation
score 48.6% → 88.4%.

## 0.38.1

Follow-up fixes from the `0.38.0` field report (iOS 27 Simulator, Android 16 Emulator, and HarmonyOS):

- **Faster iOS `fill()` after direct HID taps:** removed the unconditional 80 ms initial sleep in
  `waitForFocusAfterHidTap()`; `GET /element/active` is now polled immediately (0 ms delay) with a
  tight 25 ms retry interval, eliminating the ~130 ms per-`fill()` overhead while keeping HID tap +
  WDA typing race-free.
- **HarmonyOS app lifecycle methods:** implemented `app.background()` (`uitest uiInput keyEvent Home`
  - optional foreground restore), `app.activate()` (`aa start -a <ability> -b <bundle>`), and
    `app.state()` (`aa dump -a` → `"foreground" | "background" | "not_running"`) on the HarmonyOS
    driver. Also fixed `app.background()` / `app.activate()` / `app.state()` unsupported-driver error
    messages to report `"not supported on <platform> with the current driver"` instead of
    `"only supported on the web platform"`.
- **HarmonyOS `appPath` install (`bm install -p`):** `hdcInstall()` now pushes the `.hap` to
  `/data/local/tmp/spana_app.hap`, installs via `bm install -p /data/local/tmp/spana_app.hap`, cleans
  up the temp file, and surfaces install errors instead of silently continuing against a stale build.
- **`spana doctor --platform harmonyos`:** reports which target is selected by default when multiple
  `hdc` targets are connected, and probes `http://127.0.0.1:<localPort>/json/version` via temporary
  `hdc fport` when `webDebuggingPort` is configured.

## 0.38.0

First-class **HarmonyOS** driver (`--platform harmonyos`) built on `hdc`, ArkWeb plain CDP over
`hdc fport`, and `uitest`.

### HarmonyOS Driver (`--platform harmonyos`)

- **Transport (`packages/spana/src/device/harmony.ts`):** discovers HarmonyOS emulators and phones
  via `hdc list targets`, installs `.hap` packages (`hdc install`), launches abilities
  (`aa start -a <ability> -b <bundle>` + `-U <url>` deep links), stops (`aa force-stop`), and
  provides `hdc fport` / `hdc rport` TCP forwarding helpers.
- **ArkWeb plain CDP DOM channel:** forwards `apps.harmonyos.webDebuggingPort` via `hdc fport` and
  attaches Spana's standard `CdpDomChannel` (supporting `/json/version`, `/json/list`, CSS
  selectors, `evaluate()`, and secondary in-app ArkWeb sign-in targets).
- **Native `uitest` driver (`packages/spana/src/drivers/harmony/`):** parses `uitest dumpLayout`
  JSON (`[x1,y1][x2,y2]` bounds, cached per step), drives input via
  `uitest uiInput click|doubleClick|longClick|swipe|text|keyEvent`, captures screenshots via
  `snapshot_display -f`, and dismisses system permission/update dialogs via
  `acceptSystemAlert()` / `dismissSystemAlert()`.
- **`spana doctor --platform harmonyos`:** checks `hdc`, connected targets, ArkWeb DevTools port,
  and HAP signing reminder.
- **Docs:** added [HarmonyOS Testing](/guides/harmonyos/) guide (including the in-app ArkWeb sign-in
  proxy note).

## 0.37.1

Fixes every issue reported in the `0.37.0` native iOS/Android field report (Capacitor 9 on Xcode
27.2 iOS 27 Simulator + Android 16 Emulator):

- **Fixed bundled `ios-hid` source lookup in npm installs (`resolveIosHidSourcePath`):** added
  `../ios-hid/SpanaIosHid.swift` relative to `<pkg>/dist/chunk-*.js` so npm installs actually find
  and compile `SpanaIosHid.swift` instead of silently falling back to WDA; added startup logging of
  the active iOS Simulator input engine (`direct HID` vs `WDA fallback`) and verified the source
  path inside `spana doctor`.
- **Fixed HID tap + WDA typing race on iOS system-UI fields:** `inputText()` and
  `replaceFocusedText()` now wait for focus (`GET /element/active`) after a direct HID tap so WDA
  `sendKeys` never fires before the field is focused and the keyboard is up (eliminating duplicated
  first characters and interleaved input on OTP/email sheets).
- **Added WDA `replaceFocusedText()`:** iOS `fill()` now clears the focused element via WDA
  (`GET /element/active` → `POST /element/{id}/clear`) before typing instead of appending to existing
  text, matching Android's `ACTION_SET_TEXT` behavior.
- **Fixed strict Zod config schema parity (`config-schema-parity.test.ts`):** added
  `defaults.disableAnimations`, `apps.*.disableAnimations`, `apps.*.reduceMotion`,
  `apps.*.inputEngine`, `apps.*.tapStrategy`, `apps.*.agentSimDevice`, `engine: "wda" | "agent-sim"`,
  and binary path overrides (`agentJarPath`, `hidBinaryPath`, `hidSourcePath`) to the runtime Zod
  schemas, guarded by an exhaustive `satisfies Required<...>` parity test.
- **Overridable binary paths:** `apps.android.agentJarPath` / `SPANA_ANDROID_AGENT_JAR` and
  `apps.ios.hidBinaryPath` / `hidSourcePath` / `SPANA_IOS_HID_BINARY` / `SPANA_IOS_HID_SOURCE`.
- **Warm Android daemon & Apple licence docs:** logs a clear note when `warmDaemons` keeps Android's
  single `UiAutomation` connection alive (with the stop command), and adds an Apple Xcode/macOS
  licence caution at the top of the Linux iOS CI section.

## 0.37.0

Automatic mobile worker pools for parallel CI scaling and unified cross-platform animation disabling.

### Automatic Mobile Worker Pools (`--workers N`)

- **Linux iOS (`agent-sim pool`):** `discoverDevices()` now discovers running `agent-sim` phones
  (`listAgentSimDevices()`), and `--workers N` automatically checks out additional phones via
  `agent-sim pool take` (releasing them cleanly via `agent-sim pool release` on teardown), routing
  each worker to its own phone.
- **macOS iOS Simulator auto-cloning:** when `--workers N` exceeds the number of booted simulators,
  Spana clones & boots temporary simulators via `xcrun simctl clone` and deletes them on teardown.
- **Parallel mobile runtime initialization:** additional Android & iOS worker runtimes now initialize
  concurrently via `Promise.all` instead of sequentially.

### Unified `disableAnimations`

- **`defaults.disableAnimations: true`:** disables UI animations across every platform with a single
  flag — Web (`instantAnimations`), Android (`window_animation_scale`, `transition_animation_scale`,
  and `animator_duration_scale` set to `0` via `adb shell settings`), and macOS iOS Simulator
  (`ReduceMotionEnabled = 1`). Also configurable per-platform via `apps.android.disableAnimations`
  and `apps.ios.reduceMotion`.

## 0.36.0

Direct `simhid.sock` transport for Linux iOS Simulators, batched WDA session settings, macOS
Simulator Reduce Motion, and updated site benchmarks & Linux Mobile CI docs.

### Linux iOS Simulator (`agent-sim` / `x86Sim`)

- **Direct `simhid.sock` Unix socket transport (`packages/spana/src/drivers/agent-sim/simhid.ts`):**
  streams taps (~42 ms with 40 ms hold, `0.1–0.4 ms` write), swipes, long-presses, pinches, and
  hardware buttons straight to `x86Sim`'s `simhid.sock` with zero CLI process spawn overhead and
  automatic fallback to the `agent-sim` CLI.
- **Exact logical screen size from `sim.env` (`readAgentSimScreenInfo()`):** reads
  `SIMULATOR_MAINSCREEN_WIDTH`, `SIMULATOR_MAINSCREEN_HEIGHT`, `SIMULATOR_MAINSCREEN_SCALE`, and
  `SIMULATOR_DEVICE_NAME` directly from x86Sim's `sim.env` (e.g., exact `402×874` pt on iPhone 17
  Pro) instead of approximating from visible element bounding boxes.
- **Clean relaunch in `launchApp()`:** terminates the target bundle before launching so already-running
  apps start clean instead of foregrounding stale state.

### macOS iOS Simulator & WDA

- **Batched WDA session settings (`WDAClient.configureSessionSettings()`):** combines quiescence,
  `animationCoolOffTimeout: 0`, `boundElementsByIndex: true`, `customSnapshotTimeout: 5`,
  `snapshotMaxDepth`, inline `/elements` attributes, and optional JPEG `screenshotQuality: 2` into
  a single `POST /appium/settings` round trip on session startup.
- **Opt-in Simulator Reduce Motion (`apps.ios.reduceMotion: true`):** writes
  `ReduceMotionEnabled=1` on booted macOS Simulators to skip 350–500 ms push/modal slide animations.
- **Faster Simulator discovery (`firstIOSSimulatorWithApp()`):** single `xcrun simctl list` call
  instead of up to 4 redundant spawns.

### Docs & Comparisons

- Added [Running iOS & Android on Linux CI Runners](/guides/linux-mobile-ci/),
  [Spana vs Appium & WebdriverIO](/compare/spana-vs-appium-webdriverio/), and
  [Spana vs Maestro & Detox](/compare/spana-vs-maestro-detox/), plus updated homepage and
  comparison tables with live-measured Android, macOS Simulator, and Linux `agent-sim` benchmarks.

## 0.35.1

Wave 2 iOS Simulator polish & diagnostics:

- **Direct `simctl` PNG screenshots on macOS Simulators (`fastSimulatorScreenshot`, default `true`):**
  captures lossless Simulator PNGs directly via `xcrun simctl io screenshot` (~127 ms, bypassing
  WDA HTTP/base64 overhead), with automatic fallback to WDA `/screenshot`.
- **Direct HID keyboard & hardware button fixes in `SpanaIosHid.swift`:** fixed
  `IndigoHIDMessageForButton` parameter ordering (`source, op, target`) and added `pressKey` +
  `typeText` (US-QWERTY ASCII → USB HID Usage Page 7) on both IndigoHID (Xcode 15–26) and DTUHID
  (Xcode 27+).
- **`spana doctor` iOS engine checks:** reports `ios-simulator-hid` readiness on macOS and
  `ios-agent-sim` availability on Linux.

## 0.35.0

Major iOS Simulator performance overhaul across all three tiers — portable WDA speedups, direct
macOS Simulator HID injection (`spana-ios-hid`), and Linux iOS Simulator support via
`Developing-Gamer/agent-sim`.

### Direct macOS Simulator HID Injection (`spana-ios-hid`)

- **~10× faster Simulator taps & gestures (`apps.ios.inputEngine`, default `"auto"`):** on macOS
  Simulators, Spana now compiles and caches a tiny 116 KB persistent Swift helper
  (`ios-hid/SpanaIosHid.swift`) that injects touch, double-tap, long-press, swipe, and pinch/zoom
  events directly into the Simulator's HID service (~38 ms live taps, ~244 ms 200 ms swipes on
  iOS 26.4 Simulator vs ~350–500 ms through WDA/XCTest), with automatic fallback to WDA if
  unavailable.
- **Dual Xcode 15–26 & Xcode 27+ transport support:** inspects `CoreSimulator`'s `CFBundleVersion`
  at runtime and uses `SimDeviceLegacyHIDClient` (`IndigoHID`) on `< 1155.4` (Xcode 15–26) and
  `dtuhidd` XPC (`com.apple.coredevice.feature.remote.hid.digitizer`) on `>= 1155.4` (Xcode 27+).
- Configurable via `apps.ios.inputEngine: "auto" | "hid" | "wda"`.

### Portable iOS WDA Speedups (Simulators & Physical Devices)

- **W3C `POST /actions` tap by default (`apps.ios.tapStrategy: "actions" | "wda"`):** uses W3C
  pointer actions (`XCSynthesizedEventRecord`) instead of `/wda/tap`, automatically falling back to
  `/wda/tap` on older WDA builds that return 404/unknown command.
- **Per-session `getWindowSize()` cache:** eliminates redundant `GET /window/size` HTTP round trips
  before every `swipe()` and `hideKeyboard()`, invalidating automatically on session reset or
  `setOrientation()` (while liveness/readiness probes still bypass the cache).
- **Configurable WDA JPEG screenshots (`apps.ios.screenshotFormat: "png" | "jpeg"`):** opt into
  `"jpeg"` to configure WDA `screenshotQuality: 2` once per session for faster screenshot transfer.

### Linux iOS Simulator Driver (`agent-sim`)

- **Native `agent-sim` driver (`apps.ios.engine: "auto" | "wda" | "agent-sim"`,
  `apps.ios.agentSimDevice`):** drives iOS Simulators on x86-64 Linux via
  [`Developing-Gamer/agent-sim`](https://github.com/Developing-Gamer/agent-sim) (`x86Sim`),
  mapping `agent-sim snapshot --json` elements (native + WebKit WebContent) onto Spana's
  `XCUIElementType*` element model so existing iOS selectors work unchanged.

## 0.34.2

Further Android lean-agent speedups (verified live on Android emulator), configurable input sync and
screenshot format, and multi-client socket handling.

### Lean Android Agent

- **Async input injection by default (`apps.android.syncInput`, default `false`):** `tap`,
  `doubleTap`, `longPress`, and `swipe` now pass `sync = false` on `ACTION_UP` so gestures avoid
  Android's ~1 s synchronous input-dispatcher wait (250 ms swipe dropped from ~1,366 ms to ~303 ms;
  tap ~56 ms). Set `apps.android.syncInput: true` if a device needs synchronous input waits.
- **Configurable screenshot format (`apps.android.screenshotFormat: "png" | "jpeg"`,
  `screenshotQuality: 10–100`):** defaults to lossless `"png"`; opt into `"jpeg"` (default quality
  `80`) for ~6× faster screenshot encoding (~70 ms vs ~410 ms) and ~2× smaller payloads.
- **Warm daemon reuse for `android-agent`:** `execution.warmDaemons.enabled: true` now reuses a
  healthy warm `SpanaAgent` over TCP `ping`, cutting startup from ~360–1,040 ms to ~6 ms.
- **Concurrent client connections in `SpanaAgent.java`:** each accepted TCP client now runs on its
  own daemon thread with synchronized `UiAutomation` access so health probes never block an active
  session.

## 0.34.1

Fixes five native iOS & Android regressions reported on `0.34.0`, plus accurate driver naming in
HTML reports and an iOS WebView check in `spana doctor`.

### Fixes

- **Android lean agent on Android 16 (`SpanaAgent.java` + rebuilt `spana-android-agent.jar`):**
  call `Looper.prepareMainLooper()` in `main()` before `UiAutomation` connects so
  `AccessibilityInteractionClient` no longer hits an NPE on `Looper.mQueue` when launched via
  `app_process` (agent now starts cleanly with ~13 ms ping instead of falling back to UiAutomator2).
- **iOS `launchApp()` after `killApp()` / `stopApp()`:** track an `appStopped` flag (tested via
  pure `canFastResetLaunch()`) so a killed app always performs a real native launch even while the
  simulator `webinspectord` Unix socket stays connected.
- **iOS `_rpc_applicationUpdated:` handling:** parse `_rpc_applicationUpdated:` like
  `_rpc_applicationConnected:` in both binary and XML `webinspectord` frames so relaunched app
  processes are always picked up.
- **iOS `evaluate()` with multi-statement program strings:** when a raw string script fails inside
  the 1-RTT expression wrapper with a `SyntaxError`, retry once as-is and return its completion
  value directly (never retrying a function's own `SyntaxError`).
- **iOS `acceptSystemAlert()` / `dismissSystemAlert()` settle verification:** poll `GET /alert/text`
  (up to 1.5 s) after accepting/dismissing and retry up to 3 times if the alert was still animating
  in; throws if the alert never clears instead of returning `true`.
- **HTML report `driverName` & `spana doctor` iOS WebView check:** HTML reports now show the actual
  engine used (`Spana Android Agent` vs `UiAutomator2`); `spana doctor` now reports
  `ios-webview-inspectable` for booted simulators.

## 0.34.0

Native iOS & Android performance, Xcode 27 / Android 16 compatibility, and Spana's new **lean
on-device Android agent** (`spana-android-agent.jar`, 10.9 KB DEX launched via `app_process` with
automatic fallback to UiAutomator2).

### Lean Android Agent (`apps.android.engine`)

- **New zero-APK on-device Android automation agent (`spana-android-agent.jar`):** launched via
  `app_process` over persistent NDJSON TCP (`TCP_NODELAY`), eliminating UiAutomator2's two-APK
  install, JUnit runner startup, and XML serialization overhead.
  - Direct JSON accessibility hierarchy (`parseAndroidAgentHierarchy`) and 1-RTT on-device
    `findElements` queries.
  - Direct `MotionEvent` / `KeyEvent` injection for taps, double-taps, long-presses, swipes,
    multi-touch, and keys.
  - Atomic `ACTION_SET_TEXT` focused text replacement, direct PNG screenshots, 1-call system alert
    handling, and clean `UiAutomation.disconnect()` on exit.
- **Automatic fallback (`apps.android.engine: "auto" | "agent" | "uiautomator2"`):** defaults to
  `"auto"`, which tries the lean Android agent first and falls back seamlessly to Appium
  UiAutomator2 if unavailable.

### iOS Simulator & WebKit Inspector

- **Xcode 26/27 simulator detection:** `listIOSPhysicalDevices()` now skips booted simulators
  reported by `xcrun devicectl` (`reality: "simulated"` / `transportType: "sameMachine"`).
- **Modern `webinspectord` protocol:** added a zero-dependency `bplist00` binary plist decoder,
  `launchd_sim` Unix socket discovery via `ps` + `lsof`, `PID:<n>` ↔ `bundleId` application
  mapping, and modern WebKit `Target.sendMessageToTarget` / `Target.dispatchMessageFromTarget`
  framing.
- **Persistent inspector socket across relaunches:** `killApp()` detaches the active page without
  closing the simulator `webinspectord` socket, preventing idle-out reconnect stalls.
- **1-RTT sync + async `Runtime.awaitPromise` evaluate:** synchronous expressions return in a
  single round trip; Promises are parked and awaited via `Runtime.awaitPromise`.
- **1-RTT `systemUI` predicate finds with inline attributes:** configures
  `shouldUseCompactResponses: false` and `elementResponseAttributes` once per WDA session so
  `systemUI({ accessibilityLabel })` and `systemUI({ type })` resolve without a full `/source`
  dump or follow-up attribute calls.
- **WDA `launchArguments` & `defaults.typingFrequency`:** `launch({ launchArguments })` now maps
  to `-Key value` on both WDA and `simctl launch` paths; added `defaults.typingFrequency` (default
  `25`).
- **Stale WDA cleanup & faster startup polling:** terminates stale
  `com.facebook.WebDriverAgentRunner.xctrunner` before starting WDA and polls `/status` every
  250 ms.

### Android & Cross-Platform Native

- **Strict app-PID WebView CDP socket selection & zero `adb forward` leaks:** when `packageName`
  is known, Android WebView CDP polls up to 5 s for the app's own `webview_devtools_remote_<pid>`
  socket (never falling back to Chrome) and removes forwards before force-stopping.
- **1-call Android native `fill` & focus-skip:** UiAutomator2 uses `POST /keys` with
  `replace: true` (`ACTION_SET_TEXT`), and native `fill()` skips the focus tap when the element is
  already focused.
- **Android 16 hidden-API policy & clean teardown:** UiAutomator2 setup relaxes
  `hidden_api_policy*` for Android 16 (API 36), polls `/status` every 250 ms without a 2 s sleep,
  and force-stops `io.appium.uiautomator2.server(.test)` + restores settings on exit.
- **Unified `pressKey` table & iOS `{ text }` on buttons:** `Enter`, `Tab`, `Backspace`, `Space`,
  and `home` work consistently on iOS and Android (unsupported keys now throw instead of silently
  no-oping); non-input iOS elements fall back to `label` for `{ text }`.
- **New `App` methods & selectors:** added `app.acceptSystemAlert()`, `app.dismissSystemAlert()`,
  `app.background()`, `app.activate()`, `app.state()`, and cross-platform
  `systemUI({ type: "textField" | "secureTextField" | "button" | "switch" | "link" | "text", nth })`.
- **No unconditional WebView reloads, faster `isVisible`, and CLI/suite fixes:** `launchApp()` no
  longer reloads a live WebView unless `clearState` is set; `isVisible()` skips timeout hierarchy
  diagnostics (`diagnoseOnTimeout: false`); `suite.afterAll` now runs on the last selected flow
  under `--grep`; `--device` and `--devices` are listed in `spana test --help`.

## 0.33.0

`engine: "obscura"` polish from `uts-one` 0.32.0 feedback, plus regression test coverage for the
per-tab WebAuthn virtual authenticator fix shipped in 0.32.0.

### `engine: "obscura"`

- **Taps skip the `elementFromPoint` hit-test and post-tap moving-target guard by default**
  (`defaults.checkHitTest: false` on `engine: "obscura"`). Because obscura does not render or run a
  layout/paint animation loop, `elementFromPoint` and the post-click `checkTapGuard()` evaluate only
  added 70–380 ms per tap (especially on links that start a navigation).
- **Custom CA support via `execution.web.caCertPath`:** forwards the given PEM CA bundle to the
  obscura child process as `SSL_CERT_FILE`, so local HTTPS stacks with a dev CA work directly from
  `spana.config.ts` (obscura's rustls stack has no CDP Security domain for ignoring certificate
  errors).
- **One-time `axe-core` fidelity warning:** running `accessibilityAudit()` or
  `toPassAccessibilityAudit()` on `engine: "obscura"` now logs a one-time warning that only DOM/ARIA
  rules are verified and layout-dependent checks (`color-contrast`, `target-size`, computed
  visibility) require Chromium. Documented `caCertPath`, `document.fonts`, and `axe-core` limits in
  the configuration and fast-flows guides.

### Tests

- Added mock-CDP and live-Chromium regression tests for per-tab WebAuthn virtual authenticator
  tracking across `newTab()`, `switchToTab()`, `closeTab()`, and hot-cache `beginFlow()` resets.

## 0.32.0

Released through the client canary. `engine: "obscura"`: Spana starts the obscura light engine
itself (one process per worker, checksum-pinned install), and on the benchmark catalog flow it runs
in about 120 ms against about 210 ms on Chromium. Faster everywhere: `back()`/`forward()` settle in
20 ms instead of 80 ms, a run never opens more workers than flows, and the CLI starts about 50 ms
sooner on Node through its compile cache. New: web-app performance profiling (`spana test --profile`).

### Behaviour changes

- **`back()` and `forward()` settle in 20 ms, not 80 ms,** on the Direct CDP engine (also
  `engine: "obscura"`). After a history step Spana still waits while the page keeps changing its
  DOM (up to 400 ms), but a quiet page now counts as settled after 20 ms without changes. Every
  `back()` used to take at least 80 ms. On the benchmark catalog flow `back()` went from 86–89 ms
  to 25–31 ms on Chromium and on obscura, and the whole flow from about 270 ms to about 215 ms.
  `spana_back` and the `back` step of `spana_batch` get the same speed-up.
- **The CLI starts about 50 ms sooner on Node** (22.1+): `dist/cli.js` now turns on Node's module
  compile cache (`module.enableCompileCache()`, in the OS temp folder) before it loads the rest of
  Spana, so V8 does not compile Spana's ~6 MB of modules again on every run. One flow on the Mac:
  about 170 → 125 ms before the first browser command, about 388 → 345 ms in total. The first run
  after an install fills the cache. `NODE_COMPILE_CACHE` and `NODE_DISABLE_COMPILE_CACHE=1` work
  as usual. Under Bun nothing changes (Bun started the same run in about 290 ms).
- **A run never starts more workers than it has flows.** The default (half the cores, since 0.29)
  applied to a 1-flow run too, and each web worker opens its own context and page: one flow on a
  32-core machine opened 16 pages. Now it opens one (`spana test` of one flow on obscura: about
  466 → 417 ms; on Chromium 15 fewer pages).

### Web-app performance profiling

- **`spana test --profile`** collects web performance data while flows run (LCP, INP, CLS, TTFB,
  long tasks, DOM size, asset sizes, slow API calls) and writes `.spana/perf-report.json`. Budgets
  go under `profiling` in the config (`failOnBudget` fails the run when one is exceeded); the MCP
  tool `spana_perf_report` reads the report.

### `engine: "obscura"`

- **Spana starts the [obscura](https://github.com/h4ckf0r0day/obscura) light engine itself** and
  drives it over the Direct CDP path: `execution.web.engine: "obscura"`, or per project in `use`.
  It is never warm; the run (or the `spana mcp` session) stops it, also on stdin close and SIGTERM.
- **`spana install obscura`** downloads obscura 0.2.8 for Linux, macOS (x64, arm64) or Windows x64
  and refuses it unless its SHA-256 matches the one pinned in Spana. Without the binary (installed
  or on PATH) the run fails with that hint; it never falls back to Chromium. `spana doctor` checks it.
- Spana starts it on `127.0.0.1` with `--allow-private-network`, so it reaches `localhost` sites.
  obscura picks its own port (`--port 0`) and reports it in `--ready-file`; Spana only accepts a
  record that names the process it started.
- **One obscura per worker** (`maxContextsPerBrowser` defaults to 1 on this engine). obscura runs
  each CDP connection on its own thread, but Spana multiplexes the contexts of one browser over one
  connection, so workers on one obscura waited for each other: 8 flows on 8 workers took about
  1.03 s against 0.5 s with one obscura each (Chromium: about 0.51 s).
- **Taps on obscura skip the one-frame stability wait** (`defaults.actionStableFrames` is 0 there
  unless the config or `SPANA_ACTION_STABLE_FRAMES` sets it). obscura draws nothing, so its
  animation frame is a plain 17 ms timer; the hit-test guard still checks every tap. On the
  benchmark catalog flow the 4 taps went from about 120 ms to 38 ms and the flow from about
  220 ms to 120 ms (Chromium: about 210 ms). `spana mcp` sessions keep the 1-frame wait.
- Checked: the reference flow passes and a wrong price fails, with 1 and 4 workers (Linux) and on
  macOS arm64; a config with an obscura project and a Chromium project runs both in one
  `spana test`. An agent session through `spana mcp` peaked at 66 MiB in total (Spana's Node
  49 MiB + obscura 13 MiB), against about 232 MiB on Chromium.

## 0.31.0

Released through the client canary. Scheduling for large suites (exclusive flows, resource locks,
`runAfter` phases, per-project `workers`, per-worker hooks), labeled waits in the time-sink report,
offline that reaches workers and service workers, and fixes from uts-one's 0.30.0 run.

### Behaviour changes

Check these when upgrading:

- **A failed project only skips the projects that depend on it** (list it in `dependencies`).
  Before, any failure stopped every later wave. Projects with `runAfter` are never skipped.
- **The content of a closed `<details>` is hidden,** as in Playwright: `isVisible`,
  `toBeVisible`, actions and `getByRole` no longer treat it as visible. Open it first (tap its
  `<summary>`).
- **Emulation is reset between flows in the default context handling** (no `contextIsolation` /
  `freshContextPerFlow`): network conditions (offline), viewport/touch, locale, user agent, color
  scheme / reduced motion, timezone, geolocation and permissions no longer carry over to the next
  flow on a worker. A flow that relied on a previous flow's emulation must set it itself.
- **`defaults.workers: N` now runs N flows in parallel in a run without projects** (also with
  `--shard`). Before, only `--workers` did, so such runs were serial. Set `defaults.workers: 1`
  to keep them serial.
- **Direct CDP starts Chromium without its startup `about:blank` window** (`--no-startup-window`).
  Spana drives its own browser contexts, so the window only cost a renderer. A client of
  `launchDirectCdpBrowser()` that wants a page in the default context passes `startupWindow: true`.
- **Headed runs (`gpu: "hardware"`) add `--enable-unsafe-swiftshader`,** as Playwright does: on a
  host without a usable GPU (Xvfb, VMs) WebGL falls back to software and the GPU process uses
  ~10 MiB less. A real GPU is still used first.

### Scheduling: exclusive flows, locks, phases, per-worker setup

Asked for by a 424-flow suite (8 shards × 4 workers) that polled its own lock for 23 flows that
change instance-wide settings, which showed as ~100 s of idle per shard.

- **`exclusive: true` and `locks: ["instance:acme"]` on a flow**, or by tag in the config:
  `scheduling: { exclusiveTags: ["@exclusive"], locks: { "@settings": ["instance"] } }`. Flows
  sharing a lock never overlap; a worker takes the next flow that conflicts with nothing running
  instead of idling. Exclusive flows run alone, all in one window at the start of the pool, so the
  pool is never drained for them. In a simulation of the scheduler (53 flows, 3 exclusive,
  4 workers, 200 runs) the window took 493 s against 529 s for draining per exclusive flow; the
  bound with no drain at all is 490 s. Locks hold across the run's workers, its worker processes
  (they claim from the parent's queue, which owns the locks; a process that dies gives its locks
  back) and projects running in one wave. They do not hold across `--shard` jobs.
- **Project `runAfter: ["main"]`**: run after `main` whether it passed or not (an ordering, not a
  condition). The run still exits 1 if anything failed. **Project `workers: 1`** sets the workers
  for one project (in a wave shared with other projects it caps that project's share).
- **`hooks.beforeWorker({ workerIndex, workerCount, parallelIndex, platform, project })` and
  `hooks.afterWorker`**: once per worker, before its first flow and after its last, in every
  worker process (with projects: once per worker per project). A failing `beforeWorker` fails the
  flow that worker took, and the worker stops; the others go on. Flows already had
  `ctx.workerIndex`. Worker processes now get `SPANA_WORKER_COUNT`, and `SPANA_WORKER_INDEX` when a
  process runs one worker (`--processes` equal to `--workers`).

### Fixed

- **`defaults.workers: N` in the config now runs N flows at once in a run without projects.** Only
  `--workers` made that run's in-process pool parallel, so `defaults.workers: 4` ran one flow at a
  time (projects, worker processes and the 0.29 default of half the CPUs were not affected). One
  resolved count (`--workers`, else `defaults.workers`, else half the CPUs on a headless local web
  run) now drives every path; `defaults.workers: 1` stays serial.

### Fixes from uts-one's 0.30.0 run

- **`setOffline` / `setNetworkConditions` now reach workers and service workers,** as
  Playwright's `context.setOffline` does. They reached only the page: a fetch from a Web Worker,
  or a page fetch that a service worker answers with its own `fetch()`, still got through while
  the page said `navigator.onLine === false`. That is how a "A offline, B online, A back online
  wins" flow passed on Playwright and failed on Spana. A worker that starts while the page is
  offline starts offline. Offline stayed in its own context in every case we tried (16 workers
  on one browser, two contexts per flow).
- **A flow that ends offline no longer leaves the next flow offline.** With the default context
  handling (no `contextIsolation` / `freshContextPerFlow` set), `beginFlow` reset none of the
  flow's emulation: network conditions, viewport/touch, locale, user agent, color scheme / reduced
  motion, timezone, geolocation and permissions carried over to the next flow on that worker
  (the next flow failed with `net::ERR_INTERNET_DISCONNECTED`). They are now reset as with
  `contextIsolation: "hot-cache"`.
- **The content of a closed `<details>` is not visible,** as in Playwright. Chrome hides it with
  the `::details-content` slot of the UA shadow tree, which no ancestor style shows, so Spana's
  `isVisible`, `toBeVisible`, actions and `getByRole` counted it as visible. Visibility now starts
  with `Element.checkVisibility()`, like Playwright's. A tap on such an element fails with
  "inside a closed <details> (open it first, e.g. tap its <summary>)".

### Labeled waits in the time-sink report

- **`timeSink.scope(label, fn)` and `waitUntil(label, fn, { timeout, interval })`** (exported from
  `spana-test`) put a wait you mean (a shared lock's poll loop, a backend job) under its own label
  instead of "fixed sleeps". One uts-one shard had 98.6 s of its 101.7 s idle time in such
  loops, which hid the sleeps worth removing. The console prints
  `labeled waits 62.2s (61%): lock 51.0s (×40), backend job 11.2s (×12)`, and the JSON has
  `timeSinks.waits` / `labeledWaitMs` (per flow in `timings.sinks`). Labeled waits are not idle
  time.
- **`--reporter time-sinks[:<file>]`** writes only the time-sink report to its own JSON file
  (default `<outputDir>/time-sinks.json`), e.g. to collect it from every CI shard. The JSON
  reporter has had it as `timeSinks` in `runComplete` since 0.29; the reporters page now says so.
- **`isVisible(sel, { timeout })` that waited its whole timeout gets its own hint:** Playwright's
  `isVisible` ignores the timeout and answers at once; Spana's waits for the element. Drop the
  timeout in ported code, or use `expect().toBeVisible()` when you mean to wait. The docs said
  `isVisible` waited 1000 ms by default; it answers at once without a timeout.

### One browser for many contexts holds up on a CPU-bound host (no change)

uts-one saw per-test time rise more on Spana than on Playwright from 4 to 12 workers per 16-core
runner. We measured whether sharing one browser among up to 16 contexts (the 0.29 default) is
the cause: a JS-heavy app (each flow loads lists, a detail panel and a report, ~0.2 s of page
script each) against a 16-process CPU-burning backend, 120 flows, everything pinned to 16 cores
with `taskset`, hot-cache, 2 runs each. Per-flow time, one browser / 4 per browser / one per
worker: 4 workers 1.29–1.35 / 1.34–1.43 / 1.27–1.34 s, 8 workers 1.35–1.46 / 1.32–1.37 /
1.29–1.36 s, 12 workers 1.38–1.47 / 1.41–1.42 / 1.39–1.43 s (host 83–85 % busy). Oversubscribed
(12 workers on 8 cores, 100 % busy): 2.27–2.35 s with one browser, 2.23–2.27 s with twelve. The
browser and GPU processes used under 3 % of Chrome's CPU in every run; renderers did the rest,
and one renderer per context is the same either way (one browser starts fewer: 36 vs 46). The
difference is within run-to-run noise, so `maxContextsPerBrowser` keeps its default of 16. The
rise at 12 workers in that suite comes from the shared CPU (their backend first), not from
browser sharing.

### Leaner Chromium

Same agent task as 0.30.0 (15 clean interleaved runs each, jarvis-linux): **6.8 s, 1.37 s CPU,
361 MiB** on Chromium (0.29.0: 12.3 s, 1.78 s, 428 MiB; BrowserOS neo: 11.6 s, 2.25 s, 497 MiB).
No startup window saved ~50 MiB, the SwiftShader fallback ~10 MiB. With
[obscura](https://github.com/h4ckf0r0day/obscura) behind `cdpUrl` the same agent run took 6.9 s,
0.83 s CPU and 194 MiB (see the agent docs).

## 0.30.0

Released through the client canary. Faster AI agents over `spana mcp` (compact screens,
`spana_back`, `spana_batch`), `excludeTags` to route flows between projects, view transitions that
no longer slow web runs down, and no false "lost its CDP connection" on a loaded host.

### Behaviour changes

Check these when upgrading:

- **`spana_observe` and `spana_session_start` return compact text, not JSON.** The screen is
  `url`, `title`, then one line per element (`role "label" {selector}`). Pass
  `format: "json"` to `spana_observe` for the old objects. A client that parses the JSON must
  change.
- **`spana mcp` web sessions use the `spana test` browser path,** not `playwright-core`: the
  `spana.config.ts` in the server's working folder applies (Direct CDP by default,
  `chromiumSandbox`, `headless`, `args`, …); tool arguments win over the config. With no config
  this is `chrome-headless-shell` without the sandbox, Spana's documented default.
- **MCP sessions do not leave a warm browser behind** unless the config sets
  `warmBrowser: true`; a stopped session, a closed stdin, SIGTERM and SIGINT close the browser.
  (`spana_run_flow` runs `spana test`, which keeps its own default warm daemon.)
- **Direct CDP launches Chromium with Playwright's memory flags:**
  `--disable-component-extensions-with-background-pages`, `--disable-field-trial-config` and
  Playwright's `--disable-features` list (adds `HttpsUpgrades`, `PaintHolding`,
  `ThirdPartyStoragePartitioning` and others). A `--disable-features` in your `args` replaces the
  whole list, as before.
- **`cdpUrl` now works for `web`.** It attaches to an open browser and drives its current tab in
  the default context, so that browser's logins apply; stopping the session leaves it open.

### Faster agents over `spana mcp`

An AI agent (claude-opus-5-5, Claude Code 2.1.319) doing a 6-step catalog task through
`spana mcp` took **10.1 s instead of 12.5 s** against 0.29.0 (15 interleaved runs each, IQRs do
not overlap). The time saved is model time (8.7 s vs 11.4 s): screens are about 5× smaller, so
there is less to read and to write (677 vs 995 output tokens).

- **Compact screens** (above). Repeated `testID`s get `nth`, so the agent can pick "the third
  result" without a second look.
- **`spana_back`**, and **`observe: true`** on `spana_tap`, `spana_fill`, `spana_open_link` and
  `spana_back`, so an action and the next screen take one call.
- **`spana_batch`** runs several steps in one call with the waits of a `.flow.ts` and records each
  one. Its `assert_text` step records `toContainText`, so exported tests can check values.
- The `initialize` reply carries short instructions on how to need fewer model turns.
- **stdout carries only JSON-RPC.** Output from `spana_run_flow` used to land on stdout and break
  the client's message stream (Node and Bun); it now goes to stderr.

Second round (same task, 15 interleaved runs each, jarvis-linux): **7.4 s** against 12.5 s for
0.29.0 and 11.8 s for BrowserOS neo 0.52.1.1, all 15/15.

- **`spana_batch` takes an `observe` step** that adds the screen at that point to the result. The
  agent opened a result, read it, went back, opened page 2 and its first result in one call:
  4 model requests instead of 7.
- **Memory and CPU back at 0.29 levels or lower:** peak 422 MiB (0.29.0: 423), local CPU 1.50 s
  (0.29.0: 1.82). Before the launch-flag fix (above) Direct CDP ran two component-extension
  service workers, field-trial features and extra renderers, about 110 MiB more.

### Projects

- **`excludeTags`** on a project leaves out flows with any of those tags. With `tags` on another
  project it routes tagged flows to a different engine, e.g. simple flows to a light CDP engine
  (see the fast-flows guide).

### Fixed

- **`execution.web.instantAnimations` now covers view transitions.** `document.startViewTransition`
  (TanStack Router's `defaultViewTransition`, Astro, Next) animates `::view-transition-*`
  pseudo-elements, which the `*` rule did not match, so every navigation still ran its full
  transition and the next action waited it out. The injected style now also sets
  `::view-transition-group(*)`, `-image-pair(*)`, `-old(*)` and `-new(*)` to 0.001 ms (in a rule of
  its own, so browsers without view transitions keep the element rule), and animations a page starts
  on those pseudo-elements with the Web Animations API are finished once the transition is ready.
  An action that finds a view transition running under `instantAnimations` skips it
  (`skipTransition()`; the DOM is already updated). Both engines. 100 router transitions with
  4 workers: median 394 → 72 ms (Direct CDP), 362 → 57 ms (Playwright).
- **An action no longer waits out a view transition that stopped making progress.** In headless
  Chrome a view transition's animations can sit at their start (no frames) until Chrome's ~4 s
  fallback, and a tap or fill held back by the transition waited all of it. When the
  `::view-transition` animations make no progress for 750 ms, the action skips the transition and
  goes on. A transition that runs is still waited for.
- **A busy browser was declared lost under heavy host load.** 0.29.0's connection-lost check
  (after a command timeout, ask the browser `Browser.getVersion`) failed every flow on the worker
  with "spana lost its CDP connection to the browser" when one probe got no answer within 5 s. A live
  browser on a loaded host can answer later, and a stalled Node event loop fires the probe's timer
  before it reads a reply already waiting on the socket. The probe now tries three times (5, 10 and
  15 s), and any message from the browser during an attempt (a late reply or an event) counts as
  alive. A closed CDP socket (browser exited, crashed or was killed) still fails the flow at once;
  a browser that really stopped answering is now declared lost after up to 30 s instead of 5 s.

## 0.29.0

Released through the client canary. Faster parallel web runs (Chrome's GPU process no longer
composites in software), a report of where flow time went, and fixes from a large real-world
suite: shards no longer drop or duplicate flows, and a lost browser no longer hangs the run.

### Behaviour changes

Check these when upgrading:

- **Headless web runs are parallel by default.** A headless, web-only run with local execution (not
  a cloud or Appium grid; CI machines included) and without `--workers` or `defaults.workers` now
  uses **half the logical CPUs** (was 1), like Playwright. Native, headed, `--watch` and
  `--debug-on-failure` runs stay serial; an explicit `--workers` or `defaults.workers` always wins.
  **A suite whose flows cannot overlap** (one shared
  account, database rows or server state that one flow changes and another reads) **must set
  `defaults.workers: 1`** in `spana.config.ts`, or pass `--workers 1`.
- **`gpu: "auto"` (the default) is `"swiftshader"` in headless runs** instead of `"disabled"`, so
  WebGL works without config. A page that creates no WebGL context costs the same as before. Set
  `gpu: "disabled"` to get the old behaviour.
- **Direct CDP puts up to 16 worker contexts in one browser** (`maxContextsPerBrowser`, was 4); see
  below.
- **`--shard` no longer reads `.spana/last-run.json`.** Shards are planned only from inputs every
  shard shares (the flow list and `--timings <file>`), so the split is the same on every machine.
  Pass `--timings` (written by `--write-timings`) for duration-balanced shards. Each shard prints a
  `shard plan` id; every shard of one run must print the same one.

### Faster parallel web runs (no more software-GL compositing)

- **`gpu: "swiftshader"` no longer GPU-composites every frame in software.** spana passed
  `--use-gl=angle --use-angle=swiftshader`, which also turns on GPU compositing and GPU raster, both
  run through SwiftShader (software GL) in Chrome's single GPU process. That process then redrew
  every animated frame of every page: on sokhem's 468-flow suite it averaged 6.5 cores at 4 workers
  (Playwright's: ~1) and capped near 15 cores, so the suite stopped scaling at ~16 workers. spana now
  adds `--disable-gpu-compositing --disable-gpu-rasterization`: WebGL/WebGPU still render on
  deterministic SwiftShader, pages are composited on the CPU like Playwright's default and
  `--disable-gpu`, and screenshots match those byte for byte. On sokhem, 4 workers: GPU process
  6.5 → 0.55 cores mean; 24 workers: 21 s with every WebGL map flow passing, the speed of
  `gpu: "disabled"` (which fails them). sokhem's 6 visual baselines (recorded with the old flags)
  still pass.
- **Direct CDP puts up to 16 worker contexts in one browser by default** (`maxContextsPerBrowser`,
  was 4). Without the compositing cost one browser keeps up: at 24 workers one browser ran as fast
  as 3 or 6 and used the least CPU.

### Where flow time went: the time-sink report

Profiling two real suites flow by flow showed most of their time was the test code's own idle
waits, not the app or spana: in sokhem's 468 flows, 56% of summed flow time was fixed timers (an
image-decode race that sat out 5 s on lazy offscreen logos, 500 ms sleeps); in lingo's 138 flows,
69% was ~120 Node `sleep()` calls. Removing them halved sokhem's run (84 → 46 s at 4 workers;
18.7 s at 24 workers). Nothing in spana's output showed it.

- **Every run now ends with where the flow time went**, when the suite has at least 1 s of idle
  time: fixed sleeps, waits that ran to their timeout, slow `app.evaluate` calls, navigation,
  actions, assertions and the rest, and the 10 most idle flows, each with a one-line fix hint
  ("replace sleep(500) at tests/mobile.flow.ts:42 (×4) with an expect() on what it waits for").
- **Fixed sleeps** are Node timers the flow body or `beforeEach` awaits: `setTimeout`,
  `node:timers/promises` and `Bun.sleep`, counted once when they overlap. Timers under 20 ms,
  timers cleared before they fire and spana's own timers inside `app` / `expect` calls do not count.
  The site is the line in the flow file (the caller of a `sleep()` helper, not the helper).
- **Waits that ran to their timeout**: an `app` / `expect` call that failed with a timeout (and that
  the flow caught), or `isVisible(sel, { timeout })` that returned `false` after the whole timeout.
- **Slow evaluate**: an `app.evaluate` of 1 s or more, almost always a wait inside the page.
- JSON reports get a `timeSinks` field on the run summary, and each `FlowResult.timings` gets
  `sinks` (the buckets and the idle sites). `buildTimeSinkReport()` / `formatTimeSinkReport()` are
  exported for custom reporters.
- Cost: one AsyncLocalStorage lookup per `setTimeout` while flows run and one captured stack per
  top-level `app` / `expect` call and per tracked sleep. `SPANA_TIME_SINKS=0` turns the tracking and
  the console section off.

### `app.waitForImages()`

- **New: wait until the page's images have loaded and decoded, skipping `loading="lazy"` images
  outside the viewport** (and lazy images that are not rendered). The browser loads those only when
  they are scrolled to, so a wait for them sits out its whole timeout: sokhem's accessibility flows
  raced `img.decode()` of every incomplete image against a 5 s timer, and two lazy partner logos
  below the fold made each of 14 flows wait the full 5 s (70 s of 335 s). On a timeout the error
  names the images still loading. `includeLazy: true` waits for every image. spana had no built-in
  image wait before (screenshots, `toMatchScreenshot` and accessibility audits do not wait for
  images), so nothing else changes.

### Fixed

- **`--shard` dropped or duplicated flows.** Shards were partitioned with hints from the local
  `.spana/last-run.json`, which each shard rewrites with only its own flows. Shards run one after
  another on one machine (or with a per-shard CI cache) computed different partitions, so flows
  landed on no shard or on two and the totals came out short with no message. See "Behaviour
  changes".
- **`--shard i/N` was ignored in configs with `projects`** (including `--project <name>`): every
  shard ran every flow. Shards now partition the flows of all selected projects together, each flow
  on exactly one shard, and print the shard plan id. Setup (`dependencies`) and teardown projects
  run in full on every shard that has flows. Found on lingo (`--project chromium`).
- **A run never reports fewer flows than it ran.** An exception from the flow engine or a reporter
  fails that flow instead of killing the worker; `bail` inside a serial group reports the rest as
  skipped; a worker process that dies fails the flows it claimed with its exit reason; and any flow
  left without a result is reported failed with a reason, so the run exits non-zero.
- **A lost browser connection fails the flow at once, and the next flow gets a new browser.** When
  the browser-level CDP WebSocket closed mid-flow (browser killed, crashed, OOM), each step
  reconnected to the dead endpoint and waited out its own timeout, and every later flow on that
  worker did the same: one lost browser could hang a run for many minutes. Now every in-flight and
  later command fails with `Browser connection lost: …` (classified `device-disconnected`), wait
  loops stop retrying, and spana-launched Direct CDP browsers are relaunched for the next flow.
- `--write-timings` wrote nothing when the run split into several OS processes (more workers than
  `maxWorkersPerProcess`, 8 by default).
- `runTestCommand({ cwd })` with several OS processes started the children in the parent's
  directory, so they loaded another config's flows and ran none.

### Added

- **A warning when a tap runs inside `expect(fn).toPass()`.** `toPass` runs its callback again after
  each failed check, so a tap that worked before an early check is applied twice (a wizard skips a
  step). spana prints one warning per action for `tap`, `tapXY`, `doubleTap`, `longPress`,
  `longPressXY` and `mouse.click` inside `toPass`.

### Performance

- **`blockResources` no longer pauses unblocked requests on the Playwright engine.** It blocked with
  `context.route("**/*")`: every request paused for a round trip to Node, and Playwright disables
  the HTTP cache while a route is set. On Chromium it now uses `Network.setBlockedURLs` per page,
  like Direct CDP. 150 images, 6 fonts, 150 API calls: 75 → 41 ms per load (warm cache), 425 → 397 ms
  (slow uncached assets).

### Docs

- The fast-flows guide and the fastest-path page show per-option results from a 424-flow, 7-app
  suite (`instantAnimations` −6 % per test; `failFastWhenIdle`, `actionStableFrames: 0` and
  `fillVerifyMs: 0` gave nothing measurable; `blockResources` only for suites that never check
  images or fonts). The CI guide explains the shard plan id and no longer says `--shard` balances
  from `last-run.json`.
- [Write fast flows](https://spana.antonwester.se/guides/fast-flows/) and [Run it the fastest way](https://spana.antonwester.se/getting-started/fastest-path/)
  have the lab results: worker scaling on a 32-core machine (4 workers 46 s → 24 workers 18.7 s;
  Playwright's best 43.7 s), the one-browser GPU limit up to 0.28 (~15 cores of SwiftShader) and
  what to do on 0.28 (`gpu: "disabled"`, WebGL flows in their own project), a data isolation
  recipe for high worker counts (unique data per flow; Postgres `CREATE DATABASE … TEMPLATE` and a
  Redis key prefix per flow that writes), what did not help (virtual time, a microVM per flow, GPU
  rendering), and finding fixed sleeps with the time-sink report.

## 0.28.0

Released through the client canary. Removes Bolagy's last three `spana-compat` workarounds and
fixes collie's hangs on chrome-headless-shell.

### Fixed (collie on chrome-headless-shell)

- **A crashed page fails the step at once.** When the page's renderer process dies
  (`Inspector.targetCrashed`), Chrome answers no command sent to it until it navigates again. spana
  kept sending `Runtime.evaluate` and waited out each 10 s CDP timeout, so a wait took up to 237 s
  before the flow failed with "Runtime.evaluate timed out" (collie's "page stops answering" on the
  shell). Commands to a crashed page now reject with `Page crashed: … (Target crashed)`, wait loops
  stop retrying, and the failure is reported as `app-crashed`, as Playwright fails with "Target
  crashed". A navigation (`openLink`, the next flow) reloads the page as before. A test crashes the
  renderer with `Page.crash`: a 20 s wait failed after 40 s before; in collie, a crash in
  `thread-find-large-row` failed the flow after 237 s on 0.27.0 and after 1.6 s now.
- **A shell spana picks from Playwright's cache is the newest one again** (as before 0.27). 0.27
  preferred the installed `playwright-core`'s revision (3.39), which for collie (playwright-core
  1.64) is `chromium_headless_shell-1248`, Chrome 156.0.8078.4. On it, right after collie's pairing
  page reloads itself, the new document's module loads are all cancelled, and either the app never
  boots (a 60 s boot wait) or the renderer then dies with a CHECK on its compositor thread (exit
  code 133; the kernel log shows `Compositor … trap int3` in that binary only). 6 of 6 runs of
  collie's 15-flow subset on 1248 lost a flow; 0 of 6 on the newer 1255 (Chrome 159) from the
  same cache (3 with 0.27.0 pointed at it, 3 with this build picking it), nor 6 more 10-flow and
  11-flow runs.
  Full Chromium keeps the `playwright-core` revision. On a machine with only shell 1248, run
  `npx spana install headless-shell` (spana's own install is used first) or set
  `chromiumBinary: "chrome"`.

### Fixed (Playwright parity, from Bolagy's spana-compat.ts workarounds)

- **`byRole` finds elements inside an `inert` subtree**, as Playwright's `getByRole` does: its role
  engine hides `display: none`, `visibility`, `aria-hidden="true"` and unslotted shadow children,
  and never reads `inert`. 0.18 made role selectors skip `inert` subtrees on the belief that
  Playwright did; flows that worked around it (`includeHidden: true`, a CSS selector) can drop
  the workaround. `aria-hidden="true"` subtrees are still skipped. Both engines and the hierarchy
  fallback.
- **`fill()` no longer hit-tests its target**: like Playwright's `fill`, it needs the element
  visible, enabled and editable, not hittable, so an input under an autocomplete popover is filled
  instead of failing with "covered by …". A `[contenteditable]` target is focused, its contents
  selected and the text inserted (Playwright's path) instead of tapped, so a covered editor is
  filled too and nothing under the cover is clicked. `tap`/`click` keep the hit test.
  `fill` still waits while a view transition is pending (`document.activeViewTransition`, or a
  running `::view-transition` animation): a router with view transitions (TanStack's
  `defaultViewTransition`) swaps the input inside the transition, so a value written before it
  settles was lost. The hit test used to wait this out; lingo's `createProject` filled an input
  that was replaced 0.5 s later (found by the 0.28.0 canary, 7 flows).
- **`byRole` takes a `<meter>`, `<progress>`, `<output>` or `<button>` name from its `<label>`**
  (wrapping or `for=`), as Playwright 1.65's `getByRole` does; before, only `aria-label` named a
  meter. Every associated label counts, joined by spaces (an input with two labels was named by
  the first only), `aria-labelledby` still wins, an `<input type=submit|button|reset>` keeps its
  value, and a label on an element that only has an ARIA role still names nothing. ARIA snapshots
  also drop text placed directly in a closed `<details>`, as Playwright 1.65 does. The parity
  oracle (dev `playwright-core`) moves from 1.59.1 to 1.65.1. Both engines.

## 0.27.0

Released through the new client canary: the packed candidate ran a fixed subset of four client
suites before the tag was allowed (see [RELEASING.md](../../RELEASING.md)).

### Release process

- **Client canary before every release (`bun run canary`).** Packs the candidate, installs it into
  clean worktrees of the client repos (Bolagy, wez-outreach Studio, lingo web, wez), runs a fixed
  subset of their suites (role names, modal and native dialogs, iframes, uploads, a11y) and writes
  a result signed with `ssh-keygen -Y sign`, bound to a digest of the released sources.
  `bun run release:tag` and the new `canary-gate` job in `release.yml` refuse to tag or publish
  without a passing result for exactly those sources. 0.17.0 and 0.18.0 shipped regressions that
  spana's own suite missed and these suites caught at once.

### New (Playwright parity, from the client migrations)

- **`uploadFile()` takes a `<label>`, a wrapper or a button**, like Playwright's `setInputFiles`:
  a label resolves to its control, a wrapper (dropzone) to the file input inside it, and anything
  else is clicked while file choosers are intercepted, and the chooser it opens gets the files
  (in-memory files keep their name and type). A target that opens no chooser fails within 2 s
  with a clear message. Both engines.
- **`byRole(role, { checked, selected, expanded, disabled })`** with Playwright's rules: `checked`
  reads a checkbox/radio's state or `aria-checked`, `selected` an option's selection or
  `aria-selected`, `expanded` needs `aria-expanded` (or a `<details>`'s `open`), `disabled` counts
  native disabling and `aria-disabled` on the element or an ancestor.
- **`app.$eval(selector, fn, arg?)` / `app.$$eval(selector, fn, arg?)`** — Playwright's
  `page.$eval` / `locator.evaluate(All)`: run a function on the first (waiting for one to attach)
  or every matching element, hidden ones counted. Also on `app.frame(...)`.
- **`waitForURL` / `expect.toHaveURL` take a `(url: URL) => boolean` predicate.**

### Experimental

- **`freshCacheWarm` for `contextIsolation: "fresh"` (Direct CDP, off by default;
  `SPANA_FRESH_CACHE_WARM=1`).** While a flow runs, the next fresh context's own HTTP cache is
  filled with the static assets recent flows on that origin kept loading, from a throwaway
  background tab whose fetches omit credentials. Only explicitly fresh (`immutable`, `max-age`,
  `s-maxage`, `Expires`) GET scripts, styles, fonts and images are warmed; never responses with
  `Set-Cookie`, `private`, `no-store`, `no-cache` or a `Vary` other than `Accept-Encoding`.
  Cookies, storage, IndexedDB, service workers and CacheStorage stay per flow, and `route()` still
  sees requests for warmed assets. Off by default because it measured no clear gain: on an idle
  host fresh is already as fast as hot-cache, and on a loaded one it moves downloads off the
  critical path without removing them.
- `scripts/benchmark-fresh-context.ts`: per-flow fresh vs hot-cache profile on a real page
  (beginFlow, navigation, resources from cache, script time).

### Fixed

- **`openLink` no longer hangs for the whole navigation timeout when the page navigates itself
  at the same moment** (collie, mostly on chrome-headless-shell). The CDP log of a hang: spana's
  `Page.navigate` started, then the page's own in-flight navigation (a pairing page leaving itself)
  committed 11 ms later and superseded it; the reply (`net::ERR_ABORTED`) came only after 30 s,
  and until then every new `Page.navigate` was aborted at once. Now, when another main-frame
  navigation commits before ours, or ours is aborted before it started, or a `Page.navigate` gets
  no reply and shows no sign of starting within 3 s, spana waits for the current document,
  stops the load and navigates again (at most twice, logged as `[spana] Page.navigate to …
  navigating again`). `SPANA_NAVIGATE_STALL_MS` sets the stall window; `0` turns the recovery
  off. `--site-per-process` on the shell stays: the hang also happened without it (collie repro
  pair, 10 runs each on 0.25.0: 2 hangs with the flag, 1 without, 1 with
  `--disable-site-isolation-trials`, 0 on full Chrome).
- **`SPANA_CDP_LOG=<file>`** appends every CDP message spana sends and receives (one line each,
  with a millisecond timestamp, long messages cut at 2,000 characters), for debugging hangs.
- **`expect.not.toHaveURL` / `expect.not.toHaveTitle` threw in every flow on 0.26.0**
  ("'get' on proxy: property 'not' is a read-only and non-configurable data property"): the new
  per-flow call timing wraps `expect` in a Proxy, and `expect.not` could not be wrapped. It is
  configurable now (and counted in `timings.calls`), and the timing proxy returns any read-only,
  non-configurable property as it is.
- **A tap into a cross-origin frame no longer reports success when the click missed the frame.**
  Right after spana scrolls an out-of-process iframe into view, the browser can still hit-test it
  at its old place, so the press went to the parent's `<iframe>` element. The tap guard could not
  arm inside a frame the page cannot reach; it now arms in the top document for a framed tap,
  where any press means a miss, stops it and retries (1.32).
- **Processes that start together share one warm browser.** Each launched its own, and registering
  the next one killed the browser an earlier process was still connecting to ("CDP WebSocket
  error" at connect). Launches now take a per-scope lock; a lock whose holder has not yet written
  its pid is not taken over as stale.
- **A failed CDP WebSocket connect says why** ("CDP WebSocket error: Failed to connect …")
  instead of "CDP WebSocket error: [object ErrorEvent]".
- **`execution.appium.autoStart` retries on a new port** when the server exits because another
  socket took its free port before it listened.
- **Scroll-to-unobscure no longer closes popovers that close on page scroll.** A target already in
  the viewport but covered (a sticky list footer) is moved inside its own scroll container first;
  the page is scrolled only when that cannot clear the hit test.
- **URL globs: `**` spans path segments again.** The chained replace turned the `.*` from `**` into
  `.[^/]*`, so `**/api/**` matched one segment only (Direct CDP routes, mocks, `waitForResponse`).
- **Key combos:** `Control++` presses `+`; a held Shift types the shifted character
  (`Shift+a` → `A`, `Shift+1` → `!`, `Shift+Comma` → `<`), as Playwright's keyboard does.
- **`waitForResponse` in a newly opened tab could lose the response body** ("No resource with
  given identifier found"): the popup is configured on its own session while the auto-attach that
  paused it at birth was resumed at once, so the popup's first fetch could beat that session's
  `Network.enable`. The popup is now resumed only once `Network.enable` is in.
- **`failFastWhenIdle` on the Playwright engine could miss an `EventSource` opened by the first
  navigation** and stop waiting early: the page's network tracker is now ready before the page is
  used.

### Tests

- bun's `expect(promise).rejects` / `.resolves` settle by spinning a nested, blocking event loop
  inside the test frame, which can stall promises that wait on real I/O until the test times out.
  Every use is replaced by `rejectionOf()` (plain `.then`), and a test keeps them out.

## 0.26.0

### Where a flow's time goes (1.33, 3.38)

The 0.25 report found that the time _between_ steps grew from 0.19 to 0.22, not the steps.
We could not reproduce that here: on `benchmarks/micro/` scenarios built from that report
(untimed helper calls between steps, 8 and 30 same-site iframes, negative checks, 4 workers,
12 origins per flow, a noisy page with requests, console logs and pushes) 0.19, 0.22 and 0.25 take
the same time within noise, under Bun and under Node (quiet macOS host, median of 5; 4 workers,
summed flow time: 0.19 8337 ms, 0.22 6019, 0.25 6140, 0.26 6031). The one call that grew is
`evaluate`: about +0.12 ms per call since 0.22. So 0.26 measures it in your suite instead:

- **`FlowResult.timings`** (in `flowPass` / `flowFail` events): `setupMs` (spana's per-flow
  reset and setup), `hooksMs`, `bodyMs`, `artifactsMs`, and `calls`: every `app` / `expect` call
  by name with its count and total ms, non-step calls such as `evaluate`, `isVisible`,
  `getAttribute` and `count` included. `userCodeMs` is the body time outside those calls: your
  own code and waits. Compare two versions' `calls` to see which one grew.
- **Every step that waits records a `wait` phase** (fill, check, hover, asserts, not only taps),
  split into `mainFrame` and `frames` when iframes are searched; a retried tap records `attempts`;
  a failed step keeps its timings.

### Fixes

- **2.38 A tap whose target a re-render replaced passed with no click when the page stopped the
  press event** (`stopPropagation()` in `mousedown`, as React's `onMouseDown` does). A
  `MutationObserver`, which the page cannot stop, now records whether the target was removed
  during the press (a tap) or later (a re-render: retried). That case is reproduced and fixed. The
  report's own failing tap (guard ran, passed in 36 ms) is not reproduced here: the keyed-list
  insertion passed 72 of 72 taps before and after the fix. To confirm on your suite; the tap's
  `attempts` timing now shows whether the guard retried.
- **2.42 `app.snapshot` restore:** storage is written on an empty page of the saved origin (one
  load answered by spana), then the saved page opens once, so the app boots once and with its
  state. A failed `validate` clears cookies, the origin's storage and the virtual passkeys before
  setup runs again. Snapshots are kept per name and base URL; `scope: "global"` shares one by name.
- **3.39 A pinned `executablePath` launches as given:** `--site-per-process` is added only to a
  shell spana picked. In Playwright's cache, the revision of the installed `playwright-core`
  (its `browsers.json`) comes before the newest one. Whether the flag explains the report's slower
  `newContext` is not measured here.
- **3.40 Impact map:** a script without a source map from another site than the app is recorded
  as `vendor:<url>` and never makes a flow run on every change; the app's own (same-site)
  map-less scripts still do. `artifacts.impactIgnoreScripts` leaves scripts out. Note: the app's
  own bundle without a source map on another registrable domain (a CDN host) now counts as
  `vendor:` too; ship its source map so changes to it still select flows.
- A 2.39 test was racy on `main` (two pending re-render timers); fixed.

### What can change on upgrade from 0.25

- Electron runs use Direct CDP by default; set `apps.electron.engine: "playwright"` for the old driver.
- `engine: "auto"` with `artifacts.har` now runs on Direct CDP (it used to switch to Playwright).
- `app.snapshot` names are kept per base URL; pass `scope: "global"` to share across base URLs.
- An explicit `executablePath` to a headless shell no longer gets `--site-per-process`, so
  cross-site iframes stay in the page's process there, as under Playwright.
- `auto` may pick an older shell revision: the one the installed `playwright-core` uses.

### Fewer third-party dependencies

`playwright-core` is now needed only for Firefox, WebKit, `engine: "playwright"`, a remote
`wsEndpoint` or a branded `channel`. Chromium and Electron runs need nothing but spana.

- **`spana install [headless-shell|chrome|all]`** downloads Chrome for Testing from Google into
  spana's own cache (`SPANA_BROWSERS_PATH`, else the OS cache folder). Direct CDP looks there
  first, then in Playwright's cache. Only `storage.googleapis.com/chrome-for-testing-public/`
  archives are accepted. `--with-deps` installs Chrome's Linux libraries with `apt-get`
  (checked on bare `ubuntu:24.04`, `debian:12` and `node:22-bookworm`); a launch that fails on a
  missing library now says so. `spana doctor` checks what the config needs: Chromium for Direct
  CDP, Playwright for Firefox, WebKit, `wsEndpoint`, `channel` or `engine: "playwright"`.
- **HAR on Direct CDP:** `artifacts.har` and `app.getHAR()` record from Network events (redirect
  hops, failed requests, extra-info headers, requests still loading at flow end). `engine: "auto"`
  no longer falls back to Playwright for `artifacts.har`.
- **ARIA snapshots on Direct CDP:** `toMatchAriaSnapshot()` / `getAriaSnapshot()` give the same
  YAML as Playwright 1.59 (a port of its role, name and snapshot rules; byte-identical on the
  test fixtures and on 25 public sites), so one baseline works on both engines.
- **`setOrientation()` on Direct CDP:** swaps the viewport and sets `screen.orientation`.
- **Electron over Direct CDP (new default; may change Electron runs):** spana starts Electron with
  `--remote-debugging-port` and drives the first window with the Direct CDP engine. The binary
  comes from `apps.electron.executablePath` or the app's `electron` package. Set
  `apps.electron.engine: "playwright"` to keep `_electron.launch()`. Checked with a real
  Electron app on macOS arm64 and on bare `ubuntu:24.04` x64 (xvfb, `args: ["--no-sandbox"]` as root), for launch, attach (http and browser `ws://` URL),
  two flows in one app, `resetFast` and `killApp`.

## 0.25.0

Speed, measured with `benchmarks/micro/` (Direct CDP, the same full Chrome for every version,
median of 5, macOS; flow time unless noted):

| scenario                                    |      0.19 |      0.24 | 0.25 |
| ------------------------------------------- | --------: | --------: | ---: |
| click + assert ×50                          |      2550 |      2543 | 1734 |
| busy page (polling + SSE)                   |      1722 |      1672 | 1274 |
| role + name taps on a 300-row page          |      1035 |      1063 |  570 |
| 16 flows, fresh context each (wall)         |      9562 |      9727 | 6919 |
| 16 flows on 4 workers (wall)                |      3514 |      3630 | 2918 |
| editor with a cross-site iframe (15 rounds) | timed out | timed out | 1096 |

Most of the gain is the 1-frame default; with `actionStableFrames: 2` the numbers match 0.24.

### Faster defaults (each with an opt-out)

- **Pointer actions wait 1 stable frame (was 2):** −17 ms per tap at 60 fps. Opt out with
  `defaults.actionStableFrames: 2` or `SPANA_ACTION_STABLE_FRAMES=2`.
- The fill check stays at 12 ms: a 1 ms check missed a field reset on a 2 ms timer on a slow CI
  runner. `defaults.fillVerifyMs: 1` makes fills ~11 ms faster for static forms.
- (0.24) `chrome-headless-shell` for headless runs; opt out with `chromiumBinary: "chrome"`.

### Fixed

- **Framed fills into a cross-site iframe took the full timeout** (every fill after the first: 5 s,
  then passed). They now go straight to the frame (14 ms). Also in 0.19.
- **An un-framed tap or check of an element inside a cross-site iframe timed out** when the
  iframe attached after the wait began (right after a page load). The main frame now waits in
  1 s slices until a frame attaches, then the iframe-aware path takes over.
- **On a page with a live EventSource / WebSocket, every un-framed check that an iframe answered
  waited half its timeout** (0.23's settle check counted the open stream as a request in flight).
- **Framed taps wait for the frame's compositor only when needed** (the stability wait was off,
  or the frame moved or attached since its last framed action): 70 → 37 ms per framed tap.
- **`SPANA_ACTION_STABLE_FRAMES` had no effect:** the in-page runtime used its own hard-coded 2.
- **A tap target replaced by a re-render between press and release (2.38)** — a replica with the
  same selector, tag and text, while the old node survived the page's press handlers — is a miss
  and is retried. To confirm on your banner flow; we could not reproduce it deterministically.
  An option that toggles on `mousedown` and re-renders itself is now toggled once (0.24 toggled
  it twice, then failed with "Element moved").
- An explicit `PLAYWRIGHT_BROWSERS_PATH` is the only browser cache spana searches, as in
  Playwright.

### New

- **Per-step timings (1.33):** tap steps report `timings: { wait, dispatch, guard, settle }` (ms) in
  results and the JSON reporter, so a suite can see where time goes.

### The 0.19 → 0.22 regression (1.33)

Not reproduced here. Measured on the same Chrome, 0.19 and 0.22 differ by at most ~2% in flow
time: plain pages, a fresh context per flow, role lookups, a sibling-origin (same-site) iframe
editor with 2 stable frames. The cross-site iframe paths above were slow in both versions. Please
send the `timings` of a slow step from a 0.25 run; they show which phase grew.

### Can break flows written for 0.24

- 1 stable frame: a tap can land while an element still moves slowly (set `actionStableFrames: 2`).
- A tap whose target a re-render replaced between press and release is retried.
- `PLAYWRIGHT_BROWSERS_PATH` set: the default Playwright cache is no longer also searched.
- An un-framed check of an element only inside a cross-site iframe now passes after about 1 s
  (it timed out before when the frame attached late).

### Docs

- "No Appium" is gone from the social card, the landing page, the READMEs and `llms.txt`; the
  card URL carries `?v=2` so link previews fetch the new image.

## 0.24.0

Headless Chromium runs launch `chrome-headless-shell` by default instead of full Chrome
`--headless=new`. Measured with `benchmarks/micro/` (local static pages through the CLI, median of
5, 32-core Linux; Chromium 159 on Direct CDP):

| scenario                    | cdp: Chrome | cdp: shell (new default) |    Δ | playwright: Chrome | playwright: shell (default) |
| --------------------------- | ----------: | -----------------------: | ---: | -----------------: | --------------------------: |
| cold run (wall)             |         240 |                      145 | −40% |                330 |                         262 |
| nav ×20 (flow)              |         249 |                      204 | −18% |                341 |                         318 |
| click+assert ×50 (flow)     |        2521 |                     2523 |   0% |               2798 |                        2809 |
| axe ×5 (flow)               |         730 |                      676 |  −7% |                990 |                        1007 |
| busy page (flow)            |        1490 |                     1488 |   0% |               1748 |                        1787 |
| 16 flows / 4 workers (wall) |        2868 |                     2364 | −18% |               3045 |                        2916 |

The Playwright engine's plain launch already used Playwright's own shell build (Chromium 147
with playwright-core 1.59); its "Chrome" column is `chromiumBinary: "chrome"`
(`channel: "chromium"`).

### Changed

- **New `execution.web.chromiumBinary: "auto" | "headless-shell" | "chrome"` (default `"auto"`).**
  `"auto"` launches the newest `chromium_headless_shell-<rev>` from Playwright's browser cache (or
  `SPANA_HEADLESS_SHELL_PATH`) for headless runs on Direct CDP, the warm browser daemons and the
  embedded `createCdpApp()`. When the shell is not installed, it uses full Chrome as before and
  prints one line saying how to install it.
- **Full Chrome is still used** for headed runs, `extensions` (the shell cannot load them),
  `gpu: "hardware"`, an explicit `executablePath` or `channel`, and `chromiumBinary: "chrome"`.
  `chromiumBinary: "headless-shell"` makes a missing shell or a headed run an error instead.
- **The shell runs with `--site-per-process`.** Without it the shell keeps cross-site iframes in the
  page's process, while Chrome makes them out-of-process frames; spana's frame lookup,
  taps into cross-origin iframes and the "main frame answers first" rule behaved differently
  (5 browser tests failed). Pass `--disable-site-isolation-trials` in `args` to opt out.
- Warm browser daemons are keyed by the resolved binary, so a 0.23 full-Chrome daemon is not
  reused by a shell run.
- CI (`release.yml`) installs `chromium chromium-headless-shell` explicitly.

### Checked, same on both binaries

Screencast video (`Page.startScreencast`), `printToPDF`, downloads, `Browser.grantPermissions`,
service workers, WebGL and WebGPU through SwiftShader (`gpu: "swiftshader"`, `webgpu: true`),
Document Picture-in-Picture windows, multiple tabs. The full suite (849 tests) passes on the shell.
One difference: full Chrome starts three component-extension service workers even with
`--disable-extensions`; the shell starts none.

### Migration

- Nothing to do if Playwright's browsers are installed: `npx playwright install chromium` already
  includes the shell (unless you passed `--no-shell`). Otherwise run
  `npx playwright install chromium-headless-shell`.
- To keep full Chrome for a suite (e.g. pixel baselines recorded on it):

  ```ts
  execution: {
    web: {
      chromiumBinary: "chrome";
    }
  }
  ```

  An explicit `executablePath` or `channel` keeps working as before.

- Screenshot baselines recorded on full Chrome may differ slightly on the shell; if a compare
  fails after the upgrade, re-record it or pin `chromiumBinary: "chrome"`.

## 0.23.0

Fixes for the 0.22 review of the team porting ~500 Playwright tests. Item numbers match their
list; each fix has a browser test in `src/drivers/v0230-client-feedback.browser.test.ts` that
fails on 0.22.

### Fixed

- **`route.fetch()` goes through the browser on Direct CDP (2.40).** It used Node's `fetch`: no
  browser cookies, Node's TLS trust and proxy, bodies read as text. It now continues the request
  with response interception and reads the response at the response stage, as Playwright does;
  a later `route.continue()` hands that very response to the page untouched. New:
  `BrowserResponseInfo.bodyBytes()`, and `bodyBase64` in a fulfill / mock response.
- **Network cassettes record what the page really gets (2.40).** The record path uses the above:
  the page keeps its cookies, gets Set-Cookie and the exact bytes; credential headers are
  stripped only from the file; binary bodies are saved as base64. A cookie-session API recorded
  401 on 0.22.
- **`app.snapshot` works with passkeys and pages opened by the flow (2.41).** The virtual
  authenticator's credentials are saved and re-added, so a step-up works after a restore.
  Snapshots are keyed by name and keep the origin setup ended on; a restore from `about:blank` or
  another app opens that page first (0.22 threw "the page is on null"). New:
  `app.snapshot(name, setup, { validate })`: when `validate` throws after a restore (signed out,
  expired), setup runs again and replaces the snapshot.
- **The main frame keeps an un-framed check until it settles (2.39).** A main page that has
  settled (load done, no DOM change for 500 ms, none of its own requests in flight) gets a short
  first look; one still loading keeps the wait until it settles, capped at half the timeout,
  and the main frame looks again after each iframe slice. A fill on a page whose input renders
  after a 2.5 s fetch went into a cross-site iframe's copy on 0.22. A timer that renders later
  than the page settles is not seen.
- **`failFastWhenIdle` ends early on pages with a cross-site iframe.** The iframe's document
  request starts in the page's own session and never ends there, so the page stayed "busy"
  forever. Document requests are no longer counted (their load is waited for through
  `readyState`).
- **`failFastWhenIdle` sees EventSource and WebSocket streams on the Playwright engine (1.22).**
  On Chromium over a CDP session (stream messages too, so `idleStreams` works as on Direct CDP);
  on Firefox and WebKit through Playwright's events, where an EventSource stays busy.
- **The impact map fails open for scripts it cannot read (3.37).** An unfetchable script is
  recorded as `url:<path>` with a warning, and a flow with any `url:` entry (unknown sources)
  runs on every relevant change.

### New

- `NetworkCassetteConfig` is exported.
- Docs: `idleStreams: "quiet-after-message"` makes UI that a later push brings fail early.

### Can break flows written for 0.22

- `route.fetch()` on Direct CDP now sends the request from the page (with its cookies, once)
  instead of from Node; `route.continue()` after it passes the fetched response on rather than
  sending the request again.
- `app.snapshot` names are global per run (no longer per origin): two apps that use the same
  name share one snapshot.
- An un-framed check on a page that is still loading keeps the main frame up to half its
  timeout before a cross-site iframe may answer.

## 0.22.1

Fixes for feedback from a 0.20.0 upgrade, and faster accessibility audits. Measured on the new
`benchmarks/micro/` (local static pages through the CLI, median of 5; see the end).

### Fixed

- **Screenshot diffs follow `artifacts.outputDir`.** `toMatchScreenshot()` wrote its
  `-actual`/`-expected`/`-diff` PNGs to `./spana-output` whatever the config said: the runtimes never
  passed the output dir to the coordinator. The engine now passes the resolved artifact dir
  (including a per-flow `artifacts.outputDir`) on every platform.
- **Failures on big pages no longer stall on the Playwright engine.** The failure capture dumps the
  page hierarchy; Playwright serialized it as an object, ~800 ms for 16,000 elements (and seconds
  on a real app page). It is now stringified in the page: ~50 ms. On a 40,000-element page a
  failure took ~2 s longer than the same flow without capture; now ~0.3 s. This is why a missing
  screenshot baseline took ~12 s to fail while a passing compare took ~3 s.

### Faster

- **Accessibility audits: −36% on both engines** (`axe` scenario: 1104 → 705 ms
  and 1565 → 993 ms flow time for 5 audits). axe now collects only violations
  (`resultTypes: ["violations"]`) and only the fields spana reads cross the protocol; the full
  result carried every passing node's HTML. On Direct CDP the audit also skips the run-once probe
  that `app.evaluate()` uses: its per-call token made the ~640 KB axe source differ on every call,
  so V8 re-parsed axe-core on every page (~45 ms). Results are unchanged.

### Measured, not changed

- **0.15.0 → 0.22.0 has no general slowdown** on cold start, 20 navigations, a 50 click+assert
  loop, a page with polling and an open event stream, or 16 flows on 4 workers (all within ±3%).
  The one regression was the axe audit (+19% on Direct CDP between 0.15 and 0.20), fixed above.
- **`chrome-headless-shell` is faster than full Chrome `--headless=new`** for Direct CDP (same
  Chromium 159): cold run 239 → 140 ms, 20 navigations 249 → 203 ms, 5 audits 1100 → 985 ms,
  16 flows on 4 workers 2852 → 2335 ms (−18%). The default stays full Chrome for now; to try it,
  set `execution.web.executablePath` to Playwright's `chrome-headless-shell` binary.
- **No extra long tasks from spana:** a page with 1,500 styled cards and a 20,000-shape canvas
  showed none on either binary. WebGL is off under the default headless `--disable-gpu`; with
  `gpu: "swiftshader"` the WebGL work itself runs in software and can show long tasks on both.
- The Playwright engine's speed depends on the Playwright build: the same spana is ~10% slower on
  the click loop with playwright-core 1.59 (Chromium 147) than with 1.65 (Chromium 159).

| scenario (flow ms)          | 0.15.0 cdp | 0.20.0 cdp | 0.22.0 cdp | 0.22.1 cdp |
| --------------------------- | ---------: | ---------: | ---------: | ---------: |
| cold (wall)                 |        259 |        235 |        236 |        237 |
| nav ×20                     |        255 |        247 |        251 |        247 |
| click+assert ×50            |       2522 |       2525 |       2523 |       2523 |
| axe ×5                      |        923 |       1101 |       1104 |        705 |
| busy page                   |       1505 |       1492 |       1489 |       1502 |
| 16 flows / 4 workers (wall) |       2888 |       2865 |       2850 |       2870 |

## 0.22.0

Speed. Each change was measured on `benchmarks/v022/` (a local app with a 1.5 MB bundle, a slow
API and a sign-in; 10 flows through the CLI, median of 3 runs). Ideas that did not measure up
were dropped (see the end).

### New

- **`app.snapshot(name, setup)`: set up once, restore after.** The first call in a process runs
  `setup` (for example the sign-in steps) and saves all cookies of the context plus the origin's
  localStorage, sessionStorage and IndexedDB (schema and records; Dates, Maps, Sets and binary
  values survive; a Blob fails clearly). Later calls with the same name on the same origin
  restore that state and open the page setup ended on instead of running `setup`; flows that ask
  while setup runs wait for it. Memory only, for this run. Benchmark: **6.8 s → 4.55 s (−33%)**.
- **Per-flow network cassettes: `execution.web.networkCassette`.** `{ mode: "record" | "replay" |
  "auto", match: "**/api/**", dir? }` records each flow's fetch/XHR calls (text responses),
  in order, through the page, and replays them in later runs. Each call is keyed by method, URL,
  body and occurrence, so a list read before and after a create replays both answers; polling
  past the recording gets the last answer; a replay miss fails the flow. Opt-in: a replayed flow
  no longer tests the backend. Credential headers (Set-Cookie, Authorization, …) are not saved,
  response bodies are: commit cassettes only if the API answers hold no secrets, or keep them in a
  CI cache. Tested against a same-origin API; a cross-origin API that needs CORS preflights is not
  covered yet. Benchmark: **6.87 s → 2.04 s (−70%)**; with `app.snapshot` **1.31 s (−81%)**.
- **Run only the flows a change touches: `--record-impact` + `coverageImpactFilter()`.** A run
  with `--record-impact` maps each flow's JS coverage through the scripts' source maps to the app
  source files it ran, into `.spana/impact-map.json`. With `filters: [coverageImpactFilter()]`,
  `spana test --changed-since origin/main` runs only the flows whose recorded sources, flow file
  or helpers changed, plus flows not in the map. A source counts for a flow only through a
  function the flow called whose code is all from that source, so a bundle's wrapper and every
  module's top-level code do not tie every flow to every file (checked on a real esbuild bundle).
  A changed file no flow covers (backend, config, a lockfile, top-level-only code) runs every
  flow. Paths match exactly; for an app in a subfolder pass `coverageImpactFilter({ sourceRoot:
  "apps/web" })`. Commit the map, or keep it in a CI cache, and refresh it with a full
  `--record-impact` run (e.g. nightly on main).

### Behaviour changes

- **Direct CDP is the default web engine for Chromium.** An omitted `execution.web.engine` now
  means `"auto"`: Direct CDP unless `wsEndpoint`, `channel` or `artifacts.har` need Playwright.
  0.21 kept Playwright whenever `playwright-core` was installed. A one-line notice says so. Set
  `engine: "playwright"` for the old behaviour, and for `toMatchAriaSnapshot()` or
  `setOrientation()` (both now say so on CDP). `setSystemTime()` works on Direct CDP.
- **Warm Chromium by default for local headless Direct CDP runs.** `warmBrowser` defaults on, off
  when `CI` is set, under `NODE_ENV=test`, and for headed runs. A run with other launch options gets its own browser, and a
  detached reaper stops an idle one after `SPANA_DAEMON_IDLE_TTL_MS` (default 30 min). Saves
  ~90 ms per run here (cold launch 96 ms, reuse 6 ms). The Playwright engine keeps it off.
- **Warm daemon state moved** to a private per-user directory (`<tmp>/spana-daemons-<uid>`, mode
  0700, owner checked); a Chromium record must point at a loopback host, and only spana's own
  profile dirs are ever deleted. Records in the old shared location are ignored.
- **No page dump after a DOM miss on the web.** A check for a missing element used to dump the
  whole page as a fallback that could not find more: **31 ms → 1 ms per miss** on a 9,000-node
  page.

### Fixed

- `route.abort(code)` accepts Playwright's codes (`"failed"`, `"blockedbyclient"`, …) on Direct
  CDP; an unknown reason used to fail `Fetch.failRequest` and drop the connection.
- The v0.16 suite test hung ~30 s in 3 of 10 Linux runs (also on 0.20): bun's
  `expect(promise).rejects` stalled the CDP wait. Not a spana bug; the test now uses `.then`.

### Measured and not done

- **Preloading the next flow's first page:** with the hot cache the first load costs ~25 ms of a
  614 ms flow (≤4%), and a page loaded early can show stale server data.
- **A pipe or CBOR transport instead of the WebSocket:** 66 vs 90 µs per small CDP call, the same
  for screenshots and large results: well under 1% of a step.
- **A cheaper page dump and an accessible-name pre-check for role lookups:** no gain.
- **More tabs per browser:** 40 flows at 8 workers with 1 / 4 / 8 contexts per Chromium took
  5.47 / 4.58 / 4.60 s; the default of 4 already wins.
- **gRPC / protobuf:** Chrome speaks only CDP; spana's own processes exchange little data.

### Can break flows written for 0.21

- A project with `playwright-core` installed and no `engine` now runs web flows on Direct CDP.
  Flow isolation does not change: without `freshContextPerFlow`, flows share one page on both
  engines, as before.
- On the web, an element that only the old full-page dump found (not the DOM query) is now "not
  found". We know of no such case; report one if you hit it.
- Warm daemons (Chromium, WDA, UiAutomator2) started by 0.21 or earlier are recorded in the old
  shared location, which 0.22 no longer reads: stop them once (or reboot).
- `app.snapshot` and network cassettes are tested on Direct CDP only so far.
- Local runs leave a warm Chromium running for up to 30 min after the last run (set
  `execution.web.warmBrowser: false` to turn it off).

## 0.21.0

Fixes for the 0.20 review of a team porting ~500 Playwright tests to Direct CDP. Item numbers
match their list. The tests are in `src/drivers/v0210-client-feedback.browser.test.ts`; each one
fails on 0.20 except 3.36's, whose fallback path the test does not reach. 2.30 (text below the
fold) was already fixed: the 0.20 test for it passes.

### Fixed

- **A tap or focus inside an iframe below the fold acts (1.32).** The in-frame actionability check
  saw only the frame's own viewport, so the click went to a point outside the screen, and the step
  "passed" after the wait timeout without acting (a same-site cross-origin iframe also stalled the
  full timeout: Chrome throttles animation frames in an off-screen cross-origin frame). Before a
  frame action spana now scrolls an iframe that is fully off-screen into view, checks the target's
  click point against the top viewport, scrolls the target into view when it is outside, and fails
  when it stays outside. `frame(...).focus()` focuses inside cross-origin frames too, and fails
  instead of tapping a guessed point. When an out-of-process iframe attaches, spana re-sends the
  page's viewport override: Chrome routed input by stale data, and on Linux a click below
  y = 600 went to the parent's `<iframe>` element instead of into the frame. `frame(...).expect(...).toBeFocused()` reads the frame's own
  `activeElement` (and follows open shadow roots).
- **A tap whose release lands on content inserted during the press is retried (2.38).** When the
  page inserts content above the target between the press and the release (a late banner), the
  release lands elsewhere and Chrome sends the click to a common ancestor: the target's handler
  never ran, and the tap passed. The tap guard now checks the release: when the target is still
  attached but no longer under the point, the click is stopped and the tap retried ("Element moved
  before tap could land" when it keeps missing). A target that the press removed, or that the
  press covered (a menu opening over it), still counts as tapped.
- **A selector without a frame waits in the main frame first (2.39).** 0.20 sent an assertion or a
  fill to an out-of-process iframe as soon as the main frame had no match at that instant, so an
  embedded preview with the same test ids answered for a main page that was still rendering. The
  main frame now waits alone for the first second of every such check; only then can an iframe
  answer. Negated checks
  (`not.*`, `toHaveCount(0)`) are answered by the main frame while it has the element.
- **`grantPermission` adds to the origin's grants (3.34).** Chrome's `Browser.grantPermissions`
  replaces an origin's grants, so `grantPermission("camera")` then `("microphone")` left only the
  microphone. Spana now sends everything granted so far for that origin (also for the clipboard
  grants of `getClipboard`/`setClipboard`); a name Chrome rejects is not kept.
  `"local-network-access"` maps to Chrome's `localNetworkAccess`, `localNetwork` and
  `loopbackNetwork`.
- **Accessible names keep an inline child's leading space (2.37).** Whitespace is collapsed once
  over the joined name: `<button>Filters<span> (1)</span></button>` is "Filters (1)" (was
  "Filters(1)"), `<a>Open<b> details</b></a>` is "Open details".
- **`app.evaluate()` leaves no global behind (3.35).** The binding that tells whether the code had
  started is now added for each call under its own name, deleted by the probe as the code starts
  (also in same-origin child frames), and removed after the call, so none is left behind. A page
  can still see it for a moment while a call starts, and a document created while a call runs
  keeps it. Concurrent `app.evaluate()` calls no longer share one binding.
- **A scroll no longer closes a popover that a toast covers for a moment (1.18).** A target fully
  inside the viewport whose hit test is blocked is scrolled only after it stayed blocked for
  150 ms. When the target goes away after such a scroll, the error says so ("element went away
  after spana scrolled to unobscure it").
- **The `toBeInViewport` fallback uses the page's current viewport (3.36)**, not the configured
  screen size, so it is right after `app.setViewport()`. (The in-page check, which answers almost
  always, was right already; the test does not reach the fallback.)

### New

- **`defaults.idleStreams: "busy" | "quiet-after-message"` (1.22).** With `failFastWhenIdle` on
  Direct CDP, an open `EventSource` or `WebSocket` kept the page busy for as long as it was open, so
  on an app with a live push channel the option never ended a wait early. `"quiet-after-message"`
  counts a stream as quiet once it delivered a message and then stayed silent for `idleQuietMs`.
  Default `"busy"` (unchanged).
- **`app.grantPermission([...names], { origin })`** takes a list.
- **The npm package ships this changelog.**

### Can break flows written for 0.20

- Accessible names gain a space before an inline child that starts with one. An exact
  `{ role, name }` or `toHaveAccessibleName` written against 0.20's output ("Filters(1)") stops
  matching.
- With an out-of-process iframe attached, an assertion or fill whose target is only inside that
  iframe and has no `frame` takes about 1 s longer. Use `app.frame(...)` for such targets.
- `grantPermission` no longer revokes earlier grants for the origin. A flow that relied on a second
  grant revoking the first must call `denyPermission`.
- A frame action whose target cannot be brought on screen now fails instead of passing without
  acting. A frame `focus()` that cannot focus fails instead of tapping.
- A tap whose release lands outside its (still attached) target is retried; on a page that keeps
  moving the target it fails with "Element moved before tap could land".
- A tap on a target fully in the viewport but covered (a toast) waits 150 ms before spana scrolls
  to unobscure it. The error text "element detached from DOM after scrolling" is now "element
  detached from DOM after spana scrolled to unobscure it".
- `toBeFocused()` inside `app.frame()` reads the frame's own focused element, and follows open
  shadow roots: a check that passed because it read the top document can now fail, and a focused
  element inside a shadow root now counts as focused.

### Still open

- 1.22: the Playwright engine counts fetch/XHR only (no stream tracking); a timer later than
  `idleQuietMs` is not waited for (documented).
- 3.17: WebKit and Firefox need the Playwright engine (by design).

## 0.20.0

Feedback from a team porting ~500 Playwright tests, and bugs found by wez-outreach on 0.17.0.
Several defaults change; see [Migrating from 0.17](#migrating-from-017) below.

### Behaviour changes

- **A missing screenshot baseline fails.** Without `--update-baselines`, `toMatchScreenshot` used
  to record a missing baseline and pass, so a CI run with a missing, misnamed or uncommitted
  baseline (or a renamed flow, whose name is part of the path) checked nothing. It now fails with
  the expected baseline path and writes the shot to
  `<outputDir>/<flow>-<platform>-<name>-actual.png` for review, as Playwright does. Record baselines
  with `--update-baselines`, or set `visualRegression.missingBaseline: "write"` to get the old
  behaviour (record and pass).
- **`navigationTimeout` defaults to 30 s.** It used to fall back to `defaults.waitTimeout`, so a
  suite with a 5 s element wait gave document loads and history navigations 5 s too (and, on the
  Playwright engine, overrode Playwright's own `goto` default). Navigations (`openLink`,
  `launchApp`, `reload`, `back`, `forward`, `waitForLoadState`) now get
  `execution.web.navigationTimeout ?? 30000`, independent of `waitTimeout`.
- **`failFastWhenIdle` only ends a wait when nothing can still change the page.** Idle now means:
  no DOM mutation, animation or network activity for `idleQuietMs` (the 150 ms cap on the quiet
  window after a request is gone; `defaults.idleQuietMs` is new). On Direct CDP the network is
  watched over `Network.*` events, which also see requests made before spana's runtime was
  injected, and an open `EventSource` or `WebSocket` keeps the page busy (the server may push the
  UI under test at any moment), except a dev server's hot-reload channel (Vite, webpack, Next.js,
  esbuild, livereload). Its messages and frames count as activity. UI shown by a `setTimeout` that
  fires later than `idleQuietMs` is not waited for: raise `idleQuietMs` for such pages.
- **No fetch/XHR wrapper in every page.** 0.18 wrapped `window.fetch` and
  `XMLHttpRequest.prototype.send` in every page to count requests, so `fetch.toString()` changed and
  app or init-script wrappers stacked on spana's. Direct CDP no longer wraps anything; other DOM
  channels (Playwright engine, bridge, WebKit) install the wrapper only on a page where a
  `failFastWhenIdle` wait runs.
- **`check()` / `toBeChecked()` follow labels.** An element inside a `<label>` (or the label itself)
  reports the checked state of the label's control, Playwright's "follow-label" retargeting. On
  `<label for="o2"><span>Plain</span><input id="o2" type="radio"></label>`, `check(label)` used to
  check the radio and then fail with "clicked element but it did not become checked".
- **Actions prefer an opaque match.** When several elements match an action's selector, an element
  with `opacity: 0` on itself or an ancestor (a closed menu kept in the layout) is only picked when
  no opaque one matches; spana used to take the last match, so a tap could land on the invisible
  menu item. `toBeVisible()` / `isVisible()` still count `opacity: 0` as visible, as Playwright does.
- **`app.evaluate()` across a navigation runs the function at most once.** Spana now knows
  whether the function had started when a navigation destroyed the document (a binding call at
  its start). If it had not (it was still queued while the new document committed), it runs on the
  new document instead of failing with `Execution context was destroyed`, the intermittent
  failure suites saw on `locator.evaluate*` helpers. If it had started, the error now says the page
  navigated while the function was running and that it was not re-run: it may have side effects,
  and Playwright surfaces the same failure. Wait for the navigation (`app.waitForURL()` /
  `app.waitForLoadState()`) before evaluating. Direct CDP only.
- **The published `.d.ts` files no longer need `effect` or `zod`.** effect's declarations that the
  public types reach are shipped in `dist/vendor/effect` (1.4 MB), and the config validator is typed
  without zod. A project that passes spana's `Effect` values (raw drivers) to its own `effect`
  functions now sees two copies of the effect types and may need a cast; the Promise APIs are
  unaffected. The Playwright-engine declarations still import `playwright-core` types (an optional
  peer).

### New

- **`expect.toMatchScreenshot(name, opts)`** compares the whole viewport, or the whole page with
  `fullPage: true`, like `expect.toHaveURL`. `expect({ css: "html" })` cropped to the root
  element's box.
- **`toBeInViewport({ ratio })`**: the minimum share of the element's area inside the viewport
  (`1` = all of it), as in Playwright. A failure reports the share it saw (`50% in viewport`).
- **`buildInfo.gitSha`** (exported) and `spana --version` give the commit the package was built
  from; the published `package.json` carries `gitHead`.

### Fixes

- **`toMatchScreenshot({ mask })` masked only the first match of each selector.** Every visible
  match is masked now, as Playwright's `mask: [locator]` does. With `fullPage: true` the masks are
  also placed at the right spot when the page is scrolled (they were off by the scroll offset).
- **Taps on a box that escapes an `overflow` ancestor.** The visible part of the target was clipped
  by every `overflow: hidden/clip/auto` ancestor, including ones a `position: absolute` box escapes
  (static ancestors between it and its positioned containing block), so no click point was found
  and the tap failed with "Element not found". The clip walk now follows the containing-block
  chain: a `fixed` box is clipped only by a transformed/contained ancestor, a top-layer
  `<dialog>`/popover by none. (0.19.1 fixed the `position: fixed` case wez-outreach hit on 0.17.0.)
- **A tap scrolls only when no point of the target is clear.** When the centre and corners of the
  target are covered (a toast, a sticky bar), spana now also tries a 5×5 grid over its visible box
  before scrolling it into a clear spot, so a popover that closes on scroll stays open. When the
  target is covered everywhere a scroll is still needed; a popover that closes on scroll then
  closes, as it does under Playwright (which scrolls on retry).
- Regression tests only (already fixed in 0.19.1): `byRole` names include visually hidden
  (`sr-only`) text (`<button>Lägg till<span class="sr-only"> Galleri</span></button>` is
  "Lägg till Galleri"), and text matchers read elements below the fold, including in a
  `content-visibility: auto` section (2.30 did not reproduce).

### Migrating from 0.17

Behaviour that changed between 0.17.0 and 0.20.0 and can make a suite written for 0.17 fail:

- **Screenshots:** a missing baseline fails (0.20); record with `--update-baselines` or set
  `visualRegression.missingBaseline: "write"`. `mask` covers every match (0.20).
- **Navigations throw on timeout** (0.18): `openLink`, `launchApp`, `reload`, `back`/`forward` and
  `waitForLoadState` used to go on silently. `Page.navigate` is bounded by `navigationTimeout`
  (was `evaluateTimeout`, 10 s), and the Playwright engine's `goto`/`goBack`/`goForward`/`reload`
  get `timeout: navigationTimeout`. Since 0.20 `navigationTimeout` defaults to 30 s instead of
  `defaults.waitTimeout`.
- **Visibility and roles back to Playwright semantics** (0.18): content under an `aria-hidden`
  ancestor is visible again (as in 0.15); role selectors skip `inert` subtrees; hierarchy-fallback
  names come from descendants. Flows adapted to 0.17's behaviour may need their workaround removed.
  `opacity: 0` still counts as visible; since 0.20 actions prefer an opaque match.
- **Name from content** (0.19.1): children are joined with a space unless their `display` is
  `inline` (flex/grid items, absolutely positioned `sr-only` spans), as in Chrome and Playwright.
- **`hasText` no longer matches an `<option>`'s `value`** (0.19.1), only its text; button-like
  `<input>`s still match by value.
- **`toBeVisible` / `toBeHidden`** use the in-page reactive wait on web (0.18), so
  `failFastWhenIdle` ends them early too. Since 0.20 "idle" also requires a quiet network
  (no open EventSource/WebSocket on Direct CDP) for `idleQuietMs`.
- **fetch/XHR wrapper:** 0.18 and 0.19 wrapped `fetch` and `XMLHttpRequest.prototype.send` in every
  page; 0.20 does not on Direct CDP, and elsewhere only where a `failFastWhenIdle` wait runs.
- **Tap guard** (0.18) also covers frame-scoped selectors, `settleTimeout > 0` and `tapMode: "dom"`;
  a DOM tap picks the last visible, enabled match (an opaque one first since 0.20). Clicks land on
  the exact centre again (0.19.1), and a covered target is clicked on any clear point of a 5×5
  grid before spana scrolls it (0.20).
- **`check()` / `toBeChecked()`** follow labels to their control (0.20).
- **Error text:** `Last error:` is now `Last DOM channel error:`, with new hint lines and a
  `pointer-events: none` message (0.18). `app.evaluate()` interrupted by a navigation says so
  (0.20).
- **Downloads:** the download behaviour is set once per context, at the first
  `waitForDownload`/`downloadFile` (0.18).
- **Permissions:** Playwright/W3C names are mapped to CDP names (`camera` → `videoCapture`, …) (0.18).
- **`--processes` with `hooks.beforeAll`/`afterAll`** launches a browser in the parent process (0.18).
- **No required dependencies** (0.19): `playwright-core`, `axe-core` and `effect` are optional
  peers and effect is bundled. A config without `engine` runs Chromium on Direct CDP when
  `playwright-core` is absent; Firefox/WebKit, `engine: "playwright"`, `wsEndpoint`, `channel`,
  `artifacts.har` and Electron need `playwright-core`; `toPassAccessibilityAudit` throws without
  `axe-core`. Since 0.20 the type declarations do not need `effect` (see above).
- **CHANGELOG and build info:** this file ships from 0.19.1; `buildInfo.gitSha`, `spana --version`
  and `package.json`'s `gitHead` give the commit from 0.20.

## 0.19.1

Fixes regressions from 0.17.0 / 0.18.0 that broke suites moving up from 0.15.0, and an OOPIF wait stall.

- **`byRole(role, { name })` with flex/grid children.** Name-from-content put a space only between
  children whose tag is a block element (`div`, `p`, …), so a flex button made of `<span>`s
  (`Carls Café AB` + `Join as support`) got the name `Carls Café ABJoin as support` and matched
  nothing. Children now get a space unless their computed `display` is `inline`, the rule Chrome and
  Playwright use (flex and grid items are blockified). Broken since 0.17.0.
- **Clicks inside a modal `<dialog>` failed with `hit-test failed`.** When finding the visible part of
  the target, the action check clipped it by every `overflow` ancestor, including the ones outside a
  `position: fixed` box such as a modal `<dialog>` or popover in the top layer. If the dialog's
  element sits in a short `overflow: hidden/auto` container, the visible area came out empty, so no
  click point was found. The walk now stops at a `position: fixed` box (its own overflow still
  clips). The faulty clipping dates from 0.17.0, but a failed hit-test was ignored there for targets
  already in the viewport; 0.18.0 made that failure fatal.
- **`hasText` matched an `<option>`'s `value`.** The `hasText` / `hasNotText` filter fell back to
  `el.value` for every element, so `getByText(/voucher:/)` found options whose value is
  `voucher:<id>`. Only a button-like `<input>` (`button`, `submit`, `reset`) is matched by its value
  now. Broken since 0.17.0.
- **Clicks land on the exact center again.** The click point was rounded to whole pixels before it
  was tried, which moves it by up to 0.5px. On a two-line auto-growing textarea the center sits on
  the line boundary, so a click put the caret at the end of line 1 instead of line 2. Spana now tries
  the exact center first, as 0.15.0 and Playwright do, and the rounded points only after that.
  Broken since 0.17.0.
- **No 5 s stall per step in a cross-origin iframe.** `fill` and text/value assertions on an element
  inside an OOPIF first waited their whole timeout in the main frame, which cannot see into it, and
  only then tried the iframe. They now go straight to the iframe that holds the element.
