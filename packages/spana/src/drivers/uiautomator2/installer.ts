import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findADB, adbShell, adbInstall, adbForward } from "../../device/android.js";
import { allocatePort, releasePort } from "../../core/port-allocator.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../../runtime/daemon-manager.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const nodeRequire = createRequire(import.meta.url);

export interface UiAutomator2SetupOptions {
  /** Reuse a healthy warm UiAutomator2 server if already running, and leave it up between runs */
  warm?: boolean;
  /** Optional custom daemon registry file path */
  daemonStateFile?: string;
}

function resolveOptionalPackageDir(packageName: string, subpath: string): string | null {
  try {
    const packageJsonPath = nodeRequire.resolve(`${packageName}/package.json`);
    return resolve(dirname(packageJsonPath), subpath);
  } catch {
    return null;
  }
}

/** Find the UiAutomator2 server APKs */
function findUiAutomator2APK(): { serverApk: string; testApk: string } | null {
  const appiumServerApks = resolveOptionalPackageDir("appium-uiautomator2-server", "apks");
  const projectDrivers = resolve(process.cwd(), "drivers/android");
  const provDrivers = resolve(__dirname, "../../../../drivers/android");
  const maestroRunnerDrivers = resolve(
    __dirname,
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
  try {
    const output = adbShell(serial, "pm list packages io.appium.uiautomator2.server");
    return output.includes("io.appium.uiautomator2.server");
  } catch {
    return false;
  }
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

/** Full setup: reuse warm daemon or install, start server, forward port */
export async function setupUiAutomator2(
  serial: string,
  hostPort?: number,
  options: UiAutomator2SetupOptions = {},
): Promise<{ host: string; port: number; cleanup: () => void; reusedWarmDaemon?: boolean }> {
  const warm = options.warm ?? process.env["SPANA_WARM_DAEMON"] === "1";

  if (warm) {
    const existing = await getHealthyWarmDaemon("uiautomator2", serial, {
      stateFile: options.daemonStateFile,
    });
    if (existing) {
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
  }

  const port = hostPort ?? allocatePort(8200);

  if (!isUiAutomator2Installed(serial)) {
    installUiAutomator2(serial);
  }

  const adb = findADB();
  if (adb) {
    try {
      execFileSync(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`], { stdio: "ignore" });
    } catch {
      /* ignore — may not exist */
    }
  }

  // Android 16 (API 36)+ enforces hidden-API restrictions that break
  // AccessibilityNodeInfo's `mSealed` reflection inside UiAutomator2 server.
  // Relax the policy for the run (matching Appium's driver) and restore on exit.
  const hiddenApiKeys = [
    "hidden_api_policy",
    "hidden_api_policy_pre_p_apps",
    "hidden_api_policy_p_apps",
  ];
  for (const key of hiddenApiKeys) {
    try {
      adbShell(serial, `settings put global ${key} 1`);
    } catch {
      // Best-effort — older Android versions may ignore some keys
    }
  }

  const restoreDeviceState = () => {
    for (const pkg of ["io.appium.uiautomator2.server", "io.appium.uiautomator2.server.test"]) {
      try {
        adbShell(serial, `am force-stop ${pkg}`);
      } catch {
        /* ignore */
      }
    }
    for (const key of hiddenApiKeys) {
      try {
        adbShell(serial, `settings delete global ${key}`);
      } catch {
        /* ignore */
      }
    }
  };

  startUiAutomator2Server(serial);

  const devicePort = 6790;
  adbForward(serial, port, devicePort);

  // Poll /status every 250ms from the start instead of sleeping a fixed 2s.
  const timeoutSec = 12;
  const pollMs = 250;
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${port}/status`);
      if (res.ok) {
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
          restoreDeviceState();
          try {
            if (adb)
              execFileSync(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`], {
                stdio: "ignore",
              });
          } catch {
            /* ignore */
          }
          releasePort(port);
        };
        return { host: "localhost", port, cleanup, reusedWarmDaemon: false };
      }
    } catch {
      // Not ready yet
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  restoreDeviceState();
  releasePort(port);
  throw new Error(`UiAutomator2 server did not start within ${timeoutSec} seconds`);
}
