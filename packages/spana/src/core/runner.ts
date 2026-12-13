import { Predicate } from "effect";
import type { compileFeature as CompileFeatureFn } from "../gherkin/compiler.js";
import { ifTruthy } from "./compact.js";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isRecord } from "./type-guards.js";
import type { FlowDefinition, FlowSkipCondition } from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";
import type { FlowResult } from "../report/types.js";

export interface DiscoverOptions {
  tags?: string[];
  grep?: string | RegExp;
  grepInvert?: string | RegExp;
  platforms?: Platform[];
  /** Glob patterns for step definition files (relative to flowDir). */
  stepFiles?: string[];
}

function compileGrepPattern(pattern: string | RegExp): RegExp {
  if (Predicate.isRegExp(pattern)) return pattern;
  // Support /pattern/flags literal syntax
  const slashMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(pattern);
  const slashBody = slashMatch?.[1];
  if (slashBody !== undefined) {
    return new RegExp(slashBody, slashMatch?.[2]);
  }
  return new RegExp(pattern, "i");
}

function flowGrepHaystack(flow: FlowDefinition): string {
  const tags = flow.config.tags ?? [];
  if (tags.length === 0) return flow.name;
  const formattedTags = tags.map((t) => (t.startsWith("@") ? t : `@${t}`)).join(" ");
  return `${flow.name} ${formattedTags}`;
}

export interface ShardOptions {
  current: number;
  total: number;
}

function isFlowDefinition(value: unknown): value is FlowDefinition {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    value["name"].length > 0 &&
    typeof value["fn"] === "function" &&
    isRecord(value["config"])
  );
}

function applyFlowExportMetadata(
  def: FlowDefinition,
  absolutePath: string,
  settings: object | undefined,
): FlowDefinition {
  if (settings) {
    Object.assign(def.config, settings);
  }
  def.sourcePath ??= absolutePath;
  return def;
}

export async function loadFlowFile(filePath: string): Promise<FlowDefinition> {
  const absolutePath = resolve(filePath);
  const mod: unknown = await import(absolutePath);
  const defaultExport = isRecord(mod) ? mod["default"] : undefined;

  if (!defaultExport) {
    throw new Error(`No default export found in ${filePath}`);
  }

  if (!isFlowDefinition(defaultExport)) {
    throw new Error(`Invalid flow definition in ${filePath}`);
  }

  const rawSettings = isRecord(mod) ? mod["settings"] : undefined;
  const settings = isRecord(rawSettings) ? rawSettings : undefined;
  return applyFlowExportMetadata(defaultExport, absolutePath, settings);
}

/**
 * Load a test source file and return one or more FlowDefinitions.
 * Handles both native .flow.ts/.test.ts files and .feature files.
 */
export async function loadTestSource(filePath: string): Promise<FlowDefinition[]> {
  const absolutePath = resolve(filePath);

  if (absolutePath.endsWith(".feature")) {
    return loadFeatureFile(absolutePath);
  }

  const mod: unknown = await import(absolutePath);
  const defaultExport = isRecord(mod) ? mod["default"] : undefined;
  if (!defaultExport) {
    throw new Error(`No default export found in ${filePath}`);
  }

  const rawSettings = isRecord(mod) ? mod["settings"] : undefined;
  const settings = isRecord(rawSettings) ? rawSettings : undefined;

  if (Array.isArray(defaultExport)) {
    return defaultExport.map((def) => {
      if (!isFlowDefinition(def)) {
        throw new Error(`Invalid flow definition in suite export from ${filePath}`);
      }
      return applyFlowExportMetadata(def, absolutePath, settings);
    });
  }

  if (!isFlowDefinition(defaultExport)) {
    throw new Error(`Invalid flow definition in ${filePath}`);
  }
  return [applyFlowExportMetadata(defaultExport, absolutePath, settings)];
}

async function loadFeatureFile(filePath: string): Promise<FlowDefinition[]> {
  let compileFeature: typeof CompileFeatureFn;
  try {
    const mod = await import("../gherkin/compiler.js");
    compileFeature = mod.compileFeature;
  } catch {
    throw new Error(
      `Cannot load .feature files: install @cucumber/gherkin, @cucumber/messages, and @cucumber/cucumber-expressions as dependencies.`,
    );
  }

  const source = await readFile(filePath, "utf-8");
  return compileFeature(source, filePath);
}

/**
 * Load step definition files so their Given/When/Then registrations
 * are available before feature compilation.
 */
async function loadStepFile(path: string): Promise<void> {
  const stepModule: unknown = await import(resolve(path));
  if (stepModule === null) {
    throw new Error(`Invalid step module: ${path}`);
  }
}

export async function loadStepFiles(paths: string[]): Promise<void> {
  await paths.reduce<Promise<void>>(async (chain, p) => {
    await chain;
    await loadStepFile(p);
  }, Promise.resolve());
}

export async function discoverFlows(pathOrDir: string): Promise<string[]> {
  const absolute = resolve(pathOrDir);
  const stats = await stat(absolute);

  if (!stats.isDirectory()) {
    return [absolute];
  }

  const results: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    const subdirs: Array<Promise<void>> = [];
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(walk(fullPath));
      } else if (
        entry.name.endsWith(".flow.ts") ||
        entry.name.endsWith(".test.ts") ||
        entry.name.endsWith(".feature")
      ) {
        results.push(fullPath);
      }
    }
    if (subdirs.length > 0) await Promise.all(subdirs);
  }

  await walk(absolute);
  return results.toSorted();
}

/**
 * Discover step definition files within a directory.
 * Looks for files in steps/ directories or matching *.steps.ts pattern.
 */
export async function discoverStepFiles(pathOrDir: string): Promise<string[]> {
  const absolute = resolve(pathOrDir);
  const stats = await stat(absolute).catch(() => null);
  if (!stats?.isDirectory()) return [];

  const results: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    const subdirs: Array<Promise<void>> = [];
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(walk(fullPath));
      } else if (
        entry.name.endsWith(".steps.ts") ||
        (dir.includes("/steps") && entry.name.endsWith(".ts"))
      ) {
        results.push(fullPath);
      }
    }
    if (subdirs.length > 0) await Promise.all(subdirs);
  }

  await walk(absolute);
  return results.toSorted();
}

function matchesTagFilter(flow: FlowDefinition, tags: string[] | undefined): boolean {
  if (!tags || tags.length === 0) return true;
  const flowTags = flow.config.tags ?? [];
  return tags.some((t) => flowTags.includes(t));
}

function matchesGrepFilter(
  flow: FlowDefinition,
  grepRe: RegExp | undefined,
  grepInvertRe: RegExp | undefined,
): boolean {
  if (!grepRe && !grepInvertRe) return true;
  const haystack = flowGrepHaystack(flow);
  if (grepRe && !grepRe.test(haystack)) return false;
  if (grepInvertRe && grepInvertRe.test(haystack)) return false;
  return true;
}

function matchesPlatformFilter(flow: FlowDefinition, platforms: Platform[] | undefined): boolean {
  if (!platforms || platforms.length === 0) return true;
  const flowPlatforms = flow.config.platforms;
  return !flowPlatforms || platforms.some((p) => flowPlatforms.includes(p));
}

function matchesWhenCondition(flow: FlowDefinition, platforms: Platform[] | undefined): boolean {
  const when = flow.config.when;
  if (!when) return true;
  if (when.platform && platforms && platforms.length > 0) {
    const allowedPlatforms = Array.isArray(when.platform) ? when.platform : [when.platform];
    if (!platforms.some((p) => allowedPlatforms.includes(p))) return false;
  }
  return !when.env || Boolean(process.env[when.env]);
}

export function filterFlows(flows: FlowDefinition[], opts: DiscoverOptions): FlowDefinition[] {
  const grepRe = opts.grep ? compileGrepPattern(opts.grep) : undefined;
  const grepInvertRe = opts.grepInvert ? compileGrepPattern(opts.grepInvert) : undefined;
  return flows.filter(
    (flow) =>
      matchesTagFilter(flow, opts.tags) &&
      matchesGrepFilter(flow, grepRe, grepInvertRe) &&
      matchesPlatformFilter(flow, opts.platforms) &&
      matchesWhenCondition(flow, opts.platforms),
  );
}

export function focusFlows(flows: FlowDefinition[]): FlowDefinition[] {
  return flows.some((flow) => flow.config.only) ? flows.filter((flow) => flow.config.only) : flows;
}

export function getFlowSkip(flow: FlowDefinition, platform: Platform): FlowResult | undefined {
  const matches = (condition: FlowSkipCondition | undefined) => {
    if (typeof condition !== "object") return condition === true;
    const platforms = [condition.platform ?? []].flat();
    return (
      (!platforms.length || platforms.includes(platform)) &&
      (!condition.env || Boolean(process.env[condition.env]))
    );
  };
  for (const modifier of ["fixme", "skip"] as const) {
    const condition = flow.config[modifier];
    if (matches(condition)) {
      return {
        name: flow.name,
        platform,
        status: "skipped",
        durationMs: 0,
        modifier,
        ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
        ...ifTruthy(flow.config.annotations, (v) => ({ annotations: v })),
        ...ifTruthy(typeof condition === "object" ? condition.reason : undefined, (skipReason) => ({
          skipReason,
        })),
      };
    }
  }
  return undefined;
}

export interface BalancedShardOptions<T> {
  /** Historical per-flow durations in ms (e.g. from `.spana/last-run.json`) for LPT balanced sharding. */
  durationHintsMs?: Record<string, number>;
  /** Extract flow name from each item when using `durationHintsMs`. */
  getName?: (item: T) => string;
}

interface ShardBucket<T> {
  load: number;
  entries: Array<{ item: T; originalIndex: number }>;
}

function findLightestBucket<T>(buckets: ShardBucket<T>[]): ShardBucket<T> | undefined {
  let best = buckets[0];
  if (!best) return undefined;
  for (let b = 1; b < buckets.length; b++) {
    const candidate = buckets[b];
    if (candidate && candidate.load < best.load) {
      best = candidate;
    }
  }
  return best;
}

function applyBalancedShard<T>(
  items: T[],
  shard: ShardOptions,
  hints: Record<string, number>,
  getName: (item: T) => string,
): T[] {
  const knownDurations = Object.values(hints).filter((d) => typeof d === "number" && d > 0);
  const defaultDuration =
    knownDurations.length > 0
      ? knownDurations.reduce((a, b) => a + b, 0) / knownDurations.length
      : 1000;

  const indexed = items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      weight: hints[getName(item)] ?? defaultDuration,
    }))
    .toSorted((a, b) => b.weight - a.weight || a.originalIndex - b.originalIndex);

  const buckets: ShardBucket<T>[] = Array.from({ length: shard.total }, () => ({
    load: 0,
    entries: [],
  }));

  for (const entry of indexed) {
    const bestBucket = findLightestBucket(buckets);
    if (!bestBucket) break;
    bestBucket.load += entry.weight;
    bestBucket.entries.push({ item: entry.item, originalIndex: entry.originalIndex });
  }

  const chosen = buckets[shard.current - 1]?.entries ?? [];
  return chosen.toSorted((a, b) => a.originalIndex - b.originalIndex).map((c) => c.item);
}

/**
 * Partition items across CI shards.
 * When `durationHintsMs` are provided (e.g. from `.spana/last-run.json`), uses
 * Longest-Processing-Time-First (LPT) bin packing so every shard finishes at
 * roughly the same wall-clock time instead of stranding slow tests on one shard.
 */
export function applyShard<T>(
  items: T[],
  shard?: ShardOptions,
  options?: BalancedShardOptions<T>,
): T[] {
  if (!shard || shard.total === 1 || items.length === 0) {
    return items;
  }

  const hints = options?.durationHintsMs;
  const getName = options?.getName;
  if (hints && getName && Object.keys(hints).length > 0) {
    return applyBalancedShard(items, shard, hints, getName);
  }

  const itemsPerShard = Math.max(Math.ceil(items.length / shard.total), 1);
  const start = (shard.current - 1) * itemsPerShard;
  const end =
    shard.current === shard.total ? items.length : Math.min(start + itemsPerShard, items.length);

  return items.slice(start, end);
}
