---
title: Write fast flows
description: How to make a Spana suite run as fast as possible, with the lessons from moving real Playwright suites to Spana.
---

[Run it the fastest way](/getting-started/fastest-path/) tells you which run mode to pick. This page
tells you how to write and set up your flows so that each run is fast and stable. It comes from
moving five real Playwright suites (500+ flows) to Spana 0.15–0.28.

In a large suite, most of the time is your app: page loads, the server, the database and waiting
for the page to be ready. Spana makes the test side fast. The items below remove the app-side
waits that the test can control.

## 1. Use the defaults, and the current version

- Use **Spana 0.28.0 or newer**. Skip 0.26.0 (`expect.not.toHaveURL` / `expect.not.toHaveTitle`
  fail in every flow).
- Keep `execution.web.contextIsolation` at its default, `"hot-cache"`. Each flow still gets
  clean cookies, storage, IndexedDB, service workers and permissions, but the browser keeps its
  HTTP and compiled-code caches. Use `"fresh"` only for the few flows that need a cold browser.
- Keep the default browser, `chrome-headless-shell`. It is faster than full Chrome. Spana takes the
  newest shell it finds. If the machine only has an old one (for example Playwright 1.64's
  revision 1248, which has a crash bug), run `npx spana install headless-shell`.
- Keep `execution.web.warmBrowser: true` for local runs, so Chromium stays up between runs.

## 2. Run more workers

- Start with `--workers 4` (or `defaults.workers`), then try 8 and more. A Spana worker costs less
  than a Playwright worker, because workers share browser processes.
- The limit is usually your app server or database, not Spana. Watch the server's CPU while you
  raise the count.
- Flows that run at the same time must not use the same data. Give each flow its own user, project
  or record (for example a unique name per flow). A suite that shares one database row between
  flows can only run with 1 worker.
- In CI, split the suite over machines with `--shard i/N` and pass `--timings <path>` so each shard
  gets the same amount of work.

## 3. Do not sign in through the UI in every flow

- Sign in once per user role, save the state, and load it with `execution.web.storageState`.
  A UI sign-in costs 0.5–2 s per flow. Keep one flow that tests the sign-in page itself.
- For mobile and desktop apps, use the bridge to set the signed-in state.

## 4. Wait for the right signal, never for time

- Never use fixed sleeps (`waitForTimeout`, `setTimeout` in a flow). They are always too long or
  too short. The `@interfere/landmines` lint rule `no-fixed-sleep` finds them.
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

## What to expect

Measured on the client suites above (median of 3, same machine, against the same suite on
Playwright):

| Suite                                              | Spana vs Playwright          |
| -------------------------------------------------- | ---------------------------- |
| Large app suite, 468 flows, 4 workers, `hot-cache` | 1.2×                         |
| Same suite, small smoke set                        | 1.6×                         |
| Studio app, 24 flows                               | 1.75× (1.9× after the build) |
| Agent IDE app, 15 flows                            | 5.3×                         |
| Translation app, 138 flows, 4 workers              | 5.1×                         |

The gain is largest where Playwright spends time on browser start-up, actionability checks and
cold caches, and smallest where the app itself is slow. If your gain is small, look for the
app-side waits in sections 3–6.
