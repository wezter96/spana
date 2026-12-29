import { whenObj, ifDefined } from "../core/compact.js";
import type { EngineConfig } from "../core/engine.js";
import type { PlatformConfig } from "../core/orchestrator.js";
import type { DeviceWorkerConfig } from "../core/parallel.js";
import type { DiscoveredDevice } from "../device/discover.js";
import { formatError } from "../errors.js";
import { resolveCapabilities } from "../runtime/capabilities.js";
import {
  buildElectrobunRuntime,
  buildElectronRuntime,
  buildLocalLinuxRuntime,
  buildLocalMacOSRuntime,
  buildLocalWasmRuntime,
  buildLocalWindowsRuntime,
  buildLinuxRuntimePool,
  buildWasmRuntimePool,
  buildWebRuntime,
  buildWebRuntimePool,
} from "../runtime/local.js";
import { type PrelaunchedWebBrowser } from "../runtime/web-prelaunch.js";
import type { RuntimeHandle, RuntimeResult } from "../runtime/types.js";
import type { AppiumExecutionConfig, ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import type { CloudHelper } from "./test-command-devices.js";
import type { TestCommandOptions } from "./test-command-types.js";

type EngineOverrideOpts = Pick<TestCommandOptions, "debugOnFailure" | "updateBaselines">;

function withEngineOverrides(engineConfig: EngineConfig, opts: EngineOverrideOpts): EngineConfig {
  return {
    ...engineConfig,
    debugOnFailure: opts.debugOnFailure,
    updateBaselines: opts.updateBaselines,
  };
}

function toPlatformConfig(
  platform: Platform,
  result: RuntimeResult,
  opts: EngineOverrideOpts,
  runtimes: RuntimeHandle[],
): PlatformConfig {
  runtimes.push(result.runtime);
  return {
    platform,
    driver: result.runtime.driver,
    engineConfig: withEngineOverrides(result.engineConfig, opts),
  };
}

async function lookupExplicitDevices(deviceIds: string[]): Promise<DiscoveredDevice[]> {
  const { findDeviceById } = await import("../device/discover.js");
  const foundDevices: DiscoveredDevice[] = [];
  for (const id of deviceIds) {
    const found = findDeviceById(id);
    if (found) {
      foundDevices.push(found);
    } else {
      console.log(`Warning: Device "${id}" not found, skipping.`);
    }
  }
  return foundDevices;
}

async function discoverParallelMobileDevices(
  platforms: Platform[],
  opts: Pick<TestCommandOptions, "devices" | "platforms">,
): Promise<DiscoveredDevice[]> {
  const hasMobilePlatform = platforms.some(
    (p) =>
      p === "android" || p === "ios" || p === "harmonyos" || p === "android-tv" || p === "tvos",
  );
  if (!opts.devices?.length && !hasMobilePlatform) {
    return [];
  }
  if (opts.devices) {
    const found = await lookupExplicitDevices(opts.devices);
    if (opts.platforms.length === 0) {
      const inferredPlatforms = [...new Set(found.map((d) => d.platform))];
      platforms.length = 0;
      platforms.push(...inferredPlatforms);
    }
    return found;
  }
  const { discoverDevices } = await import("../device/discover.js");
  return discoverDevices(platforms);
}

async function takeLinuxAgentSimDevices(
  platformDevices: DiscoveredDevice[],
  needed: number,
  poolCleanups: Array<() => void>,
): Promise<void> {
  const { execFileSync } = await import("node:child_process");
  for (let i = 0; i < needed; i++) {
    try {
      const taken = execFileSync("agent-sim", ["pool", "take"], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!taken || platformDevices.some((d) => d.id === taken)) continue;
      platformDevices.push({
        platform: "ios",
        id: taken,
        name: `${taken} (agent-sim pool)`,
        type: "simulator",
        state: "Booted",
      });
      poolCleanups.push(() => {
        try {
          execFileSync("agent-sim", ["pool", "release", taken], {
            stdio: "ignore",
            timeout: 15_000,
          });
        } catch {
          /* ignore release errors on teardown */
        }
      });
    } catch {
      break;
    }
  }
}

async function cloneDarwinSimulators(
  platformDevices: DiscoveredDevice[],
  needed: number,
  poolCleanups: Array<() => void>,
): Promise<void> {
  const baseSim = platformDevices.find((d) => d.type === "simulator");
  if (!baseSim) return;
  const { bootSimulator, cloneIOSSimulator, deleteIOSSimulator } = await import("../device/ios.js");
  for (let i = 0; i < needed; i++) {
    try {
      const cloneName = `spana-worker-${process.pid}-${i + 1}`;
      const clonedUdid = cloneIOSSimulator(baseSim.id, cloneName);
      bootSimulator(clonedUdid);
      platformDevices.push({
        platform: "ios",
        id: clonedUdid,
        name: cloneName,
        type: "simulator",
        state: "Booted",
      });
      poolCleanups.push(() => {
        try {
          deleteIOSSimulator(clonedUdid);
        } catch {
          /* ignore delete errors on teardown */
        }
      });
    } catch {
      break;
    }
  }
}

/**
 * `apksim` needs no adb device: each worker launches its own instance, so synthesize one virtual
 * device per worker (one only when attaching to a fixed `apksimControlPort`).
 */
function apksimVirtualDevices(
  config: ProvConfig,
  maxWorkers: number | undefined,
): DiscoveredDevice[] {
  const count = config.apps?.android?.apksimControlPort ? 1 : Math.max(1, maxWorkers ?? 1);
  return Array.from({ length: count }, (_, i) => ({
    platform: "android" as const,
    id: `apksim-${i + 1}`,
    name: count > 1 ? `apksim #${i + 1}` : "apksim",
    type: "emulator" as const,
    state: "device",
  }));
}

export function selectPlatformDevices(
  platform: Platform,
  allDevices: readonly DiscoveredDevice[],
  config: ProvConfig,
  maxWorkers: number | undefined,
): DiscoveredDevice[] {
  if (platform === "android" && config.apps?.android?.engine === "apksim") {
    return apksimVirtualDevices(config, maxWorkers);
  }
  const platformDevices = allDevices.filter((d) => d.platform === platform);
  return maxWorkers ? platformDevices.slice(0, maxWorkers) : platformDevices;
}

async function expandMobileWorkerPool(
  platform: Platform,
  platformDevices: DiscoveredDevice[],
  maxWorkers: number | undefined,
  explicitDevices: string[] | undefined,
  poolCleanups: Array<() => void>,
): Promise<void> {
  if (
    !maxWorkers ||
    maxWorkers <= platformDevices.length ||
    explicitDevices ||
    platform !== "ios"
  ) {
    return;
  }
  const needed = maxWorkers - platformDevices.length;
  if (process.platform === "linux") {
    await takeLinuxAgentSimDevices(platformDevices, needed, poolCleanups);
  } else if (process.platform === "darwin" && platformDevices.length > 0) {
    await cloneDarwinSimulators(platformDevices, needed, poolCleanups);
  }
}

async function buildWebParallelConfig(
  config: ProvConfig,
  webWorkers: number,
  opts: EngineOverrideOpts,
  runtimes: RuntimeHandle[],
  prelaunchedWeb?: PrelaunchedWebBrowser,
): Promise<PlatformConfig> {
  if (webWorkers <= 1) {
    const result = await buildWebRuntime(config, prelaunchedWeb);
    return toPlatformConfig("web", result, opts, runtimes);
  }

  // Share ONE browser process with N isolated BrowserContexts
  const pooledResults = await buildWebRuntimePool(config, webWorkers, prelaunchedWeb);
  const [primaryResult, ...restResults] = pooledResults;
  if (!primaryResult) {
    const fallback = await buildWebRuntime(config, prelaunchedWeb);
    return toPlatformConfig("web", fallback, opts, runtimes);
  }
  runtimes.push(primaryResult.runtime);

  const additionalWorkers: DeviceWorkerConfig[] = restResults.map((result, idx) => {
    runtimes.push(result.runtime);
    return {
      id: `web-context-${idx + 2}`,
      name: `Chromium #${idx + 2}`,
      driver: result.runtime.driver,
      engineConfig: withEngineOverrides(result.engineConfig, opts),
    };
  });

  return {
    platform: "web",
    driver: primaryResult.runtime.driver,
    engineConfig: withEngineOverrides(primaryResult.engineConfig, opts),
    ...ifDefined(additionalWorkers.length > 0 ? additionalWorkers : undefined, (defined) => ({
      additionalWorkers: defined,
    })),
  };
}

async function buildMobileDeviceRuntimes(
  platform: Platform,
  platformDevices: DiscoveredDevice[],
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<Array<{ device: DiscoveredDevice; result: RuntimeResult }>> {
  const mobile = await import("../runtime/local-mobile.js");
  const builders: Partial<Record<Platform, typeof mobile.buildLocalIOSRuntime>> = {
    android: mobile.buildLocalAndroidRuntime,
    "android-tv": mobile.buildLocalAndroidTvRuntime,
    tvos: mobile.buildLocalTvOSRuntime,
    harmonyos: mobile.buildLocalHarmonyRuntime,
  };
  const builder = builders[platform] ?? mobile.buildLocalIOSRuntime;
  const settled = await Promise.all(
    platformDevices.map(async (device) => {
      try {
        const result = await builder(config, device, resolveFromConfig);
        return result ? { device, result } : null;
      } catch (err) {
        console.log(
          `Warning: Failed to set up ${platform} device ${device.name}: ${formatError(err)}`,
        );
        return null;
      }
    }),
  );
  return settled.filter(
    (entry): entry is { device: DiscoveredDevice; result: RuntimeResult } => entry !== null,
  );
}

function logMobileSingleDeviceHint(platform: Platform, maxWorkers: number | undefined): void {
  if (!maxWorkers || maxWorkers <= 1) return;
  const isLinuxIos = platform === "ios" && process.platform === "linux";
  console.log(
    isLinuxIos
      ? `ℹ Only 1 agent-sim phone running — run \`agent-sim pool up ${maxWorkers}\` for ${maxWorkers}-way parallel iOS execution.`
      : `ℹ Only 1 ${platform} device found — boot/connect more devices for parallel execution.`,
  );
}

async function buildMobileParallelConfig(
  platform: Platform,
  platformDevices: DiscoveredDevice[],
  maxWorkers: number | undefined,
  opts: Pick<TestCommandOptions, "devices" | "debugOnFailure" | "updateBaselines">,
  config: ProvConfig,
  runtimes: RuntimeHandle[],
  resolveFromConfig: (p: string) => string,
): Promise<PlatformConfig | null> {
  const poolCleanups: Array<() => void> = [];
  await expandMobileWorkerPool(platform, platformDevices, maxWorkers, opts.devices, poolCleanups);

  if (platformDevices.length === 0) {
    console.log(`No ${platform} devices found. Skipping ${platform} platform.`);
    return null;
  }
  if (platformDevices.length === 1) {
    logMobileSingleDeviceHint(platform, maxWorkers);
  }

  const ready = await buildMobileDeviceRuntimes(
    platform,
    platformDevices,
    config,
    resolveFromConfig,
  );
  const [primary, ...restReady] = ready;
  if (!primary) {
    for (const fn of poolCleanups) fn();
    return null;
  }

  const primaryRuntime =
    poolCleanups.length > 0
      ? {
          ...primary.result.runtime,
          cleanup: async () => {
            await primary.result.runtime.cleanup();
            for (const fn of poolCleanups) fn();
          },
        }
      : primary.result.runtime;
  runtimes.push(primaryRuntime);

  const additionalWorkers: DeviceWorkerConfig[] = restReady.map((entry) => {
    runtimes.push(entry.result.runtime);
    return {
      id: entry.device.id,
      name: entry.device.name,
      driver: entry.result.runtime.driver,
      engineConfig: withEngineOverrides(entry.result.engineConfig, opts),
    };
  });

  return {
    platform,
    driver: primaryRuntime.driver,
    engineConfig: withEngineOverrides(primary.result.engineConfig, opts),
    ...ifDefined(additionalWorkers.length > 0 ? additionalWorkers : undefined, (defined) => ({
      additionalWorkers: defined,
    })),
  };
}

interface ParallelPlatformBuildContext {
  opts: Pick<
    TestCommandOptions,
    "devices" | "platforms" | "workers" | "debugOnFailure" | "updateBaselines"
  >;
  config: ProvConfig;
  runtimes: RuntimeHandle[];
  maxWorkers: number | undefined;
  resolveFromConfig: (p: string) => string;
  prelaunchedWeb?: PrelaunchedWebBrowser;
}

async function buildSingleParallelPlatformConfig(
  platform: Platform,
  platformDevices: DiscoveredDevice[],
  ctx: ParallelPlatformBuildContext,
): Promise<PlatformConfig | null> {
  const buildMobile = () =>
    buildMobileParallelConfig(
      platform,
      platformDevices,
      ctx.maxWorkers,
      ctx.opts,
      ctx.config,
      ctx.runtimes,
      ctx.resolveFromConfig,
    );
  const builders: Partial<Record<Platform, () => Promise<PlatformConfig | null>>> = {
    web: () =>
      buildWebParallelConfig(
        ctx.config,
        ctx.maxWorkers ?? 1,
        ctx.opts,
        ctx.runtimes,
        ctx.prelaunchedWeb,
      ),
    electron: async () =>
      toPlatformConfig(
        "electron",
        await buildElectronRuntime(ctx.config, ctx.resolveFromConfig),
        ctx.opts,
        ctx.runtimes,
      ),
    electrobun: async () =>
      toPlatformConfig(
        "electrobun",
        await buildElectrobunRuntime(ctx.config, ctx.resolveFromConfig),
        ctx.opts,
        ctx.runtimes,
      ),
    macos: async () => {
      const built = await buildLocalMacOSRuntime(ctx.config, ctx.resolveFromConfig);
      return built ? toPlatformConfig("macos", built, ctx.opts, ctx.runtimes) : null;
    },
    windows: async () => {
      const built = await buildLocalWindowsRuntime(ctx.config, ctx.resolveFromConfig);
      return built ? toPlatformConfig("windows", built, ctx.opts, ctx.runtimes) : null;
    },
    linux: async () => {
      const count = Math.max(1, ctx.maxWorkers ?? 1);
      if (count <= 1) {
        const built = await buildLocalLinuxRuntime(ctx.config, ctx.resolveFromConfig);
        return built ? toPlatformConfig("linux", built, ctx.opts, ctx.runtimes) : null;
      }
      const pool = await buildLinuxRuntimePool(ctx.config, count, ctx.resolveFromConfig);
      const [primary, ...rest] = pool;
      if (!primary) return null;
      ctx.runtimes.push(primary.runtime);
      const additionalWorkers: DeviceWorkerConfig[] = rest.map((r, idx) => {
        ctx.runtimes.push(r.runtime);
        return {
          id: `linux-oneg-${idx + 2}`,
          name: `O-negative #${idx + 2}`,
          driver: r.runtime.driver,
          engineConfig: withEngineOverrides(r.engineConfig, ctx.opts),
        };
      });
      return {
        platform: "linux",
        driver: primary.runtime.driver,
        engineConfig: withEngineOverrides(primary.engineConfig, ctx.opts),
        ...whenObj(additionalWorkers.length > 0, { additionalWorkers }),
      };
    },
    wasm: async () => {
      const count = Math.max(1, ctx.maxWorkers ?? 1);
      if (count <= 1) {
        const built = await buildLocalWasmRuntime(ctx.config, ctx.resolveFromConfig);
        return toPlatformConfig("wasm", built, ctx.opts, ctx.runtimes);
      }
      const pool = await buildWasmRuntimePool(ctx.config, count, ctx.resolveFromConfig);
      const [primary, ...rest] = pool;
      if (!primary) return null;
      ctx.runtimes.push(primary.runtime);
      const additionalWorkers: DeviceWorkerConfig[] = rest.map((r, idx) => {
        ctx.runtimes.push(r.runtime);
        return {
          id: `wasm-${idx + 2}`,
          name: `WASM #${idx + 2}`,
          driver: r.runtime.driver,
          engineConfig: withEngineOverrides(r.engineConfig, ctx.opts),
        };
      });
      return {
        platform: "wasm",
        driver: primary.runtime.driver,
        engineConfig: withEngineOverrides(primary.engineConfig, ctx.opts),
        ...whenObj(additionalWorkers.length > 0, { additionalWorkers }),
      };
    },
    android: buildMobile,
    "android-tv": buildMobile,
    ios: buildMobile,
    tvos: buildMobile,
    harmonyos: buildMobile,
  };
  const builder = builders[platform];
  return builder ? builder() : null;
}

export async function buildParallelPlatformConfigs(
  platforms: Platform[],
  opts: Pick<
    TestCommandOptions,
    "devices" | "platforms" | "workers" | "debugOnFailure" | "updateBaselines"
  >,
  config: ProvConfig,
  runtimes: RuntimeHandle[],
  resolveFromConfig: (p: string) => string,
  prelaunchedWeb?: PrelaunchedWebBrowser,
): Promise<PlatformConfig[]> {
  const allDevices = await discoverParallelMobileDevices(platforms, opts);
  const maxWorkers = opts.workers ?? config.defaults?.workers;
  const ctx: ParallelPlatformBuildContext = {
    opts,
    config,
    runtimes,
    maxWorkers,
    resolveFromConfig,
    ...ifDefined(prelaunchedWeb, (value) => ({ prelaunchedWeb: value })),
  };
  const platformConfigs: PlatformConfig[] = [];

  for (const platform of platforms) {
    const platformDevices = selectPlatformDevices(platform, allDevices, config, maxWorkers);
    const built = await buildSingleParallelPlatformConfig(platform, platformDevices, ctx);
    if (built) platformConfigs.push(built);
  }

  return platformConfigs;
}

interface SerialPlatformBuildContext {
  opts: Pick<TestCommandOptions, "capsPath" | "capsJson" | "debugOnFailure" | "updateBaselines">;
  config: ProvConfig;
  runtimes: RuntimeHandle[];
  executionMode: string;
  appiumUrl: string | undefined;
  appiumConfig: AppiumExecutionConfig | undefined;
  cloudHelper: CloudHelper | undefined;
  targetDevice: DiscoveredDevice | null;
  resolveFromConfig: (p: string) => string;
  prelaunchedWeb?: PrelaunchedWebBrowser;
}

async function buildAppiumSerialConfig(
  platform: "android" | "ios",
  ctx: SerialPlatformBuildContext,
): Promise<PlatformConfig> {
  if (!ctx.appiumUrl) {
    throw new Error("Appium mode requires a server URL.");
  }
  const { buildAppiumAndroidRuntime, buildAppiumIOSRuntime } = await import("../runtime/appium.js");
  const builder = platform === "android" ? buildAppiumAndroidRuntime : buildAppiumIOSRuntime;
  const resolvedCaps = ctx.appiumConfig
    ? await resolveCapabilities(ctx.appiumConfig, {
        capsPath: ctx.opts.capsPath,
        capsJson: ctx.opts.capsJson,
        platform,
        launchOptions: ctx.config.launchOptions,
      })
    : {};
  const appPath = platform === "android" ? ctx.config.apps?.android : ctx.config.apps?.ios;
  const preparedCaps = ctx.cloudHelper
    ? await ctx.cloudHelper.prepareCapabilities(platform, { ...resolvedCaps }, appPath)
    : { ...resolvedCaps };
  const result = await builder(ctx.config, ctx.appiumUrl, preparedCaps);
  return toPlatformConfig(platform, result, ctx.opts, ctx.runtimes);
}

async function buildSerialPlatformConfig(
  platform: Platform,
  ctx: SerialPlatformBuildContext,
): Promise<PlatformConfig | null> {
  if (ctx.executionMode === "appium" && (platform === "android" || platform === "ios")) {
    return buildAppiumSerialConfig(platform, ctx);
  }
  const mobile = () => import("../runtime/local-mobile.js");
  const builders: Partial<Record<Platform, () => Promise<RuntimeResult | null>>> = {
    web: () => buildWebRuntime(ctx.config, ctx.prelaunchedWeb),
    android: async () =>
      (await mobile()).buildLocalAndroidRuntime(
        ctx.config,
        ctx.targetDevice,
        ctx.resolveFromConfig,
      ),
    "android-tv": async () =>
      (await mobile()).buildLocalAndroidTvRuntime(
        ctx.config,
        ctx.targetDevice,
        ctx.resolveFromConfig,
      ),
    ios: async () =>
      (await mobile()).buildLocalIOSRuntime(ctx.config, ctx.targetDevice, ctx.resolveFromConfig),
    tvos: async () =>
      (await mobile()).buildLocalTvOSRuntime(ctx.config, ctx.targetDevice, ctx.resolveFromConfig),
    harmonyos: async () =>
      (await mobile()).buildLocalHarmonyRuntime(
        ctx.config,
        ctx.targetDevice,
        ctx.resolveFromConfig,
      ),
    electron: () => buildElectronRuntime(ctx.config, ctx.resolveFromConfig),
    electrobun: () => buildElectrobunRuntime(ctx.config, ctx.resolveFromConfig),
    macos: () => buildLocalMacOSRuntime(ctx.config, ctx.resolveFromConfig),
    windows: () => buildLocalWindowsRuntime(ctx.config, ctx.resolveFromConfig),
    linux: () => buildLocalLinuxRuntime(ctx.config, ctx.resolveFromConfig),
    wasm: () => buildLocalWasmRuntime(ctx.config, ctx.resolveFromConfig),
  };
  const builder = builders[platform];
  if (!builder) return null;
  const result = await builder();
  return result ? toPlatformConfig(platform, result, ctx.opts, ctx.runtimes) : null;
}

export async function buildSerialPlatformConfigs(
  platforms: Platform[],
  opts: Pick<TestCommandOptions, "capsPath" | "capsJson" | "debugOnFailure" | "updateBaselines">,
  config: ProvConfig,
  runtimes: RuntimeHandle[],
  executionMode: string,
  appiumUrl: string | undefined,
  appiumConfig: AppiumExecutionConfig | undefined,
  cloudHelper: CloudHelper | undefined,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
  prelaunchedWeb?: PrelaunchedWebBrowser,
): Promise<PlatformConfig[]> {
  const ctx: SerialPlatformBuildContext = {
    opts,
    config,
    runtimes,
    executionMode,
    appiumUrl,
    appiumConfig,
    cloudHelper,
    targetDevice,
    resolveFromConfig,
    ...ifDefined(prelaunchedWeb, (value) => ({ prelaunchedWeb: value })),
  };
  const platformConfigs: PlatformConfig[] = [];
  for (const platform of platforms) {
    const cfg = await buildSerialPlatformConfig(platform, ctx);
    if (cfg) platformConfigs.push(cfg);
  }
  return platformConfigs;
}
