import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Option, Schema } from "effect";
import { isRecord } from "./type-guards.js";

const CacheCheckResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  allHit: Schema.optional(Schema.Boolean),
  hits: Schema.optional(Schema.Finite),
  misses: Schema.optional(Schema.Finite),
  total: Schema.optional(Schema.Finite),
  uniqueFiles: Schema.optional(Schema.Finite),
  elapsedMs: Schema.optional(Schema.Finite),
});
export type FtlcCacheCheckResult = typeof CacheCheckResultSchema.Type;

const CdpBatchResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  passed: Schema.optional(Schema.Finite),
  failed: Schema.optional(Schema.Finite),
  totalFlows: Schema.optional(Schema.Finite),
  totalSteps: Schema.optional(Schema.Finite),
  browsers: Schema.optional(Schema.Finite),
  workers: Schema.optional(Schema.Finite),
  launchMs: Schema.optional(Schema.Finite),
  runMs: Schema.optional(Schema.Finite),
  wallMs: Schema.optional(Schema.Finite),
  flowsPerSec: Schema.optional(Schema.Finite),
  statesPerSec: Schema.optional(Schema.Finite),
  p50FlowMs: Schema.optional(Schema.Finite),
  p95FlowMs: Schema.optional(Schema.Finite),
  maxFlowMs: Schema.optional(Schema.Finite),
  firstError: Schema.optional(Schema.String),
});
export type FtlcCdpBatchResult = typeof CdpBatchResultSchema.Type;

export interface FtlcCacheManifest {
  cacheDir: string;
  configDigest: string;
  lockfileDigest: string;
  spanaVersion: string;
  engine?: string;
  browser?: string;
  project?: string;
  seedKey?: string;
  maxAgeMs?: number;
  sharedWatchFiles?: string[];
  flows: Array<{
    name: string;
    platform: string;
    file: string;
    watchFiles?: string[];
  }>;
}

export interface FtlcCdpBatchPlan {
  url: string;
  browserBin: string;
  browserArgs?: string[];
  browsers?: number;
  workers?: number;
  runtimeScript: string;
  flows: Array<{
    id: number;
    evalExpr: string;
    stepCount: number;
  }>;
}

const CacheCheckJson = Schema.fromJsonString(CacheCheckResultSchema);
const CdpBatchJson = Schema.fromJsonString(CdpBatchResultSchema);

/**
 * Locate the optional static `spana-ftlc` binary (compiled with FTLC C++23).
 * Checks `SPANA_FTLC_BIN`, repo-local `packages/spana-ftlc/build/spana-ftlc`, then `PATH`.
 */
export function findFtlcBinary(): string | undefined {
  const envBin = process.env["SPANA_FTLC_BIN"];
  if (envBin && existsSync(envBin)) return envBin;
  const here = dirname(fileURLToPath(import.meta.url));
  const localCandidates = [
    resolve(here, "../../../spana-ftlc/build/spana-ftlc"),
    resolve(here, "../../../../packages/spana-ftlc/build/spana-ftlc"),
  ];
  for (const candidate of localCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  const exe = process.platform === "win32" ? "spana-ftlc.exe" : "spana-ftlc";
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const candidate = dir && join(dir, exe);
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Verify a suite's content-addressed flow result cache using the optional static `spana-ftlc`
 * binary (parallel SHA-256 across all CPU cores, ~2–3 ms cold process for 800 flows).
 * Returns `null` when the binary is unavailable or output fails schema validation.
 */
export function checkResultCacheWithFtlc(
  manifest: FtlcCacheManifest,
  bin = findFtlcBinary(),
): FtlcCacheCheckResult | null {
  if (!bin) return null;
  const dir = mkdtempSync(join(tmpdir(), "spana-ftlc-cache-"));
  const manifestPath = join(dir, "manifest.json");
  try {
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
    const res = spawnSync(bin, ["cache-check", manifestPath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const decoded = Schema.decodeOption(CacheCheckJson)(res.stdout.trim());
    return Option.isSome(decoded) && decoded.value.ok ? decoded.value : null;
  } catch (err) {
    if (isRecord(err)) return null;
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Execute a compiled `app.batch()` CDP plan using the optional static C++23 `spana-ftlc` runner.
 * Spawns `browsers` headless browser instances and drives `workers` threads over raw POSIX
 * RFC 6455 WebSockets (`TCP_NODELAY`), bypassing JS/V8/Bun event-loop overhead.
 * Returns `null` when `spana-ftlc` is unavailable.
 */
export async function runCdpBatchWithFtlc(
  plan: FtlcCdpBatchPlan,
  bin = findFtlcBinary(),
): Promise<FtlcCdpBatchResult | null> {
  if (!bin) return null;
  const dir = mkdtempSync(join(tmpdir(), "spana-ftlc-plan-"));
  const planPath = join(dir, "plan.json");
  try {
    writeFileSync(planPath, JSON.stringify(plan), "utf8");
    const res = await new Promise<{ status: number | null; stdout: string }>((done, reject) => {
      const child = spawn(bin, ["cdp-batch", planPath], { stdio: ["ignore", "pipe", "ignore"] });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.once("error", reject);
      child.once("close", (status) => done({ status, stdout }));
    });
    if (!res.stdout.trim()) return null;
    const decoded = Schema.decodeOption(CdpBatchJson)(res.stdout.trim());
    return Option.isSome(decoded) ? decoded.value : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
