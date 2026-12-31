// Android, iOS, HarmonyOS and TV runtimes, apart from local.ts so a web run does not load their drivers.
import { execFileSync } from "node:child_process";
import {
  adbInstall,
  adbReverse,
  adbReverseRemove,
  adbShell,
  ensureAndroidDevice,
  setAndroidAnimations,
  type AndroidDevice,
} from "../device/android.js";
import { firstHarmonyTarget, hdcInstall, hdcRport, hdcRportRemove } from "../device/harmony.js";
import {
  connectPhysicalDevice,
  ensureAppInstalled,
  ensureIOSSimulator,
  firstIOSPhysicalDevice,
  setSimulatorReduceMotion,
  slimIOSSimulator,
} from "../device/ios.js";
import {
  createAgentSimDriver,
  isAgentSimAvailable,
  parseAgentSimHierarchy,
} from "../drivers/agent-sim/index.js";
import {
  createAndroidAgentDriver,
  parseAndroidAgentHierarchy,
} from "../drivers/android-agent/driver.js";
import { setupAndroidAgent } from "../drivers/android-agent/installer.js";
import { createHarmonyDriver, parseHarmonyLayout } from "../drivers/harmony/index.js";
import { createUiAutomator2Driver } from "../drivers/uiautomator2/driver.js";
import { setupUiAutomator2 } from "../drivers/uiautomator2/installer.js";
import { parseAndroidHierarchy } from "../drivers/uiautomator2/pagesource.js";
import { createWDADriver } from "../drivers/wda/driver.js";
import { setupWDA, setupWDAForDevice } from "../drivers/wda/installer.js";
import { parseIOSHierarchy } from "../drivers/wda/pagesource.js";
import { ifDefined } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { cleanupOnce } from "./cleanup.js";
import type { ProvConfig } from "../schemas/config.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import type { DiscoveredDevice } from "../device/discover.js";
import type { RuntimeResult } from "./types.js";
import { updateWarmDaemonSession } from "./daemon-manager.js";
import { allocateFreePort } from "../core/port-allocator.js";
import type { SpanaBridgeChannel } from "../channels/bridge-server.js";
import { resolveDriverAdapter } from "../drivers/adapter-registry.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { formatError } from "../errors.js";
import {
  resolveOptionalPath,
  disconnectBridgeSafe,
  disconnectBridgeQuietly,
  maybeStartBridge,
  buildEngineConfig,
  buildCustomAdapterRuntime,
  buildONegativeRuntime,
} from "./local.js";

type AndroidConnectRuntime = (params: {
  config: ProvConfig;
  serial: string;
  packageName: string;
  resolveFromConfig: (p: string) => string;
}) => Promise<RuntimeResult | null>;

/** Replaceable Android runtime boundaries used by integration tests. */
export interface LocalAndroidRuntimeDeps {
  readonly ensureAndroidDevice?: () => AndroidDevice | null;
  readonly setAndroidAnimations?: (serial: string, enabled: boolean) => void;
  readonly adbShell?: (serial: string, command: string) => string;
  readonly adbInstall?: (serial: string, apkPath: string) => void;
  readonly connectRuntime?: AndroidConnectRuntime;
}

/** Parse exact package IDs from `pm list packages` output. */
export function parseAndroidPackageList(output: string): string[] {
  const packages: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("package:")) continue;
    const packageName = line.slice("package:".length);
    if (packageName) packages.push(packageName);
  }
  return packages;
}

function resolveAndroidTargetDevice(
  targetDevice: DiscoveredDevice | null,
  deps?: LocalAndroidRuntimeDeps,
) {
  if (targetDevice?.platform === "android") {
    return {
      serial: targetDevice.id,
      state: "device" as const,
      type: targetDevice.type === "emulator" ? ("emulator" as const) : ("device" as const),
    };
  }
  return (deps?.ensureAndroidDevice ?? ensureAndroidDevice)();
}

function ensureAndroidAppInstalled(
  serial: string,
  packageName: string,
  androidAppPath: string | undefined,
  resolveFromConfig: (p: string) => string,
  deps?: LocalAndroidRuntimeDeps,
): void {
  if (!androidAppPath || !packageName) return;
  try {
    const output = (deps?.adbShell ?? adbShell)(serial, `pm list packages ${packageName}`);
    if (parseAndroidPackageList(output).includes(packageName)) return;
  } catch {
    // Fall through to install when `pm list packages` fails.
  }
  console.log(`Installing ${packageName} on Android device...`);
  (deps?.adbInstall ?? adbInstall)(serial, resolveFromConfig(androidAppPath));
}

function tryReverseAndroidBridgePort(serial: string, port: number | null): void {
  if (port === null) return;
  try {
    adbReverse(serial, port, port);
  } catch {
    // Best-effort — emulators still reach host via 10.0.2.2
  }
}

async function assembleAndroidRuntime(params: {
  driver: RawDriverService;
  serial: string;
  packageName: string;
  parseFn: CoordinatorConfig["parse"];
  config: ProvConfig;
  bridge: SpanaBridgeChannel | undefined;
  reversedBridgePort: number | null;
  cleanupConn: () => Promise<void> | void;
}): Promise<RuntimeResult> {
  const { driver, serial, packageName, parseFn, config, bridge, reversedBridgePort, cleanupConn } =
    params;
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(bridge),
        () => {
          if (reversedBridgePort !== null) {
            adbReverseRemove(serial, reversedBridgePort);
          }
          return Promise.resolve();
        },
        () => cleanupConn() ?? Promise.resolve(),
      ),
      metadata: {
        platform: "android",
        mode: "local",
        deviceId: serial,
      },
    },
    engineConfig: buildEngineConfig(
      packageName,
      "android",
      parseFn,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
      deviceInfo.driverType,
    ),
  };
}

async function tryBuildAndroidAgentRuntime(params: {
  config: ProvConfig;
  serial: string;
  packageName: string;
  hostPort: number;
  bridge: SpanaBridgeChannel | undefined;
  reversedBridgePort: number | null;
  resolveFromConfig: (p: string) => string;
}): Promise<{ runtime: RuntimeResult } | { abort: true } | { fallback: true }> {
  const { config, serial, packageName, hostPort, bridge, reversedBridgePort, resolveFromConfig } =
    params;
  const androidCfg = config.apps?.android;
  const warmDaemons = config.execution?.warmDaemons;
  try {
    const conn = await setupAndroidAgent(serial, hostPort, {
      ...ifDefined(resolveOptionalPath(androidCfg?.agentJarPath, resolveFromConfig), (defined) => ({
        jarPath: defined,
      })),
      ...ifDefined(androidCfg?.warmAgent ?? warmDaemons?.enabled, (defined) => ({ warm: defined })),
      ...ifDefined(warmDaemons?.stateFile, (defined) => ({ daemonStateFile: defined })),
    });
    const driver = await runEffectPromise(
      createAndroidAgentDriver(conn.host, conn.port, serial, packageName, {
        ...ifDefined(bridge, (defined) => ({ domChannel: defined })),
        ...ifDefined(androidCfg?.cdpPort, (defined) => ({ cdpPort: defined })),
        ...ifDefined(androidCfg?.syncInput, (defined) => ({ syncInput: defined })),
        ...ifDefined(androidCfg?.screenshotFormat, (defined) => ({ screenshotFormat: defined })),
        ...ifDefined(androidCfg?.screenshotQuality, (defined) => ({ screenshotQuality: defined })),
      }),
    );
    const runtime = await assembleAndroidRuntime({
      driver,
      serial,
      packageName,
      parseFn: parseAndroidAgentHierarchy,
      config,
      bridge,
      reversedBridgePort,
      cleanupConn: () => conn.cleanup(),
    });
    return { runtime };
  } catch (agentErr) {
    if (androidCfg?.engine === "agent") {
      await disconnectBridgeQuietly(bridge);
      console.log(`Spana Android agent setup failed on ${serial}: ${formatError(agentErr)}`);
      return { abort: true };
    }
    console.log(
      `Spana Android agent unavailable on ${serial} (${formatError(agentErr)}); falling back to UiAutomator2.`,
    );
    return { fallback: true };
  }
}

async function setupUiAutomator2Runtime(params: {
  config: ProvConfig;
  serial: string;
  packageName: string;
  hostPort: number;
  bridge: SpanaBridgeChannel | undefined;
  reversedBridgePort: number | null;
}): Promise<RuntimeResult | null> {
  const { config, serial, packageName, hostPort, bridge, reversedBridgePort } = params;
  const warmDaemons = config.execution?.warmDaemons;
  try {
    const conn = await setupUiAutomator2(serial, hostPort, {
      ...ifDefined(warmDaemons?.enabled, (defined) => ({ warm: defined })),
      ...ifDefined(warmDaemons?.stateFile, (defined) => ({ daemonStateFile: defined })),
    });
    const driver = await runEffectPromise(
      createUiAutomator2Driver(conn.host, conn.port, serial, packageName, {
        ...ifDefined(bridge, (defined) => ({ domChannel: defined })),
        ...ifDefined(config.apps?.android?.cdpPort, (defined) => ({ cdpPort: defined })),
      }),
    );
    return await assembleAndroidRuntime({
      driver,
      serial,
      packageName,
      parseFn: parseAndroidHierarchy,
      config,
      bridge,
      reversedBridgePort,
      cleanupConn: () => conn.cleanup?.(),
    });
  } catch (e) {
    await disconnectBridgeQuietly(bridge);
    console.log(`Android setup failed on ${serial}: ${formatError(e)}`);
    return null;
  }
}

async function connectAndroidDriverRuntime(params: {
  config: ProvConfig;
  serial: string;
  packageName: string;
  resolveFromConfig: (p: string) => string;
}): Promise<RuntimeResult | null> {
  const { config, serial, packageName, resolveFromConfig } = params;
  const hostPort = await allocateFreePort(8200);
  const bridge = await maybeStartBridge(config.apps?.android?.bridge, config.execution?.bridge);

  // Automatically reverse-forward the bridge port over USB/ADB so both physical
  // Android phones and emulators can connect directly to ws://127.0.0.1:<port>.
  const reversedBridgePort = bridge?.port ?? null;
  tryReverseAndroidBridgePort(serial, reversedBridgePort);

  const androidEngine = config.apps?.android?.engine ?? "auto";
  if (androidEngine === "auto" || androidEngine === "agent") {
    const agentResult = await tryBuildAndroidAgentRuntime({
      config,
      serial,
      packageName,
      hostPort,
      bridge,
      reversedBridgePort,
      resolveFromConfig,
    });
    if ("runtime" in agentResult) return agentResult.runtime;
    if ("abort" in agentResult) return null;
  }

  return setupUiAutomator2Runtime({
    config,
    serial,
    packageName,
    hostPort,
    bridge,
    reversedBridgePort,
  });
}

/** `engine: "apksim"`: an in-process Android simulator, so no adb device is needed. */
async function buildApksimAndroidRuntime(
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult> {
  const android = config.apps?.android;
  const packageName = android?.packageName ?? "";
  const { createApkSimDriver, parseApkSimHierarchy } = await import("../drivers/apksim/index.js");
  const bridge = await maybeStartBridge(android?.bridge, config.execution?.bridge);
  const driver = await runEffectPromise(
    createApkSimDriver(packageName, {
      ...ifDefined(resolveOptionalPath(android?.appPath, resolveFromConfig), (defined) => ({
        appPath: defined,
      })),
      ...ifDefined(android?.apksimBinaryPath, (defined) => ({ binaryPath: defined })),
      ...ifDefined(android?.apksimControlPort, (defined) => ({ controlPort: defined })),
      ...ifDefined(android?.apksimHeadless, (defined) => ({ headless: defined })),
      ...ifDefined(android?.warmApksim, (defined) => ({ warmApksim: defined })),
      ...ifDefined(bridge, (defined) => ({ domChannel: defined })),
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver,
      // killApp("") shuts the apksim instance down and releases its control port.
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => bridge?.disconnect() ?? Promise.resolve(),
      ),
      metadata: {
        platform: "android",
        mode: "local",
        adapter: "apksim",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(packageName, "android", parseApkSimHierarchy, config, {
      width: deviceInfo.screenWidth,
      height: deviceInfo.screenHeight,
    }),
  };
}

export async function buildLocalAndroidRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
  deps?: LocalAndroidRuntimeDeps,
): Promise<RuntimeResult | null> {
  const packageName = config.apps?.android?.packageName ?? "";
  const customAdapter = resolveDriverAdapter("android");
  if (customAdapter) {
    const bridge = await maybeStartBridge(config.apps?.android?.bridge, config.execution?.bridge);
    return buildCustomAdapterRuntime({
      customAdapter,
      platform: "android",
      appId: packageName,
      config,
      bridge,
      resolvePath: resolveFromConfig,
      defaultParse: parseAndroidHierarchy,
      includeDriverType: true,
    });
  }
  if (config.apps?.android?.engine === "apksim") {
    return buildApksimAndroidRuntime(config, resolveFromConfig);
  }
  if (config.apps?.android?.engine === "native-bridge") {
    const { createNativeBridgeDriver, parseNativeBridgeTree } =
      await import("../drivers/native-bridge/index.js");
    const nb = config.apps.android.nativeBridge ?? {};
    const driver = await runEffectPromise(
      createNativeBridgeDriver({
        platform: "android",
        appId: packageName,
        androidSerial: targetDevice?.platform === "android" ? targetDevice.id : undefined,
        ...nb,
      }),
    );
    const info = await runEffectPromise(driver.getDeviceInfo);
    return {
      runtime: {
        driver,
        cleanup: cleanupOnce(() => runEffectPromise(driver.killApp(packageName))),
        metadata: {
          platform: "android",
          mode: "local",
          adapter: "native-bridge",
          deviceId: info.deviceId,
        },
      },
      engineConfig: buildEngineConfig(packageName, "android", parseNativeBridgeTree, config, {
        width: info.screenWidth,
        height: info.screenHeight,
      }),
    };
  }
  if (config.apps?.android?.engine === "o-negative") {
    return buildONegativeRuntime(
      config,
      "android",
      config.apps.android.appPath,
      packageName,
      config.apps.android.oNegative,
      resolveFromConfig,
      targetDevice?.platform === "android" ? targetDevice.id : undefined,
    );
  }

  const device = resolveAndroidTargetDevice(targetDevice, deps);
  if (!device) {
    console.log("No Android device/emulator available. Skipping android platform.");
    return null;
  }
  if (config.apps?.android?.disableAnimations || config.defaults?.disableAnimations) {
    (deps?.setAndroidAnimations ?? setAndroidAnimations)(device.serial, false);
  }
  ensureAndroidAppInstalled(
    device.serial,
    packageName,
    config.apps?.android?.appPath,
    resolveFromConfig,
    deps,
  );

  return (deps?.connectRuntime ?? connectAndroidDriverRuntime)({
    config,
    serial: device.serial,
    packageName,
    resolveFromConfig,
  });
}

interface IOSBuildContext {
  config: ProvConfig;
  bundleId: string;
  iosAppPath: string | undefined;
  bridge: SpanaBridgeChannel | undefined;
  resolveFromConfig: (p: string) => string;
}

function shouldUseAgentSim(config: ProvConfig): boolean {
  const iosEngine = config.apps?.ios?.engine ?? "auto";
  if (iosEngine === "agent-sim") return true;
  return iosEngine === "auto" && process.platform === "linux" && isAgentSimAvailable();
}

function installAgentSimApp(
  iosAppPath: string | undefined,
  agentSimDevice: string | undefined,
  resolveFromConfig: (p: string) => string,
): void {
  if (!iosAppPath) return;
  const resolvedAppPath = resolveFromConfig(iosAppPath);
  const installArgs = agentSimDevice
    ? ["--device", agentSimDevice, "install", resolvedAppPath]
    : ["install", resolvedAppPath];
  const agentSimBin = "agent-sim";
  execFileSync(agentSimBin, installArgs, { stdio: "inherit", timeout: 120_000 });
}

async function tryBuildAgentSimRuntime(
  ctx: IOSBuildContext,
  targetDevice: DiscoveredDevice | null,
): Promise<RuntimeResult | null> {
  if (!shouldUseAgentSim(ctx.config)) return null;

  const agentSimDevice =
    (targetDevice?.platform === "ios" ? targetDevice.id : undefined) ??
    ctx.config.apps?.ios?.agentSimDevice;
  installAgentSimApp(ctx.iosAppPath, agentSimDevice, ctx.resolveFromConfig);
  const driver = await runEffectPromise(
    createAgentSimDriver(ctx.bundleId, {
      ...ifDefined(agentSimDevice, (defined) => ({ device: defined })),
      ...ifDefined(ctx.bridge, (defined) => ({ domChannel: defined })),
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(ctx.bridge),
      ),
      metadata: {
        platform: "ios",
        mode: "local",
        adapter: "agent-sim",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(ctx.bundleId, "ios", parseAgentSimHierarchy, ctx.config, {
      width: deviceInfo.screenWidth,
      height: deviceInfo.screenHeight,
    }),
  };
}

function prepareSimulator(config: ProvConfig, udid: string): void {
  if (config.apps?.ios?.slim) slimIOSSimulator(udid, { noReboot: true });
  if (config.apps?.ios?.reduceMotion || config.defaults?.disableAnimations) {
    setSimulatorReduceMotion(udid, true);
  }
}

async function createWdaIOSRuntime(
  ctx: IOSBuildContext,
  deviceId: string,
  conn: { host: string; port: number; cleanup?: () => void; warmSessionId?: string },
  simulatorUdid?: string,
): Promise<RuntimeResult> {
  const { config, bundleId, bridge, resolveFromConfig } = ctx;
  const iosCfg = config.apps?.ios;
  const warmDaemons = config.execution?.warmDaemons;
  const reuseSession = warmDaemons?.enabled && warmDaemons.reuseSession !== false;
  if (simulatorUdid) prepareSimulator(config, simulatorUdid);
  const driver = await runEffectPromise(
    createWDADriver(
      conn.host,
      conn.port,
      bundleId,
      simulatorUdid,
      config.defaults?.snapshotMaxDepth ?? 100,
      {
        ...ifDefined(bridge, (defined) => ({ domChannel: defined })),
        ...ifDefined(iosCfg?.webkitInspectorUrl, (defined) => ({ webkitInspectorUrl: defined })),
        ...ifDefined(iosCfg?.webkitInspectorPort, (defined) => ({ webkitInspectorPort: defined })),
        autoStartInspectorProxy: true,
        typingFrequency: config.defaults?.typingFrequency,
        inputEngine: iosCfg?.inputEngine,
        tapStrategy: iosCfg?.tapStrategy,
        screenshotFormat: iosCfg?.screenshotFormat,
        hidBinaryPath: resolveOptionalPath(iosCfg?.hidBinaryPath, resolveFromConfig),
        hidSourcePath: resolveOptionalPath(iosCfg?.hidSourcePath, resolveFromConfig),
        warmSessionId: reuseSession ? conn.warmSessionId : undefined,
        onSessionCreated: reuseSession
          ? (sessionId) =>
              updateWarmDaemonSession("wda", deviceId, sessionId, bundleId, warmDaemons?.stateFile)
          : undefined,
      },
    ),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);

  return {
    runtime: {
      driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(bridge),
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
}

function cleanupPhysicalConnectionSafe(conn: { cleanup?: () => void } | undefined): void {
  if (!conn?.cleanup) return;
  try {
    conn.cleanup();
  } catch (cleanupError) {
    console.warn(`Failed to clean up physical device tunnel: ${formatError(cleanupError)}`);
  }
}

async function connectPhysicalIOSRuntime(
  ctx: IOSBuildContext,
  physicalDevice: { udid: string; name: string },
  allowSimulatorFallback: boolean,
): Promise<RuntimeResult | null> {
  const signing = ctx.config.apps?.ios?.signing;
  const warmDaemons = ctx.config.execution?.warmDaemons;
  let conn: { host: string; port: number; cleanup?: () => void } | undefined;

  try {
    console.log(`Found physical iOS device: ${physicalDevice.name} (${physicalDevice.udid})`);
    if (ctx.iosAppPath && ctx.bundleId) {
      ensureAppInstalled({
        udid: physicalDevice.udid,
        bundleId: ctx.bundleId,
        appPath: ctx.resolveFromConfig(ctx.iosAppPath),
        isPhysicalDevice: true,
      });
    }

    conn = signing?.teamId
      ? await setupWDAForDevice(
          physicalDevice.udid,
          await allocateFreePort(8100),
          signing.teamId,
          signing.signingIdentity,
          {
            ...ifDefined(warmDaemons?.enabled, (defined) => ({ warm: defined })),
            ...ifDefined(warmDaemons?.stateFile, (defined) => ({ daemonStateFile: defined })),
          },
        )
      : await connectPhysicalDevice(physicalDevice.udid);

    return await createWdaIOSRuntime(ctx, physicalDevice.udid, conn);
  } catch (e) {
    cleanupPhysicalConnectionSafe(conn);
    if (!allowSimulatorFallback) {
      await disconnectBridgeQuietly(ctx.bridge);
      console.log(`iOS setup failed for device ${physicalDevice.udid}: ${formatError(e)}`);
      return null;
    }
    console.log(
      `Physical device setup failed (${physicalDevice.name}): ${formatError(e)}. Falling back to simulator.`,
    );
    return null;
  }
}

async function connectSimulatorIOSRuntime(
  ctx: IOSBuildContext,
  udid: string,
  failureLabel: string,
): Promise<RuntimeResult | null> {
  if (ctx.iosAppPath && ctx.bundleId) {
    ensureAppInstalled({
      udid,
      bundleId: ctx.bundleId,
      appPath: ctx.resolveFromConfig(ctx.iosAppPath),
      isPhysicalDevice: false,
    });
  }
  const warmDaemons = ctx.config.execution?.warmDaemons;
  try {
    const conn = await setupWDA(udid, await allocateFreePort(8100), {
      ...ifDefined(warmDaemons?.enabled, (defined) => ({ warm: defined })),
      ...ifDefined(warmDaemons?.stateFile, (defined) => ({ daemonStateFile: defined })),
    });
    return await createWdaIOSRuntime(ctx, udid, conn, udid);
  } catch (e) {
    await disconnectBridgeQuietly(ctx.bridge);
    console.log(`iOS setup failed ${failureLabel}: ${formatError(e)}`);
    return null;
  }
}

async function resolveAutoIOSRuntime(ctx: IOSBuildContext): Promise<RuntimeResult | null> {
  // Try physical device first, fall back to simulator.
  const physicalDevice = firstIOSPhysicalDevice();
  if (physicalDevice) {
    const runtime = await connectPhysicalIOSRuntime(ctx, physicalDevice, true);
    if (runtime) return runtime;
  }

  const simulator = ensureIOSSimulator(ctx.bundleId);
  if (!simulator) {
    await disconnectBridgeQuietly(ctx.bridge);
    console.log("No iOS simulator or physical device available. Skipping ios platform.");
    return null;
  }
  return connectSimulatorIOSRuntime(ctx, simulator.udid, `on ${simulator.name}`);
}

export async function buildLocalIOSRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const bundleId = config.apps?.ios?.bundleId ?? "";
  const customAdapter = resolveDriverAdapter("ios");
  if (customAdapter) {
    const bridge = await maybeStartBridge(config.apps?.ios?.bridge, config.execution?.bridge);
    return buildCustomAdapterRuntime({
      customAdapter,
      platform: "ios",
      appId: bundleId,
      config,
      bridge,
      resolvePath: resolveFromConfig,
      defaultParse: parseIOSHierarchy,
      includeDriverType: true,
    });
  }

  const bridge = await maybeStartBridge(config.apps?.ios?.bridge, config.execution?.bridge);
  const ctx: IOSBuildContext = {
    config,
    bundleId,
    iosAppPath: config.apps?.ios?.appPath,
    bridge,
    resolveFromConfig,
  };

  const agentSimRuntime = await tryBuildAgentSimRuntime(ctx, targetDevice);
  if (agentSimRuntime) return agentSimRuntime;

  if (config.apps?.ios?.engine === "native-bridge") {
    await disconnectBridgeQuietly(bridge);
    const { createNativeBridgeDriver, parseNativeBridgeTree } =
      await import("../drivers/native-bridge/index.js");
    const nb = config.apps.ios.nativeBridge ?? {};
    const driver = await runEffectPromise(
      createNativeBridgeDriver({
        platform: "ios",
        appId: bundleId,
        ...nb,
      }),
    );
    const info = await runEffectPromise(driver.getDeviceInfo);
    return {
      runtime: {
        driver,
        cleanup: cleanupOnce(() => runEffectPromise(driver.killApp(bundleId))),
        metadata: {
          platform: "ios",
          mode: "local",
          adapter: "native-bridge",
          deviceId: info.deviceId,
        },
      },
      engineConfig: buildEngineConfig(bundleId, "ios", parseNativeBridgeTree, config, {
        width: info.screenWidth,
        height: info.screenHeight,
      }),
    };
  }
  if (config.apps?.ios?.engine === "o-negative") {
    await disconnectBridgeQuietly(bridge);
    return buildONegativeRuntime(
      config,
      "ios",
      config.apps.ios.appPath,
      bundleId,
      config.apps.ios.oNegative,
      resolveFromConfig,
      undefined,
      targetDevice?.platform === "ios" ? targetDevice.id : undefined,
    );
  }

  // If a specific simulator or physical device was targeted, use it directly.
  if (targetDevice?.platform === "ios" && targetDevice.type === "simulator") {
    return connectSimulatorIOSRuntime(ctx, targetDevice.id, `for device ${targetDevice.id}`);
  }
  if (targetDevice?.platform === "ios" && targetDevice.type === "device") {
    return connectPhysicalIOSRuntime(
      ctx,
      { udid: targetDevice.id, name: targetDevice.name },
      false,
    );
  }

  return resolveAutoIOSRuntime(ctx);
}

function tryReverseHarmonyBridgePort(target: string, port: number | null): void {
  if (port === null) return;
  try {
    hdcRport(target, port, port);
  } catch {
    // Best-effort — emulator may still reach host directly
  }
}

async function setupHarmonyDriverRuntime(params: {
  config: ProvConfig;
  target: string;
  bundleName: string;
  bridge: SpanaBridgeChannel | undefined;
  reversedBridgePort: number | null;
}): Promise<RuntimeResult | null> {
  const { config, target, bundleName, bridge, reversedBridgePort } = params;
  const harmonyCfg = config.apps?.harmonyos;
  try {
    const driver = await runEffectPromise(
      createHarmonyDriver(target, bundleName, {
        ...ifDefined(harmonyCfg?.abilityName, (defined) => ({ abilityName: defined })),
        ...ifDefined(harmonyCfg?.webDebuggingPort ?? harmonyCfg?.cdpPort, (defined) => ({
          webDebuggingPort: defined,
        })),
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
    await disconnectBridgeQuietly(bridge);
    console.log(`HarmonyOS setup failed on ${target}: ${formatError(e)}`);
    return null;
  }
}

export async function buildLocalHarmonyRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const harmonyCfg = config.apps?.harmonyos;
  const bundleName = harmonyCfg?.bundleId ?? harmonyCfg?.packageName ?? "";
  const customAdapter = resolveDriverAdapter("harmonyos");
  if (customAdapter) {
    const bridge = await maybeStartBridge(harmonyCfg?.bridge, config.execution?.bridge);
    return buildCustomAdapterRuntime({
      customAdapter,
      platform: "harmonyos",
      appId: bundleName,
      config,
      bridge,
      resolvePath: resolveFromConfig,
      defaultParse: parseHarmonyLayout,
      includeDriverType: true,
    });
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
    hdcInstall(target, resolveFromConfig(harmonyCfg.appPath));
  }

  const bridge = await maybeStartBridge(harmonyCfg?.bridge, config.execution?.bridge);
  const reversedBridgePort = bridge?.port ?? null;
  tryReverseHarmonyBridgePort(target, reversedBridgePort);

  return setupHarmonyDriverRuntime({
    config,
    target,
    bundleName,
    bridge,
    reversedBridgePort,
  });
}

export async function buildLocalAndroidTvRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const tvCfg = config.apps?.["android-tv"];
  const packageName = tvCfg?.packageName ?? "";
  const serial =
    (targetDevice?.platform === "android-tv" ? targetDevice.id : undefined) ??
    tvCfg?.deviceId ??
    ensureAndroidDevice()?.serial;
  if (!serial) {
    console.log("No Android TV device/emulator available. Skipping android-tv platform.");
    return null;
  }
  if (tvCfg?.disableAnimations || config.defaults?.disableAnimations) {
    setAndroidAnimations(serial, false);
  }
  ensureAndroidAppInstalled(serial, packageName, tvCfg?.appPath, resolveFromConfig);
  const { createAndroidTvDriver } = await import("../drivers/android-tv/index.js");
  const bridge = await maybeStartBridge(tvCfg?.bridge, config.execution?.bridge);
  const driver = await runEffectPromise(
    createAndroidTvDriver({
      serial,
      packageName,
      activity: tvCfg?.activity,
    }),
  );
  const deviceInfo = await runEffectPromise(driver.getDeviceInfo);
  return {
    runtime: {
      driver: bridge ? { ...driver, domChannel: bridge } : driver,
      cleanup: cleanupOnce(
        () => runEffectPromise(driver.killApp("")),
        () => disconnectBridgeSafe(bridge),
      ),
      metadata: {
        platform: "android-tv",
        mode: "local",
        deviceId: serial,
      },
    },
    engineConfig: buildEngineConfig(
      packageName,
      "android-tv",
      parseAndroidHierarchy,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
      deviceInfo.driverType,
    ),
  };
}

export async function buildLocalTvOSRuntime(
  config: ProvConfig,
  targetDevice: DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | null> {
  const tvosCfg = config.apps?.tvos;
  const bundleId = tvosCfg?.bundleId ?? "";
  const udid = (targetDevice?.platform === "tvos" ? targetDevice.id : undefined) ?? tvosCfg?.udid;
  if (!udid && !tvosCfg?.wdaUrl) {
    const { firstTvOSSimulator } = await import("../device/ios.js");
    const discovered = firstTvOSSimulator();
    if (!discovered) {
      console.log("No tvOS simulator available. Skipping tvos platform.");
      return null;
    }
    return buildLocalTvOSRuntime(
      {
        ...config,
        apps: {
          ...config.apps,
          tvos: {
            bundleId,
            ...tvosCfg,
            udid: discovered.udid,
          },
        },
      },
      targetDevice,
      resolveFromConfig,
    );
  }
  const bridge = await maybeStartBridge(tvosCfg?.bridge, config.execution?.bridge);
  const { createTvOSDriver } = await import("../drivers/tvos/index.js");
  const driver = await runEffectPromise(
    createTvOSDriver({
      bundleId,
      udid,
      appPath: resolveOptionalPath(tvosCfg?.appPath, resolveFromConfig),
      wdaUrl: tvosCfg?.wdaUrl,
      engine: tvosCfg?.engine,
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
        platform: "tvos",
        mode: "local",
        deviceId: deviceInfo.deviceId,
      },
    },
    engineConfig: buildEngineConfig(
      bundleId,
      "tvos",
      parseIOSHierarchy,
      config,
      {
        width: deviceInfo.screenWidth,
        height: deviceInfo.screenHeight,
      },
      deviceInfo.driverType,
    ),
  };
}
