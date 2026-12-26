import { ifDefined, ifTruthy } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { ChromiumBinaryChoice } from "./chromium-binary.js";
import { createPromiseApp, type PromiseApp, type PromiseAppOptions } from "../api/app.js";
import { createPromiseExpect, type PromiseExpectFn } from "../api/expect.js";
import type { WebGpuMode, WebResourceBlockType, WebViewportConfig } from "../schemas/config.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import {
  launchDirectCdpBrowser,
  createLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import type {
  BrowserEmulationOptions,
  HttpCredentials,
  RawDriverService,
  VirtualAuthenticatorOptions,
} from "./raw-driver.js";

export interface CreateCdpAppOptions<R extends string = string> {
  /**
   * Reuse an existing Direct CDP browser handle (from `launchDirectCdpBrowser()`) or a CDP URL
   * (`ws://.../devtools/browser/...` or `http://127.0.0.1:9222`).
   * When omitted, Spana launches a dedicated Chromium instance and closes it on `close()`.
   */
  browser?: DirectCdpBrowserHandle | string;
  /** Explicit CDP endpoint URL (alias for passing a string to `browser`). */
  cdpUrl?: string;
  /** Base URL used for relative paths in `app.openLink("/path")` and `app.request`. Default: `"about:blank"`. */
  baseUrl?: string;
  /** Run headless (default: `true`). Only used when launching a new browser. */
  headless?: boolean;
  /** GPU rendering mode (`"auto"` | `"swiftshader"` | `"hardware"` | `"disabled"`). */
  gpu?: WebGpuMode;
  /** Enable WebGPU flags (`--enable-unsafe-webgpu`). */
  webgpu?: boolean;
  /** Explicit Chromium executable path. */
  executablePath?: string;
  /** Chromium binary when `executablePath` is omitted (default `"auto"`: `chrome-headless-shell` when headless). */
  chromiumBinary?: ChromiumBinaryChoice;
  /** Extra Chromium CLI arguments. */
  args?: string[];
  /** Enable Chromium OS sandbox (default: `false`, matching Playwright on Linux). */
  chromiumSandbox?: boolean;
  /** Browser launch timeout in ms (default: 30_000). */
  launchTimeout?: number;
  /** CDP `Runtime.evaluate` timeout in ms (default: 10_000). */
  evaluateTimeout?: number;
  /** Default element/assertion wait timeout in ms (default: 5_000). */
  timeout?: number;
  /** Consecutive stable animation frames before pointer actions (`0` for fastest clicks). */
  actionStableFrames?: number;
  /** Viewport dimensions & optional mobile metrics (`deviceScaleFactor`, `mobile`/`isMobile`, `hasTouch`). */
  viewport?: WebViewportConfig;
  /** Device pixel ratio override. */
  deviceScaleFactor?: number;
  /** Emulate mobile device metrics. */
  mobile?: boolean;
  /** Playwright-compatible alias for `mobile`. */
  isMobile?: boolean;
  /** Enable touch event emulation. */
  hasTouch?: boolean;
  /** Browser locale / Accept-Language (e.g. `"sv-SE"`, `"en-US"`). */
  locale?: string;
  /** Explicit User-Agent override. */
  userAgent?: string;
  /** IANA timezone ID (e.g. `"Europe/Stockholm"`). */
  timezoneId?: string;
  /** Emulate `prefers-color-scheme`. */
  colorScheme?: "light" | "dark" | "no-preference";
  /** Emulate `prefers-reduced-motion`. */
  reducedMotion?: "reduce" | "no-preference";
  /** HTTP Basic/Digest authentication credentials. */
  httpCredentials?: HttpCredentials;
  /** Optional Playwright-compatible storageState JSON path. */
  storageState?: string;
  /** Navigation wait condition (`"domcontentloaded"` | `"load"` | `"networkidle"` | `"commit"`). */
  waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit";
  /** Collapse CSS animations/transitions to 0.001ms. */
  instantAnimations?: boolean;
  /** Abort specified resource types before hitting the network. */
  blockResources?: WebResourceBlockType[];
  /** Automatically attach a CDP WebAuthn virtual authenticator. */
  virtualAuthenticator?: boolean | VirtualAuthenticatorOptions;
  /** Context isolation mode when calling `beginFlow()` between tests (`"hot-cache"` | `"fresh"` | `"hydrated"`). */
  contextIsolation?: "fresh" | "hot-cache" | "hydrated";
  /** Optional JS expression evaluated between flows in `contextIsolation: "hydrated"`. */
  hydratedResetScript?: string;
  /** Enable context reset in `beginFlow()` (default: `true`). */
  freshContextPerFlow?: boolean;
  /** Optional JS expression evaluated before fail-fast idle checks. */
  readyExpression?: string;
  /** Additional options forwarded to `createPromiseApp()`. */
  appOptions?: PromiseAppOptions<R>;
}

export interface DirectCdpAppHandle<T extends string = string, R extends string = string> {
  /** Full Spana Promise-based browser API (`openLink`, `tap`, `fill`, `route`, `evaluate`, `cdp`, ...). */
  readonly app: PromiseApp<T, R>;
  /** Spana auto-retrying assertion API (`expect(selector).toBeVisible()`, `toPassAccessibilityAudit()`, ...). */
  readonly expect: PromiseExpectFn<T>;
  /** Underlying driver service (rarely needed directly). */
  readonly driver: RawDriverService<T, R>;
  /** Owned browser handle (undefined when attached to an external browser/URL). */
  readonly browser?: DirectCdpBrowserHandle;
  /** Reset cookies, storage, routes, viewport, and emulation cleanly between tests in `bun:test` / `vitest`. */
  readonly beginFlow: (flowName?: string) => Promise<void>;
  /** Dispose the browser context/session (and close the Chromium process if owned by this handle). */
  readonly close: () => Promise<void>;
  /** Enables `await using session = await createCdpApp(...)`. */
  readonly [Symbol.asyncDispose]: () => Promise<void>;
}

interface ResolvedCdpConnection {
  readonly cdpUrl: string;
  readonly ownedBrowser?: DirectCdpBrowserHandle;
}

async function resolveCdpConnection<R extends string>(
  options: CreateCdpAppOptions<R>,
): Promise<ResolvedCdpConnection> {
  const existingUrl =
    options.cdpUrl ??
    (typeof options.browser === "string" ? options.browser : options.browser?.browserWsUrl);
  if (existingUrl) return { cdpUrl: existingUrl };

  const ownedBrowser = await launchDirectCdpBrowser({
    executablePath: options.executablePath,
    chromiumBinary: options.chromiumBinary,
    headless: options.headless ?? true,
    chromiumSandbox: options.chromiumSandbox,
    gpu: options.gpu,
    webgpu: options.webgpu,
    args: options.args,
    launchTimeout: options.launchTimeout,
  });
  return { cdpUrl: ownedBrowser.browserWsUrl, ownedBrowser };
}

function buildEmulationOptions<R extends string>(
  options: CreateCdpAppOptions<R>,
): BrowserEmulationOptions | undefined {
  const hasAny =
    options.colorScheme !== undefined ||
    options.reducedMotion !== undefined ||
    options.locale !== undefined ||
    options.timezoneId !== undefined ||
    options.userAgent !== undefined;
  if (!hasAny) return undefined;
  return {
    ...ifDefined(options.colorScheme, (defined) => ({ colorScheme: defined })),
    ...ifDefined(options.reducedMotion, (defined) => ({ reducedMotion: defined })),
    ...ifDefined(options.locale, (defined) => ({ locale: defined })),
    ...ifDefined(options.timezoneId, (defined) => ({ timezoneId: defined })),
    ...ifDefined(options.userAgent, (defined) => ({ userAgent: defined })),
  };
}

function shouldSanitizeHeadlessUa<R extends string>(options: CreateCdpAppOptions<R>): boolean {
  if (options.headless === false) return false;
  return !options.args?.some((a) => /^--user-agent(?:=|$)/i.test(a));
}

async function createEmbeddedCdpDriver<R extends string>(
  cdpUrl: string,
  baseUrl: string,
  options: CreateCdpAppOptions<R>,
  ownedBrowser?: DirectCdpBrowserHandle,
): Promise<RawDriverService> {
  const mux =
    !options.cdpUrl && typeof options.browser === "object" ? options.browser.pipeMux : undefined;
  try {
    return await runEffectPromise(
      createLightweightCdpDriver({
        ...(mux ? { createWebSocket: () => mux.createVirtualSocket() } : {}),
        cdpUrl,
        baseUrl,
        engineLabel: "cdp",
        viewport: options.viewport,
        deviceScaleFactor: options.deviceScaleFactor,
        mobile: options.mobile,
        isMobile: options.isMobile,
        hasTouch: options.hasTouch,
        httpCredentials: options.httpCredentials,
        evaluateTimeout: options.evaluateTimeout,
        useBrowserContexts: true,
        freshContextPerFlow: options.freshContextPerFlow ?? true,
        contextIsolation: options.contextIsolation ?? "hot-cache",
        hydratedResetScript: options.hydratedResetScript,
        waitUntil: options.waitUntil ?? "domcontentloaded",
        instantAnimations: options.instantAnimations,
        blockResources: options.blockResources,
        virtualAuthenticator: options.virtualAuthenticator,
        storageState: options.storageState,
        emulation: buildEmulationOptions(options),
        sanitizeHeadlessUserAgent: shouldSanitizeHeadlessUa(options),
        readyExpression: options.readyExpression,
      }),
    );
  } catch (err) {
    if (ownedBrowser) {
      await ownedBrowser.close().catch(() => {});
    }
    throw err;
  }
}

function buildCoordConfig<R extends string>(options: CreateCdpAppOptions<R>): CoordinatorConfig {
  return {
    parse: parseWebHierarchy,
    platform: "web",
    defaults: {
      timeout: options.timeout ?? 5_000,
      platform: "web",
      ...ifDefined(options.actionStableFrames, (v) => ({ actionStableFrames: v })),
    },
    screenWidth: options.viewport?.width ?? 1280,
    screenHeight: options.viewport?.height ?? 720,
  };
}

function createCdpCloseHandler(
  cleanups: Array<() => Promise<void>>,
  driver: RawDriverService,
  ownedBrowser?: DirectCdpBrowserHandle,
): () => Promise<void> {
  let closed = false;
  return async () => {
    if (closed) return;
    closed = true;
    await cleanups
      .splice(0)
      .toReversed()
      .reduce<Promise<void>>(
        (chain, fn) => chain.then(() => fn().catch(() => {})),
        Promise.resolve(),
      );
    await runEffectPromise(driver.killApp("")).catch(() => {});
    if (ownedBrowser) {
      await ownedBrowser.close().catch(() => {});
    }
  };
}

/**
 * Promise-only Direct CDP embedding helper for `bun:test`, `vitest`, Node scripts, and
 * standalone suites that do NOT depend on `effect` or Spana's flow runner.
 *
 * Launches (or attaches to) Chromium over Direct CDP with an isolated `BrowserContext`
 * and returns `{ app, expect, beginFlow, close }`.
 */
export async function createCdpApp<T extends string = string, R extends string = string>(
  options: CreateCdpAppOptions<R> = {},
): Promise<DirectCdpAppHandle<T, R>> {
  const { cdpUrl, ownedBrowser } = await resolveCdpConnection(options);
  const baseUrl = options.baseUrl ?? "about:blank";
  const cleanups: Array<() => Promise<void>> = [];
  const driver = await createEmbeddedCdpDriver(cdpUrl, baseUrl, options, ownedBrowser);
  const coordConfig = buildCoordConfig(options);

  // SAFETY: RawDriverService<T, R> only narrows phantom string-literal type brands on selector/route args; runtime driver operates on plain strings.
  const typedDriver = driver as RawDriverService<T, R>;
  const app = createPromiseApp<T, R>(typedDriver, baseUrl, coordConfig, undefined, {
    platform: "web",
    ...options.appOptions,
    onRegisterCleanup: (fn) => {
      cleanups.push(fn);
      options.appOptions?.onRegisterCleanup?.(fn);
    },
  });
  const expect = createPromiseExpect<T, R>(typedDriver, coordConfig);
  const close = createCdpCloseHandler(cleanups, driver, ownedBrowser);

  return {
    app,
    expect,
    driver: typedDriver,
    ...ifTruthy(ownedBrowser, (val) => ({ browser: val })),
    beginFlow: async (flowName = "embedded-flow") => {
      if (driver.beginFlow) {
        await runEffectPromise(driver.beginFlow(flowName));
      }
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}

/** Alias for `createCdpApp` for Playwright-style `launchDirectCdpPage` ergonomics. */
export const launchDirectCdpPage: <T extends string = string, R extends string = string>(
  options?: CreateCdpAppOptions<R>,
) => Promise<DirectCdpAppHandle<T, R>> = createCdpApp;
