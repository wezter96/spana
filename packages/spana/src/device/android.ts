import { execFileSync, spawn } from "node:child_process";

// A wedged adb server or offline device would otherwise block the event loop forever.
export const ADB_TIMEOUT_MS = 30_000;
const ADB_INSTALL_TIMEOUT_MS = 300_000;

export interface AndroidDevice {
  serial: string;
  state: string; // "device", "offline", "unauthorized"
  type: "emulator" | "device";
}

let cachedAdbPath: string | null | undefined;

/** Find the adb binary (memoized per process to avoid repeated `adb version` subprocesses) */
export function findADB(): string | null {
  if (cachedAdbPath !== undefined) return cachedAdbPath;
  // Check common locations
  const candidates = [
    "adb", // on PATH
    process.env.ANDROID_HOME ? `${process.env.ANDROID_HOME}/platform-tools/adb` : "",
    process.env.ANDROID_SDK_ROOT ? `${process.env.ANDROID_SDK_ROOT}/platform-tools/adb` : "",
    "/usr/local/bin/adb",
    process.env.HOME ? `${process.env.HOME}/Library/Android/sdk/platform-tools/adb` : "",
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["version"], { stdio: "ignore", timeout: ADB_TIMEOUT_MS });
      cachedAdbPath = candidate;
      return candidate;
    } catch {
      // try next
    }
  }
  cachedAdbPath = null;
  return null;
}

/** List connected Android devices */
export function listAndroidDevices(): AndroidDevice[] {
  const adb = findADB();
  if (!adb) return [];

  try {
    const output = execFileSync(adb, ["devices"], { encoding: "utf-8", timeout: ADB_TIMEOUT_MS });
    return parseDeviceList(output);
  } catch {
    return [];
  }
}

function parseDeviceList(output: string): AndroidDevice[] {
  const devices: AndroidDevice[] = [];
  const lines = output.split("\n");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("List of")) continue;

    const [serial, state] = trimmed.split(/\s+/);
    if (!serial || !state) continue;

    devices.push({
      serial,
      state,
      type: serial.startsWith("emulator-") ? "emulator" : "device",
    });
  }

  return devices;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Get first available (state === "device") Android device */
export function firstAndroidDevice(): AndroidDevice | null {
  const devices = listAndroidDevices();
  return devices.find((d) => d.state === "device") ?? null;
}

/**
 * Enable or disable Android window/transition/animator animations via `adb shell settings`.
 * Disabling animations removes 200–400 ms transition stalls per navigation and prevents
 * mid-transition tap drops on emulators.
 */
export function setAndroidAnimations(serial: string, enabled: boolean): void {
  const adb = findADB();
  if (!adb) return;
  const scale = enabled ? "1" : "0";
  try {
    execFileSync(
      adb,
      [
        "-s",
        serial,
        "shell",
        `settings put global window_animation_scale ${scale} && settings put global transition_animation_scale ${scale} && settings put global animator_duration_scale ${scale}`,
      ],
      { stdio: "ignore", timeout: 5000 },
    );
  } catch {
    // Non-critical — some locked physical devices restrict global settings writes
  }
}

/** Find the emulator binary */
function findEmulator(): string | null {
  const candidates = [
    "emulator",
    process.env.ANDROID_HOME ? `${process.env.ANDROID_HOME}/emulator/emulator` : "",
    process.env.ANDROID_SDK_ROOT ? `${process.env.ANDROID_SDK_ROOT}/emulator/emulator` : "",
    process.env.HOME ? `${process.env.HOME}/Library/Android/sdk/emulator/emulator` : "",
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["-version"], { stdio: "ignore", timeout: ADB_TIMEOUT_MS });
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

/** List available Android Virtual Devices */
function listAVDs(): string[] {
  const emulator = findEmulator();
  if (!emulator) return [];
  try {
    const output = execFileSync(emulator, ["-list-avds"], {
      encoding: "utf-8",
      timeout: ADB_TIMEOUT_MS,
    });
    return output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Start an Android emulator and wait for it to boot.
 * Returns the device serial (e.g. "emulator-5554") once ready.
 */
function startEmulator(avdName: string, timeoutMs = 60_000): string {
  const emulator = findEmulator();
  if (!emulator) throw new Error("Android emulator not found");

  // Launch in background
  const proc = spawn(emulator, ["-avd", avdName, "-no-snapshot-save", "-no-audio", "-no-window"], {
    detached: true,
    stdio: "ignore",
  });
  proc.unref();

  // Wait for device to appear in adb
  const adb = findADB();
  if (!adb) throw new Error("adb not found");

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const device = firstAndroidDevice();
    if (device) {
      // Wait for boot to complete
      try {
        const bootAnim = execFileSync(
          adb,
          ["-s", device.serial, "shell", "getprop", "sys.boot_completed"],
          {
            encoding: "utf-8",
            timeout: 5000,
          },
        ).trim();
        if (bootAnim === "1") return device.serial;
      } catch {
        // not ready yet
      }
    }
    execFileSync("sleep", ["2"]);
  }

  throw new Error(`Emulator "${avdName}" did not boot within ${timeoutMs / 1000}s`);
}

/**
 * Ensure an Android device is available.
 * If none connected, attempts to start the first available AVD.
 * Returns the device or null if no AVDs available.
 */
export function ensureAndroidDevice(timeoutMs = 60_000): AndroidDevice | null {
  const existing = firstAndroidDevice();
  if (existing) return existing;

  const firstAvd = listAVDs()[0];
  if (!firstAvd) return null;

  console.log(`No Android device connected. Starting emulator "${firstAvd}"...`);
  const serial = startEmulator(firstAvd, timeoutMs);
  return { serial, state: "device", type: "emulator" };
}

/** Forward a port from host to device via adb */
export function adbForward(serial: string, hostPort: number, devicePort: number): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "forward", `tcp:${hostPort}`, `tcp:${devicePort}`], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/**
 * Reverse-forward a port from device localhost to host localhost via adb.
 * Allows both physical USB Android phones and emulators to reach Spana's
 * `spana-bridge` WebSocket server at `ws://127.0.0.1:<port>` with zero config.
 */
export function adbReverse(serial: string, devicePort: number, hostPort = devicePort): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "reverse", `tcp:${devicePort}`, `tcp:${hostPort}`], {
    stdio: "ignore",
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Remove an adb reverse port mapping (best-effort). */
export function adbReverseRemove(serial: string, devicePort: number): void {
  const adb = findADB();
  if (!adb) return;
  try {
    execFileSync(adb, ["-s", serial, "reverse", "--remove", `tcp:${devicePort}`], {
      stdio: "ignore",
      timeout: ADB_TIMEOUT_MS,
    });
  } catch {
    // mapping may already be removed
  }
}

/** Run adb shell command on device */
export function adbShell(serial: string, command: string): string {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  return execFileSync(adb, ["-s", serial, "shell", command], {
    encoding: "utf-8",
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Install APK on device */
export function adbInstall(serial: string, apkPath: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "install", "-r", apkPath], {
    stdio: "ignore",
    timeout: ADB_INSTALL_TIMEOUT_MS,
  });
}

/** Launch an installed app via the launcher intent */
export function adbLaunchApp(serial: string, packageName: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(
    adb,
    [
      "-s",
      serial,
      "shell",
      "monkey",
      "-p",
      packageName,
      "-c",
      "android.intent.category.LAUNCHER",
      "1",
    ],
    { stdio: "ignore", timeout: ADB_TIMEOUT_MS },
  );
}

/** Force-stop an installed app */
export function adbForceStop(serial: string, packageName: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "shell", "am", "force-stop", packageName], {
    stdio: "ignore",
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Clear app data and cache */
export function adbClearApp(serial: string, packageName: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "shell", "pm", "clear", packageName], {
    stdio: "ignore",
    timeout: ADB_TIMEOUT_MS,
  });
}

// ── Network control helpers ──────────────────────────────────────────

/** Maps friendly profile names to ADB emulator network presets */
const ADB_PROFILE_MAP: Record<string, { speed: string; delay: string }> = {
  "2g": { speed: "gprs", delay: "gprs" },
  edge: { speed: "edge", delay: "edge" },
  "3g": { speed: "umts", delay: "umts" },
  "4g": { speed: "lte", delay: "none" },
  wifi: { speed: "full", delay: "none" },
};

/** Toggle airplane mode on/off */
export function adbSetAirplaneMode(serial: string, enable: boolean): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(
    adb,
    ["-s", serial, "shell", "cmd", "connectivity", "airplane-mode", enable ? "enable" : "disable"],
    { timeout: ADB_TIMEOUT_MS },
  );
}

/** Toggle Wi-Fi on/off */
export function adbSetWifi(serial: string, enable: boolean): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "shell", "svc", "wifi", enable ? "enable" : "disable"], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Toggle mobile data on/off */
export function adbSetData(serial: string, enable: boolean): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "shell", "svc", "data", enable ? "enable" : "disable"], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Apply a named network profile (emulator only) */
export function adbSetNetworkProfile(serial: string, profile: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  const mapping = ADB_PROFILE_MAP[profile];
  if (!mapping) throw new Error(`Unknown network profile "${profile}"`);
  execFileSync(adb, ["-s", serial, "emu", "network", "speed", mapping.speed], {
    timeout: ADB_TIMEOUT_MS,
  });
  execFileSync(adb, ["-s", serial, "emu", "network", "delay", mapping.delay], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Apply custom network throttling (emulator only) */
export function adbSetCustomNetwork(
  serial: string,
  downloadKbps: number,
  uploadKbps: number,
  delayMs: number,
): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "emu", "network", "speed", `${downloadKbps}:${uploadKbps}`], {
    timeout: ADB_TIMEOUT_MS,
  });
  execFileSync(adb, ["-s", serial, "emu", "network", "delay", `${delayMs}:${delayMs}`], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Reset network to full speed and disable airplane mode */
export function adbResetNetwork(serial: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "emu", "network", "speed", "full"], { timeout: ADB_TIMEOUT_MS });
  execFileSync(adb, ["-s", serial, "emu", "network", "delay", "none"], { timeout: ADB_TIMEOUT_MS });
  try {
    execFileSync(adb, ["-s", serial, "shell", "cmd", "connectivity", "airplane-mode", "disable"], {
      timeout: ADB_TIMEOUT_MS,
    });
  } catch {
    // best-effort: may fail on physical devices
  }
}

/** Open a deep link or URL on the device */
export function adbOpenLink(serial: string, url: string, packageName?: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");

  // FLAG_ACTIVITY_CLEAR_TOP (0x04000000) + FLAG_ACTIVITY_NEW_TASK (0x10000000)
  // ensures the deeplink resets the navigation stack
  const flags = 0x04000000 | 0x10000000;
  const command = [
    "am",
    "start",
    "-W",
    "-a",
    "android.intent.action.VIEW",
    "-f",
    String(flags),
    "-d",
    shellQuote(url),
  ];

  if (packageName) {
    command.push(shellQuote(packageName));
  }

  execFileSync(adb, ["-s", serial, "shell", command.join(" ")], {
    stdio: "ignore",
    timeout: ADB_TIMEOUT_MS,
  });
}
