/**
 * Which web engine a config asks for, and how its browser is launched. It loads each launcher on
 * demand, so the CLI can start the browser before it loads the runner and the drivers.
 */
import { createRequire } from "node:module";
import type { Browser } from "playwright-core";
import { ifDefined, optionalItems, whenItems } from "../core/compact.js";
import { handledByLaterAwait } from "../core/rejections.js";
import { launchBloodBrowser } from "../drivers/blood-browser.js";
import type {
  DirectCdpBrowserHandle,
  DirectCdpBrowserLaunchOptions,
} from "../drivers/cdp-browser-launch.js";
import { resolveChromiumGpuArgs } from "../drivers/wasm-utils.js";
import type { ProvConfig, WebExecutionConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";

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
 *   when no Playwright-only features (`wsEndpoint`, `channel`) are requested; selects `"bidi"`
 *   for Firefox when `playwright-core` is not installed and no `wsEndpoint`/`channel` is set;
 *   and falls back seamlessly to `"playwright"` otherwise.
 * - Explicit `"cdp"`, `"bidi"`, `"safaridriver"`, `"playwright"`, or `"lightpanda"` is respected verbatim.
 * - `browser: "safari"` resolves to `"safaridriver"` when `engine` is omitted or `"auto"`.
 */
export function resolveWebEngine(
  config: ProvConfig,
): "playwright" | "cdp" | "lightpanda" | "bidi" | "safaridriver" {
  const webExecution = config.execution?.web;
  const requested = webExecution?.engine;
  if (
    webExecution?.cdpPipe &&
    ((requested && requested !== "auto" && requested !== "cdp") ||
      (webExecution.browser && webExecution.browser !== "chromium") ||
      webExecution.wsEndpoint ||
      webExecution.channel)
  ) {
    throw new Error("cdpPipe requires Direct CDP with Chromium");
  }
  // obscura and blood-browser are driven over the Direct CDP path; only launch differs (launchWebCdpBrowser).
  if (requested === "obscura" || requested === "blood-browser") return "cdp";
  if (
    requested === "cdp" ||
    requested === "lightpanda" ||
    requested === "playwright" ||
    requested === "bidi" ||
    requested === "safaridriver"
  ) {
    return requested;
  }
  const browser = webExecution?.browser ?? "chromium";
  if (browser === "safari") return "safaridriver";
  // artifacts.har works on Direct CDP since 0.26 (Network-event HAR, with response bodies).
  const needsPlaywrightOnly = Boolean(webExecution?.wsEndpoint || webExecution?.channel);
  if (browser === "firefox" && !needsPlaywrightOnly && !isPlaywrightCoreAvailable()) {
    return "bidi";
  }
  // Omitted means "auto" since 0.22: Direct CDP for Chromium unless the config needs Playwright.
  // (0.21 kept Playwright whenever playwright-core was installed.)
  return browser === "chromium" && !needsPlaywrightOnly ? "cdp" : "playwright";
}

export const isObscura = (config: ProvConfig) => config.execution?.web?.engine === "obscura";
export const isBloodBrowser = (config: ProvConfig) =>
  config.execution?.web?.engine === "blood-browser";

/** Load the launcher first, so that a large import started right after the launch does not delay it. */
export async function loadWebLauncher(config: ProvConfig): Promise<void> {
  if (resolveWebEngine(config) !== "cdp" || isBloodBrowser(config)) return;
  await (isObscura(config)
    ? import("../drivers/obscura.js")
    : import("../drivers/cdp-browser-launch.js"));
}

/** Launch the browser behind the Direct CDP engine: blood-browser, obscura, or Chromium. */
export async function launchWebCdpBrowser(
  config: ProvConfig,
  options: DirectCdpBrowserLaunchOptions,
): Promise<DirectCdpBrowserHandle> {
  if (isBloodBrowser(config)) {
    return launchBloodBrowser({
      ...ifDefined(options.launchTimeout, (defined) => ({ launchTimeout: defined })),
      ...ifDefined(options.executablePath, (defined) => ({ executablePath: defined })),
      ...ifDefined(options.args, (defined) => ({ args: defined })),
    });
  }
  if (!isObscura(config)) {
    const { launchDirectCdpBrowser } = await import("../drivers/cdp-browser-launch.js");
    return launchDirectCdpBrowser(options);
  }
  const { launchObscura } = await import("../drivers/obscura.js");
  return launchObscura({
    ...ifDefined(options.launchTimeout, (defined) => ({ launchTimeout: defined })),
    ...ifDefined(config.execution?.web?.caCertPath, (defined) => ({ caCertPath: defined })),
  });
}

export function buildCdpLaunchOptions(
  config: ProvConfig,
  overrides: {
    warmBrowser: boolean;
    warmBrowserScope?: string;
    includeDaemonStateFile?: boolean;
  },
): DirectCdpBrowserLaunchOptions {
  const webExecution = config.execution?.web;
  return {
    ...ifDefined(webExecution?.executablePath, (defined) => ({ executablePath: defined })),
    ...ifDefined(webExecution?.chromiumBinary, (defined) => ({ chromiumBinary: defined })),
    headless: webExecution?.headless ?? true,
    ...ifDefined(webExecution?.chromiumSandbox, (defined) => ({ chromiumSandbox: defined })),
    ...ifDefined(webExecution?.gpu, (defined) => ({ gpu: defined })),
    webgpu: webExecution?.webgpu,
    extensions: webExecution?.extensions,
    args: webExecution?.args,
    launchTimeout: webExecution?.launchTimeout,
    pipe: webExecution?.cdpPipe ?? false,
    warmBrowser: !webExecution?.cdpPipe && overrides.warmBrowser,
    ...(overrides.warmBrowserScope !== undefined
      ? { warmBrowserScope: overrides.warmBrowserScope }
      : {}),
    ...(overrides.includeDaemonStateFile
      ? { daemonStateFile: config.execution?.warmDaemons?.stateFile }
      : {}),
  };
}

export interface PrelaunchedWebBrowser {
  browserPromise: Promise<Browser | undefined>;
  ownsBrowser: boolean;
  /** Populated when `execution.web.engine === "cdp"` speculatively launches direct Chromium. */
  cdpBrowserPromise?: Promise<DirectCdpBrowserHandle>;
}

/**
 * Whether the Direct CDP engine keeps a warm Chromium across runs. Default: on for local headless
 * runs, off in CI (`CI` set), under test runners (`NODE_ENV=test`), when headed and in the worker
 * processes of `--processes` (unless `warmBrowserScope` names them). A warm browser is stopped after
 * the idle TTL (`SPANA_DAEMON_IDLE_TTL_MS`, default 30 min).
 */
export function resolveCdpWarmBrowser(config: ProvConfig): boolean {
  if (config.execution?.web?.cdpPipe) return false;
  if (isObscura(config) || isBloodBrowser(config)) return false; // started per run and always stopped by its owner
  const explicit = config.execution?.web?.warmBrowser ?? config.execution?.warmDaemons?.enabled;
  if (explicit !== undefined) return explicit;
  // Headed runs stay cold: a warm window would stay open on screen for the idle TTL.
  if (config.execution?.web?.headless === false) return false;
  if (process.env["SPANA_WORKER_PROCESS"] && !config.execution?.web?.warmBrowserScope) return false;
  return !process.env["CI"] && process.env["NODE_ENV"] !== "test";
}

export function resolvePlaywrightWarmBrowser(config: ProvConfig): boolean {
  const webExecution = config.execution?.web;
  const enabled = webExecution?.warmBrowser ?? config.execution?.warmDaemons?.enabled ?? false;
  return enabled && (webExecution?.browser ?? "chromium") === "chromium";
}

export function resolveSingleWarmScope(webExecution?: WebExecutionConfig): string | undefined {
  return webExecution?.warmBrowserScope ? `${webExecution.warmBrowserScope}-w0` : undefined;
}

function speculativelyPrelaunchCdpBrowser(config: ProvConfig): PrelaunchedWebBrowser | undefined {
  const webExecution = config.execution?.web;
  if (webExecution?.cdpUrl) return undefined;
  const useWarm = resolveCdpWarmBrowser(config);
  const cdpBrowserPromise = launchWebCdpBrowser(
    config,
    buildCdpLaunchOptions(config, {
      warmBrowser: useWarm,
      ...ifDefined(resolveSingleWarmScope(webExecution), (value) => ({ warmBrowserScope: value })),
      includeDaemonStateFile: true,
    }),
  );
  cdpBrowserPromise.catch(handledByLaterAwait);
  return {
    browserPromise: Promise.resolve(undefined),
    ownsBrowser: !useWarm,
    cdpBrowserPromise,
  };
}

async function resolvePlaywrightPrelaunchPromise(
  webExecution: WebExecutionConfig | undefined,
  useWarm: boolean,
): Promise<Browser> {
  const playwright = await import("../drivers/playwright.js");
  if (webExecution?.wsEndpoint) {
    return playwright.connectPlaywrightOverWS(webExecution.wsEndpoint, webExecution.browser);
  }
  if (webExecution?.cdpUrl) {
    return playwright.connectPlaywrightOverCDP(webExecution.cdpUrl);
  }
  const headless = webExecution?.headless ?? true;
  if (useWarm) {
    return playwright
      .ensureWarmBrowserDaemon({
        headless,
        ...ifDefined(webExecution?.executablePath, (defined) => ({ executablePath: defined })),
        ...ifDefined(webExecution?.chromiumBinary, (defined) => ({ chromiumBinary: defined })),
        ...ifDefined(webExecution?.warmBrowserScope, (defined) => ({ warmBrowserScope: defined })),
      })
      .then((r) => r.browser);
  }
  const gpuArgs = whenItems(
    webExecution?.gpu || webExecution?.webgpu,
    resolveChromiumGpuArgs({
      headless,
      gpu: webExecution?.gpu,
      webgpu: webExecution?.webgpu,
    }),
  );
  return playwright.launchPlaywrightBrowser({
    ...ifDefined(webExecution?.browser, (defined) => ({ browser: defined })),
    headless,
    ...ifDefined(webExecution?.executablePath, (defined) => ({ executablePath: defined })),
    ...ifDefined(webExecution?.chromiumBinary, (defined) => ({ chromiumBinary: defined })),
    ...ifDefined(webExecution?.channel, (defined) => ({ channel: defined })),
    args: [...gpuArgs, ...optionalItems(webExecution?.args)],
  });
}

/**
 * Start launching (or connecting to a warm/CDP) browser immediately
 * so browser boot overlaps with flow discovery and TypeScript imports.
 */
export function speculativelyPrelaunchWebBrowser(
  config: ProvConfig,
): PrelaunchedWebBrowser | undefined {
  const engine = resolveWebEngine(config);
  if (engine === "lightpanda" || engine === "bidi" || engine === "safaridriver") return undefined;
  if (engine === "cdp") return speculativelyPrelaunchCdpBrowser(config);

  const webExecution = config.execution?.web;
  const useWarm = resolvePlaywrightWarmBrowser(config);
  const ownsBrowser = !useWarm && !webExecution?.cdpUrl && !webExecution?.wsEndpoint;
  const browserPromise = resolvePlaywrightPrelaunchPromise(webExecution, useWarm);

  // Prevent unhandled rejection if CLI exits early before awaiting
  browserPromise.catch(handledByLaterAwait);
  return { browserPromise, ownsBrowser };
}

/** Whether the run uses a browser on this machine; one that may be all cached gets none yet. */
export function willPrelaunchLocalWeb(
  config: ProvConfig,
  executionMode: string,
  platforms: ReadonlyArray<Platform>,
): boolean {
  return (
    executionMode === "local" &&
    platforms.includes("web") &&
    !config.execution?.resultCache?.enabled
  );
}
