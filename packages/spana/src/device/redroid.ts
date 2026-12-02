/**
 * Headless Redroid (Docker Android on native Linux kernel) lifecycle manager.
 *
 * Redroid runs Android directly on the Linux host kernel via `binderfs` / `binder_linux`
 * without KVM or CPU emulation: ~10–15s cold boot, native CPU speed, multiple parallel
 * instances per CI runner, and 100% compatibility with Spana's existing `adb` +
 * `UiAutomator2` + WebView CDP + `spana-bridge` pipeline.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { RedroidConfig } from "../schemas/config.js";
import { adbConnect, adbDisableAnimations, adbDisconnect, findADB } from "./android.js";
import { allocatePort } from "../core/port-allocator.js";

export const DEFAULT_REDROID_IMAGE = "redroid/redroid:14.0.0-latest";
export const DEFAULT_REDROID_ADB_PORT = 5555;
export const DEFAULT_REDROID_BOOT_TIMEOUT_MS = 90_000;

export interface RedroidProbeResult {
  supported: boolean;
  isLinux: boolean;
  hasDocker: boolean;
  dockerRunning: boolean;
  hasBinder: boolean;
  hasKvm: boolean;
  reason?: string;
  fix?: string;
}

export interface RedroidHandle {
  /** ADB serial (`127.0.0.1:<adbPort>`). */
  serial: string;
  /** Docker container name. */
  containerName: string;
  /** Loopback TCP port mapped to guest `:5555`. */
  adbPort: number;
  /** Disconnect ADB and stop/remove the container (unless `keepAlive: true`). */
  stop: () => Promise<void>;
}

export interface RedroidExecDeps {
  execFileSync?: (
    file: string,
    args: string[],
    opts?: { encoding?: "utf-8"; timeout?: number; stdio?: "ignore" | "pipe" },
  ) => string;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: "utf-8") => string;
  platform?: NodeJS.Platform;
  adbPath?: () => string | null;
  adbConnect?: (address: string) => boolean;
  adbDisconnect?: (address: string) => void;
  adbDisableAnimations?: (serial: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function defaultExec(
  file: string,
  args: string[],
  opts?: { encoding?: "utf-8"; timeout?: number; stdio?: "ignore" | "pipe" },
): string {
  const out = execFileSync(file, args, {
    encoding: "utf-8",
    timeout: opts?.timeout ?? 30_000,
    stdio: opts?.stdio === "ignore" ? "ignore" : ["ignore", "pipe", "pipe"],
  });
  return typeof out === "string" ? out : "";
}

/** Check whether the current host can launch Redroid containers (Linux + Docker + binderfs). */
export function probeRedroidSupport(deps: RedroidExecDeps = {}): RedroidProbeResult {
  const platform = deps.platform ?? process.platform;
  const exists = deps.existsSync ?? existsSync;
  const read = deps.readFileSync ?? ((p: string, enc: "utf-8") => readFileSync(p, enc));
  const exec = deps.execFileSync ?? defaultExec;

  const isLinux = platform === "linux";
  const hasKvm = isLinux && exists("/dev/kvm");

  if (!isLinux) {
    return {
      supported: false,
      isLinux: false,
      hasDocker: false,
      dockerRunning: false,
      hasBinder: false,
      hasKvm: false,
      reason: "Redroid containers require a Linux host kernel with binderfs",
      fix: "Use Android Emulator / physical USB on macOS/Windows, or run CI on ubuntu-24.04.",
    };
  }

  let hasDocker = false;
  let dockerRunning = false;
  try {
    exec("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 5_000 });
    hasDocker = true;
    dockerRunning = true;
  } catch {
    try {
      exec("docker", ["--version"], { timeout: 3_000 });
      hasDocker = true;
    } catch {
      hasDocker = false;
    }
  }

  let hasBinder =
    exists("/dev/binderfs") || exists("/dev/binder") || exists("/dev/binderfs/binder");
  if (!hasBinder && exists("/proc/filesystems")) {
    try {
      const fsList = read("/proc/filesystems", "utf-8");
      if (/\bbinder\b/.test(fsList)) hasBinder = true;
    } catch {
      /* ignore */
    }
  }
  if (!hasBinder && exists("/proc/misc")) {
    try {
      const misc = read("/proc/misc", "utf-8");
      if (/\bbinder\b/.test(misc)) hasBinder = true;
    } catch {
      /* ignore */
    }
  }

  if (!hasDocker) {
    return {
      supported: false,
      isLinux,
      hasDocker: false,
      dockerRunning: false,
      hasBinder,
      hasKvm,
      reason: "Docker CLI not found",
      fix: 'Install Docker Engine, or use `execution.android.engine: "emulator"` with KVM.',
    };
  }

  if (!dockerRunning) {
    return {
      supported: false,
      isLinux,
      hasDocker: true,
      dockerRunning: false,
      hasBinder,
      hasKvm,
      reason: "Docker daemon is not reachable",
      fix: "Start Docker (`sudo systemctl start docker`) or add your user to the `docker` group.",
    };
  }

  if (!hasBinder) {
    return {
      supported: false,
      isLinux,
      hasDocker: true,
      dockerRunning: true,
      hasBinder: false,
      hasKvm,
      reason: "Linux kernel binder driver (`binder_linux` / `binderfs`) is not loaded",
      fix:
        'Load binder on Ubuntu/Debian CI: `sudo apt-get install -y linux-modules-extra-$(uname -r) && sudo modprobe binder_linux devices="binder,hwbinder,vndbinder"`' +
        (hasKvm ? ', or use `execution.android.engine: "emulator"` (/dev/kvm is available).' : "."),
    };
  }

  return {
    supported: true,
    isLinux: true,
    hasDocker: true,
    dockerRunning: true,
    hasBinder: true,
    hasKvm,
  };
}

/** Build deterministic `docker run` arguments for a headless Redroid instance bound to loopback. */
export function buildRedroidDockerArgs(
  config: RedroidConfig = {},
  resolvedPort?: number,
  resolvedContainerName?: string,
): string[] {
  const image = config.image ?? DEFAULT_REDROID_IMAGE;
  const adbPort = resolvedPort ?? config.adbPort ?? DEFAULT_REDROID_ADB_PORT;
  const width = config.width ?? 1080;
  const height = config.height ?? 2400;
  const dpi = config.dpi ?? 420;
  const gpuMode = config.gpuMode ?? "guest";
  const containerName =
    resolvedContainerName ?? `${config.containerName ?? "spana-redroid"}-${process.pid}-${adbPort}`;

  const args = [
    "run",
    "-d",
    "--rm",
    "--privileged",
    "--pull=missing",
    "--name",
    containerName,
    "-p",
    `127.0.0.1:${adbPort}:5555`,
    image,
    `androidboot.redroid_width=${width}`,
    `androidboot.redroid_height=${height}`,
    `androidboot.redroid_dpi=${dpi}`,
    `androidboot.redroid_gpu_mode=${gpuMode}`,
    "ro.setupwizard.mode=DISABLED",
  ];

  if (config.extraArgs?.length) {
    args.push(...config.extraArgs);
  }

  return args;
}

/**
 * Start a Redroid Docker container, wait for ADB + `sys.boot_completed=1`,
 * and return a handle that cleanly disconnects & stops the container.
 */
export async function startRedroidContainer(
  config: RedroidConfig = {},
  options: { disableAnimations?: boolean; deps?: RedroidExecDeps } = {},
): Promise<RedroidHandle> {
  const deps = options.deps ?? {};
  const exec = deps.execFileSync ?? defaultExec;
  const adbPathFn = deps.adbPath ?? findADB;
  const connect = deps.adbConnect ?? adbConnect;
  const disconnect = deps.adbDisconnect ?? adbDisconnect;
  const disableAnims = deps.adbDisableAnimations ?? adbDisableAnimations;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;

  const probe = probeRedroidSupport(deps);
  if (!probe.supported) {
    throw new Error(`Redroid is unavailable: ${probe.reason}.${probe.fix ? ` ${probe.fix}` : ""}`);
  }

  const adb = adbPathFn();
  if (!adb) {
    throw new Error(
      "Redroid requires `adb` (Android platform-tools) on PATH to connect to the container.",
    );
  }

  const adbPort = config.adbPort ?? allocatePort(DEFAULT_REDROID_ADB_PORT);
  const containerName = `${config.containerName ?? "spana-redroid"}-${process.pid}-${adbPort}`;
  const serial = `127.0.0.1:${adbPort}`;
  const dockerArgs = buildRedroidDockerArgs(config, adbPort, containerName);

  try {
    exec("docker", dockerArgs, { timeout: 120_000 });
  } catch (err) {
    throw new Error(
      `Failed to launch Redroid container "${containerName}" (${config.image ?? DEFAULT_REDROID_IMAGE}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  let stopped = false;
  const stopSync = () => {
    if (stopped || config.keepAlive) return;
    stopped = true;
    try {
      disconnect(serial);
    } catch {
      /* ignore */
    }
    try {
      exec("docker", ["rm", "-f", containerName], { stdio: "ignore", timeout: 15_000 });
    } catch {
      /* ignore */
    }
  };

  process.once("exit", stopSync);

  const stop = async () => {
    process.removeListener("exit", stopSync);
    stopSync();
  };

  const bootTimeout = config.bootTimeout ?? DEFAULT_REDROID_BOOT_TIMEOUT_MS;
  const deadline = now() + bootTimeout;

  while (now() < deadline) {
    if (connect(serial)) {
      try {
        const bootCompleted = exec(adb, ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
          timeout: 5_000,
        }).trim();
        if (bootCompleted === "1") {
          if (options.disableAnimations !== false) {
            disableAnims(serial);
          }
          return { serial, containerName, adbPort, stop };
        }
      } catch {
        // adbd still initializing
      }
    }
    await sleep(1_000);
  }

  await stop();
  throw new Error(
    `Redroid container "${containerName}" (${serial}) did not reach sys.boot_completed=1 within ${Math.round(bootTimeout / 1000)}s.`,
  );
}

/**
 * Boot `count` Redroid containers in parallel for multi-worker Linux Android CI.
 * If any container fails to boot, already-started containers are cleaned up.
 */
export async function startRedroidPool(
  count: number,
  config: RedroidConfig = {},
  options: { disableAnimations?: boolean; deps?: RedroidExecDeps } = {},
): Promise<RedroidHandle[]> {
  if (count <= 0) return [];
  const basePort = config.adbPort ?? DEFAULT_REDROID_ADB_PORT;
  const ports: number[] = [];
  for (let i = 0; i < count; i++) {
    ports.push(config.adbPort !== undefined ? basePort + i : allocatePort(basePort + i));
  }

  const settled = await Promise.allSettled(
    ports.map((port, idx) =>
      startRedroidContainer(
        {
          ...config,
          adbPort: port,
          containerName: `${config.containerName ?? "spana-redroid"}-w${idx + 1}`,
        },
        options,
      ),
    ),
  );

  const handles: RedroidHandle[] = [];
  const errors: string[] = [];
  for (const res of settled) {
    if (res.status === "fulfilled") {
      handles.push(res.value);
    } else {
      errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
    }
  }

  if (errors.length > 0) {
    await Promise.all(handles.map((h) => h.stop().catch(() => {})));
    throw new Error(`Failed to start Redroid pool (${count} workers): ${errors.join("; ")}`);
  }

  return handles;
}
