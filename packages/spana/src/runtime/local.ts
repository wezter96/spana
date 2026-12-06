import { createRequire } from "node:module";
import { Effect } from "effect";
import type { Browser } from "playwright-core";
import type { BridgeConfig, ProvConfig, WebExecutionConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import type { EngineConfig } from "../core/engine.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import type { DiscoveredDevice } from "../device/discover.js";
import type { RuntimeResult } from "./types.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "../drivers/cdp-browser.js";
import { CdpWebSocketMultiplexer } from "../channels/cdp-client.js";
import { launchObscura } from "../drivers/obscura.js";
import { resolveChromiumGpuArgs } from "../drivers/wasm-utils.js";
import { browserCountFor, resolveMaxContextsPerBrowser } from "./browser-sharding.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import { updateWarmDaemonSession } from "./daemon-manager.js";
import { allocatePort } from "../core/port-allocator.js";
import { handledByLaterAwait } from "../core/rejections.js";
import type { SpanaBridgeChannel } from "../channels/bridge-server.js";
import { resolveDriverAdapter } from "../drivers/adapter-registry.js";
import { withBrowserRecovery } from "./browser-recovery.js";
import type { RawDriverService } from "../drivers/raw-driver.js";

/** Document loads and history navigations get their own limit, apart from `defaults.waitTimeout`. */
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;

async function safeCleanup(...fns: Array<() => Promise<unknown>>): Promise<void> {
  for (const fn of fns) {
    try {
      await fn();
    } catch {
      /* swallow */
    }
  }
}

async function maybeStartBridge(
  appBridge?: BridgeConfig,
  globalBridge?: BridgeConfig,
): Promise<SpanaBridgeChannel | undefined> {
  const merged = appBridge ?? globalBridge;
  if (!merged) return undefined;
  const enabled = merged.enabled ?? Boolean(merged.port || merged.url);
  if (!enabled) return undefined;

  const { createSpanaBridgeChannel } = await import("../channels/bridge-server.js");
  const channel = createSpanaBridgeChannel({
    host: merged.host ?? "127.0.0.1",
    port: merged.port ?? 9333,
    connectTimeoutMs: merged.connectTimeout ?? 5000,
  });
  await channel.start();
  return channel;
}

export function buildEngineConfig(
  appId: string,
  platform: Platform,
  parseFn: CoordinatorConfig["parse"],
  config: ProvConfig,
  screenSize?: { width: number; height: number },
  driverType?: string,
): EngineConfig {
  return {
    appId,
    platform,
    ...(driverType ? { driverType } : {}),
    coordinatorConfig: {
      parse: parseFn,
      defaults: {
        timeout: config.defaults?.waitTimeout,
        pollInterval: config.defaults?.pollInterval,
        settleTimeout: config.defaults?.settleTimeout,
        initialPollInterval: config.defaults?.initialPollInterval,
        tapMode: config.defaults?.tapMode,
        platform,
        failFastWhenIdle: config.defaults?.failFastWhenIdle,
        idleQuietMs: config.defaults?.idleQuietMs,
        idleStreams: config.defaults?.idleStreams,
        // obscura draws nothing, so its requestAnimationFrame is a plain 17 ms timer (skipping the
        // 1-frame stability wait saves ~20 ms per tap), and both elementFromPoint hit-testing and
        // the post-click moving-target guard are meaningless on a non-rendering engine (saving
        // 70–380 ms per tap on navigation).
        actionStableFrames:
          config.defaults?.actionStableFrames ??
          (isObscura(config) && process.env["SPANA_ACTION_STABLE_FRAMES"] === undefined
            ? 0
            : undefined),
        checkHitTest: isObscura(config) ? false : undefined,
        fillVerifyMs: config.defaults?.fillVerifyMs,
      },
      waitForIdleTimeout: config.defaults?.waitForIdleTimeout,
      typingDelay: config.defaults?.typingDelay,
      hierarchyCacheTtl: config.defaults?.hierarchyCacheTtl,
      screenWidth: screenSize?.width,
      screenHeight: screenSize?.height,
      tapMode: config.defaults?.tapMode,
      platform,
      webEngine: isObscura(config) ? "obscura" : undefined,
    },
    autoLaunch: true,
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

let cachedPlaywrightAvailable: boolean | undefined;

/** Check whether the optional `playwright-core` add-on is installed in the host project. */
export function isPlaywrightCoreAvailable(): boolean {
  if (cachedPlaywrightAvailable !== undefined) return cachedPlaywrightAvailable;
  try {
    const req = createRequire(import.meta.url);
    req.resolve("playwright-core");
    cachedPlaywrightAvailable = true;
  } catch {
    cachedPlaywrightAvailable = false;
  }
  return cachedPlaywrightAvailable;
}

/**
 * Resolve the effective web browser engine.
 * - `"auto"`: automatically selects direct CDP (`"cdp"`, zero Playwright pipe) for Chromium
 *   when no Playwright-only features (`wsEndpoint`, `channel`) are requested,
 *   and falls back seamlessly to `"playwright"` otherwise.
 * - Omitted: selects `"cdp"` automatically when the optional `playwright-core` add-on is not
 *   installed and Chromium is targeted; otherwise uses `"playwright"` for backwards compatibility.
 * - Explicit `"cdp"`, `"playwright"`, or `"lightpanda"` is respected verbatim.
 */
export function resolveWebEngine(config: ProvConfig): "playwright" | "cdp" | "lightpanda" {
  const webExecution = config.execution?.web;
  const requested = webExecution?.engine;
  // obscura is driven over the Direct CDP path; only its launch differs (launchWebCdpBrowser).
  if (requested === "obscura") return "cdp";
  if (requested === "cdp" || requested === "lightpanda" || requested === "playwright") {
    return requested;
  }
  const isChromium = (webExecution?.browser ?? "chromium") === "chromium";
  // artifacts.har works on Direct CDP since 0.26 (Network-event HAR).
  const needsPlaywrightOnly = Boolean(webExecution?.wsEndpoint || webExecution?.channel);
  // Omitted means "auto" since 0.22: Direct CDP for Chromium unless the config needs Playwright.
  // (0.21 kept Playwright whenever playwright-core was installed.)
  return isChromium && !needsPlaywrightOnly ? "cdp" : "playwright";
}

const isObscura = (config: ProvConfig) => config.execution?.web?.engine === "obscura";

/** Launch the browser behind the Direct CDP engine: obscura for `engine: "obscura"`, else Chromium. */
function launchWebCdpBrowser(
  config: ProvConfig,
  options: NonNullable<Parameters<typeof launchDirectCdpBrowser>[0]>,
): Promise<DirectCdpBrowserHandle> {
  return isObscura(config)
    ? launchObscura({
        launchTimeout: options.launchTimeout,
        caCertPath: config.execution?.web?.caCertPath,
      })
    : launchDirectCdpBrowser(options);
}

export interface PrelaunchedWebBrowser {
  browserPromise: Promise<Browser>;
  ownsBrowser: boolean;
  /** Populated when `execution.web.engine === "cdp"` speculatively launches direct Chromium. */
  cdpBrowserPromise?: Promise<DirectCdpBrowserHandle>;
}

/**
 * Whether the Direct CDP engine keeps a warm Chromium across runs. Default: on for local headless
 * runs, off in CI (`CI` set), under test runners (`NODE_ENV=test`) and when headed. A warm browser is stopped after
 * the idle TTL (`SPANA_DAEMON_IDLE_TTL_MS`, default 30 min).
 */
export function resolveCdpWarmBrowser(config: ProvConfig): boolean {
  if (isObscura(config)) return false; // started per run and always stopped by its owner
  const explicit = config.execution?.web?.warmBrowser ?? config.execution?.warmDaemons?.enabled;
  if (explicit !== undefined) return explicit;
  // Headed runs stay cold: a warm window would stay open on screen for the idle TTL.
  if (config.execution?.web?.headless === false) return false;
  return !process.env["CI"] && process.env["NODE_ENV"] !== "test";
}

/**
 * Start launching (or connecting to a warm/CDP) browser immediately
 * so browser boot overlaps with flow discovery and TypeScript imports.
 */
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

export function speculativelyPrelaunchWebBrowser(
  config: ProvConfig,
): PrelaunchedWebBrowser | undefined {
  const webExecution = config.execution?.web;
  const engine = resolveWebEngine(config);
  if (engine === "lightpanda") {
    return undefined;
  }

  if (engine === "cdp") {
    if (webExecution?.cdpUrl) return undefined;
    const useWarm = resolveCdpWarmBrowser(config);
    const cdpBrowserPromise = launchWebCdpBrowser(config, {
      executablePath: webExecution?.executablePath,
      chromiumBinary: webExecution?.chromiumBinary,
      headless: webExecution?.headless ?? true,
      chromiumSandbox: webExecution?.chromiumSandbox,
      gpu: webExecution?.gpu,
      webgpu: webExecution?.webgpu,
      extensions: webExecution?.extensions,
      args: webExecution?.args,
      launchTimeout: webExecution?.launchTimeout,
      warmBrowser: useWarm,
      warmBrowserScope: webExecution?.warmBrowserScope
        ? `${webExecution.warmBrowserScope}-w0`
        : undefined,
      daemonStateFile: config.execution?.warmDaemons?.stateFile,
    });
    cdpBrowserPromise.catch(handledByLaterAwait);
    return {
      browserPromise: Promise.resolve(undefined as unknown as Browser),
      ownsBrowser: !useWarm,
      cdpBrowserPromise,
    };
  }

  const useWarm =
    (webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled ?? false) &&
    (webExecution?.browser ?? "chromium") === "chromium";
  const ownsBrowser = !useWarm && !webExecution?.cdpUrl && !webExecution?.wsEndpoint;
  const browserPromise = import("../drivers/playwright.js").then(
    ({
      connectPlaywrightOverCDP,
      connectPlaywrightOverWS,
      ensureWarmBrowserDaemon,
      launchPlaywrightBrowser,
    }) =>
      webExecution?.wsEndpoint
        ? connectPlaywrightOverWS(webExecution.wsEndpoint, webExecution.browser)
        : webExecution?.cdpUrl
          ? connectPlaywrightOverCDP(webExecution.cdpUrl)
          : useWarm
            ? ensureWarmBrowserDaemon({
                headless: webExecution?.headless ?? true,
                executablePath: webExecution?.executablePath,
                chromiumBinary: webExecution?.chromiumBinary,
                warmBrowserScope: webExecution?.warmBrowserScope,
              }).then((r) => r.browser)
            : launchPlaywrightBrowser({
                browser: webExecution?.browser,
                headless: webExecution?.headless ?? true,
                executablePath: webExecution?.executablePath,
                chromiumBinary: webExecution?.chromiumBinary,
                channel: webExecution?.channel,
                args: [
                  ...(webExecution?.gpu || webExecution?.webgpu
                    ? resolveChromiumGpuArgs({
                        headless: webExecution?.headless ?? true,
                        gpu: webExecution?.gpu,
                        webgpu: webExecution?.webgpu,
                      })
                    : []),
                  ...(webExecution?.args ?? []),
                ],
              }),
  );

  // Prevent unhandled rejection if CLI exits early before awaiting
  browserPromise.catch(handledByLaterAwait);
  return { browserPromise, ownsBrowser };
}

function resolveWebDeviceOptions(webExecution?: WebExecutionConfig) {
  const device = webExecution?.device;
  const vp = webExecution?.viewport ?? device?.viewport;
  const viewport = vp ? { width: vp.width, height: vp.height } : undefined;
  const deviceScaleFactor =
    webExecution?.deviceScaleFactor ??
    webExecution?.viewport?.deviceScaleFactor ??
    device?.deviceScaleFactor ??
    device?.viewport?.deviceScaleFactor;
  const isMobile =
    webExecution?.isMobile ??
    webExecution?.mobile ??
    webExecution?.viewport?.isMobile ??
    webExecution?.viewport?.mobile ??
    device?.isMobile ??
    device?.mobile ??
    device?.viewport?.isMobile ??
    device?.viewport?.mobile;
  const hasTouch =
    webExecution?.hasTouch ??
    webExecution?.viewport?.hasTouch ??
    device?.hasTouch ??
    device?.viewport?.hasTouch;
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

/** Launch options for a fresh Direct CDP browser from the config (no warm daemon reuse). */
function freshCdpLaunchOptions(config: ProvConfig) {
  const webExecution = config.execution?.web;
  return {
    executablePath: webExecution?.executablePath,
    chromiumBinary: webExecution?.chromiumBinary,
    headless: webExecution?.headless ?? true,
    chromiumSandbox: webExecution?.chromiumSandbox,
    gpu: webExecution?.gpu,
    webgpu: webExecution?.webgpu,
    extensions: webExecution?.extensions,
    args: webExecution?.args,
    launchTimeout: webExecution?.launchTimeout,
    warmBrowser: false,
  };
}

/**
 * Wrap a Direct CDP driver so a lost browser is replaced by a new one before the next flow.
 * `makeDriver` builds the same driver against another browser's CDP URL.
 */
function recoverLostBrowser(
  config: ProvConfig,
  driver: RawDriverService,
  makeDriver: (cdpUrl: string) => Promise<RawDriverService>,
) {
  return withBrowserRecovery(driver, async () => {
    const handle = await launchWebCdpBrowser(config, freshCdpLaunchOptions(config));
    try {
      const next = await makeDriver(handle.browserWsUrl);
      return {
        driver: next,
        close: async () => {
          await Effect.runPromise(next.killApp("")).catch(() => {});
          await handle.close();
        },
      };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  });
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
    const handle = await customAdapter.create({
      platform: "web",
      engine: requestedEngine,
      appId: webUrl,
      config,
      domChannel: bridge,
      resolvePath: (p) => p,
    });
    const driver =
      bridge && !handle.driver.domChannel
        ? { ...handle.driver, domChannel: bridge }
        : handle.driver;
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => handle.cleanup(),
            () => bridge?.disconnect() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "web",
          mode: "local",
          adapter: customAdapter.name,
          ...handle.metadata,
        },
      },
      engineConfig: buildEngineConfig(
        webUrl,
        "web",
        handle.parseHierarchy ?? parseWebHierarchy,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
      ),
    };
  }

  const prelaunchedBrowser =
    prelaunched && !prelaunched.cdpBrowserPromise ? await prelaunched.browserPromise : undefined;
  let launchedDirectCdp: DirectCdpBrowserHandle | undefined;

  let rawDriver;
  let recoveryClose: (() => Promise<void>) | undefined;
  const engine = resolveWebEngine(config);
  if (engine === "cdp" || engine === "lightpanda") {
    let targetCdpUrl = webExecution?.cdpUrl;
    const useContexts = engine === "cdp";
    if (!targetCdpUrl && engine === "cdp") {
      launchedDirectCdp = prelaunched?.cdpBrowserPromise
        ? await prelaunched.cdpBrowserPromise
        : await launchWebCdpBrowser(config, {
            executablePath: webExecution?.executablePath,
            chromiumBinary: webExecution?.chromiumBinary,
            headless: webExecution?.headless ?? true,
            chromiumSandbox: webExecution?.chromiumSandbox,
            gpu: webExecution?.gpu,
            webgpu: webExecution?.webgpu,
            extensions: webExecution?.extensions,
            args: webExecution?.args,
            launchTimeout: webExecution?.launchTimeout,
            warmBrowser: resolveCdpWarmBrowser(config),
            warmBrowserScope: webExecution?.warmBrowserScope
              ? `${webExecution.warmBrowserScope}-w0`
              : undefined,
            daemonStateFile: config.execution?.warmDaemons?.stateFile,
          });
      targetCdpUrl = launchedDirectCdp.browserWsUrl;
    }
    const effectiveLocale = webExecution?.locale ?? config.defaults?.locale;
    const webDeviceOpts = resolveWebDeviceOptions(webExecution);
    const cdpEmulation =
      webExecution?.colorScheme ||
      webExecution?.reducedMotion ||
      webExecution?.timezoneId ||
      effectiveLocale ||
      webDeviceOpts.userAgent
        ? {
            colorScheme: webExecution?.colorScheme,
            reducedMotion: webExecution?.reducedMotion,
            timezoneId: webExecution?.timezoneId,
            locale: effectiveLocale,
            userAgent: webDeviceOpts.userAgent,
          }
        : undefined;
    const makeCdpDriver = (cdpUrl: string) =>
      Effect.runPromise(
        makeLightweightCdpDriver({
          cdpUrl,
          baseUrl: webUrl,
          engineLabel: engine,
          recordHar: Boolean(config.artifacts?.har),
          viewport: webDeviceOpts.viewport,
          deviceScaleFactor: webDeviceOpts.deviceScaleFactor,
          mobile: webDeviceOpts.mobile,
          isMobile: webDeviceOpts.isMobile,
          hasTouch: webDeviceOpts.hasTouch,
          httpCredentials: webDeviceOpts.httpCredentials,
          evaluateTimeout: webExecution?.evaluateTimeout,
          navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
          useBrowserContexts: useContexts,
          freshContextPerFlow: webExecution?.freshContextPerFlow,
          contextIsolation: webExecution?.contextIsolation,
          waitUntil: webExecution?.waitUntil,
          instantAnimations: webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
          profiling: Boolean(config.profiling?.enabled || webExecution?.profiling),
          blockResources: webExecution?.blockResources,
          virtualAuthenticator: webExecution?.virtualAuthenticator,
          storageState: webExecution?.storageState,
          emulation: cdpEmulation,
          sanitizeHeadlessUserAgent: !(
            webExecution?.headless === false ||
            Boolean(webDeviceOpts.userAgent) ||
            webExecution?.args?.some((a) => /^--user-agent(?:=|$)/i.test(a))
          ),
          readyExpression: webExecution?.readyExpression,
        }),
      );
    rawDriver = await makeCdpDriver(targetCdpUrl ?? "http://127.0.0.1:9222");
    // A browser spana launched can be relaunched when its connection is lost; a user's cdpUrl can't.
    if (launchedDirectCdp) {
      const recovery = recoverLostBrowser(config, rawDriver, makeCdpDriver);
      rawDriver = recovery.driver;
      recoveryClose = recovery.close;
    }
  } else {
    const { makePlaywrightDriver } = await import("../drivers/playwright.js");
    const webDeviceOpts = resolveWebDeviceOptions(webExecution);
    rawDriver = await Effect.runPromise(
      makePlaywrightDriver({
        browser: webExecution?.browser,
        headless: webExecution?.headless ?? true,
        executablePath: webExecution?.executablePath,
        chromiumBinary: webExecution?.chromiumBinary,
        channel: webExecution?.channel,
        args: webExecution?.args,
        viewport: webDeviceOpts.viewport,
        deviceScaleFactor: webDeviceOpts.deviceScaleFactor,
        mobile: webDeviceOpts.mobile,
        isMobile: webDeviceOpts.isMobile,
        hasTouch: webDeviceOpts.hasTouch,
        httpCredentials: webDeviceOpts.httpCredentials,
        userAgent: webDeviceOpts.userAgent,
        locale: webExecution?.locale ?? config.defaults?.locale,
        timezoneId: webExecution?.timezoneId,
        colorScheme: webExecution?.colorScheme,
        reducedMotion: webExecution?.reducedMotion,
        baseUrl: webUrl,
        storageState: webExecution?.storageState,
        verboseLogging: webExecution?.verboseLogging,
        recordHar: Boolean(config.artifacts?.har),
        waitUntil: webExecution?.waitUntil,
        navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
        instantAnimations: webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
        profiling: Boolean(config.profiling?.enabled || webExecution?.profiling),
        blockResources: webExecution?.blockResources,
        freshContextPerFlow: webExecution?.freshContextPerFlow,
        virtualAuthenticator: webExecution?.virtualAuthenticator,
        readyExpression: webExecution?.readyExpression,
        warmBrowserScope: webExecution?.warmBrowserScope,
        sharedBrowser: prelaunchedBrowser,
        cdpEndpoint: prelaunchedBrowser ? undefined : webExecution?.cdpUrl,
        wsEndpoint: prelaunchedBrowser ? undefined : webExecution?.wsEndpoint,
        warmBrowser: prelaunchedBrowser
          ? false
          : (webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled ?? false),
      }),
    );
  }
  const driver = bridge ? { ...rawDriver, domChannel: bridge } : rawDriver;
  const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());

  return {
    runtime: {
      driver,
      cleanup: () =>
        safeCleanup(
          () => Effect.runPromise(driver.killApp("")),
          () =>
            prelaunchedBrowser && prelaunched?.ownsBrowser
              ? prelaunchedBrowser.close()
              : Promise.resolve(),
          () => (launchedDirectCdp ? launchedDirectCdp.close() : Promise.resolve()),
          () => recoveryClose?.() ?? Promise.resolve(),
          () => bridge?.disconnect() ?? Promise.resolve(),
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
    // Raw engine, so an obscura project never shares a Chromium launch group (and vice versa).
    engine: web?.engine === "obscura" ? "obscura" : engine,
    browser: web?.browser ?? "chromium",
    executablePath: web?.executablePath ?? null,
    caCertPath: web?.caCertPath ?? null,
    channel: web?.channel ?? null,
    chromiumBinary: web?.chromiumBinary ?? null,
    headless: web?.headless ?? true,
    chromiumSandbox: web?.chromiumSandbox ?? null,
    gpu: web?.gpu ?? null,
    webgpu: web?.webgpu ?? null,
    extensions: web?.extensions ?? null,
    args: web?.args ?? null,
    cdpUrl: web?.cdpUrl ?? null,
    wsEndpoint: web?.wsEndpoint ?? null,
    warmBrowser: resolveCdpWarmBrowser(config),
    warmBrowserScope: web?.warmBrowserScope ?? null,
    maxContextsPerBrowser: web?.maxContextsPerBrowser ?? null,
  });
}

export function getWebDriverReuseKey(config: ProvConfig, workerIndex: number): string {
  const web = config.execution?.web;
  const deviceOpts = resolveWebDeviceOptions(web);
  return JSON.stringify({
    launch: getWebLaunchGroupKey(config),
    baseUrl: resolveWebAppUrl(config.apps?.web?.url, workerIndex, workerIndex),
    viewport: deviceOpts.viewport ?? null,
    deviceScaleFactor: deviceOpts.deviceScaleFactor ?? null,
    mobile: deviceOpts.mobile ?? null,
    isMobile: deviceOpts.isMobile ?? null,
    hasTouch: deviceOpts.hasTouch ?? null,
    userAgent: deviceOpts.userAgent ?? null,
    httpCredentials: deviceOpts.httpCredentials ?? null,
    locale: web?.locale ?? config.defaults?.locale ?? null,
    colorScheme: web?.colorScheme ?? null,
    reducedMotion: web?.reducedMotion ?? null,
    timezoneId: web?.timezoneId ?? null,
    storageState: web?.storageState ?? null,
    virtualAuthenticator: web?.virtualAuthenticator ?? null,
    instantAnimations: web?.instantAnimations ?? config.defaults?.disableAnimations ?? null,
    blockResources: web?.blockResources ?? null,
    waitUntil: web?.waitUntil ?? null,
    freshContextPerFlow: web?.freshContextPerFlow ?? null,
    contextIsolation: web?.contextIsolation ?? null,
    evaluateTimeout: web?.evaluateTimeout ?? null,
    navigationTimeout: web?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    readyExpression: web?.readyExpression ?? null,
    channel: web?.channel ?? null,
    recordHar: Boolean(config.artifacts?.har),
  });
}

export interface SharedWebWavePool {
  acquireRuntime(slotIdx: number, config: ProvConfig, workerIndex: number): Promise<RuntimeResult>;
  closeAll(): Promise<void>;
}

/**
 * Shared browser-process pool across all web projects in the same dependency wave.
 * Projects sharing the same Chromium launch configuration share warm browser processes
 * and multiplexed CDP WebSockets, while individual worker slots dynamically switch
 * BrowserContext drivers when moving between projects with different viewports/emulation.
 */
export function createSharedWebWavePool(maxWorkers: number): SharedWebWavePool {
  interface SharedCdpGroup {
    buckets: Array<{
      cdpUrl: string;
      handle?: DirectCdpBrowserHandle;
      mux?: CdpWebSocketMultiplexer;
    }>;
  }

  const cdpGroups = new Map<string, Promise<SharedCdpGroup>>();

  const getOrCreateCdpGroup = (config: ProvConfig): Promise<SharedCdpGroup> => {
    const launchKey = getWebLaunchGroupKey(config);
    const existing = cdpGroups.get(launchKey);
    if (existing) return existing;

    const creation = (async (): Promise<SharedCdpGroup> => {
      const webExecution = config.execution?.web;
      const maxPerBrowser = resolveMaxContextsPerBrowser(
        webExecution?.maxContextsPerBrowser,
        isObscura(config) ? "obscura" : "cdp",
      );
      const useExternalCdp = Boolean(webExecution?.cdpUrl);
      const browserCount = useExternalCdp ? 1 : browserCountFor(maxWorkers, maxPerBrowser);
      const buckets: SharedCdpGroup["buckets"] = [];

      if (useExternalCdp) {
        buckets.push({ cdpUrl: webExecution!.cdpUrl! });
      } else {
        const useWarm = resolveCdpWarmBrowser(config);
        const baseScope = webExecution?.warmBrowserScope ?? "wave-pool";
        const launched = await Promise.all(
          Array.from({ length: browserCount }, (_v, bIdx) =>
            launchWebCdpBrowser(config, {
              executablePath: webExecution?.executablePath,
              chromiumBinary: webExecution?.chromiumBinary,
              headless: webExecution?.headless ?? true,
              chromiumSandbox: webExecution?.chromiumSandbox,
              gpu: webExecution?.gpu,
              webgpu: webExecution?.webgpu,
              extensions: webExecution?.extensions,
              args: webExecution?.args,
              launchTimeout: webExecution?.launchTimeout,
              warmBrowser: useWarm,
              warmBrowserScope: `${baseScope}-w${bIdx}`,
              daemonStateFile: config.execution?.warmDaemons?.stateFile,
            }),
          ),
        );
        for (const h of launched) {
          buckets.push({ cdpUrl: h.browserWsUrl, handle: h });
        }
      }

      if (maxWorkers > 1) {
        for (const bucket of buckets) {
          if (bucket.cdpUrl.startsWith("ws://") || bucket.cdpUrl.startsWith("wss://")) {
            bucket.mux = new CdpWebSocketMultiplexer(bucket.cdpUrl);
          }
        }
      }

      return { buckets };
    })();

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
      const engine = resolveWebEngine(config);
      if (engine !== "cdp") {
        return buildWebRuntime(config);
      }

      const group = await getOrCreateCdpGroup(config);
      const bucket = group.buckets[slotIdx % group.buckets.length]!;
      const webExecution = config.execution?.web;
      const effectiveLocale = webExecution?.locale ?? config.defaults?.locale;
      const webDeviceOpts = resolveWebDeviceOptions(webExecution);
      const cdpEmulation =
        webExecution?.colorScheme ||
        webExecution?.reducedMotion ||
        webExecution?.timezoneId ||
        effectiveLocale ||
        webDeviceOpts.userAgent
          ? {
              colorScheme: webExecution?.colorScheme,
              reducedMotion: webExecution?.reducedMotion,
              timezoneId: webExecution?.timezoneId,
              locale: effectiveLocale,
              userAgent: webDeviceOpts.userAgent,
            }
          : undefined;
      const workerWebUrl = resolveWebAppUrl(config.apps?.web?.url, workerIndex, workerIndex);
      const makeCdpDriver = (cdpUrl: string, shared = true) =>
        Effect.runPromise(
          makeLightweightCdpDriver({
            cdpUrl,
            baseUrl: workerWebUrl,
            engineLabel: "cdp",
            recordHar: Boolean(config.artifacts?.har),
            viewport: webDeviceOpts.viewport,
            deviceScaleFactor: webDeviceOpts.deviceScaleFactor,
            mobile: webDeviceOpts.mobile,
            isMobile: webDeviceOpts.isMobile,
            hasTouch: webDeviceOpts.hasTouch,
            httpCredentials: webDeviceOpts.httpCredentials,
            evaluateTimeout: webExecution?.evaluateTimeout,
            navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
            useBrowserContexts: true,
            useInjectedRuntime: true,
            ...(shared && bucket.mux
              ? { createWebSocket: () => bucket.mux!.createVirtualSocket() }
              : {}),
            freshContextPerFlow: webExecution?.freshContextPerFlow,
            contextIsolation: webExecution?.contextIsolation,
            waitUntil: webExecution?.waitUntil,
            instantAnimations:
              webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
            profiling: Boolean(config.profiling?.enabled || webExecution?.profiling),
            blockResources: webExecution?.blockResources,
            virtualAuthenticator: webExecution?.virtualAuthenticator,
            storageState: webExecution?.storageState,
            emulation: cdpEmulation,
            sanitizeHeadlessUserAgent: !(
              webExecution?.headless === false ||
              Boolean(webDeviceOpts.userAgent) ||
              webExecution?.args?.some((a) => /^--user-agent(?:=|$)/i.test(a))
            ),
            readyExpression: webExecution?.readyExpression,
          }),
        );
      // Spana-launched buckets get a new browser of their own if theirs is lost mid-run.
      const recovery = bucket.handle
        ? recoverLostBrowser(config, await makeCdpDriver(bucket.cdpUrl), (url) =>
            makeCdpDriver(url, false),
          )
        : undefined;
      const driver = recovery?.driver ?? (await makeCdpDriver(bucket.cdpUrl));
      const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
      let cleaned = false;
      return {
        runtime: {
          driver,
          cleanup: () =>
            safeCleanup(async () => {
              if (cleaned) return;
              cleaned = true;
              await Effect.runPromise(driver.killApp(""));
              await recovery?.close();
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
  const webExecution = config.execution?.web;
  const engine = resolveWebEngine(config);
  if (workerCount <= 1 || engine === "lightpanda") {
    return [await buildWebRuntime(config, prelaunched)];
  }

  const workerOffset = getWorkerOffset();
  const maxPerBrowser = resolveMaxContextsPerBrowser(
    webExecution?.maxContextsPerBrowser,
    isObscura(config) ? "obscura" : engine,
  );

  // Direct CDP multi-browser worker pool (zero Playwright Node client↔server pipe,
  // multiplexing all workers in a browser bucket over ONE shared WebSocket!)
  if (engine === "cdp") {
    const useExternalCdp = Boolean(webExecution?.cdpUrl);
    const browserCount = useExternalCdp ? 1 : Math.ceil(workerCount / maxPerBrowser);
    const handles: Array<{
      cdpUrl: string;
      handle?: DirectCdpBrowserHandle;
      mux?: CdpWebSocketMultiplexer;
      remaining: number;
    }> = [];

    if (useExternalCdp) {
      handles.push({ cdpUrl: webExecution!.cdpUrl!, remaining: workerCount });
    } else {
      const useWarm =
        !isObscura(config) &&
        (webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled ?? false);
      const baseScope = webExecution?.warmBrowserScope ?? "pool";
      const launched = await Promise.all(
        Array.from({ length: browserCount }, (_v, bIdx) =>
          bIdx === 0 && prelaunched?.cdpBrowserPromise
            ? prelaunched.cdpBrowserPromise
            : launchWebCdpBrowser(config, {
                executablePath: webExecution?.executablePath,
                chromiumBinary: webExecution?.chromiumBinary,
                headless: webExecution?.headless ?? true,
                chromiumSandbox: webExecution?.chromiumSandbox,
                gpu: webExecution?.gpu,
                webgpu: webExecution?.webgpu,
                extensions: webExecution?.extensions,
                args: webExecution?.args,
                launchTimeout: webExecution?.launchTimeout,
                warmBrowser: useWarm,
                warmBrowserScope: `${baseScope}-w${bIdx}`,
                daemonStateFile: config.execution?.warmDaemons?.stateFile,
              }),
        ),
      );
      for (const h of launched) {
        handles.push({ cdpUrl: h.browserWsUrl, handle: h, remaining: 0 });
      }
      for (let i = 0; i < workerCount; i++) {
        handles[i % handles.length]!.remaining += 1;
      }
    }

    for (const bucket of handles) {
      if (
        bucket.remaining > 1 &&
        (bucket.cdpUrl.startsWith("ws://") || bucket.cdpUrl.startsWith("wss://"))
      ) {
        bucket.mux = new CdpWebSocketMultiplexer(bucket.cdpUrl);
      }
    }

    const effectivePoolLocale = webExecution?.locale ?? config.defaults?.locale;
    const poolWebDeviceOpts = resolveWebDeviceOptions(webExecution);
    const poolEmulation =
      webExecution?.colorScheme ||
      webExecution?.reducedMotion ||
      webExecution?.timezoneId ||
      effectivePoolLocale ||
      poolWebDeviceOpts.userAgent
        ? {
            colorScheme: webExecution?.colorScheme,
            reducedMotion: webExecution?.reducedMotion,
            timezoneId: webExecution?.timezoneId,
            locale: effectivePoolLocale,
            userAgent: poolWebDeviceOpts.userAgent,
          }
        : undefined;

    const results: RuntimeResult[] = await Promise.all(
      Array.from({ length: workerCount }, async (_v, i) => {
        const bucket = handles[i % handles.length]!;
        const workerWebUrl = resolveWebAppUrl(
          config.apps?.web?.url,
          workerOffset + i,
          workerOffset + i,
        );
        const makeCdpDriver = (cdpUrl: string, shared = true) =>
          Effect.runPromise(
            makeLightweightCdpDriver({
              cdpUrl,
              baseUrl: workerWebUrl,
              engineLabel: "cdp",
              recordHar: Boolean(config.artifacts?.har),
              viewport: poolWebDeviceOpts.viewport,
              deviceScaleFactor: poolWebDeviceOpts.deviceScaleFactor,
              mobile: poolWebDeviceOpts.mobile,
              isMobile: poolWebDeviceOpts.isMobile,
              hasTouch: poolWebDeviceOpts.hasTouch,
              httpCredentials: poolWebDeviceOpts.httpCredentials,
              evaluateTimeout: webExecution?.evaluateTimeout,
              navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
              useBrowserContexts: true,
              useInjectedRuntime: true,
              ...(shared && bucket.mux
                ? { createWebSocket: () => bucket.mux!.createVirtualSocket() }
                : {}),
              freshContextPerFlow: webExecution?.freshContextPerFlow,
              contextIsolation: webExecution?.contextIsolation,
              waitUntil: webExecution?.waitUntil,
              instantAnimations:
                webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
              profiling: Boolean(config.profiling?.enabled || webExecution?.profiling),
              blockResources: webExecution?.blockResources,
              virtualAuthenticator: webExecution?.virtualAuthenticator,
              storageState: webExecution?.storageState,
              emulation: poolEmulation,
              sanitizeHeadlessUserAgent: !(
                webExecution?.headless === false ||
                Boolean(poolWebDeviceOpts.userAgent) ||
                webExecution?.args?.some((a) => /^--user-agent(?:=|$)/i.test(a))
              ),
              readyExpression: webExecution?.readyExpression,
            }),
          );
        const recovery = bucket.handle
          ? recoverLostBrowser(config, await makeCdpDriver(bucket.cdpUrl), (url) =>
              makeCdpDriver(url, false),
            )
          : undefined;
        const driver = recovery?.driver ?? (await makeCdpDriver(bucket.cdpUrl));
        const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
        let cleaned = false;
        return {
          runtime: {
            driver,
            cleanup: () =>
              safeCleanup(async () => {
                if (cleaned) return;
                cleaned = true;
                await Effect.runPromise(driver.killApp(""));
                await recovery?.close();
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
    return results;
  }

  const {
    connectPlaywrightOverCDP,
    connectPlaywrightOverWS,
    ensureWarmBrowserDaemon,
    launchPlaywrightBrowser,
    makePlaywrightDriver,
  } = await import("../drivers/playwright.js");

  const useWarm =
    (webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled ?? false) &&
    (webExecution?.browser ?? "chromium") === "chromium";
  const singleExternalEndpoint = Boolean(webExecution?.cdpUrl || webExecution?.wsEndpoint);
  const browserCount = singleExternalEndpoint ? 1 : Math.ceil(workerCount / maxPerBrowser);

  const launchOneBrowser = async (
    idx: number,
  ): Promise<{ browser: Browser; owns: boolean; remaining: number }> => {
    if (idx === 0 && prelaunched) {
      return {
        browser: await prelaunched.browserPromise,
        owns: prelaunched.ownsBrowser,
        remaining: 0,
      };
    }
    if (webExecution?.wsEndpoint) {
      return {
        browser: await connectPlaywrightOverWS(webExecution.wsEndpoint, webExecution.browser),
        owns: false,
        remaining: 0,
      };
    }
    if (webExecution?.cdpUrl) {
      return {
        browser: await connectPlaywrightOverCDP(webExecution.cdpUrl),
        owns: false,
        remaining: 0,
      };
    }
    if (idx === 0 && useWarm) {
      const warm = await ensureWarmBrowserDaemon({
        headless: webExecution?.headless ?? true,
        executablePath: webExecution?.executablePath,
        chromiumBinary: webExecution?.chromiumBinary,
        warmBrowserScope: webExecution?.warmBrowserScope,
      });
      return { browser: warm.browser, owns: false, remaining: 0 };
    }
    return {
      browser: await launchPlaywrightBrowser({
        browser: webExecution?.browser,
        headless: webExecution?.headless ?? true,
        executablePath: webExecution?.executablePath,
        chromiumBinary: webExecution?.chromiumBinary,
        channel: webExecution?.channel,
        args: webExecution?.args,
      }),
      owns: true,
      remaining: 0,
    };
  };

  const browserBuckets = await Promise.all(
    Array.from({ length: browserCount }, (_v, idx) => launchOneBrowser(idx)),
  );
  for (let i = 0; i < workerCount; i++) {
    browserBuckets[i % browserBuckets.length]!.remaining += 1;
  }

  const poolPwDeviceOpts = resolveWebDeviceOptions(webExecution);
  const results: RuntimeResult[] = [];
  for (let i = 0; i < workerCount; i++) {
    const bucket = browserBuckets[i % browserBuckets.length]!;
    const workerWebUrl = resolveWebAppUrl(
      config.apps?.web?.url,
      workerOffset + i,
      workerOffset + i,
    );
    const driver = await Effect.runPromise(
      makePlaywrightDriver({
        browser: webExecution?.browser,
        headless: webExecution?.headless ?? true,
        executablePath: webExecution?.executablePath,
        chromiumBinary: webExecution?.chromiumBinary,
        channel: webExecution?.channel,
        args: webExecution?.args,
        viewport: poolPwDeviceOpts.viewport,
        deviceScaleFactor: poolPwDeviceOpts.deviceScaleFactor,
        mobile: poolPwDeviceOpts.mobile,
        isMobile: poolPwDeviceOpts.isMobile,
        hasTouch: poolPwDeviceOpts.hasTouch,
        httpCredentials: poolPwDeviceOpts.httpCredentials,
        userAgent: poolPwDeviceOpts.userAgent,
        locale: webExecution?.locale ?? config.defaults?.locale,
        timezoneId: webExecution?.timezoneId,
        colorScheme: webExecution?.colorScheme,
        reducedMotion: webExecution?.reducedMotion,
        baseUrl: workerWebUrl,
        storageState: webExecution?.storageState,
        verboseLogging: webExecution?.verboseLogging,
        sharedBrowser: bucket.browser,
        recordHar: Boolean(config.artifacts?.har),
        waitUntil: webExecution?.waitUntil,
        navigationTimeout: webExecution?.navigationTimeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
        instantAnimations: webExecution?.instantAnimations ?? config.defaults?.disableAnimations,
        profiling: Boolean(config.profiling?.enabled || webExecution?.profiling),
        blockResources: webExecution?.blockResources,
        freshContextPerFlow: webExecution?.freshContextPerFlow,
        virtualAuthenticator: webExecution?.virtualAuthenticator,
        readyExpression: webExecution?.readyExpression,
        warmBrowserScope: webExecution?.warmBrowserScope,
      }),
    );
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    let cleaned = false;

    results.push({
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(async () => {
            if (cleaned) return;
            cleaned = true;
            await Effect.runPromise(driver.killApp(""));
            bucket.remaining -= 1;
            if (bucket.remaining <= 0 && bucket.owns) {
              await bucket.browser.close();
            }
          }),
        metadata: {
          platform: "web",
          mode: "local",
          deviceId: `playwright-context-${i + 1}`,
        },
      },
      engineConfig: buildEngineConfig(workerWebUrl, "web", parseWebHierarchy, config, {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      }),
    });
  }

  return results;
}

export async function buildElectronRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult> {
  const electronCfg = config.apps?.electron ?? {};
  const bridge = await maybeStartBridge(electronCfg.bridge, config.execution?.bridge);

  const customAdapter = resolveDriverAdapter("electron");
  if (customAdapter) {
    const appId = electronCfg.url ?? electronCfg.entry ?? "electron";
    const handle = await customAdapter.create({
      platform: "electron",
      appId,
      config,
      domChannel: bridge,
      resolvePath: resolveFromConfig,
    });
    const driver =
      bridge && !handle.driver.domChannel
        ? { ...handle.driver, domChannel: bridge }
        : handle.driver;
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => handle.cleanup(),
            () => bridge?.disconnect() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "electron",
          mode: "local",
          adapter: customAdapter.name,
          ...handle.metadata,
        },
      },
      engineConfig: buildEngineConfig(
        appId,
        "electron",
        handle.parseHierarchy ?? parseWebHierarchy,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
      ),
    };
  }

  // Direct CDP by default (no playwright-core); engine: "playwright" keeps _electron.launch.
  const makeDriver =
    electronCfg.engine === "playwright"
      ? (await import("../drivers/electron.js")).makeElectronDriver
      : (await import("../drivers/electron-cdp.js")).makeElectronCdpDriver;
  const driver = await Effect.runPromise(
    makeDriver({
      entry: electronCfg.entry ? resolveFromConfig(electronCfg.entry) : undefined,
      executablePath: electronCfg.executablePath
        ? resolveFromConfig(electronCfg.executablePath)
        : undefined,
      args: electronCfg.args,
      cwd: electronCfg.cwd ? resolveFromConfig(electronCfg.cwd) : undefined,
      env: {
        ...electronCfg.env,
        ...(bridge?.url ? { SPANA_BRIDGE: "1", SPANA_BRIDGE_URL: bridge.url } : {}),
      },
      cdpUrl: electronCfg.cdpUrl,
      cdpPort: electronCfg.cdpPort,
      url: electronCfg.url,
      domChannel: bridge,
    }),
  );
  const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());

  return {
    runtime: {
      driver,
      cleanup: () =>
        safeCleanup(
          () => Effect.runPromise(driver.killApp("")),
          () => bridge?.disconnect() ?? Promise.resolve(),
        ),
      metadata: {
        platform: "electron",
        mode: "local",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(
      electronCfg.url ?? electronCfg.entry ?? "electron",
      "electron",
      parseWebHierarchy,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
    ),
  };
}

export async function buildElectrobunRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult> {
  const electrobunCfg = config.apps?.electrobun ?? {};
  const bridge = await maybeStartBridge(electrobunCfg.bridge, config.execution?.bridge);

  const customAdapter = resolveDriverAdapter("electrobun");
  if (customAdapter) {
    const appId = electrobunCfg.url ?? electrobunCfg.executablePath ?? "electrobun";
    const handle = await customAdapter.create({
      platform: "electrobun",
      appId,
      config,
      domChannel: bridge,
      resolvePath: resolveFromConfig,
    });
    const driver =
      bridge && !handle.driver.domChannel
        ? { ...handle.driver, domChannel: bridge }
        : handle.driver;
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => handle.cleanup(),
            () => bridge?.disconnect() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "electrobun",
          mode: "local",
          adapter: customAdapter.name,
          ...handle.metadata,
        },
      },
      engineConfig: buildEngineConfig(
        appId,
        "electrobun",
        handle.parseHierarchy ?? parseWebHierarchy,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
      ),
    };
  }

  const { makeElectrobunDriver } = await import("../drivers/electrobun.js");
  const driver = await Effect.runPromise(
    makeElectrobunDriver({
      executablePath: electrobunCfg.executablePath
        ? resolveFromConfig(electrobunCfg.executablePath)
        : undefined,
      appDir: electrobunCfg.appDir ? resolveFromConfig(electrobunCfg.appDir) : undefined,
      args: electrobunCfg.args,
      cwd: electrobunCfg.cwd ? resolveFromConfig(electrobunCfg.cwd) : undefined,
      env: {
        ...electrobunCfg.env,
        ...(bridge?.url ? { SPANA_BRIDGE: "1", SPANA_BRIDGE_URL: bridge.url } : {}),
      },
      renderer: electrobunCfg.renderer,
      cdpUrl: electrobunCfg.cdpUrl,
      cdpPort: electrobunCfg.cdpPort,
      webkitInspectorPort: electrobunCfg.webkitInspectorPort,
      url: electrobunCfg.url,
      domChannel: bridge,
    }),
  );
  const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());

  return {
    runtime: {
      driver,
      cleanup: () =>
        safeCleanup(
          () => Effect.runPromise(driver.killApp("")),
          () => bridge?.disconnect() ?? Promise.resolve(),
        ),
      metadata: {
        platform: "electrobun",
        mode: "local",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(
      electrobunCfg.url ?? electrobunCfg.executablePath ?? "electrobun",
      "electrobun",
      parseWebHierarchy,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
    ),
  };
}

export async function buildLocalAndroidRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const [
    { createUiAutomator2Driver },
    { parseAndroidHierarchy },
    { setupUiAutomator2 },
    { adbReverse, adbReverseRemove, ensureAndroidDevice },
  ] = await Promise.all([
    import("../drivers/uiautomator2/driver.js"),
    import("../drivers/uiautomator2/pagesource.js"),
    import("../drivers/uiautomator2/installer.js"),
    import("../device/android.js"),
  ]);
  const customAdapter = resolveDriverAdapter("android");
  if (customAdapter) {
    const packageName = config.apps?.android?.packageName ?? "";
    const bridge = await maybeStartBridge(config.apps?.android?.bridge, config.execution?.bridge);
    const handle = await customAdapter.create({
      platform: "android",
      appId: packageName,
      config,
      domChannel: bridge,
      resolvePath: resolveFromConfig,
    });
    const driver =
      bridge && !handle.driver.domChannel
        ? { ...handle.driver, domChannel: bridge }
        : handle.driver;
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => handle.cleanup(),
            () => bridge?.disconnect() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "android",
          mode: "local",
          adapter: customAdapter.name,
          ...handle.metadata,
        },
      },
      engineConfig: buildEngineConfig(
        packageName,
        "android",
        handle.parseHierarchy ?? parseAndroidHierarchy,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
      ),
    };
  }

  const device =
    targetDevice?.platform === "android"
      ? {
          serial: targetDevice.id,
          state: "device" as const,
          type: targetDevice.type as "emulator" | "device",
        }
      : ensureAndroidDevice();
  if (!device) {
    console.log("No Android device/emulator available. Skipping android platform.");
    return null;
  }
  if (config.apps?.android?.disableAnimations || config.defaults?.disableAnimations) {
    const { setAndroidAnimations } = await import("../device/android.js");
    setAndroidAnimations(device.serial, false);
  }
  const packageName = config.apps?.android?.packageName ?? "";
  const androidAppPath = config.apps?.android?.appPath;
  if (androidAppPath && packageName) {
    try {
      const { adbShell, adbInstall } = await import("../device/android.js");
      const output = adbShell(device.serial, `pm list packages ${packageName}`);
      if (!output.includes(packageName)) {
        console.log(`Installing ${packageName} on Android device...`);
        adbInstall(device.serial, resolveFromConfig(androidAppPath));
      }
    } catch {
      console.log(`Installing ${packageName} on Android device...`);
      const { adbInstall } = await import("../device/android.js");
      adbInstall(device.serial, resolveFromConfig(androidAppPath));
    }
  }
  const hostPort = allocatePort(8200);
  const warmDaemons = config.execution?.warmDaemons;
  const bridge = await maybeStartBridge(config.apps?.android?.bridge, config.execution?.bridge);

  // Automatically reverse-forward the bridge port over USB/ADB so both physical
  // Android phones and emulators can connect directly to ws://127.0.0.1:<port>.
  const reversedBridgePort = bridge?.port ?? null;
  if (reversedBridgePort !== null) {
    try {
      adbReverse(device.serial, reversedBridgePort, reversedBridgePort);
    } catch {
      // Best-effort — emulators still reach host via 10.0.2.2
    }
  }

  const androidEngine = config.apps?.android?.engine ?? "auto";
  const tryLeanAgent = androidEngine === "auto" || androidEngine === "agent";

  if (tryLeanAgent) {
    try {
      const [{ setupAndroidAgent }, { createAndroidAgentDriver, parseAndroidAgentHierarchy }] =
        await Promise.all([
          import("../drivers/android-agent/installer.js"),
          import("../drivers/android-agent/driver.js"),
        ]);
      const conn = await setupAndroidAgent(device.serial, hostPort, {
        jarPath: config.apps?.android?.agentJarPath
          ? resolveFromConfig(config.apps.android.agentJarPath)
          : undefined,
        warm: warmDaemons?.enabled,
        daemonStateFile: warmDaemons?.stateFile,
      });
      const driver = await Effect.runPromise(
        createAndroidAgentDriver(conn.host, conn.port, device.serial, packageName, {
          domChannel: bridge,
          cdpPort: config.apps?.android?.cdpPort,
          syncInput: config.apps?.android?.syncInput,
          screenshotFormat: config.apps?.android?.screenshotFormat,
          screenshotQuality: config.apps?.android?.screenshotQuality,
        }),
      );
      const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());

      return {
        runtime: {
          driver,
          cleanup: () =>
            safeCleanup(
              () => Effect.runPromise(driver.killApp("")),
              () => bridge?.disconnect() ?? Promise.resolve(),
              () => {
                if (reversedBridgePort !== null) {
                  adbReverseRemove(device.serial, reversedBridgePort);
                }
                return Promise.resolve();
              },
              () => conn.cleanup(),
            ),
          metadata: {
            platform: "android",
            mode: "local",
            deviceId: device.serial,
          },
        },
        engineConfig: buildEngineConfig(
          packageName,
          "android",
          parseAndroidAgentHierarchy,
          config,
          {
            width: deviceInfo.screenWidth,
            height: deviceInfo.screenHeight,
          },
          deviceInfo.driverType,
        ),
      };
    } catch (agentErr) {
      if (androidEngine === "agent") {
        await bridge?.disconnect().catch(() => {});
        console.log(
          `Spana Android agent setup failed on ${device.serial}: ${agentErr instanceof Error ? agentErr.message : agentErr}`,
        );
        return null;
      }
      console.log(
        `Spana Android agent unavailable on ${device.serial} (${agentErr instanceof Error ? agentErr.message : agentErr}); falling back to UiAutomator2.`,
      );
    }
  }

  try {
    const conn = await setupUiAutomator2(device.serial, hostPort, {
      warm: warmDaemons?.enabled,
      daemonStateFile: warmDaemons?.stateFile,
    });
    const driver = await Effect.runPromise(
      createUiAutomator2Driver(conn.host, conn.port, device.serial, packageName, {
        domChannel: bridge,
        cdpPort: config.apps?.android?.cdpPort,
      }),
    );
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());

    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => Effect.runPromise(driver.killApp("")),
            () => bridge?.disconnect() ?? Promise.resolve(),
            () => {
              if (reversedBridgePort !== null) {
                adbReverseRemove(device.serial, reversedBridgePort);
              }
              return Promise.resolve();
            },
            () => conn.cleanup?.() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "android",
          mode: "local",
          deviceId: device.serial,
        },
      },
      engineConfig: buildEngineConfig(
        packageName,
        "android",
        parseAndroidHierarchy,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
        deviceInfo.driverType,
      ),
    };
  } catch (e) {
    await bridge?.disconnect().catch(() => {});
    console.log(`Android setup failed on ${device.serial}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

export async function buildLocalIOSRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const [
    { createWDADriver },
    { parseIOSHierarchy },
    { setupWDA },
    {
      ensureIOSSimulator,
      firstIOSPhysicalDevice,
      connectPhysicalDevice,
      ensureAppInstalled,
      setSimulatorReduceMotion,
    },
  ] = await Promise.all([
    import("../drivers/wda/driver.js"),
    import("../drivers/wda/pagesource.js"),
    import("../drivers/wda/installer.js"),
    import("../device/ios.js"),
  ]);
  const customAdapter = resolveDriverAdapter("ios");
  if (customAdapter) {
    const bundleId = config.apps?.ios?.bundleId ?? "";
    const bridge = await maybeStartBridge(config.apps?.ios?.bridge, config.execution?.bridge);
    const handle = await customAdapter.create({
      platform: "ios",
      appId: bundleId,
      config,
      domChannel: bridge,
      resolvePath: resolveFromConfig,
    });
    const driver =
      bridge && !handle.driver.domChannel
        ? { ...handle.driver, domChannel: bridge }
        : handle.driver;
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => handle.cleanup(),
            () => bridge?.disconnect() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "ios",
          mode: "local",
          adapter: customAdapter.name,
          ...handle.metadata,
        },
      },
      engineConfig: buildEngineConfig(
        bundleId,
        "ios",
        handle.parseHierarchy ?? parseIOSHierarchy,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
      ),
    };
  }

  const bundleId = config.apps?.ios?.bundleId ?? "";
  const iosAppPath = config.apps?.ios?.appPath;
  const signing = config.apps?.ios?.signing;
  const snapshotMaxDepth = config.defaults?.snapshotMaxDepth ?? 100;
  const warmDaemons = config.execution?.warmDaemons;
  const bridge = await maybeStartBridge(config.apps?.ios?.bridge, config.execution?.bridge);

  const iosEngine = config.apps?.ios?.engine ?? "auto";
  if (iosEngine === "agent-sim" || (iosEngine === "auto" && process.platform === "linux")) {
    const { createAgentSimDriver, isAgentSimAvailable, parseAgentSimHierarchy } =
      await import("../drivers/agent-sim/index.js");
    if (iosEngine === "agent-sim" || isAgentSimAvailable()) {
      const agentSimDevice =
        (targetDevice?.platform === "ios" ? targetDevice.id : undefined) ??
        config.apps?.ios?.agentSimDevice;
      if (iosAppPath) {
        const resolvedAppPath = resolveFromConfig(iosAppPath);
        const { execFileSync } = await import("node:child_process");
        const installArgs = agentSimDevice
          ? ["--device", agentSimDevice, "install", resolvedAppPath]
          : ["install", resolvedAppPath];
        execFileSync("agent-sim", installArgs, { stdio: "inherit", timeout: 120_000 });
      }
      const driver = await Effect.runPromise(
        createAgentSimDriver(bundleId, {
          device: agentSimDevice,
          domChannel: bridge,
        }),
      );
      const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
      return {
        runtime: {
          driver,
          cleanup: () =>
            safeCleanup(
              () => Effect.runPromise(driver.killApp("")),
              () => bridge?.disconnect() ?? Promise.resolve(),
            ),
          metadata: {
            platform: "ios",
            mode: "local",
            adapter: "agent-sim",
            deviceId: deviceInfo.deviceId,
          },
        },
        engineConfig: buildEngineConfig(bundleId, "ios", parseAgentSimHierarchy, config, {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        }),
      };
    }
  }

  const createIOSRuntime = async (
    deviceId: string,
    conn: { host: string; port: number; cleanup?: () => void; warmSessionId?: string },
    simulatorUdid?: string,
  ): Promise<RuntimeResult> => {
    const reuseSession = warmDaemons?.enabled && warmDaemons.reuseSession !== false;
    if (simulatorUdid && (config.apps?.ios?.reduceMotion || config.defaults?.disableAnimations)) {
      setSimulatorReduceMotion(simulatorUdid, true);
    }
    const driver = await Effect.runPromise(
      createWDADriver(conn.host, conn.port, bundleId, simulatorUdid, snapshotMaxDepth, {
        domChannel: bridge,
        webkitInspectorUrl: config.apps?.ios?.webkitInspectorUrl,
        webkitInspectorPort: config.apps?.ios?.webkitInspectorPort,
        autoStartInspectorProxy: true,
        typingFrequency: config.defaults?.typingFrequency,
        inputEngine: config.apps?.ios?.inputEngine,
        tapStrategy: config.apps?.ios?.tapStrategy,
        screenshotFormat: config.apps?.ios?.screenshotFormat,
        hidBinaryPath: config.apps?.ios?.hidBinaryPath
          ? resolveFromConfig(config.apps.ios.hidBinaryPath)
          : undefined,
        hidSourcePath: config.apps?.ios?.hidSourcePath
          ? resolveFromConfig(config.apps.ios.hidSourcePath)
          : undefined,
        warmSessionId: reuseSession ? conn.warmSessionId : undefined,
        onSessionCreated: reuseSession
          ? (sessionId) =>
              updateWarmDaemonSession("wda", deviceId, sessionId, bundleId, warmDaemons?.stateFile)
          : undefined,
      }),
    );
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());

    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => Effect.runPromise(driver.killApp("")),
            () => bridge?.disconnect() ?? Promise.resolve(),
            () => conn.cleanup?.() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "ios",
          mode: "local",
          deviceId,
        },
      },
      engineConfig: buildEngineConfig(
        bundleId,
        "ios",
        parseIOSHierarchy,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
        deviceInfo.driverType,
      ),
    };
  };

  const connectPhysicalRuntime = async (
    physicalDevice: { udid: string; name: string },
    allowSimulatorFallback: boolean,
  ): Promise<RuntimeResult | null> => {
    let conn: { host: string; port: number; cleanup?: () => void } | undefined;

    try {
      console.log(`Found physical iOS device: ${physicalDevice.name} (${physicalDevice.udid})`);
      if (iosAppPath && bundleId) {
        ensureAppInstalled({
          udid: physicalDevice.udid,
          bundleId,
          appPath: resolveFromConfig(iosAppPath),
          isPhysicalDevice: true,
        });
      }

      if (signing?.teamId) {
        const { setupWDAForDevice } = await import("../drivers/wda/installer.js");
        const wdaPort = allocatePort(8100);
        conn = await setupWDAForDevice(
          physicalDevice.udid,
          wdaPort,
          signing.teamId,
          signing.signingIdentity,
          { warm: warmDaemons?.enabled, daemonStateFile: warmDaemons?.stateFile },
        );
      } else {
        conn = connectPhysicalDevice(physicalDevice.udid);
      }

      return await createIOSRuntime(physicalDevice.udid, conn);
    } catch (e) {
      if (conn?.cleanup) {
        try {
          await conn.cleanup();
        } catch (cleanupError) {
          console.warn(
            `Failed to clean up physical device tunnel: ${cleanupError instanceof Error ? cleanupError.message : cleanupError}`,
          );
        }
      }

      if (!allowSimulatorFallback) {
        await bridge?.disconnect().catch(() => {});
        console.log(
          `iOS setup failed for device ${physicalDevice.udid}: ${e instanceof Error ? e.message : e}`,
        );
        return null;
      }

      console.log(
        `Physical device setup failed (${physicalDevice.name}): ${e instanceof Error ? e.message : e}. Falling back to simulator.`,
      );
      return null;
    }
  };

  // If a specific simulator was targeted, use it directly
  if (targetDevice?.platform === "ios" && targetDevice.type === "simulator") {
    if (iosAppPath && bundleId) {
      ensureAppInstalled({
        udid: targetDevice.id,
        bundleId,
        appPath: resolveFromConfig(iosAppPath),
        isPhysicalDevice: false,
      });
    }
    const wdaPort = allocatePort(8100);
    try {
      const conn = await setupWDA(targetDevice.id, wdaPort, {
        warm: warmDaemons?.enabled,
        daemonStateFile: warmDaemons?.stateFile,
      });
      return await createIOSRuntime(targetDevice.id, conn, targetDevice.id);
    } catch (e) {
      await bridge?.disconnect().catch(() => {});
      console.log(
        `iOS setup failed for device ${targetDevice.id}: ${e instanceof Error ? e.message : e}`,
      );
      return null;
    }
  }

  if (targetDevice?.platform === "ios" && targetDevice.type === "device") {
    return connectPhysicalRuntime({ udid: targetDevice.id, name: targetDevice.name }, false);
  }

  // Try physical device first, fall back to simulator
  const physicalDevice = firstIOSPhysicalDevice();
  if (physicalDevice) {
    const runtime = await connectPhysicalRuntime(physicalDevice, true);
    if (runtime) {
      return runtime;
    }
  }

  // Fall back to simulator
  const simulator = ensureIOSSimulator(bundleId);
  if (!simulator) {
    await bridge?.disconnect().catch(() => {});
    console.log("No iOS simulator or physical device available. Skipping ios platform.");
    return null;
  }
  if (iosAppPath && bundleId) {
    ensureAppInstalled({
      udid: simulator.udid,
      bundleId,
      appPath: resolveFromConfig(iosAppPath),
      isPhysicalDevice: false,
    });
  }
  const wdaPort = allocatePort(8100);
  try {
    const conn = await setupWDA(simulator.udid, wdaPort, {
      warm: warmDaemons?.enabled,
      daemonStateFile: warmDaemons?.stateFile,
    });
    return await createIOSRuntime(simulator.udid, conn, simulator.udid);
  } catch (e) {
    await bridge?.disconnect().catch(() => {});
    console.log(`iOS setup failed on ${simulator.name}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

export async function buildLocalHarmonyRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const [
    { createHarmonyDriver, parseHarmonyLayout },
    { firstHarmonyTarget, hdcInstall, hdcRport, hdcRportRemove },
  ] = await Promise.all([import("../drivers/harmony/index.js"), import("../device/harmony.js")]);

  const harmonyCfg = config.apps?.harmonyos;
  const bundleName = harmonyCfg?.bundleId ?? harmonyCfg?.packageName ?? "";
  const customAdapter = resolveDriverAdapter("harmonyos");
  if (customAdapter) {
    const bridge = await maybeStartBridge(harmonyCfg?.bridge, config.execution?.bridge);
    const handle = await customAdapter.create({
      platform: "harmonyos",
      appId: bundleName,
      config,
      domChannel: bridge,
      resolvePath: resolveFromConfig,
    });
    const driver =
      bridge && !handle.driver.domChannel
        ? { ...handle.driver, domChannel: bridge }
        : handle.driver;
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => handle.cleanup(),
            () => bridge?.disconnect() ?? Promise.resolve(),
          ),
        metadata: {
          platform: "harmonyos",
          mode: "local",
          adapter: customAdapter.name,
          ...handle.metadata,
        },
      },
      engineConfig: buildEngineConfig(
        bundleName,
        "harmonyos",
        handle.parseHierarchy ?? parseHarmonyLayout,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
        deviceInfo.driverType,
      ),
    };
  }

  const target =
    (targetDevice?.platform === "harmonyos" ? targetDevice.id : undefined) ??
    harmonyCfg?.hdcTarget ??
    firstHarmonyTarget();
  if (!target) {
    console.log("No HarmonyOS target found via `hdc list targets`. Skipping harmonyos platform.");
    return null;
  }

  if (harmonyCfg?.appPath) {
    try {
      hdcInstall(target, resolveFromConfig(harmonyCfg.appPath));
    } catch (e) {
      console.log(
        `Warning: HarmonyOS HAP install failed on ${target}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  const bridge = await maybeStartBridge(harmonyCfg?.bridge, config.execution?.bridge);
  const reversedBridgePort = bridge?.port ?? null;
  if (reversedBridgePort !== null) {
    try {
      hdcRport(target, reversedBridgePort, reversedBridgePort);
    } catch {
      // Best-effort — emulator may still reach host directly
    }
  }

  try {
    const driver = await Effect.runPromise(
      createHarmonyDriver(target, bundleName, {
        abilityName: harmonyCfg?.abilityName,
        webDebuggingPort: harmonyCfg?.webDebuggingPort ?? harmonyCfg?.cdpPort,
        domChannel: bridge,
      }),
    );
    const deviceInfo = await Effect.runPromise(driver.getDeviceInfo());
    return {
      runtime: {
        driver,
        cleanup: () =>
          safeCleanup(
            () => Effect.runPromise(driver.killApp("")),
            () => bridge?.disconnect() ?? Promise.resolve(),
            () => {
              if (reversedBridgePort !== null) {
                hdcRportRemove(target, reversedBridgePort, reversedBridgePort);
              }
              return Promise.resolve();
            },
          ),
        metadata: {
          platform: "harmonyos",
          mode: "local",
          deviceId: target,
        },
      },
      engineConfig: buildEngineConfig(
        bundleName,
        "harmonyos",
        parseHarmonyLayout,
        config,
        {
          width: deviceInfo.screenWidth,
          height: deviceInfo.screenHeight,
        },
        deviceInfo.driverType,
      ),
    };
  } catch (e) {
    await bridge?.disconnect().catch(() => {});
    console.log(`HarmonyOS setup failed on ${target}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}
