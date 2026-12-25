import { spawnSync } from "node:child_process";
import type { Platform } from "../schemas/selector.js";
import { listAndroidDevices, listAndroidTvDevices } from "./android.js";
import { listHarmonyTargets } from "./harmony.js";
import { listIOSPhysicalDevices, listIOSSimulators, listTvOSSimulators } from "./ios.js";

export interface DiscoveredDevice {
  platform: Platform;
  id: string;
  name: string;
  type: "emulator" | "simulator" | "device" | "browser" | "desktop";
  state: string;
}

const STATIC_LOCAL_DEVICES = {
  web: {
    platform: "web",
    id: "playwright-chromium",
    name: "Chromium (Playwright)",
    type: "browser",
    state: "available",
  },
  electron: {
    platform: "electron",
    id: "electron-local",
    name: "Electron (Direct CDP)",
    type: "desktop",
    state: "available",
  },
  electrobun: {
    platform: "electrobun",
    id: "electrobun-local",
    name: "Electrobun (Native WebView / CEF)",
    type: "desktop",
    state: "available",
  },
  macos: {
    platform: "macos",
    id: "macos-local",
    name: "macOS Desktop (JXA Accessibility)",
    type: "desktop",
    state: "available",
  },
  windows: {
    platform: "windows",
    id: "windows-local",
    name: "Windows Desktop (UI Automation)",
    type: "desktop",
    state: "available",
  },
  linux: {
    platform: "linux",
    id: "linux-o-negative",
    name: "Linux Native (O-negative)",
    type: "desktop",
    state: "available",
  },
  wasm: {
    platform: "wasm",
    id: "wasm-local",
    name: "WebAssembly / WASI (In-Process)",
    type: "emulator",
    state: "available",
  },
} satisfies Record<
  "web" | "electron" | "electrobun" | "macos" | "windows" | "linux" | "wasm",
  DiscoveredDevice
>;

/**
 * Parse `agent-sim status` output (`<name>\t<state>\t<model>`) into `DiscoveredDevice` entries.
 * Only includes running phones (or phones ready to drive), skipping saved snapshots.
 */
export function parseAgentSimStatusOutput(output: string): DiscoveredDevice[] {
  const devices: DiscoveredDevice[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("no phones")) continue;
    const [name, state, model] = line.split("\t");
    if (!name || !state) continue;
    if (state.startsWith("saved")) continue;
    if (state !== "running") continue;
    devices.push({
      platform: "ios",
      id: name,
      name: model ? `${name} (${model}, agent-sim)` : `${name} (agent-sim)`,
      type: "simulator",
      state: "Booted",
    });
  }
  return devices;
}

/** List running Linux iOS Simulators managed by `agent-sim` (`x86Sim`). */
function listAgentSimDevices(binaryPath = "agent-sim"): DiscoveredDevice[] {
  if (process.platform !== "linux") return [];
  const res = spawnSync(binaryPath, ["status"], {
    encoding: "utf8",
    timeout: 3000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0 || !res.stdout) return [];
  return parseAgentSimStatusOutput(res.stdout);
}

function discoverAndroidDevices(): DiscoveredDevice[] {
  const devices: DiscoveredDevice[] = [];
  for (const d of listAndroidDevices()) {
    if (d.state !== "device") continue;
    devices.push({
      platform: "android",
      id: d.serial,
      name: d.serial,
      type: d.type === "emulator" ? "emulator" : "device",
      state: d.state,
    });
  }
  return devices;
}

function discoverIOSDevices(): DiscoveredDevice[] {
  const devices: DiscoveredDevice[] = [];

  for (const device of listIOSPhysicalDevices()) {
    devices.push({
      platform: "ios",
      id: device.udid,
      name: device.name,
      type: "device",
      state: "connected",
    });
  }

  for (const s of listIOSSimulators()) {
    if (!s.isAvailable) continue;
    devices.push({
      platform: "ios",
      id: s.udid,
      name: `${s.name} (${s.runtime})`,
      type: "simulator",
      state: s.state,
    });
  }

  if (process.platform === "linux") {
    devices.push(...listAgentSimDevices());
  }

  return devices;
}

function discoverHarmonyDevices(): DiscoveredDevice[] {
  const devices: DiscoveredDevice[] = [];
  for (const target of listHarmonyTargets()) {
    const isEmulator = target.startsWith("127.0.0.1:") || target.startsWith("localhost:");
    devices.push({
      platform: "harmonyos",
      id: target,
      name: `HarmonyOS (${target})`,
      type: isEmulator ? "emulator" : "device",
      state: "connected",
    });
  }
  return devices;
}

function discoverMacOSDevices(): DiscoveredDevice[] {
  return process.platform === "darwin" ? [{ ...STATIC_LOCAL_DEVICES.macos }] : [];
}

function discoverWindowsDevices(): DiscoveredDevice[] {
  return process.platform === "win32" ? [{ ...STATIC_LOCAL_DEVICES.windows }] : [];
}

function discoverLinuxDevices(): DiscoveredDevice[] {
  return process.platform === "linux" ? [{ ...STATIC_LOCAL_DEVICES.linux }] : [];
}

function discoverTvOSDevices(): DiscoveredDevice[] {
  const devices: DiscoveredDevice[] = [];
  for (const s of listTvOSSimulators()) {
    if (!s.isAvailable) continue;
    devices.push({
      platform: "tvos",
      id: s.udid,
      name: `${s.name} (${s.runtime})`,
      type: "simulator",
      state: s.state,
    });
  }
  return devices;
}

function discoverAndroidTvDevices(): DiscoveredDevice[] {
  const devices: DiscoveredDevice[] = [];
  for (const d of listAndroidTvDevices()) {
    devices.push({
      platform: "android-tv",
      id: d.serial,
      name: `${d.serial} (Android TV)`,
      type: d.type === "emulator" ? "emulator" : "device",
      state: d.state,
    });
  }
  return devices;
}

const PLATFORM_DISCOVERERS: ReadonlyArray<readonly [Platform, () => DiscoveredDevice[]]> = [
  ["web", () => [{ ...STATIC_LOCAL_DEVICES.web }]],
  ["electron", () => [{ ...STATIC_LOCAL_DEVICES.electron }]],
  ["electrobun", () => [{ ...STATIC_LOCAL_DEVICES.electrobun }]],
  ["macos", discoverMacOSDevices],
  ["windows", discoverWindowsDevices],
  ["linux", discoverLinuxDevices],
  ["wasm", () => [{ ...STATIC_LOCAL_DEVICES.wasm }]],
  ["android", discoverAndroidDevices],
  ["android-tv", discoverAndroidTvDevices],
  ["ios", discoverIOSDevices],
  ["tvos", discoverTvOSDevices],
  ["harmonyos", discoverHarmonyDevices],
];

/** Discover all available devices across requested platforms */
export function discoverDevices(platforms: Platform[]): DiscoveredDevice[] {
  const requested = new Set(platforms);
  const devices: DiscoveredDevice[] = [];

  for (const [platform, discover] of PLATFORM_DISCOVERERS) {
    if (requested.has(platform)) {
      devices.push(...discover());
    }
  }

  return devices;
}

/** Get first available device for a platform */
export function firstDeviceForPlatform(platform: Platform): DiscoveredDevice | null {
  const devices = discoverDevices([platform]);
  return devices[0] ?? null;
}

/** Find a specific device by ID across all platforms */
export function findDeviceById(id: string): DiscoveredDevice | null {
  const devices = discoverDevices([
    "web",
    "android",
    "android-tv",
    "ios",
    "tvos",
    "harmonyos",
    "electron",
    "electrobun",
    "macos",
    "windows",
  ]);
  return devices.find((d) => d.id === id) ?? null;
}
