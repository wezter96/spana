import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ifDefined } from "../core/compact.js";

export interface HdcCommandOptions {
  readonly encoding?: "utf8";
  readonly timeout: number;
  readonly maxBuffer?: number;
  readonly stdio?: "inherit" | "ignore";
}

type HdcCommand = (file: string, args: string[], options: HdcCommandOptions) => string;

type HdcExecFile = (file: string, args: readonly string[], options: HdcCommandOptions) => unknown;

export interface HdcCommandDeps {
  readonly hdcPath?: string;
  readonly command?: HdcCommand;
  readonly execFile?: HdcExecFile;
}

const defaultHdcExecFile: HdcExecFile = (file, args, options) =>
  execFileSync(file, [...args], options);

export interface HdcSpawnResult {
  readonly error?: unknown;
  readonly status: number | null;
  readonly stdout?: string;
}

type HdcSpawn = (
  file: string,
  args: readonly string[],
  options: {
    readonly encoding?: "utf8";
    readonly stdio?: "ignore";
    readonly timeout: number;
  },
) => HdcSpawnResult;

export interface HdcDiscoveryDeps {
  readonly env?: Record<string, string | undefined>;
  readonly spawn?: HdcSpawn;
}

const defaultHdcSpawn: HdcSpawn = (file, args, options) => {
  const result = spawnSync(file, [...args], options);
  return {
    error: result.error,
    status: result.status,
    ...(typeof result.stdout === "string" ? { stdout: result.stdout } : {}),
  };
};

const defaultHdcCommand = (
  file: string,
  args: string[],
  options: HdcCommandOptions,
  deps?: HdcCommandDeps,
): string => {
  const execFile = deps?.execFile ?? defaultHdcExecFile;
  if (options.stdio) {
    execFile(file, args, { stdio: options.stdio, timeout: options.timeout });
    return "";
  }
  const output = execFile(file, args, {
    encoding: "utf8",
    timeout: options.timeout,
    ...ifDefined(options.maxBuffer, (maxBuffer) => ({ maxBuffer })),
  });
  return typeof output === "string" ? output : "";
};

function runHdcCommand(
  hdc: string,
  args: string[],
  options: HdcCommandOptions,
  deps?: HdcCommandDeps,
): string {
  if (deps?.command) return deps.command(hdc, args, options);
  return defaultHdcCommand(hdc, args, options, deps);
}

function isHdcPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65_535;
}

function validateHdcPort(name: string, value: number): void {
  if (!isHdcPort(value)) {
    throw new Error(
      `${name} must be an integer TCP port between 1 and 65535 (got ${String(value)})`,
    );
  }
}

interface HdcPathCache {
  value: string | null | undefined;
}
const hdcPathCache: HdcPathCache = { value: undefined };

function envHdcPath(
  env: Record<string, string | undefined>,
  envKey: string,
  suffix: string,
): string {
  const base = env[envKey];
  return base ? `${base}${suffix}` : "";
}

function buildHdcCandidates(env: Record<string, string | undefined>): string[] {
  return [
    env["SPANA_HDC_PATH"] ?? "",
    "hdc",
    envHdcPath(env, "DEVECO_SDK_HOME", "/default/openharmony/toolchains/hdc"),
    envHdcPath(env, "OHOS_SDK_HOME", "/toolchains/hdc"),
    envHdcPath(env, "HARMONY_HOME", "/toolchains/hdc"),
    envHdcPath(env, "HOME", "/Library/OpenHarmony/Sdk/toolchains/hdc"),
    "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc",
  ].filter(Boolean);
}

function probeHdcBinary(candidate: string, spawn: HdcSpawn): boolean {
  const result = spawn(candidate, ["-v"], { stdio: "ignore", timeout: 3000 });
  return !result.error && result.status === 0;
}

/** Find the HarmonyOS `hdc` CLI binary (memoized per process for ambient discovery). */
export function findHDC(deps?: HdcDiscoveryDeps): string | null {
  if (!deps && hdcPathCache.value !== undefined) return hdcPathCache.value;

  const env = deps?.env ?? process.env;
  const spawn = deps?.spawn ?? defaultHdcSpawn;
  for (const candidate of buildHdcCandidates(env)) {
    if (probeHdcBinary(candidate, spawn)) {
      if (!deps) hdcPathCache.value = candidate;
      return candidate;
    }
  }
  if (!deps) hdcPathCache.value = null;
  return null;
}

/** Parse `hdc list targets` output into target IDs (e.g. `127.0.0.1:5555` or phone serial). */
export function parseHdcTargets(output: string): string[] {
  const targets: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === "[Empty]" || line.startsWith("[Fail]")) continue;
    targets.push(line);
  }
  return targets;
}

/** List connected HarmonyOS emulators and phones via `hdc list targets`. */
export function listHarmonyTargets(deps?: HdcDiscoveryDeps): string[] {
  const hdc = findHDC(deps);
  if (!hdc) return [];
  const result = (deps?.spawn ?? defaultHdcSpawn)(hdc, ["list", "targets"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error || result.status !== 0 || !result.stdout) return [];
  return parseHdcTargets(result.stdout);
}

/** Return the first available HarmonyOS target, or `null` if none is connected. */
export function firstHarmonyTarget(deps?: HdcDiscoveryDeps): string | null {
  return listHarmonyTargets(deps)[0] ?? null;
}

function requireHdc(deps?: HdcCommandDeps): string {
  if (deps?.hdcPath) return deps.hdcPath;
  const hdc = findHDC();
  if (!hdc) {
    throw new Error(
      "HarmonyOS `hdc` CLI not found. Install DevEco Studio / Command Line Tools and ensure `hdc` is on PATH (or set `SPANA_HDC_PATH`).",
    );
  }
  return hdc;
}

/** Execute a shell command on a HarmonyOS target (`hdc -t <target> shell <cmd>`). */
function hdcShell(
  target: string,
  command: string,
  timeoutMs = 15_000,
  deps?: HdcCommandDeps,
): string {
  const hdc = requireHdc(deps);
  return runHdcCommand(
    hdc,
    ["-t", target, "shell", command],
    { encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
    deps,
  );
}

/** Install a signed `.hap` package on a HarmonyOS target (`hdc file send` + `bm install -p`). */
export function hdcInstall(target: string, hapPath: string, deps?: HdcCommandDeps): void {
  const hdc = requireHdc(deps);
  const remoteHap = `/data/local/tmp/spana_app_${randomUUID()}.hap`;
  try {
    runHdcCommand(
      hdc,
      ["-t", target, "file", "send", hapPath, remoteHap],
      { stdio: "inherit", timeout: 60_000 },
      deps,
    );
    hdcShell(target, `bm install -p ${remoteHap}`, 120_000, deps);
  } finally {
    try {
      hdcShell(target, `rm -f ${remoteHap}`, 5000, deps);
    } catch {
      // Best-effort cleanup
    }
  }
}

function hdcPortOperation(
  target: string,
  hostPort: number,
  devicePort: number,
  operation: "fport" | "rport",
  remove: boolean,
  deps?: HdcCommandDeps,
): void {
  if (remove) {
    if (!isHdcPort(hostPort) || !isHdcPort(devicePort)) return;
  } else {
    validateHdcPort("hostPort", hostPort);
    validateHdcPort("devicePort", devicePort);
  }
  const hdc = deps?.hdcPath ?? (remove ? findHDC() : requireHdc(deps));
  if (!hdc) return;
  const firstPort = operation === "fport" ? hostPort : devicePort;
  const secondPort = operation === "fport" ? devicePort : hostPort;
  const args = [
    "-t",
    target,
    operation,
    ...(remove ? ["rm"] : []),
    `tcp:${firstPort}`,
    `tcp:${secondPort}`,
  ];
  const options: HdcCommandOptions = { stdio: "ignore", timeout: 5000 };
  if (!remove) {
    runHdcCommand(hdc, args, options, deps);
    return;
  }
  try {
    runHdcCommand(hdc, args, options, deps);
  } catch {
    // Already removed
  }
}

/** Forward a host TCP port to a device TCP port (`hdc -t <target> fport tcp:<host> tcp:<device>`). */
export function hdcFport(
  target: string,
  hostPort: number,
  devicePort: number,
  deps?: HdcCommandDeps,
): void {
  hdcPortOperation(target, hostPort, devicePort, "fport", false, deps);
}

/** Remove an `hdc fport` TCP forward rule. */
export function hdcFportRemove(
  target: string,
  hostPort: number,
  devicePort: number,
  deps?: HdcCommandDeps,
): void {
  hdcPortOperation(target, hostPort, devicePort, "fport", true, deps);
}

/** Reverse-forward a device loopback port to a host port (`hdc -t <target> rport tcp:<device> tcp:<host>`). */
export function hdcRport(
  target: string,
  devicePort: number,
  hostPort: number,
  deps?: HdcCommandDeps,
): void {
  hdcPortOperation(target, hostPort, devicePort, "rport", false, deps);
}

/** Remove an `hdc rport` reverse-forward rule. */
export function hdcRportRemove(
  target: string,
  devicePort: number,
  hostPort: number,
  deps?: HdcCommandDeps,
): void {
  hdcPortOperation(target, hostPort, devicePort, "rport", true, deps);
}
