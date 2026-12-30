import { Option, Result, Schema } from "effect";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { asOptString } from "../core/type-guards.js";
import { formatError } from "../errors.js";

const CacheFileJsonSchema = Schema.fromJsonString(Schema.JsonObject);

export interface CacheInspectEntry {
  key: string;
  filePath: string;
  flowName: string;
  platform: string;
  goal: string;
  actionCount: number;
  recordedAt: string;
  verifiedBy: string;
  /** False when no assertion confirmed the recording or it holds no actions (replay skips an empty one). */
  verified: boolean;
}

export interface CacheInspectResult {
  cacheDir: string;
  exists: boolean;
  entryCount: number;
  entries: CacheInspectEntry[];
  /** `.json` files that are not replay recordings (corrupt or from another schema); replay ignores them. */
  unreadable: string[];
  /** Why the cache directory itself could not be listed. */
  listError?: string;
}

export interface CacheClearResult {
  cacheDir: string;
  removedCount: number;
  removedKeys: string[];
  /** Why the cache directory itself could not be listed. */
  listError?: string;
}

function toCacheInspectEntry(
  parsed: Schema.JsonObject,
  fullPath: string,
  file: string,
): CacheInspectEntry | undefined {
  const actions = parsed["actions"];
  if (parsed["schemaVersion"] !== 1 || !Array.isArray(actions)) {
    return undefined;
  }
  const verifiedBy = asOptString(parsed["verifiedBy"]) ?? "";
  return {
    key: asOptString(parsed["key"]) ?? file.replace(/\.json$/, ""),
    filePath: fullPath,
    flowName: asOptString(parsed["flowName"]) ?? "(unknown)",
    platform: asOptString(parsed["platform"]) ?? "(unknown)",
    goal: asOptString(parsed["goal"]) ?? "",
    actionCount: actions.length,
    recordedAt: asOptString(parsed["recordedAt"]) ?? "",
    verifiedBy,
    verified: verifiedBy !== "" && actions.length > 0,
  };
}

function readCacheInspectEntry(fullPath: string, file: string): CacheInspectEntry | undefined {
  const raw = Result.getOrUndefined(Result.try(() => readFileSync(fullPath, "utf-8")));
  const decoded = raw === undefined ? Option.none() : Schema.decodeOption(CacheFileJsonSchema)(raw);
  return Option.isSome(decoded) ? toCacheInspectEntry(decoded.value, fullPath, file) : undefined;
}

/** Inspect all verified replay cache recordings in `cacheDir` (default: `.spana/cache`). */
export function inspectReplayCache(cacheDir = ".spana/cache"): CacheInspectResult {
  const resolved = resolve(cacheDir);
  if (!existsSync(resolved)) {
    return { cacheDir: resolved, exists: false, entryCount: 0, entries: [], unreadable: [] };
  }

  let listing: string[];
  try {
    listing = readdirSync(resolved);
  } catch (error) {
    return {
      cacheDir: resolved,
      exists: true,
      entryCount: 0,
      entries: [],
      unreadable: [],
      listError: formatError(error),
    };
  }
  const files = listing.filter((f) => f.endsWith(".json")).toSorted();

  const entries: CacheInspectEntry[] = [];
  const unreadable: string[] = [];
  for (const file of files) {
    const fullPath = join(resolved, file);
    const entry = readCacheInspectEntry(fullPath, file);
    if (entry) entries.push(entry);
    else unreadable.push(fullPath);
  }

  return {
    cacheDir: resolved,
    exists: true,
    entryCount: entries.length,
    entries,
    unreadable,
  };
}

/** Clear all (or matching) replay cache entries from `cacheDir`. */
export function clearReplayCache(
  cacheDir = ".spana/cache",
  opts?: { match?: string },
): CacheClearResult {
  const inspected = inspectReplayCache(cacheDir);
  const removedKeys: string[] = [];

  for (const entry of inspected.entries) {
    if (opts?.match) {
      const needle = opts.match.toLowerCase();
      const hit =
        entry.key.toLowerCase().includes(needle) ||
        entry.flowName.toLowerCase().includes(needle) ||
        entry.goal.toLowerCase().includes(needle);
      if (!hit) continue;
    }
    rmSync(entry.filePath, { force: true });
    removedKeys.push(entry.key);
  }

  return {
    cacheDir: inspected.cacheDir,
    removedCount: removedKeys.length,
    removedKeys,
    ...(inspected.listError === undefined ? {} : { listError: inspected.listError }),
  };
}

function cliText(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code <= 31 || (code >= 127 && code <= 159)) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else out += ch;
  }
  return out;
}

function formatUnreadable(unreadable: readonly string[]): string[] {
  if (unreadable.length === 0) return [];
  return [
    "",
    `Ignored ${unreadable.length} file(s) that are not replay recordings:`,
    ...unreadable.map((p) => `  ✗ ${cliText(p)}`),
  ];
}

export function formatCacheInspectTable(result: CacheInspectResult): string {
  if (result.listError !== undefined) {
    return `Unable to read replay cache directory ${cliText(result.cacheDir)}: ${cliText(result.listError)}`;
  }
  if (result.entryCount === 0) {
    return [
      `No verified replay cache entries in ${result.cacheDir}.`,
      ...formatUnreadable(result.unreadable),
    ].join("\n");
  }
  const verifiedCount = result.entries.filter((e) => e.verified).length;
  const lines = [
    `Replay cache: ${result.entryCount} entries (${verifiedCount} verified) in ${result.cacheDir}:`,
    "",
  ];
  for (const e of result.entries) {
    const state = e.verified
      ? `✓ verified by ${e.verifiedBy}`
      : e.actionCount === 0
        ? "⚠ empty, replay skips it"
        : "⚠ unverified";
    lines.push(
      `  • [${cliText(e.platform)}] ${cliText(e.flowName)} — "${cliText(e.goal)}" (${e.actionCount} actions, ${cliText(state)}, recorded ${cliText(e.recordedAt || "?")}, key=${cliText(e.key)})`,
    );
  }
  return [...lines, ...formatUnreadable(result.unreadable)].join("\n");
}
