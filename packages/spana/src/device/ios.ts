import { Option, Schema } from "effect";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { optionalItems } from "../core/compact.js";
import { allocateFreePort, releasePort } from "../core/port-allocator.js";
import type { BatteryOptions, StatusBarOptions } from "../drivers/device-controls.js";

export interface SimctlCommandDeps {
  readonly command?: (file: string, args: string[], input?: string) => string;
}

const defaultSimctlRun = (file: string, args: string[], input?: string): string =>
  execFileSync(file, args, { encoding: "utf8", input, timeout: 15_000 });

function runSimctl(
  udid: string,
  subcommand: string,
  args: string[],
  deps?: SimctlCommandDeps,
  input?: string,
): string {
  const exec = deps?.command ?? defaultSimctlRun;
  return exec("xcrun", ["simctl", subcommand, udid, ...args], input);
}

export interface IOSSimulator {
  udid: string;
  name: string;
  state: "Booted" | "Shutdown" | (string & {});
  runtime: string; // e.g. "iOS 17.5"
  isAvailable: boolean;
}

export interface IOSDevice {
  udid: string;
  name: string;
  type: "simulator" | "device";
  state: string;
  runtime?: string;
}

const SimctlDeviceEntrySchema = Schema.Struct({
  udid: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  isAvailable: Schema.optional(Schema.Boolean),
});

const SimctlListJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    devices: Schema.optional(Schema.Record(Schema.String, Schema.Array(SimctlDeviceEntrySchema))),
  }),
);

type SimctlDeviceEntry = Schema.Schema.Type<typeof SimctlDeviceEntrySchema>;

function formatSimctlRuntime(runtime: string): string {
  return runtime.replace("com.apple.CoreSimulator.SimRuntime.", "").replaceAll("-", ".");
}

function isWellFormedDeviceId(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function mapSimctlRuntimeDevices(
  runtime: string,
  devices: readonly SimctlDeviceEntry[],
): IOSSimulator[] {
  const runtimeName = formatSimctlRuntime(runtime);
  return devices.flatMap((device) =>
    isWellFormedDeviceId(device.udid)
      ? [
          {
            udid: device.udid,
            name: device.name ?? "",
            state: device.state ?? "",
            runtime: runtimeName,
            isAvailable: device.isAvailable ?? true,
          },
        ]
      : [],
  );
}

/** Parse `xcrun simctl list devices -j` output, optionally filtering by runtime prefix (e.g. `"tvOS"`). */
export function parseSimctlSimulatorsOutput(
  output: string,
  runtimePrefix?: string,
): IOSSimulator[] {
  const decoded = Schema.decodeOption(SimctlListJsonSchema)(output);
  if (Option.isNone(decoded) || !decoded.value.devices) return [];

  const simulators: IOSSimulator[] = [];
  for (const [runtime, devices] of Object.entries(decoded.value.devices)) {
    const mapped = mapSimctlRuntimeDevices(runtime, devices);
    if (!runtimePrefix) {
      simulators.push(...mapped);
      continue;
    }
    const prefixLower = runtimePrefix.toLowerCase();
    for (const sim of mapped) {
      if (sim.runtime.toLowerCase().startsWith(prefixLower)) {
        simulators.push(sim);
      }
    }
  }
  return simulators;
}

/** List simulators for a given runtime prefix via `xcrun simctl list devices -j`. */
function listSimctlSimulators(runtimePrefix?: string): IOSSimulator[] {
  const res = spawnSync("xcrun", ["simctl", "list", "devices", "-j"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0 || !res.stdout) return [];
  return parseSimctlSimulatorsOutput(res.stdout, runtimePrefix);
}

/** List iOS simulators */
export function listIOSSimulators(): IOSSimulator[] {
  return listSimctlSimulators("iOS");
}

/** List tvOS simulators (filtering `tvOS` runtimes). */
export function listTvOSSimulators(): IOSSimulator[] {
  return listSimctlSimulators("tvOS");
}

/** Get first booted tvOS simulator, or first available tvOS simulator if none booted. */
export function firstTvOSSimulator(): IOSSimulator | null {
  const all = listTvOSSimulators().filter((s) => s.isAvailable);
  return all.find((s) => s.state === "Booted") ?? all[0] ?? null;
}

/** List booted iOS simulators */
export function listBootedSimulators(): IOSSimulator[] {
  return listIOSSimulators().filter((s) => s.state === "Booted" && s.isAvailable);
}

/** Get first booted simulator, or first available if none booted */
export function firstIOSSimulator(): IOSSimulator | null {
  const firstBooted = listBootedSimulators()[0];
  if (firstBooted) return firstBooted;

  return listIOSSimulators().find((s) => s.isAvailable) ?? null;
}

/** Check whether an app is installed on a simulator */
export function hasAppInstalledOnSimulator(udid: string, bundleId: string): boolean {
  if (!bundleId) return false;
  const res = spawnSync("xcrun", ["simctl", "get_app_container", udid, bundleId, "app"], {
    stdio: "ignore",
  });
  return !res.error && res.status === 0;
}

/** Prefer a simulator that already has the requested app installed (single `simctl list` call). */
export function firstIOSSimulatorWithApp(bundleId: string): IOSSimulator | null {
  const all = listIOSSimulators().filter((sim) => sim.isAvailable);
  const booted = all.filter((sim) => sim.state === "Booted");

  const bootedWithApp = booted.find((sim) => hasAppInstalledOnSimulator(sim.udid, bundleId));
  if (bootedWithApp) return bootedWithApp;

  const availableWithApp = all.find(
    (sim) => sim.state !== "Booted" && hasAppInstalledOnSimulator(sim.udid, bundleId),
  );
  if (availableWithApp) return availableWithApp;

  return booted[0] ?? all[0] ?? null;
}

function isSimSlimAvailable(): boolean {
  try {
    execFileSync("simslim", ["--version"], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Trim unneeded background daemons from an iOS Simulator with `simslim` (MobAI-App/simslim),
 * cutting per-simulator memory about 4× on macOS. Best-effort: `false` when `simslim` is missing
 * or fails.
 */
export function slimIOSSimulator(udid: string, opts?: { noReboot?: boolean }): boolean {
  if (!isSimSlimAvailable()) return false;
  const args = ["on", udid, ...(opts?.noReboot ? ["--no-reboot"] : [])];
  try {
    execFileSync("simslim", args, { stdio: "ignore", timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Enable or disable Reduce Motion on a booted iOS Simulator so push/modal transitions
 * complete as instant cross-fades instead of 350–500 ms slide animations.
 */
export function setSimulatorReduceMotion(udid: string, enabled: boolean): void {
  try {
    execFileSync(
      "xcrun",
      [
        "simctl",
        "spawn",
        udid,
        "defaults",
        "write",
        "com.apple.Accessibility",
        "ReduceMotionEnabled",
        "-int",
        enabled ? "1" : "0",
      ],
      { stdio: "ignore", timeout: 5000 },
    );
  } catch {
    // Non-critical — older runtimes or shut-down simulators may reject defaults write
  }
}

/**
 * Ensure an iOS simulator is available and booted.
 * If none booted, boots the first available simulator (preferring one with the app installed).
 * Returns the simulator or null if none available.
 */
export function ensureIOSSimulator(bundleId?: string): IOSSimulator | null {
  const sim = bundleId ? firstIOSSimulatorWithApp(bundleId) : firstIOSSimulator();
  if (!sim) return null;

  if (sim.state !== "Booted") {
    console.log(`Booting iOS simulator "${sim.name}"...`);
    bootSimulator(sim.udid);
  }

  return sim;
}

/** Boot a simulator by UDID */
export function bootSimulator(udid: string): void {
  // -b boots a shutdown simulator and also waits for SpringBoard on an already booting one.
  execFileSync("xcrun", ["simctl", "bootstatus", udid, "-b"], {
    stdio: "ignore",
    timeout: 300_000,
  });
}

/** Install app on simulator */
export function installOnSimulator(udid: string, appPath: string): void {
  execFileSync("xcrun", ["simctl", "install", udid, appPath], { timeout: 180_000 });
}

/** Launch app on simulator (with optional process launch arguments) */
export function launchOnSimulator(udid: string, bundleId: string, args?: string[]): void {
  const cmdArgs = ["simctl", "launch", udid, bundleId, ...optionalItems(args)];
  execFileSync("xcrun", cmdArgs, { timeout: 60_000 });
}

/** Launch app on simulator with a deep link URL (bypasses system confirmation dialog) */
export function launchWithUrlOnSimulator(udid: string, bundleId: string, url: string): void {
  execFileSync("xcrun", ["simctl", "launch", udid, bundleId, "--open-url", url], {
    timeout: 60_000,
  });
}

const UrlTypesJsonSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      CFBundleURLSchemes: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
);

/** List URL schemes registered by the installed app on simulator */
export function installedUrlSchemesOnSimulator(udid: string, bundleId: string): string[] {
  if (!bundleId) return [];

  const containerRes = spawnSync("xcrun", ["simctl", "get_app_container", udid, bundleId, "app"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (containerRes.error || containerRes.status !== 0) return [];

  const appPath = containerRes.stdout.trim();
  const plistRes = spawnSync(
    "plutil",
    ["-extract", "CFBundleURLTypes", "json", "-o", "-", `${appPath}/Info.plist`],
    {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (plistRes.error || plistRes.status !== 0 || !plistRes.stdout) return [];

  const decoded = Schema.decodeOption(UrlTypesJsonSchema)(plistRes.stdout);
  if (Option.isNone(decoded)) return [];
  return decoded.value.flatMap((entry) => entry.CFBundleURLSchemes ?? []);
}

/** Terminate app on simulator */
export function terminateOnSimulator(udid: string, bundleId: string): void {
  try {
    execFileSync("xcrun", ["simctl", "terminate", udid, bundleId], {
      stdio: "ignore",
      timeout: 30_000,
    });
  } catch {
    // May not be running
  }
}

/**
 * Clone an existing iOS Simulator for parallel multi-worker CI execution (`xcrun simctl clone`).
 * Returns the newly created simulator UDID.
 */
export function cloneIOSSimulator(sourceUdid: string, cloneName: string): string {
  const out = execFileSync("xcrun", ["simctl", "clone", sourceUdid, cloneName], {
    encoding: "utf-8",
  });
  const udid = out.trim();
  if (!udid) {
    throw new Error(`xcrun simctl clone returned empty UDID for ${sourceUdid}`);
  }
  return udid;
}

/** Shut down and delete a temporary cloned iOS Simulator (`xcrun simctl delete`). */
export function deleteIOSSimulator(udid: string): void {
  try {
    execFileSync("xcrun", ["simctl", "shutdown", udid], { stdio: "ignore" });
  } catch {
    // already shut down
  }
  execFileSync("xcrun", ["simctl", "delete", udid], { stdio: "ignore" });
}

// Physical device support

export interface IOSPhysicalDevice {
  udid: string;
  name: string;
  connectionType: "USB" | "Wi-Fi" | (string & {});
}

const DevicectlDeviceSchema = Schema.Struct({
  identifier: Schema.optional(Schema.String),
  hardwareProperties: Schema.optional(
    Schema.Struct({
      deviceType: Schema.optional(Schema.String),
      reality: Schema.optional(Schema.String),
      udid: Schema.optional(Schema.String),
    }),
  ),
  connectionProperties: Schema.optional(
    Schema.Struct({
      transportType: Schema.optional(Schema.String),
      tunnelState: Schema.optional(Schema.String),
    }),
  ),
  deviceProperties: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
    }),
  ),
});

const DevicectlListSchema = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({
      devices: Schema.optional(Schema.Array(DevicectlDeviceSchema)),
    }),
  ),
});

const DevicectlListJsonSchema = Schema.fromJsonString(DevicectlListSchema);

type DevicectlDeviceEntry = Schema.Schema.Type<typeof DevicectlDeviceSchema>;

function isPhysicalAppleDevice(device: DevicectlDeviceEntry): boolean {
  const hw = device.hardwareProperties;
  const conn = device.connectionProperties;
  // Xcode 26+/27+ devicectl also lists booted simulators with
  // reality: "simulated" and transportType: "sameMachine". Never treat them
  // as physical devices.
  if (hw?.reality === "simulated" || conn?.transportType === "sameMachine") {
    return false;
  }
  const deviceType = hw?.deviceType ?? "";
  return deviceType === "iPhone" || deviceType === "iPad";
}

function toPhysicalDevice(device: DevicectlDeviceEntry): IOSPhysicalDevice | null {
  if (!isPhysicalAppleDevice(device)) return null;
  const transport = device.connectionProperties?.transportType;
  const state = device.connectionProperties?.tunnelState;

  // Only treat iPhones/iPads with an active tunnel as available physical
  // devices. devicectl can report remembered Wi-Fi devices with a transport
  // but tunnelState "disconnected", which should not trigger a device-first
  // test run attempt.
  if (!transport || state !== "connected") {
    return null;
  }

  const udid = device.hardwareProperties?.udid ?? device.identifier;
  if (!isWellFormedDeviceId(udid)) return null;
  return {
    udid,
    name: device.deviceProperties?.name ?? "Unknown",
    connectionType: transport === "wired" ? "USB" : transport,
  };
}

/**
 * Parse `xcrun devicectl list devices --json-output` JSON and return only
 * connected physical iOS devices (excluding booted simulators that Xcode 26+/27+
 * also reports with `reality: "simulated"` or `transportType: "sameMachine"`).
 */
export function parseDevicectlPhysicalDevices(
  data: Schema.Schema.Type<typeof DevicectlListSchema>,
): IOSPhysicalDevice[] {
  const rawDevices = data.result?.devices ?? [];
  const devices: IOSPhysicalDevice[] = [];
  for (const device of rawDevices) {
    const physical = toPhysicalDevice(device);
    if (physical) devices.push(physical);
  }
  return devices;
}

interface UsbDeviceNode {
  readonly serial_num?: string;
  readonly ["_name"]?: string;
  readonly ["_items"]?: readonly UsbDeviceNode[];
}

const UsbDeviceNodeSchema: Schema.Codec<UsbDeviceNode> = Schema.Struct({
  serial_num: Schema.optionalKey(Schema.String),
  ["_name"]: Schema.optionalKey(Schema.String),
  ["_items"]: Schema.optionalKey(Schema.Array(Schema.suspend(() => UsbDeviceNodeSchema))),
});

const SystemProfilerUsbJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    SPUSBDataType: Schema.optional(Schema.Array(UsbDeviceNodeSchema)),
  }),
);

export interface SecureTempJsonFile {
  readonly directory: string;
  readonly path: string;
  readonly cleanup: () => void;
}

/** Unique private output file for devicectl; fixed `/tmp` names are collision- and symlink-prone. */
export function createSecureTempJsonFile(prefix: string): SecureTempJsonFile | null {
  try {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    return {
      directory,
      path: join(directory, "output.json"),
      cleanup: () => rmSync(directory, { recursive: true, force: true }),
    };
  } catch {
    return null;
  }
}

function readJsonFile(file: SecureTempJsonFile): string | null {
  try {
    return readFileSync(file.path, "utf-8");
  } catch {
    return null;
  }
}

const DevicectlAppsJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(
      Schema.Struct({
        apps: Schema.optional(
          Schema.Array(Schema.Struct({ bundleIdentifier: Schema.optional(Schema.String) })),
        ),
      }),
    ),
  }),
);

/** Parsed app inventory, or undefined when devicectl did not report one. */
export function parseDevicectlAppBundleIds(output: string): readonly string[] | undefined {
  const decoded = Schema.decodeOption(DevicectlAppsJsonSchema)(output);
  if (Option.isNone(decoded)) return undefined;
  const apps = decoded.value.result?.apps;
  if (!apps) return undefined;
  return apps.flatMap((app) =>
    typeof app.bundleIdentifier === "string" ? [app.bundleIdentifier] : [],
  );
}

/** Exact bundle-id membership in `devicectl device info apps --json-output` output. */
export function devicectlAppListIncludes(output: string, bundleId: string): boolean {
  return (parseDevicectlAppBundleIds(output) ?? []).includes(bundleId);
}

function listPhysicalDevicesViaDevicectl(): IOSPhysicalDevice[] | null {
  const tmpFile = createSecureTempJsonFile("spana-devicectl-");
  if (!tmpFile) return null;
  try {
    const res = spawnSync(
      "xcrun",
      ["devicectl", "list", "devices", "--json-output", tmpFile.path],
      {
        timeout: 10_000,
        stdio: "ignore",
      },
    );
    if (res.error || res.status !== 0) return null;
    const output = readJsonFile(tmpFile);
    if (output === null) return null;
    const decoded = Schema.decodeOption(DevicectlListJsonSchema)(output);
    if (Option.isNone(decoded)) return null;
    return parseDevicectlPhysicalDevices(decoded.value);
  } finally {
    tmpFile.cleanup();
  }
}

function collectUsbIOSDevices(items: readonly UsbDeviceNode[], devices: IOSPhysicalDevice[]): void {
  for (const item of items) {
    const itemName = item["_name"];
    if (item.serial_num && /iPhone|iPad|iPod/i.test(itemName ?? "")) {
      devices.push({
        udid: item.serial_num.replaceAll("-", ""),
        name: itemName ?? "iOS Device",
        connectionType: "USB",
      });
    }
    const children = item["_items"];
    if (children) collectUsbIOSDevices(children, devices);
  }
}

function listPhysicalDevicesViaSystemProfiler(): IOSPhysicalDevice[] {
  const res = spawnSync("system_profiler", ["SPUSBDataType", "-json"], {
    encoding: "utf-8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0 || !res.stdout) return [];

  const decoded = Schema.decodeOption(SystemProfilerUsbJsonSchema)(res.stdout);
  if (Option.isNone(decoded)) return [];

  const devices: IOSPhysicalDevice[] = [];
  collectUsbIOSDevices(decoded.value.SPUSBDataType ?? [], devices);
  return devices;
}

/**
 * List connected physical iOS devices using xcrun devicectl (Xcode 15+).
 * Falls back to system_profiler if devicectl is unavailable.
 */
export function listIOSPhysicalDevices(): IOSPhysicalDevice[] {
  const fromDevicectl = listPhysicalDevicesViaDevicectl();
  if (fromDevicectl !== null) return fromDevicectl;
  return listPhysicalDevicesViaSystemProfiler();
}

/** Get first connected physical iOS device */
export function firstIOSPhysicalDevice(): IOSPhysicalDevice | null {
  const devices = listIOSPhysicalDevices();
  return devices[0] ?? null;
}

/**
 * Start iproxy to tunnel a port from localhost to a physical device via USB.
 * Requires libimobiledevice (`brew install libimobiledevice`).
 *
 * @returns A cleanup function to kill the iproxy process.
 */
function assertValidNetworkPort(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new RangeError(`${label} must be an integer between 1 and 65535 (got ${value})`);
  }
}

export function startIproxy(udid: string, localPort: number, devicePort: number) {
  if (!udid.trim()) throw new RangeError("iOS device UDID must not be empty");
  assertValidNetworkPort(localPort, "iproxy localPort");
  assertValidNetworkPort(devicePort, "iproxy devicePort");
  // Check iproxy is available
  try {
    execFileSync("which", ["iproxy"], { stdio: "ignore" });
  } catch {
    throw new Error("iproxy not found. Install with: brew install libimobiledevice");
  }

  const proc = spawn("iproxy", [`${localPort}:${devicePort}`, "-u", udid], {
    stdio: "ignore",
    detached: true,
  });
  proc.unref();

  // Give iproxy a moment to bind
  const waitUntil = Date.now() + 1500;
  while (Date.now() < waitUntil) {
    /* busy wait */
  }

  return {
    host: "localhost",
    port: localPort,
    cleanup: () => {
      try {
        proc.kill();
      } catch {
        // already dead
      }
    },
  };
}

/**
 * Connect to a physical iOS device for testing.
 * Sets up iproxy tunnel and returns connection info for WDA.
 *
 * WDA must be pre-installed and running on the device.
 * Install with: xcodebuild -project WebDriverAgent.xcodeproj -scheme WebDriverAgentRunner
 *               -destination "id=<UDID>" test
 */
export async function connectPhysicalDevice(udid: string, wdaPort = 8100) {
  const localPort = await allocateFreePort(8100);

  try {
    const tunnel = startIproxy(udid, localPort, wdaPort);
    return {
      ...tunnel,
      cleanup: () => {
        tunnel.cleanup();
        releasePort(localPort);
      },
    };
  } catch (error) {
    releasePort(localPort);
    throw error;
  }
}

/**
 * Install an app on a physical iOS device using xcrun devicectl (Xcode 15+).
 * Accepts .app bundles or .ipa files.
 */
function installOnPhysicalDevice(udid: string, appPath: string): void {
  try {
    execFileSync("xcrun", ["devicectl", "device", "install", "app", "--device", udid, appPath], {
      stdio: "inherit",
      timeout: 120_000,
    });
  } catch {
    throw new Error(
      `Failed to install app on device ${udid}. Ensure the app is signed for this device.`,
    );
  }
}

/**
 * Check if an app is installed on a physical device.
 */
function hasAppOnPhysicalDevice(udid: string, bundleId: string): boolean {
  if (!bundleId) return false;
  const tmpFile = createSecureTempJsonFile("spana-applist-");
  if (!tmpFile) {
    throw new Error("Unable to create a temporary file for physical iOS app inspection");
  }
  try {
    const res = spawnSync(
      "xcrun",
      ["devicectl", "device", "info", "apps", "--device", udid, "--json-output", tmpFile.path],
      { timeout: 15_000, stdio: "ignore" },
    );
    if (res.error || res.status !== 0) {
      throw new Error(`Unable to inspect installed apps on physical iOS device ${udid}`);
    }
    const output = readJsonFile(tmpFile);
    const bundleIds = output === null ? undefined : parseDevicectlAppBundleIds(output);
    if (!bundleIds) {
      throw new Error(`Unable to read installed apps on physical iOS device ${udid}`);
    }
    return bundleIds.includes(bundleId);
  } finally {
    tmpFile.cleanup();
  }
}

// Network control helpers (pfctl / dnctl)
// WARNING: These functions affect the entire host Mac's network stack.
// iOS simulators share the host network — there is no per-simulator isolation.
// Requires sudo.

/** pfctl anchor name used by spana for network rules */
const SPANA_ANCHOR = "com.spana.network";

export interface NetworkCommandDeps {
  readonly command?: (file: string, args: string[], input?: string) => unknown;
}

const defaultNetworkRun = (file: string, args: string[], input?: string): void => {
  execFileSync(file, args, {
    input,
    stdio: input === undefined ? "ignore" : ["pipe", "ignore", "ignore"],
  });
};

function runNetworkCommand(
  file: string,
  args: string[],
  deps?: NetworkCommandDeps,
  input?: string,
): void {
  (deps?.command ?? defaultNetworkRun)(file, args, input);
}

/**
 * Block or unblock all outbound network traffic using pfctl.
 * When enabled, adds a "block out all" rule to the spana anchor.
 * When disabled, flushes all rules from the spana anchor.
 */
export function pfctlSetOffline(enable: boolean, deps?: NetworkCommandDeps): void {
  if (enable) {
    runNetworkCommand("sudo", ["pfctl", "-a", SPANA_ANCHOR, "-f", "-"], deps, "block out all\n");
    try {
      runNetworkCommand("sudo", ["pfctl", "-e"], deps);
    } catch {
      // May already be enabled
    }
  } else {
    try {
      runNetworkCommand("sudo", ["pfctl", "-a", SPANA_ANCHOR, "-F", "all"], deps);
    } catch {
      // Ignore errors
    }
  }
}

/**
 * Throttle network using dnctl pipe and pfctl dummynet rules.
 * Configures bandwidth and delay for all outbound traffic.
 */
export function pfctlSetThrottle(
  throughputKbps: number,
  delayMs: number,
  deps?: NetworkCommandDeps,
): void {
  if (!Number.isFinite(throughputKbps) || throughputKbps < 0) {
    throw new RangeError(
      `throughputKbps must be a finite non-negative number (got ${throughputKbps})`,
    );
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError(`delayMs must be a finite non-negative number (got ${delayMs})`);
  }
  runNetworkCommand(
    "sudo",
    ["dnctl", "pipe", "1", "config", "bw", `${throughputKbps}Kbit/s`, "delay", `${delayMs}ms`],
    deps,
  );
  runNetworkCommand(
    "sudo",
    ["pfctl", "-a", SPANA_ANCHOR, "-f", "-"],
    deps,
    "dummynet out all pipe 1\n",
  );
  try {
    runNetworkCommand("sudo", ["pfctl", "-e"], deps);
  } catch {
    // May already be enabled
  }
}

/**
 * Reset all network modifications — flush pfctl anchor rules and dnctl pipes.
 */
export function pfctlResetNetwork(deps?: NetworkCommandDeps): void {
  try {
    runNetworkCommand("sudo", ["pfctl", "-a", SPANA_ANCHOR, "-F", "all"], deps);
  } catch {
    // Ignore errors
  }
  try {
    runNetworkCommand("sudo", ["dnctl", "-q", "flush"], deps);
  } catch {
    // Ignore errors
  }
}

/** Reset simulator keychain (removes all stored passwords and certificates) */
export function resetSimulatorKeychain(udid: string): void {
  execFileSync("xcrun", ["simctl", "keychain", udid, "reset"], { stdio: "ignore" });
}

/**
 * Ensure an app is installed on the target device (simulator or physical).
 * Installs from appPath if not already present.
 */
export function ensureAppInstalled(opts: {
  udid: string;
  bundleId: string;
  appPath: string;
  isPhysicalDevice: boolean;
}): void {
  const { udid, bundleId, appPath, isPhysicalDevice } = opts;

  if (isPhysicalDevice) {
    if (!hasAppOnPhysicalDevice(udid, bundleId)) {
      console.log(`Installing ${bundleId} on physical device...`);
      installOnPhysicalDevice(udid, appPath);
    }
  } else {
    if (!hasAppInstalledOnSimulator(udid, bundleId)) {
      console.log(`Installing ${bundleId} on simulator...`);
      installOnSimulator(udid, appPath);
    }
  }
}

// ── Mobile OS & hardware simulation helpers ─────────────────────────

function assertSimulatorRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be a finite number between ${min} and ${max} (got ${value})`);
  }
  return value;
}

/** Override or clear iOS Simulator status bar appearance via `xcrun simctl status_bar`. */
export function setSimulatorStatusBar(
  udid: string,
  opts: StatusBarOptions,
  deps?: SimctlCommandDeps,
): void {
  if (opts.reset) {
    runSimctl(udid, "status_bar", ["clear"], deps);
    return;
  }
  const args = ["override"];
  if (opts.time !== undefined) {
    args.push("--time", opts.time);
  }
  if (opts.wifiLevel !== undefined) {
    const wifiBars = Math.round(assertSimulatorRange(opts.wifiLevel, 0, 3, "Wi-Fi level"));
    args.push("--wifiBars", String(wifiBars));
  }
  if (opts.batteryLevel !== undefined) {
    const batteryLevel = Math.round(
      assertSimulatorRange(opts.batteryLevel, 0, 100, "Battery level"),
    );
    args.push("--batteryLevel", String(batteryLevel));
  }
  if (args.length === 1) return;
  runSimctl(udid, "status_bar", args, deps);
}

/** Override or clear iOS Simulator battery level and charging state via `xcrun simctl status_bar`. */
export function setSimulatorBattery(
  udid: string,
  opts: BatteryOptions,
  deps?: SimctlCommandDeps,
): void {
  if (opts.reset) {
    runSimctl(udid, "status_bar", ["clear"], deps);
    return;
  }
  const args = ["override"];
  const roundedLevel =
    opts.level !== undefined
      ? Math.round(assertSimulatorRange(opts.level, 0, 100, "Battery level"))
      : undefined;
  if (roundedLevel !== undefined) {
    args.push("--batteryLevel", String(roundedLevel));
  }
  if (opts.charging !== undefined) {
    let batteryState = "discharging";
    if (opts.charging) {
      batteryState = roundedLevel !== undefined && roundedLevel >= 100 ? "charged" : "charging";
    }
    args.push("--batteryState", batteryState);
  }
  if (args.length === 1) return;
  runSimctl(udid, "status_bar", args, deps);
}

/** Write plain text to the iOS Simulator pasteboard via `xcrun simctl pbcopy` (stdin). */
export function setSimulatorClipboard(udid: string, text: string, deps?: SimctlCommandDeps): void {
  runSimctl(udid, "pbcopy", [], deps, text);
}

/** Read plain text from the iOS Simulator pasteboard via `xcrun simctl pbpaste`. */
export function getSimulatorClipboard(udid: string, deps?: SimctlCommandDeps): string {
  return runSimctl(udid, "pbpaste", [], deps);
}

/** Post a shake gesture notification to an iOS Simulator via `xcrun simctl notify_post`. */
export function shakeSimulator(udid: string, deps?: SimctlCommandDeps): void {
  runSimctl(udid, "notify_post", ["com.apple.UIKit.simulatorShake"], deps);
}

/**
 * Post a memory warning Darwin notification on an iOS Simulator.
 * Note: `com.apple.UIKit.memoryWarning` is delivered simulator-wide; `bundleId` is accepted
 * for API symmetry with Android's package-scoped `am send-trim-memory`.
 */
export function triggerSimulatorMemoryWarning(
  udid: string,
  _bundleId?: string,
  deps?: SimctlCommandDeps,
): void {
  runSimctl(udid, "notify_post", ["com.apple.UIKit.memoryWarning"], deps);
}
