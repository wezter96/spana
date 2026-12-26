import { ifDefined } from "../core/compact.js";
import { createCloudProviderHelper, detectProvider } from "../cloud/provider.js";
import { type DiscoveredDevice, discoverDevices, findDeviceById } from "../device/discover.js";
import { formatError } from "../errors.js";
import { startLocalAppium } from "../runtime/appium-server.js";
import type { RuntimeHandle } from "../runtime/types.js";
import type { AppiumExecutionConfig, ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import type { TestCommandOptions } from "./test-command-types.js";

export type CloudHelper = Awaited<ReturnType<typeof createCloudProviderHelper>>;

export async function resolveTargetDevice(
  deviceId: string,
  platforms: Platform[],
  cliPlatforms: Platform[],
): Promise<
  { ok: true; device: DiscoveredDevice; platforms: Platform[] } | { ok: false; success: boolean }
> {
  const targetDevice = findDeviceById(deviceId);
  if (!targetDevice) {
    const available = discoverDevices(["web", "android", "ios"]);
    console.log(`Device "${deviceId}" not found. Available devices:`);
    for (const d of available) {
      console.log(`  ${d.id.padEnd(30)} ${d.platform.padEnd(8)} ${d.type}`);
    }
    return { ok: false, success: false };
  }
  const updatedPlatforms = cliPlatforms.length === 0 ? [targetDevice.platform] : [...platforms];
  if (!updatedPlatforms.includes(targetDevice.platform)) {
    console.log(
      `Device "${deviceId}" is ${targetDevice.platform}, but --platform ${updatedPlatforms.join(",")} was specified.`,
    );
    return { ok: false, success: false };
  }
  return { ok: true, device: targetDevice, platforms: updatedPlatforms };
}

export async function reportToCloudProvider(
  runtimes: RuntimeHandle[],
  appiumUrl: string,
  result: { failed: number },
  platforms: Platform[],
): Promise<void> {
  await Promise.all(
    runtimes.map(async (rt) => {
      const { mode, provider: providerName, sessionId, sessionCaps } = rt.metadata;
      if (mode !== "appium" || !providerName || !sessionId) return;
      const provider = detectProvider(appiumUrl);
      if (!provider) return;
      try {
        const meta: Record<string, string> = {};
        provider.extractMeta(sessionId, sessionCaps ?? {}, meta);
        await provider.reportResult(appiumUrl, meta, {
          passed: result.failed === 0,
          name: `spana ${platforms.join(",")}`,
        });
      } catch (e) {
        console.log(`Warning: Failed to report to ${providerName}: ${formatError(e)}`);
      }
    }),
  );
}

async function resolveAppiumServerUrl(
  opts: Pick<TestCommandOptions, "appiumUrl" | "appiumAutoStart">,
  appiumConfig: AppiumExecutionConfig,
  executionMode: string,
  addCleanup: (fn: () => Promise<void> | void) => void,
): Promise<string | undefined> {
  const wantAutoStart =
    executionMode === "appium" && (opts.appiumAutoStart ?? appiumConfig.autoStart ?? false);
  const configuredUrl = opts.appiumUrl ?? process.env.SPANA_APPIUM_URL ?? appiumConfig.serverUrl;
  if (!wantAutoStart) return configuredUrl;

  if (configuredUrl) {
    console.log(
      "Appium auto-start is enabled; ignoring --appium-url / SPANA_APPIUM_URL / execution.appium.serverUrl.",
    );
  }
  const started = await startLocalAppium({
    ...ifDefined(appiumConfig.autoStartBinary, (defined) => ({ binary: defined })),
    ...ifDefined(appiumConfig.autoStartArgs, (defined) => ({ extraArgs: defined })),
    log: (line) => console.log(line),
  });
  addCleanup(() => started.stop());
  return started.url;
}

export async function resolveAppiumSessionSetup(
  opts: Pick<TestCommandOptions, "appiumUrl" | "appiumAutoStart" | "noProviderReporting">,
  config: ProvConfig,
  executionMode: string,
  addCleanup: (fn: () => Promise<void> | void) => void,
): Promise<{
  appiumConfig: AppiumExecutionConfig;
  appiumUrl: string | undefined;
  cloudHelper: CloudHelper | undefined;
  shouldReportToProvider: boolean;
}> {
  const appiumConfig = config.execution?.appium ?? {};
  const appiumUrl = await resolveAppiumServerUrl(opts, appiumConfig, executionMode, addCleanup);
  const shouldReportToProvider =
    !opts.noProviderReporting && appiumConfig.reportToProvider !== false;
  const cloudHelper =
    executionMode === "appium" && appiumUrl
      ? await createCloudProviderHelper(appiumUrl, appiumConfig)
      : undefined;
  if (cloudHelper) {
    addCleanup(() => cloudHelper.cleanup());
  }
  return { appiumConfig, appiumUrl, cloudHelper, shouldReportToProvider };
}
