---
title: Virtual Clock
description: Skip debounce, toast and session timers in web tests. How --virtual-clock, defaults.virtualClock and app.clock work, and what they do not speed up.
---

Many web tests wait for the page's own timers: a 500 ms search debounce, a 3 second toast, a 15 minute
session timeout. The virtual clock jumps over those timers, so the test does not wait.

There are two ways to use it:

- **`--virtual-clock`** for the whole suite: `app.waitForIdle()` jumps over short timers.
- **`app.clock`** in one flow: you decide when time moves.

It works on web with Direct CDP (the default) and with Playwright. It is off by default.

## For the whole suite

```bash
spana test --virtual-clock
```

Or in `spana.config.ts`:

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  platforms: ["web"],
  apps: { web: { url: "http://localhost:3000" } },
  defaults: { virtualClock: true },
});
```

Each web flow then starts with a clock that is installed before the page's own scripts. The clock runs
in real time until the flow calls `app.waitForIdle()`:

```ts
import { flow } from "spana-test";

export default flow("search and save", async ({ app, expect }) => {
  await app.fill({ testID: "search" }, "shoes");
  await app.waitForIdle(); // jumps over the 500 ms debounce
  await expect({ testID: "results" }).toHaveText("Results for shoes");

  await app.tap({ testID: "save" });
  await expect({ testID: "toast" }).toBeVisible(); // check it before the clock moves
  await app.waitForIdle(); // jumps over the 3 second toast
  await expect({ testID: "toast" }).toBeHidden();
});
```

**Only `app.waitForIdle()` moves the clock.** Other steps wait in real time. A suite that never calls it
gets no faster.

### Settings

Use an object in place of `true` to change the defaults. `--virtual-clock` keeps these settings.

| Setting                    | Default | What it does                                                                 |
| -------------------------- | ------- | ---------------------------------------------------------------------------- |
| `time`                     | Now     | Page time at the start of each flow, for example `"2026-01-15T09:00:00Z"`    |
| `autoAdvanceDebouncesMs`   | `5000`  | The furthest one `waitForIdle()` moves the clock                             |
| `autoAdvanceOnWaitForIdle` | `true`  | `false` installs the clock but moves it only when the flow calls `app.clock` |

The 5 second limit is there on purpose. It covers debounces and toasts, but does not trigger a session
timeout by accident.

## In one flow

Call `app.clock.install()` before the action that starts the timer. You do not need `--virtual-clock`.

```ts
import { flow } from "spana-test";

export default flow("the user is signed out after 15 minutes", async ({ app, expect }) => {
  await app.clock.install();
  await app.tap({ testID: "sign-in" }); // starts the 15 minute timer
  await app.clock.flushTimers(); // runs timers up to one hour ahead
  await expect({ testID: "session" }).toHaveText("Signed out");
});
```

A timer that started before `install()` stays on real time, and the clock cannot jump over it. If the
page starts its timers while it loads, install the clock before the page opens. Turn on
`defaults.virtualClock`, or set `execution.web.autoLaunch: false` and open the page yourself:

```ts
await app.clock.install();
await app.openLink("/"); // timers from page load now use the clock
await app.clock.flushTimers();
```

The clock stays installed when the page navigates.

| Method                                                             | What it does                                                                                  |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `install({ time? })`                                               | Start the clock. It runs in real time from `time` (default: now)                              |
| `pendingTimers()`                                                  | List the page's timers: `{ count, nextDelayMs, maxDelayMs, timers }`. Moves nothing           |
| `fastForwardIdle({ maxAdvanceMs?, maxSteps?, includeIntervals? })` | Jump from one `setTimeout` to the next until none is due within `maxAdvanceMs` (default 5000) |
| `flushTimers({ maxAdvanceMs?, maxSteps? })`                        | The same for long timers. `maxAdvanceMs` is one hour by default                               |
| `fastForward(ms)`                                                  | Jump ahead. Each due timer fires at most once                                                 |
| `runFor(ms)`                                                       | Move ahead. Intervals fire on each due tick                                                   |
| `setFixedTime(time)`, `pauseAt(time)`                              | Stop the clock at `time`                                                                      |
| `resume()`                                                         | Let a stopped clock run again. On a running clock, give the page its real clock back          |

`fastForwardIdle()` and `flushTimers()` return `{ advancedMs, firedCount, remainingTimers }`. They let the
page render after each jump, so a timer that starts another timer also works. They do not move the clock
for an interval alone, so a page with a ticker still finishes. Both stop after 1,000 jumps.

If a test does not behave as you expect, look at the timers first:

```ts
console.log(await app.clock.pendingTimers());
```

## Isolation between flows

- Each flow starts with the real clock, or with a new clock when `defaults.virtualClock` is on.
- This also holds with [`contextIsolation: "hydrated"`](/compare/spana-vs-playwright/#isolation-fresh-hot-cache-and-hydrated),
  where the page stays open between flows. A clock that one flow stopped does not stay in the next flow.
- Spana's own timeouts always use real time. A stopped page clock cannot stop them.
- If a flow stops the clock itself, `app.waitForIdle()` does not move it.

## What it does not do

- **It does not wait for the network.** On Direct CDP without `spana-bridge`, `app.waitForIdle()` jumps
  timers but does not wait for requests. After an action that loads data, wait for the result with
  `expect()`.
- **`app.newContext()` does not get the clock.** Pages in a context that you open yourself run on real
  time.
- **It does not speed up** network requests, CSS transitions, or `sleep()` in the flow.
- **It does not change your server.** Tokens, database times and cookies still use the server's clock. A
  page time far from now can make a token look expired.
- **Firefox (BiDi) and Safari** print a warning and ignore `defaults.virtualClock`. `app.clock` still
  works there in the page that is open.
- **iOS and Android** ignore it.

## Related

- [`defaults.virtualClock` in the configuration reference](/getting-started/configuration/#virtual-clock)
- [`app.clock` in Flows](/writing-tests/flows/#page-clock)
- [Write fast flows](/guides/fast-flows/)
