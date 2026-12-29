import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { arch, cpus, loadavg, platform, release, totalmem } from "node:os";
import { resolve } from "node:path";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";

export const repoRoot = resolve(import.meta.dir, "../..");

function run(cmd: string, args: string[]): string {
  try {
    const stdio: ["ignore", "pipe", "ignore"] = ["ignore", "pipe", "ignore"];
    return execFileSync(cmd, args, { cwd: repoRoot, encoding: "utf8", stdio }).trim();
  } catch {
    return "unknown";
  }
}

/** The machine, runtimes and source revision behind a recorded run. No host or user names. */
export function captureProvenance() {
  const pkg: unknown = JSON.parse(
    readFileSync(resolve(repoRoot, "packages/spana/package.json"), "utf8"),
  );
  return {
    capturedAt: new Date().toISOString(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    ramBytes: totalmem(),
    os:
      platform() === "darwin"
        ? `macOS ${run("sw_vers", ["-productVersion"])} (darwin ${release()})`
        : `${platform()} ${release()}`,
    arch: arch(),
    bun: Bun.version,
    node: run("node", ["--version"]),
    spana: isRecord(pkg) ? String(pkg["version"]) : "unknown",
    gitSha: run("git", ["rev-parse", "HEAD"]),
    gitDirty: run("git", ["status", "--porcelain"]) !== "",
    loadAverage1m: Math.round((loadavg()[0] ?? 0) * 100) / 100,
  };
}

/** Median; the mean of the middle two for an even count, as in cross-platform-suite/run.mjs. */
export function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? Number.NaN;
  return sorted.length % 2 ? upper : ((sorted[mid - 1] ?? Number.NaN) + upper) / 2;
}
