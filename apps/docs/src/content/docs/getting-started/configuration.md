---
title: Configuration
description: Full reference for defineConfig() and all spana configuration options.
---

Configuration lives in `spana.config.ts` at the project root. Pass the config object to `defineConfig` for type safety.

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  // ...
});
```

Use `--config ./path/to/spana.config.ts` to specify a different location.

Run `spana validate-config` to validate the file without starting drivers or discovering flows.

## Full example

```ts
import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
    android: { packageName: "com.example.app", appPath: "./builds/app.apk" },
    ios: {
      bundleId: "com.example.app",
      appPath: "./builds/App.app",
      signing: { teamId: "ABCDE12345" },
    },
  },
  platforms: ["web", "android", "ios"],
  parallelPlatforms: true,
  flowDir: "./flows",
  reporters: ["console", "json", "html"],
  defaults: {
    waitTimeout: 5000,
    pollInterval: 200,
    settleTimeout: 250,
    initialPollInterval: 50,
    waitForIdleTimeout: 150,
    typingDelay: 20,
    retries: 2,
    retryDelay: 250,
    workers: 2,
  },
  artifacts: {
    outputDir: "./spana-output",
    captureOnFailure: true,
    captureOnSuccess: false,
    captureSteps: false,
    screenshot: true,
    uiHierarchy: true,
    consoleLogs: true,
    jsErrors: true,
    har: true,
  },
  execution: {
    resultCache: {
      enabled: false, // or pass --result-cache / --no-result-cache
      dir: ".spana/result-cache",
    },
    web: {
      browser: "chromium",
      engine: "playwright", // default; or "auto" | "cdp" | "blood-browser" | "obscura" | "bidi" | "lightpanda" | "safaridriver"
      cdpUrl: undefined, // e.g. "http://127.0.0.1:9222" for Lightpanda or an existing CDP browser
      wsEndpoint: undefined, // e.g. BrowserStack Automate Web Playwright wsEndpoint
      headless: true,
      chromiumSandbox: false, // default false (passes --no-sandbox for Ubuntu 23.10+ / CI runners)
      warmBrowser: true, // keep warm headless Chromium daemon alive across runs
      instantAnimations: true, // collapse CSS transitions/animations to 0.001ms
      blockResources: ["image", "font", "media"], // optional heavy asset abort
      waitUntil: "domcontentloaded", // default "domcontentloaded" on Direct CDP, "load" on Playwright
      readyExpression: undefined, // optional JS expression setting window.__SPANA_APP_READY__
      verboseLogging: false,
      storybook: { url: "http://localhost:6006" },
    },
    appium: {
      serverUrl: "https://hub.browserstack.com/wd/hub",
      reportToProvider: true,
    },
  },
  visualRegression: {
    threshold: 0.2,
    maxDiffPixelRatio: 0.01,
    baselinesDir: "./visual-baselines",
  },
  hooks: {
    beforeAll: async ({ app, platform }) => {
      /* global setup — app is available in single-process runs */
    },
    beforeEach: async ({ app }) => {
      /* reset state */
    },
    afterEach: async ({ app, result }) => {
      /* teardown */
    },
    afterAll: async ({ app, platform, summary }) => {
      /* cleanup */
    },
    beforeWorker: async ({ workerIndex, workerCount, project }) => {
      /* per-worker data (runs in every worker process) */
    },
  },
  scheduling: {
    exclusiveTags: ["@exclusive"], // run alone
    locks: { "@settings": ["instance"] }, // never two at once
  },
});
```

## `apps`

Defines the app targets for each platform.

```ts
apps: {
  web?:        { url?: string | ((ctx: { workerIndex: number; parallelIndex: number }) => string); bridge?: BridgeConfig };
  android?:    { packageName?: string; appPath?: string; cdpPort?: number; bridge?: BridgeConfig };
  ios?:        {
    bundleId?: string;
    appPath?: string;
    signing?: IOSSigningConfig;
    webkitInspectorUrl?: string;
    webkitInspectorPort?: number;
    bridge?: BridgeConfig;
  };
  electron?:   ElectronAppConfig;
  electrobun?: ElectrobunAppConfig;
  macos?: {
    appName?: string;
    bundleId?: string;
    appPath?: string;
    engine?: "jxa" | "native" | "auto" | "background" | "appium-mac2" | "o-negative";
    oNegative?: ONegativeOptions;
    computerUsePath?: string;
    appiumUrl?: string;
    bridge?: BridgeConfig;
  };
  linux?: {
    appPath?: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    engine?: "o-negative";
    headless?: boolean;
    xvfb?: boolean | "auto";
    reuseRunningApp?: boolean;
    warmApp?: boolean;
    warmAppScope?: string;
    dataDir?: string;
    remoteHost?: string;
    remotePort?: number;
    remoteToken?: string;
    idleTimeoutMs?: number;
    viewport?: { width: number; height: number };
    bridge?: BridgeConfig;
  };
  wasm?: {
    modulePath?: string;
    runtime?: "in-process" | "wasi" | "wasmtime";
    args?: string[];
    env?: Record<string, string>;
    preopens?: Record<string, string>;
    entryExport?: string;
    snapshotMemory?: boolean; // default true for in-process
  };
}
```

| Field                     | Platform    | Description                                                                                                                                    |
| ------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `web.url`                 | Web         | Base URL string or per-worker resolver `({ workerIndex, parallelIndex }) => string` (can also be overridden per flow via `FlowConfig.baseUrl`) |
| `android.packageName`     | Android     | Android application ID (e.g. `com.example.app`)                                                                                                |
| `ios.bundleId`            | iOS         | iOS bundle identifier (e.g. `com.example.app`)                                                                                                 |
| `appPath`                 | Android/iOS | Path to `.app`, `.ipa`, or `.apk` for auto-install                                                                                             |
| `signing.teamId`          | iOS         | Apple Development Team ID (required for physical devices)                                                                                      |
| `signing.signingIdentity` | iOS         | Code signing identity (default: `"Apple Development"`)                                                                                         |
| `cdpPort`                 | Android     | Explicit CDP port for Android WebView DOM access                                                                                               |
| `webkitInspectorUrl/Port` | iOS         | Explicit WebKit Inspector target for WKWebView DOM access                                                                                      |
| `bridge`                  | All         | Per-app `spana-bridge` override (replaces `execution.bridge`)                                                                                  |

`apps.electron` launches an Electron app (`entry` or `executablePath`, plus `args`, `cwd`, `env`, `url`) or attaches to a running one with `cdpUrl` / `cdpPort`. Since 0.26 it starts Electron with `--remote-debugging-port` and drives the first window with the Direct CDP engine, so `playwright-core` is not needed (the binary comes from `executablePath` or the `electron` package in the app folder). Set `engine: "playwright"` to keep Playwright's `_electron.launch()`. `apps.electrobun` takes `executablePath` or `appDir`, `args`, `cwd`, `env`, `renderer` (`"native"` or `"cef"`), `cdpUrl` / `cdpPort`, `webkitInspectorPort`, and `url`. Both accept `bridge`.

### macOS in the background

The default engine, `"jxa"`, clicks with the Mac's own pointer, so you cannot use the Mac during a run. `engine: "background"` clicks and types in the app's window while you keep working in another app:

```ts
apps: {
  macos: { appName: "Notes", engine: "background", computerUsePath: "./tools/computer-use" },
}
```

- It uses [blood-computer-use](https://github.com/robzilla1738/blood-computer-use), which you install yourself. It needs an Apple silicon Mac with macOS 15 or later. Without `computerUsePath`, spana looks for `computer-use` on your `PATH`.
- `appName` is required, exactly as the menu bar shows it. Clicks and keys go only to windows with that app name, so close other copies of the app. Opening a link can still bring another app to the front.
- Nothing asks before a click or a key press, also not on buttons such as Send or Delete.
- Allow Accessibility and Screen Recording for the terminal that runs spana.
- Long press is not supported, and a swipe ignores its duration. A swipe must start inside the app's window, so prefer swiping on an element. Screenshots show the window in use, not the whole screen.

## `platforms`

```ts
platforms?: Array<
  | "web"
  | "android"
  | "ios"
  | "electron"
  | "electrobun"
  | "macos"
  | "windows"
  | "linux"
  | "wasm"
  | "android-tv"
  | "tvos"
  | "harmonyos"
>
```

Which platforms to run tests on by default. Can be overridden per-flow with `FlowConfig.platforms` and at the CLI with `--platform`.

Default: `["web"]`

## `parallelPlatforms`

```ts
parallelPlatforms?: boolean
```

Run platform groups concurrently instead of serially.

Default: `false`

This is most useful when your web, Android, and iOS runs use independent resources. CLI parallel controls such as `--parallel`, `--workers`, and `--devices` can still force concurrent execution for the selected run.

## `flowDir`

```ts
flowDir?: string
```

Directory to discover flow files from. spana searches it recursively for `*.flow.ts`, `*.test.ts`, and `*.feature` files. A single file path also works.

Default: `"./flows"`

Relative paths are resolved from the directory that contains the config file, not from the current shell directory.

## `reporters`

```ts
reporters?: string[]
```

One or more reporter names or custom reporter module paths. Available reporters:

| Name      | Output                                                                   |
| --------- | ------------------------------------------------------------------------ |
| `console` | Human-readable terminal output (default)                                 |
| `json`    | Structured JSON events to stdout                                         |
| `junit`   | JUnit XML — compatible with CI artifact ingestion                        |
| `html`    | Self-contained HTML report with embedded screenshots                     |
| `allure`  | Allure-compatible result files                                           |
| `github`  | Markdown summary (`github-pr-summary.md`) and GitHub Actions job summary |

Default: `["console"]`

A custom reporter is a relative path (e.g. `"./reporters/slack.ts"`) whose default export is a `Reporter` object or a `(options: { outputDir: string }) => Reporter` factory. See [Custom Reporters](/reference/custom-reporters/).

## `execution`

Execution mode and remote Appium settings.

```ts
execution?: {
  mode?: "local" | "appium";
  web?: {
    browser?: "chromium" | "firefox" | "webkit";
    engine?: "playwright" | "auto" | "cdp" | "lightpanda" | "obscura";
    cdpUrl?: string;
    wsEndpoint?: string;
    executablePath?: string;
    channel?: string;
    chromiumBinary?: "auto" | "headless-shell" | "chrome";
    headless?: boolean;
    chromiumSandbox?: boolean;
    waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
    readyExpression?: string;
    instantAnimations?: boolean;
    blockResources?: Array<"image" | "font" | "media" | "stylesheet">;
    warmBrowser?: boolean;
    warmBrowserScope?: string;
    freshContextPerFlow?: boolean;
    contextIsolation?: "hot-cache" | "fresh" | "hydrated";
    hydratedResetScript?: string;
    autoLaunch?: boolean;
    maxContextsPerBrowser?: number;
    virtualAuthenticator?: boolean | VirtualAuthenticatorOptions;
    storageState?: string;
    verboseLogging?: boolean;
    storybook?: {
      url?: string;
      iframePath?: string;
    };
  };
  bridge?: {
    enabled?: boolean;
    port?: number;           // default 9333
    host?: "localhost" | "127.0.0.1" | "::1"; // default "127.0.0.1"
    url?: string;
    connectTimeout?: number; // ms, default 5000
  };
  warmDaemons?: {
    enabled?: boolean;
    reuseSession?: boolean;
    stateFile?: string;
  };
  ftlc?: {
    enabled?: boolean | "auto"; // default "auto" (uses spana-ftlc when installed)
    binaryPath?: string;        // explicit path to spana-ftlc binary
    browsers?: number;          // browser processes spawned by spana-ftlc (default 1)
  };
  appium?: {
    serverUrl?: string;
    capabilities?: Record<string, unknown>;
    platformCapabilities?: {
      android?: Record<string, unknown>;
      ios?: Record<string, unknown>;
    };
    capabilitiesFile?: string;
    autoStart?: boolean;
    autoStartBinary?: string;
    autoStartArgs?: string[];
    reportToProvider?: boolean;
    cloudProvider?: string;
    browserstack?: {
      app?: { id?: string; path?: string; name?: string; customId?: string };
      local?: { enabled?: boolean; binary?: string; identifier?: string; args?: string[] };
      options?: Record<string, unknown>;
    };
    saucelabs?: {
      app?: { id?: string; path?: string; name?: string };
      connect?: { enabled?: boolean; binary?: string; tunnelName?: string; args?: string[] };
      options?: Record<string, unknown>;
    };
  };
}
```

Use `execution.web` to configure the local browser runtime for web flows.

| Field                   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser`               | Browser for local web runs: `chromium` (default), `firefox`, or `webkit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `engine`                | `"playwright"` (default), `"cdp"` (direct CDP to Chromium, no Playwright pipe), `"lightpanda"` (connects to `cdpUrl`, default `http://127.0.0.1:9222`), `"obscura"` (Spana starts the [obscura](https://github.com/h4ckf0r0day/obscura) light engine from `spana install obscura` and drives it over direct CDP; see [light engines](/guides/fast-flows/)), or `"auto"` (see below)                                                                                                                                                                                                  |
| `cdpUrl`                | Connect to an existing CDP browser or Lightpanda endpoint instead of launching one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `wsEndpoint`            | Connect to a remote Playwright server (e.g. BrowserStack Automate)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `executablePath`        | Explicit browser binary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `caCertPath`            | Path to a PEM CA certificate bundle trusted by `engine: "obscura"` (forwarded via `SSL_CERT_FILE` to the obscura child process, since obscura's rustls stack has no CDP Security domain for ignoring certificate errors)                                                                                                                                                                                                                                                                                                                                                             |
| `channel`               | Playwright browser channel such as `"chrome"` or `"msedge"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `chromiumBinary`        | Chromium binary when `executablePath`/`channel` are unset. `"auto"` (default since 0.24): `chrome-headless-shell` for headless runs, full Chrome for headed runs, `extensions` and `gpu: "hardware"`, and full Chrome with a one-line warning when the shell is not installed. `"chrome"` pins full Chrome (`--headless=new`); `"headless-shell"` requires the shell. `SPANA_HEADLESS_SHELL_PATH` points at a shell outside Playwright's cache                                                                                                                                       |
| `headless`              | Run without a visible browser window (default `true`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `chromiumSandbox`       | Enable Chromium's OS sandbox in Direct CDP mode (default `false`, passing `--no-sandbox` like Playwright so Ubuntu 23.10+ and GitHub Actions AppArmor userns runners work out of the box)                                                                                                                                                                                                                                                                                                                                                                                            |
| `waitUntil`             | Navigation readiness event for launch / `openLink` — defaults to `"domcontentloaded"` in Direct CDP browser-context mode and `"load"` on Playwright                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `readyExpression`       | Optional JS expression injected before page load to set `window.__SPANA_APP_READY__` (evaluated before fail-fast idle checks and DOM actions, e.g. `"document.documentElement.dataset.hydrated === '1'"`)                                                                                                                                                                                                                                                                                                                                                                            |
| `instantAnimations`     | Collapse CSS transitions and animations for faster, deterministic runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `blockResources`        | Abort `image`, `font`, `media`, or `stylesheet` requests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `warmBrowser`           | Reuse a persistent warm Chromium process across runs (Chromium only; falls back to `warmDaemons.enabled`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `warmBrowserScope`      | Key that isolates warm browsers between concurrent repos or runs. With `--processes`, a worker process keeps its browser after the run only when this or `warmBrowser: true` is set                                                                                                                                                                                                                                                                                                                                                                                                  |
| `freshContextPerFlow`   | Isolate browser state between flows; defaults to `"hot-cache"` on Direct CDP (resets cookies, storage, OPFS, IDB, CacheStorage, service workers, permissions, geolocation, WebAuthn credentials, and flow-scoped init scripts/clock/bindings across visited & iframe/fetch origins while keeping HTTP/V8 caches warm)                                                                                                                                                                                                                                                                |
| `contextIsolation`      | Direct CDP isolation strategy when `freshContextPerFlow` is enabled: `"hot-cache"` (default, ~4 ms reset) or `"fresh"` (brand-new `Target.createBrowserContext` per flow for strict cold caches)                                                                                                                                                                                                                                                                                                                                                                                     |
| `maxContextsPerBrowser` | Max worker contexts sharing one browser process under `--parallel`. Default: `16` for `cdp`, or `2` for `cdp` with `contextIsolation: "fresh"` (since 0.46: one browser makes new contexts one at a time, so more browsers are faster there); `8` for `blood-browser`; `2` for `playwright`; `1` for `obscura`. `--max-contexts-per-browser <n>` overrides it for one run                                                                                                                                                                                                            |
| `gpu`                   | `"auto"` (default): software WebGL headless, `"hardware"` headed. Since 0.46 headless `"auto"` runs only WebGL on SwiftShader and draws the rest on the CPU, like Playwright's default, so a new page costs what `"disabled"` costs. `"swiftshader"`: WebGL, WebGPU and 2D canvas on deterministic ANGLE SwiftShader; each new page costs about 40 ms more GPU-process time (this was `"auto"` before 0.46, and still is with `webgpu: true`). `"disabled"`: `--disable-gpu`, no WebGL. `"hardware"`: the host GPU (full Chrome), with software WebGL as fallback when there is none |
| `virtualAuthenticator`  | Attach a WebAuthn virtual authenticator (passkeys) to each new context; `true` or an options object                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `storageState`          | Preload Playwright cookies and storage state from a JSON file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `verboseLogging`        | Print verbose Playwright browser/page diagnostics to stdout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `storybook.url`         | Dedicated Storybook origin for `app.openStory()` / `Session.openStory()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `storybook.iframePath`  | Override Storybook's preview iframe path, default `/iframe.html`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Headless Chromium runs use `chrome-headless-shell` by default (0.24+): it starts in about 60% of the time of full Chrome `--headless=new` and runs a parallel suite about 18% faster. Screencast video, PDF, downloads, permissions, service workers, WebGL/WebGPU through SwiftShader and Document Picture-in-Picture behave the same in both. Install it with `npx spana install headless-shell` (spana downloads it from Google's Chrome for Testing into its own cache; no Playwright needed). A shell from `npx playwright install chromium` is also found. To keep full Chrome for a suite, set `execution: { web: { chromiumBinary: "chrome" } }`.

`engine: "auto"` uses the direct CDP engine when `browser` is `chromium` and you have not set `wsEndpoint` or `channel`; otherwise it uses Playwright. Since 0.26 the direct CDP engine records `artifacts.har` / `app.getHAR()` itself and supports `toMatchAriaSnapshot()` (same YAML as Playwright) and `setOrientation()`.

On Direct CDP, `artifacts.har` also takes options: `har: { content: "omit" | "embed", urlFilter, redactHeaders, maxBodyBytes }`. By default response bodies are embedded (binary ones as base64), cut to 256 KB each. `urlFilter` is a glob or substring, and `redactHeaders` (for example `["authorization", "cookie", "set-cookie"]`) replaces those header and cookie values with `[REDACTED]`. A trace with HAR off records requests without bodies. The Playwright engine treats any object as `har: true`.

### Multi-context (`app.newContext()`) and network scope notes

- Child contexts created with `app.newContext()` have independent browser contexts, cookies, storage, and WebAuthn authenticators. They are automatically closed when the owning flow exits (pass or fail). Calling any method on a closed context immediately rejects with an error containing `"Browser context closed"`.
- `app.setNetworkConditions()` and `app.setOffline()` apply across all tabs in the active browser context (both Direct CDP and Playwright).
- `contextIsolation: "hot-cache"` vs `"fresh"`: `"hot-cache"` keeps Chromium's HTTP and V8 bytecode caches warm (~4 ms between flows) while resetting cookies, `localStorage`, `sessionStorage`, OPFS, IndexedDB, CacheStorage, service workers, granted permissions, geolocation overrides, WebAuthn credentials, and flow-scoped `addInitScript` / `clock` / `exposeFunction` bindings across all visited, iframe, and fetch origins. Use `contextIsolation: "fresh"` when your suite requires brand-new browser contexts with cold HTTP/V8 caches.

`storageState` is resolved relative to `spana.config.ts`. Storybook uses URLs instead of filesystem paths, so it stays portable by pointing at the right origin for each environment.

`execution.bridge` configures the optional in-app `spana-bridge` WebSocket server shared by WebView targets. It is enabled when `enabled: true`, or when you set `port` or `url`. `execution.warmDaemons.enabled` keeps WDA / UiAutomator2 daemons alive between runs (default `false`); `reuseSession` (default `true` when enabled) reuses the active session; `stateFile` overrides where daemon metadata is stored. Use `spana daemon status` / `spana daemon stop` to inspect or stop them.

Use `mode: "appium"` when running against BrowserStack, Sauce Labs, or another Appium-compatible grid.

| Field                               | Description                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| `serverUrl`                         | Remote Appium server URL                                                          |
| `capabilities` / `capabilitiesFile` | Raw desired capabilities, with file paths resolved relative to the config file    |
| `platformCapabilities`              | Extra capabilities merged on top of `capabilities` for `android` or `ios`         |
| `autoStart`                         | Spawn a local `appium` process for the run (default `false`; ignores `serverUrl`) |
| `autoStartBinary` / `autoStartArgs` | Override the `appium` binary name and pass extra CLI args to it                   |
| `reportToProvider`                  | Mark the remote session passed/failed when the provider supports it               |
| `cloudProvider`                     | Path to a custom cloud provider module that default-exports a `CloudProvider`     |
| `browserstack`                      | BrowserStack upload, local tunnel, and capability helper settings                 |
| `saucelabs`                         | Sauce Labs upload, Sauce Connect, and capability helper settings                  |

Raw capabilities from `execution.appium.capabilities`, `capabilitiesFile`, and `--caps-json` remain the strongest override surface. Provider helper sections fill in missing provider-specific fields and can manage BrowserStack Local / Sauce Connect lifecycle when enabled. For a custom provider implementation, see [Cloud Providers](/guides/cloud-providers/).

## CLI precedence

For `spana test`, CLI flags win over config values.

| CLI flag                                       | Config field                                         |
| ---------------------------------------------- | ---------------------------------------------------- |
| `--platform`                                   | `platforms`                                          |
| `--reporter`                                   | `reporters`                                          |
| `--retries`                                    | `defaults.retries`                                   |
| `--workers`                                    | `defaults.workers`                                   |
| `--driver`                                     | `execution.mode`                                     |
| `--appium-url`                                 | `execution.appium.serverUrl`                         |
| `--appium-auto-start`                          | `execution.appium.autoStart`                         |
| `--caps` / `--caps-json`                       | `execution.appium.capabilitiesFile` / `capabilities` |
| `--changed-since <ref>`                        | Runs the configured `filters`                        |
| `--tag` / `--grep`                             | CLI-only flow selection                              |
| `--validate-config`                            | Validates config and exits                           |
| `--device` / `--devices`                       | CLI-only device selection                            |
| `--parallel`                                   | Enables concurrent execution                         |
| `--watch` / `--changed` / `--last-failed`      | CLI-only iteration controls                          |
| `--update-baselines`                           | CLI-only screenshot and ARIA baseline control        |
| `--js-coverage`                                | `artifacts.jsCoverage`                               |
| `--max-contexts-per-browser`                   | `execution.web.maxContextsPerBrowser`                |
| `--ftlc` / `--no-ftlc`                         | `execution.ftlc.enabled`                             |
| `--virtual-clock`                              | `defaults.virtualClock`                              |
| `--shard` / `--bail`                           | CLI-only execution controls                          |
| `--debug-on-failure` / `--verbose` / `--quiet` | CLI-only output and debugging controls               |

Sharding happens after tag/name/platform filtering so each shard gets a deterministic slice of the already-selected flows.

## `defaults`

Timing and retry defaults applied to all auto-wait operations. Individual operations can override these with `WaitOptions`.

```ts
defaults?: {
  waitTimeout?:   number;  // ms
  pollInterval?:  number;  // ms
  settleTimeout?: number;  // ms
  retries?:       number;
  waitForIdleTimeout?: number;
  typingDelay?: number;
  initialPollInterval?: number;
  hierarchyCacheTtl?: number;
  retryDelay?: number;
  workers?: number;
  snapshotMaxDepth?: number;
  tapMode?: "native" | "dom";
  failFastWhenIdle?: boolean;
  virtualClock?: boolean | {
    time?: string | number;
    autoAdvanceDebouncesMs?: number;
    autoAdvanceOnWaitForIdle?: boolean;
  };
}
```

| Option                | Default                                      | Description                                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitTimeout`         | `5000`                                       | Maximum ms to wait for an assertion or element lookup                                                                                                                                                                                                                               |
| `pollInterval`        | `200`                                        | Maximum ms between assertion polls                                                                                                                                                                                                                                                  |
| `settleTimeout`       | `0`                                          | Stable time required before an assertion passes                                                                                                                                                                                                                                     |
| `retries`             | `0`                                          | Retry count for failed flow executions                                                                                                                                                                                                                                              |
| `waitForIdleTimeout`  | `0`                                          | Pause after mutating actions such as tap or scroll                                                                                                                                                                                                                                  |
| `typingDelay`         | `0`                                          | Delay between typed characters                                                                                                                                                                                                                                                      |
| `initialPollInterval` | `50`                                         | First poll interval before adaptive backoff ramps up                                                                                                                                                                                                                                |
| `hierarchyCacheTtl`   | `100`                                        | Hierarchy cache freshness window in ms; set `0` to disable                                                                                                                                                                                                                          |
| `retryDelay`          | `0`                                          | Delay between failed flow retry attempts                                                                                                                                                                                                                                            |
| `workers`             | half the CPUs on headless web runs, else `1` | Max parallel workers per platform. A headless, local, web-only run without `--workers` or `defaults.workers` uses half the logical CPUs (since 0.29, like Playwright). Native, headed, `--watch` and `--debug-on-failure` runs stay serial. Set `1` for flows that must not overlap |
| `snapshotMaxDepth`    | `100`                                        | Max depth of iOS UI hierarchy snapshots                                                                                                                                                                                                                                             |
| `tapMode`             | `"native"`                                   | When a DOM channel finds the element: `"native"` real touch, or `"dom"` fast synthetic click                                                                                                                                                                                        |
| `failFastWhenIdle`    | `false`                                      | On web, fail element waits early when the page is idle and fully loaded, instead of waiting the full `waitTimeout`                                                                                                                                                                  |
| `virtualClock`        | off                                          | On web, start flows on `app.clock` and let `app.waitForIdle()` jump over pending timers (see [Virtual clock](#virtual-clock))                                                                                                                                                       |

:::caution[Upgrading to 0.29: web runs are parallel by default]
Before 0.29 a run without `--workers` or `defaults.workers` ran one flow at a time. Since 0.29 a
headless web-only run uses half the logical CPUs, on CI machines too. If your flows share state
that one changes and another reads (one test account, the same database rows, server-side
settings), set `defaults: { workers: 1 }` or give each flow its own data. Also new in 0.29:
`gpu: "auto"` gives software WebGL in headless runs (set `"disabled"` for the old behaviour).
:::

:::caution[Upgrading to 0.46: 2D canvas screenshots]
Headless `gpu: "auto"` now draws 2D canvases on the CPU, the same way Playwright does. Curves and
shadows inside a `<canvas>` get slightly different pixels. HTML and CSS are identical and WebGL
differs by at most one color level. If you compare screenshots of a 2D canvas, update those
baselines or set `gpu: "swiftshader"` to keep the old pixels.
:::

### Virtual clock

`virtualClock: true` (or `--virtual-clock`) starts every web flow with a running
[`app.clock`](/writing-tests/flows/#page-clock), installed before the page's own scripts run.
`app.waitForIdle()` then jumps over the page's pending `setTimeout`s, such as a search debounce or
a toast, instead of waiting for them.

```ts
defaults: {
  virtualClock: {
    time: "2026-01-15T09:00:00Z", // page time at the start of each flow (default: now)
    autoAdvanceDebouncesMs: 5000, // furthest one waitForIdle() moves the clock (default 5000)
    autoAdvanceOnWaitForIdle: true, // false: move the clock only with app.clock
  },
}
```

- Only `app.waitForIdle()` moves the clock. Other steps wait in real time, and Spana's own timeouts
  never run on the page's clock.
- Without `spana-bridge`, `app.waitForIdle()` moves the clock but does not wait for requests. Check what
  the page loads with `expect`.
- It does not speed up network requests, CSS transitions or `sleep()` in the flow.
- It needs Direct CDP or Playwright. Firefox (BiDi) and Safari print a warning and run
  without it. `app.clock` still works there in the page that is open.
- Examples and limits: [Virtual Clock](/guides/virtual-clock/).

## `artifacts`

Controls screenshot and hierarchy capture on test completion.

```ts
artifacts?: {
  outputDir?:        string;
  captureOnFailure?: boolean;
  captureOnSuccess?: boolean;
  captureSteps?:     boolean;
  screenshot?:       boolean;
  uiHierarchy?:      boolean;
  consoleLogs?:      boolean;
  jsErrors?:         boolean;
  har?:              boolean;
  jsCoverage?:       boolean;
  video?:            "off" | "on" | "retain-on-failure";
  playback?:         boolean;
  stepFrames?: {
    enabled?:      boolean;
    mode?:         "all" | "actions";
    format?:       "jpeg" | "png";
    quality?:      number;
    deduplicate?:  boolean;
    annotate?:     boolean;
    visualDiff?:   boolean;
    baselinesDir?: string;
    exportMp4?:    boolean;
    appLabel?:     string;
  };
}
```

| Option             | Default              | Description                                                                                              |
| ------------------ | -------------------- | -------------------------------------------------------------------------------------------------------- |
| `outputDir`        | `"./spana-output"`   | Directory to write captured artifacts                                                                    |
| `captureOnFailure` | `true`               | Capture artifacts for failed flows                                                                       |
| `captureOnSuccess` | `false`              | Capture final artifacts for passed flows                                                                 |
| `captureSteps`     | `false`              | Capture screenshots after each recorded step                                                             |
| `screenshot`       | `true`               | Include screenshots in captures                                                                          |
| `uiHierarchy`      | `true`               | Include UI hierarchy dumps                                                                               |
| `consoleLogs`      | `true`               | Include captured browser console logs on web                                                             |
| `jsErrors`         | `true`               | Include uncaught browser JavaScript errors on web                                                        |
| `har`              | `true`               | Include HAR network traces on web                                                                        |
| `jsCoverage`       | `false`              | Write `js-coverage.json` as a flow attachment for Chromium web tests (Playwright or direct CDP)          |
| `video`            | `"off"`              | Record a video of each flow: `"on"`, or `"retain-on-failure"` to keep it only for failed flows           |
| `playback`         | `false`              | Keep a step-by-step visual playback timeline for the HTML report                                         |
| `stepFrames`       | `{ enabled: false }` | Capture every-step frames (`--filmstrip`) for dark HUD `filmstrip.html`, optional Rust diff & MP4 export |

JavaScript coverage is collected for the primary page from before app launch through the end of the flow, whether the flow passes or fails. Secondary tabs and contexts are not included. Each flow gets a raw V8 coverage file; Spana does not merge coverage or generate a source-mapped report. Use `spana test --js-coverage` for a single run, or set `artifacts: { jsCoverage: true }` in the project or flow configuration.

## `hooks`

Lifecycle hooks that run around flow execution. Each hook receives a `HookContext`.

```ts
hooks?: {
  beforeAll?:    (ctx: HookContext) => Promise<void>;
  beforeEach?:   (ctx: HookContext) => Promise<void>;
  afterEach?:    (ctx: HookContext) => Promise<void>;
  afterAll?:     (ctx: HookContext) => Promise<void>;
  beforeWorker?: (ctx: WorkerHookContext) => Promise<void> | void;
  afterWorker?:  (ctx: WorkerHookContext) => Promise<void> | void;
}

interface WorkerHookContext {
  workerIndex: number;   // 0-based, unique across the run's workers and worker processes
  parallelIndex: number; // same as workerIndex
  workerCount: number;   // workers in the run (all processes), or in the project's pool
  platform: Platform;
  project?: string;      // with `projects`: the project the worker is about to run
}
```

| Hook           | When it runs                                                                     |
| -------------- | -------------------------------------------------------------------------------- |
| `beforeAll`    | Once before all flows on a platform                                              |
| `beforeEach`   | Before each individual flow                                                      |
| `afterEach`    | After each individual flow (always runs, even on failure)                        |
| `afterAll`     | Once after all flows on a platform                                               |
| `beforeWorker` | Once per worker, before its first flow (with `projects`: per worker per project) |
| `afterWorker`  | Once per worker that started, after its last flow                                |

`beforeWorker` runs where the worker runs: in each worker process when `--workers` is above
`maxWorkersPerProcess` or `--processes` is set (`beforeAll` / `afterAll` run once, in the parent).
A worker that never gets a flow does not run it. Use it for per-worker data, keyed by
`workerIndex`: a tenant, a user, a seeded schema. Flows get the same index as `ctx.workerIndex`.

`SPANA_WORKER_INDEX` (environment) is set only when each process runs one worker
(`--processes` equal to `--workers`), since workers in one process share `process.env`. Otherwise
use `ctx.workerIndex`, and pass it on to tools you start from a flow.

`beforeEach` and `afterEach` receive `app`, `expect`, `platform`, `workerIndex`, and `parallelIndex`. `beforeEach` also receives `skip` (`ctx.skip("reason")`, or `ctx.skip(condition, "reason")`). `afterEach` also receives `result` (`name`, `status`, and `error.message`). `beforeAll` and `afterAll` receive `platform`, `workerIndex`, and `parallelIndex`, and `app` when a driver is up; `afterAll` also receives `summary.results`. `beforeEach` runs before the flow's automatic launch.

### Error handling

| Hook           | On failure                                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `beforeAll`    | All flows on that platform are skipped and marked as failed                                                                            |
| `beforeEach`   | That flow is skipped and marked as failed                                                                                              |
| `afterEach`    | Warning logged, test result is not affected                                                                                            |
| `afterAll`     | Warning logged, test results are not affected                                                                                          |
| `beforeWorker` | The flow the worker took fails with `beforeWorker hook failed (worker N): …`; that worker takes no more flows, the other workers go on |
| `afterWorker`  | Warning logged, test results are not affected                                                                                          |

### Example

```ts
export default defineConfig({
  hooks: {
    beforeEach: async ({ app }) => {
      await app.launch({ clearState: true });
    },
    afterEach: async ({ app, result }) => {
      if (result?.status === "failed") {
        console.log(`Flow failed: ${result.name}`);
      }
    },
  },
});
```

Per-worker data:

```ts
export default defineConfig({
  hooks: {
    beforeWorker: async ({ workerIndex }) => {
      await fetch(`${API}/test/tenants/w${workerIndex}`, { method: "PUT" }); // idempotent
    },
  },
});

// in a flow
flow("edit profile", async ({ app, workerIndex }) => {
  await app.openLink(`/t/w${workerIndex}/profile`);
});
```

## `webServer`

Starts your app before the run and stops it afterwards. Give one server or a list (started in order).

```ts
webServer: { command: "bun run start", url: "http://127.0.0.1:3000", env: { PORT: "3000" } },
```

| Field                 | Default            | Meaning                                                   |
| --------------------- | ------------------ | --------------------------------------------------------- |
| `command`             | required           | Shell command that starts the server                      |
| `url` / `port`        | -                  | Spana waits until this answers                            |
| `env`                 | -                  | Extra environment variables for the command               |
| `cwd`                 | config's directory | Working directory of the command                          |
| `timeout`             | `60_000`           | Milliseconds to wait until it is ready                    |
| `reuseExistingServer` | `true` outside CI  | Use a server that already answers instead of starting one |

**One per worker:** pass a function, `({ workerIndex }) => ({ command, url })`, and each worker gets
its own servers. They start after the worker's `beforeWorker` hook and stop before `afterWorker`;
projects that share a worker share its servers. A port that already answers fails the run, unless
you set `reuseExistingServer: true`. `beforeAll` runs before these servers exist. With `projects`
and `--processes`, projects that run at the same time use the same worker numbers: chain them with
`runAfter`. See [a server and database per worker](/guides/fast-flows/#2b-isolate-data-for-high-worker-counts).

## `scheduling`

Flows that must not run beside others, declared once instead of polling a lock in the flow.

```ts
scheduling?: {
  exclusiveTags?: string[];            // flows with any of these tags run alone
  locks?: Record<string, string[]>;    // tag -> lock names the flow takes
}
```

```ts
export default defineConfig({
  scheduling: {
    exclusiveTags: ["@exclusive"], // changes instance-wide settings
    locks: { "@settings": ["instance"] }, // never two @settings flows at once
  },
});
```

The same can be set on a flow: `flow("…", { exclusive: true }, fn)` or
`flow("…", { locks: ["instance:acme"] }, fn)`. Tags match with or without a leading `@`.

- **Locks.** Flows sharing a lock never overlap; every other flow runs beside them. A worker
  never waits behind a lock while another flow could run: it takes the next flow that conflicts
  with nothing running.
- **Exclusive.** The flow runs with no other flow in the run. Spana runs all exclusive flows in
  one window at the start of the pool, back to back, before other flows start, so the pool is
  never drained for them (draining once per exclusive flow cost ~7% of a 53-flow, 4-worker shard
  in a simulation of the scheduler; the window costs nothing extra). While an exclusive flow runs,
  the other workers wait: prefer a lock when only some flows conflict.
- **Scope.** Locks hold within one `spana test` run: across its workers, its worker processes
  (they claim from the parent's queue, which holds the locks), and projects running in the same
  wave. They do **not** hold across separate `--shard` jobs or machines: keep flows that share a
  resource on one shard, or lock it yourself.
- A serial suite (`suite.serial`) takes the locks of all its flows. A failed flow releases its
  lock after its retries.

## `projects`: ordering and workers

```ts
projects: [
  { name: "setup", testMatch: ["setup.flow.ts"] },
  { name: "main", dependencies: ["setup"], excludeTags: ["exclusive"] },
  { name: "exclusive", tags: ["exclusive"], runAfter: ["main"], workers: 1 },
],
```

| Option         | Meaning                                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dependencies` | Run after these projects, **only if they passed**. `--project <name>` also runs them.                                                                                               |
| `runAfter`     | Run after these projects, **whether they passed or not** (an ordering, not a condition). `--project <name>` does not pull them in. A failure anywhere still fails the run (exit 1). |
| `workers`      | Workers for this project, overriding `--workers` / `defaults.workers`. When several projects run in one wave, the run's worker count stays the total and this caps the project.     |
| `teardown`     | A project to run after this one, always.                                                                                                                                            |

A project is skipped only when a project in its `dependencies` failed or was skipped; other
projects in later waves still run (before 0.31 any failure stopped every later wave).

## Per-flow configuration

The `flow()` function accepts an optional config object as its second argument, letting you override global settings for a single flow.

```ts
import { flow } from "spana-test";

flow(
  "checkout",
  {
    timeout: 30000,
    tags: ["smoke"],
    artifacts: { captureSteps: true },
    launchOptions: { deepLink: "myapp://checkout" },
  },
  async ({ app }) => {
    // ...
  },
);
```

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
}
```

| Option          | Default                                 | Description                                                                   |
| --------------- | --------------------------------------- | ----------------------------------------------------------------------------- |
| `tags`          | `[]`                                    | Tags for CLI filtering with `--tag`                                           |
| `platforms`     | —                                       | Restrict a flow to specific platforms                                         |
| `timeout`       | `defaults.waitTimeout × 10`, or `60000` | Overall flow timeout in ms                                                    |
| `autoLaunch`    | `true`                                  | Automatically launch the app before the flow starts                           |
| `launchOptions` | —                                       | Per-flow launch defaults merged on top of project `launchOptions`             |
| `artifacts`     | —                                       | Per-flow artifact overrides                                                   |
| `defaults`      | —                                       | Per-flow wait, typing, cache, and idle timing overrides                       |
| `when`          | —                                       | Runtime conditions such as `platform` or environment-variable gates           |
| `exclusive`     | `false`                                 | Run with no other flow at the same time (see [`scheduling`](#scheduling))     |
| `locks`         | —                                       | Lock names; flows sharing one never overlap (see [`scheduling`](#scheduling)) |

The per-flow `artifacts` object is merged with the global `artifacts` config, so you only need to specify the fields you want to override. For example, enabling `captureSteps` on a single flow:

```ts
flow(
  "visual regression",
  { artifacts: { captureSteps: true, captureOnSuccess: true } },
  async ({ app }) => {
    // Every step is captured, and the final state is saved even on success
  },
);
```

## `launchOptions`

Default launch options applied to each flow launch. `FlowConfig.launchOptions` overrides these defaults for one flow, and explicit `app.launch(opts)` calls are merged on top of both.

```ts
launchOptions?: LaunchOptions
```

```ts
export default defineConfig({
  launchOptions: {
    clearState: true, // fresh state every run
  },
});
```

### `LaunchOptions` reference

```ts
interface LaunchOptions {
  clearState?: boolean;
  clearKeychain?: boolean;
  deepLink?: string;
  launchArguments?: Record<string, unknown>;
  deviceState?: DeviceStateConfig;
}

interface DeviceStateConfig {
  language?: string;
  locale?: string;
  timeZone?: string;
}
```

| Option            | Default | Description                                                                          |
| ----------------- | ------- | ------------------------------------------------------------------------------------ |
| `clearState`      | `false` | Clear app data/storage before launch                                                 |
| `clearKeychain`   | `false` | Clear the iOS keychain before launch (simulator only)                                |
| `deepLink`        | —       | Open the app via a deep link URL                                                     |
| `launchArguments` | —       | Key-value pairs passed as launch arguments to the app                                |
| `deviceState`     | —       | Launch-time language / locale / time-zone overrides where the runtime can honor them |

#### Platform behavior

| Option            | Web                          | Android                                                    | iOS                                                                           |
| ----------------- | ---------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `clearState`      | Clears cookies, localStorage | `adb shell pm clear`                                       | Resets app permissions                                                        |
| `clearKeychain`   | No-op                        | No-op (warns)                                              | `xcrun simctl keychain reset`                                                 |
| `launchArguments` | No-op                        | Passed as `--es` extras via `am start`                     | Appium iOS: process args via `mobile: launchApp`; local WDA: warns + ignores  |
| `deviceState`     | Warns + ignores              | Appium: session-start caps; local Android: warns + ignores | Appium: session caps + launch-time process config; local WDA: warns + ignores |
| `deepLink`        | Navigates to URL             | `adb shell am start -d <url>`                              | `xcrun simctl openurl` / WDA                                                  |

Android `launchArguments` are string extras. For example:

```ts
await app.launch({
  launchArguments: {
    featureFlag: "on",
    buildVariant: "staging",
  },
});
```

`deviceState` is for launch-time localization and time-zone setup. It does **not** mutate the device clock mid-run. In Appium mode, suite-level `launchOptions.deviceState` is also mapped into session capabilities so defaults apply even when Appium keeps `autoLaunch` off. Common locale forms such as `fr_CA` / `fr-CA` are normalized for Appium, but Android still needs both language and region information available.

#### Per-flow usage

Use `FlowConfig.launchOptions` when one flow needs a different launch profile than the project defaults:

```ts
flow(
  "checkout in French",
  {
    autoLaunch: true,
    launchOptions: {
      clearState: true,
      deepLink: "myapp://checkout",
      deviceState: {
        language: "fr",
        locale: "fr_CA",
        timeZone: "America/Toronto",
      },
    },
  },
  async ({ app }) => {
    // ...
  },
);
```

When `autoLaunch` is `false`, you can still call `app.launch()` manually. The project and per-flow defaults are merged first, then the manual call wins:

```ts
flow("onboarding", { autoLaunch: false }, async ({ app }) => {
  await app.launch({ deepLink: "myapp://welcome" });
  // ...
});
```

## `visualRegression`

Project-level defaults for screenshot assertions.

```ts
visualRegression?: {
  threshold?: number;
  maxDiffPixelRatio?: number;
  baselinesDir?: string;
}
```

| Option              | Default                                | Description                                         |
| ------------------- | -------------------------------------- | --------------------------------------------------- |
| `threshold`         | `0.2`                                  | Pixel comparison sensitivity                        |
| `maxDiffPixelRatio` | `0.01`                                 | Maximum differing pixels before the assertion fails |
| `baselinesDir`      | `__baselines__` next to each flow file | Centralize baseline screenshots in one directory    |

These values become defaults for `expect(selector).toMatchScreenshot(name, options?)`. Per-assertion options still win, and baseline rewrites are still controlled by `spana test --update-baselines`.

## `filters`

```ts
filters?: TestFilter[]
```

CI test filters that run only when you pass `spana test --changed-since <ref>`. Each filter gets the selected flows and the git changes since `<ref>`, and returns the flows to skip. `spana-test` exports `pathRuleFilter`, `deterministicImpactFilter`, and `decisionFilter`. Without `filters`, `--changed-since` warns and runs all flows. See [CI Integration](/guides/ci-integration/).
