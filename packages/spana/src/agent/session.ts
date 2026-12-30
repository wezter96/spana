import { ifDefined, ifTruthy } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type {
  RawDriverService,
  LaunchOptions,
  BrowserMockResponse,
  BrowserNetworkConditions,
  BrowserRouteMatcher,
  BrowserConsoleLog,
  BrowserJSError,
} from "../drivers/raw-driver.js";
import type { Platform, Selector, ExtendedSelector } from "../schemas/selector.js";
import type { Element } from "../schemas/element.js";
import { createPlaywrightDriver } from "../drivers/playwright.js";
import { createElectronCdpDriver } from "../drivers/electron-cdp.js";
import { createElectrobunDriver } from "../drivers/electrobun.js";
import { createUiAutomator2Driver } from "../drivers/uiautomator2/driver.js";
import { createWDADriver } from "../drivers/wda/driver.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import { parseAndroidHierarchy } from "../drivers/uiautomator2/pagesource.js";
import { parseIOSHierarchy } from "../drivers/wda/pagesource.js";
import { flattenElements } from "../smart/element-matcher.js";
import {
  createCoordinator,
  type BackUntilVisibleOptions,
  type DismissKeyboardOptions,
  type ScrollUntilVisibleOptions,
} from "../smart/coordinator.js";
import { setupUiAutomator2 } from "../drivers/uiautomator2/installer.js";
import { setupWDA } from "../drivers/wda/installer.js";
import { allocateFreePort } from "../core/port-allocator.js";
import { firstAndroidDevice } from "../device/android.js";
import {
  bootSimulator,
  connectPhysicalDevice,
  firstIOSPhysicalDevice,
  firstIOSSimulatorWithApp,
} from "../device/ios.js";
import { findDeviceById } from "../device/discover.js";
import type { BrowserName, ProvConfig, StorybookConfig } from "../schemas/config.js";
import { buildStorybookUrl, type StorybookOpenOptions } from "../api/storybook.js";
import { createPromiseApp, type PromiseApp } from "../api/app.js";

export type Direction = "up" | "down" | "left" | "right";

export interface ConnectOptions {
  platform: Platform;
  device?: string | undefined; // device ID override
  baseUrl?: string | undefined; // for web
  packageName?: string | undefined; // for android
  bundleId?: string | undefined; // for ios
  headless?: boolean | undefined; // for web (default true)
  browser?: BrowserName | undefined; // for web (default chromium)
  storageState?: string | undefined; // for web
  verboseLogging?: boolean | undefined; // for web
  storybook?: StorybookConfig; // for web
  entry?: string; // for electron
  executablePath?: string; // for electron / electrobun
  cdpUrl?: string | undefined; // for electron / electrobun
  cdpPort?: number; // for electron / electrobun
  renderer?: "native" | "cef"; // for electrobun
}

export interface SuggestedSelector {
  suggestedSelector: Selector;
  elementType?: string | undefined;
  text?: string | undefined;
  accessibilityLabel?: string | undefined;
  bounds: { x: number; y: number; width: number; height: number };
  id?: string | undefined;
}

type CleanupFn = () => void | Promise<void>;

export class Session {
  private driver: RawDriverService;
  private appId: string;
  readonly platform: Platform;
  private parse: (raw: string) => Element;
  private cleanups: CleanupFn[];
  private storybook: StorybookConfig | undefined;
  private coordinatorPromise: Promise<ReturnType<typeof createCoordinator>> | undefined;

  constructor(
    driver: RawDriverService,
    platform: Platform,
    parse: (raw: string) => Element,
    appId = "",
    cleanups: CleanupFn[] = [],
    storybook?: StorybookConfig,
  ) {
    this.driver = driver;
    this.platform = platform;
    this.parse = parse;
    this.appId = appId;
    this.cleanups = cleanups;
    this.storybook = storybook;
  }

  private async coordinator() {
    this.coordinatorPromise ??= runEffectPromise(this.driver.getDeviceInfo).then((info) =>
      createCoordinator(this.driver, {
        parse: this.parse,
        screenWidth: info.screenWidth,
        screenHeight: info.screenHeight,
      }),
    );
    const pending = this.coordinatorPromise;

    try {
      return await pending;
    } catch (error) {
      if (this.coordinatorPromise === pending) this.coordinatorPromise = undefined;
      throw error;
    }
  }

  private appPromise: Promise<PromiseApp> | undefined;

  /** The flow `app` for this session, so MCP steps run with the same waits as an exported `.flow.ts`. */
  async flowApp(): Promise<PromiseApp> {
    return this.app();
  }

  // Reuse the flow `app` implementation for queries and helpers the Session does not implement itself.
  private async app(): Promise<PromiseApp> {
    this.appPromise ??= runEffectPromise(this.driver.getDeviceInfo).then((info) =>
      createPromiseApp(
        this.driver,
        this.appId,
        { parse: this.parse, screenWidth: info.screenWidth, screenHeight: info.screenHeight },
        undefined,
        {
          platform: this.platform,
          ...ifDefined(this.storybook, (defined) => ({ storybook: defined })),
        },
      ),
    );
    const pending = this.appPromise;

    try {
      return await pending;
    } catch (error) {
      if (this.appPromise === pending) this.appPromise = undefined;
      throw error;
    }
  }

  // Hierarchy & selectors

  async hierarchy(): Promise<Element> {
    const raw = await runEffectPromise(this.driver.dumpHierarchy);
    return this.parse(raw);
  }

  async selectors(): Promise<SuggestedSelector[]> {
    const root = await this.hierarchy();
    const all = flattenElements(root);

    return all
      .filter((el) => el.visible !== false && (el.id || el.text || el.accessibilityLabel))
      .map((el) => {
        let suggestedSelector: Selector;
        if (el.id) {
          suggestedSelector = { testID: el.id };
        } else if (el.accessibilityLabel) {
          suggestedSelector = { accessibilityLabel: el.accessibilityLabel };
        } else if (el.text) {
          suggestedSelector = { text: el.text };
        } else {
          suggestedSelector = el.text ?? "";
        }

        return {
          suggestedSelector,
          elementType: el.elementType,
          text: el.text,
          accessibilityLabel: el.accessibilityLabel,
          bounds: el.bounds,
          id: el.id,
        };
      });
  }

  // Touch actions

  async tap(selector: ExtendedSelector): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.tap(selector, { timeout: 0 })); // one try, no wait
  }

  async tapXY(x: number, y: number): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.tapXY(x, y));
  }

  async doubleTap(selector: ExtendedSelector): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.doubleTap(selector, { timeout: 0 })); // one try, no wait
  }

  async longPress(selector: ExtendedSelector, opts?: { duration?: number }): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.longPress(selector, opts?.duration, { timeout: 0 })); // one try, no wait
  }

  async longPressXY(x: number, y: number, opts?: { duration?: number }): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.longPressXY(x, y, opts?.duration));
  }

  // Gestures

  async swipe(direction: Direction, opts?: { duration?: number }): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.swipe(direction, opts));
  }

  async scroll(direction: Direction): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.scroll(direction));
  }

  async scrollUntilVisible(
    selector: ExtendedSelector,
    opts?: ScrollUntilVisibleOptions,
  ): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.scrollUntilVisible(selector, opts));
  }

  async backUntilVisible(
    selector: ExtendedSelector,
    opts?: BackUntilVisibleOptions,
  ): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.backUntilVisible(selector, opts));
  }

  // Text input

  async inputText(text: string): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.inputText(text));
  }

  async pressKey(key: string): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.pressKey(key));
  }

  async hideKeyboard(): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.hideKeyboard());
  }

  async dismissKeyboard(opts?: DismissKeyboardOptions): Promise<void> {
    const coordinator = await this.coordinator();
    await runEffectPromise(coordinator.dismissKeyboard(opts));
  }

  // App lifecycle

  async launch(opts?: LaunchOptions): Promise<void> {
    await runEffectPromise(this.driver.launchApp(this.appId, opts));
  }

  async stop(): Promise<void> {
    await runEffectPromise(this.driver.stopApp(this.appId));
  }

  async kill(): Promise<void> {
    await runEffectPromise(this.driver.killApp(this.appId));
  }

  async clearState(): Promise<void> {
    await runEffectPromise(this.driver.clearAppState(this.appId));
  }

  // Navigation

  async openLink(url: string): Promise<void> {
    await runEffectPromise(this.driver.openLink(url));
  }

  async openStory(storyId: string, opts?: StorybookOpenOptions): Promise<void> {
    if (this.platform !== "web") {
      throw new DriverError({ message: "openStory() is only supported on the web platform" });
    }

    const url = buildStorybookUrl(storyId, opts, {
      appBaseUrl: this.appId,
      storybook: this.storybook,
    });
    await runEffectPromise(this.driver.openLink(url));
  }

  async back(): Promise<void> {
    await runEffectPromise(this.driver.back);
  }

  // Queries

  async screenshot(): Promise<Uint8Array> {
    return runEffectPromise(this.driver.takeScreenshot);
  }

  async evaluate<T = unknown>(
    fn: ((...args: never[]) => T) | string,
    ...args: unknown[]
  ): Promise<T> {
    return runEffectPromise(this.driver.evaluate<T>(fn, ...args));
  }

  async mockNetwork(matcher: BrowserRouteMatcher, response: BrowserMockResponse): Promise<void> {
    const effect =
      this.driver.mockNetwork?.(matcher, response) ??
      Effect.fail(
        new DriverError({
          message: `mockNetwork() is not supported on ${this.platform} with the current driver`,
        }),
      );
    await runEffectPromise(effect);
  }

  async blockNetwork(matcher: BrowserRouteMatcher): Promise<void> {
    const effect =
      this.driver.blockNetwork?.(matcher) ??
      Effect.fail(
        new DriverError({
          message: `blockNetwork() is not supported on ${this.platform} with the current driver`,
        }),
      );
    await runEffectPromise(effect);
  }

  async clearNetworkMocks(): Promise<void> {
    const effect =
      this.driver.clearNetworkMocks?.() ??
      Effect.fail(
        new DriverError({ message: "clearNetworkMocks() is only supported on the web platform" }),
      );
    await runEffectPromise(effect);
  }

  async setNetworkConditions(conditions: BrowserNetworkConditions): Promise<void> {
    const effect =
      this.driver.setNetworkConditions?.(conditions) ??
      Effect.fail(
        new DriverError({
          message: "setNetworkConditions() is only supported on the web platform",
        }),
      );
    await runEffectPromise(effect);
  }

  async saveCookies(path: string): Promise<void> {
    const effect =
      this.driver.saveCookies?.(path) ??
      Effect.fail(
        new DriverError({ message: "saveCookies() is only supported on the web platform" }),
      );
    await runEffectPromise(effect);
  }

  async loadCookies(path: string): Promise<void> {
    const effect =
      this.driver.loadCookies?.(path) ??
      Effect.fail(
        new DriverError({ message: "loadCookies() is only supported on the web platform" }),
      );
    await runEffectPromise(effect);
  }

  async saveAuthState(path: string): Promise<void> {
    const effect =
      this.driver.saveAuthState?.(path) ??
      Effect.fail(
        new DriverError({ message: "saveAuthState() is only supported on the web platform" }),
      );
    await runEffectPromise(effect);
  }

  async loadAuthState(path: string): Promise<void> {
    const effect =
      this.driver.loadAuthState?.(path) ??
      Effect.fail(
        new DriverError({ message: "loadAuthState() is only supported on the web platform" }),
      );
    await runEffectPromise(effect);
  }

  watch() {
    if (!this.driver.watch) throw new Error("This driver does not support log checkpoints");
    return this.driver.watch();
  }

  async getConsoleLogs(): Promise<BrowserConsoleLog[]> {
    const effect =
      this.driver.getConsoleLogs?.() ??
      Effect.fail(
        new DriverError({ message: "getConsoleLogs() is only supported on the web platform" }),
      );
    return runEffectPromise(effect);
  }

  async getJSErrors(): Promise<BrowserJSError[]> {
    const effect =
      this.driver.getJSErrors?.() ??
      Effect.fail(
        new DriverError({ message: "getJSErrors() is only supported on the web platform" }),
      );
    return runEffectPromise(effect);
  }

  // Delegated to the flow `app` API

  async getText(...a: Parameters<PromiseApp["getText"]>) {
    return (await this.app()).getText(...a);
  }
  async getAttribute(...a: Parameters<PromiseApp["getAttribute"]>) {
    return (await this.app()).getAttribute(...a);
  }
  async isVisible(...a: Parameters<PromiseApp["isVisible"]>) {
    return (await this.app()).isVisible(...a);
  }
  async isEnabled(...a: Parameters<PromiseApp["isEnabled"]>) {
    return (await this.app()).isEnabled(...a);
  }
  async pinch(...a: Parameters<PromiseApp["pinch"]>) {
    return (await this.app()).pinch(...a);
  }
  async zoom(...a: Parameters<PromiseApp["zoom"]>) {
    return (await this.app()).zoom(...a);
  }
  async multiTouch(...a: Parameters<PromiseApp["multiTouch"]>) {
    return (await this.app()).multiTouch(...a);
  }
  async downloadFile(...a: Parameters<PromiseApp["downloadFile"]>) {
    return (await this.app()).downloadFile(...a);
  }
  async uploadFile(...a: Parameters<PromiseApp["uploadFile"]>) {
    return (await this.app()).uploadFile(...a);
  }
  async newTab(...a: Parameters<PromiseApp["newTab"]>) {
    return (await this.app()).newTab(...a);
  }
  async switchToTab(...a: Parameters<PromiseApp["switchToTab"]>) {
    return (await this.app()).switchToTab(...a);
  }
  async closeTab() {
    return (await this.app()).closeTab();
  }
  async getTabIds() {
    return (await this.app()).getTabIds();
  }
  async getHAR() {
    return (await this.app()).getHAR();
  }
  async getContexts() {
    return (await this.app()).getContexts();
  }
  async getCurrentContext() {
    return (await this.app()).getCurrentContext();
  }
  async switchToContext(...a: Parameters<PromiseApp["switchToContext"]>) {
    return (await this.app()).switchToContext(...a);
  }
  async switchToWebView() {
    return (await this.app()).switchToWebView();
  }
  async switchToNativeApp() {
    return (await this.app()).switchToNativeApp();
  }

  // Lifecycle

  async disconnect(): Promise<void> {
    try {
      await runEffectPromise(this.driver.killApp(""));
    } catch {
      // ignore
    }
    await Promise.all(
      this.cleanups.map(async (cleanup) => {
        try {
          await cleanup();
        } catch {
          /* ignore */
        }
      }),
    );
  }
}

async function connectWeb(opts: ConnectOptions): Promise<Session> {
  const baseUrl = opts.baseUrl ?? "http://localhost:3000";
  const driver = await runEffectPromise(
    createPlaywrightDriver({
      browser: opts.browser,
      headless: opts.headless ?? true,
      baseUrl,
      storageState: opts.storageState,
      verboseLogging: opts.verboseLogging,
    }),
  );
  await runEffectPromise(driver.launchApp(baseUrl));
  return new Session(driver, "web", parseWebHierarchy, baseUrl, [], opts.storybook);
}

function resolveAndroidDevice(deviceId?: string) {
  if (!deviceId) {
    const device = firstAndroidDevice();
    if (!device) throw new Error("No Android device connected");
    return device;
  }
  const found = findDeviceById(deviceId);
  if (!found || found.platform !== "android") {
    throw new Error(`Android device not found: ${deviceId}`);
  }
  return {
    serial: found.id,
    state: "device" as const,
    type: found.type === "emulator" ? ("emulator" as const) : ("device" as const),
  };
}

async function connectAndroid(opts: ConnectOptions): Promise<Session> {
  const device = resolveAndroidDevice(opts.device);
  const hostPort = await allocateFreePort(8200);
  const conn = await setupUiAutomator2(device.serial, hostPort);
  const packageName = opts.packageName ?? "";
  const driver = await runEffectPromise(
    createUiAutomator2Driver(conn.host, conn.port, device.serial, packageName),
  );
  return new Session(driver, "android", parseAndroidHierarchy, packageName, [conn.cleanup]);
}

async function connectIOSPhysical(udid: string, bundleId: string): Promise<Session> {
  const conn = await connectPhysicalDevice(udid);
  const driver = await runEffectPromise(createWDADriver(conn.host, conn.port, bundleId));
  return new Session(driver, "ios", parseIOSHierarchy, bundleId, [conn.cleanup]);
}

async function connectIOSSimulator(
  sim: { udid: string; state: string },
  bundleId: string,
): Promise<Session> {
  if (sim.state !== "Booted") bootSimulator(sim.udid);
  const wdaPort = await allocateFreePort(8100);
  const conn = await setupWDA(sim.udid, wdaPort);
  const driver = await runEffectPromise(createWDADriver(conn.host, conn.port, bundleId, sim.udid));
  return new Session(driver, "ios", parseIOSHierarchy, bundleId, [conn.cleanup]);
}

function resolveExplicitIOSTarget(deviceId?: string) {
  if (!deviceId) return null;
  const target = findDeviceById(deviceId);
  if (!target || target.platform !== "ios") {
    throw new Error(`iOS device not found: ${deviceId}`);
  }
  return target;
}

async function connectIOS(opts: ConnectOptions): Promise<Session> {
  const bundleId = opts.bundleId ?? "";
  const target = resolveExplicitIOSTarget(opts.device);

  if (target?.type === "device") {
    return connectIOSPhysical(target.id, bundleId);
  }

  const sim =
    target?.type === "simulator"
      ? { udid: target.id, state: target.state === "Booted" ? "Booted" : "Shutdown" }
      : firstIOSSimulatorWithApp(bundleId);

  if (sim) return connectIOSSimulator(sim, bundleId);

  const physicalDevice = firstIOSPhysicalDevice();
  if (physicalDevice) return connectIOSPhysical(physicalDevice.udid, bundleId);

  throw new Error("No iOS simulator or physical device available");
}

async function connectElectron(opts: ConnectOptions): Promise<Session> {
  const driver = await runEffectPromise(
    createElectronCdpDriver({
      entry: opts.entry,
      executablePath: opts.executablePath,
      cdpUrl: opts.cdpUrl,
      cdpPort: opts.cdpPort,
      url: opts.baseUrl,
    }),
  );
  return new Session(
    driver,
    "electron",
    parseWebHierarchy,
    opts.baseUrl ?? opts.entry ?? "electron",
    [],
  );
}

async function connectElectrobun(opts: ConnectOptions): Promise<Session> {
  const driver = await runEffectPromise(
    createElectrobunDriver({
      ...ifDefined(opts.executablePath, (value) => ({ executablePath: value })),
      ...ifDefined(opts.cdpUrl, (value) => ({ cdpUrl: value })),
      ...ifDefined(opts.cdpPort, (value) => ({ cdpPort: value })),
      ...ifDefined(opts.renderer, (value) => ({ renderer: value })),
      ...ifDefined(opts.baseUrl, (value) => ({ url: value })),
    }),
  );
  return new Session(driver, "electrobun", parseWebHierarchy, opts.baseUrl ?? "electrobun", []);
}

/** Connect to a device and create a persistent session */
export async function connect(opts: ConnectOptions): Promise<Session> {
  switch (opts.platform) {
    case "web":
      return connectWeb(opts);
    case "android":
      return connectAndroid(opts);
    case "ios":
      return connectIOS(opts);
    case "electron":
      return connectElectron(opts);
    case "electrobun":
      return connectElectrobun(opts);
    case "harmonyos":
    case "macos":
    case "windows":
    case "linux":
    case "wasm":
    case "tvos":
    case "android-tv":
      throw new Error(`Unsupported platform: ${opts.platform}`);
  }
  throw new Error("Unsupported platform");
}

/**
 * Web session for `spana mcp`. With `cdpUrl` it attaches to an already open browser and drives its
 * current tab in the default context (the user's logins; disconnect leaves the browser and tabs open).
 * Without it, it builds the browser the way `spana test` does from the config (Direct CDP engine by
 * default, `chromiumSandbox`, `warmBrowser`, …). Tool arguments override the config.
 */
export async function connectWebForMcp(config: ProvConfig, opts: ConnectOptions): Promise<Session> {
  const configUrl = config.apps?.web?.url;
  // A function url (per-worker resolver) only makes sense for the test runner.
  const baseUrl =
    opts.baseUrl ??
    (typeof configUrl === "string" ? configUrl : undefined) ??
    "http://localhost:3000";
  if (opts.cdpUrl) {
    const { makeLightweightCdpDriver } = await import("../drivers/cdp-browser.js");
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: opts.cdpUrl,
        baseUrl,
        engineLabel: "cdp",
        useBrowserContexts: false,
      }),
    );
    if (opts.baseUrl) await runEffectPromise(driver.launchApp(opts.baseUrl));
    return new Session(
      driver,
      "web",
      parseWebHierarchy,
      baseUrl,
      [],
      config.execution?.web?.storybook,
    );
  }
  const { buildWebRuntime } = await import("../runtime/local.js");
  const merged: ProvConfig = {
    ...config,
    apps: { ...config.apps, web: { ...config.apps?.web, url: baseUrl } },
    execution: {
      ...config.execution,
      web: {
        ...config.execution?.web,
        headless: opts.headless ?? config.execution?.web?.headless ?? true,
        // An agent session should not leave a browser running for the daemon's idle TTL; opt in with warmBrowser.
        warmBrowser: config.execution?.web?.warmBrowser ?? false,
        ...ifTruthy(opts.browser, (v) => ({ browser: v })),
      },
    },
  };
  const { runtime } = await buildWebRuntime(merged);
  await runEffectPromise(runtime.driver.launchApp(baseUrl));
  return new Session(
    runtime.driver,
    "web",
    parseWebHierarchy,
    baseUrl,
    [() => runtime.cleanup()],
    config.execution?.web?.storybook,
  );
}
