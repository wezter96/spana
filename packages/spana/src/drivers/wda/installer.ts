import { ifDefined } from "../../core/compact.js";
import { WDAClient } from "./client.js";
import { startIproxy } from "../../device/ios.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { allocateFreePort, releasePort } from "../../core/port-allocator.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../../runtime/daemon-manager.js";

const MODULE_DIR = fileURLToPath(new URL(".", import.meta.url));

export interface WDASetupOptions {
  /** Reuse a healthy warm WDA daemon if already running, and leave it up between runs */
  warm?: boolean;
  /** Optional custom daemon registry file path */
  daemonStateFile?: string;
}

interface WDASetupResult {
  host: string;
  port: number;
  cleanup: () => void;
  reusedWarmDaemon?: boolean;
  warmSessionId?: string;
}

function findPackageDirUpwards(startDir: string, packageName: string): string | null {
  let dir = resolve(startDir);
  for (;;) {
    const pkgDir = join(dir, "node_modules", packageName);
    if (existsSync(join(pkgDir, "package.json"))) {
      return pkgDir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolveOptionalPackageDir(packageName: string): string | null {
  return (
    findPackageDirUpwards(MODULE_DIR, packageName) ??
    findPackageDirUpwards(process.cwd(), packageName)
  );
}

/** Find the WDA Xcode project directory */
function findWDAProject(): string | null {
  const appiumWDA = resolveOptionalPackageDir("appium-webdriveragent");
  const projectWDA = resolve(process.cwd(), "drivers/ios/WebDriverAgent");
  const provWDA = resolve(MODULE_DIR, "../../../../drivers/ios/WebDriverAgent");
  const maestroRunnerWDA = resolve(
    MODULE_DIR,
    "../../../../../../maestro-runner/drivers/ios/WebDriverAgent",
  );

  for (const wdaPath of [projectWDA, provWDA, maestroRunnerWDA, appiumWDA]) {
    if (!wdaPath) continue;
    if (existsSync(resolve(wdaPath, "WebDriverAgent.xcodeproj"))) {
      return wdaPath;
    }
  }
  return null;
}

/**
 * Locate the cached `*.xctestrun` file produced by `xcodebuild build-for-testing`
 * inside `<derivedDataPath>/Build/Products/`. Using `-xctestrun` avoids Xcode
 * reparsing the project graph on every `test-without-building` invocation.
 */
export function findXctestrunFile(derivedDataPath: string): string | null {
  const productsDir = resolve(derivedDataPath, "Build", "Products");
  if (!existsSync(productsDir)) return null;
  let files: string[] = [];
  try {
    files = readdirSync(productsDir);
  } catch {
    files = [];
  }
  const xctestrun = files.find((f) => f.endsWith(".xctestrun") && !f.startsWith("._"));
  return xctestrun ? join(productsDir, xctestrun) : null;
}

export function buildWdaBuildArgs(
  wdaPath: string,
  udid: string,
  derivedDataPath: string,
  signing?: { teamId: string; identity: string },
): string[] {
  const platform = signing ? "iOS" : "iOS Simulator";
  return [
    "build-for-testing",
    "-project",
    resolve(wdaPath, "WebDriverAgent.xcodeproj"),
    "-scheme",
    "WebDriverAgentRunner",
    "-destination",
    `platform=${platform},id=${udid}`,
    "-derivedDataPath",
    derivedDataPath,
    ...(signing
      ? [
          `DEVELOPMENT_TEAM=${signing.teamId}`,
          `CODE_SIGN_IDENTITY=${signing.identity}`,
          "CODE_SIGNING_REQUIRED=YES",
          "CODE_SIGNING_ALLOWED=YES",
        ]
      : ["CODE_SIGN_IDENTITY=", "CODE_SIGNING_REQUIRED=NO", "CODE_SIGNING_ALLOWED=NO"]),
    "GCC_TREAT_WARNINGS_AS_ERRORS=0",
    ...(signing ? ["-allowProvisioningUpdates"] : []),
    "-quiet",
  ];
}

/** Build WDA for a specific simulator using build-for-testing */
export function buildWDA(simulatorUDID: string): string {
  const wdaPath = findWDAProject();
  if (!wdaPath) {
    throw new Error(
      "WebDriverAgent project not found. Install appium-webdriveragent or place WDA in drivers/ios/WebDriverAgent/",
    );
  }

  const derivedDataPath = resolve(wdaPath, "../../.wda-builds", simulatorUDID);

  console.log("Building WebDriverAgent for simulator...");

  execFileSync("xcodebuild", buildWdaBuildArgs(wdaPath, simulatorUDID, derivedDataPath), {
    stdio: "inherit",
    timeout: 600_000,
  });

  console.log("WebDriverAgent built successfully.");
  return derivedDataPath;
}

/**
 * Build the `xcodebuild test-without-building` argument list.
 * Prefers cached `-xctestrun <file>` when present (no compile/scheme resolution).
 */
export function buildWdaLaunchArgs(params: {
  udid: string;
  isPhysicalDevice: boolean;
  derivedDataPath: string;
  wdaProjectPath?: string;
  xctestrunPath?: string | null;
}): string[] {
  const destination = params.isPhysicalDevice
    ? `id=${params.udid}`
    : `platform=iOS Simulator,id=${params.udid}`;

  if (params.xctestrunPath) {
    return [
      "test-without-building",
      "-xctestrun",
      params.xctestrunPath,
      "-destination",
      destination,
    ];
  }

  return [
    "test-without-building",
    "-project",
    resolve(params.wdaProjectPath ?? "", "WebDriverAgent.xcodeproj"),
    "-scheme",
    "WebDriverAgentRunner",
    "-destination",
    destination,
    "-derivedDataPath",
    params.derivedDataPath,
  ];
}

/** Start WDA on a simulator using xcodebuild test-without-building */
export function startWDA(
  simulatorUDID: string,
  port: number = 8100,
  derivedDataPath?: string,
): ChildProcess {
  const wdaPath = findWDAProject();
  if (!wdaPath) {
    throw new Error("WebDriverAgent project not found");
  }

  const ddPath = derivedDataPath ?? resolve(wdaPath, "../../.wda-builds", simulatorUDID);
  const xctestrunPath = findXctestrunFile(ddPath);

  // Set both USE_PORT and TEST_RUNNER_USE_PORT so WDA honors the port whether
  // launched via -xctestrun or via -project/-scheme.
  const env = {
    ...process.env,
    USE_PORT: String(port),
    TEST_RUNNER_USE_PORT: String(port),
  };

  console.log(`Starting WebDriverAgent on port ${port}...`);

  const args = buildWdaLaunchArgs({
    udid: simulatorUDID,
    isPhysicalDevice: false,
    derivedDataPath: ddPath,
    wdaProjectPath: wdaPath,
    xctestrunPath,
  });

  // A detached runner must not hold the CLI's stdout pipe open after a failed session.
  const logPath = process.env["SPANA_WDA_XCODE_LOG"];
  const log = logPath ? openSync(logPath, "a") : undefined;
  try {
    const child = spawn("xcodebuild", args, {
      env,
      stdio: log === undefined ? "ignore" : ["ignore", log, log],
      detached: true,
    });
    child.unref();
    return child;
  } finally {
    if (log !== undefined) closeSync(log);
  }
}

/** Stop a specific WDA process spawned by startWDA/startWDAOnDevice. */
export function stopWDA(proc: ChildProcess | null | undefined): void {
  if (proc) {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }
}

/** Build WDA for a physical device with code signing */
function buildWDAForDevice(
  deviceUDID: string,
  teamId: string,
  signingIdentity = "Apple Development",
): string {
  const wdaPath = findWDAProject();
  if (!wdaPath) {
    throw new Error(
      "WebDriverAgent project not found. Install appium-webdriveragent or place WDA in drivers/ios/WebDriverAgent/",
    );
  }

  const derivedDataPath = resolve(wdaPath, "../../.wda-builds", deviceUDID);

  console.log("Building WebDriverAgent for physical device...");

  execFileSync(
    "xcodebuild",
    buildWdaBuildArgs(wdaPath, deviceUDID, derivedDataPath, { teamId, identity: signingIdentity }),
    { stdio: "inherit", timeout: 600_000 },
  );

  console.log("WebDriverAgent built for device successfully.");
  return derivedDataPath;
}

/** Start WDA on a physical device */
function startWDAOnDevice(
  deviceUDID: string,
  port: number = 8100,
  derivedDataPath?: string,
): ChildProcess {
  const wdaPath = findWDAProject();
  if (!wdaPath) throw new Error("WebDriverAgent project not found");

  const ddPath = derivedDataPath ?? resolve(wdaPath, "../../.wda-builds", deviceUDID);
  const xctestrunPath = findXctestrunFile(ddPath);
  const env = {
    ...process.env,
    USE_PORT: String(port),
    TEST_RUNNER_USE_PORT: String(port),
  };

  console.log(`Starting WebDriverAgent on physical device (port ${port})...`);

  const args = buildWdaLaunchArgs({
    udid: deviceUDID,
    isPhysicalDevice: true,
    derivedDataPath: ddPath,
    wdaProjectPath: wdaPath,
    xctestrunPath,
  });

  const child = spawn("xcodebuild", args, { env, stdio: "ignore", detached: true });

  child.unref();
  return child;
}

async function tryReuseWarmWda(
  udid: string,
  options: WDASetupOptions,
): Promise<WDASetupResult | null> {
  const existing = await getHealthyWarmDaemon("wda", udid, {
    ...ifDefined(options.daemonStateFile, (defined) => ({ stateFile: defined })),
  });
  if (!existing) return null;
  console.log(`Reusing warm WebDriverAgent daemon on ${existing.host}:${existing.port}`);
  return {
    host: existing.host,
    port: existing.port,
    reusedWarmDaemon: true,
    ...ifDefined(existing.sessionId, (defined) => ({ warmSessionId: defined })),
    cleanup: () => {
      // Intentionally keep warm daemon running across runs
    },
  };
}

export async function pollWdaStatusReady(
  port: number,
  deadline: number,
  intervalMs: number,
  runner?: Pick<ChildProcess, "exitCode" | "signalCode">,
): Promise<boolean> {
  if (runner && (runner.exitCode !== null || runner.signalCode !== null)) {
    throw new Error(
      `xcodebuild exited before WebDriverAgent became ready (${runner.signalCode ?? runner.exitCode})`,
    );
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  const probe = new WDAClient("127.0.0.1", port, { requestTimeoutMs: Math.min(3000, remaining) });
  const status = await probe.getStatus().catch(() => undefined);
  if (
    status?.["ready"] === true ||
    (status?.["ready"] === undefined && status?.["state"] === "success")
  )
    return true;
  const wait = Math.min(intervalMs, deadline - Date.now());
  if (wait <= 0) return false;
  await new Promise((resume) => setTimeout(resume, wait));
  return pollWdaStatusReady(port, deadline, Math.min(2000, intervalMs * 2), runner);
}

function registerWarmWdaIfRequested(params: {
  warm: boolean;
  deviceId: string;
  host: string;
  port: number;
  pid: number | undefined;
  derivedDataPath: string;
  daemonStateFile?: string | undefined;
}): void {
  if (!params.warm) return;
  registerWarmDaemon(
    {
      kind: "wda",
      deviceId: params.deviceId,
      host: params.host,
      port: params.port,
      ...ifDefined(params.pid, (value) => ({ pid: value })),
      ...ifDefined(findXctestrunFile(params.derivedDataPath) ?? undefined, (value) => ({
        xctestrunPath: value,
      })),
      startedAt: new Date().toISOString(),
    },
    params.daemonStateFile,
  );
}

function terminateStaleSimulatorWda(simulatorUDID: string): void {
  // Terminate any stale WDA runner (e.g. left behind by an earlier Appium
  // session) before launching ours so its port doesn't fool the /status check.
  try {
    execFileSync(
      "xcrun",
      ["simctl", "terminate", simulatorUDID, "com.facebook.WebDriverAgentRunner.xctrunner"],
      {
        stdio: "ignore",
        timeout: 5000,
      },
    );
  } catch {
    // Ignore — runner may not be running
  }
}

function resolveSimulatorWdaTimeoutSec(): number {
  const launchTimeout = Number(process.env["SPANA_WDA_LAUNCH_TIMEOUT_SECONDS"]);
  return Number.isSafeInteger(launchTimeout) && launchTimeout > 0 ? launchTimeout : 60;
}

/** Full setup for physical device: reuse warm daemon or build, start WDA, tunnel via iproxy, wait for ready */
export async function setupWDAForDevice(
  deviceUDID: string,
  port: number = 8100,
  teamId: string,
  signingIdentity?: string,
  options: WDASetupOptions = {},
): Promise<WDASetupResult> {
  const warm = options.warm ?? process.env["SPANA_WARM_DAEMON"] === "1";

  if (warm) {
    const reused = await tryReuseWarmWda(deviceUDID, options);
    if (reused) return reused;
  }

  let wdaProcess: ChildProcess | null = null;
  let tunnel: { host: string; port: number; cleanup: () => void } | null = null;

  try {
    const wdaPath = findWDAProject();
    if (!wdaPath) throw new Error("WebDriverAgent project not found");

    const derivedDataPath = resolve(wdaPath, "../../.wda-builds", deviceUDID);
    const buildProductsDir = resolve(derivedDataPath, "Build", "Products");

    if (!existsSync(buildProductsDir)) {
      buildWDAForDevice(deviceUDID, teamId, signingIdentity);
    }

    wdaProcess = startWDAOnDevice(deviceUDID, 8100, derivedDataPath);
    await once(wdaProcess, "spawn");
    tunnel = startIproxy(deviceUDID, port, 8100);

    const maxRetries = 45;
    const ready = await pollWdaStatusReady(
      tunnel.port,
      Date.now() + maxRetries * 1000,
      1000,
      wdaProcess,
    );
    if (!ready) {
      throw new Error(`WebDriverAgent did not start on device within ${maxRetries} seconds`);
    }

    console.log(`WebDriverAgent ready on physical device (port ${tunnel.port})`);
    const activeProcess = wdaProcess;
    const activeTunnel = tunnel;
    registerWarmWdaIfRequested({
      warm,
      deviceId: deviceUDID,
      host: activeTunnel.host,
      port: activeTunnel.port,
      pid: activeProcess.pid,
      derivedDataPath,
      daemonStateFile: options.daemonStateFile,
    });
    return {
      host: activeTunnel.host,
      port: activeTunnel.port,
      reusedWarmDaemon: false,
      cleanup: () => {
        if (warm) return;
        stopWDA(activeProcess);
        activeTunnel.cleanup();
        releasePort(port);
      },
    };
  } catch (error) {
    stopWDA(wdaProcess);
    tunnel?.cleanup();
    releasePort(port);
    throw error;
  }
}

/** Full setup: reuse warm daemon or build if needed, start WDA, wait for it to be ready */
export async function setupWDA(
  simulatorUDID: string,
  port?: number,
  options: WDASetupOptions = {},
): Promise<WDASetupResult> {
  const warm = options.warm ?? process.env["SPANA_WARM_DAEMON"] === "1";

  if (warm) {
    const reused = await tryReuseWarmWda(simulatorUDID, options);
    if (reused) return reused;
  }

  const actualPort = port ?? (await allocateFreePort(8100));
  let runner: ChildProcess | undefined;
  try {
    const wdaPath = findWDAProject();
    if (!wdaPath) throw new Error("WebDriverAgent project not found");
    const derivedDataPath = resolve(wdaPath, "../../.wda-builds", simulatorUDID);
    if (!findXctestrunFile(derivedDataPath)) buildWDA(simulatorUDID);

    terminateStaleSimulatorWda(simulatorUDID);
    runner = startWDA(simulatorUDID, actualPort, derivedDataPath);
    await once(runner, "spawn");
    const timeoutSec = resolveSimulatorWdaTimeoutSec();
    const ready = await pollWdaStatusReady(actualPort, Date.now() + timeoutSec * 1000, 250, runner);
    if (!ready) throw new Error(`WebDriverAgent did not start within ${timeoutSec} seconds`);

    console.log(`WebDriverAgent ready on port ${actualPort}`);
    registerWarmWdaIfRequested({
      warm,
      deviceId: simulatorUDID,
      host: "localhost",
      port: actualPort,
      pid: runner.pid,
      derivedDataPath,
      daemonStateFile: options.daemonStateFile,
    });
    return {
      host: "localhost",
      port: actualPort,
      reusedWarmDaemon: false,
      cleanup: () => {
        if (warm) return;
        stopWDA(runner);
        releasePort(actualPort);
      },
    };
  } catch (error) {
    stopWDA(runner);
    releasePort(actualPort);
    throw error;
  }
}
