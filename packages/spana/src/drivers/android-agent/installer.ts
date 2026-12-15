import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { adbForward, adbShell, findADB, ADB_TIMEOUT_MS } from "../../device/android.js";
import { allocateFreePort, releasePort } from "../../core/port-allocator.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../../runtime/daemon-manager.js";
import { AndroidAgentClient } from "./client.js";

const MODULE_DIR = fileURLToPath(new URL(".", import.meta.url));
const REMOTE_AGENT_PATH = "/data/local/tmp/spana-android-agent.jar";
const DEFAULT_DEVICE_PORT = 6791;

const HIDDEN_API_KEYS = [
  "hidden_api_policy",
  "hidden_api_policy_pre_p_apps",
  "hidden_api_policy_p_apps",
];

export interface AndroidAgentSetupOptions {
  /** Override path to `spana-android-agent.jar`. */
  jarPath?: string;
  /** Override device-side TCP port (default: 6791). */
  devicePort?: number;
  /** Startup readiness timeout in ms (default: 5000). */
  timeoutMs?: number;
  /** Reuse a healthy warm Android agent across runs (skips ~1s app_process startup). */
  warm?: boolean;
  /** Optional custom daemon registry file path. */
  daemonStateFile?: string;
}

interface AndroidAgentSetupResult {
  host: string;
  port: number;
  cleanup: () => Promise<void>;
  reusedWarmDaemon?: boolean;
}

/** Locate the compiled `spana-android-agent.jar` DEX archive. */
export function findAndroidAgentJar(explicitPath?: string): string | null {
  const override = explicitPath ?? process.env["SPANA_ANDROID_AGENT_JAR"];
  if (override && existsSync(override)) return override;

  const candidates = [
    resolve(MODULE_DIR, "../../../../drivers/android/spana-android-agent.jar"),
    resolve(MODULE_DIR, "../../../drivers/android/spana-android-agent.jar"),
    resolve(MODULE_DIR, "../drivers/android/spana-android-agent.jar"),
    resolve(process.cwd(), "drivers/android/spana-android-agent.jar"),
    resolve(process.cwd(), "packages/spana/drivers/android/spana-android-agent.jar"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function bestEffort(fn: () => void): void {
  try {
    fn();
  } catch {
    // Best-effort cleanup / device preparation
  }
}

function removeAdbForward(adb: string, serial: string, port: number): void {
  bestEffort(() => {
    execFileSync(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`], {
      stdio: "ignore",
      timeout: ADB_TIMEOUT_MS,
    });
  });
}

function setHiddenApiPolicies(serial: string, action: "put" | "delete"): void {
  for (const key of HIDDEN_API_KEYS) {
    bestEffort(() => {
      const cmd =
        action === "put" ? `settings put global ${key} 1` : `settings delete global ${key}`;
      adbShell(serial, cmd);
    });
  }
}

function pushAgentIfNeeded(adb: string, serial: string, localJar: string): void {
  const localSize = statSync(localJar).size;
  try {
    const remoteSizeStr = adbShell(serial, `stat -c %s ${REMOTE_AGENT_PATH} 2>/dev/null || true`)
      .trim()
      .split(/\s+/)[0];
    if (remoteSizeStr && Number.parseInt(remoteSizeStr, 10) === localSize) {
      return;
    }
  } catch {
    // Fall through and push
  }

  execFileSync(adb, ["-s", serial, "push", localJar, REMOTE_AGENT_PATH], {
    stdio: "ignore",
    timeout: 15_000,
  });
}

async function tryReuseWarmAndroidAgent(
  serial: string,
  options: AndroidAgentSetupOptions,
): Promise<AndroidAgentSetupResult | null> {
  const existing = await getHealthyWarmDaemon("android-agent", serial, {
    stateFile: options.daemonStateFile,
    probeHealth: async (rec) => {
      const probeClient = new AndroidAgentClient(rec.host, rec.port, { timeoutMs: 400 });
      try {
        return await probeClient.ping(350);
      } finally {
        probeClient.close();
      }
    },
  });
  if (!existing) return null;
  console.log(`Reusing warm Spana Android agent on ${existing.host}:${existing.port}`);
  return {
    host: existing.host,
    port: existing.port,
    reusedWarmDaemon: true,
    cleanup: async () => {
      // Keep warm agent alive between runs
    },
  };
}

function spawnAndroidAgentProcess(adb: string, serial: string, devicePort: number): ChildProcess {
  const agentProc = spawn(
    adb,
    [
      "-s",
      serial,
      "shell",
      `CLASSPATH=${REMOTE_AGENT_PATH}`,
      "app_process",
      "/",
      "com.spana.agent.SpanaAgent",
      String(devicePort),
    ],
    { detached: true, stdio: "ignore" },
  );
  agentProc.unref();
  return agentProc;
}

async function pollAndroidAgentReady(
  probe: AndroidAgentClient,
  deadline: number,
): Promise<boolean> {
  if (await probe.ping(300)) return true;
  if (Date.now() >= deadline) return false;
  await new Promise((r) => setTimeout(r, 50));
  return pollAndroidAgentReady(probe, deadline);
}

function createAndroidAgentCleanup(
  adb: string,
  serial: string,
  port: number,
  agentProc: ChildProcess,
  warm: boolean,
): () => Promise<void> {
  return async () => {
    if (warm) {
      console.log(
        `ℹ Android warm daemon kept alive on ${serial} (holds the device's single UiAutomation connection; stop with \`adb -s ${serial} shell pkill -f com.spana.agent.SpanaAgent\`).`,
      );
      return;
    }
    const shutdownClient = new AndroidAgentClient("127.0.0.1", port, { timeoutMs: 1000 });
    await shutdownClient.shutdown().catch(() => {});
    bestEffort(() => {
      agentProc.kill();
    });
    bestEffort(() => {
      adbShell(serial, "pkill -f com.spana.agent.SpanaAgent 2>/dev/null || true");
    });
    setHiddenApiPolicies(serial, "delete");
    removeAdbForward(adb, serial, port);
    releasePort(port);
  };
}

function registerWarmAndroidAgentIfRequested(
  warm: boolean,
  serial: string,
  port: number,
  pid: number | undefined,
  daemonStateFile?: string,
): void {
  if (!warm) return;
  registerWarmDaemon(
    {
      kind: "android-agent",
      deviceId: serial,
      host: "127.0.0.1",
      port,
      pid,
      startedAt: new Date().toISOString(),
    },
    daemonStateFile,
  );
}

/**
 * Push and launch Spana's lean on-device Android agent via `app_process`.
 * Typically ready in ~150–300 ms (zero APK install, zero JUnit runner).
 */
export async function setupAndroidAgent(
  serial: string,
  hostPort?: number,
  options: AndroidAgentSetupOptions = {},
): Promise<AndroidAgentSetupResult> {
  const warm = options.warm ?? process.env["SPANA_WARM_DAEMON"] === "1";

  if (warm) {
    const reused = await tryReuseWarmAndroidAgent(serial, options);
    if (reused) return reused;
  }

  const adb = findADB();
  if (!adb) {
    throw new Error("adb not found on PATH or ANDROID_HOME");
  }

  const jarPath = findAndroidAgentJar(options.jarPath);
  if (!jarPath) {
    throw new Error(
      "spana-android-agent.jar not found. Build it with `bun packages/spana/scripts/build-android-agent.ts`.",
    );
  }

  const port = hostPort ?? (await allocateFreePort(8300));
  const devicePort = options.devicePort ?? DEFAULT_DEVICE_PORT;

  removeAdbForward(adb, serial, port);
  // Ensure hidden APIs are accessible for UiAutomationConnection reflection on Android 9-16+
  setHiddenApiPolicies(serial, "put");
  // Stop any stale agent or UiAutomator2 server holding the UiAutomation slot
  bestEffort(() => {
    adbShell(serial, "pkill -f com.spana.agent.SpanaAgent 2>/dev/null || true");
  });

  pushAgentIfNeeded(adb, serial, jarPath);
  const agentProc = spawnAndroidAgentProcess(adb, serial, devicePort);
  adbForward(serial, port, devicePort);

  const probe = new AndroidAgentClient("127.0.0.1", port, { timeoutMs: 500 });
  const timeoutMs = options.timeoutMs ?? 5000;
  const ready = await pollAndroidAgentReady(probe, Date.now() + timeoutMs);
  probe.close();

  if (ready) {
    console.log(`Spana Android agent ready on port ${port}`);
    registerWarmAndroidAgentIfRequested(warm, serial, port, agentProc.pid, options.daemonStateFile);
    const cleanup = createAndroidAgentCleanup(adb, serial, port, agentProc, warm);
    return { host: "127.0.0.1", port, cleanup, reusedWarmDaemon: false };
  }

  bestEffort(() => {
    agentProc.kill();
  });
  removeAdbForward(adb, serial, port);
  releasePort(port);
  throw new Error(`Spana Android agent did not start within ${timeoutMs}ms`);
}
