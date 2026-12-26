import type { Platform, TapMode } from "./selector.js";
import type { NetworkCassetteConfig } from "../core/network-cassette.js";
import type {
  DeviceStateConfig,
  LaunchOptions,
  VirtualAuthenticatorOptions,
} from "../drivers/raw-driver.js";
import type { WebServerConfig, WorkerWebServerResolver } from "../runtime/web-server.js";
import type { ProjectConfig } from "../core/projects.js";
import type { SchedulingConfig } from "../core/scheduling.js";
import type { TestFilter } from "../core/filters.js";
import type { AgentProviderConfig } from "../api/agent-fixture.js";
import type { ReplayCacheMode } from "../core/replay-cache.js";
import type { PromiseApp } from "../api/app.js";
import type { PromiseExpectFn } from "../api/expect.js";
import { z } from "zod";
import { isRecord } from "../core/type-guards.js";

export type { DeviceStateConfig, LaunchOptions };

interface IOSSigningConfig {
  /** Apple Development Team ID (from developer.apple.com or Xcode) */
  teamId: string;
  /** Code signing identity (default: "Apple Development") */
  signingIdentity?: string;
}

export interface BridgeConfig {
  /** Enable the in-app spana-bridge WebSocket server. Default: auto-detected when port/url is set. */
  enabled?: boolean;
  /** Port for the runner's spana-bridge WebSocket server (default: 9333). */
  port?: number;
  /** Loopback host to bind the bridge server on (default: "127.0.0.1"). */
  host?: string;
  /** Explicit external bridge URL if already running (e.g. ws://127.0.0.1:9333). */
  url?: string;
  /** Connection timeout in ms when waiting for the app bridge to connect (default: 5000). */
  connectTimeout?: number;
}

export interface WarmDaemonConfig {
  /** Keep WDA / UiAutomator2 daemons alive across test runs and reuse them. Default: false. */
  enabled?: boolean;
  /** Reuse a single browser process across flows with fresh BrowserContexts. Default: true. */
  reuseBrowserProcess?: boolean;
  /** Reuse an active WDA/UiAutomator2 session across flows instead of recreating. Default: true when warm daemons enabled. */
  reuseSession?: boolean;
  /** Optional path to store warm daemon metadata. */
  stateFile?: string;
}

export type WebUrlResolver =
  | string
  | ((ctx: { workerIndex: number; parallelIndex: number }) => string);

export interface ONegativeOptions {
  /** Loopback host for the O-negative protocol v1 test socket (default: "127.0.0.1"). */
  remoteHost?: string;
  /** Attach directly to an already-listening `ONEG_TEST` port. */
  remotePort?: number;
  /** Auth token paired with `remotePort` (at least 16 characters). */
  remoteToken?: string;
  /** Isolated app data directory (`ONEG_DIR`). Defaults to a temporary directory per worker. */
  dataDir?: string;
  /** Default idle/reset timeout in ms (default: 10000). */
  idleTimeoutMs?: number;
  /** Reuse the live running process across flows via protocol `reset` (default: true). */
  reuseRunningApp?: boolean;
  /** Window / headless Xvfb viewport dimensions (default: 1280x820). */
  viewport?: { width: number; height: number };
  /** Use a shared headless `Xvfb` display on Linux: `"auto"` (default when headless and no DISPLAY/WAYLAND_DISPLAY), `true`, or `false`. */
  xvfb?: boolean | "auto";
  /** Keep the O-negative binary alive across CLI runs via daemon registry. */
  warmApp?: boolean;
  /** Optional isolation scope key for warm O-negative daemons. */
  warmAppScope?: string;
}

export interface LinuxAppConfig extends ONegativeOptions {
  /** Path to the compiled Linux native executable (e.g. `dist/linux/notes/notes`). */
  appPath?: string;
  /** Extra CLI arguments passed to the binary. */
  args?: string[];
  /** Working directory for launch. */
  cwd?: string;
  /** Extra environment variables passed to the binary. */
  env?: Record<string, string>;
  /** Driver engine: `"o-negative"` (default for Linux native Blood apps). */
  engine?: "o-negative";
  /** Run headless via shared `Xvfb` when no display is attached (default: true). */
  headless?: boolean;
  /** Optional spana-bridge override. */
  bridge?: BridgeConfig;
}

export interface AppConfig {
  url?: WebUrlResolver;
  packageName?: string;
  bundleId?: string;
  /** Path to .app or .ipa for auto-install on device/simulator */
  appPath?: string;
  /** iOS code signing config for physical devices */
  signing?: IOSSigningConfig;
  /** Explicit WebKit Inspector URL or port for iOS WKWebView direct DOM access */
  webkitInspectorUrl?: string;
  webkitInspectorPort?: number;
  /** Explicit CDP port for Android WebView or desktop targets */
  cdpPort?: number;
  /** Pin device locale (e.g. "en_US", "sv_SE") for predictable system UI labels */
  locale?: string;
  /**
   * Native mobile driver engine:
   * - Android: `"auto"` (default, lean on-device `app_process` agent with UiAutomator2 fallback),
   *   `"agent"` (lean agent required), `"uiautomator2"`, or `"apksim"` (in-process Android
   *   simulator via `aglose/apksim`, no emulator VM).
   * - iOS: `"auto"` (default, WDA on macOS or `agent-sim` on Linux when available), `"wda"`, or
   *   `"agent-sim"` (Linux iOS Simulator via `Developing-Gamer/agent-sim`).
   */
  engine?:
    | "auto"
    | "agent"
    | "uiautomator2"
    | "apksim"
    | "wda"
    | "agent-sim"
    | "o-negative"
    | "native-bridge";
  /** Options for `engine: "o-negative"` (Blood / O-negative protocol v1 apps). */
  oNegative?: ONegativeOptions;
  /** Options for `engine: "native-bridge"` (in-app debug SwiftUI/Compose TCP bridge). */
  nativeBridge?: {
    host?: string;
    port?: number;
    token?: string;
    reuseRunningApp?: boolean;
    timeoutMs?: number;
  };
  /** Keep `apksim` running across CLI runs via daemon registry. */
  warmApksim?: boolean;
  /** Path to the `apksim` binary for `engine: "apksim"` (default: `apksim` on PATH). */
  apksimBinaryPath?: string;
  /** Attach to an already-running `apksim --control <port>` instead of launching one. */
  apksimControlPort?: number;
  /** Run `apksim` with `--headless` (default: `true`). */
  apksimHeadless?: boolean;
  /** Slim iOS Simulator background daemons with `simslim` before booting, when installed. Default: `false`. */
  slim?: boolean;
  /**
   * iOS Simulator touch/gesture input engine (macOS):
   * - `"auto"` (default): direct CoreSimulator/SimulatorKit HID injection (`spana-ios-hid`,
   *   ~15–40 ms per tap) with seamless fallback to WDA if unavailable.
   * - `"hid"`: require direct Simulator HID injection.
   * - `"wda"`: route all touches through WDA HTTP endpoints.
   */
  inputEngine?: "auto" | "hid" | "wda";
  /**
   * iOS WDA tap endpoint strategy when not using Simulator HID:
   * - `"actions"` (default): W3C `POST /actions` (`XCSynthesizedEventRecord`) with automatic fallback to `/wda/tap`.
   * - `"wda"`: legacy `POST /wda/tap`.
   */
  tapStrategy?: "actions" | "wda";
  /** Optional `agent-sim` phone name (`--device <name>`) when using `engine: "agent-sim"` on Linux. */
  agentSimDevice?: string;
  /** Enable Reduce Motion on macOS iOS Simulators to skip 350–500 ms push/modal animations. Default: `false`. */
  reduceMotion?: boolean;
  /** Disable Android window/transition/animator scales via `adb shell settings` for faster, flake-free navigation. Default: `false`. */
  disableAnimations?: boolean;
  /** Override path to `spana-android-agent.jar` (or set `SPANA_ANDROID_AGENT_JAR`). */
  agentJarPath?: string;
  /** Override path to a precompiled `spana-ios-hid` binary (or set `SPANA_IOS_HID_BINARY`). */
  hidBinaryPath?: string;
  /** Override path to `SpanaIosHid.swift` source (or set `SPANA_IOS_HID_SOURCE`). */
  hidSourcePath?: string;
  /** HarmonyOS entry ability name for `aa start` (default: `"EntryAbility"`). */
  abilityName?: string;
  /** HarmonyOS ArkWeb fixed DevTools TCP port (`webDebuggingPort`), forwarded via `hdc fport`. */
  webDebuggingPort?: number;
  /** Explicit HarmonyOS `hdc -t <target>` ID (e.g. `"127.0.0.1:5555"` or phone serial). */
  hdcTarget?: string;
  /** Wait synchronously for Android's input dispatcher on tap/swipe `ACTION_UP` (lean agent). Default: `false` (faster). */
  syncInput?: boolean;
  /** Diagnostic screenshots use PNG by default. JPEG speeds up Android agent and iOS WDA captures. Visual assertions always request PNG. */
  screenshotFormat?: "png" | "jpeg";
  /** JPEG quality (10–100) when `screenshotFormat: "jpeg"` (Android lean agent). Default: 80. */
  screenshotQuality?: number;
  /**
   * Android: skip a flow's auto-launch (force-stop + relaunch) when the app is already in the
   * foreground and the flow asks for no `clearState`, `deepLink`, launch arguments or device
   * state. Flows then share one running app, as a WebdriverIO/Appium session does, so each flow
   * starts on the screen the previous one left. A retried flow also starts where its failed
   * attempt stopped. Default: `false`.
   */
  reuseRunningApp?: boolean;
  /**
   * Android lean agent: keep the on-device agent running after the run and reuse it on the next
   * one. Overrides `execution.warmDaemons.enabled` for the agent. Default: that setting.
   */
  warmAgent?: boolean;
  /** Optional spana-bridge override for this app target */
  bridge?: BridgeConfig;
}

export interface ElectronAppConfig {
  /**
   * Driver: "cdp" (default since 0.26) starts Electron with `--remote-debugging-port` and drives
   * it with the Direct CDP engine, no playwright-core needed; "playwright" uses `_electron.launch`.
   */
  engine?: "cdp" | "playwright";
  /** Path to Electron main entry file or app directory (passed to Electron as its app path) */
  entry?: string;
  /** Path to a packaged Electron executable */
  executablePath?: string;
  /** Extra CLI arguments passed to Electron */
  args?: string[];
  /** Working directory for Electron launch */
  cwd?: string;
  /** Additional environment variables for Electron */
  env?: Record<string, string>;
  /** Attach to an already-running Electron app over CDP instead of launching */
  cdpUrl?: string;
  /** Remote debugging port when launching or attaching over CDP */
  cdpPort?: number;
  /** Optional URL to navigate to after launch */
  url?: string;
  /** Optional spana-bridge config */
  bridge?: BridgeConfig;
  /** Reuse a detached warm Electron process across CLI runs. */
  warmApp?: boolean;
  /** Optional isolation scope key for warm Electron daemons. */
  warmAppScope?: string;
}

export type ElectrobunRenderer = "native" | "cef";

export interface ElectrobunAppConfig {
  /** Path to Electrobun binary or packaged .app/.exe */
  executablePath?: string;
  /** Path to Electrobun project root (containing electrobun.config.ts) */
  appDir?: string;
  /** Extra CLI arguments passed to the Electrobun process */
  args?: string[];
  /** Working directory for launch */
  cwd?: string;
  /** Additional environment variables */
  env?: Record<string, string>;
  /** Renderer engine used by the Electrobun build: "native" (WKWebView/WebView2/WebKitGTK) or "cef" */
  renderer?: ElectrobunRenderer;
  /** Attach to an already-running Electrobun CEF/WebView2 app over CDP */
  cdpUrl?: string;
  /** Remote debugging port (ELECTROBUN_CDP_PORT / WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS) */
  cdpPort?: number;
  /** WebKit Inspector port for macOS WKWebView or Linux WebKitGTK */
  webkitInspectorPort?: number;
  /** Optional URL to navigate to after launch */
  url?: string;
  /** Optional spana-bridge config */
  bridge?: BridgeConfig;
}

export interface MacOSAppConfig {
  /** macOS bundle identifier (e.g. "com.apple.Calculator") */
  bundleId?: string;
  /** macOS application name as known to System Events / `open -a` */
  appName?: string;
  /** Path to a `.app` bundle */
  appPath?: string;
  /**
   * Driver engine: `"auto"` (prefers persistent Swift AX/CGEvent daemon on macOS, else `"jxa"`),
   * `"native"` (persistent Swift daemon), `"jxa"`, `"background"` (clicks and types without your
   * pointer, through `computer-use`; needs `appName`) or `"appium-mac2"` (W3C Appium Mac2 fallback)
   */
  engine?: "auto" | "native" | "jxa" | "background" | "appium-mac2" | "o-negative";
  /** Options for `engine: "o-negative"` (Blood / O-negative protocol v1 apps). */
  oNegative?: ONegativeOptions;
  /** The `computer-use` program when `engine: "background"` (default: the one on `PATH`) */
  computerUsePath?: string;
  /** Appium Mac2 server URL when `engine: "appium-mac2"` */
  appiumUrl?: string;
  /** Optional spana-bridge config */
  bridge?: BridgeConfig;
}

export interface WindowsAppConfig {
  /** Path to a Windows executable (`.exe`) */
  appPath?: string;
  /** UWP / MSIX Application User Model ID or AppId */
  appId?: string;
  /** Target window title (substring or exact) for UI Automation tree attachment */
  windowTitle?: string;
  /** Driver engine: `"auto"`, `"daemon"` (persistent PowerShell UIA worker), `"uia"`, or `"winappdriver"`. */
  engine?: "auto" | "daemon" | "uia" | "winappdriver";
  /** WinAppDriver server URL when `engine: "winappdriver"` */
  appiumUrl?: string;
  /** Optional spana-bridge config */
  bridge?: BridgeConfig;
}

export interface AndroidTvAppConfig {
  /** Android TV application package name */
  packageName: string;
  /** Optional launchable activity name */
  activity?: string;
  /** Path to `.apk` for auto-install */
  appPath?: string;
  /** Explicit ADB device serial */
  deviceId?: string;
  /** Driver engine: `"agent"` (default lean agent) or `"uiautomator2"` */
  engine?: "agent" | "uiautomator2";
  /** Override path to `spana-android-agent.jar` */
  agentJarPath?: string;
  /** Disable animations on the target Android TV device */
  disableAnimations?: boolean;
  /** Optional spana-bridge config */
  bridge?: BridgeConfig;
}

export interface TvOSAppConfig {
  /** tvOS application bundle identifier */
  bundleId: string;
  /** Path to `.app` bundle for auto-install on simulator */
  appPath?: string;
  /** Explicit tvOS simulator UDID */
  udid?: string;
  /** Explicit WebDriverAgent URL for tvOS Siri Remote + hierarchy */
  wdaUrl?: string;
  /** Driver engine: `"wda"` (default when WDA is configured/available) or `"simctl"` */
  engine?: "wda" | "simctl";
  /** Optional spana-bridge config */
  bridge?: BridgeConfig;
}

export type BrowserName = "chromium" | "firefox" | "webkit" | "safari";
export type WebBrowserEngine =
  | "auto"
  | "playwright"
  | "cdp"
  | "lightpanda"
  | "obscura"
  | "blood-browser"
  | "bidi"
  | "safaridriver";
export type WebContextIsolation = "fresh" | "hot-cache" | "hydrated";
export type WebGpuMode = "auto" | "swiftshader" | "hardware" | "disabled";
export type WebResourceBlockType = "image" | "font" | "media" | "stylesheet";
export type VideoRecordingMode = "off" | "on" | "retain-on-failure";

export interface WasmAppConfig {
  /** Path to a compiled `.wasm` binary for headless in-process / WASI / wasmtime testing. */
  modulePath?: string;
  /** Execution backend: `"in-process"` (default), `"wasi"` (`node:wasi`), or `"wasmtime"` CLI. */
  runtime?: "in-process" | "wasi" | "wasmtime";
  /** CLI arguments passed to WASI / wasmtime modules. */
  args?: string[];
  /** Environment variables passed to WASI / wasmtime modules. */
  env?: Record<string, string>;
  /** Preopened host directories mapped into WASI (`{ "/sandbox": "./tmp" }`). */
  preopens?: Record<string, string>;
  /** Optional export function name invoked on launch (default: `_start` for WASI). */
  entryExport?: string;
  /** Snapshot initial linear memory after instantiation and restore in-place between flows (default: true for in-process). */
  snapshotMemory?: boolean;
}

export type StorybookValue = string | number | boolean | null;

export interface StorybookConfig {
  /** Optional dedicated Storybook URL (falls back to apps.web.url when omitted) */
  url?: string;
  /** Preview iframe path used to render isolated stories (default: /iframe.html) */
  iframePath?: string;
}

export interface WebViewportConfig {
  width: number;
  height: number;
  /** Device pixel ratio (e.g. `2` or `3` for Retina/mobile). */
  deviceScaleFactor?: number;
  /** Emulate mobile device metrics & viewport meta tag. */
  mobile?: boolean;
  /** Playwright-compatible alias for `mobile`. */
  isMobile?: boolean;
  /** Enable touch event emulation (`Emulation.setTouchEmulationEnabled`). */
  hasTouch?: boolean;
}

export interface HttpCredentialsConfig {
  username: string;
  password: string;
}

export interface WebDeviceConfig {
  name?: string;
  viewport?: WebViewportConfig;
  deviceScaleFactor?: number;
  mobile?: boolean;
  isMobile?: boolean;
  hasTouch?: boolean;
  userAgent?: string;
}

export interface WebExecutionConfig {
  browser?: BrowserName;
  /**
   * Browser engine backend: "cdp" (direct CDP WebSocket, no Playwright), "bidi" (direct W3C
   * WebDriver BiDi for Firefox, no Playwright), "safaridriver" (standalone macOS Safari via
   * Apple's built-in `/usr/bin/safaridriver` W3C WebDriver, zero playwright-core), "playwright",
   * "lightpanda", "obscura" (Spana starts the obscura light engine and drives it over Direct CDP;
   * install it with `spana install obscura`), "blood-browser" (Spana starts Blood Browser and
   * drives it over Direct CDP; install it with `spana install blood-browser`), or "auto". Omitted = "auto" since 0.22: "cdp" for
   * Chromium, "safaridriver" for `browser: "safari"`, and "bidi" for Firefox when `playwright-core`
   * is not installed, unless `wsEndpoint` or `channel` need Playwright. HAR, ARIA snapshots and
   * setOrientation() work on "cdp" since 0.26.
   */
  engine?: WebBrowserEngine;
  /** Connect to an existing CDP browser / Lightpanda endpoint (e.g. "http://127.0.0.1:9222"). */
  cdpUrl?: string;
  /** Connect to a remote Playwright server WebSocket (e.g. BrowserStack Automate Web `wss://cdp.browserstack.com/playwright?...`). */
  wsEndpoint?: string;
  /** Explicit browser executable path (e.g. system Chrome or custom Chromium binary). */
  executablePath?: string;
  /**
   * Path to a PEM CA certificate bundle trusted by `engine: "obscura"` (forwarded via
   * `SSL_CERT_FILE` to the obscura child process, since obscura's rustls stack has no CDP
   * Security domain for ignoring certificate errors).
   */
  caCertPath?: string;
  /** Browser release channel (e.g. "chrome", "chrome-beta", "msedge"). */
  channel?: string;
  /**
   * Chromium binary for local runs when `executablePath`/`channel` are not set. Default `"auto"`
   * (since 0.24): `chrome-headless-shell` for headless runs (faster start and navigation), full
   * Chrome for headed runs, `extensions` and `gpu: "hardware"`, and full Chrome with a warning when
   * the shell is not installed (`npx spana install headless-shell`). `"chrome"` pins
   * full Chrome (`--headless=new`); `"headless-shell"` requires the shell. `SPANA_HEADLESS_SHELL_PATH`
   * points at a shell binary outside Playwright's cache.
   */
  chromiumBinary?: "auto" | "headless-shell" | "chrome";
  headless?: boolean;
  /** Navigation readiness event for launchApp/openLink (default: "domcontentloaded" on CDP, "load" on Playwright). */
  waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
  /** Collapse CSS transitions & animations to 0.001ms for faster deterministic runs. */
  instantAnimations?: boolean;
  /** Inject lightweight Web PerformanceObserver collector for `--profile` mode. */
  profiling?: boolean;
  /** Abort heavy asset requests ("image" | "font" | "media" | "stylesheet") during web runs. */
  blockResources?: WebResourceBlockType[];
  /**
   * Reuse a persistent warm Chromium daemon across runs via CDP (chromium only). Default on the
   * Direct CDP engine for local runs, off when `CI` is set or under `NODE_ENV=test`. Runs with
   * other launch options get their own daemon; an idle one stops after `SPANA_DAEMON_IDLE_TTL_MS`
   * (default 30 min). The Playwright engine keeps the default off.
   */
  warmBrowser?: boolean;
  /** Scope key for isolating warm Chromium daemons across concurrent repos/runs (defaults to cwd hash). */
  warmBrowserScope?: string;
  /** Create a fresh isolated BrowserContext per flow using pre-warmed context pooling + background teardown. */
  freshContextPerFlow?: boolean;
  /**
   * Record each flow's backend calls (fetch/XHR matching `match`, text responses) into a
   * per-flow cassette and replay them in later runs: `{ mode: "record" | "replay" | "auto",
   * match: "**\/api/**", dir?: ".spana/network-cassettes" }`. Opt-in: a replayed flow no
   * longer tests the backend. Re-record when the API changes.
   */
  networkCassette?: NetworkCassetteConfig;
  /**
   * Context isolation strategy when `freshContextPerFlow` is enabled (Direct CDP):
   * - `"hot-cache"` (default in v0.14+): keeps Chromium's HTTP & V8 bytecode cache hot while wiping
   *   cookies, localStorage, sessionStorage, OPFS, IndexedDB, CacheStorage, and service workers
   *   between flows (~4 ms reset!).
   * - `"fresh"`: new `Target.createBrowserContext` per flow (strictest isolation).
   * - `"hydrated"` (opt-in): keeps the booted SPA document and JS runtime alive across flows,
   *   wiping cookies/storage/emulation and running `hydratedResetScript` (or
   *   `window.__spanaReset()`) instead of navigating to `about:blank` and re-hydrating.
   */
  contextIsolation?: WebContextIsolation;
  /**
   * JS expression evaluated on the live page between flows under `contextIsolation: "hydrated"`
   * (e.g. `"window.__spanaReset?.()"`). Defaults to calling `window.__spanaReset()` when defined.
   */
  hydratedResetScript?: string;
  /**
   * Navigate to `apps.web.url` before every flow body (default: `true`). Set `false` when flows
   * start with `app.openLink(...)` (or a per-flow `url`) to skip the extra page load.
   */
  autoLaunch?: boolean;
  /** Max worker contexts sharing one Chromium browser process under `--parallel` (default: 16 for `cdp`, 2 otherwise). */
  maxContextsPerBrowser?: number;
  /** Automatically attach a CDP WebAuthn virtual authenticator (passkey) to every fresh context. */
  virtualAuthenticator?: boolean | VirtualAuthenticatorOptions;
  /** Optional Playwright storage state JSON file to preload for web runs */
  storageState?: string;
  /** Print verbose Playwright runtime events to stdout for local web debugging */
  verboseLogging?: boolean;
  /** Optional Storybook config for isolated component/story flows in the browser runtime */
  storybook?: StorybookConfig;
  /** Unpacked Chromium browser extension directories to load at launch. */
  extensions?: string[];
  /** Emulate `prefers-color-scheme` on web launch (`"dark"` | `"light"` | `"no-preference"`). */
  colorScheme?: "dark" | "light" | "no-preference";
  /** Emulate `prefers-reduced-motion` on web launch (`"reduce"` | `"no-preference"`). */
  reducedMotion?: "reduce" | "no-preference";
  /** Emulate IANA timezone ID on Chromium launch (e.g. `"America/New_York"`). */
  timezoneId?: string;
  /** Emulate browser locale / Accept-Language (e.g. `"sv-SE"`, `"en-US"`). */
  locale?: string;
  /** Explicit User-Agent header & `navigator.userAgent` override. */
  userAgent?: string;
  /** HTTP Basic/Digest authentication credentials for protected origins. */
  httpCredentials?: HttpCredentialsConfig;
  /** Default viewport dimensions & optional mobile metrics applied before first navigation (default: 1280×720). */
  viewport?: WebViewportConfig;
  /** Device pixel ratio override (e.g. `2` or `3`). */
  deviceScaleFactor?: number;
  /** Emulate a mobile device (meta viewport + mobile media features). */
  mobile?: boolean;
  /** Playwright-compatible alias for `mobile`. */
  isMobile?: boolean;
  /** Enable touch event emulation. */
  hasTouch?: boolean;
  /** Bundled device emulation descriptor (`viewport`, `deviceScaleFactor`, `isMobile`, `hasTouch`, `userAgent`). */
  device?: WebDeviceConfig;
  /** Extra Chromium CLI arguments passed when launching the browser (e.g. `--use-fake-device-for-media-stream`). */
  args?: string[];
  /**
   * GPU rendering mode for headless/headed Chromium:
   * - `"auto"` (default): software WebGL in headless (WebGL runs on SwiftShader, everything else is
   *   drawn on the CPU, like Playwright's default), `"hardware"` when headed. With `webgpu: true` it
   *   is `"swiftshader"` in headless.
   * - `"swiftshader"`: deterministic software WebGL2/WebGPU via ANGLE SwiftShader (ideal for canvas/WASM CI).
   *   2D canvases also go through SwiftShader and every new page starts a GL context (about 40 ms of
   *   GPU-process time), so many short flows run slower than with `"auto"`.
   * - `"hardware"`: use host GPU (omits `--disable-gpu`).
   * - `"disabled"`: pass `--disable-gpu` in headless mode (no WebGL).
   */
  gpu?: WebGpuMode;
  /** Enable WebGPU flags (`--enable-unsafe-webgpu`, plus deterministic SwiftShader in headless mode). */
  webgpu?: boolean;
  /**
   * Enable Chromium's OS sandbox for Direct CDP launches.
   * Default: `false` (passes `--no-sandbox`, matching Playwright's default so headless Chromium works
   * out-of-the-box on Ubuntu 23.10+ / GitHub Actions runners with AppArmor userns restrictions).
   * Set `true` to keep Chromium's sandbox enabled.
   */
  chromiumSandbox?: boolean;
  /**
   * Optional JS expression evaluated inside `isAppReady()` (via `window.__SPANA_APP_READY__`)
   * so SSR apps wait for client hydration before interactions without modifying app source code.
   */
  readyExpression?: string;
  /** Timeout in ms when waiting for the browser debugging endpoint to start (default: 30000). */
  launchTimeout?: number;
  /** Timeout in ms for `app.evaluate()` / CDP `Runtime.evaluate` calls (default: 10000). */
  evaluateTimeout?: number;
  /**
   * Timeout in ms for page navigations (`openLink`, `launchApp`, `reload`, `back`, `forward`,
   * `waitForLoadState`). Default: 30000, independent of `defaults.waitTimeout` (element waits)
   * and `evaluateTimeout`. A navigation that does not reach its load state in time throws.
   */
  navigationTimeout?: number;
}

interface CloudAppReferenceConfig {
  /** Existing remote app reference, e.g. bs://... or storage:... */
  id?: string;
  /** Local file path to upload when the provider supports managed upload */
  path?: string;
  /** Override the uploaded file name when the provider supports it */
  name?: string;
}

interface BrowserStackAppConfig extends CloudAppReferenceConfig {
  /** Stable BrowserStack app alias */
  customId?: string;
}

interface BrowserStackLocalConfig {
  enabled?: boolean;
  binary?: string;
  identifier?: string;
  args?: string[];
}

type CapabilityValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly CapabilityValue[]
  | { readonly [key: string]: CapabilityValue };

type CapabilityRecord = Record<string, CapabilityValue>;

export interface BrowserStackHelperConfig {
  app?: BrowserStackAppConfig;
  local?: BrowserStackLocalConfig;
  options?: CapabilityRecord;
}

interface SauceConnectConfig {
  enabled?: boolean;
  binary?: string;
  tunnelName?: string;
  args?: string[];
}

export interface SauceLabsHelperConfig {
  app?: CloudAppReferenceConfig;
  connect?: SauceConnectConfig;
  options?: CapabilityRecord;
}

export interface AppiumExecutionConfig {
  serverUrl?: string;
  capabilities?: CapabilityRecord;
  /**
   * Platform-specific capabilities merged on top of `capabilities` when the
   * matching platform runs. Useful when you want different `appium:deviceName`
   * or `appium:platformVersion` for Android vs iOS.
   */
  platformCapabilities?: {
    android?: CapabilityRecord;
    ios?: CapabilityRecord;
  };
  capabilitiesFile?: string;
  reportToProvider?: boolean;
  browserstack?: BrowserStackHelperConfig;
  saucelabs?: SauceLabsHelperConfig;
  /** Path to a custom cloud provider module (default export must conform to CloudProvider interface). */
  cloudProvider?: string;
  /**
   * Opt in to having spana spawn a local `appium` subprocess for the
   * duration of the test run. Requires `appium` to be on PATH. When true,
   * `serverUrl` (if set) is ignored and a URL is assigned to the
   * auto-started server instead. Off by default — spana never spawns
   * background processes unless you ask.
   */
  autoStart?: boolean;
  /** Override the `appium` binary name. Default: "appium". */
  autoStartBinary?: string;
  /** Extra CLI args to forward to the spawned Appium process. */
  autoStartArgs?: readonly string[];
}

interface AndroidExecutionConfig {
  /** Launch the app before every Android flow body (default: `true`), like `execution.web.autoLaunch`. */
  autoLaunch?: boolean;
}

interface ExecutionConfig {
  mode?: "local" | "appium";
  web?: WebExecutionConfig;
  android?: AndroidExecutionConfig;
  appium?: AppiumExecutionConfig;
  /** In-app spana-bridge configuration shared across webview targets */
  bridge?: BridgeConfig;
  /** Warm daemon & process reuse settings for fast repeated runs */
  warmDaemons?: WarmDaemonConfig;
  /** Content-addressed fail-closed flow result caching (`--result-cache` / `--no-result-cache`). */
  resultCache?: {
    enabled?: boolean;
    dir?: string;
    maxAgeMs?: number;
    seedKey?: string;
    watchFiles?: string[];
  };
}

/** `artifacts.har` options. Direct CDP honours them; the Playwright engine records metadata only. */
export interface HarArtifactOptions {
  /** `"embed"` (default) stores response bodies in the HAR; `"omit"` leaves them out. */
  content?: "embed" | "omit";
  /** Record only matching request URLs: glob (`*`, `**`) or substring. */
  urlFilter?: string;
  /** Header names whose values become `[REDACTED]`, e.g. `["authorization", "cookie", "set-cookie"]`. */
  redactHeaders?: string[];
  /** Embedded bodies are cut to this many bytes. Default: 262144 (256 KB). */
  maxBodyBytes?: number;
}

export interface StepFramesConfig {
  enabled?: boolean;
  /** `"all"` captures actions + assertions; `"actions"` captures action steps only. Default: `"all"`. */
  mode?: "all" | "actions";
  /** Image format for captured frames. Default: `"jpeg"` (`"png"` when `visualDiff` or `annotate` is enabled). */
  format?: "jpeg" | "png";
  /** JPEG quality 1–100. Default: 72. */
  quality?: number;
  /** Skip re-writing consecutive identical frames by FNV-1a hash. Default: true. */
  deduplicate?: boolean;
  /** Burn dark Profound-style bottom HUD strip & click ring into saved PNGs via Rust `spana_annotate_frame`. Default: false. */
  annotate?: boolean;
  /** Compare each step frame against baselines via Rust native visual diff. Default: false. */
  visualDiff?: boolean;
  /** Directory for step-level visual baselines. Default: `".spana/step-baselines"`. */
  baselinesDir?: string;
  /** Export a compiled MP4 reel via `ffmpeg`. Default: false. */
  exportMp4?: boolean;
  /** Capture mode: `"screenshot"` (default) or zero-RTT `"screencast"` ring buffer (Chromium CDP). */
  captureMode?: "screenshot" | "screencast";
  /** App label displayed in the left HUD breadcrumb. */
  appLabel?: string;
}

export interface ArtifactConfig {
  outputDir?: string;
  captureOnFailure?: boolean;
  captureOnSuccess?: boolean;
  captureSteps?: boolean;
  screenshot?: boolean;
  uiHierarchy?: boolean;
  consoleLogs?: boolean;
  jsErrors?: boolean;
  har?: boolean | HarArtifactOptions;
  jsCoverage?: boolean;
  /** With jsCoverage: record which app sources each flow ran, for `coverageImpactFilter` (`--record-impact`). */
  recordImpact?: boolean;
  /**
   * With recordImpact: scripts to leave out of the impact map (URL substrings, `*` as a
   * wildcard), e.g. an analytics tag. A script from another origin than the app is already
   * treated as third-party and never makes a flow run on every change.
   */
  impactIgnoreScripts?: string[];
  /** Video / screencast recording mode: "off" (default), "on", or "retain-on-failure". */
  video?: VideoRecordingMode;
  /** Embed interactive step-by-step visual playback timeline inside report.html (auto-enabled when video !== "off"). */
  playback?: boolean;
  /** Write Playwright-style interactive `trace.json` + `trace-viewer.html` bundle per flow. */
  trace?: boolean;
  /** With `trace` on web, store Before/After DOM snapshots per action in `trace.json` (default: true). */
  domSnapshots?: boolean;
  /** Automatically attach Android `adb logcat` / iOS Simulator crash logs on native failure (default: true). */
  nativeLogs?: boolean;
  /** Capture every-step frames (actions + assertions) for Profound-style virtualized `filmstrip.html` review & optional visual diffing. */
  stepFrames?: StepFramesConfig;
}

/** Flow outcome passed to `hooks.afterEach` (`result`) and `hooks.afterAll` (`summary.results`). */
interface HookFlowResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  platform?: Platform;
  durationMs?: number;
  error?: { message: string };
}

/**
 * Skip the current flow from `beforeEach`.
 * `ctx.skip("reason")` skips immediately; `ctx.skip(condition, "reason")` skips when `condition` is true.
 */
interface HookSkip {
  (reason?: string): never;
  (condition: boolean, reason?: string): void;
}

/**
 * Argument shared by `hooks.beforeAll` / `beforeEach` / `afterEach` / `afterAll`.
 * `app` is omitted only when a parent `beforeAll` / `afterAll` has no driver
 * (a local Android or iOS runtime that did not start). `skip` is set on `beforeEach`,
 * `result` on `afterEach`, and `summary` on `afterAll`.
 */
interface HookContext {
  app?: PromiseApp;
  expect?: PromiseExpectFn;
  platform?: Platform;
  /** Zero-based worker index, the same value as `ctx.workerIndex` inside a flow. */
  workerIndex?: number;
  /** Same as `workerIndex`. */
  parallelIndex?: number;
  result?: HookFlowResult;
  summary?: { results: readonly HookFlowResult[] };
  skip?: HookSkip;
}

/** Context of `hooks.beforeWorker` / `hooks.afterWorker`. */
export interface WorkerHookContext {
  /** Zero-based worker index, unique across the run's workers and worker processes (`ctx.workerIndex` in flows). */
  workerIndex: number;
  /** Same as `workerIndex` (`ctx.parallelIndex` in flows). */
  parallelIndex: number;
  /** Workers in the run (all processes), or in the project's pool when projects run. */
  workerCount: number;
  platform: Platform;
  /** The project whose flows this worker is about to run, when the config has `projects`. */
  project?: string;
}

export interface ProvConfig {
  apps?: {
    web?: AppConfig;
    android?: AppConfig;
    ios?: AppConfig;
    harmonyos?: AppConfig;
    electron?: ElectronAppConfig;
    electrobun?: ElectrobunAppConfig;
    macos?: MacOSAppConfig;
    windows?: WindowsAppConfig;
    linux?: LinuxAppConfig;
    wasm?: WasmAppConfig;
    "android-tv"?: AndroidTvAppConfig;
    tvos?: TvOSAppConfig;
  };
  defaults?: {
    /**
     * Element waits, actions and `expect` matchers (default 5000). Page navigations use
     * `execution.web.navigationTimeout` (default 30000) instead.
     */
    waitTimeout?: number;
    pollInterval?: number;
    settleTimeout?: number;
    retries?: number;
    /** Pause after each action (tap, scroll) to let the UI settle. Default: 0 (disabled). */
    waitForIdleTimeout?: number;
    /** Delay between each character when typing. Default: 0 (instant). */
    typingDelay?: number;
    /** iOS WebDriverAgent typing speed in keys/sec (0 = WDA default ~60/s). Default: 25. */
    typingFrequency?: number;
    /** Starting poll interval for adaptive backoff. Default: 50ms. Set equal to pollInterval to disable adaptive backoff. */
    initialPollInterval?: number;
    /** Max age in ms before cached hierarchy is stale. Default: 100. Set to 0 to disable. */
    hierarchyCacheTtl?: number;
    /** Max depth for UI hierarchy snapshots on iOS. Default: 100. */
    snapshotMaxDepth?: number;
    /** Delay in ms between retry attempts of a failed flow. Default: 0 (immediate). */
    retryDelay?: number;
    /**
     * Max parallel workers per platform. When neither this nor `--workers` is set, a headless,
     * local, web-only run uses half the logical CPUs; other runs stay serial. Set `1` to keep
     * a web suite serial.
     */
    workers?: number;
    /** Number of isolated OS worker processes sharing a dynamic longest-first flow queue (`--processes M`). */
    processes?: number;
    /** Max in-process workers before automatically sharding across multiple OS processes (default: 8). */
    maxWorkersPerProcess?: number;
    /** Default tap mode when a DOM channel resolves an element: "native" (real touch, default) or "dom" (fast synthetic click). */
    tapMode?: TapMode;
    /** Pin device locale across targets so system UI sheet labels stay deterministic. */
    locale?: string;
    /**
     * Disable UI animations across all platforms for faster, flake-free runs:
     * - Web: enables `instantAnimations` (0.001 ms CSS transitions)
     * - Android: sets `window_animation_scale`, `transition_animation_scale`, and `animator_duration_scale` to `0`
     * - iOS Simulator: enables `ReduceMotionEnabled`
     */
    disableAnimations?: boolean;
    /**
     * Fail web element waits early when the page is idle & readyState === "complete" instead of
     * waiting the full waitTimeout. Idle means no DOM mutation, animation or network activity
     * (on Direct CDP: requests, EventSource messages and WebSocket frames) for `idleQuietMs`.
     * UI shown by a timer that fires later than `idleQuietMs` is not waited for.
     */
    failFastWhenIdle?: boolean;
    /** Quiet window in ms for `failFastWhenIdle`. Default: 250. */
    idleQuietMs?: number;
    /**
     * How `failFastWhenIdle` counts an open EventSource or WebSocket (Direct CDP, and the
     * Playwright engine on Chromium). `"busy"` (default): busy for as long as it is open, so a
     * page with a live push channel never ends a wait early; a stream that never sent a message
     * also stays busy. `"quiet-after-message"`: once a stream sent a message and then stayed
     * silent for `idleQuietMs`, the wait may end, so UI that a *later* push brings fails early.
     * On Firefox / WebKit (Playwright) an EventSource's messages are not seen: it stays busy.
     */
    idleStreams?: "busy" | "quiet-after-message";
    /**
     * Consecutive stable animation frames required before pointer actions on web. Default: 1
     * (2 before 0.25; set 2 to keep that). 0 disables the check (faster, but a tap can land on an
     * element that is still moving).
     */
    actionStableFrames?: number;
    /**
     * Post-fill remount verification delay in ms. Default: 12. Set 1 for faster static forms
     * (a field reset later than one tick is then missed), 0 to verify synchronously.
     */
    fillVerifyMs?: number;
    /** Path to a portable JSON timings file (or directory of shard timing files) for duration-balanced `--shard` & longest-first scheduling. */
    timingsFile?: string;
    /** Default timeout in ms for `expect(fn).toPass()` and `expect.poll()`. Defaults to remaining flow timeout. */
    toPassTimeout?: number;
  };
  platforms?: Platform[];
  /** Run platforms concurrently when they use independent resources. Default: false (serial). */
  parallelPlatforms?: boolean;
  flowDir?: string;
  launchOptions?: LaunchOptions;
  /**
   * Reporter names or module paths. Built-in: "console", "json", "junit", "html", "allure".
   * Custom reporters: provide a relative path (e.g., "./reporters/slack.ts") that default-exports
   * a Reporter object or a `(options: { outputDir: string }) => Reporter` factory function.
   */
  reporters?: string[];
  hooks?: {
    beforeAll?: (ctx: HookContext) => Promise<void>;
    beforeEach?: (ctx: HookContext & { app: PromiseApp; skip: HookSkip }) => Promise<void>;
    afterEach?: (ctx: HookContext & { app: PromiseApp; result: HookFlowResult }) => Promise<void>;
    afterAll?: (
      ctx: HookContext & { summary: { results: readonly HookFlowResult[] } },
    ) => Promise<void>;
    /**
     * Once per worker, before its first flow (in every worker process; with projects, once per
     * worker per project). Use it for per-worker data: a tenant, a user, a seed keyed by
     * `workerIndex`. A failure fails the flow the worker took and stops that worker.
     */
    beforeWorker?: (ctx: WorkerHookContext) => Promise<void> | void;
    /** Once per worker that ran `beforeWorker` (or a flow), after its last flow. Failures warn. */
    afterWorker?: (ctx: WorkerHookContext) => Promise<void> | void;
  };
  /**
   * Exclusive flows and resource locks by tag. A flow's own `exclusive` / `locks` apply too.
   * Locks hold within one `spana test` run (all its workers and worker processes), not across
   * separate `--shard` jobs.
   */
  scheduling?: SchedulingConfig;
  artifacts?: ArtifactConfig;
  execution?: ExecutionConfig;
  visualRegression?: {
    threshold?: number;
    maxDiffPixelRatio?: number;
    /** Screenshot comparison worker threads per process, 0 (inline) to 8. */
    comparisonWorkers?: number;
    baselinesDir?: string;
    mode?: "pixel" | "layout-tolerant";
    /**
     * What `toMatchScreenshot` does when the baseline file does not exist (and
     * `--update-baselines` is not passed). `"fail"` (default, Playwright parity) fails the
     * assertion and writes the shot to `<outputDir>/<flow>-<platform>-<name>-actual.png` for
     * review; `"write"` records it as the new baseline and passes (the 0.19 behaviour).
     */
    missingBaseline?: "write" | "fail";
  };
  /** Pluggable CI filters evaluated when `--changed-since <ref>` is passed. */
  filters?: TestFilter[];
  /**
   * Verified replay cache settings for `agent.act()` steps (`.spana/cache/`). `--strict-cache` sets
   * `mode: "strict"`, `--no-cache` sets `mode: "refresh"` and `--cache-dir` sets `dir`.
   */
  replayCache?: {
    mode?: ReplayCacheMode;
    dir?: string;
  };
  /**
   * Auto-boot one or more dev servers before tests run and tear them down cleanly afterwards.
   * A function starts its own servers for each worker: `({ workerIndex }) => ({ command, url })`.
   */
  webServer?: WebServerConfig | WebServerConfig[] | WorkerWebServerResolver;
  /** Named test projects with dependency DAG (`dependencies`, `teardown`, per-project `storageState` / `browser` / `testMatch`). */
  projects?: ProjectConfig[];
  /** Optional LLM provider configuration for `agent.act()` / `agent.verify()` / `agent.extract()` and `spana explore`. */
  agent?: Omit<AgentProviderConfig, "fetchFn">;
  /** Built-in browser web-app performance profiling (`spana test --profile`). */
  profiling?: {
    enabled?: boolean;
    failOnBudget?: boolean;
    outputPath?: string;
    budgets?: {
      lcpMs?: number;
      inpMs?: number;
      cls?: number;
      ttfbMs?: number;
      longTaskTotalMs?: number;
      domNodeCount?: number;
      maxAssetBytes?: number;
      slowApiMs?: number;
    };
  };
}

const platformSchema = z.enum([
  "web",
  "android",
  "ios",
  "harmonyos",
  "electron",
  "electrobun",
  "macos",
  "windows",
  "linux",
  "wasm",
  "tvos",
  "android-tv",
]);
const reporterSchema = z.string().min(1);
const hookSchema = z.custom<(...args: unknown[]) => Promise<void>>(
  (value) => typeof value === "function",
  { message: "Expected function" },
);

const iosSigningConfigSchema = z
  .object({
    teamId: z.string().min(1, "teamId is required"),
    signingIdentity: z.string().min(1).optional(),
  })
  .strict();

const bridgeConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    port: z.number().int().positive().optional(),
    host: z.enum(["localhost", "127.0.0.1", "::1"]).optional(),
    url: z.string().min(1).optional(),
    connectTimeout: z.number().positive().optional(),
  })
  .strict();

const warmDaemonConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    reuseBrowserProcess: z.boolean().optional(),
    reuseSession: z.boolean().optional(),
    stateFile: z.string().min(1).optional(),
  })
  .strict();

const webUrlResolverSchema = z.union([
  z.string().url(),
  z.custom<(ctx: { workerIndex: number; parallelIndex: number }) => string>(
    (value) => typeof value === "function",
    { message: "Expected URL string or ({ workerIndex, parallelIndex }) => string function" },
  ),
]);

const oNegativeOptionsSchema = z
  .object({
    remoteHost: z.string().min(1).optional(),
    remotePort: z.number().int().positive().optional(),
    remoteToken: z.string().min(16).optional(),
    dataDir: z.string().min(1).optional(),
    idleTimeoutMs: z.number().positive().optional(),
    reuseRunningApp: z.boolean().optional(),
    viewport: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .strict()
      .optional(),
    xvfb: z.union([z.boolean(), z.literal("auto")]).optional(),
    warmApp: z.boolean().optional(),
    warmAppScope: z.string().min(1).optional(),
  })
  .strict();

const linuxAppConfigSchema = oNegativeOptionsSchema
  .extend({
    appPath: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    engine: z.literal("o-negative").optional(),
    headless: z.boolean().optional(),
    bridge: bridgeConfigSchema.optional(),
  })
  .strict();

const wasmAppConfigSchema = z
  .object({
    modulePath: z.string().min(1).optional(),
    runtime: z.enum(["in-process", "wasi", "wasmtime"]).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    preopens: z.record(z.string(), z.string()).optional(),
    entryExport: z.string().min(1).optional(),
    snapshotMemory: z.boolean().optional(),
  })
  .strict();

const appConfigSchema = z
  .object({
    url: webUrlResolverSchema.optional(),
    packageName: z.string().min(1).optional(),
    bundleId: z.string().min(1).optional(),
    appPath: z.string().min(1).optional(),
    signing: iosSigningConfigSchema.optional(),
    webkitInspectorUrl: z.string().min(1).optional(),
    webkitInspectorPort: z.number().int().positive().optional(),
    cdpPort: z.number().int().positive().optional(),
    locale: z.string().min(1).optional(),
    engine: z
      .enum([
        "auto",
        "agent",
        "uiautomator2",
        "apksim",
        "wda",
        "agent-sim",
        "o-negative",
        "native-bridge",
      ])
      .optional(),
    oNegative: oNegativeOptionsSchema.optional(),
    nativeBridge: z
      .object({
        host: z.string().min(1).optional(),
        port: z.number().int().positive().optional(),
        token: z.string().min(16).optional(),
        reuseRunningApp: z.boolean().optional(),
        timeoutMs: z.number().positive().optional(),
      })
      .strict()
      .optional(),
    warmApksim: z.boolean().optional(),
    apksimBinaryPath: z.string().min(1).optional(),
    apksimControlPort: z.number().int().positive().optional(),
    apksimHeadless: z.boolean().optional(),
    slim: z.boolean().optional(),
    inputEngine: z.enum(["auto", "hid", "wda"]).optional(),
    tapStrategy: z.enum(["actions", "wda"]).optional(),
    agentSimDevice: z.string().min(1).optional(),
    reduceMotion: z.boolean().optional(),
    disableAnimations: z.boolean().optional(),
    agentJarPath: z.string().min(1).optional(),
    hidBinaryPath: z.string().min(1).optional(),
    hidSourcePath: z.string().min(1).optional(),
    abilityName: z.string().min(1).optional(),
    webDebuggingPort: z.number().int().positive().optional(),
    hdcTarget: z.string().min(1).optional(),
    syncInput: z.boolean().optional(),
    screenshotFormat: z.enum(["png", "jpeg"]).optional(),
    screenshotQuality: z.number().int().min(10).max(100).optional(),
    reuseRunningApp: z.boolean().optional(),
    warmAgent: z.boolean().optional(),
    bridge: bridgeConfigSchema.optional(),
  })
  .strict();

const electronAppConfigSchema = z
  .object({
    engine: z.enum(["cdp", "playwright"]).optional(),
    entry: z.string().min(1).optional(),
    executablePath: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cdpUrl: z.string().url().optional(),
    cdpPort: z.number().int().positive().optional(),
    url: z.string().url().optional(),
    bridge: bridgeConfigSchema.optional(),
    warmApp: z.boolean().optional(),
    warmAppScope: z.string().min(1).optional(),
  })
  .strict();

const electrobunAppConfigSchema = z
  .object({
    executablePath: z.string().min(1).optional(),
    appDir: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    renderer: z.enum(["native", "cef"]).optional(),
    cdpUrl: z.string().url().optional(),
    cdpPort: z.number().int().positive().optional(),
    webkitInspectorPort: z.number().int().positive().optional(),
    url: z.string().url().optional(),
    bridge: bridgeConfigSchema.optional(),
    warmApp: z.boolean().optional(),
    warmAppScope: z.string().min(1).optional(),
  })
  .strict();

const macosAppConfigSchema = z
  .object({
    bundleId: z.string().min(1).optional(),
    appName: z.string().min(1).optional(),
    appPath: z.string().min(1).optional(),
    engine: z.enum(["auto", "native", "jxa", "background", "appium-mac2", "o-negative"]).optional(),
    oNegative: oNegativeOptionsSchema.optional(),
    computerUsePath: z.string().min(1).optional(),
    appiumUrl: z.string().url().optional(),
    bridge: bridgeConfigSchema.optional(),
  })
  .strict();

const windowsAppConfigSchema = z
  .object({
    appPath: z.string().min(1).optional(),
    appId: z.string().min(1).optional(),
    windowTitle: z.string().min(1).optional(),
    engine: z.enum(["auto", "daemon", "uia", "winappdriver"]).optional(),
    appiumUrl: z.string().url().optional(),
    bridge: bridgeConfigSchema.optional(),
  })
  .strict();

const androidTvAppConfigSchema = z
  .object({
    packageName: z.string().min(1),
    activity: z.string().min(1).optional(),
    appPath: z.string().min(1).optional(),
    deviceId: z.string().min(1).optional(),
    engine: z.enum(["agent", "uiautomator2"]).optional(),
    agentJarPath: z.string().min(1).optional(),
    disableAnimations: z.boolean().optional(),
    bridge: bridgeConfigSchema.optional(),
  })
  .strict();

const tvosAppConfigSchema = z
  .object({
    bundleId: z.string().min(1),
    appPath: z.string().min(1).optional(),
    udid: z.string().min(1).optional(),
    wdaUrl: z.string().url().optional(),
    engine: z.enum(["wda", "simctl"]).optional(),
    bridge: bridgeConfigSchema.optional(),
  })
  .strict();

const cloudAppReferenceSchema = z
  .object({
    id: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
  })
  .strict();

const browserStackAppSchema = cloudAppReferenceSchema
  .extend({
    customId: z.string().min(1).optional(),
  })
  .strict();

const browserStackLocalSchema = z
  .object({
    enabled: z.boolean().optional(),
    binary: z.string().min(1).optional(),
    identifier: z.string().min(1).optional(),
    args: z.array(z.string().min(1)).optional(),
  })
  .strict();

const capabilityValueSchema: z.ZodType<CapabilityValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.undefined(),
    z.array(capabilityValueSchema),
    z.record(z.string(), capabilityValueSchema),
  ]),
);

const capabilityRecordSchema = z.record(z.string(), capabilityValueSchema);

const browserStackHelperSchema = z
  .object({
    app: browserStackAppSchema.optional(),
    local: browserStackLocalSchema.optional(),
    options: capabilityRecordSchema.optional(),
  })
  .strict();

const sauceConnectSchema = z
  .object({
    enabled: z.boolean().optional(),
    binary: z.string().min(1).optional(),
    tunnelName: z.string().min(1).optional(),
    args: z.array(z.string().min(1)).optional(),
  })
  .strict();

const sauceLabsHelperSchema = z
  .object({
    app: cloudAppReferenceSchema.optional(),
    connect: sauceConnectSchema.optional(),
    options: capabilityRecordSchema.optional(),
  })
  .strict();

const storybookConfigSchema = z
  .object({
    url: z.string().url().optional(),
    iframePath: z.string().min(1).optional(),
  })
  .strict();

const appiumExecutionConfigSchema = z
  .object({
    serverUrl: z.string().url().optional(),
    capabilities: capabilityRecordSchema.optional(),
    platformCapabilities: z
      .object({
        android: capabilityRecordSchema.optional(),
        ios: capabilityRecordSchema.optional(),
      })
      .strict()
      .optional(),
    capabilitiesFile: z.string().min(1).optional(),
    reportToProvider: z.boolean().optional(),
    browserstack: browserStackHelperSchema.optional(),
    saucelabs: sauceLabsHelperSchema.optional(),
    cloudProvider: z.string().min(1).optional(),
    autoStart: z.boolean().optional(),
    autoStartBinary: z.string().min(1).optional(),
    autoStartArgs: z.array(z.string()).optional(),
  })
  .strict();

const virtualAuthenticatorOptionsSchema = z
  .object({
    protocol: z.enum(["ctap2", "u2f"]).optional(),
    transport: z.enum(["usb", "nfc", "ble", "cable", "internal"]).optional(),
    hasResidentKey: z.boolean().optional(),
    hasUserVerification: z.boolean().optional(),
    isUserVerified: z.boolean().optional(),
    automaticPresenceSimulation: z.boolean().optional(),
  })
  .strict();

const webExecutionConfigSchema = z
  .object({
    browser: z.enum(["chromium", "firefox", "webkit", "safari"]).optional(),
    engine: z
      .enum([
        "auto",
        "playwright",
        "cdp",
        "lightpanda",
        "obscura",
        "blood-browser",
        "bidi",
        "safaridriver",
      ])
      .optional(),
    cdpUrl: z.string().url().optional(),
    wsEndpoint: z.string().url().optional(),
    executablePath: z.string().min(1).optional(),
    caCertPath: z.string().min(1).optional(),
    channel: z.string().min(1).optional(),
    chromiumBinary: z.enum(["auto", "headless-shell", "chrome"]).optional(),
    headless: z.boolean().optional(),
    waitUntil: z.enum(["domcontentloaded", "load", "networkidle", "commit"]).optional(),
    instantAnimations: z.boolean().optional(),
    profiling: z.boolean().optional(),
    blockResources: z.array(z.enum(["image", "font", "media", "stylesheet"])).optional(),
    warmBrowser: z.boolean().optional(),
    warmBrowserScope: z.string().min(1).optional(),
    freshContextPerFlow: z.boolean().optional(),
    networkCassette: z
      .object({
        mode: z.enum(["record", "replay", "auto"]),
        match: z.union([z.string().min(1), z.instanceof(RegExp)]),
        dir: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    contextIsolation: z.enum(["fresh", "hot-cache", "hydrated"]).optional(),
    hydratedResetScript: z.string().min(1).optional(),
    autoLaunch: z.boolean().optional(),
    maxContextsPerBrowser: z.number().int().positive().optional(),
    virtualAuthenticator: z.union([z.boolean(), virtualAuthenticatorOptionsSchema]).optional(),
    storageState: z.string().min(1).optional(),
    verboseLogging: z.boolean().optional(),
    storybook: storybookConfigSchema.optional(),
    extensions: z.array(z.string().min(1)).optional(),
    colorScheme: z.enum(["dark", "light", "no-preference"]).optional(),
    gpu: z.enum(["auto", "swiftshader", "hardware", "disabled"]).optional(),
    webgpu: z.boolean().optional(),
    reducedMotion: z.enum(["reduce", "no-preference"]).optional(),
    timezoneId: z.string().min(1).optional(),
    locale: z.string().min(1).optional(),
    userAgent: z.string().min(1).optional(),
    httpCredentials: z
      .object({
        username: z.string(),
        password: z.string(),
      })
      .strict()
      .optional(),
    viewport: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        deviceScaleFactor: z.number().positive().optional(),
        mobile: z.boolean().optional(),
        isMobile: z.boolean().optional(),
        hasTouch: z.boolean().optional(),
      })
      .strict()
      .optional(),
    deviceScaleFactor: z.number().positive().optional(),
    mobile: z.boolean().optional(),
    isMobile: z.boolean().optional(),
    hasTouch: z.boolean().optional(),
    device: z
      .object({
        name: z.string().min(1).optional(),
        viewport: z
          .object({
            width: z.number().int().positive(),
            height: z.number().int().positive(),
            deviceScaleFactor: z.number().positive().optional(),
            mobile: z.boolean().optional(),
            isMobile: z.boolean().optional(),
            hasTouch: z.boolean().optional(),
          })
          .strict()
          .optional(),
        deviceScaleFactor: z.number().positive().optional(),
        mobile: z.boolean().optional(),
        isMobile: z.boolean().optional(),
        hasTouch: z.boolean().optional(),
        userAgent: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    args: z.array(z.string()).optional(),
    chromiumSandbox: z.boolean().optional(),
    readyExpression: z.string().min(1).optional(),
    launchTimeout: z.number().positive().optional(),
    evaluateTimeout: z.number().positive().optional(),
    navigationTimeout: z.number().positive().optional(),
  })
  .strict();

const executionConfigSchema = z
  .object({
    mode: z.enum(["local", "appium"]).optional(),
    web: webExecutionConfigSchema.optional(),
    android: z.object({ autoLaunch: z.boolean().optional() }).strict().optional(),
    appium: appiumExecutionConfigSchema.optional(),
    bridge: bridgeConfigSchema.optional(),
    warmDaemons: warmDaemonConfigSchema.optional(),
    resultCache: z
      .object({
        enabled: z.boolean().optional(),
        dir: z.string().min(1).optional(),
        maxAgeMs: z.number().positive().optional(),
        seedKey: z.string().min(1).optional(),
        watchFiles: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const artifactConfigSchema = z
  .object({
    outputDir: z.string().min(1).optional(),
    captureOnFailure: z.boolean().optional(),
    captureOnSuccess: z.boolean().optional(),
    captureSteps: z.boolean().optional(),
    screenshot: z.boolean().optional(),
    uiHierarchy: z.boolean().optional(),
    consoleLogs: z.boolean().optional(),
    jsErrors: z.boolean().optional(),
    har: z
      .union([
        z.boolean(),
        z
          .object({
            content: z.enum(["embed", "omit"]).optional(),
            urlFilter: z.string().optional(),
            redactHeaders: z.array(z.string()).optional(),
            maxBodyBytes: z.number().int().nonnegative().optional(),
          })
          .strict(),
      ])
      .optional(),
    jsCoverage: z.boolean().optional(),
    recordImpact: z.boolean().optional(),
    impactIgnoreScripts: z.array(z.string()).optional(),
    video: z.enum(["off", "on", "retain-on-failure"]).optional(),
    playback: z.boolean().optional(),
    trace: z.boolean().optional(),
    domSnapshots: z.boolean().optional(),
    nativeLogs: z.boolean().optional(),
    stepFrames: z
      .object({
        enabled: z.boolean().optional(),
        mode: z.enum(["all", "actions"]).optional(),
        format: z.enum(["jpeg", "png"]).optional(),
        quality: z.number().int().min(1).max(100).optional(),
        deduplicate: z.boolean().optional(),
        annotate: z.boolean().optional(),
        visualDiff: z.boolean().optional(),
        baselinesDir: z.string().min(1).optional(),
        exportMp4: z.boolean().optional(),
        captureMode: z.enum(["screenshot", "screencast"]).optional(),
        appLabel: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const deviceStateSchema = z
  .object({
    language: z.string().min(1).optional(),
    locale: z.string().min(1).optional(),
    timeZone: z.string().min(1).optional(),
  })
  .strict();

const launchOptionsSchema = z
  .object({
    clearState: z.boolean().optional(),
    clearKeychain: z.boolean().optional(),
    deepLink: z.string().min(1).optional(),
    launchArguments: z.record(z.string(), z.unknown()).optional(),
    deviceState: deviceStateSchema.optional(),
  })
  .strict();

const provConfigZodSchema = z
  .object({
    apps: z
      .object({
        web: appConfigSchema.optional(),
        android: appConfigSchema.optional(),
        ios: appConfigSchema.optional(),
        harmonyos: appConfigSchema.optional(),
        electron: electronAppConfigSchema.optional(),
        electrobun: electrobunAppConfigSchema.optional(),
        macos: macosAppConfigSchema.optional(),
        windows: windowsAppConfigSchema.optional(),
        linux: linuxAppConfigSchema.optional(),
        wasm: wasmAppConfigSchema.optional(),
        "android-tv": androidTvAppConfigSchema.optional(),
        tvos: tvosAppConfigSchema.optional(),
      })
      .strict()
      .optional(),
    defaults: z
      .object({
        waitTimeout: z.number().positive().optional(),
        pollInterval: z.number().positive().optional(),
        settleTimeout: z.number().nonnegative().optional(),
        retries: z.number().int().nonnegative().optional(),
        waitForIdleTimeout: z.number().nonnegative().optional(),
        typingDelay: z.number().nonnegative().optional(),
        initialPollInterval: z.number().positive().optional(),
        hierarchyCacheTtl: z.number().nonnegative().optional(),
        snapshotMaxDepth: z.number().int().positive().optional(),
        retryDelay: z.number().nonnegative().optional(),
        workers: z.number().int().positive().optional(),
        processes: z.number().int().positive().optional(),
        maxWorkersPerProcess: z.number().int().positive().optional(),
        tapMode: z.enum(["native", "dom"]).optional(),
        locale: z.string().min(1).optional(),
        disableAnimations: z.boolean().optional(),
        failFastWhenIdle: z.boolean().optional(),
        idleQuietMs: z.number().int().positive().optional(),
        idleStreams: z.enum(["busy", "quiet-after-message"]).optional(),
        actionStableFrames: z.number().int().nonnegative().optional(),
        fillVerifyMs: z.number().int().nonnegative().optional(),
        timingsFile: z.string().min(1).optional(),
        toPassTimeout: z.number().positive().optional(),
        typingFrequency: z.number().nonnegative().optional(),
      })
      .strict()
      .optional(),
    platforms: z.array(platformSchema).optional(),
    parallelPlatforms: z.boolean().optional(),
    flowDir: z.string().min(1).optional(),
    launchOptions: launchOptionsSchema.optional(),
    reporters: z.array(reporterSchema).optional(),
    hooks: z
      .object({
        beforeAll: hookSchema.optional(),
        beforeEach: hookSchema.optional(),
        afterEach: hookSchema.optional(),
        afterAll: hookSchema.optional(),
        beforeWorker: hookSchema.optional(),
        afterWorker: hookSchema.optional(),
      })
      .strict()
      .optional(),
    scheduling: z
      .object({
        exclusiveTags: z.array(z.string().min(1)).optional(),
        locks: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
      })
      .strict()
      .optional(),
    artifacts: artifactConfigSchema.optional(),
    execution: executionConfigSchema.optional(),
    visualRegression: z
      .object({
        threshold: z.number().min(0).max(1).optional(),
        comparisonWorkers: z.number().int().min(0).max(8).optional(),
        maxDiffPixelRatio: z.number().min(0).max(1).optional(),
        baselinesDir: z.string().optional(),
        mode: z.enum(["pixel", "layout-tolerant"]).optional(),
        missingBaseline: z.enum(["write", "fail"]).optional(),
      })
      .optional(),
    filters: z
      .array(
        z.custom<TestFilter>(
          (value) =>
            isRecord(value) &&
            typeof value["name"] === "string" &&
            typeof value["filter"] === "function",
          { message: "Expected TestFilter ({ name, filter })" },
        ),
      )
      .optional(),
    replayCache: z
      .object({
        mode: z.enum(["read-write", "strict", "refresh", "off"]).optional(),
        dir: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    profiling: z
      .object({
        enabled: z.boolean().optional(),
        failOnBudget: z.boolean().optional(),
        outputPath: z.string().min(1).optional(),
        budgets: z
          .object({
            lcpMs: z.number().positive().optional(),
            inpMs: z.number().positive().optional(),
            cls: z.number().nonnegative().optional(),
            ttfbMs: z.number().positive().optional(),
            longTaskTotalMs: z.number().positive().optional(),
            domNodeCount: z.number().int().positive().optional(),
            maxAssetBytes: z.number().int().positive().optional(),
            slowApiMs: z.number().positive().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    webServer: z
      .union([
        z
          .object({
            command: z.string().min(1),
            url: z.string().url().optional(),
            port: z.number().int().positive().optional(),
            cwd: z.string().min(1).optional(),
            env: z.record(z.string(), z.string()).optional(),
            inheritEnv: z.boolean().optional(),
            inheritEnvKeys: z.array(z.string().min(1)).optional(),
            timeout: z.number().positive().optional(),
            reuseExistingServer: z.boolean().optional(),
            stdout: z.enum(["pipe", "ignore", "inherit"]).optional(),
            stderr: z.enum(["pipe", "ignore", "inherit"]).optional(),
            ignoreHTTPSErrors: z.boolean().optional(),
            gracefulShutdownMs: z.number().nonnegative().optional(),
          })
          .strict(),
        z.array(
          z
            .object({
              command: z.string().min(1),
              url: z.string().url().optional(),
              port: z.number().int().positive().optional(),
              cwd: z.string().min(1).optional(),
              env: z.record(z.string(), z.string()).optional(),
              inheritEnv: z.boolean().optional(),
              inheritEnvKeys: z.array(z.string().min(1)).optional(),
              timeout: z.number().positive().optional(),
              reuseExistingServer: z.boolean().optional(),
              stdout: z.enum(["pipe", "ignore", "inherit"]).optional(),
              stderr: z.enum(["pipe", "ignore", "inherit"]).optional(),
              ignoreHTTPSErrors: z.boolean().optional(),
              gracefulShutdownMs: z.number().nonnegative().optional(),
            })
            .strict(),
        ),
        z.custom<WorkerWebServerResolver>((value) => typeof value === "function"),
      ])
      .optional(),
    projects: z
      .array(
        z
          .object({
            name: z.string().min(1),
            platform: platformSchema.optional(),
            browser: z.enum(["chromium", "firefox", "webkit", "safari"]).optional(),
            baseUrl: z.string().url().optional(),
            storageState: z.string().min(1).optional(),
            flowDir: z.string().min(1).optional(),
            testMatch: z.array(z.union([z.string().min(1), z.instanceof(RegExp)])).optional(),
            testIgnore: z.array(z.union([z.string().min(1), z.instanceof(RegExp)])).optional(),
            tags: z.array(z.string().min(1)).optional(),
            excludeTags: z.array(z.string().min(1)).optional(),
            grep: z.string().min(1).optional(),
            dependencies: z.array(z.string().min(1)).optional(),
            runAfter: z.array(z.string().min(1)).optional(),
            workers: z.number().int().positive().optional(),
            teardown: z.string().min(1).optional(),
            retries: z.number().int().nonnegative().optional(),
            use: z.record(z.string(), z.unknown()).optional(),
          })
          .strict(),
      )
      .optional(),
    agent: z
      .object({
        model: z.string().min(1).optional(),
        baseUrl: z.string().url().optional(),
        apiKey: z.string().min(1).optional(),
        apiKeyEnv: z.string().min(1).optional(),
        maxSteps: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Runtime validator for `ProvConfig`. Typed without zod so the published declarations do not
 * need zod (it is bundled into dist, not a dependency).
 */
interface ProvConfigValidator {
  parse(config: unknown): ProvConfig;
}

export const provConfigSchema: ProvConfigValidator = {
  parse: (config) => provConfigZodSchema.parse(config),
};

export function defineConfig(config: ProvConfig): ProvConfig {
  return config;
}

export function validateConfig(config: unknown): ProvConfig {
  return provConfigSchema.parse(config);
}

/** A zod validation error, as thrown by `validateConfig`. */
export interface ConfigValidationError {
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>;
}

export function formatConfigValidationError(error: ConfigValidationError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "config";
      return `- ${path}: ${issue.message}`;
    })
    .join("\n");
}
