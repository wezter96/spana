import { Predicate } from "effect";
import type { compileFeature as CompileFeatureFn } from "../gherkin/compiler.js";
import { clearWorldFactory } from "../gherkin/world.js";
import { ifTruthy } from "./compact.js";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isRecord } from "./type-guards.js";
import type { FlowDefinition, FlowSkipCondition } from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";
import type { FlowResult } from "../report/types.js";

export interface DiscoverOptions {
  tags?: string[] | undefined;
  grep?: string | RegExp | undefined;
  grepInvert?: string | RegExp | undefined;
  platforms?: Platform[] | undefined;
  /** Glob patterns for step definition files (relative to flowDir). */
  stepFiles?: string[];
}

function compileGrepPattern(pattern: string | RegExp): RegExp {
  if (Predicate.isRegExp(pattern)) return new RegExp(pattern.source, pattern.flags);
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
  /** Relative throughput of each machine, in shard order. */
  weights?: readonly number[];
  /** Refuse to execute a partition that differs from the coordinator's. */
  planId?: string;
  /** Print the partition without starting the test stack. */
  planOnly?: boolean;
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

export interface LoadStepFilesOptions {
  /** When set, bypass the ESM module cache so watch reruns reload step files cleanly. */
  reloadKey?: string | undefined;
}

// Bun exposes dynamically imported TS/ESM files in require.cache. Reload through that host cache:
// ModuleGraph shares parsed dependency code by path, so it cannot pick up edited relative imports.
const moduleRequire = createRequire(import.meta.url);

function findPackageRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return startDir;
    dir = parent;
  }
}

const runtimePackageRoot = findPackageRoot(fileURLToPath(new URL(".", import.meta.url)));
const runtimeRoots = [
  join(runtimePackageRoot, "src") + sep,
  join(runtimePackageRoot, "dist") + sep,
];
let invalidatedReloadKey: string | undefined;

function isUserModuleCachePath(path: string): boolean {
  return (
    !path.includes("/node_modules/") &&
    !path.includes("\\node_modules\\") &&
    !runtimeRoots.some((root) => path.startsWith(root))
  );
}

function invalidateStepModulesForReload(reloadKey: string): void {
  if (invalidatedReloadKey === reloadKey) return;
  // Only Bun can evict the helper modules that may register the world. On Node those helpers stay
  // cached, so clearing the world would drop state the rerun cannot register again.
  if (typeof Bun !== "undefined") clearWorldFactory();
  for (const path of Object.keys(moduleRequire.cache)) {
    if (isUserModuleCachePath(path)) delete moduleRequire.cache[path];
  }
  invalidatedReloadKey = reloadKey;
}

async function importReloadedStepFile(absolute: string, reloadKey: string): Promise<unknown> {
  invalidateStepModulesForReload(reloadKey);
  if (typeof Bun !== "undefined") {
    return import(absolute);
  }

  const fileStat = await stat(absolute);
  const specifier = `${pathToFileURL(absolute).href}?spana_reload=${encodeURIComponent(reloadKey)}-${fileStat.mtimeMs}-${fileStat.size}`;
  return import(specifier);
}

/**
 * Load step definition files so their Given/When/Then registrations
 * are available before feature compilation.
 */
async function loadStepFile(path: string, reloadKey?: string): Promise<void> {
  const absolute = resolve(path);
  const stepModule: unknown =
    reloadKey === undefined
      ? await import(absolute)
      : await importReloadedStepFile(absolute, reloadKey);
  if (stepModule === null) {
    throw new Error(`Invalid step module: ${path}`);
  }
}

export async function loadStepFiles(
  paths: string[],
  options?: LoadStepFilesOptions,
): Promise<void> {
  await paths.reduce<Promise<void>>(async (chain, p) => {
    await chain;
    await loadStepFile(p, options?.reloadKey);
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
        ((sep === "\\" ? dir.split(/[\\/]/) : dir.split("/")).includes("steps") &&
          entry.name.endsWith(".ts"))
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
  const matches = (re: RegExp) => {
    re.lastIndex = 0;
    return re.test(haystack);
  };
  if (grepRe && !matches(grepRe)) return false;
  if (grepInvertRe && matches(grepInvertRe)) return false;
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
  /** Members of a serial group must travel to the same worker in declaration order. */
  getGroup?: (item: T) => string | undefined;
}

interface ShardJob {
  indices: number[];
  cost: number;
}

function buildShardJobs<T>(items: T[], options?: BalancedShardOptions<T>) {
  const hints = options?.durationHintsMs ?? {};
  const known = Object.values(hints).filter((value) => Number.isFinite(value) && value > 0);
  let fallback = 1000;
  const sortedKnown = known.toSorted((a, b) => a - b);
  if (known.length) {
    // Preserve the ordinary sum/count result (including its exact rounding) whenever it is
    // representable; only overflowing hints need the overflow-resistant incremental mean.
    const sum = known.reduce((a, b) => a + b, 0);
    if (Number.isFinite(sum)) {
      fallback = sum / known.length;
    } else {
      let mean = 0;
      let count = 0;
      for (const value of sortedKnown) {
        count++;
        mean += (value - mean) / count;
      }
      fallback = mean;
    }
  }
  // Keep ordinary timings in their original units so exact weighted placement ties do not depend
  // on an extra division. When a worst-case serial group could overflow, scale by a power of two:
  // binary scaling is exact, so it does not disturb placement ties.
  const maxKnown = sortedKnown.at(-1) ?? 0;
  const maxUnit = Math.max(maxKnown, fallback);
  const itemCount = Math.max(1, items.length);
  const costScale =
    maxUnit > Number.MAX_VALUE / (2 * itemCount) ? 2 ** Math.ceil(Math.log2(itemCount)) : 1;
  const groups = new Map<string, ShardJob>();
  const jobs: ShardJob[] = [];
  for (const [index, item] of items.entries()) {
    const group = options?.getGroup?.(item);
    const duration = options?.getName ? hints[options.getName(item)] : undefined;
    let job = group ? groups.get(group) : undefined;
    if (!job) {
      job = { indices: [], cost: 0 };
      jobs.push(job);
      if (group) groups.set(group, job);
    }
    job.indices.push(index);
    job.cost +=
      duration !== undefined && Number.isFinite(duration) && duration > 0
        ? duration / costScale
        : fallback / costScale;
  }
  return { jobs, timed: known.length > 0 && Boolean(options?.getName) };
}

function projectedFinishIsAtMost(
  firstLoad: number,
  firstWeight: number,
  secondLoad: number,
  secondWeight: number,
  addedCost: number,
): boolean {
  const first = (firstLoad + addedCost) / firstWeight;
  const second = (secondLoad + addedCost) / secondWeight;
  if (Number.isFinite(first) && Number.isFinite(second)) return first <= second;
  // Very small fractional weights can make both finite ratios overflow to Infinity. Compare the
  // same positive quantities in log space rather than treating that overflow as a tie.
  return (
    Math.log(firstLoad + addedCost) - Math.log(firstWeight) <=
    Math.log(secondLoad + addedCost) - Math.log(secondWeight)
  );
}

/** Compute all partitions once so the plan digest and the selected work cannot disagree. */
export function planShards<T>(
  items: T[],
  shard: ShardOptions,
  options?: BalancedShardOptions<T>,
): T[][] {
  const { total, weights } = shard;
  if (weights && (weights.length !== total || weights.some((w) => !Number.isFinite(w) || w <= 0))) {
    throw new Error("Provide one finite positive --shard-weights value per shard.");
  }
  const { jobs, timed } = buildShardJobs(items, options);
  if (!timed && !weights && jobs.length === items.length) {
    const size = Math.ceil(items.length / total);
    return Array.from({ length: total }, (_, i) => items.slice(i * size, (i + 1) * size));
  }
  const bins = Array.from({ length: total }, (_, i) => ({
    weight: weights?.[i] ?? 1,
    load: 0,
    items: new Array<T>(),
  }));
  // Estimate completion *after* placement. Comparing only current loads can send
  // the largest job to the slowest machine when every machine starts empty.
  const assignments: (typeof bins)[number][] = [];
  for (const job of jobs.toSorted((a, b) => b.cost - a.cost)) {
    const bin = bins.reduce((a, b) =>
      projectedFinishIsAtMost(a.load, a.weight, b.load, b.weight, job.cost) ? a : b,
    );
    bin.load += job.cost;
    for (const index of job.indices) assignments[index] = bin;
  }
  for (const [index, item] of items.entries()) {
    const target = assignments[index];
    if (!target) throw new Error("Missing shard assignment");
    target.items.push(item);
  }
  return bins.map((bin) => bin.items);
}

/** Partition flows across CI machines, keeping serial groups together. */
export function applyShard<T>(
  items: T[],
  shard?: ShardOptions,
  options?: BalancedShardOptions<T>,
): T[] {
  if (!shard || shard.total === 1 || items.length === 0) return items;
  return planShards(items, shard, options)[shard.current - 1] ?? [];
}
