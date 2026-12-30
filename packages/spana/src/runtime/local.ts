import { ifDefined, ifTruthy } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { cleanupOnce } from "./cleanup.js";
import type { Browser } from "playwright-core";
import type {
  BridgeConfig,
  HarArtifactOptions,
  ProvConfig,
  WebExecutionConfig,
} from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import type { EngineConfig } from "../core/engine.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import type { RuntimeResult } from "./types.js";
import { createLightweightCdpDriver, type DirectCdpBrowserHandle } from "../drivers/cdp-browser.js";
import { CdpWebSocketMultiplexer } from "../channels/cdp-client.js";
import { browserCountFor, resolveMaxContextsPerBrowser } from "./browser-sharding.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import type { SpanaBridgeChannel } from "../channels/bridge-server.js";
import { resolveDriverAdapter, type DriverAdapter } from "../drivers/adapter-registry.js";
import { withBrowserRecovery } from "./browser-recovery.js";
import {
  buildCdpLaunchOptions,
  isBloodBrowser,
  isObscura,
  launchWebCdpBrowser,
  resolveCdpWarmBrowser,
  resolvePlaywrightWarmBrowser,
  resolveSingleWarmScope,
  resolveWebEngine,
  type PrelaunchedWebBrowser,
} from "./web-prelaunch.js";
import type { RawDriverService } from "../drivers/raw-driver.js";

/** Document loads and history navigations get their own limit, apart from `defaults.waitTimeout`. */
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;

/** A trace shows the step's network requests, so `trace` records HAR too. */
function wantsHar(config: ProvConfig): boolean {
  return Boolean(config.artifacts?.har || config.artifacts?.trace);
}

/** Direct CDP HAR with the `artifacts.har` options; a trace alone needs no response bodies. */
function cdpHar(config: ProvConfig): boolean | HarArtifactOptions {
  return config.artifacts?.har || (config.artifacts?.trace ? { content: "omit" } : false);
}
function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

function coalesce<T>(...values: ReadonlyArray<T | null | undefined>): T | undefined {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function resolveOptionalPath(
  rawPath: string | undefined,
  resolveFromConfig: (p: string) => string,
): string | undefined {
  return rawPath ? resolveFromConfig(rawPath) : undefined;
}

function buildBridgeEnv(
  baseEnv: Record<string, string> | undefined,
  bridge: SpanaBridgeChannel | undefined,
): Record<string, string> {
  return {
    ...baseEnv,
    ...(bridge?.url
      ? { SPANA_BRIDGE: "1", SPANA_BRIDGE_URL: bridge.url, SPANA_BRIDGE_TOKEN: bridge.token }
      : {}),
  };
}

export function disconnectBridgeSafe(bridge: SpanaBridgeChannel | undefined): Promise<void> {
  return bridge?.disconnect() ?? Promise.resolve();
}

export function disconnectBridgeQuietly(bridge: SpanaBridgeChannel | undefined): Promise<void> {
  return bridge ? bridge.disconnect().catch(() => {}) : Promise.resolve();
}

export async function maybeStartBridge(
  appBridge?: BridgeConfig,
  globalBridge?: BridgeConfig,
): Promise<SpanaBridgeChannel | undefined> {
  const merged = appBridge ?? globalBridge;
  if (!merged) return undefined;
  const enabled = merged.enabled ?? (merged.port !== undefined || merged.url !== undefined);
  if (!enabled) return undefined;

  const { createSpanaBridgeChannel } = await import("../channels/bridge-server.js");
  const channel = createSpanaBridgeChannel({
    host: merged.host ?? "127.0.0.1",
    port: merged.port ?? 9333,
    ...ifDefined(process.env["SPANA_BRIDGE_TOKEN"], (defined) => ({ token: defined })),
    connectTimeoutMs: merged.connectTimeout ?? 5000,
  });
  await channel.start();
  return channel;
}

function resolveActionStableFrames(config: ProvConfig): number | undefined {
  if (config.defaults?.actionStableFrames !== undefined) {
    return config.defaults.actionStableFrames;
  }
  // obscura draws nothing, so its requestAnimationFrame is a plain 17 ms timer (skipping the
  // 1-frame stability wait saves ~20 ms per tap), and both elementFromPoint hit-testing and
  // the post-click moving-target guard are meaningless on a non-rendering engine (saving
  // 70–380 ms per tap on navigation).
  if (isObscura(config) && process.env["SPANA_ACTION_STABLE_FRAMES"] === undefined) {
    return 0;
  }
  return undefined;
}

function resolveAutoLaunch(platform: Platform, config: ProvConfig): boolean {
  if (platform === "web") return config.execution?.web?.autoLaunch ?? true;
  if (platform === "android") return config.execution?.android?.autoLaunch ?? true;
  return true;
}

export function buildEngineConfig(
  appId: string,
  platform: Platform,
  parseFn: CoordinatorConfig["parse"],
  config: ProvConfig,
  screenSize?: { width: number; height: number },
  driverType?: string,
): EngineConfig {
  const obscura = isObscura(config);
  return {
    appId,
    platform,
    ...ifTruthy(driverType, (v) => ({ driverType: v })),
    coordinatorConfig: {
      parse: parseFn,
      defaults: {
        ...ifDefined(config.defaults?.waitTimeout, (defined) => ({ timeout: defined })),
        ...ifDefined(config.defaults?.pollInterval, (defined) => ({ pollInterval: defined })),
        ...ifDefined(config.defaults?.settleTimeout, (defined) => ({ settleTimeout: defined })),
        ...ifDefined(config.defaults?.initialPollInterval, (defined) => ({
          initialPollInterval: defined,
        })),
        ...ifDefined(config.defaults?.tapMode, (defined) => ({ tapMode: defined })),
        platform,
        failFastWhenIdle: config.defaults?.failFastWhenIdle,
        idleQuietMs: config.defaults?.idleQuietMs,
        idleStreams: config.defaults?.idleStreams,
        actionStableFrames: resolveActionStableFrames(config),
        checkHitTest: obscura ? false : undefined,
        ...ifDefined(config.defaults?.fillVerifyMs, (defined) => ({ fillVerifyMs: defined })),
      },
      waitForIdleTimeout: config.defaults?.waitForIdleTimeout,
      typingDelay: config.defaults?.typingDelay,
      hierarchyCacheTtl: config.defaults?.hierarchyCacheTtl,
      screenWidth: screenSize?.width,
      screenHeight: screenSize?.height,
      tapMode: config.defaults?.tapMode,
      platform,
      webEngine: obscura ? "obscura" : undefined,
      virtualClock: config.defaults?.virtualClock,
    },
    autoLaunch: resolveAutoLaunch(platform, config),
    ...ifTruthy(platform === "android" && config.apps?.android?.reuseRunningApp, () => ({
      reuseRunningApp: true,
    })),
    profiling: Boolean(config.profiling?.enabled || config.execution?.web?.profiling),
    flowTimeout: config.defaults?.waitTimeout ? config.defaults.waitTimeout * 10 : 60_000,
    toPassTimeout: config.defaults?.toPassTimeout,
    artifactConfig: config.artifacts,
    launchOptions: config.launchOptions,
    hooks: config.hooks,
    storybook: platform === "web" ? config.execution?.web?.storybook : undefined,
    visualRegression: config.visualRegression,
    replayCache: config.replayCache,
    networkCassette: platform === "web" ? config.execution?.web?.networkCassette : undefined,
    agent: config.agent,
  };
}

export async function buildCustomAdapterRuntime(params: {
  customAdapter: DriverAdapter;
  platform: Platform;
  engine?: string | undefined;
  appId: string;
  config: ProvConfig;
  bridge: SpanaBridgeChannel | undefined;
  resolvePath: (p: string) => string;
  defaultParse: CoordinatorConfig["parse"];
  includeDriverType?: boolean;
}): Promise<RuntimeResult> {
  const { customAdapter, platform, engine, appId, config, bridge, resolvePath, defaultParse } =
    params;
  const handle = await customAdapter.create({
    platform,
    ...ifTruthy(engine, (value) => ({ engine: value })),
    appId,
    config,
    ...ifDefined(bridge, (value) => ({ domChannel: value })),
    resolvePath,
  });
  const driver =
    bridge && !handle.driver.domChannel ? { ...handle.driver, domChannel: bridge } : handle.driver;
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => handle.cleanup(),
        () => disconnectBridgeSafe(bridge),
      ),
      metadata: {
        platform,
        mode: "local",
        adapter: customAdapter.name,
        ...handle.metadata,
      },
    },
    engineConfig: buildEngineConfig(
      appId,
      platform,
      handle.parseHierarchy ?? defaultParse,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
      params.includeDriverType ? deviceInfo.driverType : undefined,
    ),
  };
}

function resolveWebAppUrl(
  url: string | ((ctx: { workerIndex: number; parallelIndex: number }) => string) | undefined,
  workerIndex: number,
  parallelIndex: number,
): string {
  if (typeof url === "function") {
    return url({ workerIndex, parallelIndex });
  }
  return url ?? "http://localhost:3000";
}

function getWorkerOffset(): number {
  return Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
}

function resolveWebDeviceOptions(webExecution?: WebExecutionConfig) {
  const device = webExecution?.device;
  const vp = webExecution?.viewport ?? device?.viewport;
  const viewport = vp ? { width: vp.width, height: vp.height } : undefined;
  const deviceScaleFactor = coalesce(
    webExecution?.deviceScaleFactor,
    webExecution?.viewport?.deviceScaleFactor,
    device?.deviceScaleFactor,
    device?.viewport?.deviceScaleFactor,
  );
  const isMobile = coalesce(
    webExecution?.isMobile,
    webExecution?.mobile,
    webExecution?.viewport?.isMobile,
    webExecution?.viewport?.mobile,
    device?.isMobile,
    device?.mobile,
    device?.viewport?.isMobile,
    device?.viewport?.mobile,
  );
  const hasTouch = coalesce(
    webExecution?.hasTouch,
    webExecution?.viewport?.hasTouch,
    device?.hasTouch,
    device?.viewport?.hasTouch,
  );
  const userAgent = webExecution?.userAgent ?? device?.userAgent;
  return {
    viewport,
    deviceScaleFactor,
    mobile: isMobile,
    isMobile,
    hasTouch,
    userAgent,
    httpCredentials: webExecution?.httpCredentials,
  };
}

type WebDeviceOptions = ReturnType<typeof resolveWebDeviceOptions>;

function buildCdpEmulation(config: ProvConfig, webDeviceOpts: WebDeviceOptions) {
  const webExecution = config.execution?.web;
  const effectiveLocale = webExecution?.locale ?? config.defaults?.locale;
  const hasAny = Boolean(
    coalesce(
      webExecution?.colorScheme,
      webExecution?.reducedMotion,
      webExecution?.timezoneId,
      effectiveLocale,
      webDeviceOpts.userAgent,
    ),
  );
  if (!hasAny) return undefined;
  return {
    colorScheme: webExecution?.colorScheme,
    reducedMotion: webExecution?.reducedMotion,
    timezoneId: webExecution?.timezoneId,
    locale: effectiveLocale,
    userAgent: webDeviceOpts.userAgent,
  };
}

function shouldSanitizeHeadlessUserAgent(
  webExecution: WebExecutionConfig | undefined,
  webDeviceOpts: WebDeviceOptions,
): boolean {
  if (webExecution?.headless === false) return false;
  if (webDeviceOpts.userAgent) return false;
  return !webExecution?.args?.some((a) => /^--user-agent(?:=|$)/i.test(a));
}

function createConfiguredCdpDriver(
  config: ProvConfig,
  params: {
    cdpUrl: string;
    baseUrl: string;
    engineLabel: "cdp" | "lightpanda";
    useBrowserContexts: boolean;
    useInjectedRuntime?: boolean;
    mux?: CdpWebSocketMultiplexer | undefined;
    webDeviceOpts: WebDeviceOptions;
    emulation: ReturnType<typeof buildCdpEmulation>;
  },
): Promise<RawDriverService> {
  const webExecution = config.execution?.web;
  const { webDeviceOpts } = params;
  return runEffectPromise(
    createLightweightCdpDriver({
      cdpUrl: params.cdpUrl,
      baseUrl: params.baseUrl,
      engineLabel: params.engineLabel,
      recordHar: cdpHar(config),
      ...ifDefined(webDeviceOpts.viewport, (defined) => ({ viewport: defined })),
      ...ifDefined(webDeviceOpts.deviceScaleFactor, (defined) => ({ deviceScaleFactor: defined })),
      mobile: webDeviceOpts.mobile,
      isMobile: webDeviceOpts.isMobile,
      hasTouch: webDeviceOpts.hasTouch,
      httpCredentials: webDeviceOpts.httpCredentials,
      evaluateTimeout: webExecution?.evaluateTimeout,
      navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      useBrowserContexts: params.useBrowserContexts,
      ...(params.useInjectedRuntime ? { useInjectedRuntime: true } : {}),
      ...ifTruthy(params.mux, (mux) => ({
        createWebSocket: () => mux.createVirtualSocket(),
      })),
      freshContextPerFlow: webExecution?.freshContextPerFlow,
      ...ifDefined(webExecution?.contextIsolation, (defined) => ({ contextIsolation: defined })),
      ...ifDefined(webExecution?.hydratedResetScript, (defined) => ({
        hydratedResetScript: defined,
      })),
      ...ifDefined(webExecution?.waitUntil, (defined) => ({ waitUntil: defined })),
      ...ifDefined(
        webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
        (defined) => ({ instantAnimations: defined }),
      ),
      profiling: Boolean(config.profiling?.enabled || webExecution?.profiling),
      blockResources: webExecution?.blockResources,
      virtualAuthenticator: webExecution?.virtualAuthenticator,
      storageState: webExecution?.storageState,
      emulation: params.emulation,
      sanitizeHeadlessUserAgent: shouldSanitizeHeadlessUserAgent(webExecution, webDeviceOpts),
      readyExpression: webExecution?.readyExpression,
    }),
  );
}

function buildPlaywrightDriverBaseOptions(
  config: ProvConfig,
  webDeviceOpts: WebDeviceOptions,
  baseUrl: string,
) {
  const webExecution = config.execution?.web;
  return {
    ...ifDefined(webExecution?.browser, (option) => ({ browser: option })),
    headless: webExecution?.headless ?? true,
    ...ifDefined(webExecution?.executablePath, (option) => ({ executablePath: option })),
    ...ifDefined(webExecution?.chromiumBinary, (option) => ({ chromiumBinary: option })),
    ...ifDefined(webExecution?.channel, (option) => ({ channel: option })),
    ...ifDefined(webExecution?.args, (option) => ({ args: option })),
    ...ifDefined(webDeviceOpts.viewport, (defined) => ({ viewport: defined })),
    ...ifDefined(webDeviceOpts.deviceScaleFactor, (defined) => ({ deviceScaleFactor: defined })),
    ...ifDefined(webDeviceOpts.mobile, (option) => ({ mobile: option })),
    ...ifDefined(webDeviceOpts.isMobile, (option) => ({ isMobile: option })),
    ...ifDefined(webDeviceOpts.hasTouch, (option) => ({ hasTouch: option })),
    ...ifDefined(webDeviceOpts.httpCredentials, (option) => ({ httpCredentials: option })),
    ...ifDefined(webDeviceOpts.userAgent, (option) => ({ userAgent: option })),
    ...ifDefined(webExecution?.locale ?? config.defaults?.locale, (option) => ({ locale: option })),
    ...ifDefined(webExecution?.timezoneId, (option) => ({ timezoneId: option })),
    ...ifDefined(webExecution?.colorScheme, (option) => ({ colorScheme: option })),
    ...ifDefined(webExecution?.reducedMotion, (option) => ({ reducedMotion: option })),
    baseUrl,
    ...ifDefined(webExecution?.storageState, (option) => ({ storageState: option })),
    ...ifDefined(webExecution?.verboseLogging, (option) => ({ verboseLogging: option })),
    recordHar: wantsHar(config),
    ...ifDefined(webExecution?.waitUntil, (defined) => ({ waitUntil: defined })),
    navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    ...ifDefined(
      webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
      (defined) => ({ instantAnimations: defined }),
    ),
    profiling: Boolean(config.profiling?.enabled || webExecution?.profiling),
    ...ifDefined(webExecution?.blockResources, (option) => ({ blockResources: option })),
    ...ifDefined(webExecution?.freshContextPerFlow, (option) => ({ freshContextPerFlow: option })),
    ...ifDefined(webExecution?.contextIsolation, (defined) => ({ contextIsolation: defined })),
    ...ifDefined(webExecution?.hydratedResetScript, (defined) => ({
      hydratedResetScript: defined,
    })),
    ...ifDefined(webExecution?.virtualAuthenticator, (option) => ({
      virtualAuthenticator: option,
    })),
    ...ifDefined(webExecution?.readyExpression, (option) => ({ readyExpression: option })),
    ...ifDefined(webExecution?.warmBrowserScope, (option) => ({ warmBrowserScope: option })),
  };
}

/** Launch options for a fresh Direct CDP browser from the config (no warm daemon reuse). */
function freshCdpLaunchOptions(config: ProvConfig) {
  return buildCdpLaunchOptions(config, { warmBrowser: false });
}

/**
 * Wrap a Direct CDP driver so a lost browser is replaced by a new one before the next flow.
 * `makeDriver` builds the same driver against another browser's CDP URL.
 */
function recoverLostBrowser(
  config: ProvConfig,
  driver: RawDriverService,
  makeDriver: (cdpUrl: string, mux?: CdpWebSocketMultiplexer) => Promise<RawDriverService>,
) {
  return withBrowserRecovery(driver, async () => {
    const handle = await launchWebCdpBrowser(config, freshCdpLaunchOptions(config));
    try {
      const next = await makeDriver(handle.browserWsUrl, handle.pipeMux);
      return {
        driver: next,
        close: async () => {
          await runEffectPromise(next.killApp("")).catch(() => {});
          await handle.close();
        },
      };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  });
}

async function buildWebCdpDriver(
  config: ProvConfig,
  engine: "cdp" | "lightpanda",
  webUrl: string,
  prelaunched?: PrelaunchedWebBrowser,
): Promise<{
  rawDriver: RawDriverService;
  launchedDirectCdp?: DirectCdpBrowserHandle;
  recoveryClose?: () => Promise<void>;
}> {
  const webExecution = config.execution?.web;
  let targetCdpUrl = webExecution?.cdpUrl;
  let launchedDirectCdp: DirectCdpBrowserHandle | undefined;
  if (!targetCdpUrl && engine === "cdp") {
    launchedDirectCdp = prelaunched?.cdpBrowserPromise
      ? await prelaunched.cdpBrowserPromise
      : await launchWebCdpBrowser(
          config,
          buildCdpLaunchOptions(config, {
            warmBrowser: resolveCdpWarmBrowser(config),
            ...ifDefined(resolveSingleWarmScope(webExecution), (value) => ({
              warmBrowserScope: value,
            })),
            includeDaemonStateFile: true,
          }),
        );
    targetCdpUrl = launchedDirectCdp.browserWsUrl;
  }
  const webDeviceOpts = resolveWebDeviceOptions(webExecution);
  const emulation = buildCdpEmulation(config, webDeviceOpts);
  const makeCdpDriver = (cdpUrl: string, mux?: CdpWebSocketMultiplexer) =>
    createConfiguredCdpDriver(config, {
      cdpUrl,
      baseUrl: webUrl,
      mux,
      engineLabel: engine,
      useBrowserContexts: engine === "cdp",
      webDeviceOpts,
      emulation,
    });
  const initialDriver = await makeCdpDriver(
    targetCdpUrl ?? "http://127.0.0.1:9222",
    launchedDirectCdp?.pipeMux,
  );
  // A browser spana launched can be relaunched when its connection is lost; a user's cdpUrl can't.
  if (!launchedDirectCdp) {
    return { rawDriver: initialDriver };
  }
  const recovery = recoverLostBrowser(config, initialDriver, makeCdpDriver);
  return { rawDriver: recovery.driver, launchedDirectCdp, recoveryClose: recovery.close };
}

async function buildWebBidiDriver(config: ProvConfig, webUrl: string): Promise<RawDriverService> {
  const webExecution = config.execution?.web;
  const webDeviceOpts = resolveWebDeviceOptions(webExecution);
  const { createBidiBrowserDriver } = await import("../drivers/bidi-browser.js");
  return runEffectPromise(
    createBidiBrowserDriver({
      ...ifDefined(webExecution?.wsEndpoint, (defined) => ({ wsEndpoint: defined })),
      ...ifDefined(webExecution?.executablePath, (defined) => ({ executablePath: defined })),
      headless: webExecution?.headless ?? true,
      ...ifDefined(
        webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled,
        (defined) => ({ warmBrowser: defined }),
      ),
      ...ifDefined(webExecution?.warmBrowserScope, (defined) => ({ warmBrowserScope: defined })),
      ...ifDefined(webExecution?.args, (defined) => ({ args: defined })),
      ...ifDefined(webExecution?.launchTimeout, (launchTimeout) => ({ launchTimeout })),
      evaluateTimeout: webExecution?.evaluateTimeout,
      navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      baseUrl: webUrl,
      ...ifDefined(webDeviceOpts.viewport, (defined) => ({ viewport: defined })),
      ...ifDefined(webDeviceOpts.deviceScaleFactor, (defined) => ({ deviceScaleFactor: defined })),
      ...ifDefined(webExecution?.waitUntil, (defined) => ({ waitUntil: defined })),
      ...ifDefined(webExecution?.contextIsolation, (defined) => ({ contextIsolation: defined })),
      ...ifDefined(webExecution?.hydratedResetScript, (defined) => ({
        hydratedResetScript: defined,
      })),
      ...ifDefined(
        webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
        (defined) => ({ instantAnimations: defined }),
      ),
      ...ifDefined(webExecution?.locale ?? config.defaults?.locale, (defined) => ({
        locale: defined,
      })),
    }),
  );
}

async function buildWebPlaywrightDriver(
  config: ProvConfig,
  webUrl: string,
  prelaunchedBrowser: Browser | undefined,
): Promise<RawDriverService> {
  const webExecution = config.execution?.web;
  const { makePlaywrightDriver } = await import("../drivers/playwright.js");
  const webDeviceOpts = resolveWebDeviceOptions(webExecution);
  const warmBrowser = prelaunchedBrowser
    ? false
    : (webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled ?? false);
  return runEffectPromise(
    makePlaywrightDriver({
      ...buildPlaywrightDriverBaseOptions(config, webDeviceOpts, webUrl),
      sharedBrowser: prelaunchedBrowser,
      cdpEndpoint: prelaunchedBrowser ? undefined : webExecution?.cdpUrl,
      wsEndpoint: prelaunchedBrowser ? undefined : webExecution?.wsEndpoint,
      warmBrowser,
    }),
  );
}

async function buildWebSafariDriver(
  config: ProvConfig,
  webUrl: string,
): Promise<{
  rawDriver: RawDriverService;
  closeSafari: () => Promise<void>;
}> {
  const webExecution = config.execution?.web;
  const webDeviceOpts = resolveWebDeviceOptions(webExecution);
  const { createSafariWebDriver } = await import("../drivers/safari-webdriver.js");
  const driver = await runEffectPromise(
    createSafariWebDriver({
      baseUrl: webUrl,
      ...ifDefined(webExecution?.executablePath, (defined) => ({ executablePath: defined })),
      ...ifDefined(webExecution?.contextIsolation, (defined) => ({ contextIsolation: defined })),
      ...ifDefined(webExecution?.hydratedResetScript, (defined) => ({
        hydratedResetScript: defined,
      })),
      ...ifDefined(webDeviceOpts.viewport, (defined) => ({ viewport: defined })),
      ...ifDefined(webExecution?.launchTimeout, (defined) => ({ launchTimeout: defined })),
      ...ifDefined(webExecution?.evaluateTimeout, (defined) => ({ evaluateTimeout: defined })),
      navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    }),
  );
  return { rawDriver: driver, closeSafari: () => driver.close() };
}

export async function buildWebRuntime(
  config: ProvConfig,
  prelaunched?: PrelaunchedWebBrowser,
): Promise<RuntimeResult> {
  const workerOffset = getWorkerOffset();
  const webUrl = resolveWebAppUrl(config.apps?.web?.url, workerOffset, workerOffset);
  const webExecution = config.execution?.web;
  const bridge = await maybeStartBridge(config.apps?.web?.bridge, config.execution?.bridge);

  // Check if a custom DriverAdapter was registered for ("web", engine) (modular adapter pattern)
  const requestedEngine = webExecution?.engine;
  const customAdapter = resolveDriverAdapter("web", requestedEngine);
  if (customAdapter) {
    return buildCustomAdapterRuntime({
      customAdapter,
      platform: "web",
      engine: requestedEngine,
      appId: webUrl,
      config,
      bridge,
      resolvePath: (p) => p,
      defaultParse: parseWebHierarchy,
    });
  }

  const prelaunchedBrowser =
    prelaunched && !prelaunched.cdpBrowserPromise ? await prelaunched.browserPromise : undefined;
  const engine = resolveWebEngine(config);
  let resolved: {
    rawDriver: RawDriverService;
    launchedDirectCdp?: DirectCdpBrowserHandle;
    recoveryClose?: () => Promise<void>;
    closeSafari?: () => Promise<void>;
  };
  if (engine === "safaridriver") {
    resolved = await buildWebSafariDriver(config, webUrl);
  } else if (engine === "cdp" || engine === "lightpanda") {
    resolved = await buildWebCdpDriver(config, engine, webUrl, prelaunched);
  } else if (engine === "bidi") {
    resolved = { rawDriver: await buildWebBidiDriver(config, webUrl) };
  } else {
    resolved = { rawDriver: await buildWebPlaywrightDriver(config, webUrl, prelaunchedBrowser) };
  }

  const driver = bridge ? { ...resolved.rawDriver, domChannel: bridge } : resolved.rawDriver;
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);

  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () =>
          resolved.closeSafari ? resolved.closeSafari() : runEffectPromise(driver.killApp("")),
        () =>
          prelaunchedBrowser && prelaunched?.ownsBrowser
            ? prelaunchedBrowser.close()
            : Promise.resolve(),
        () => (resolved.launchedDirectCdp ? resolved.launchedDirectCdp.close() : Promise.resolve()),
        () => resolved.recoveryClose?.() ?? Promise.resolve(),
        () => disconnectBridgeSafe(bridge),
      ),
      metadata: {
        platform: "web",
        mode: "local",
      },
    },
    engineConfig: buildEngineConfig(webUrl, "web", parseWebHierarchy, config, {
      width: deviceInfo.screenWidth,
      height: deviceInfo.screenHeight,
    }),
  };
}

export function getWebLaunchGroupKey(config: ProvConfig): string {
  const web = config.execution?.web;
  const engine = resolveWebEngine(config);
  return JSON.stringify({
    // Raw engine, so obscura and blood-browser never share a Chromium launch group.
    engine: web?.engine === "obscura" || web?.engine === "blood-browser" ? web.engine : engine,
    browser: web?.browser ?? "chromium",
    executablePath: orNull(web?.executablePath),
    caCertPath: orNull(web?.caCertPath),
    channel: orNull(web?.channel),
    chromiumBinary: orNull(web?.chromiumBinary),
    headless: web?.headless ?? true,
    chromiumSandbox: orNull(web?.chromiumSandbox),
    gpu: orNull(web?.gpu),
    webgpu: orNull(web?.webgpu),
    extensions: orNull(web?.extensions),
    args: orNull(web?.args),
    cdpPipe: web?.cdpPipe ?? false,
    cdpUrl: orNull(web?.cdpUrl),
    wsEndpoint: orNull(web?.wsEndpoint),
    warmBrowser: resolveCdpWarmBrowser(config),
    warmBrowserScope: orNull(web?.warmBrowserScope),
    maxContextsPerBrowser: orNull(web?.maxContextsPerBrowser),
  });
}

export function getWebDriverReuseKey(config: ProvConfig, workerIndex: number): string {
  const web = config.execution?.web;
  const deviceOpts = resolveWebDeviceOptions(web);
  return JSON.stringify({
    launch: getWebLaunchGroupKey(config),
    baseUrl: resolveWebAppUrl(config.apps?.web?.url, workerIndex, workerIndex),
    viewport: orNull(deviceOpts.viewport),
    deviceScaleFactor: orNull(deviceOpts.deviceScaleFactor),
    mobile: orNull(deviceOpts.mobile),
    isMobile: orNull(deviceOpts.isMobile),
    hasTouch: orNull(deviceOpts.hasTouch),
    userAgent: orNull(deviceOpts.userAgent),
    httpCredentials: orNull(deviceOpts.httpCredentials),
    locale: orNull(coalesce(web?.locale, config.defaults?.locale)),
    colorScheme: orNull(web?.colorScheme),
    reducedMotion: orNull(web?.reducedMotion),
    timezoneId: orNull(web?.timezoneId),
    storageState: orNull(web?.storageState),
    virtualAuthenticator: orNull(web?.virtualAuthenticator),
    instantAnimations: orNull(coalesce(web?.instantAnimations, config.defaults?.disableAnimations)),
    blockResources: orNull(web?.blockResources),
    waitUntil: orNull(web?.waitUntil),
    freshContextPerFlow: orNull(web?.freshContextPerFlow),
    contextIsolation: orNull(web?.contextIsolation),
    hydratedResetScript: orNull(web?.hydratedResetScript),
    evaluateTimeout: orNull(web?.evaluateTimeout),
    navigationTimeout: web?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    readyExpression: orNull(web?.readyExpression),
    channel: orNull(web?.channel),
    recordHar: cdpHar(config),
  });
}

export interface SharedWebWavePool {
  acquireRuntime(slotIdx: number, config: ProvConfig, workerIndex: number): Promise<RuntimeResult>;
  closeAll(): Promise<void>;
}

interface CdpBucket {
  cdpUrl: string;
  handle?: DirectCdpBrowserHandle;
  mux?: CdpWebSocketMultiplexer;
}

interface CdpPoolBucket extends CdpBucket {
  remaining: number;
}

function isWebSocketUrl(url: string): boolean {
  return url.startsWith("ws://") || url.startsWith("wss://");
}

function attachBucketMultiplexers<T extends CdpBucket>(
  buckets: T[],
  shouldAttach: (b: T) => boolean,
): void {
  for (const bucket of buckets) {
    if (bucket.handle?.pipeMux) bucket.mux = bucket.handle.pipeMux;
    else if (shouldAttach(bucket) && isWebSocketUrl(bucket.cdpUrl)) {
      bucket.mux = new CdpWebSocketMultiplexer(bucket.cdpUrl);
    }
  }
}

async function createSharedCdpGroup(
  config: ProvConfig,
  maxWorkers: number,
): Promise<{ buckets: CdpBucket[] }> {
  const webExecution = config.execution?.web;
  const externalCdpUrl = webExecution?.cdpUrl;
  const buckets: CdpBucket[] = [];

  if (externalCdpUrl) {
    buckets.push({ cdpUrl: externalCdpUrl });
  } else {
    const maxPerBrowser = resolveMaxContextsPerBrowser(
      webExecution?.maxContextsPerBrowser,
      isBloodBrowser(config) ? "blood-browser" : isObscura(config) ? "obscura" : "cdp",
      config.execution?.web?.contextIsolation,
    );
    const browserCount = browserCountFor(maxWorkers, maxPerBrowser);
    const useWarm = resolveCdpWarmBrowser(config);
    const baseScope = webExecution?.warmBrowserScope ?? "wave-pool";
    const launched = await Promise.all(
      Array.from({ length: browserCount }, (_v, bIdx) =>
        launchWebCdpBrowser(
          config,
          buildCdpLaunchOptions(config, {
            warmBrowser: useWarm,
            warmBrowserScope: `${baseScope}-w${bIdx}`,
            includeDaemonStateFile: true,
          }),
        ),
      ),
    );
    for (const h of launched) {
      buckets.push({ cdpUrl: h.browserWsUrl, handle: h });
    }
  }

  attachBucketMultiplexers(buckets, () => maxWorkers > 1);
  return { buckets };
}

async function createRecoveredBucketDriver(
  config: ProvConfig,
  bucket: CdpBucket,
  workerWebUrl: string,
  webDeviceOpts: WebDeviceOptions,
  emulation: ReturnType<typeof buildCdpEmulation>,
): Promise<{ driver: RawDriverService; recoveryClose?: () => Promise<void> }> {
  const makeCdpDriver = (cdpUrl: string, mux?: CdpWebSocketMultiplexer) =>
    createConfiguredCdpDriver(config, {
      cdpUrl,
      baseUrl: workerWebUrl,
      engineLabel: "cdp",
      useBrowserContexts: true,
      useInjectedRuntime: true,
      mux,
      webDeviceOpts,
      emulation,
    });
  // Spana-launched buckets get a new browser of their own if theirs is lost mid-run.
  if (!bucket.handle) {
    return { driver: await makeCdpDriver(bucket.cdpUrl, bucket.mux) };
  }
  const recovery = recoverLostBrowser(
    config,
    await makeCdpDriver(bucket.cdpUrl, bucket.mux),
    makeCdpDriver,
  );
  return { driver: recovery.driver, recoveryClose: recovery.close };
}

/**
 * Shared browser-process pool across all web projects in the same dependency wave.
 * Projects sharing the same Chromium launch configuration share warm browser processes
 * and multiplexed CDP WebSockets, while individual worker slots dynamically switch
 * BrowserContext drivers when moving between projects with different viewports/emulation.
 */
export function createSharedWebWavePool(maxWorkers: number): SharedWebWavePool {
  const cdpGroups = new Map<string, Promise<{ buckets: CdpBucket[] }>>();

  const getOrCreateCdpGroup = (config: ProvConfig): Promise<{ buckets: CdpBucket[] }> => {
    const launchKey = getWebLaunchGroupKey(config);
    const existing = cdpGroups.get(launchKey);
    if (existing) return existing;

    const creation = createSharedCdpGroup(config, maxWorkers);
    creation.catch(() => {
      cdpGroups.delete(launchKey);
    });
    cdpGroups.set(launchKey, creation);
    return creation;
  };

  return {
    async acquireRuntime(
      slotIdx: number,
      config: ProvConfig,
      workerIndex: number,
    ): Promise<RuntimeResult> {
      if (resolveWebEngine(config) !== "cdp") {
        return buildWebRuntime(config);
      }

      const group = await getOrCreateCdpGroup(config);
      const bucket = group.buckets[slotIdx % group.buckets.length];
      if (!bucket) throw new Error("No direct CDP browser bucket available");

      const webDeviceOpts = resolveWebDeviceOptions(config.execution?.web);
      const emulation = buildCdpEmulation(config, webDeviceOpts);
      const workerWebUrl = resolveWebAppUrl(config.apps?.web?.url, workerIndex, workerIndex);
      const { driver, recoveryClose } = await createRecoveredBucketDriver(
        config,
        bucket,
        workerWebUrl,
        webDeviceOpts,
        emulation,
      );
      const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
      return {
        runtime: {
          driver,
          cleanup: cleanupOnce(async () => {
            await runEffectPromise(driver.killApp(""));
            await recoveryClose?.();
          }),
          metadata: {
            platform: "web",
            mode: "local",
            deviceId: `cdp-wave-slot-${slotIdx + 1}`,
          },
        },
        engineConfig: buildEngineConfig(workerWebUrl, "web", parseWebHierarchy, config, {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        }),
      } satisfies RuntimeResult;
    },

    async closeAll(): Promise<void> {
      const groups = await Promise.all(
        Array.from(cdpGroups.values()).map((p) => p.catch(() => null)),
      );
      cdpGroups.clear();
      await Promise.all(
        groups.flatMap((g) =>
          (g?.buckets ?? []).map((b) =>
            b.handle ? b.handle.close().catch(() => {}) : Promise.resolve(),
          ),
        ),
      );
    },
  };
}

function assignBucketCounts(buckets: Array<{ remaining: number }>, workerCount: number): void {
  for (let i = 0; i < workerCount; i++) {
    const target = buckets[i % buckets.length];
    if (target) target.remaining += 1;
  }
}

async function launchCdpPoolBuckets(
  config: ProvConfig,
  workerCount: number,
  maxPerBrowser: number,
  prelaunched?: PrelaunchedWebBrowser,
): Promise<CdpPoolBucket[]> {
  const webExecution = config.execution?.web;
  const externalPoolCdpUrl = webExecution?.cdpUrl;
  if (externalPoolCdpUrl) {
    const buckets: CdpPoolBucket[] = [{ cdpUrl: externalPoolCdpUrl, remaining: workerCount }];
    attachBucketMultiplexers(buckets, (b) => b.remaining > 1);
    return buckets;
  }

  const browserCount = Math.ceil(workerCount / maxPerBrowser);
  const useWarm =
    !isObscura(config) &&
    (webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled ?? false);
  const baseScope = webExecution?.warmBrowserScope ?? "pool";
  const launched = await Promise.all(
    Array.from({ length: browserCount }, (_v, bIdx) =>
      bIdx === 0 && prelaunched?.cdpBrowserPromise
        ? prelaunched.cdpBrowserPromise
        : launchWebCdpBrowser(
            config,
            buildCdpLaunchOptions(config, {
              warmBrowser: useWarm,
              warmBrowserScope: `${baseScope}-w${bIdx}`,
              includeDaemonStateFile: true,
            }),
          ),
    ),
  );
  const handles: CdpPoolBucket[] = launched.map((h) => ({
    cdpUrl: h.browserWsUrl,
    handle: h,
    remaining: 0,
  }));
  assignBucketCounts(handles, workerCount);
  attachBucketMultiplexers(handles, (b) => b.remaining > 1);
  return handles;
}

async function buildCdpWebRuntimePool(
  config: ProvConfig,
  workerCount: number,
  workerOffset: number,
  maxPerBrowser: number,
  prelaunched?: PrelaunchedWebBrowser,
): Promise<RuntimeResult[]> {
  const handles = await launchCdpPoolBuckets(config, workerCount, maxPerBrowser, prelaunched);
  const poolWebDeviceOpts = resolveWebDeviceOptions(config.execution?.web);
  const poolEmulation = buildCdpEmulation(config, poolWebDeviceOpts);

  return Promise.all(
    Array.from({ length: workerCount }, async (_v, i) => {
      const bucket = handles[i % handles.length];
      if (!bucket) throw new Error("No direct CDP pool bucket available");
      const workerWebUrl = resolveWebAppUrl(
        config.apps?.web?.url,
        workerOffset + i,
        workerOffset + i,
      );
      const { driver, recoveryClose } = await createRecoveredBucketDriver(
        config,
        bucket,
        workerWebUrl,
        poolWebDeviceOpts,
        poolEmulation,
      );
      const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
      return {
        runtime: {
          driver,
          cleanup: cleanupOnce(async () => {
            await runEffectPromise(driver.killApp(""));
            await recoveryClose?.();
            bucket.remaining -= 1;
            if (bucket.remaining <= 0 && bucket.handle) {
              await bucket.handle.close();
            }
          }),
          metadata: {
            platform: "web",
            mode: "local",
            deviceId: `cdp-context-${i + 1}`,
          },
        },
        engineConfig: buildEngineConfig(workerWebUrl, "web", parseWebHierarchy, config, {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        }),
      } satisfies RuntimeResult;
    }),
  );
}

interface PlaywrightPoolBucket {
  browser: Browser;
  owns: boolean;
  remaining: number;
}

async function launchPlaywrightPoolBrowser(
  idx: number,
  webExecution: WebExecutionConfig | undefined,
  useWarm: boolean,
  prelaunched?: PrelaunchedWebBrowser,
): Promise<PlaywrightPoolBucket> {
  if (idx === 0 && prelaunched) {
    const browser = await prelaunched.browserPromise;
    if (browser) return { browser, owns: prelaunched.ownsBrowser, remaining: 0 };
  }
  const playwright = await import("../drivers/playwright.js");
  if (webExecution?.wsEndpoint) {
    const browser = await playwright.connectPlaywrightOverWS(
      webExecution.wsEndpoint,
      webExecution.browser,
    );
    return { browser, owns: false, remaining: 0 };
  }
  if (webExecution?.cdpUrl) {
    const browser = await playwright.connectPlaywrightOverCDP(webExecution.cdpUrl);
    return { browser, owns: false, remaining: 0 };
  }
  const headless = webExecution?.headless ?? true;
  if (idx === 0 && useWarm) {
    const warm = await playwright.ensureWarmBrowserDaemon({
      headless,
      ...ifDefined(webExecution?.executablePath, (defined) => ({ executablePath: defined })),
      ...ifDefined(webExecution?.chromiumBinary, (defined) => ({ chromiumBinary: defined })),
      ...ifDefined(webExecution?.warmBrowserScope, (defined) => ({ warmBrowserScope: defined })),
    });
    return { browser: warm.browser, owns: false, remaining: 0 };
  }
  const browser = await playwright.launchPlaywrightBrowser({
    ...ifDefined(webExecution?.browser, (defined) => ({ browser: defined })),
    headless,
    ...ifDefined(webExecution?.executablePath, (defined) => ({ executablePath: defined })),
    ...ifDefined(webExecution?.chromiumBinary, (defined) => ({ chromiumBinary: defined })),
    ...ifDefined(webExecution?.channel, (defined) => ({ channel: defined })),
    ...ifDefined(webExecution?.args, (defined) => ({ args: defined })),
  });
  return { browser, owns: true, remaining: 0 };
}

async function createPlaywrightPoolWorkerRuntime(
  config: ProvConfig,
  bucket: PlaywrightPoolBucket,
  poolPwDeviceOpts: WebDeviceOptions,
  workerIndex: number,
  displayIndex: number,
): Promise<RuntimeResult> {
  const workerWebUrl = resolveWebAppUrl(config.apps?.web?.url, workerIndex, workerIndex);
  const { makePlaywrightDriver } = await import("../drivers/playwright.js");
  const driver = await runEffectPromise(
    makePlaywrightDriver({
      ...buildPlaywrightDriverBaseOptions(config, poolPwDeviceOpts, workerWebUrl),
      sharedBrowser: bucket.browser,
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);

  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(async () => {
        await runEffectPromise(driver.killApp(""));
        bucket.remaining -= 1;
        if (bucket.remaining <= 0 && bucket.owns) {
          await bucket.browser.close();
        }
      }),
      metadata: {
        platform: "web",
        mode: "local",
        deviceId: `playwright-context-${displayIndex}`,
      },
    },
    engineConfig: buildEngineConfig(workerWebUrl, "web", parseWebHierarchy, config, {
      width: deviceInfo.screenWidth,
      height: deviceInfo.screenHeight,
    }),
  };
}

async function buildPlaywrightWebRuntimePool(
  config: ProvConfig,
  workerCount: number,
  workerOffset: number,
  maxPerBrowser: number,
  prelaunched?: PrelaunchedWebBrowser,
): Promise<RuntimeResult[]> {
  const webExecution = config.execution?.web;
  const useWarm = resolvePlaywrightWarmBrowser(config);
  const singleExternalEndpoint = Boolean(webExecution?.cdpUrl || webExecution?.wsEndpoint);
  const browserCount = singleExternalEndpoint ? 1 : Math.ceil(workerCount / maxPerBrowser);

  const browserBuckets = await Promise.all(
    Array.from({ length: browserCount }, (_v, idx) =>
      launchPlaywrightPoolBrowser(idx, webExecution, useWarm, prelaunched),
    ),
  );
  assignBucketCounts(browserBuckets, workerCount);

  const poolPwDeviceOpts = resolveWebDeviceOptions(webExecution);
  return Promise.all(
    Array.from({ length: workerCount }, (_v, i) => {
      const bucket = browserBuckets[i % browserBuckets.length];
      if (!bucket) throw new Error("No Playwright browser bucket available");
      return createPlaywrightPoolWorkerRuntime(
        config,
        bucket,
        poolPwDeviceOpts,
        workerOffset + i,
        i + 1,
      );
    }),
  );
}

/**
 * Create `workerCount` isolated web runtimes sharded across
 * `Math.ceil(workerCount / maxContextsPerBrowser)` browser processes
 * (default: 16 multiplexed contexts per browser on Direct CDP, 2 on Playwright —
 * minimizing browser launch overhead while multiplexing N workers over 1 WebSocket per browser).
 * Supports both direct CDP (`engine: "cdp"`, zero Playwright pipe) and Playwright.
 */
export async function buildWebRuntimePool(
  config: ProvConfig,
  workerCount: number,
  prelaunched?: PrelaunchedWebBrowser,
): Promise<RuntimeResult[]> {
  const engine = resolveWebEngine(config);
  if (
    workerCount <= 1 ||
    engine === "lightpanda" ||
    engine === "bidi" ||
    engine === "safaridriver"
  ) {
    return [await buildWebRuntime(config, prelaunched)];
  }

  const workerOffset = getWorkerOffset();
  const maxPerBrowser = resolveMaxContextsPerBrowser(
    config.execution?.web?.maxContextsPerBrowser,
    isBloodBrowser(config) ? "blood-browser" : isObscura(config) ? "obscura" : engine,
    config.execution?.web?.contextIsolation,
  );

  // Direct CDP multi-browser worker pool (zero Playwright Node client↔server pipe,
  // multiplexing all workers in a browser bucket over ONE shared WebSocket!)
  if (engine === "cdp") {
    return buildCdpWebRuntimePool(config, workerCount, workerOffset, maxPerBrowser, prelaunched);
  }
  return buildPlaywrightWebRuntimePool(
    config,
    workerCount,
    workerOffset,
    maxPerBrowser,
    prelaunched,
  );
}

export async function buildElectronRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult> {
  const electronCfg = config.apps?.electron ?? {};
  const bridge = await maybeStartBridge(electronCfg.bridge, config.execution?.bridge);
  const appId = electronCfg.url ?? electronCfg.entry ?? "electron";

  const customAdapter = resolveDriverAdapter("electron");
  if (customAdapter) {
    return buildCustomAdapterRuntime({
      customAdapter,
      platform: "electron",
      appId,
      config,
      bridge,
      resolvePath: resolveFromConfig,
      defaultParse: parseWebHierarchy,
    });
  }

  // Direct CDP by default (no playwright-core); engine: "playwright" keeps _electron.launch.
  const makeDriver =
    electronCfg.engine === "playwright"
      ? (await import("../drivers/electron.js")).makeElectronDriver
      : (await import("../drivers/electron-cdp.js")).makeElectronCdpDriver;
  const driver = await runEffectPromise(
    makeDriver({
      entry: resolveOptionalPath(electronCfg.entry, resolveFromConfig),
      executablePath: resolveOptionalPath(electronCfg.executablePath, resolveFromConfig),
      args: electronCfg.args,
      cwd: resolveOptionalPath(electronCfg.cwd, resolveFromConfig),
      env: buildBridgeEnv(electronCfg.env, bridge),
      cdpUrl: electronCfg.cdpUrl,
      cdpPort: electronCfg.cdpPort,
      url: electronCfg.url,
      domChannel: bridge,
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);

  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(bridge),
      ),
      metadata: {
        platform: "electron",
        mode: "local",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(appId, "electron", parseWebHierarchy, config, {
      width: deviceInfo.screenWidth,
      height: deviceInfo.screenHeight,
    }),
  };
}

export async function buildElectrobunRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult> {
  const electrobunCfg = config.apps?.electrobun ?? {};
  const bridge = await maybeStartBridge(electrobunCfg.bridge, config.execution?.bridge);
  const appId = electrobunCfg.url ?? electrobunCfg.executablePath ?? "electrobun";

  const customAdapter = resolveDriverAdapter("electrobun");
  if (customAdapter) {
    return buildCustomAdapterRuntime({
      customAdapter,
      platform: "electrobun",
      appId,
      config,
      bridge,
      resolvePath: resolveFromConfig,
      defaultParse: parseWebHierarchy,
    });
  }

  const { makeElectrobunDriver } = await import("../drivers/electrobun.js");
  const driver = await runEffectPromise(
    makeElectrobunDriver({
      ...ifDefined(
        resolveOptionalPath(electrobunCfg.executablePath, resolveFromConfig),
        (value) => ({ executablePath: value }),
      ),
      ...ifDefined(resolveOptionalPath(electrobunCfg.appDir, resolveFromConfig), (value) => ({
        appDir: value,
      })),
      ...ifDefined(electrobunCfg.args, (value) => ({ args: value })),
      ...ifDefined(resolveOptionalPath(electrobunCfg.cwd, resolveFromConfig), (value) => ({
        cwd: value,
      })),
      env: buildBridgeEnv(electrobunCfg.env, bridge),
      ...ifDefined(electrobunCfg.renderer, (value) => ({ renderer: value })),
      ...ifDefined(electrobunCfg.cdpUrl, (value) => ({ cdpUrl: value })),
      ...ifDefined(electrobunCfg.cdpPort, (value) => ({ cdpPort: value })),
      ...ifDefined(electrobunCfg.webkitInspectorPort, (value) => ({ webkitInspectorPort: value })),
      ...ifDefined(electrobunCfg.url, (value) => ({ url: value })),
      domChannel: bridge,
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);

  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(bridge),
      ),
      metadata: {
        platform: "electrobun",
        mode: "local",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(appId, "electrobun", parseWebHierarchy, config, {
      width: deviceInfo.screenWidth,
      height: deviceInfo.screenHeight,
    }),
  };
}

export async function buildLocalMacOSRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const macCfg = config.apps?.macos ?? {};
  const appId = macCfg.bundleId ?? macCfg.appName ?? macCfg.appPath ?? "macos";
  if (macCfg.engine === "o-negative") {
    return buildONegativeRuntime(
      config,
      "macos",
      macCfg.appPath,
      appId,
      macCfg.oNegative,
      resolveFromConfig,
    );
  }
  const bridge = await maybeStartBridge(macCfg.bridge, config.execution?.bridge);
  const { createMacOSDriver, parseMacOSAXTree } = await import("../drivers/macos/index.js");
  const driver = await runEffectPromise(
    createMacOSDriver({
      ...ifDefined(macCfg.bundleId, (defined) => ({ bundleId: defined })),
      ...ifDefined(macCfg.appName, (defined) => ({ appName: defined })),
      ...ifDefined(resolveOptionalPath(macCfg.appPath, resolveFromConfig), (defined) => ({
        appPath: defined,
      })),
      ...ifDefined(macCfg.engine, (defined) => ({ engine: defined })),
      // A bare name is looked up on PATH.
      ...ifDefined(
        macCfg.computerUsePath?.includes("/")
          ? resolveFromConfig(macCfg.computerUsePath)
          : macCfg.computerUsePath,
        (defined) => ({ computerUsePath: defined }),
      ),
      ...ifDefined(macCfg.appiumUrl, (defined) => ({ appiumUrl: defined })),
      ...ifDefined(bridge, (defined) => ({ domChannel: defined })),
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(bridge),
      ),
      metadata: {
        platform: "macos",
        mode: "local",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(
      appId,
      "macos",
      parseMacOSAXTree,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
      deviceInfo.driverType,
    ),
  };
}

export async function buildLocalWindowsRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const winCfg = config.apps?.windows ?? {};
  const appId = winCfg.appId ?? winCfg.windowTitle ?? winCfg.appPath ?? "windows";
  const bridge = await maybeStartBridge(winCfg.bridge, config.execution?.bridge);
  const { createWindowsDriver, parseWindowsUIATree } = await import("../drivers/windows/index.js");
  const driver = await runEffectPromise(
    createWindowsDriver({
      ...ifDefined(resolveOptionalPath(winCfg.appPath, resolveFromConfig), (defined) => ({
        appPath: defined,
      })),
      ...ifDefined(winCfg.appId, (defined) => ({ appId: defined })),
      ...ifDefined(winCfg.windowTitle, (defined) => ({ windowTitle: defined })),
      ...ifDefined(winCfg.engine, (defined) => ({ engine: defined })),
      ...ifDefined(winCfg.appiumUrl, (defined) => ({ appiumUrl: defined })),
      ...ifDefined(bridge, (defined) => ({ domChannel: defined })),
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(bridge),
      ),
      metadata: {
        platform: "windows",
        mode: "local",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(
      appId,
      "windows",
      parseWindowsUIATree,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
      deviceInfo.driverType,
    ),
  };
}

export async function buildONegativeRuntime(
  config: ProvConfig,
  platform: "linux" | "macos" | "ios" | "android",
  rawAppPath: string | undefined,
  appId: string,
  opts:
    | {
        remoteHost?: string;
        remotePort?: number;
        remoteToken?: string;
        dataDir?: string;
        idleTimeoutMs?: number;
        reuseRunningApp?: boolean;
        viewport?: { width: number; height: number };
        xvfb?: boolean | "auto";
        warmApp?: boolean;
        warmAppScope?: string;
        headless?: boolean;
        args?: string[];
        cwd?: string;
        env?: Record<string, string>;
      }
    | undefined,
  resolveFromConfig: (p: string) => string,
  androidSerial?: string,
  iosUdid?: string,
): Promise<RuntimeResult> {
  const { createONegativeDriver, parseONegativeTree } =
    await import("../drivers/o-negative/index.js");
  const appPath = resolveOptionalPath(rawAppPath, resolveFromConfig);
  const driver = await runEffectPromise(
    createONegativeDriver({
      platform,
      appPath,
      appId,
      args: opts?.args,
      cwd: opts?.cwd ? resolveFromConfig(opts.cwd) : undefined,
      env: opts?.env,
      remoteHost: opts?.remoteHost,
      remotePort: opts?.remotePort,
      remoteToken: opts?.remoteToken,
      dataDir: opts?.dataDir ? resolveFromConfig(opts.dataDir) : undefined,
      idleTimeoutMs: opts?.idleTimeoutMs,
      reuseRunningApp: opts?.reuseRunningApp,
      viewport: opts?.viewport,
      xvfb: opts?.xvfb,
      warmApp: opts?.warmApp,
      warmAppScope: opts?.warmAppScope,
      headless: opts?.headless,
      androidSerial,
      iosUdid,
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(() => runEffectPromise(driver.killApp(""))),
      metadata: {
        platform,
        mode: "local",
        adapter: "o-negative",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(
      appPath ?? appId,
      platform,
      parseONegativeTree,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
      deviceInfo.driverType,
    ),
  };
}

export async function buildLocalLinuxRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const linuxCfg = config.apps?.linux ?? {};
  const appId = linuxCfg.appPath ?? "linux";
  return buildONegativeRuntime(
    config,
    "linux",
    linuxCfg.appPath,
    appId,
    linuxCfg,
    resolveFromConfig,
  );
}

export async function buildLinuxRuntimePool(
  config: ProvConfig,
  workerCount: number,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult[]> {
  const count = Math.max(1, workerCount);
  const linuxCfg = config.apps?.linux ?? {};
  if (count <= 1 || (linuxCfg.remotePort && linuxCfg.remoteToken && !linuxCfg.appPath)) {
    const single = await buildLocalLinuxRuntime(config, resolveFromConfig);
    return single ? [single] : [];
  }
  const results = await Promise.all(
    Array.from({ length: count }, () => buildLocalLinuxRuntime(config, resolveFromConfig)),
  );
  return results.filter((r): r is RuntimeResult => r !== null);
}

export async function buildLocalWasmRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult> {
  const wasmCfg = config.apps?.wasm ?? {};
  const { createWasmDriverAdapter } = await import("../drivers/wasm.js");
  const adapter = createWasmDriverAdapter({
    ...ifDefined(resolveOptionalPath(wasmCfg.modulePath, resolveFromConfig), (defined) => ({
      modulePath: defined,
    })),
    ...ifDefined(wasmCfg.runtime, (defined) => ({ runtime: defined })),
    ...ifDefined(wasmCfg.args, (defined) => ({ args: defined })),
    ...ifDefined(wasmCfg.env, (defined) => ({ env: defined })),
    ...ifDefined(wasmCfg.preopens, (defined) => ({ preopens: defined })),
    ...ifDefined(wasmCfg.entryExport, (defined) => ({ entryExport: defined })),
    ...ifDefined(wasmCfg.snapshotMemory, (defined) => ({ snapshotMemory: defined })),
  });
  const appId = wasmCfg.modulePath ?? "wasm-module";
  return buildCustomAdapterRuntime({
    customAdapter: adapter,
    platform: "wasm",
    engine: wasmCfg.runtime ?? "wasm",
    appId,
    config,
    bridge: undefined,
    resolvePath: resolveFromConfig,
    defaultParse: () => ({
      id: "wasm-root",
      elementType: "WasmModule",
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      enabled: true,
      visible: true,
      clickable: false,
      children: [],
    }),
    includeDriverType: true,
  });
}

export async function buildWasmRuntimePool(
  config: ProvConfig,
  workerCount: number,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult[]> {
  const count = Math.max(1, workerCount);
  return Promise.all(
    Array.from({ length: count }, () => buildLocalWasmRuntime(config, resolveFromConfig)),
  );
}
