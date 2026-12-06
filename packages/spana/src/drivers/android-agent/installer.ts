import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { adbForward, adbShell, findADB } from "../../device/android.js";
import { allocatePort, releasePort } from "../../core/port-allocator.js";
import { getHealthyWarmDaemon, registerWarmDaemon } from "../../runtime/daemon-manager.js";
import { AndroidAgentClient } from "./client.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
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

/** Locate the compiled `spana-android-agent.jar` DEX archive. */
export function findAndroidAgentJar(explicitPath?: string): string | null {
  const override = explicitPath ?? process.env["SPANA_ANDROID_AGENT_JAR"];
  if (override && existsSync(override)) return override;

  const candidates = [
    resolve(__dirname, "../../../../drivers/android/spana-android-agent.jar"),
    resolve(__dirname, "../../../drivers/android/spana-android-agent.jar"),
    resolve(__dirname, "../drivers/android/spana-android-agent.jar"),
    resolve(process.cwd(), "drivers/android/spana-android-agent.jar"),
    resolve(process.cwd(), "packages/spana/drivers/android/spana-android-agent.jar"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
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

/**
 * Push and launch Spana's lean on-device Android agent via `app_process`.
 * Typically ready in ~150–300 ms (zero APK install, zero JUnit runner).
 */
export async function setupAndroidAgent(
  serial: string,
  hostPort?: number,
  options: AndroidAgentSetupOptions = {},
): Promise<{
  host: string;
  port: number;
  cleanup: () => Promise<void>;
  reusedWarmDaemon?: boolean;
}> {
  const warm = options.warm ?? process.env["SPANA_WARM_DAEMON"] === "1";

  if (warm) {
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
    if (existing) {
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

  const port = hostPort ?? allocatePort(8300);
  const devicePort = options.devicePort ?? DEFAULT_DEVICE_PORT;

  try {
    execFileSync(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`], { stdio: "ignore" });
  } catch {
    /* ignore */
  }

  // Ensure hidden APIs are accessible for UiAutomationConnection reflection on Android 9-16+
  for (const key of HIDDEN_API_KEYS) {
    try {
      adbShell(serial, `settings put global ${key} 1`);
    } catch {
      /* best-effort */
    }
  }

  // Stop any stale agent or UiAutomator2 server holding the UiAutomation slot
  try {
    adbShell(serial, "pkill -f com.spana.agent.SpanaAgent 2>/dev/null || true");
  } catch {
    /* ignore */
  }

  pushAgentIfNeeded(adb, serial, jarPath);

  let agentProc: ChildProcess | null = null;
  agentProc = spawn(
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

  adbForward(serial, port, devicePort);

  const probe = new AndroidAgentClient("127.0.0.1", port, { timeoutMs: 500 });
  const timeoutMs = options.timeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await probe.ping(300)) {
      probe.close();
      console.log(`Spana Android agent ready on port ${port}`);
      if (warm) {
        registerWarmDaemon(
          {
            kind: "android-agent",
            deviceId: serial,
            host: "127.0.0.1",
            port,
            pid: agentProc?.pid,
            startedAt: new Date().toISOString(),
          },
          options.daemonStateFile,
        );
      }
      const cleanup = async () => {
        if (warm) {
          console.log(
            `ℹ Android warm daemon kept alive on ${serial} (holds the device's single UiAutomation connection; stop with \`adb -s ${serial} shell pkill -f com.spana.agent.SpanaAgent\`).`,
          );
          return;
        }
        const shutdownClient = new AndroidAgentClient("127.0.0.1", port, { timeoutMs: 1000 });
        await shutdownClient.shutdown().catch(() => {});
        try {
          agentProc?.kill();
        } catch {
          /* ignore */
        }
        try {
          adbShell(serial, "pkill -f com.spana.agent.SpanaAgent 2>/dev/null || true");
        } catch {
          /* ignore */
        }
        for (const key of HIDDEN_API_KEYS) {
          try {
            adbShell(serial, `settings delete global ${key}`);
          } catch {
            /* ignore */
          }
        }
        try {
          execFileSync(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`], {
            stdio: "ignore",
          });
        } catch {
          /* ignore */
        }
        releasePort(port);
      };
      return { host: "127.0.0.1", port, cleanup, reusedWarmDaemon: false };
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  probe.close();
  try {
    agentProc?.kill();
  } catch {
    /* ignore */
  }
  try {
    execFileSync(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`], { stdio: "ignore" });
  } catch {
    /* ignore */
  }
  releasePort(port);
  throw new Error(`Spana Android agent did not start within ${timeoutMs}ms`);
}
