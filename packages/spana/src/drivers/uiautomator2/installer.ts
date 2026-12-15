import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findADB, adbShell, adbInstall, adbForward, ADB_TIMEOUT_MS } from "../../device/android.js";
import { allocateFreePort, releasePort } from "../../core/port-allocator.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../../runtime/daemon-manager.js";

const MODULE_DIR = fileURLToPath(new URL(".", import.meta.url));
const HIDDEN_API_KEYS = [
  "hidden_api_policy",
  "hidden_api_policy_pre_p_apps",
  "hidden_api_policy_p_apps",
];

export interface UiAutomator2SetupOptions {
  /** Reuse a healthy warm UiAutomator2 server if already running, and leave it up between runs */
  warm?: boolean;
  /** Optional custom daemon registry file path */
  daemonStateFile?: string;
}

interface UiAutomator2SetupResult {
  host: string;
  port: number;
  cleanup: () => void;
  reusedWarmDaemon?: boolean;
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

function resolveOptionalPackageDir(packageName: string, subpath: string): string | null {
  const pkgDir =
    findPackageDirUpwards(MODULE_DIR, packageName) ??
    findPackageDirUpwards(process.cwd(), packageName);
  return pkgDir ? resolve(pkgDir, subpath) : null;
}

/** Find the UiAutomator2 server APKs */
function findUiAutomator2APK(): { serverApk: string; testApk: string } | null {
  const appiumServerApks = resolveOptionalPackageDir("appium-uiautomator2-server", "apks");
  const projectDrivers = resolve(process.cwd(), "drivers/android");
  const provDrivers = resolve(MODULE_DIR, "../../../../drivers/android");
  const maestroRunnerDrivers = resolve(
    MODULE_DIR,
    "../../../../../../maestro-runner/drivers/android",
  );

  for (const dir of [projectDrivers, provDrivers, maestroRunnerDrivers, appiumServerApks]) {
    if (!dir) continue;
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir);
    const serverApk = files.find(
      (f) =>
        f.startsWith("appium-uiautomator2-server") &&
        !f.includes("androidTest") &&
        f.endsWith(".apk"),
    );
    const testApk = files.find((f) => f.includes("androidTest") && f.endsWith(".apk"));
    if (serverApk && testApk) {
      return { serverApk: join(dir, serverApk), testApk: join(dir, testApk) };
    }
  }
  return null;
}

/** Install UiAutomator2 server on device */
export function installUiAutomator2(serial: string): void {
  const apks = findUiAutomator2APK();
  if (!apks) {
    throw new Error(
      "UiAutomator2 server APK not found. Install appium-uiautomator2-server or place APKs in drivers/android/",
    );
  }

  console.log(`Installing UiAutomator2 server on ${serial}...`);
  adbInstall(serial, apks.serverApk);
  adbInstall(serial, apks.testApk);
  console.log("UiAutomator2 server installed.");
}

/** Check if UiAutomator2 server is installed on device */
export function isUiAutomator2Installed(serial: string): boolean {
  let output = "";
  try {
    output = adbShell(serial, "pm list packages io.appium.uiautomator2.server");
  } catch {
    output = "";
  }
  return output.includes("io.appium.uiautomator2.server");
}

/** Start UiAutomator2 server on device via adb instrument */
export function startUiAutomator2Server(serial: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");

  try {
    const proc = spawn(
      adb,
      [
        "-s",
        serial,
        "shell",
        "am",
        "instrument",
        "-w",
        "-e",
        "disableAnalytics",
        "true",
        "io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner",
      ],
      { detached: true, stdio: "ignore" },
    );
    proc.unref();
  } catch {
    // Best-effort background launch
  }
}

function bestEffort(fn: () => void): void {
  try {
    fn();
  } catch {
    // Best-effort device setup/teardown
  }
}

function removeAdbForward(adb: string | null, serial: string, port: number): void {
  if (!adb) return;
  bestEffort(() => {
    execFileSync(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`], {
      stdio: "ignore",
      timeout: ADB_TIMEOUT_MS,
    });
  });
}

function relaxHiddenApiPolicy(serial: string): void {
  // Android 16 (API 36)+ enforces hidden-API restrictions that break
  // AccessibilityNodeInfo's `mSealed` reflection inside UiAutomator2 server.
  // Relax the policy for the run (matching Appium's driver) and restore on exit.
  for (const key of HIDDEN_API_KEYS) {
    bestEffort(() => {
      adbShell(serial, `settings put global ${key} 1`);
    });
  }
}

function restoreUiAutomator2DeviceState(serial: string): void {
  for (const pkg of ["io.appium.uiautomator2.server", "io.appium.uiautomator2.server.test"]) {
    bestEffort(() => {
      adbShell(serial, `am force-stop ${pkg}`);
    });
  }
  for (const key of HIDDEN_API_KEYS) {
    bestEffort(() => {
      adbShell(serial, `settings delete global ${key}`);
    });
  }
}

async function tryReuseWarmUiAutomator2(
  serial: string,
  options: UiAutomator2SetupOptions,
): Promise<UiAutomator2SetupResult | null> {
  const existing = await getHealthyWarmDaemon("uiautomator2", serial, {
    stateFile: options.daemonStateFile,
  });
  if (!existing) return null;
  console.log(`Reusing warm UiAutomator2 daemon on ${existing.host}:${existing.port}`);
  return {
    host: existing.host,
    port: existing.port,
    reusedWarmDaemon: true,
    cleanup: () => {
      // Keep warm daemon alive between runs
    },
  };
}

async function pollHttpStatusReady(
  url: string,
  deadline: number,
  pollMs: number,
): Promise<boolean> {
  const ok = await fetch(url)
    .then((res) => res.ok)
    .catch(() => false);
  if (ok) return true;
  if (Date.now() >= deadline) return false;
  await new Promise((r) => setTimeout(r, pollMs));
  return pollHttpStatusReady(url, deadline, pollMs);
}

/** Full setup: reuse warm daemon or install, start server, forward port */
export async function setupUiAutomator2(
  serial: string,
  hostPort?: number,
  options: UiAutomator2SetupOptions = {},
): Promise<UiAutomator2SetupResult> {
  const warm = options.warm ?? process.env["SPANA_WARM_DAEMON"] === "1";

  if (warm) {
    const reused = await tryReuseWarmUiAutomator2(serial, options);
    if (reused) return reused;
  }

  const port = hostPort ?? (await allocateFreePort(8200));

  if (!isUiAutomator2Installed(serial)) {
    installUiAutomator2(serial);
  }

  const adb = findADB();
  removeAdbForward(adb, serial, port);
  relaxHiddenApiPolicy(serial);
  startUiAutomator2Server(serial);

  const devicePort = 6790;
  adbForward(serial, port, devicePort);

  // Poll /status every 250ms from the start instead of sleeping a fixed 2s.
  const timeoutSec = 12;
  const ready = await pollHttpStatusReady(
    `http://localhost:${port}/status`,
    Date.now() + timeoutSec * 1000,
    250,
  );

  if (ready) {
    console.log(`UiAutomator2 server ready on port ${port}`);
    if (warm) {
      registerWarmDaemon(
        {
          kind: "uiautomator2",
          deviceId: serial,
          host: "localhost",
          port,
          startedAt: new Date().toISOString(),
        },
        options.daemonStateFile,
      );
    }
    const cleanup = () => {
      if (warm) return;
      restoreUiAutomator2DeviceState(serial);
      removeAdbForward(adb, serial, port);
      releasePort(port);
    };
    return { host: "localhost", port, cleanup, reusedWarmDaemon: false };
  }

  restoreUiAutomator2DeviceState(serial);
  releasePort(port);
  throw new Error(`UiAutomator2 server did not start within ${timeoutSec} seconds`);
}
