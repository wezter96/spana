---
title: Write fast flows
description: How to make a Spana suite run as fast as possible, with the lessons from moving real Playwright suites to Spana.
---

[Optimize your E2E suite](/getting-started/fastest-path/) gives the 5-step team playbook and
copy-paste configs. This page goes deeper into writing fast, flake-free flows — built from moving
five real Playwright suites (500+ flows) to Spana and profiling two of them flow by flow.

### Quick checklist (ordered by payoff)

1. **Read the time-sink report** printed at the end of `spana test` and remove every fixed `sleep()` ([section 4](#4-wait-for-the-right-signal-never-for-time)).
2. **Skip page timers with [`--virtual-clock`](/guides/virtual-clock/)** when your app uses client debounces, toasts, or session timeouts.
3. **Skip repeated UI sign-ins** with `execution.web.storageState` ([section 3](#3-do-not-sign-in-through-the-ui-in-every-flow)).
4. **Scale workers & processes** on `"hot-cache"` isolation, and isolate per-worker data or servers above ~16 workers ([sections 2 & 2b](#2-run-more-workers)).
5. **Turn on `instantAnimations: true`** (~6% faster per test with zero behavior change unless testing motion) ([section 7](#7-turn-off-what-you-do-not-test)).
6. **Filter & shard CI runs** with `--changed-since origin/main`, `--timings`, `--shard`, and cross-process `--bail` ([CI/CD guide](/guides/ci-integration/)).

In the suites we profiled, most flow time was **not** the app and not Spana: it was the test code
waiting on fixed timers. In a 468-flow suite, 56% of all flow time was sleeps and waits that always
ran to their timeout; in a 138-flow suite, 69% was `sleep()` calls in the flows. Removing them
halved the first suite's run time. Spana 0.29 prints these waits at the end of every run (see
[section 4](#4-wait-for-the-right-signal-never-for-time)). The items below remove the waits the
test can control.

## 1. Use the defaults, and the current version

- Use **Spana 0.29.0 or newer**. Skip 0.26.0 (`expect.not.toHaveURL` / `expect.not.toHaveTitle`
  fail in every flow).
- Keep `execution.web.contextIsolation` at its default, `"hot-cache"`. Each flow still gets
  clean cookies, storage, IndexedDB, service workers and permissions, but the browser keeps its
  HTTP and compiled-code caches. Use `"fresh"` only for the few flows that need a cold browser.
- Keep the default browser, `chrome-headless-shell`. It is faster than full Chrome. Spana takes the
  newest shell it finds. If the machine only has an old one (for example Playwright 1.64's
  revision 1248, which has a crash bug), run `npx spana install headless-shell`.
- Keep `execution.web.warmBrowser: true` for local runs, so Chromium stays up between runs.

## 2. Run more workers

- Since 0.29, a headless, local, web-only run without `--workers` or `defaults.workers` uses half
  the logical CPUs. Try more: on a 32-core machine a 468-flow suite kept getting faster up to 24
  workers (table below). A Spana worker costs less than a Playwright worker, because up to 16
  workers share one browser process (`execution.web.maxContextsPerBrowser`, 16 on Direct CDP
  since 0.29, 2 with `contextIsolation: "fresh"` since 0.46).
- After the fixed sleeps are gone (section 4), the limit is usually your app server, its database
  or the machine's CPU, not Spana. Watch them while you raise the count. In the suite below the API,
  SSR server and Postgres together never used more than ~3 cores, even at 48 workers.
- Flows that run at the same time must not use the same data (see
  [section 2b](#2b-isolate-data-for-high-worker-counts)). A suite that shares one database row
  between flows can only run with 1 worker.
- In CI, split the suite over machines with `--shard i/N` and pass `--timings <path>` so each shard
  gets the same amount of work.

Measured on sokhem's suite (497 flows, 468 run, 5 projects, hot-cache, Direct CDP) on one 32-core
machine with its API, SSR server, Postgres and Redis on the same machine. Median of 3, after
removing its fixed sleeps:

| Workers | Wall time  | Note                                                        |
| ------- | ---------- | ----------------------------------------------------------- |
| 4       | 46 s       | Was 84 s with the fixed sleeps.                             |
| 24      | **18.7 s** | `gpu: "disabled"`. Was 38 s with the sleeps and 0.28's GPU. |
| 16 (PW) | 43.7 s     | Playwright's best, same machine, before the sleep fixes     |

### One browser, and the GPU setting

All workers of a run share one browser up to `maxContextsPerBrowser`, so they share **one Chrome GPU
process**. Up to 0.28, `gpu: "swiftshader"` made that process composite every frame in software,
and it stopped at about **15 cores**: the 468-flow suite stopped scaling at ~16 workers (38 s) while
half the machine was idle.

- **0.46 and newer:** nothing to do. Headless `gpu: "auto"` runs only WebGL on SwiftShader. Up to
  0.45 every new page also started a software GL context, about 40 ms of work in the one GPU
  process. A 200-flow `hydrated` run went from 38 to 14 CPU-seconds. Don't set
  `gpu: "swiftshader"` unless you need WebGPU or the old 2D canvas pixels.
- **0.29 to 0.45:** `gpu: "swiftshader"` (and `"auto"`, which was `"swiftshader"` headless) keeps WebGL on SwiftShader but composites pages on the CPU, so a page without a WebGL
  canvas costs what `gpu: "disabled"` costs. On the same suite (before the sleep fixes) 24 workers
  took 21 s with every WebGL map flow passing.
- **0.28 and older:** set `execution.web.gpu: "disabled"` for the suite and move the flows that need
  WebGL (maps, canvas 3D) into their own project that keeps SwiftShader:

```ts
projects: [
  { name: "web", testIgnore: ["**/maps/**"], use: { gpu: "disabled" } },
  { name: "webgl", testMatch: ["**/maps/**"], use: { gpu: "swiftshader" } },
],
```

Splitting the workers over more browsers (`maxContextsPerBrowser: 4`) does not fix it: each browser
gets its own GPU process, and the software rendering then fills the whole machine (38 → 33 s).

## 2b. Isolate data for high worker counts

At 16+ workers, flows that only "usually" don't overlap start to collide. In the 468-flow suite, a
flow that published a temporary listing and a flow that opened "the first card" on the listings
page failed together about once per run at 24 workers: the first card was the other flow's listing,
deleted under it.

- **Give each flow its own data.** Create the rows a flow changes inside that flow, with unique
  names (`workerIndex`, a random suffix). Open seeded records by a fixed id or name, never by
  position ("the first card", "the newest item").
- **Flows that write: a database per flow.** Postgres copies a seeded template database in
  ~100–300 ms for ~80 MB:

  ```sql
  -- once, after seeding
  ALTER DATABASE app_seed WITH IS_TEMPLATE true;
  -- per writing flow (no one may be connected to app_seed while it is copied)
  CREATE DATABASE app_flow_17 TEMPLATE app_seed;
  -- after the flow
  DROP DATABASE app_flow_17;
  ```

  Point the app at that database for the flow's requests (for example a test-only header or cookie
  that the API reads to pick the connection), and give the flow's Redis keys a prefix in the same
  way (`flow17:session:…`). Flows that only read can share the seeded database.

- **Flows that write: a server and database per worker.** Make `webServer` a function and every
  worker gets its own servers. Spana starts them before the worker's first flow, waits for each
  `url`, and stops them after its last flow. What the command does is up to your repo: clone a
  Postgres template, copy a SQLite file, or migrate an empty database.

  ```ts
  const api = (i: number) => `http://127.0.0.1:${21000 + i * 2}`;
  const web = (i: number) => `http://127.0.0.1:${21001 + i * 2}`;

  export default defineConfig({
    apps: { web: { url: ({ workerIndex }) => web(workerIndex) } },
    webServer: ({ workerIndex: i }) => [
      {
        command: `dropdb --if-exists --force app_${i} && createdb -T app_seed app_${i} && exec bun src/server.ts`,
        env: { PORT: String(21000 + i * 2), DATABASE_URL: `postgres://localhost/app_${i}` },
        url: api(i),
      },
      {
        command: "exec bun serve-dist.ts",
        env: { PORT: String(21001 + i * 2), API_URL: api(i) },
        url: web(i),
      },
    ],
  });
  ```

  Measured on a 200-flow suite that could only run with 1 worker (Ryzen 9 9950X3D, 16 cores):

  | Setup                                                                                 | Time  |
  | ------------------------------------------------------------------------------------- | ----- |
  | 1 worker, dev server                                                                  | 104 s |
  | 1 worker, bundled app, Postgres data in memory                                        | 71 s  |
  | The same, with `--workers 16 --processes 16 --timings` and its own servers per worker | 11 s  |

  Bundling the app takes 9 s more, once. Things to know:
  - **Bundle the web app once** and serve the files. A cold dev server per worker spent up to 9 s
    compiling the first page.
  - **Put the signed-in session in the seed database.** A `setup` project signs in on one worker's
    database only. Saved `localStorage` belongs to one origin, port included.
  - **Raise the database's connection limit.** 16 servers with a pool of 10 pass Postgres' default
    of 100.
  - A flow that builds URLs itself needs `ctx.workerIndex`. With `--processes` equal to `--workers`
    it can also read `SPANA_WORKER_INDEX`.
  - Pass `--timings <path>` so the slowest flow starts first. Start with one worker per physical
    core: 20 and 24 workers were slower here.

- **Per-worker data.** `hooks.beforeWorker({ workerIndex, workerCount, project })` runs once per
  worker before its first flow (in every worker process), so each worker can get its own tenant,
  user or schema. Flows read the same index as `ctx.workerIndex`. `SPANA_WORKER_INDEX` is set only
  when each process runs one worker (`--processes` equal to `--workers`).
- **Flows that cannot be isolated: lock them, don't poll.** A flow that changes instance-wide
  settings can be `exclusive: true` (or tagged, with `scheduling.exclusiveTags`), and flows that
  share one resource can take a named lock (`locks: ["instance:acme"]`, or `scheduling.locks` by
  tag). Spana gives a waiting worker another flow instead of idling, and runs all exclusive flows
  in one window. See [`scheduling`](/getting-started/configuration/#scheduling).
- **Keep load-sensitive waits honest.** At high worker counts the CPU is busy and a 5 s cap on an
  autocomplete or dialog animation starts to fail. Wait for the condition (`expect(...)`), not for
  a fixed time with a fixed cap.

## 3. Do not sign in through the UI in every flow

- Sign in once per user role, save the state, and load it with `execution.web.storageState`.
  A UI sign-in costs 0.5–2 s per flow. Keep one flow that tests the sign-in page itself.
- For mobile and desktop apps, use the bridge to set the signed-in state.

## 4. Wait for the right signal, never for time

- Never use fixed sleeps (`sleep(500)`, `setTimeout` in a flow). They are always too long or too
  short, and in real suites they are most of the run time. The `@interfere/landmines` lint rule
  `no-fixed-sleep` finds them.
- **Find them with the time-sink report.** Since 0.29, every run ends with where the flow time
  went, when there is at least 1 s of idle time. For example:

  ```text
  --- Where flow time went (Σ 335.0s across flows) ---
    idle 187.2s (56%): fixed sleeps 71.0s, waits that hit their timeout 5.0s, slow evaluate 111.2s · navigation 41.8s (12%) · actions 30.1s (9%) · assertions 52.5s (16%) · other 23.4s (7%)
    Most idle flows:
      5.4s idle  A11y WCAG: Inbox [web]
            → app.evaluate at tests/accessibility.flow.ts:65 took 5.4s: a wait inside the page? For images use app.waitForImages() (skips lazy offscreen ones), else wait on a condition
      2.0s idle  Mobile menu opens [web]
            → replace sleep(500) at tests/mobile.flow.ts:42 (×4) with an expect() on what it waits for
  ```

  - **Fixed sleeps** are Node timers your flow (or `beforeEach`) awaits: `setTimeout`,
    `node:timers/promises` and `Bun.sleep`. A timer shorter than 20 ms or one that is cleared
    before it fires does not count.
  - **Waits that hit their timeout** are `app` / `expect` calls that failed with a timeout and that
    the flow caught (`.catch(() => {})`), and `isVisible(sel, { timeout })` calls that returned
    `false` after the whole timeout.
  - **Slow evaluate** is an `app.evaluate` of 1 s or more: almost always a wait inside the page.
  - The JSON reporter writes the same numbers as `timeSinks` in its `runComplete` summary, and
    each flow's `timings.sinks` has its sites. `--reporter time-sinks:<file>` writes only this
    report to its own file, for collecting it from CI shards (see
    [reporters](/reference/reporters/#the-time-sink-report-in-json)). `SPANA_TIME_SINKS=0` turns
    the report and the timer tracking off.
  - **Label the waits you mean** (0.30.1). A shared lock's poll loop or a wait for a backend job
    is not a sleep to remove, but it lands under "fixed sleeps" and hides the ones that are. Wrap it,
    and the report shows it as its own line:

    ```ts
    import { timeSink, waitUntil } from "spana-test";

    // Everything inside counts under "lock": its sleeps, its app/expect calls, all of its time.
    await timeSink.scope("lock", () => acquireLock("checkout"));

    // Poll until the callback returns a truthy value (returned), as the labeled wait "backend job".
    await waitUntil("backend job", async () => (await api.job(id)).state === "done", {
      timeout: 60_000, // default 30 s; throws `waitUntil("backend job") timed out after 60000ms`
      interval: 500, // default 200 ms
    });
    ```

    ```text
      idle 3.1s (3%): fixed sleeps 2.9s, waits that hit their timeout 0.2s, slow evaluate 0.0s · …
      labeled waits 62.2s (61%): lock 51.0s (×40), backend job 11.2s (×12)
    ```

    Labeled waits are not idle time and are not in `sleepMs`; nested labels count once, to the
    outer one. In JSON they are `timeSinks.waits` and `labeledWaitMs`, and per flow
    `timings.sinks.waits`. Outside a flow, `timeSink.scope` just runs the function.

- **Skip client-side debounces, toasts, and session timeouts with [`--virtual-clock`](/guides/virtual-clock/).**
  When the wait lives inside your page's JavaScript (e.g., a 500 ms search debounce, a 3 s toast, or
  a 15-minute idle logout), pass `--virtual-clock` (or set `defaults.virtualClock: true`) so
  `app.waitForIdle()` jumps client timers automatically, or call `app.clock.fastForwardIdle()` /
  `app.clock.flushTimers()` inside a flow. Spana's own wait timeouts stay on real time.
- **Waiting for images:** use `app.waitForImages()`, not a race of `img.decode()` against a timer.
  It skips `loading="lazy"` images outside the viewport, which the browser loads only when they
  are scrolled to. One suite's accessibility flows each sat out a 5 s timer for two lazy partner
  logos below the fold; that was 70 s of its 335 s.
- Tell Spana when your app is ready: set `window.__SPANA_APP_READY__` in the app, or set
  `execution.web.readyExpression` in `spana.config.ts`. Spana then waits for it before each
  action.
- Make the ready signal mean "the user can use it", not "it started". One client waited for React's
  root marker, which appears when hydration **starts**. Taps then hit buttons that had no handlers
  yet, and 17 flows failed. Wait until the controls are hydrated (for example, every button has its
  React props), or until your app sets its own flag.
- Do not wait for `networkidle`. Apps with polling, analytics or websockets never go idle, so the
  wait runs to its timeout. Wait for the element or state you need.
- Use `expect(...)` (it waits by itself) instead of your own loops around `evaluate`.
- Turn on `defaults.failFastWhenIdle: true`, so a wrong selector fails in a second instead of after
  the full timeout.

## 5. Do not retry actions

- Do not put a tap inside `toPass` or a retry loop. If the first tap worked but the check was early,
  the retry taps again. One client's wizard skipped a step this way. Tap once, then wait for the
  result with `expect`. Since 0.29 Spana prints a warning when `tap`, `doubleTap`, `longPress` or
  `mouse.click` runs inside `expect(fn).toPass()`.
- After a tap that opens or saves something, wait for the result the user would see (the dialog,
  the saved item, the new URL) before the next step.

## 6. Make the test server fast

- Run the tests against a **production build**, not a dev server. Dev servers compile on request
  and load CSS as separate files.
- Serve compressed files that were made at build time. One client's test server compressed every
  file on every request on one thread; making the files once at build time made the full `fresh`
  run 3% faster and closed a quarter of its gap to `hot-cache`.
- Seed the test database once per run, not once per flow, and make each flow create the rows it
  changes.

## 7. Turn off what you do not test

| Option                                                     | Use it when                                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `execution.web.instantAnimations: true`                    | You do not test animations. The most useful option of this table.                         |
| `execution.web.blockResources: ["image", "font", "media"]` | No flow checks images, fonts, media or screenshots, and the assets are large or uncached. |
| `defaults.actionStableFrames: 0`                           | Your UI does not slide elements into place before a click.                                |
| `defaults.fillVerifyMs: 0`                                 | Your inputs do not re-mount right after typing.                                           |

Real numbers, from a 424-flow, 7-app suite on 16-core CI runners (8 shards × 4 workers, Spana 0.28,
one option at a time against the same suite with none):

| Option                                                               | Effect per test             |
| -------------------------------------------------------------------- | --------------------------- |
| `instantAnimations: true`                                            | 6% faster                   |
| `failFastWhenIdle: true`, `actionStableFrames: 0`, `fillVerifyMs: 0` | No measurable change        |
| `blockResources`                                                     | 6% slower (0.28; see below) |

So: turn on `instantAnimations` first. `failFastWhenIdle`, `actionStableFrames: 0` and
`fillVerifyMs: 0` only save time on failing waits, animated layouts and re-mounting inputs; a
suite that is green and static gains nothing from them (`failFastWhenIdle` is still worth having
for fast failures while you write flows). `blockResources` is only for suites that never check
images or fonts, and pays off only when those downloads are a real part of page load: with the
default `"hot-cache"` isolation most assets come from the HTTP cache anyway.

Since 0.29, `blockResources` blocks in Chromium's network stack (`Network.setBlockedURLs`) on
both engines, so requests that are not blocked are never held up. Before 0.29 the Playwright
engine used a route handler: it paused **every** request for a round trip to the test process
and, because Playwright turns the HTTP cache off while a route is set, downloaded cacheable
scripts again on every page. On a page with 150 images, 6 fonts and 150 API calls (median of 3 ×
40 loads, warm cache) the Playwright engine went from 75 ms to 41 ms per load with blocking on;
Direct CDP already blocked this way (25 ms → 23 ms).

## 7b. Run simple flows on a light engine

A flow that only navigates, types, clicks and reads text does not need a full Chrome. Tag it, and
route the tag to a project on the obscura light engine; every other flow stays on Chromium. Run
`npx spana install obscura` once (it downloads obscura 0.2.8 and checks its SHA-256):

```ts
// flows/catalog.flow.ts
export default flow("catalog search", { tags: ["light-engine"] }, async ({ app, expect }) => { ... });

// spana.config.ts
export default defineConfig({
  apps: { web: { url: "http://127.0.0.1:8765/" } },
  projects: [
    // Tagged flows: Spana starts obscura for the run and stops it after.
    { name: "light", tags: ["light-engine"], use: { engine: "obscura" } },
    // Everything else: Chromium, as usual.
    { name: "chromium", excludeTags: ["light-engine"] },
  ],
});
```

The tag goes on the flow, so the same file runs on the light engine on every run and re-run.
`spana test --project light` runs only the tagged flows. `engine: "obscura"` takes the binary from
`spana install obscura`, else `obscura` on PATH; without one the run fails and says so (it never
falls back to Chromium). To use an obscura you run yourself, keep `engine: "cdp"` with its `cdpUrl`.

Measured on one 6-step catalog flow (Linux, Ryzen 9 9950X3D, 15 runs, medians, Spana 0.29 dev build):

| Engine                                                                               | Time per run | CPU per run | Memory (runner + browser) |
| ------------------------------------------------------------------------------------ | ------------ | ----------- | ------------------------- |
| Chrome for Testing 159, new browser per run                                          | 0.62 s       | 1.23 s      | 377 MiB                   |
| Chrome for Testing 159, warm daemon                                                  | 0.47 s       | 0.68 s      | about 610 MiB             |
| [obscura](https://github.com/h4ckf0r0day/obscura) 0.2.8 (`engine: "cdp"` + `cdpUrl`) | **0.43 s**   | **0.28 s**  | **73 MiB**                |

Most of obscura's 73 MiB is Spana's own Node process; the engine itself used 10–19 MiB.

Only tag flows that need nothing a light engine lacks. obscura 0.2.8 returns an error for WebAuthn
(passkeys), HTTP auth (`Fetch.continueWithAuth`), network throttling and `Browser.setPermission`,
accepts but ignores timezone and geolocation overrides, and has no coverage data. Because obscura
does not render or load fonts, `document.fonts.check(...)` returns `true` unconditionally and
`axe-core` accessibility audits only cover DOM/ARIA rules (layout-dependent checks such as
`color-contrast`, `target-size`, and computed visibility cannot be trusted — run full audits on
Chromium). For local HTTPS stacks with a dev CA, obscura's rustls stack has no CDP Security domain
for ignoring certificate errors; set `execution.web.caCertPath` (or `SSL_CERT_FILE`) to your PEM CA
bundle so obscura trusts it. Spana starts obscura on `127.0.0.1` with `--allow-private-network`, so
it reaches `localhost` sites; do the same if you start it yourself. Lightpanda 1.0.6
did not run this flow with Spana 0.29 (`engine: "lightpanda"`: no page target; `engine: "cdp"`:
stops after the first page).

## 7c. High-scale combinatorial suites (`app.batch()` + local emulators)

When validating hundreds of workspace × role × permission × data-state combinations, three more
levers move you past step-by-step IPC overhead:

- **`flowMatrix()` with `affinityBy`** — expands Cartesian or deterministic 2-wise pairwise suites
  and groups matching cases onto the same worker.
- **Compiled `app.batch(ops)`** — executes a sequence of actions and assertions inside Direct CDP in
  **one round-trip per flow** (with automatic fallback on non-CDP drivers).
- **Zero-dependency local emulators** — `createApiEmulator()` (in-memory SQLite CRUD/RBAC with
  per-worker slots and sub-ms snapshots) and `createAiChatEmulator()` (5 streaming formats with tool
  calls and citations).

Measured on our 800-flow / 16,240-state matrix (32-core Ryzen 9 9950X3D, `hydrated`, real headless
Chromium): step-by-step `native` **`6,486 ms`** → `dom` **`3,464 ms`** → compiled `app.batch()`
**`1,377 ms` median** (**`1,046 ms` best cold CLI / `687 ms` in-runner**). See
[High-Scale Matrices, Emulators & Filmstrips](/guides/scale-matrices-and-emulators/) and
[High-Scale & Blood Benchmarks](/compare/high-scale-and-blood/).

## 8. Use Spana's own APIs, not ports of Playwright helpers

These are built in since 0.27–0.28. Remove your own versions when you move a suite:

- File upload through a `<label>`, a wrapper or a button: `app.uploadFile`.
- Element-scoped scripts: `app.$eval` and `app.$$eval`. Do not inject or patch scripts to read an
  element.
- Role filters: `byRole(role, { checked, selected, expanded, disabled, pressed, name })`. Names
  follow Playwright 1.65's rules (labels name `meter`, `progress`, `output` and `button` too).
- `waitForURL` and `toHaveURL` with a function: `(url: URL) => boolean`.
- `fill` works on an input that a popover covers, as in Playwright. `tap` still refuses a covered
  element.

Spana does not accept Playwright-only CSS extensions such as `:has-text()` and `:text-is()`. Use
`byText`, `byRole(..., { name })` or a test ID.

On macOS, an app shortcut bound to "mod" uses Cmd, not Control. Press the key your app binds on
each platform.

## 9. Measure the right way

- Compare tools on the same machine, the same day, the same app build and the same data. Run each
  side at least 3 times and use the median. Start each run when the machine is quiet (for example
  a 1-minute load under 6), and run one suite at a time.
- Count only passing runs. A run with failures or timeouts is slower or faster for the wrong
  reason.
- For a slow or stuck step, `SPANA_CDP_LOG=<file>` writes every browser message to a file.

## What did not help

Measured on the same suites, so you do not have to:

- **Virtual time** (Chrome's `Emulation.setVirtualTimePolicy`, timers ×20): −2% on the 138-flow
  suite, inside run-to-run noise, and it broke 1–3 flows per run (view transitions, polling,
  rAF-vs-timer logic). The waits were Node `sleep()` calls in the test, which page virtual time
  cannot touch. For waits inside the page (a debounce, a toast), use
  [`defaults.virtualClock`](/getting-started/configuration/#virtual-clock) or `app.clock`: they jump
  from timer to timer and leave Spana's own waits on real time.
- **A microVM per flow** (Firecracker snapshot restored per flow, with its own database, API and
  browser): the restore takes ~5 ms, but a flow inside the VM runs 1.5–3× slower and starts cold.
  It was 1.7–4.6× slower than the normal setup at the same worker count. It buys isolation, not
  speed; a template database per writing flow (section 2b) isolates the data that races at host
  speed.
- **GPU rendering for every page** (`gpu: "swiftshader"` before 0.29, see section 2): it made Chrome's
  GPU process the bottleneck. More browsers (`maxContextsPerBrowser: 4`) only moved the bottleneck
  to the whole machine.
- **API replicas or database tuning**: at 48 workers the API's main thread was at 13%, SSR at 47%,
  Postgres at 0.4 cores.

## What to expect

Measured on the client suites above (median of 3, same machine, against the same suite on
Playwright):

| Suite                                              | Spana vs Playwright          |
| -------------------------------------------------- | ---------------------------- |
| Large app suite, 468 flows, 4 workers, `hot-cache` | 1.2×                         |
| Same suite, each at its best worker count          | 1.1× (38 s vs 44 s)          |
| Same, Spana with `gpu: "disabled"`                 | 2.2× (~20 s vs 44 s)         |
| Same suite, small smoke set                        | 1.6×                         |
| Studio app, 24 flows                               | 1.75× (1.9× after the build) |
| Agent IDE app, 15 flows                            | 5.3×                         |
| Translation app, 138 flows, 4 workers              | 5.1×                         |

The gain is largest where Playwright spends time on browser start-up, actionability checks and
cold caches, and smallest where the app itself is slow. If your gain is small, look for the
app-side waits in sections 3–6, and at the time-sink report at the end of the run.
