import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Option, Schema } from "effect";
import { ftlcInstallDir } from "./ftlc-installer.js";
import { isRecord } from "./type-guards.js";

const CacheCheckResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  allHit: Schema.optional(Schema.Boolean),
  hits: Schema.optional(Schema.Finite),
  misses: Schema.optional(Schema.Finite),
  total: Schema.optional(Schema.Finite),
  uniqueFiles: Schema.optional(Schema.Finite),
  elapsedMs: Schema.optional(Schema.Finite),
  hitIndices: Schema.optional(Schema.Array(Schema.Finite)),
  missIndices: Schema.optional(Schema.Array(Schema.Finite)),
  keys: Schema.optional(Schema.Array(Schema.String)),
});
export type FtlcCacheCheckResult = typeof CacheCheckResultSchema.Type;

const CdpBatchFlowOutcomeSchema = Schema.Struct({
  id: Schema.Finite,
  ok: Schema.Boolean,
  durationMs: Schema.Finite,
  steps: Schema.Finite,
  error: Schema.String,
});
export type FtlcCdpBatchFlowOutcome = typeof CdpBatchFlowOutcomeSchema.Type;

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
  results: Schema.optional(Schema.Array(CdpBatchFlowOutcomeSchema)),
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
  includeKeys?: boolean;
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
  browserBin?: string;
  browserArgs?: string[];
  cdpUrls?: string[];
  cdpUrl?: string;
  browsers?: number;
  workers?: number;
  bail?: number;
  contextIsolation?: "hydrated" | "hot-cache" | "fresh";
  hydratedResetScript?: string;
  readyExpression?: string;
  readyTimeoutMs?: number;
  addNoStartupWindow?: boolean;
  runtimeScript: string;
  flows: Array<{
    id: number;
    url?: string;
    evalExpr: string;
    stepCount: number;
  }>;
}

function nonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function nonNegativeNumber(value: number): boolean {
  return value >= 0;
}

function validOptional(value: number | undefined, valid: (value: number) => boolean): boolean {
  return value === undefined || valid(value);
}

function validCacheCheckResult(result: FtlcCacheCheckResult): boolean {
  return (
    validOptional(result.hits, nonNegativeInteger) &&
    validOptional(result.misses, nonNegativeInteger) &&
    validOptional(result.total, nonNegativeInteger) &&
    validOptional(result.uniqueFiles, nonNegativeInteger) &&
    validOptional(result.elapsedMs, nonNegativeNumber) &&
    (result.hitIndices?.every(nonNegativeInteger) ?? true) &&
    (result.missIndices?.every(nonNegativeInteger) ?? true)
  );
}

function validCdpBatchResult(result: FtlcCdpBatchResult): boolean {
  if (!result.results) return false;
  const counts = [
    result.passed,
    result.failed,
    result.totalFlows,
    result.totalSteps,
    result.browsers,
    result.workers,
  ];
  const timings = [
    result.launchMs,
    result.runMs,
    result.wallMs,
    result.flowsPerSec,
    result.statesPerSec,
    result.p50FlowMs,
    result.p95FlowMs,
    result.maxFlowMs,
  ];
  return (
    counts.every((value) => validOptional(value, nonNegativeInteger)) &&
    timings.every((value) => validOptional(value, nonNegativeNumber)) &&
    result.results.every(
      (outcome) =>
        nonNegativeInteger(outcome.id) &&
        nonNegativeNumber(outcome.durationMs) &&
        nonNegativeInteger(outcome.steps),
    )
  );
}

const CacheCheckJson = Schema.fromJsonString(CacheCheckResultSchema);
const CdpBatchJson = Schema.fromJsonString(CdpBatchResultSchema);

/**
 * Locate the optional static `spana-ftlc` binary (compiled with FTLC C++23).
 * Checks explicit `overridePath`, `SPANA_FTLC_BIN`, repo-local `packages/spana-ftlc/build/spana-ftlc`,
 * `spana install ftlc` cache directory, then `PATH`.
 */
export function findFtlcBinary(overridePath?: string): string | undefined {
  if (overridePath && existsSync(overridePath)) return overridePath;
  const envBin = process.env["SPANA_FTLC_BIN"];
  if (envBin && existsSync(envBin)) return envBin;
  const exe = process.platform === "win32" ? "spana-ftlc.exe" : "spana-ftlc";
  const here = dirname(fileURLToPath(import.meta.url));
  const localCandidates = [
    resolve(here, `../../spana-ftlc/build/${exe}`),
    resolve(here, `../../../spana-ftlc/build/${exe}`),
    resolve(here, `../../../../packages/spana-ftlc/build/${exe}`),
    join(ftlcInstallDir(), exe),
  ];
  for (const candidate of localCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const candidate = dir && join(dir, exe);
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Verify a suite's content-addressed flow result cache using the static `spana-ftlc`
 * binary over stdin (zero temp files, parallel SHA-256 across all CPU cores).
 * Returns `null` when the binary is unavailable or output fails schema validation.
 */
export function checkResultCacheWithFtlc(
  manifest: FtlcCacheManifest,
  bin = findFtlcBinary(),
): FtlcCacheCheckResult | null {
  if (!bin) return null;
  try {
    const res = spawnSync(bin, ["cache-check", "-"], {
      input: JSON.stringify(manifest),
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const decoded = Schema.decodeOption(CacheCheckJson)(res.stdout.trim());
    return Option.isSome(decoded) && decoded.value.ok && validCacheCheckResult(decoded.value)
      ? decoded.value
      : null;
  } catch (err) {
    if (isRecord(err)) return null;
    return null;
  }
}

/**
 * Execute a compiled `flow.batch()` / `flowMatrix.batch()` CDP plan using the static C++23
 * `spana-ftlc` runner over stdin (zero temp files). Drives worker threads over raw POSIX
 * RFC 6455 WebSockets (`TCP_NODELAY`), bypassing JS/V8/Bun event-loop overhead.
 * Returns `null` when `spana-ftlc` is unavailable.
 */
export async function runCdpBatchWithFtlc(
  plan: FtlcCdpBatchPlan,
  bin = findFtlcBinary(),
): Promise<FtlcCdpBatchResult | null> {
  if (!bin) return null;
  try {
    const payload = JSON.stringify(plan);
    const res = await new Promise<{ status: number | null; stdout: string }>((done, reject) => {
      const child = spawn(bin, ["cdp-batch", "-"], { stdio: ["pipe", "pipe", "ignore"] });
      const stdoutChunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });
      child.stdin.on("error", () => {
        // Child may exit early on invalid plan or signal.
      });
      child.once("error", reject);
      child.once("close", (status) =>
        done({ status, stdout: Buffer.concat(stdoutChunks).toString("utf8") }),
      );
      child.stdin.end(payload, "utf8");
    });
    if (!res.stdout.trim()) return null;
    const decoded = Schema.decodeOption(CdpBatchJson)(res.stdout.trim());
    return Option.isSome(decoded) && validCdpBatchResult(decoded.value) ? decoded.value : null;
  } catch {
    return null;
  }
}
