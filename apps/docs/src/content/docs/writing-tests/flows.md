---
title: Flows
description: The flow() API — defining, configuring, and exporting test flows.
---

A flow is the basic unit of a spana test. Each flow file exports a single `FlowDefinition` as its default export. spana discovers flow files named `*.flow.ts` or `*.test.ts` (plus `*.feature` for [Gherkin](/writing-tests/gherkin/)).

## Defining a flow

`flow()` has two overloads:

```ts
// Without config
flow(name: string, fn: FlowFn): FlowDefinition

// With config
flow(name: string, config: FlowConfig, fn: FlowFn): FlowDefinition
```

### Basic flow

```ts
import { flow } from "spana-test";

export default flow("user can log in", async ({ app, expect }) => {
  await app.tap({ testID: "email-input" });
  await app.inputText("user@example.com");
  await app.tap({ testID: "login-button" });
  await expect({ testID: "home-screen" }).toBeVisible();
});
```

### Flow with config

```ts
export default flow(
  "checkout flow",
  {
    tags: ["smoke", "payments"],
    platforms: ["android", "ios"],
    timeout: 60000,
    autoLaunch: true,
    launchOptions: {
      deepLink: "myapp://checkout",
    },
  },
  async ({ app, expect, platform }) => {
    // ...
  },
);
```

## Effect-native flows

`effectFlow()` takes the same arguments as `flow()` but the body returns an `Effect`. Every async `app` method is `yield*`-able and fails with `DriverError`; `expect` keeps its promise API.

```ts
import { effectFlow } from "spana-test";
import { Effect } from "effect";

export default effectFlow("user can log in", (ctx) =>
  Effect.gen(function* () {
    yield* ctx.app.tap({ testID: "email-input" });
    yield* ctx.app.inputText("user@example.com");
    yield* ctx.app.tap({ testID: "login-button" });
    yield* Effect.promise(() => ctx.expect({ testID: "home-screen" }).toBeVisible());
  }),
);
```

Use it when you want Effect combinators (`Effect.all`, `Effect.timeout`, `Effect.retry`) around app actions.

## FlowContext

The function receives a `FlowContext` object:

```ts
interface FlowContext {
  app: PromiseApp;
  expect: (selector: ExtendedSelector) => PromiseExpectation;
  platform: Platform;
  sessions: Sessions;
}
```

| Property   | Type                               | Description                                                                                       |
| ---------- | ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `app`      | `PromiseApp`                       | App interaction API — tap, type, scroll, launch, etc.                                             |
| `expect`   | `(selector) => PromiseExpectation` | Assertion API — `toBeVisible`, `toBeHidden`, `toHaveText`                                         |
| `platform` | `Platform`                         | `"web"`, `"android"`, `"ios"`, `"electron"`, or `"electrobun"`                                    |
| `sessions` | `Sessions`                         | `sessions.open({ name, platform: "web", ... })` opens an extra named web session in the same flow |

## FlowConfig

```ts
interface FlowConfig {
  tags?: string[];
  platforms?: Platform[];
  timeout?: number;
  autoLaunch?: boolean;
  launchOptions?: LaunchOptions;
  artifacts?: ArtifactConfig;
  defaults?: FlowDefaults;
  when?: WhenCondition;
  skip?: boolean | (WhenCondition & { reason?: string });
  fixme?: boolean | (WhenCondition & { reason?: string });
  only?: boolean;
  retries?: number;
}

interface WhenCondition {
  platform?: Platform | Platform[];
  env?: string;
}
```

| Option           | Type                 | Default                                 | Description                                                          |
| ---------------- | -------------------- | --------------------------------------- | -------------------------------------------------------------------- |
| `tags`           | `string[]`           | —                                       | Tag strings for `--tag` filtering at the CLI                         |
| `platforms`      | `Platform[]`         | all configured                          | Restrict this flow to specific platforms only                        |
| `timeout`        | `number`             | `defaults.waitTimeout × 10`, or `60000` | Flow-level timeout in milliseconds                                   |
| `autoLaunch`     | `boolean`            | `true`                                  | Automatically launch the app before the flow starts                  |
| `launchOptions`  | `LaunchOptions`      | config default                          | Override launch defaults for this flow and for manual app.launch     |
| `artifacts`      | `ArtifactConfig`     | config default                          | Override capture behavior for this single flow                       |
| `defaults`       | `FlowDefaults`       | config default                          | Override wait / typing / stability defaults per flow                 |
| `when`           | `WhenCondition`      | —                                       | Runtime conditions that control whether the flow runs                |
| `skip` / `fixme` | Boolean or condition | `false`                                 | Do not execute the flow; `fixme` identifies a known issue in reports |
| `only`           | `boolean`            | `false`                                 | If any selected flow is focused, only focused flows run              |
| `retries`        | `number`             | Project or CLI retry count              | Number of additional attempts after a failure; `0` disables retries  |

### Skip, focus, or retry individual flows

```ts
export default flow(
  "Updates device settings",
  { fixme: { platform: "ios", reason: "Waiting for a simulator fix" }, retries: 1 },
  async ({ app }) => {
    await app.tap({ testID: "settings" });
  },
);
```

`skip` and `fixme` conditions are evaluated per target platform. If both `platform` and `env` are given, both must match (the environment variable must be nonempty). Reports count both as skipped and retain the modifier and optional reason. Use `flow.skip(name, fn)`, `flow.fixme(name, fn)`, or `flow.only(name, fn)` as shorthand; each also accepts a config argument. Remove `only` before committing so the rest of the suite runs in CI.

### Per-flow launch overrides

`FlowConfig.launchOptions` is merged on top of the project `launchOptions`, and explicit `app.launch(opts)` calls are merged last.

```ts
export default flow(
  "launch in French",
  {
    autoLaunch: true,
    launchOptions: {
      deepLink: "myapp://checkout",
      deviceState: {
        language: "fr",
        locale: "fr_CA",
      },
    },
  },
  async ({ expect }) => {
    await expect({ testID: "checkout-screen" }).toBeVisible();
  },
);
```

### Conditional execution with `when`

The `when` field lets you skip flows based on runtime conditions.

#### Platform condition

`when.platform` is checked once, against the whole set of platforms selected for the run. The flow is dropped only when none of the selected platforms match. Unlike `platforms`, it does not skip the flow on each non-matching platform inside a multi-platform run. Use `platforms` when a flow must never run on a given platform.

```ts
export default flow("iOS-specific test", { when: { platform: "ios" } }, async ({ app, expect }) => {
  // skipped when the run does not include iOS
});
```

You can also pass an array:

```ts
export default flow(
  "mobile-only test",
  { when: { platform: ["ios", "android"] } },
  async ({ app, expect }) => {
    // skipped when the run targets only web
  },
);
```

#### Environment variable condition

`when.env` skips the flow unless the specified environment variable is set to a non-empty value:

```ts
export default flow(
  "CI smoke test",
  {
    when: { env: "CI" },
    tags: ["smoke"],
  },
  async ({ app, expect }) => {
    // only runs when CI is set to any non-empty value
  },
);
```

## Compiled batch flows (`flow.batch` & `flowMatrix.batch`)

For deterministic DOM flows and large combinatorial matrices, declare a static `BatchStepOp[]` plan
(or `BatchBuilder` callback) with `flow.batch()` or `flowMatrix.batch()`. Spana compiles the plan
once and automatically hands compatible runs to the native `spana-ftlc` binary (`spana install ftlc`,
FTLC `0.5.6`) over stdin JSON, falling back transparently to the JS/TS Direct CDP runner (`--no-ftlc`)
when `spana-ftlc` is absent or a flow uses unsupported options:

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
    axes: {
      workspace: ["weyland", "tyrell"] as const,
      role: ["admin", "viewer"] as const,
    },
    affinityBy: "workspace",
  },
  ({ case: c }) => [
    { op: "evaluate", label: "bootCase", expr: `window.__spanaBoot(${JSON.stringify(c)})` },
    { op: "expectVisible", selector: { testID: "cm-title" } },
    { op: "expectText", selector: { testID: "role-badge" }, text: c.role, exact: true },
  ],
);
```

Force the native runner with `spana test --ftlc`, bypass it with `--no-ftlc`, or configure
`execution.ftlc: { enabled: true, browsers: 2 }` (`browsers: 2` helps Blood Browser at 16+ workers;
keep `1` on Chromium). See
[High-Scale Matrices, Emulators & Filmstrips](/guides/scale-matrices-and-emulators/).

## The `app` API

All methods return `Promise<void>` unless noted.

### Core interaction

| Method               | Signature                                   | Description                                                                 |
| -------------------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| `tap`                | `(selector, opts?) => Promise<void>`        | Tap an element                                                              |
| `tapXY`              | `(x, y) => Promise<void>`                   | Tap at absolute coordinates                                                 |
| `doubleTap`          | `(selector, opts?) => Promise<void>`        | Double-tap an element                                                       |
| `longPress`          | `(selector, opts?) => Promise<void>`        | Long-press an element                                                       |
| `longPressXY`        | `(x, y, opts?) => Promise<void>`            | Long-press at coordinates                                                   |
| `inputText`          | `(text) => Promise<void>`                   | Type text into the focused element                                          |
| `fill`               | `(selector, value, opts?) => Promise<void>` | Wait for a field, focus it, replace its value, and fire input/change events |
| `pressKey`           | `(key) => Promise<void>`                    | Press a named key                                                           |
| `hideKeyboard`       | `() => Promise<void>`                       | Dismiss the software keyboard                                               |
| `dismissKeyboard`    | `(opts?) => Promise<void>`                  | Use a platform-aware keyboard dismissal strategy                            |
| `swipe`              | `(direction, opts?) => Promise<void>`       | Swipe in a direction                                                        |
| `scroll`             | `(direction) => Promise<void>`              | Scroll in a direction                                                       |
| `scrollUntilVisible` | `(selector, opts?) => Promise<void>`        | Scroll until a target becomes visible                                       |
| `backUntilVisible`   | `(selector, opts?) => Promise<void>`        | Use system back until a target becomes visible                              |

Direction values are `"up" | "down" | "left" | "right"`.

When a DOM channel is connected (web, and WebViews reached via CDP or `spana-bridge`), `fill()` does all of this in one in-page call. On native-only elements it falls back to a tap plus `inputText()`, which does not clear the existing value.

`dismissKeyboard()` defaults to an auto strategy that uses the driver-specific keyboard dismissal path and falls back to Android system back when needed. `scrollUntilVisible()` and `backUntilVisible()` are useful for replacing ad hoc retry loops in mobile-heavy flows.

### Advanced gestures

| Method       | Signature                                             | Description                           |
| ------------ | ----------------------------------------------------- | ------------------------------------- |
| `pinch`      | `(selector, { scale?, duration? }?) => Promise<void>` | Perform a pinch gesture on an element |
| `zoom`       | `(selector, { scale?, duration? }?) => Promise<void>` | Perform a zoom gesture on an element  |
| `multiTouch` | `(sequences) => Promise<void>`                        | Run multiple touch sequences together |

These gestures are only available on mobile runtimes. Use them for map canvases, image viewers, and multi-finger interactions that are awkward to model with repeated taps.

### App lifecycle and navigation

| Method       | Signature                              | Description                                           |
| ------------ | -------------------------------------- | ----------------------------------------------------- |
| `launch`     | `(opts?) => Promise<void>`             | Launch the app, optionally with a deep link           |
| `stop`       | `() => Promise<void>`                  | Stop the app                                          |
| `kill`       | `() => Promise<void>`                  | Force-kill the app                                    |
| `clearState` | `() => Promise<void>`                  | Clear app data/state                                  |
| `openLink`   | `(url) => Promise<void>`               | Open a URL or deep link                               |
| `openStory`  | `(storyId, options?) => Promise<void>` | Open a Storybook story inside the web runtime         |
| `back`       | `() => Promise<void>`                  | Press the Android back button or browser history back |

`openStory()` is web-only. It uses `execution.web.storybook` when configured and falls back to `apps.web.url` plus Storybook's `iframe.html`.

### Element queries and utilities

| Method           | Signature                                                 | Description                                                                    |
| ---------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `takeScreenshot` | `(name?) => Promise<Uint8Array>`                          | Capture a screenshot and return the bytes                                      |
| `waitForImages`  | `(opts?: { timeout?, includeLazy? }) => Promise<void>`    | Web: wait until images load and decode; skips lazy images outside the viewport |
| `getText`        | `(selector, opts?) => Promise<string>`                    | Read the current element text                                                  |
| `getAttribute`   | `(selector, name, opts?) => Promise<string \| undefined>` | Read an element attribute                                                      |
| `isVisible`      | `(selector, { timeout? }?) => Promise<boolean>`           | Is it visible now? With `timeout`, waits up to that long for it (see below)    |
| `isEnabled`      | `(selector, opts?) => Promise<boolean>`                   | Check whether an element is enabled                                            |
| `evaluate`       | `<T>(fn \| string, ...args) => Promise<T>`                | Run JavaScript in the page or WebView context                                  |

`getText()`, `getAttribute()`, `isVisible()`, and `isEnabled()` are useful when you need branching logic instead of a hard assertion.

**`isVisible` and Playwright.** `app.isVisible(sel)` answers at once, like Playwright's
`locator.isVisible()`. `app.isVisible(sel, { timeout })` waits up to `timeout` for the element to
become visible and returns `false` only after the whole timeout. Playwright ignores that option
and answers at once, so a ported `isVisible(sel, { timeout: 3000 })` that is usually `false`
costs 3 s per call in Spana: drop the timeout, or use `expect(sel).toBeVisible()` /
`.toBeHidden()` when you mean to wait. The time-sink report names such calls.

Visible means what it means in Playwright: `Element.checkVisibility()` is true, the element is not
`visibility: hidden`, and its box is not empty (a `display: contents` element is visible when a
child is). So `opacity: 0`, `aria-hidden`, `inert`, offscreen and covered elements count as
visible; `display: none`, `content-visibility: hidden` (also `hidden="until-found"`) and the
content of a closed `<details>` do not. Its `<summary>` is visible. (Before 0.30.1 Spana counted
the content of a closed `<details>` as visible.)

### Browser runtime helpers

| Method                       | Signature                                          | Description                                                                     |
| ---------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `mockNetwork`                | `(matcher, response) => Promise<void>`             | Fulfill matching requests with a mocked response                                |
| `blockNetwork`               | `(matcher) => Promise<void>`                       | Abort matching requests                                                         |
| `clearNetworkMocks`          | `() => Promise<void>`                              | Remove active route mocks or blocks                                             |
| `setNetworkConditions`       | `(conditions) => Promise<void>`                    | Simulate network conditions — profiles, custom throttling, or offline mode      |
| `saveCookies`                | `(path) => Promise<void>`                          | Save Playwright cookies to a JSON file                                          |
| `loadCookies`                | `(path) => Promise<void>`                          | Load cookies from a JSON file                                                   |
| `saveAuthState`              | `(path) => Promise<void>`                          | Save Playwright storage state to disk                                           |
| `loadAuthState`              | `(path) => Promise<void>`                          | Replace the browser context with saved auth state                               |
| `downloadFile`               | `(path) => Promise<void>`                          | Save the next browser download to disk                                          |
| `uploadFile`                 | `(selector, path) => Promise<void>`                | Upload a local file through a file input                                        |
| `newTab`                     | `(url?) => Promise<string>`                        | Open a new browser tab and return its ID                                        |
| `switchToTab`                | `(index) => Promise<void>`                         | Switch to a tab by index                                                        |
| `closeTab`                   | `() => Promise<void>`                              | Close the current tab                                                           |
| `getTabIds`                  | `() => Promise<string[]>`                          | List known browser tab IDs                                                      |
| `getConsoleLogs`             | `() => Promise<Array<{ type, text, location? }>>`  | Read captured browser console messages                                          |
| `getJSErrors`                | `() => Promise<Array<{ name?, message, stack? }>>` | Read captured uncaught JavaScript errors                                        |
| `getHAR`                     | `() => Promise<Record<string, unknown>>`           | Read the recorded HTTP Archive for the current run (set `artifacts.har`)        |
| `getPage`                    | `<T>() => T`                                       | Escape hatch: the underlying Playwright `Page` or CDP page object (synchronous) |
| `enableVirtualAuthenticator` | `(opts?) => Promise<string>`                       | Add a WebAuthn virtual authenticator (passkeys) and return its ID               |
| `removeVirtualAuthenticator` | `(id?) => Promise<void>`                           | Remove a virtual authenticator (default: the latest one)                        |
| `getVirtualCredentials`      | `(id?) => Promise<VirtualCredential[]>`            | List credentials stored in the virtual authenticator                            |
| `clearVirtualCredentials`    | `(id?) => Promise<void>`                           | Delete credentials stored in the virtual authenticator                          |

These helpers are available on local web runs with the Playwright or direct CDP engine. `getHAR()` returns entries when `artifacts.har` is on. `mockNetwork`, `blockNetwork`, `getConsoleLogs`, and `getJSErrors` are also implemented for Electron, Electrobun, and mobile WebViews. On Android, use a debuggable WebView or `spana-bridge`; on iOS, use `spana-bridge`. Bridge mocks intercept JavaScript fetch/XHR only. Neither option intercepts native HTTP clients. When artifact capture is enabled, failures can also write console logs, JavaScript errors, and HAR files into `spana-output/`.

#### `setNetworkConditions()`

Simulate degraded or offline network conditions across all platforms. You can use a named profile or supply custom values.

**Available profiles:** `wifi`, `4g`, `3g`, `2g`, `edge`, `offline`

```ts
// Simulate 3G network
await app.setNetworkConditions({ profile: "3g" });

// Go offline
await app.setNetworkConditions({ profile: "offline" });

// Back to normal
await app.setNetworkConditions({ profile: "wifi" });
```

Custom values still work when you need fine-grained control:

```ts
await app.setNetworkConditions({
  latencyMs: 150,
  downloadThroughputKbps: 1000,
  uploadThroughputKbps: 500,
});
```

**Platform support:**

| Platform             | Offline | Profiles   | Custom Values |
| -------------------- | ------- | ---------- | ------------- |
| Web (Chromium)       | Yes     | Yes        | Yes           |
| Web (Firefox/WebKit) | Yes     | No         | No            |
| Android emulator     | Yes     | Yes        | Yes           |
| Android device       | Yes     | No         | No            |
| iOS simulator        | Yes     | Yes (sudo) | Yes (sudo)    |
| Appium cloud         | Yes     | Yes        | varies        |

```ts
flow("web app can run with mocked APIs", async ({ app, platform }) => {
  if (platform !== "web") return;

  await app.loadAuthState("./auth/user.json");
  await app.mockNetwork("**/api/profile", {
    json: { id: "demo", name: "Demo User" },
  });
  await app.blockNetwork("**/analytics/**");
  await app.setNetworkConditions({ profile: "3g" });
  await app.evaluate(() => console.info("profile hydrated"));

  const logs = await app.getConsoleLogs();
  const jsErrors = await app.getJSErrors();
  const har = await app.getHAR();

  if (!logs.some((entry) => entry.text.includes("profile hydrated"))) {
    throw new Error("Expected the profile hydration log to be captured.");
  }

  if (jsErrors.length > 0) {
    throw new Error(`Unexpected JS errors: ${jsErrors.map((entry) => entry.message).join(", ")}`);
  }

  if (!Array.isArray((har as { log?: { entries?: unknown[] } }).log?.entries)) {
    throw new Error("Expected HAR output to contain request entries.");
  }

  await app.saveCookies("./tmp/cookies.json");
});
```

### Storybook-backed component flows

Storybook is a good isolated surface for Spana's web runtime when you want component-level checks without giving up real-browser automation.

```ts
flow("primary button story passes smoke checks", async ({ app, expect, platform }) => {
  if (platform !== "web") return;

  await app.openStory("components-button--primary", {
    args: { label: "Save", disabled: false },
    globals: { theme: "dark" },
  });

  await expect({ text: "Save" }).toBeVisible();
  await expect({ text: "Save" }).toMatchScreenshot("storybook-button");
});
```

Set `execution.web.storybook.url` when Storybook runs on a different origin from your main app. `args` and `globals` support scalar values (`string`, `number`, `boolean`, `null`).

### Fast state helpers

| Method         | Signature                    | Description                                                                                                                                                                                                                                   |
| -------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitForIdle`  | `(opts?) => Promise<void>`   | Wait for in-flight requests, animations, and renders to settle (needs `spana-bridge` or Firefox; no-op otherwise). With [`defaults.virtualClock`](/getting-started/configuration/#virtual-clock) it also jumps over the page's pending timers |
| `setStorage`   | `(entries) => Promise<void>` | Inject `localStorage`, `sessionStorage`, and cookies directly                                                                                                                                                                                 |
| `clearStorage` | `(opts?) => Promise<void>`   | Clear `localStorage` and `sessionStorage` without a UI flow                                                                                                                                                                                   |
| `resetFast`    | `() => Promise<void>`        | Clear storage and reload instead of a full app reset, where the driver supports it; otherwise falls back to `clearState`                                                                                                                      |

`setStorage` and `clearStorage` run through `evaluate()`, so they work wherever `evaluate()` works. With `spana-bridge` connected, `clearStorage` can also clear cookies, IndexedDB, and Capacitor Preferences.

### Hybrid / WebView helpers

| Method              | Signature                      | Description                                |
| ------------------- | ------------------------------ | ------------------------------------------ |
| `getContexts`       | `() => Promise<string[]>`      | List available native and WebView contexts |
| `getCurrentContext` | `() => Promise<string>`        | Read the currently active context          |
| `switchToContext`   | `(contextId) => Promise<void>` | Switch to a specific context ID            |
| `switchToWebView`   | `() => Promise<void>`          | Switch to the first available WebView      |
| `switchToNativeApp` | `() => Promise<void>`          | Switch back to the native app context      |

These helpers are useful for hybrid apps where you need to move between native chrome and embedded web content.

### JavaScript execution

`app.evaluate()` runs JavaScript inside the browser page context. Use it to read DOM state, manipulate local storage, or access browser-only globals.

```ts
flow("read page state", async ({ app, platform }) => {
  if (platform !== "web") return;

  const title = await app.evaluate(() => document.title);
  const count = await app.evaluate(
    (selector: string) => document.querySelectorAll(selector).length,
    "button",
  );

  await app.evaluate(() => {
    localStorage.setItem("feature-flag", "true");
  });

  if (!title || count === 0) {
    throw new Error("Expected page state to be readable from evaluate().");
  }
});
```

`evaluate()` runs in the web page on web, in the renderer on Electron / Electrobun, and in the WebView on mobile when a DOM channel (CDP, WebKit Inspector, or `spana-bridge`) is reachable. Pure native screens have no JavaScript context.

### Page clock

`app.clock` replaces the page's `Date`, `performance.now()`, `setTimeout`, `setInterval` and
`requestAnimationFrame`. Spana's own waits keep real time, and the next flow starts with the real
clock again, also with `contextIsolation: "hydrated"`.

```ts
flow("search shows results after its debounce", async ({ app, expect }) => {
  await app.clock.install();
  await app.fill({ testID: "search" }, "shoes");
  await app.clock.fastForwardIdle(); // the 500 ms debounce fires now
  await expect({ testID: "results" }).toBeVisible();
});
```

| Method                                    | What it does                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `install({ time? })`                      | Start a clock that runs in real time from `time` (default: now)                                       |
| `setFixedTime(time)`, `pauseAt(time)`     | Stop the clock at `time`; only the methods below move it                                              |
| `fastForward(ms)`                         | Jump ahead; each due timer fires at most once                                                         |
| `runFor(ms)`                              | Move ahead; intervals fire on every due tick                                                          |
| `nextFrame(count?)`                       | Run animation frames                                                                                  |
| `pendingTimers()`                         | `{ count, nextDelayMs, maxDelayMs, timers }` of the page's timers, soonest first                      |
| `fastForwardIdle({ maxAdvanceMs?, ... })` | Jump from one pending `setTimeout` to the next until none is due within `maxAdvanceMs` (default 5000) |
| `flushTimers({ maxAdvanceMs?, ... })`     | The same for long timers: `maxAdvanceMs` is one hour by default                                       |
| `resume()`                                | Let a stopped clock run again; on a running clock, give the page its real clock back                  |

`fastForwardIdle()` and `flushTimers()` return `{ advancedMs, firedCount, remainingTimers }`.
Intervals due on the way fire, but the clock does not move for an interval alone, so a page with a
ticker still ends. Pass `includeIntervals: true` to `fastForwardIdle()` to move for intervals too.
Both stop after `maxSteps` jumps (default 1000). They need an installed clock.

To do this in every flow, see [`defaults.virtualClock`](/getting-started/configuration/#virtual-clock).

## Per-flow artifact overrides

Use `artifacts` in `FlowConfig` when one flow needs different capture behavior from the global defaults.

```ts
export default flow(
  "checkout keeps extra diagnostics on success",
  {
    artifacts: {
      captureSteps: true,
      captureOnSuccess: true,
      consoleLogs: true,
      jsErrors: true,
      har: true,
    },
  },
  async ({ app, expect, platform }) => {
    if (platform === "web") {
      await app.openLink("/checkout");
    }

    await expect({ text: "Checkout" }).toBeVisible();
  },
);
```

Use the global config in [Configuration](/getting-started/configuration/) for your default policy, then tighten or loosen capture per flow only where it helps debugging.

## Settings export

You can export named `settings` from a flow file to apply shared config to all flows in that file:

```ts
export const settings = {
  tags: ["smoke"],
  timeout: 30000,
};

export default flow("my flow", async ({ app }) => {
  // ...
});
```

`settings` is shallow-merged on top of the flow's own `FlowConfig`, so a key set in both places takes the `settings` value.
