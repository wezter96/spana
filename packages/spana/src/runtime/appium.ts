import { ifDefined } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { ProvConfig } from "../schemas/config.js";
import type { RuntimeResult } from "./types.js";
import { AppiumClient } from "../drivers/appium/client.js";
import { asOptString } from "../core/type-guards.js";
import { createAppiumAndroidDriver } from "../drivers/appium/android.js";
import { createAppiumIOSDriver } from "../drivers/appium/ios.js";
import { parseAndroidHierarchy } from "../drivers/uiautomator2/pagesource.js";
import { parseIOSHierarchy } from "../drivers/wda/pagesource.js";
import { detectProvider } from "../cloud/provider.js";
import { formatError } from "../errors.js";

function deleteSessionQuietly(client: AppiumClient): Promise<void> {
  return client.deleteSession().catch(() => {});
}

async function withSessionRollback<A>(client: AppiumClient, build: () => Promise<A>): Promise<A> {
  try {
    return await build();
  } catch (error) {
    await deleteSessionQuietly(client);
    throw error;
  }
}

export async function buildAppiumAndroidRuntime(
  config: ProvConfig,
  appiumUrl: string,
  caps: Record<string, unknown>,
): Promise<RuntimeResult> {
  const appId = asOptString(caps["appium:appPackage"]) ?? config.apps?.android?.packageName ?? "";
  const client = new AppiumClient(appiumUrl);
  await client.createSession({
    platformName: "Android",
    ...caps,
  });

  const { driver, deviceInfo } = await withSessionRollback(client, async () => {
    const nextDriver = await runEffectPromise(
      createAppiumAndroidDriver(client, appId || undefined),
    );
    return {
      driver: nextDriver,
      deviceInfo: await runEffectPromise(nextDriver.getDeviceInfo),
    };
  });

  const sessionId = client.getSessionId() ?? undefined;
  const sessionCaps = client.getSessionCaps();

  // Detect cloud provider
  const detectedProvider = detectProvider(appiumUrl);
  const providerName = detectedProvider?.name();

  return {
    runtime: {
      driver,
      cleanup: () => deleteSessionQuietly(client),
      metadata: {
        platform: "android",
        mode: "appium",
        ...ifDefined(sessionId, (defined) => ({ sessionId: defined })),
        sessionCaps,
        ...ifDefined(providerName, (defined) => ({ provider: defined })),
      },
    },
    engineConfig: {
      appId,
      platform: "android",
      driverType: "appium",
      coordinatorConfig: {
        parse: parseAndroidHierarchy,
        defaults: {
          ...ifDefined(config.defaults?.waitTimeout, (defined) => ({ timeout: defined })),
          ...ifDefined(config.defaults?.pollInterval, (defined) => ({ pollInterval: defined })),
          ...ifDefined(config.defaults?.settleTimeout, (defined) => ({ settleTimeout: defined })),
          ...ifDefined(config.defaults?.initialPollInterval, (defined) => ({
            initialPollInterval: defined,
          })),
        },
        waitForIdleTimeout: config.defaults?.waitForIdleTimeout,
        typingDelay: config.defaults?.typingDelay,
        hierarchyCacheTtl: config.defaults?.hierarchyCacheTtl,
        screenWidth: deviceInfo.screenWidth,
        screenHeight: deviceInfo.screenHeight,
      },
      autoLaunch: false, // Appium manages app lifecycle
      flowTimeout: config.defaults?.waitTimeout ? config.defaults.waitTimeout * 10 : 60_000,
      artifactConfig: config.artifacts,
      launchOptions: config.launchOptions,
      hooks: config.hooks,
      visualRegression: config.visualRegression,
      replayCache: config.replayCache,
      agent: config.agent,
    },
  };
}

export async function buildAppiumIOSRuntime(
  config: ProvConfig,
  appiumUrl: string,
  caps: Record<string, unknown>,
): Promise<RuntimeResult> {
  const appId = asOptString(caps["appium:bundleId"]) ?? config.apps?.ios?.bundleId ?? "";
  const client = new AppiumClient(appiumUrl);
  await client.createSession({
    platformName: "iOS",
    "appium:automationName": "XCUITest",
    ...caps,
  });

  // Raise XCTest snapshotMaxDepth above the stock limit of 60 so deeply
  // nested React Native hierarchies remain reachable by accessibilityIdentifier.
  // See https://github.com/appium/appium/issues/14825.
  const { driver, deviceInfo } = await withSessionRollback(client, async () => {
    const snapshotMaxDepth = config.defaults?.snapshotMaxDepth ?? 100;
    try {
      await client.request("POST", client.sessionPath("/appium/settings"), {
        settings: { snapshotMaxDepth },
      });
    } catch (e) {
      console.warn(`Failed to set snapshotMaxDepth (continuing): ${formatError(e)}`);
    }

    const nextDriver = await runEffectPromise(createAppiumIOSDriver(client));
    return {
      driver: nextDriver,
      deviceInfo: await runEffectPromise(nextDriver.getDeviceInfo),
    };
  });

  const sessionId = client.getSessionId() ?? undefined;
  const sessionCaps = client.getSessionCaps();

  // Detect cloud provider
  const detectedProvider = detectProvider(appiumUrl);
  const providerName = detectedProvider?.name();

  return {
    runtime: {
      driver,
      cleanup: () => deleteSessionQuietly(client),
      metadata: {
        platform: "ios",
        mode: "appium",
        ...ifDefined(sessionId, (defined) => ({ sessionId: defined })),
        sessionCaps,
        ...ifDefined(providerName, (defined) => ({ provider: defined })),
      },
    },
    engineConfig: {
      appId,
      platform: "ios",
      driverType: "appium",
      coordinatorConfig: {
        parse: parseIOSHierarchy,
        defaults: {
          ...ifDefined(config.defaults?.waitTimeout, (defined) => ({ timeout: defined })),
          ...ifDefined(config.defaults?.pollInterval, (defined) => ({ pollInterval: defined })),
          ...ifDefined(config.defaults?.settleTimeout, (defined) => ({ settleTimeout: defined })),
          ...ifDefined(config.defaults?.initialPollInterval, (defined) => ({
            initialPollInterval: defined,
          })),
        },
        waitForIdleTimeout: config.defaults?.waitForIdleTimeout,
        typingDelay: config.defaults?.typingDelay,
        hierarchyCacheTtl: config.defaults?.hierarchyCacheTtl,
        screenWidth: deviceInfo.screenWidth,
        screenHeight: deviceInfo.screenHeight,
      },
      autoLaunch: false, // Appium manages app lifecycle
      flowTimeout: config.defaults?.waitTimeout ? config.defaults.waitTimeout * 10 : 60_000,
      artifactConfig: config.artifacts,
      launchOptions: config.launchOptions,
      hooks: config.hooks,
      visualRegression: config.visualRegression,
      replayCache: config.replayCache,
      agent: config.agent,
    },
  };
}
