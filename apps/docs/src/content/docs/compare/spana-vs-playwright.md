---
title: Spana vs Playwright
description: Spana vs Playwright Test for engineering leaders. Measured speed, isolation modes, platform coverage, scaling, migration cost, and where Playwright is the better choice.
---

Both tools run typed end-to-end tests in TypeScript, wait for elements on their own and isolate each
test. Choose on three questions:

- **Do you test more than the web?** Spana runs one suite on web, iOS, Android and Electron.
  Playwright Test covers browsers.
- **Is CI time on Chromium your problem?** Spana was faster in our tests. How much depends on the
  isolation mode and the number of workers, from 1.1 to 5.9 times.
- **Do you need Firefox and WebKit, a large ecosystem, or Python, Java or .NET?** Choose Playwright.

## Speed

The same 40 web flows, each tool started from its own command line. Median of 3 runs, all flows passed.

**Linux x64, Ryzen 9 9950X3D, Chrome 147**

| Runner               | 1 worker | 4 workers |
| -------------------- | -------: | --------: |
| Spana, `fresh`       | 2,412 ms |  2,107 ms |
| Spana, `hot-cache`   | 1,343 ms |  1,066 ms |
| Spana, `hydrated`    | 1,061 ms |    933 ms |
| Playwright Test 1.66 | 5,363 ms |  2,340 ms |

**Apple M4 Pro, Chrome 159**

| Runner               | 1 worker | 4 workers |
| -------------------- | -------: | --------: |
| Spana, `fresh`       | 7,085 ms |  6,100 ms |
| Spana, `hot-cache`   | 3,378 ms |  2,171 ms |
| Spana, `hydrated`    | 1,635 ms |  1,619 ms |
| Playwright Test 1.66 | 9,608 ms |  8,317 ms |

**`fresh` is the like-for-like row.** It makes a new browser context for each flow, as Playwright Test
does by default. With 4 workers on Linux it was only 1.11 times faster. The larger gains come from the
other two modes, which reuse more of the browser.

These are short flows on a small test app. In a real suite your own server is often the limit, and then
the runner matters less. [Run the benchmarks yourself](https://github.com/wezter96/spana/tree/main/benchmarks/enterprise-repro)
before you decide.

## Isolation: `fresh`, `hot-cache` and `hydrated`

This is the most important difference to understand. You set it with
[`execution.web.contextIsolation`](/getting-started/configuration/).

| Mode        | Between flows                                                                                                | Use it when                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `fresh`     | New browser context                                                                                          | You want Playwright's guarantee, or test a cold load            |
| `hot-cache` | Clears cookies, storage, IndexedDB, service workers and permissions. Keeps the HTTP and compiled-code caches | Most suites. It is the default for isolated flows on Direct CDP |
| `hydrated`  | Clears cookies and storage. Keeps the loaded app running and calls your reset hook                           | A single-page app with a reset you trust                        |

- `hot-cache` can hide a bug that only a cold HTTP cache shows. Run those flows with `fresh`.
- `hydrated` is opt-in. State that your reset hook forgets stays for the next flow.

`spana migrate` sets `fresh`, so a migrated suite starts with the isolation it had.

## Architecture

Both tools control Chromium with the Chrome DevTools Protocol (CDP). The protocol is not the
difference.

|                        | Spana                                                                   | Playwright                                      |
| ---------------------- | ----------------------------------------------------------------------- | ----------------------------------------------- |
| Connection to Chromium | Direct CDP on a local WebSocket, or a private pipe with `cdpPipe: true` | CDP on a pipe, behind Playwright's own protocol |
| Browser processes      | Workers share a browser, up to `maxContextsPerBrowser`                  | One browser for each worker                     |
| Worker processes       | Workers share a process, up to `maxWorkersPerProcess` (8)               | One Node process for each worker                |
| Runtime                | Bun or Node                                                             | Node                                            |
| Required npm packages  | None besides `spana-test`                                               | `playwright` and `playwright-core`              |

Sharing processes saves startup time and memory. The cost is weaker separation: a browser crash
affects every worker that shares it. Set `maxContextsPerBrowser: 1` to give each worker its own
browser.

## Platforms

| Target               | Spana                                           | Playwright                       |
| -------------------- | ----------------------------------------------- | -------------------------------- |
| Chromium             | Direct CDP, or `playwright-core`                | Yes                              |
| Firefox              | WebDriver BiDi, or `playwright-core`            | Yes, more mature                 |
| WebKit               | `playwright-core`, or Safari on macOS           | Yes, more mature                 |
| iOS and Android apps | Yes, native and hybrid, no Appium server needed | No. Mobile browsers are emulated |
| Electron             | Yes                                             | Experimental API                 |

One flow can run on every target when your app uses the same `testID` values. Expect some
platform-specific steps for permissions, keyboards and system dialogs.

## Scaling

- **Workers.** A headless local web run uses half of the logical CPUs by default. Above 8 workers,
  Spana starts more processes that share one queue. Set the number with `--processes`.
- **Machines.** Both tools split a suite with `--shard`. Spana can balance shards by recorded time with
  `--timings`.
- **Early stop.** Both tools can stop after a number of failures. Spana's `--bail` counts them over all
  worker processes.
- **Fewer flows.** Playwright has `--only-changed`, which follows imports. Spana's `--changed-since <ref>`
  uses the filters you configure, and `--result-cache` skips flows whose inputs did not change.

## Time in the page

Both tools have a page clock. With Playwright's `page.clock` you decide when time moves. Spana's
`app.clock` does the same, and [`--virtual-clock`](/guides/virtual-clock/) also lets
`app.waitForIdle()` jump over debounce and toast timers in every flow.

## Migration

[`spana migrate`](/guides/migrating-from-playwright/) converts specs and the config without running
them, and keeps the originals. It needs no extra packages. Calls it cannot convert become a `TODO` that
fails the flow, so a half-converted test cannot pass. Plan manual work for custom fixtures, reporters
and multi-page tests.

## Where Playwright is stronger

- **Firefox and WebKit.** Playwright maintains its own builds and tests them on every release. Spana
  puts most of its work into Chromium.
- **Ecosystem.** More users, answers, plugins, integrations and engineers who already know it.
- **Debugging tools.** The Trace Viewer, UI Mode and the VS Code extension are more mature than Spana
  Studio.
- **Languages.** Python, Java and .NET as well as TypeScript. Spana is TypeScript only.
- **Track record.** A large team maintains Playwright. Spana is a young project before version 1.0, so
  expect more changes between versions.

## Which one to choose

| Your situation                                          | Choose                          |
| ------------------------------------------------------- | ------------------------------- |
| Web only, and all three browser engines block a release | Playwright                      |
| Web only, and your current CI time is fine              | Stay on Playwright              |
| Web only on Chromium, and CI time is a cost             | Try Spana on your slowest specs |
| One product on web, iOS, Android or Electron            | Spana                           |
| Tests in Python, Java or .NET                           | Playwright                      |

You can use both: keep a small Playwright suite for Firefox and WebKit, and run the Chromium and mobile
flows in Spana.

## Sources

- Raw runs: [`cross-platform-suite/results.json`](https://github.com/wezter96/spana/blob/main/benchmarks/cross-platform-suite/results.json),
  recorded 21 December 2026.
- Commands, machines and limits:
  [`benchmarks/enterprise-repro/`](https://github.com/wezter96/spana/tree/main/benchmarks/enterprise-repro).
- All tools side by side: [Feature matrix](/compare/).
