/**
 * Linux iOS Simulator discovery, engine resolution, pool leasing, and diagnostics
 * for `agent-sim` (github.com/Developing-Gamer/agent-sim) and `x86Sim` (github.com/x86sim/x86sim).
 *
 * Both run Apple's real arm64 iOS Simulator runtime on x86-64 Linux via Darling + dynarmic +
 * metal2vulkan (or CPU lavapipe — no Mac, no KVM, no GPU required).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { IOSExecutionEngine, LinuxIOSSimulatorConfig, ProvConfig } from "../schemas/config.js";
import type { HostOS } from "../core/target-matrix.js";

export type LinuxIOSBackend = "agent-sim" | "x86sim";

export interface LinuxIOSSimEnv {
  deviceName?: string;
  /** Screen width in logical points (pixels / scale). */
  screenWidth: number;
  /** Screen height in logical points (pixels / scale). */
  screenHeight: number;
  /** Backing scale factor (e.g. 2 in fast fidelity, 3 in high fidelity, 1 in compact). */
  scale: number;
  runtimeVersion?: string;
}

export interface LinuxIOSDevice {
  /** Logical phone name (e.g. `"p"`, `"pool1"`, `"work"`, `"default"`). */
  id: string;
  name: string;
  backend: LinuxIOSBackend;
  state: "Booted" | "Shutdown" | string;
  runtime: string;
  screenWidth: number;
  screenHeight: number;
  scale: number;
  dir?: string;
}

export interface LinuxIOSDeviceLease {
  backend: LinuxIOSBackend;
  binary: string;
  /** Extra leading subcommand when invoking an x86Sim AppImage (`["x86sim"]`), else `[]`. */
  prefixArgs: string[];
  deviceName: string;
  screenWidth: number;
  screenHeight: number;
  scale: number;
  runtimeVersion: string;
  fromPool: boolean;
  dataDir?: string;
  /** Release pool lease (or no-op for non-pooled phones). */
  release: () => Promise<void>;
}

export interface LinuxIOSProbeResult {
  supported: boolean;
  isLinux: boolean;
  arch: string;
  agentSimBinary?: string;
  x86SimBinary?: string;
  preferredBackend?: LinuxIOSBackend;
  dataDir: string;
  hasRuntimeData: boolean;
  devices: LinuxIOSDevice[];
  reason?: string;
  fix?: string;
}

export interface LinuxIOSDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  existsSync?: (path: string) => boolean;
  readdirSync?: (path: string) => string[];
  readFileSync?: (path: string, encoding: "utf-8") => string;
  execFileSync?: (
    file: string,
    args: string[],
    opts?: { encoding?: "utf-8"; timeout?: number; env?: NodeJS.ProcessEnv },
  ) => string;
}

const DEFAULT_IOS_WIDTH_PT = 402;
const DEFAULT_IOS_HEIGHT_PT = 874;
const DEFAULT_IOS_SCALE = 2;

function defaultExec(
  file: string,
  args: string[],
  opts?: { encoding?: "utf-8"; timeout?: number; env?: NodeJS.ProcessEnv },
): string {
  const out = execFileSync(file, args, {
    encoding: "utf-8",
    timeout: opts?.timeout ?? 30_000,
    env: opts?.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return typeof out === "string" ? out : "";
}

function findOnPath(
  name: string,
  deps: Pick<LinuxIOSDeps, "env" | "existsSync"> = {},
): string | undefined {
  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? existsSync;
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/** Resolve x86Sim's data directory: explicit -> `$X86SIM_DATA` -> `$XDG_DATA_HOME/x86sim` -> `~/.local/share/x86sim`. */
export function resolveX86SimDataDir(
  explicit?: string,
  deps: Pick<LinuxIOSDeps, "env" | "homedir"> = {},
): string {
  const env = deps.env ?? process.env;
  const home = deps.homedir ?? homedir;
  if (explicit) return explicit;
  if (env["X86SIM_DATA"]) return env["X86SIM_DATA"];
  if (env["XDG_DATA_HOME"]) return join(env["XDG_DATA_HOME"], "x86sim");
  return join(home(), ".local", "share", "x86sim");
}

/** Find the `agent-sim` binary from explicit path, `AGENT_SIM_BIN`, PATH, or `~/.local/bin/agent-sim`. */
export function findAgentSimBinary(
  explicit?: string,
  deps: Pick<LinuxIOSDeps, "env" | "existsSync" | "homedir"> = {},
): string | undefined {
  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? existsSync;
  const home = deps.homedir ?? homedir;
  if (explicit) return exists(explicit) ? explicit : undefined;
  if (env["AGENT_SIM_BIN"] && exists(env["AGENT_SIM_BIN"])) return env["AGENT_SIM_BIN"];
  const onPath = findOnPath("agent-sim", deps);
  if (onPath) return onPath;
  const localBin = join(home(), ".local", "bin", "agent-sim");
  if (exists(localBin)) return localBin;
  return undefined;
}

/** Find the `x86sim` CLI binary or AppImage from explicit path, `X86SIM_BIN`, PATH, or `~/.local/bin/x86sim`. */
export function findX86SimBinary(
  explicit?: string,
  deps: Pick<LinuxIOSDeps, "env" | "existsSync" | "homedir"> = {},
): { binary: string; prefixArgs: string[] } | undefined {
  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? existsSync;
  const home = deps.homedir ?? homedir;

  const wrap = (bin: string) => ({
    binary: bin,
    prefixArgs: /\.AppImage$/i.test(bin) ? ["x86sim"] : [],
  });

  if (explicit) return exists(explicit) ? wrap(explicit) : undefined;
  if (env["X86SIM_BIN"] && exists(env["X86SIM_BIN"])) return wrap(env["X86SIM_BIN"]);
  const onPath = findOnPath("x86sim", deps);
  if (onPath) return wrap(onPath);
  const localBin = join(home(), ".local", "bin", "x86sim");
  if (exists(localBin)) return wrap(localBin);
  return undefined;
}

/** Find the companion `x86sim-aot` binary (or invoke `<AppImage> aot`). */
export function findX86SimAotBinary(
  x86SimBin?: { binary: string; prefixArgs: string[] },
  deps: Pick<LinuxIOSDeps, "env" | "existsSync" | "homedir"> = {},
): { binary: string; prefixArgs: string[] } | undefined {
  if (x86SimBin && /\.AppImage$/i.test(x86SimBin.binary)) {
    return { binary: x86SimBin.binary, prefixArgs: ["aot"] };
  }
  const onPath = findOnPath("x86sim-aot", deps);
  if (onPath) return { binary: onPath, prefixArgs: [] };
  const home = deps.homedir ?? homedir;
  const exists = deps.existsSync ?? existsSync;
  const localBin = join(home(), ".local", "bin", "x86sim-aot");
  if (exists(localBin)) return { binary: localBin, prefixArgs: [] };
  return undefined;
}

/**
 * Resolve the effective iOS execution engine.
 * - Explicit `"wda"`, `"agent-sim"`, or `"x86sim"` is respected verbatim.
 * - `"auto"` (or omitted): macOS -> `"wda"`; Linux -> `"agent-sim"` if installed,
 *   else `"x86sim"` if installed, else `"wda"`.
 */
export function resolveIOSEngine(
  config: ProvConfig,
  deps: Pick<LinuxIOSDeps, "platform" | "env" | "existsSync" | "homedir"> & {
    hostOs?: HostOS;
  } = {},
): Exclude<IOSExecutionEngine, "auto"> {
  const requested = config.execution?.ios?.engine;
  if (requested === "wda" || requested === "agent-sim" || requested === "x86sim") {
    return requested;
  }

  const hostOs: HostOS =
    deps.hostOs ??
    ((deps.platform ?? process.platform) === "linux"
      ? "linux"
      : (deps.platform ?? process.platform) === "win32"
        ? "win32"
        : "darwin");

  if (hostOs !== "linux") {
    return "wda";
  }

  const explicitBin = config.execution?.ios?.linuxSimulator?.binaryPath;
  if (explicitBin) {
    if (/agent-sim/i.test(explicitBin)) return "agent-sim";
    if (/x86sim/i.test(explicitBin)) return "x86sim";
  }

  if (findAgentSimBinary(undefined, deps)) return "agent-sim";
  if (findX86SimBinary(undefined, deps)) return "x86sim";
  return "wda";
}

/**
 * Parse an x86Sim / agent-sim `sim.env` file into screen point dimensions and scale factor.
 * Mirrors `Screen::of` in `agent-sim/crates/agent-sim/src/phone.rs`.
 */
export function parseSimEnv(content: string): LinuxIOSSimEnv {
  const map = new Map<string, string>();
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line
      .slice(eq + 1)
      .trim()
      .replaceAll(/^["']|["']$/g, "");
    map.set(key, val);
  }

  const rawScale = Number.parseFloat(map.get("SIMULATOR_MAINSCREEN_SCALE") ?? "");
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : DEFAULT_IOS_SCALE;

  const rawWidthPx = Number.parseFloat(map.get("SIMULATOR_MAINSCREEN_WIDTH") ?? "");
  const rawHeightPx = Number.parseFloat(map.get("SIMULATOR_MAINSCREEN_HEIGHT") ?? "");

  const screenWidth =
    Number.isFinite(rawWidthPx) && rawWidthPx > 0
      ? Math.round(rawWidthPx / scale)
      : DEFAULT_IOS_WIDTH_PT;
  const screenHeight =
    Number.isFinite(rawHeightPx) && rawHeightPx > 0
      ? Math.round(rawHeightPx / scale)
      : DEFAULT_IOS_HEIGHT_PT;

  return {
    deviceName: map.get("SIMULATOR_DEVICE_NAME"),
    screenWidth,
    screenHeight,
    scale,
    runtimeVersion:
      map.get("SIMULATOR_RUNTIME_VERSION") ?? map.get("SIMULATOR_RUNTIME_BUILD_VERSION"),
  };
}

/** Read `sim.env` for a named x86Sim / agent-sim device if present on disk. */
export function readLinuxIOSSimEnv(
  deviceName: string,
  dataDir?: string,
  deps: Pick<LinuxIOSDeps, "env" | "homedir" | "existsSync" | "readFileSync"> = {},
): LinuxIOSSimEnv {
  const exists = deps.existsSync ?? existsSync;
  const read = deps.readFileSync ?? ((p: string, enc: "utf-8") => readFileSync(p, enc));
  const root = resolveX86SimDataDir(dataDir, deps);

  const candidates = [
    deviceName.includes("/") ? join(deviceName, "sim.env") : "",
    deviceName === "default" || deviceName === ""
      ? join(root, "var", "device-a64", "sim.env")
      : join(root, "var", `device-a64-${deviceName}`, "sim.env"),
  ].filter(Boolean);

  for (const file of candidates) {
    if (exists(file)) {
      try {
        return parseSimEnv(read(file, "utf-8"));
      } catch {
        // fall through to defaults
      }
    }
  }

  return {
    screenWidth: DEFAULT_IOS_WIDTH_PT,
    screenHeight: DEFAULT_IOS_HEIGHT_PT,
    scale: DEFAULT_IOS_SCALE,
  };
}

/** Parse `agent-sim status` or `x86sim-aot sim status` text output into a map of name -> state. */
export function parseLinuxIOSStatusOutput(output: string): Map<string, "Booted" | "Shutdown"> {
  const states = new Map<string, "Booted" | "Shutdown">();
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^device\b|^name\b|^---/i.test(line)) continue;
    const parts = line.split(/\s+/);
    const name = parts[0];
    if (!name) continue;
    const lower = line.toLowerCase();
    if (/\b(running|booted|ready|home|up)\b/.test(lower)) {
      states.set(name, "Booted");
    } else if (/\b(off|stopped|shutdown|down|crashed)\b/.test(lower)) {
      states.set(name, "Shutdown");
    }
  }
  return states;
}

/** Discover Linux iOS Simulator devices configured under `$X86SIM_DATA/var/device-a64*`. */
export function listLinuxIOSDevices(
  opts: { dataDir?: string; backend?: LinuxIOSBackend } = {},
  deps: LinuxIOSDeps = {},
): LinuxIOSDevice[] {
  const platform = deps.platform ?? process.platform;
  if (platform !== "linux") return [];

  const exists = deps.existsSync ?? existsSync;
  const readdir = deps.readdirSync ?? ((p: string) => readdirSync(p));
  const read = deps.readFileSync ?? ((p: string, enc: "utf-8") => readFileSync(p, enc));
  const exec = deps.execFileSync ?? defaultExec;

  const agentSimBin = findAgentSimBinary(undefined, deps);
  const x86SimBin = findX86SimBinary(undefined, deps);
  const preferredBackend: LinuxIOSBackend | undefined =
    opts.backend ?? (agentSimBin ? "agent-sim" : x86SimBin ? "x86sim" : undefined);
  if (!preferredBackend) return [];

  const dataDir = resolveX86SimDataDir(opts.dataDir, deps);
  const env = opts.dataDir
    ? { ...(deps.env ?? process.env), X86SIM_DATA: dataDir }
    : (deps.env ?? process.env);

  // Best-effort live state probe from `agent-sim status` or `x86sim-aot sim status`
  let liveStates = new Map<string, "Booted" | "Shutdown">();
  try {
    if (preferredBackend === "agent-sim" && agentSimBin) {
      liveStates = parseLinuxIOSStatusOutput(
        exec(agentSimBin, ["status"], { timeout: 5_000, env }),
      );
    } else {
      const aot = findX86SimAotBinary(x86SimBin, deps);
      if (aot) {
        liveStates = parseLinuxIOSStatusOutput(
          exec(aot.binary, [...aot.prefixArgs, "sim", "status"], { timeout: 5_000, env }),
        );
      }
    }
  } catch {
    // status probe is best-effort
  }

  const devices: LinuxIOSDevice[] = [];
  const seen = new Set<string>();
  const varDir = join(dataDir, "var");

  if (exists(varDir)) {
    try {
      for (const entry of readdir(varDir)) {
        if (entry !== "device-a64" && !entry.startsWith("device-a64-")) continue;
        const dir = join(varDir, entry);
        const simEnvPath = join(dir, "sim.env");
        if (!exists(simEnvPath)) continue;

        const id = entry === "device-a64" ? "default" : entry.slice("device-a64-".length);
        const parsed = parseSimEnv(read(simEnvPath, "utf-8"));
        const state = liveStates.get(id) ?? liveStates.get(entry) ?? "Shutdown";
        seen.add(id);

        devices.push({
          id,
          name: parsed.deviceName ? `${parsed.deviceName} [${id}]` : `${preferredBackend}:${id}`,
          backend: preferredBackend,
          state,
          runtime: parsed.runtimeVersion ? `iOS ${parsed.runtimeVersion} (Linux)` : "iOS (x86Sim)",
          screenWidth: parsed.screenWidth,
          screenHeight: parsed.screenHeight,
          scale: parsed.scale,
          dir,
        });
      }
    } catch {
      // ignore unreadable varDir
    }
  }

  // Include any live devices reported by `status` that weren't in varDir (e.g. custom path)
  for (const [id, state] of liveStates.entries()) {
    if (seen.has(id)) continue;
    devices.push({
      id,
      name: `${preferredBackend}:${id}`,
      backend: preferredBackend,
      state,
      runtime: "iOS (x86Sim)",
      screenWidth: DEFAULT_IOS_WIDTH_PT,
      screenHeight: DEFAULT_IOS_HEIGHT_PT,
      scale: DEFAULT_IOS_SCALE,
    });
  }

  // Prefer Booted devices first for faster pickup
  devices.sort((a, b) => (a.state === "Booted" ? 0 : 1) - (b.state === "Booted" ? 0 : 1));
  return devices;
}

/** Check Linux host readiness for iOS E2E via `agent-sim` / `x86sim` (used by `spana doctor`). */
export function probeLinuxIOSSupport(
  cfg: LinuxIOSSimulatorConfig = {},
  deps: LinuxIOSDeps = {},
): LinuxIOSProbeResult {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const exists = deps.existsSync ?? existsSync;
  const dataDir = resolveX86SimDataDir(cfg.dataDir, deps);
  const isLinux = platform === "linux";

  if (!isLinux) {
    return {
      supported: false,
      isLinux: false,
      arch,
      dataDir,
      hasRuntimeData: false,
      devices: [],
      reason: "Linux iOS Simulator (x86Sim / agent-sim) runs only on x86-64 Linux",
      fix: 'Use `execution.ios.engine: "wda"` on macOS.',
    };
  }

  if (arch !== "x64") {
    return {
      supported: false,
      isLinux: true,
      arch,
      dataDir,
      hasRuntimeData: false,
      devices: [],
      reason: `x86Sim / agent-sim requires x86-64 Linux (found ${arch})`,
      fix: "Run iOS CI jobs on an x86-64 Linux runner (`ubuntu-24.04`) or use Appium cloud.",
    };
  }

  const explicitAgentSim =
    cfg.binaryPath && /agent-sim/i.test(cfg.binaryPath) ? cfg.binaryPath : undefined;
  const explicitX86Sim =
    cfg.binaryPath && !/agent-sim/i.test(cfg.binaryPath) ? cfg.binaryPath : undefined;

  const agentSimBinary = findAgentSimBinary(explicitAgentSim, deps);
  const x86SimResolved = findX86SimBinary(explicitX86Sim, deps);
  const x86SimBinary = x86SimResolved?.binary;
  const preferredBackend: LinuxIOSBackend | undefined = agentSimBinary
    ? "agent-sim"
    : x86SimBinary
      ? "x86sim"
      : undefined;

  const hasRuntimeData = exists(join(dataDir, "var")) || exists(join(dataDir, "runtimes"));
  const devices = preferredBackend
    ? listLinuxIOSDevices({ dataDir: cfg.dataDir, backend: preferredBackend }, deps)
    : [];

  if (!preferredBackend) {
    return {
      supported: false,
      isLinux: true,
      arch,
      dataDir,
      hasRuntimeData,
      devices: [],
      reason: "Neither `agent-sim` nor `x86sim` was found on PATH",
      fix: "Install `agent-sim` (https://github.com/Developing-Gamer/agent-sim) or `x86Sim` (https://github.com/x86sim/x86sim) for Linux iOS E2E, or use `--driver appium` with a cloud farm.",
    };
  }

  return {
    supported: true,
    isLinux: true,
    arch,
    agentSimBinary,
    x86SimBinary,
    preferredBackend,
    dataDir,
    hasRuntimeData,
    devices,
  };
}

/**
 * Acquire a ready Linux iOS Simulator phone (either by leasing from a warm pool or
 * booting/attaching to a named device), optionally installing `appPath`.
 */
export async function acquireLinuxIOSDevice(
  backend: LinuxIOSBackend,
  opts: {
    config?: LinuxIOSSimulatorConfig;
    appPath?: string;
    deps?: LinuxIOSDeps;
  } = {},
): Promise<LinuxIOSDeviceLease> {
  const cfg = opts.config ?? {};
  const deps = opts.deps ?? {};
  const exec = deps.execFileSync ?? defaultExec;
  const dataDir = resolveX86SimDataDir(cfg.dataDir, deps);
  const baseEnv = deps.env ?? process.env;
  const env: NodeJS.ProcessEnv = cfg.dataDir ? { ...baseEnv, X86SIM_DATA: dataDir } : baseEnv;
  const timeout = cfg.commandTimeout ?? 120_000;

  let binary: string;
  let prefixArgs: string[] = [];

  if (backend === "agent-sim") {
    const found = findAgentSimBinary(cfg.binaryPath, deps);
    if (!found) {
      throw new Error(
        'iOS engine "agent-sim": `agent-sim` binary not found. Install agent-sim or set `execution.ios.linuxSimulator.binaryPath`.',
      );
    }
    binary = found;
  } else {
    const found = findX86SimBinary(cfg.binaryPath, deps);
    if (!found) {
      throw new Error(
        'iOS engine "x86sim": `x86sim` binary not found. Install x86Sim or set `execution.ios.linuxSimulator.binaryPath`.',
      );
    }
    binary = found.binary;
    prefixArgs = found.prefixArgs;
  }

  let deviceName = cfg.deviceName;
  let fromPool = false;
  const resolvedPoolName = cfg.poolName ?? baseEnv["X86SIM_POOL"];

  // 1. Try pool lease first when no explicit deviceName was requested and usePool !== false
  if (!deviceName && cfg.usePool !== false) {
    try {
      if (backend === "agent-sim") {
        const leased = exec(binary, ["pool", "take"], { timeout: 30_000, env }).trim();
        if (leased) {
          deviceName = leased.split(/\s+/)[0]!;
          fromPool = true;
        }
      } else {
        const poolArgs = [...prefixArgs, "pool", "take"];
        if (resolvedPoolName) poolArgs.push("--pool", resolvedPoolName);
        poolArgs.push("--ttl", String(cfg.poolTtlSeconds ?? 1800));
        const leased = exec(binary, poolArgs, { timeout: 30_000, env }).trim();
        if (leased) {
          deviceName = leased.split(/\s+/)[0]!;
          fromPool = true;
        }
      }
    } catch {
      // No active pool — fall through to single-device discovery / boot
      if (cfg.usePool === true) {
        throw new Error(
          `Failed to acquire a phone from ${backend} pool. Boot a pool first (e.g. \`${backend} pool up 2\`) or set \`usePool: false\`.`,
        );
      }
    }
  }

  // 2. Discover or default device name when not leased from pool
  if (!deviceName) {
    const discovered = listLinuxIOSDevices({ dataDir: cfg.dataDir, backend }, deps);
    if (discovered.length > 0) {
      deviceName = discovered[0]!.id;
    } else {
      deviceName = backend === "agent-sim" ? (baseEnv["AGENT_SIM_DEVICE"] ?? "p") : "default";
    }
  }

  // 3. Auto-boot if not leased from a warm pool and autoBoot !== false
  if (!fromPool && cfg.autoBoot !== false) {
    if (backend === "agent-sim") {
      const upArgs = ["--device", deviceName, "up"];
      if (cfg.snapshot) upArgs.push("--snapshot", cfg.snapshot);
      exec(binary, upArgs, { timeout: Math.max(timeout, 120_000), env });
    } else {
      const aot = findX86SimAotBinary({ binary, prefixArgs }, deps);
      if (aot) {
        const deviceFlag = deviceName !== "default" ? ["--device", deviceName] : [];
        exec(aot.binary, [...aot.prefixArgs, ...deviceFlag, "sim", "start"], {
          timeout: 30_000,
          env,
        });
      }
      const waitArgs = [
        ...prefixArgs,
        ...(deviceName !== "default" ? ["--phone", deviceName] : []),
        "wait",
        "home",
        "300",
      ];
      exec(binary, waitArgs, { timeout: Math.max(timeout, 300_000), env });
    }
  }

  // 4. Install app (.app, .ipa, .xcarchive, .tar.gz, .zip) if configured
  if (opts.appPath) {
    if (backend === "agent-sim") {
      exec(binary, ["--device", deviceName, "install", opts.appPath], { timeout, env });
    } else {
      const installArgs = [
        ...prefixArgs,
        ...(deviceName !== "default" ? ["--phone", deviceName] : []),
        "install",
        opts.appPath,
      ];
      exec(binary, installArgs, { timeout, env });
    }
  }

  const simEnv = readLinuxIOSSimEnv(deviceName, cfg.dataDir, deps);

  let released = false;
  const releaseSync = () => {
    if (released || !fromPool) return;
    released = true;
    try {
      if (backend === "agent-sim") {
        exec(binary, ["pool", "release", deviceName!], { timeout: 15_000, env });
      } else {
        const releaseArgs = [...prefixArgs, "pool", "release", deviceName!];
        if (resolvedPoolName) releaseArgs.push("--pool", resolvedPoolName);
        exec(binary, releaseArgs, { timeout: 15_000, env });
      }
    } catch {
      /* best-effort release */
    }
  };

  if (fromPool) {
    process.once("exit", releaseSync);
  }

  const release = async () => {
    if (fromPool) {
      process.removeListener("exit", releaseSync);
      releaseSync();
    }
  };

  return {
    backend,
    binary,
    prefixArgs,
    deviceName,
    screenWidth: simEnv.screenWidth,
    screenHeight: simEnv.screenHeight,
    scale: simEnv.scale,
    runtimeVersion: simEnv.runtimeVersion ?? "27",
    fromPool,
    dataDir: cfg.dataDir,
    release,
  };
}
