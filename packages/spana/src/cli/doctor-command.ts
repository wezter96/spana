import { ifDefined } from "../core/compact.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { Predicate } from "effect";
import { asOptString, isRecord } from "../core/type-guards.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import {
  formatTargetMatrixTable,
  resolveTargetDescriptor,
  type HostOS,
  type TargetDescriptor,
} from "../core/target-matrix.js";
import { discoverAndroidWebViewSockets } from "../channels/android-cdp.js";
import { isWebKitDebugProxyInstalled } from "../channels/webkit-inspector.js";
import { listWarmDaemons, type WarmDaemonRecord } from "../runtime/daemon-manager.js";
import { resolveElectrobunLaunchPlan } from "../drivers/electrobun.js";

interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  message: string;
  fix?: string;
}

interface IOSWebViewInspectorInfo {
  socketPath: string | null;
  pages: Array<{ appId: string; pageId: number; url?: string; title?: string }>;
}

interface PlatformCheckResult {
  checks: DoctorCheck[];
  ok: boolean;
}

interface PlatformCheckContext {
  config: ProvConfig;
  probes: DoctorProbes;
  warmByPort: Map<number, WarmDaemonRecord>;
}

export interface DoctorOptions {
  configPath?: string | undefined;
  platforms: Platform[];
  driver?: "local" | "appium" | undefined;
  appiumUrl?: string | undefined;
  capsPath?: string | undefined;
  capsJson?: string | undefined;
  json: boolean;
  pretty: boolean;
  /** Injectable probes for unit testing */
  probes?: Partial<DoctorProbes>;
}

interface DoctorProbes {
  isPortOpen: (host: string, port: number) => Promise<boolean>;
  commandExists: (bin: string) => boolean;
  listIOSPhysicalDevices: () => Array<{ udid: string; name: string; connectionType: string }>;
  listIOSSimulators: () => Array<{
    udid: string;
    name: string;
    state: string;
    isAvailable: boolean;
  }>;
  listAndroidDevices: () => Array<{ serial: string; state: string; type: "emulator" | "device" }>;
  getAndroidWebViewVersion: (serial: string) => string | null;
  getAndroidWebViewSockets: (serial: string) => Array<{ socketName: string; pid?: number }>;
  getIOSWebViewInspector?: (udid: string) => Promise<IOSWebViewInspectorInfo>;
  listWarmDaemons: () => WarmDaemonRecord[];
  readCapacitorConfig: (cwd: string) => string | null;
  checkPlaywright: () => Promise<{ available: boolean; hasElectron: boolean }>;
  /** The Chromium a headless Direct CDP launch would spawn, or undefined when none is installed. */
  findChromium: () => Promise<string | undefined>;
  /** The Electron binary a Direct CDP Electron launch would start, or undefined. */
  findElectron: (executablePath?: string) => Promise<string | undefined>;
  probeHttp: (url: string) => Promise<boolean>;
  hostOs: HostOS;
  cwd: string;
}

const loadAppleWebInspector = () => import("../channels/apple-webinspector.js");
type AppleWebInspectorModule = Awaited<ReturnType<typeof loadAppleWebInspector>>;

async function defaultIsPortOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = createConnection({ host, port });
    const done = (open: boolean) => {
      socket.destroy();
      resolveOpen(open);
    };
    socket.setTimeout(350);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function defaultCommandExists(bin: string): boolean {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function readAndroidPackageVersion(serial: string, packageName: string): string | null {
  try {
    const out = execFileSync("adb", ["-s", serial, "shell", "dumpsys", "package", packageName], {
      encoding: "utf-8",
      timeout: 4000,
    });
    const match = out.match(/versionName=([^\s]+)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function defaultGetAndroidWebViewVersion(serial: string): string | null {
  return (
    readAndroidPackageVersion(serial, "com.google.android.webview") ??
    readAndroidPackageVersion(serial, "com.android.chrome")
  );
}

function defaultReadCapacitorConfig(cwd: string): string | null {
  for (const name of ["capacitor.config.ts", "capacitor.config.js", "capacitor.config.json"]) {
    const full = resolve(cwd, name);
    try {
      return readFileSync(full, "utf-8");
    } catch (error) {
      if (isRecord(error) && error["code"] === "ENOENT") continue;
      return null;
    }
  }
  return null;
}

async function defaultProbeHttp(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 500);
    try {
      const res = await fetch(url, { signal: controller.signal });
      return res.ok || res.status === 426;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

function detectHostOs(): HostOS {
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  return "darwin";
}

async function buildDefaultProbes(): Promise<DoctorProbes> {
  const { listIOSPhysicalDevices, listIOSSimulators } = await import("../device/ios.js");
  const { listAndroidDevices } = await import("../device/android.js");

  return {
    isPortOpen: defaultIsPortOpen,
    commandExists: defaultCommandExists,
    listIOSPhysicalDevices,
    listIOSSimulators,
    listAndroidDevices,
    getAndroidWebViewVersion: defaultGetAndroidWebViewVersion,
    getAndroidWebViewSockets: (serial) => {
      try {
        return discoverAndroidWebViewSockets(serial);
      } catch {
        return [];
      }
    },
    listWarmDaemons: () => listWarmDaemons(),
    readCapacitorConfig: defaultReadCapacitorConfig,
    checkPlaywright: async () => {
      try {
        const pw = await import("playwright-core");
        return { available: true, hasElectron: Boolean(pw._electron) };
      } catch {
        return { available: false, hasElectron: false };
      }
    },
    findChromium: async () => {
      const { resolveDirectCdpExecutable } = await import("../drivers/cdp-browser.js");
      const exe = await resolveDirectCdpExecutable({ headless: true });
      return existsSync(exe) ? exe : undefined;
    },
    findElectron: async (executablePath) => {
      if (executablePath) {
        const resolved = resolve(executablePath);
        return existsSync(resolved) ? resolved : undefined;
      }
      const { resolveElectronExecutable } = await import("../drivers/electron-cdp.js");
      return resolveElectronExecutable(process.cwd());
    },
    probeHttp: defaultProbeHttp,
    hostOs: detectHostOs(),
    cwd: process.cwd(),
  };
}

async function checkDoctorConfig(
  configPath?: string,
): Promise<{ check: DoctorCheck; config: ProvConfig; ok: boolean }> {
  try {
    const { loadConfig } = await import("./config-loader.js");
    const loaded = await loadConfig({
      ...ifDefined(configPath, (defined) => ({ configPath: defined })),
      allowMissing: true,
    });
    return {
      config: loaded.config,
      ok: true,
      check: {
        name: "config",
        status: "ok",
        message: loaded.configPath
          ? `Config is valid (${loaded.configPath})`
          : "No config file (using defaults)",
      },
    };
  } catch (error) {
    return {
      config: {},
      ok: false,
      check: {
        name: "config",
        status: "fail",
        message: `Config error: ${Predicate.isError(error) ? error.message : String(error)}`,
        fix: "Run `spana validate-config` to see schema issues.",
      },
    };
  }
}

function checkCapacitorConfig(
  targetPlatforms: Platform[],
  probes: DoctorProbes,
): DoctorCheck | undefined {
  if (!targetPlatforms.includes("android") && !targetPlatforms.includes("ios")) {
    return undefined;
  }
  const capContent = probes.readCapacitorConfig(probes.cwd);
  if (capContent === null) return undefined;
  const hasAndroidDebug = /webContentsDebuggingEnabled\s*:\s*true/.test(capContent);
  return {
    name: "capacitor-webview-config",
    status: hasAndroidDebug ? "ok" : "warn",
    message: hasAndroidDebug
      ? "Capacitor config enables webContentsDebuggingEnabled"
      : "Capacitor config detected without android.webContentsDebuggingEnabled: true",
    ...ifDefined(
      hasAndroidDebug
        ? undefined
        : "Set `android: { webContentsDebuggingEnabled: true }` in capacitor.config.ts (or include spana-bridge in test builds).",
      (defined) => ({ fix: defined }),
    ),
  };
}

async function checkWarmDaemonPort(options: {
  port: number;
  daemonLabel: string;
  unownedMessage: string;
  unownedFix: string;
  probes: DoctorProbes;
  warmByPort: Map<number, WarmDaemonRecord>;
}): Promise<DoctorCheck | undefined> {
  const { port, daemonLabel, unownedMessage, unownedFix, probes, warmByPort } = options;
  const open = await probes.isPortOpen("127.0.0.1", port);
  if (!open) return undefined;
  const warm = warmByPort.get(port);
  if (warm) {
    return {
      name: `port-${port}`,
      status: "ok",
      message: `Warm ${daemonLabel} daemon already listening on :${port} (${warm.deviceId})`,
    };
  }
  return {
    name: `port-${port}`,
    status: "warn",
    message: unownedMessage,
    fix: unownedFix,
  };
}

async function checkWebBloodBrowser(): Promise<PlatformCheckResult> {
  const { findBloodBrowserBinary } = await import("../drivers/blood-browser.js");
  const bin = findBloodBrowserBinary();
  if (bin) {
    return {
      checks: [{ name: "web", status: "ok", message: `blood-browser found (${bin})` }],
      ok: true,
    };
  }
  return {
    checks: [
      {
        name: "web",
        status: "fail",
        message: 'engine "blood-browser" is set, but the blood-browser binary was not found',
        fix: "Run `npx spana install blood-browser` (or put `blood-browser` on PATH).",
      },
    ],
    ok: false,
  };
}

async function checkWebObscura(): Promise<PlatformCheckResult> {
  const { findObscuraBinary } = await import("../drivers/obscura.js");
  const bin = findObscuraBinary();
  if (bin) {
    return { checks: [{ name: "web", status: "ok", message: `obscura found (${bin})` }], ok: true };
  }
  return {
    checks: [
      {
        name: "web",
        status: "fail",
        message: 'engine "obscura" is set, but the obscura binary was not found',
        fix: "Run `npx spana install obscura` (or put `obscura` on PATH).",
      },
    ],
    ok: false,
  };
}

async function checkWebPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const { resolveWebEngine } = await import("../runtime/web-prelaunch.js");
  const engine = resolveWebEngine(ctx.config);
  const pw = await ctx.probes.checkPlaywright();
  const webCfg = ctx.config.execution?.web;

  if (engine === "playwright") {
    return pw.available
      ? {
          checks: [
            { name: "web", status: "ok", message: "Playwright available (engine: playwright)" },
          ],
          ok: true,
        }
      : {
          checks: [
            {
              name: "web",
              status: "fail",
              message:
                "This config uses the Playwright engine, but playwright-core is not installed",
              fix: 'Run `npm install playwright-core` and `npx playwright install`, or use Chromium on engine "cdp".',
            },
          ],
          ok: false,
        };
  }

  if (webCfg?.engine === "obscura" && !webCfg.cdpUrl) {
    return checkWebObscura();
  }
  if (webCfg?.engine === "blood-browser" && !webCfg.cdpUrl) {
    return checkWebBloodBrowser();
  }

  if (engine === "bidi") {
    if (webCfg?.wsEndpoint) {
      return {
        checks: [
          {
            name: "web",
            status: "ok",
            message: `WebDriver BiDi attaches to ${webCfg.wsEndpoint}`,
          },
        ],
        ok: true,
      };
    }
    try {
      const { resolveFirefoxExecutable } = await import("../drivers/bidi-browser.js");
      const bin = resolveFirefoxExecutable(webCfg?.executablePath);
      return {
        checks: [{ name: "web", status: "ok", message: `Firefox BiDi ready (${bin})` }],
        ok: true,
      };
    } catch (error) {
      return {
        checks: [
          {
            name: "web",
            status: "fail",
            message: error instanceof Error ? error.message : String(error),
            fix: "Install Firefox, set SPANA_FIREFOX_PATH, or configure execution.web.wsEndpoint.",
          },
        ],
        ok: false,
      };
    }
  }

  if (engine === "lightpanda" || webCfg?.cdpUrl) {
    return {
      checks: [
        {
          name: "web",
          status: "ok",
          message: `Direct CDP attaches to ${webCfg?.cdpUrl ?? "http://127.0.0.1:9222"}`,
        },
      ],
      ok: true,
    };
  }

  const chromium = await ctx.probes.findChromium();
  if (chromium) {
    return {
      checks: [
        {
          name: "web",
          status: "ok",
          message: `Chromium found (${chromium}) for the Direct CDP engine${pw.available ? "; Playwright available" : ""}`,
        },
      ],
      ok: true,
    };
  }

  return {
    checks: [
      {
        name: "web",
        status: "fail",
        message: "No Chromium found",
        fix: "Run `npx spana install headless-shell` (or set execution.web.executablePath).",
      },
    ],
    ok: false,
  };
}

function checkAndroidDeviceWebView(serial: string, probes: DoctorProbes): DoctorCheck[] {
  const wvVersion = probes.getAndroidWebViewVersion(serial);
  const sockets = probes.getAndroidWebViewSockets(serial);
  const hasSockets = sockets.length > 0;
  return [
    {
      name: `android-webview-version (${serial})`,
      status: wvVersion ? "ok" : "warn",
      message: wvVersion
        ? `Android System WebView / Chrome ${wvVersion} (direct CDP does not need a matching chromedriver)`
        : "Could not read WebView/Chrome version via adb dumpsys",
    },
    {
      name: `android-webview-inspectable (${serial})`,
      status: hasSockets ? "ok" : "warn",
      message: hasSockets
        ? `${sockets.length} inspectable WebView socket(s): ${sockets.map((s) => s.socketName).join(", ")}`
        : "No webview_devtools_remote_* sockets currently open (launch app with setWebContentsDebuggingEnabled(true) or use spana-bridge)",
      ...ifDefined(
        hasSockets
          ? undefined
          : "Launch your debug build with WebView.setWebContentsDebuggingEnabled(true), or bundle spana-bridge.",
        (value) => ({ fix: value }),
      ),
    },
  ];
}

async function checkAndroidPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const checks: DoctorCheck[] = [];
  const devices = ctx.probes.listAndroidDevices().filter((d) => d.state === "device");

  if (devices.length === 0) {
    checks.push({
      name: "android",
      status: "warn",
      message: "No Android devices or emulators connected",
      fix: "Connect a USB device with USB debugging enabled or boot an Android emulator.",
    });
  } else {
    checks.push({
      name: "android",
      status: "ok",
      message: `${devices.length} Android device(s) connected (${devices.map((d) => d.serial).join(", ")})`,
    });
    for (const dev of devices) {
      checks.push(...checkAndroidDeviceWebView(dev.serial, ctx.probes));
    }
  }

  const ua2Port = 8200;
  const portCheck = await checkWarmDaemonPort({
    port: ua2Port,
    daemonLabel: "UiAutomator2",
    unownedMessage: `Port ${ua2Port} is already in use by another process (Spana will allocate the next free port)`,
    unownedFix: `Free port ${ua2Port} with \`lsof -i :${ua2Port}\` if you expect Spana to own it.`,
    probes: ctx.probes,
    warmByPort: ctx.warmByPort,
  });
  if (portCheck) checks.push(portCheck);

  return { checks, ok: true };
}

interface IOSTransportCheckResult {
  checks: DoctorCheck[];
  usbCount: number;
  ok: boolean;
}

function checkIOSDevicesAndTransport(
  physical: ReturnType<DoctorProbes["listIOSPhysicalDevices"]>,
  simulators: ReturnType<DoctorProbes["listIOSSimulators"]>,
): IOSTransportCheckResult {
  const checks: DoctorCheck[] = [];
  let ok = true;

  const wifiOnly = physical.filter(
    (d) => d.connectionType !== "USB" && d.connectionType !== "wired",
  );
  const usbDevices = physical.filter(
    (d) => d.connectionType === "USB" || d.connectionType === "wired",
  );

  if (wifiOnly.length > 0) {
    checks.push({
      name: "ios-usb-transport",
      status: "fail",
      message: `Network-only iOS device(s) detected: ${wifiOnly.map((d) => `${d.name} (${d.connectionType})`).join(", ")}. Direct WDA + iproxy requires a USB cable.`,
      fix: "Connect the iPhone/iPad over USB (not Wi-Fi only) so iproxy can tunnel port 8100.",
    });
    ok = false;
  } else if (usbDevices.length > 0) {
    checks.push({
      name: "ios-usb-transport",
      status: "ok",
      message: `${usbDevices.length} USB-connected physical iOS device(s) ready`,
    });
  }

  const hasDeviceOrSim = usbDevices.length > 0 || simulators.length > 0;
  checks.push(
    hasDeviceOrSim
      ? {
          name: "ios",
          status: "ok",
          message: `${usbDevices.length} USB device(s), ${simulators.length} simulator(s) available`,
        }
      : {
          name: "ios",
          status: "warn",
          message: "No iOS simulators or USB devices available",
          fix: "Install Xcode Simulator runtimes or connect an iPhone via USB.",
        },
  );

  return { checks, usbCount: usbDevices.length, ok };
}

async function querySimulatorWebInspector(
  udid: string,
  probes: DoctorProbes,
  webInspectorMod: AppleWebInspectorModule | null,
): Promise<IOSWebViewInspectorInfo> {
  if (probes.getIOSWebViewInspector) {
    return probes.getIOSWebViewInspector(udid);
  }
  if (!webInspectorMod) {
    return { socketPath: null, pages: [] };
  }
  const { AppleWebInspectorClient, findSimulatorWebInspectorSocket } = webInspectorMod;
  const socketPath = findSimulatorWebInspectorSocket(udid);
  if (!socketPath) {
    return { socketPath: null, pages: [] };
  }
  const client = new AppleWebInspectorClient({ socketPath, timeoutMs: 2000 });
  try {
    await client.connect();
    const pages = await client.listPages();
    return { socketPath, pages };
  } catch {
    return { socketPath, pages: [] };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

function formatIOSWebViewCheck(udid: string, info: IOSWebViewInspectorInfo): DoctorCheck {
  const hasPages = info.pages.length > 0;
  let message: string;
  if (hasPages) {
    const pageList = info.pages.map((p) => p.url || `${p.appId}#${p.pageId}`).join(", ");
    message = `${info.pages.length} inspectable WKWebView page(s) on ${info.socketPath}: ${pageList}`;
  } else if (info.socketPath) {
    message = `webinspectord socket found (${info.socketPath}) but no inspectable WKWebView pages currently reported`;
  } else {
    message = "No simulator webinspectord socket found for booted simulator";
  }
  return {
    name: `ios-webview-inspectable (${udid})`,
    status: hasPages ? "ok" : "warn",
    message,
    ...ifDefined(
      hasPages
        ? undefined
        : "Launch your debug build with WKWebView.isInspectable = true (iOS 16.4+), or bundle spana-bridge.",
      (value) => ({ fix: value }),
    ),
  };
}

async function checkIOSBootedSimulators(
  simulators: ReturnType<DoctorProbes["listIOSSimulators"]>,
  probes: DoctorProbes,
): Promise<DoctorCheck[]> {
  const bootedSims = simulators.filter((s) => s.state === "Booted");
  if (bootedSims.length === 0) return [];
  const webInspectorMod = probes.getIOSWebViewInspector ? null : await loadAppleWebInspector();
  return Promise.all(
    bootedSims.map(async (sim): Promise<DoctorCheck> => {
      const info = await querySimulatorWebInspector(sim.udid, probes, webInspectorMod);
      return formatIOSWebViewCheck(sim.udid, info);
    }),
  );
}

async function checkDarwinSimulatorHid(probes: DoctorProbes): Promise<DoctorCheck> {
  const hasSwiftc = probes.commandExists("swiftc");
  const { resolveIosHidSourcePath } = await import("../drivers/wda/ios-hid.js");
  const hidSource = resolveIosHidSourcePath();
  if (hasSwiftc && hidSource) {
    return {
      name: "ios-simulator-hid",
      status: "ok",
      message: `Direct macOS Simulator HID injection ready (${hidSource}; ~38 ms taps)`,
    };
  }
  if (!hasSwiftc) {
    return {
      name: "ios-simulator-hid",
      status: "warn",
      message: "swiftc not found; iOS Simulator taps will fall back to WDA",
      fix: "Install Xcode Command Line Tools: `xcode-select --install`",
    };
  }
  return {
    name: "ios-simulator-hid",
    status: "warn",
    message: "SpanaIosHid.swift not found in package; iOS Simulator taps will fall back to WDA",
    fix: "Set `apps.ios.hidSourcePath` / `SPANA_IOS_HID_SOURCE` or reinstall `spana-test`.",
  };
}

function checkLinuxAgentSim(probes: DoctorProbes): DoctorCheck {
  const hasAgentSim = probes.commandExists("agent-sim");
  return {
    name: "ios-agent-sim",
    status: hasAgentSim ? "ok" : "warn",
    message: hasAgentSim
      ? "agent-sim available for native iOS Simulators on Linux"
      : "agent-sim not found (install to run iOS Simulators on Linux without a Mac)",
    ...ifDefined(
      hasAgentSim
        ? undefined
        : "Install agent-sim (https://github.com/Developing-Gamer/agent-sim) and run `agent-sim setup`.",
      (value) => ({ fix: value }),
    ),
  };
}

async function checkIOSHostSimulatorSupport(
  probes: DoctorProbes,
): Promise<DoctorCheck | undefined> {
  if (probes.hostOs === "darwin") return checkDarwinSimulatorHid(probes);
  if (probes.hostOs === "linux") return checkLinuxAgentSim(probes);
  return undefined;
}

function checkIOSProxyTools(usbCount: number, probes: DoctorProbes): PlatformCheckResult {
  const hasIproxy = probes.commandExists("iproxy");
  const hasWebKitProxy =
    probes.commandExists("ios_webkit_debug_proxy") || isWebKitDebugProxyInstalled();

  const checks: DoctorCheck[] = [
    {
      name: "ios-iproxy",
      status: hasIproxy ? "ok" : usbCount > 0 ? "fail" : "warn",
      message: hasIproxy
        ? "iproxy available for physical iOS USB tunneling"
        : "iproxy not found (required for physical iPhones)",
      ...ifDefined(
        hasIproxy ? undefined : "Install via Homebrew: `brew install libimobiledevice`",
        (value) => ({ fix: value }),
      ),
    },
    {
      name: "ios-webkit-inspector",
      status: hasWebKitProxy ? "ok" : "warn",
      message: hasWebKitProxy
        ? "ios_webkit_debug_proxy available for WKWebView DOM inspection (iOS 16.4+ isInspectable = true)"
        : "ios_webkit_debug_proxy not installed (WKWebView direct DOM falls back to spana-bridge)",
      ...ifDefined(
        hasWebKitProxy
          ? undefined
          : "Install `brew install ios-webkit-debug-proxy` or include `spana-bridge` in test builds.",
        (value) => ({ fix: value }),
      ),
    },
  ];
  return { checks, ok: hasIproxy || usbCount === 0 };
}

async function checkIOSPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const physical = ctx.probes.listIOSPhysicalDevices();
  const simulators = ctx.probes.listIOSSimulators().filter((s) => s.isAvailable);

  const transport = checkIOSDevicesAndTransport(physical, simulators);
  const simChecks = await checkIOSBootedSimulators(simulators, ctx.probes);
  const hostSupport = await checkIOSHostSimulatorSupport(ctx.probes);
  const proxyTools = checkIOSProxyTools(transport.usbCount, ctx.probes);

  const wdaPort = 8100;
  const wdaPortCheck = await checkWarmDaemonPort({
    port: wdaPort,
    daemonLabel: "WDA",
    unownedMessage: `Port ${wdaPort} is already in use by another process (not tracked as a Spana warm daemon)`,
    unownedFix: `Inspect with \`lsof -i :${wdaPort}\` or enable \`execution.warmDaemons.enabled = true\`.`,
    probes: ctx.probes,
    warmByPort: ctx.warmByPort,
  });

  const checks: DoctorCheck[] = [...transport.checks, ...simChecks];
  if (hostSupport) checks.push(hostSupport);
  checks.push(...proxyTools.checks);
  if (wdaPortCheck) checks.push(wdaPortCheck);

  return { checks, ok: transport.ok && proxyTools.ok };
}

function formatHarmonyTargetsCheck(
  targets: string[],
  activeTarget: string | undefined,
): DoctorCheck {
  let message: string;
  if (targets.length > 1) {
    message = `${targets.length} HarmonyOS targets connected (${targets.join(", ")}); default active target: ${activeTarget}`;
  } else if (targets.length === 1) {
    message = `1 HarmonyOS target connected: ${targets[0]}`;
  } else {
    message = "No HarmonyOS emulator or phone connected (`hdc list targets` is empty)";
  }
  return {
    name: "harmonyos-targets",
    status: targets.length > 0 ? "ok" : "warn",
    message,
    ...ifDefined(
      targets.length > 0
        ? undefined
        : "Boot a HarmonyOS emulator in DevEco Studio or connect a phone with USB debugging enabled.",
      (value) => ({ fix: value }),
    ),
  };
}

async function probeHarmonyArkWebDevTools(
  activeTarget: string,
  devToolsPort: number,
  hdcFport: (target: string, localPort: number, remotePort: number) => void,
  hdcFportRemove: (target: string, localPort: number, remotePort: number) => void,
): Promise<DoctorCheck> {
  let probeOk = false;
  let browserVersion = "";
  const { allocateFreePort, releasePort } = await import("../core/port-allocator.js");
  const localProbePort = await allocateFreePort(9350);
  try {
    hdcFport(activeTarget, localProbePort, devToolsPort);
    const res = await fetch(`http://127.0.0.1:${localProbePort}/json/version`, {
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      const data: unknown = await res.json();
      const browser = isRecord(data) ? asOptString(data["Browser"]) : undefined;
      probeOk = true;
      browserVersion = browser ? ` (${browser})` : "";
    }
  } catch {
    // DevTools not listening yet
  } finally {
    hdcFportRemove(activeTarget, localProbePort, devToolsPort);
    releasePort(localProbePort);
  }
  return {
    name: "harmonyos-arkweb-devtools",
    status: probeOk ? "ok" : "warn",
    message: probeOk
      ? `ArkWeb CDP DevTools port ${devToolsPort} answered /json/version${browserVersion}`
      : `ArkWeb CDP DevTools port ${devToolsPort} configured, but /json/version did not answer on ${activeTarget} (launch the debug app first)`,
    ...ifDefined(
      probeOk
        ? undefined
        : "Launch your HarmonyOS debug build with ArkWeb debugging enabled on `webDebuggingPort`.",
      (defined) => ({ fix: defined }),
    ),
  };
}

function formatHarmonyHdcCheck(hdcPath: string | null | undefined): DoctorCheck {
  if (hdcPath) {
    return { name: "harmonyos-hdc", status: "ok", message: `hdc found at ${hdcPath}` };
  }
  return {
    name: "harmonyos-hdc",
    status: "fail",
    message: "HarmonyOS `hdc` CLI not found on PATH",
    fix: "Install DevEco Studio / Command Line Tools and add `hdc` to PATH (or set `SPANA_HDC_PATH`).",
  };
}

function formatHarmonyDevToolsStaticCheck(devToolsPort: number | undefined): DoctorCheck {
  if (devToolsPort) {
    return {
      name: "harmonyos-arkweb-devtools",
      status: "ok",
      message: `ArkWeb CDP DevTools port configured: ${devToolsPort} (forwarded via \`hdc fport\`)`,
    };
  }
  return {
    name: "harmonyos-arkweb-devtools",
    status: "warn",
    message:
      "No `apps.harmonyos.webDebuggingPort` configured (DOM queries will use native `uitest` or `spana-bridge`)",
    fix: "Set `apps.harmonyos.webDebuggingPort` to match your ArkWeb debug port for direct CDP DOM access.",
  };
}

async function checkHarmonyOSPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const { findHDC, hdcFport, hdcFportRemove, listHarmonyTargets } =
    await import("../device/harmony.js");
  const hdcPath = findHDC();
  const checks: DoctorCheck[] = [formatHarmonyHdcCheck(hdcPath)];
  const harmonyCfg = ctx.config.apps?.harmonyos;
  let targets: string[] = [];

  if (hdcPath) {
    targets = listHarmonyTargets();
    checks.push(formatHarmonyTargetsCheck(targets, harmonyCfg?.hdcTarget ?? targets[0]));
  }

  const devToolsPort = harmonyCfg?.webDebuggingPort ?? harmonyCfg?.cdpPort;
  const activeTarget = harmonyCfg?.hdcTarget ?? targets[0];
  const devToolsCheck =
    devToolsPort && activeTarget
      ? await probeHarmonyArkWebDevTools(activeTarget, devToolsPort, hdcFport, hdcFportRemove)
      : formatHarmonyDevToolsStaticCheck(devToolsPort);
  checks.push(devToolsCheck);

  if (harmonyCfg?.appPath) {
    checks.push({
      name: "harmonyos-signing",
      status: "ok",
      message: `HAP configured at ${harmonyCfg.appPath} (ensure it is signed with a debug cert + profile for physical phones)`,
    });
  }

  return { checks, ok: Boolean(hdcPath) };
}

type ElectronAppConfig = NonNullable<NonNullable<ProvConfig["apps"]>["electron"]>;

async function checkElectronPlaywright(
  electronCfg: ElectronAppConfig,
  hasConfig: boolean,
  probes: DoctorProbes,
): Promise<PlatformCheckResult> {
  const pw = await probes.checkPlaywright();
  const targetLabel = electronCfg.cdpUrl ?? electronCfg.entry ?? electronCfg.executablePath;
  const check: DoctorCheck = {
    name: "electron",
    status: pw.hasElectron ? (hasConfig ? "ok" : "warn") : "fail",
    message: !pw.hasElectron
      ? "Playwright _electron API unavailable"
      : hasConfig
        ? `Electron ready (${targetLabel})`
        : "Playwright _electron available, but `apps.electron` is not configured in spana.config.ts",
    ...ifDefined(
      !pw.hasElectron
        ? 'Upgrade `playwright-core` to >= 1.49, or remove `engine: "playwright"` to use Direct CDP.'
        : hasConfig
          ? undefined
          : "Add `apps.electron: { entry: './dist/main.js' }` or `{ cdpPort: 9222 }` to spana.config.ts.",
      (defined) => ({ fix: defined }),
    ),
  };
  return { checks: [check], ok: pw.hasElectron };
}

function isElectronAttachOnly(electronCfg: ElectronAppConfig | undefined): boolean {
  if (!electronCfg) return false;
  if (electronCfg.cdpUrl) return true;
  return Boolean(electronCfg.cdpPort && !electronCfg.entry && !electronCfg.executablePath);
}

function buildElectronDirectCdpCheck(
  ready: boolean,
  hasConfig: boolean,
  targetLabel: string | undefined,
): DoctorCheck {
  if (ready) {
    return {
      name: "electron",
      status: "ok",
      message: `Electron ready over Direct CDP (${targetLabel})`,
    };
  }
  if (hasConfig) {
    return {
      name: "electron",
      status: "fail",
      message: "No Electron binary found",
      fix: "Install the `electron` package in the app folder, or set `apps.electron.executablePath`.",
    };
  }
  return {
    name: "electron",
    status: "warn",
    message: "`apps.electron` is not configured in spana.config.ts",
    fix: "Add `apps.electron: { entry: './dist/main.js' }` or `{ cdpPort: 9222 }` to spana.config.ts.",
  };
}

async function checkElectronDirectCdp(
  electronCfg: ElectronAppConfig | undefined,
  hasConfig: boolean,
  probes: DoctorProbes,
): Promise<PlatformCheckResult> {
  const attachOnly = isElectronAttachOnly(electronCfg);
  const binary = attachOnly ? undefined : await probes.findElectron(electronCfg?.executablePath);
  const ready = hasConfig && (attachOnly || Boolean(binary));
  const check = buildElectronDirectCdpCheck(ready, hasConfig, electronCfg?.cdpUrl ?? binary);
  return { checks: [check], ok: !hasConfig || ready };
}

async function checkElectronPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const electronCfg = ctx.config.apps?.electron;
  const hasConfig = Boolean(
    electronCfg?.entry ||
    electronCfg?.executablePath ||
    electronCfg?.cdpUrl ||
    electronCfg?.cdpPort,
  );
  if (electronCfg?.engine === "playwright") {
    return checkElectronPlaywright(electronCfg, hasConfig, ctx.probes);
  }
  return checkElectronDirectCdp(electronCfg, hasConfig, ctx.probes);
}

async function checkElectrobunPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const ebCfg = ctx.config.apps?.electrobun ?? {};
  const plan = resolveElectrobunLaunchPlan(ebCfg, ctx.probes.hostOs);
  const hasTarget = Boolean(
    ebCfg.executablePath ||
    ebCfg.appDir ||
    ebCfg.cdpUrl ||
    ebCfg.cdpPort ||
    ebCfg.bridge?.port ||
    ctx.config.execution?.bridge?.enabled,
  );
  return {
    checks: [
      {
        name: "electrobun",
        status: hasTarget ? "ok" : "warn",
        message: hasTarget
          ? `Electrobun target configured (${plan.engine} on ${plan.hostOs}, channels: ${plan.preferredChannels.join(", ")})`
          : `Electrobun target (${plan.engine} on ${plan.hostOs}) not configured in spana.config.ts yet`,
        ...ifDefined(
          hasTarget
            ? undefined
            : `Configure \`apps.electrobun\` (renderer: "native" | "cef") and include \`spana-bridge\` or CDP flags (${plan.notes}).`,
          (value) => ({ fix: value }),
        ),
      },
    ],
    ok: true,
  };
}

async function checkMacOSPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const isDarwin = ctx.probes.hostOs === "darwin";
  return {
    checks: [
      {
        name: "macos-host",
        status: isDarwin ? "ok" : "fail",
        message: isDarwin
          ? "macOS host available for JXA Accessibility driver"
          : `macOS Accessibility driver requires darwin (current: ${ctx.probes.hostOs})`,
        ...ifDefined(
          isDarwin ? undefined : "Run on macOS or configure `apps.macos.appiumUrl`.",
          (value) => ({ fix: value }),
        ),
      },
    ],
    ok: isDarwin,
  };
}

async function checkWindowsPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const isWin32 = ctx.probes.hostOs === "win32";
  return {
    checks: [
      {
        name: "windows-host",
        status: isWin32 ? "ok" : "fail",
        message: isWin32
          ? "Windows host available for PowerShell UI Automation driver"
          : `Windows UI Automation driver requires win32 (current: ${ctx.probes.hostOs})`,
        ...ifDefined(
          isWin32 ? undefined : "Run on Windows or configure `apps.windows.appiumUrl`.",
          (value) => ({ fix: value }),
        ),
      },
    ],
    ok: isWin32,
  };
}

async function checkAndroidTvPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  return checkAndroidPlatform(ctx);
}

async function checkTvOSPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  return checkIOSPlatform(ctx);
}

async function checkLinuxPlatform(ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  const ok = ctx.probes.hostOs === "linux";
  return {
    ok,
    checks: [
      {
        name: "linux-o-negative",
        status: ok ? "ok" : "warn",
        message: ok
          ? "Linux native O-negative driver ready"
          : "Linux native binaries run on Linux hosts",
      },
    ],
  };
}

async function checkWasmPlatform(_ctx: PlatformCheckContext): Promise<PlatformCheckResult> {
  return {
    ok: true,
    checks: [
      {
        name: "wasm-runtime",
        status: "ok",
        message: "Headless WebAssembly runtime ready",
      },
    ],
  };
}

const PLATFORM_CHECKERS: Record<
  Platform,
  (ctx: PlatformCheckContext) => Promise<PlatformCheckResult>
> = {
  web: checkWebPlatform,
  android: checkAndroidPlatform,
  "android-tv": checkAndroidTvPlatform,
  ios: checkIOSPlatform,
  tvos: checkTvOSPlatform,
  harmonyos: checkHarmonyOSPlatform,
  electron: checkElectronPlatform,
  electrobun: checkElectrobunPlatform,
  macos: checkMacOSPlatform,
  windows: checkWindowsPlatform,
  linux: checkLinuxPlatform,
  wasm: checkWasmPlatform,
};

async function checkBridgeReachability(
  config: ProvConfig,
  probes: DoctorProbes,
): Promise<DoctorCheck | undefined> {
  const bridgeCfg = config.execution?.bridge;
  if (!bridgeCfg?.enabled && !bridgeCfg?.port && !bridgeCfg?.url) {
    return undefined;
  }
  const bridgeHost = bridgeCfg.host ?? "127.0.0.1";
  const bridgePort = bridgeCfg.port ?? 9333;
  const bridgeUrl = bridgeCfg.url ?? `http://${bridgeHost}:${bridgePort}/health`;
  const httpProbeUrl = bridgeUrl.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
  const reachable =
    (await probes.probeHttp(httpProbeUrl)) || (await probes.isPortOpen(bridgeHost, bridgePort));
  return {
    name: "spana-bridge",
    status: reachable ? "ok" : "warn",
    message: reachable
      ? `spana-bridge endpoint reachable at ${bridgeHost}:${bridgePort}`
      : `spana-bridge not currently listening on ${bridgeHost}:${bridgePort} (will start automatically during \`spana test\`)`,
  };
}

export interface DoctorReport {
  allGood: boolean;
  checks: DoctorCheck[];
  matrix: TargetDescriptor[];
  warmDaemons: WarmDaemonRecord[];
}

export async function collectDoctorReport(
  options: Pick<DoctorOptions, "configPath" | "platforms" | "probes">,
): Promise<DoctorReport> {
  const probes: DoctorProbes = {
    ...(await buildDefaultProbes()),
    ...options.probes,
  };

  const configResult = await checkDoctorConfig(options.configPath);
  let allGood = configResult.ok;
  const loadedConfig = configResult.config;
  const checks: DoctorCheck[] = [configResult.check];

  const targetPlatforms: Platform[] =
    options.platforms.length > 0
      ? options.platforms
      : (loadedConfig.platforms ?? ["web", "android", "ios", "electron", "electrobun"]);

  const warmDaemons = probes.listWarmDaemons();
  const warmByPort = new Map(warmDaemons.map((d) => [d.port, d]));

  const capCheck = checkCapacitorConfig(targetPlatforms, probes);
  if (capCheck) checks.push(capCheck);

  const platformCtx: PlatformCheckContext = { config: loadedConfig, probes, warmByPort };
  const platformResults = await Promise.all(
    targetPlatforms.map((platform) => PLATFORM_CHECKERS[platform](platformCtx)),
  );
  for (const res of platformResults) {
    checks.push(...res.checks);
    if (!res.ok) allGood = false;
  }

  const bridgeCheck = await checkBridgeReachability(loadedConfig, probes);
  if (bridgeCheck) checks.push(bridgeCheck);

  const matrix = targetPlatforms.map((p) =>
    resolveTargetDescriptor(p, loadedConfig, probes.hostOs),
  );
  return { allGood, checks, matrix, warmDaemons };
}

const DOCTOR_STATUS_ICON = { ok: "✓", warn: "!", fail: "✗" } as const;

function printDoctorTextReport(report: DoctorReport, hostOs?: HostOS): void {
  for (const check of report.checks) {
    const icon = DOCTOR_STATUS_ICON[check.status];
    console.log(`  ${icon} ${check.name}: ${check.message}`);
    if (check.fix) {
      console.log(`      Fix: ${check.fix}`);
    }
  }
  console.log("\nTarget × Channel Matrix:\n");
  console.log(
    formatTargetMatrixTable(
      report.matrix.map((m) => m.platform),
      undefined,
      hostOs,
    ),
  );
  console.log(report.allGood ? "\nEnvironment ready." : "\nSome checks need attention.");
}

export async function runDoctorCommand(options: DoctorOptions): Promise<boolean> {
  const report = await collectDoctorReport(options);

  if (options.json) {
    const { buildDocsUrl, createMachineFailure, createMachineSuccess, printMachinePayload } =
      await import("../machine.js");
    const data = {
      allGood: report.allGood,
      checks: report.checks,
      matrix: report.matrix,
      warmDaemons: report.warmDaemons,
    };
    const failedCount = report.checks.filter((check) => check.status === "fail").length;
    printMachinePayload(
      report.allGood
        ? createMachineSuccess("doctor", data)
        : createMachineFailure(
            "doctor",
            {
              errorCode: "DOCTOR_CHECKS_FAILED",
              message: `${failedCount} doctor check(s) failed.`,
              suggestedFix:
                "Inspect the failed checks, apply their fixes, then rerun `spana doctor`.",
              docsUrl: buildDocsUrl("/cli/commands"),
            },
            data,
          ),
      options.pretty,
    );
  } else {
    printDoctorTextReport(report, options.probes?.hostOs);
  }

  return report.allGood;
}
