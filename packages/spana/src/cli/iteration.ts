import { ifDefined } from "../core/compact.js";
import { formatError } from "../errors.js";
import { Option, Schema } from "effect";
import { execFileSync } from "node:child_process";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import type { FlowResult } from "../report/types.js";
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";

const SCHEMA_VERSION = 1;

interface LastRunFlowRecord {
  name: string;
  platform: string;
  passed: boolean;
  durationMs?: number;
  sourcePath?: string;
}

export interface LastRunState {
  schemaVersion: number;
  flowDir: string;
  platforms: string[];
  failedFlowNames: string[];
  failedSourcePaths: string[];
  flows: LastRunFlowRecord[];
}

const LastRunStateEnvelopeJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(SCHEMA_VERSION),
    flowDir: Schema.String,
    platforms: Schema.Array(Schema.String),
    failedFlowNames: Schema.Array(Schema.String),
    failedSourcePaths: Schema.Array(Schema.String),
    flows: Schema.Array(Schema.Json),
  }),
);

const DurationHintsJsonSchema = Schema.fromJsonString(Schema.JsonObject);

export function buildLastRunState(options: {
  flowDir: string;
  platforms: string[];
  results: FlowResult[];
  sourcePathsByFlowName: Map<string, string | undefined>;
}): LastRunState {
  const { flowDir, platforms, results, sourcePathsByFlowName } = options;
  const failedFlowNames: string[] = [];
  const failedSourcePaths: string[] = [];
  const flows: LastRunFlowRecord[] = [];

  for (const result of results) {
    const passed = result.status === "passed";
    const sourcePath = sourcePathsByFlowName.get(result.name);
    flows.push({
      name: result.name,
      platform: result.platform,
      passed,
      durationMs: result.durationMs,
      ...ifDefined(sourcePath, (value) => ({ sourcePath: value })),
    });
    if (result.status === "failed") {
      if (!failedFlowNames.includes(result.name)) failedFlowNames.push(result.name);
      if (sourcePath && !failedSourcePaths.includes(sourcePath)) failedSourcePaths.push(sourcePath);
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    flowDir,
    platforms,
    failedFlowNames,
    failedSourcePaths,
    flows,
  };
}

function parseLastRunFlowRecord(item: Schema.Json): LastRunFlowRecord | null {
  if (!isRecord(item)) return null;
  const name = asOptString(item["name"]);
  const platform = asOptString(item["platform"]);
  const passed = item["passed"];
  if (name === undefined || platform === undefined || typeof passed !== "boolean") return null;
  return {
    name,
    platform,
    passed,
    ...ifDefined(asOptNumber(item["durationMs"]), (defined) => ({ durationMs: defined })),
    ...ifDefined(asOptString(item["sourcePath"]), (defined) => ({ sourcePath: defined })),
  };
}

export async function readLastRunState(filePath: string): Promise<LastRunState | null> {
  const raw = await readFile(filePath, "utf8").catch(() => null);
  if (raw === null) return null;

  const parsed = Schema.decodeOption(LastRunStateEnvelopeJsonSchema)(raw);
  if (Option.isNone(parsed)) return null;

  const flows: LastRunFlowRecord[] = [];
  for (const item of parsed.value.flows) {
    const record = parseLastRunFlowRecord(item);
    if (record !== null) flows.push(record);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    flowDir: parsed.value.flowDir,
    platforms: [...parsed.value.platforms],
    failedFlowNames: [...parsed.value.failedFlowNames],
    failedSourcePaths: [...parsed.value.failedSourcePaths],
    flows,
  };
}

/**
 * Extract per-flow duration hints (max observed ms across platforms) from the
 * previous run's `last-run.json` so `--parallel` schedules the slowest flows first.
 */
export function extractDurationHints(state: LastRunState | null): Record<string, number> {
  const hints = new Map<string, number>();
  if (!state?.flows) return Object.fromEntries(hints);
  for (const entry of state.flows) {
    if (
      typeof entry.durationMs === "number" &&
      Number.isFinite(entry.durationMs) &&
      entry.durationMs > 0
    ) {
      hints.set(entry.name, Math.max(hints.get(entry.name) ?? 0, entry.durationMs));
    }
  }
  return Object.fromEntries(hints);
}

export async function writeLastRunState(filePath: string, state: LastRunState): Promise<void> {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  await writeFile(filePath, JSON.stringify(state, null, 2), "utf8");
}

function mergeFlowArrayDurationHints(
  flows: readonly Schema.Json[],
  out: Map<string, number>,
): void {
  for (const entry of flows) {
    if (!isRecord(entry)) continue;
    const name = asOptString(entry["name"]);
    const durationMs = asOptNumber(entry["durationMs"]);
    if (name !== undefined && durationMs !== undefined && durationMs > 0) {
      out.set(name, Math.max(out.get(name) ?? 0, Math.round(durationMs)));
    }
  }
}

function mergeDurationRecordHints(source: Schema.JsonObject, out: Map<string, number>): void {
  for (const [name, val] of Object.entries(source)) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      out.set(name, Math.max(out.get(name) ?? 0, Math.round(val)));
    }
  }
}

function mergeParsedDurationHints(raw: string, out: Map<string, number>): void {
  const parsed = Schema.decodeOption(DurationHintsJsonSchema)(raw);
  if (Option.isNone(parsed)) return;

  const obj = parsed.value;
  const rawFlows = obj["flows"];
  if (Array.isArray(rawFlows)) {
    mergeFlowArrayDurationHints(rawFlows, out);
    return;
  }

  const rawDurations = obj["durations"];
  const mapSource = isRecord(rawDurations) ? rawDurations : obj;
  mergeDurationRecordHints(mapSource, out);
}

/**
 * Read portable per-flow duration hints from either:
 * - a JSON map `{ [flowName]: durationMs }` (e.g. a committed/cached `spana-timings.json`),
 * - a Spana `last-run.json` file, or
 * - a directory of shard timing JSON files (merged taking max duration per flow).
 */
export async function readDurationHintsFile(filePath: string): Promise<Record<string, number>> {
  const out = new Map<string, number>();
  const info = await stat(filePath).catch(() => null);
  if (info === null) return Object.fromEntries(out);

  if (info.isDirectory()) {
    const entries = (await readdir(filePath).catch(() => []))
      .filter((f) => f.endsWith(".json"))
      .toSorted();
    const rawFiles = await Promise.all(
      entries.map((name) => readFile(join(filePath, name), "utf8").catch(() => null)),
    );
    for (const raw of rawFiles) {
      if (raw !== null) mergeParsedDurationHints(raw, out);
    }
    return Object.fromEntries(out);
  }

  const raw = await readFile(filePath, "utf8").catch(() => null);
  if (raw !== null) mergeParsedDurationHints(raw, out);
  return Object.fromEntries(out);
}

/**
 * Write a portable, deterministic (sorted-key) `{ [flowName]: durationMs }` timings
 * manifest suitable for cross-machine `--shard` balancing in CI.
 * Merges with any existing hints in `filePath` so multi-shard runs accumulate cleanly.
 */
function stringifySortedTimings(entries: ReadonlyArray<readonly [string, number]>): string {
  if (entries.length === 0) return "{}";
  const lines = entries.map(([name, durationMs]) => `  ${JSON.stringify(name)}: ${durationMs}`);
  return `{\n${lines.join(",\n")}\n}`;
}

export async function writeDurationHintsFile(
  filePath: string,
  results: FlowResult[],
  existingHints?: Record<string, number>,
): Promise<Record<string, number>> {
  const baseHints = existingHints ?? (await readDurationHintsFile(filePath));
  const merged = new Map<string, number>();
  for (const [name, durationMs] of Object.entries(baseHints)) {
    if (Number.isFinite(durationMs) && durationMs > 0) {
      merged.set(name, Math.round(durationMs));
    }
  }
  const refreshed = new Map<string, number>();
  for (const r of results) {
    if (typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs > 0) {
      refreshed.set(r.name, Math.max(refreshed.get(r.name) ?? 0, Math.round(r.durationMs)));
    }
  }
  for (const [name, durationMs] of refreshed) merged.set(name, durationMs);
  const sortedEntries = [...merged.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sorted = Object.fromEntries(sortedEntries);
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  await writeFile(filePath, `${stringifySortedTimings(sortedEntries)}\n`, "utf8");
  return sorted;
}

export function getGitChangedFiles(cwd: string): string[] {
  const tracked = execFileSync("git", ["diff", "--name-only", "-z"], { cwd, encoding: "utf8" });
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd,
    encoding: "utf8",
  });
  return [...parseGitPathList(cwd, tracked), ...parseGitPathList(cwd, untracked)];
}

function parseGitPathList(cwd: string, output: string): string[] {
  return output
    .split("\0")
    .filter((line) => line.length > 0)
    .map((line) => resolve(cwd, line));
}

interface ChangedFlowSelection {
  mode: "all" | "targeted" | "none";
  reason: string;
  flowPaths: string[];
}

export function selectChangedFlowPaths(options: {
  flowPaths: string[];
  changedFiles: string[];
  stepPaths: string[];
  configPath?: string | undefined;
}): ChangedFlowSelection {
  const { flowPaths, changedFiles, stepPaths, configPath } = options;
  const changedSet = new Set(changedFiles);

  // If config changed, run all
  if (configPath && changedSet.has(resolve(configPath))) {
    return { mode: "all", reason: "Config changed — running all flows.", flowPaths };
  }

  // If step definitions changed, run all .feature flows
  const stepChanged = stepPaths.some((s) => changedSet.has(s));
  if (stepChanged) {
    const featureFlows = flowPaths.filter((p) => p.endsWith(".feature"));
    if (featureFlows.length > 0) {
      return {
        mode: "targeted",
        reason: `Step definitions changed — running ${featureFlows.length} feature flow(s).`,
        flowPaths: featureFlows,
      };
    }
  }

  // Check for changed flow files
  const changedFlows = flowPaths.filter((p) => changedSet.has(p));
  if (changedFlows.length > 0) {
    return {
      mode: "targeted",
      reason: `Running ${changedFlows.length} changed flow(s).`,
      flowPaths: changedFlows,
    };
  }

  return { mode: "none", reason: "No changed flow files detected.", flowPaths: [] };
}

export function createLastRunStatePath(outputDir: string): string {
  return join(outputDir, ".spana", "last-run.json");
}

export async function writeTimingsFileBestEffort(
  timingsPath: string,
  results: FlowResult[],
): Promise<void> {
  try {
    await writeDurationHintsFile(timingsPath, results);
  } catch (error) {
    console.log(`Warning: Failed to write timings file at ${timingsPath}: ${formatError(error)}`);
  }
}
