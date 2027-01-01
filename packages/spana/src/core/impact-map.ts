import { Option, Predicate, Schema } from "effect";
import { ifDefined } from "./compact.js";
/**
 * Change-based flow selection (`spana test --record-impact` / `--changed`).
 *
 * Recording: per flow, the app source files whose code ran (V8 precise coverage of each script,
 * mapped through its source map), plus the flow file and the local files it imports. Selection:
 * a flow runs when one of its files changed, or when it is not in the map yet. A changed file
 * that no flow's map covers (backend code, config, a new module) runs every flow: the map cannot
 * prove it is safe to skip anything then.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { collectTransitiveImports, isConfigOrLockfile, type TestFilter } from "./filters.js";

export interface CoverageRange {
  startOffset: number;
  endOffset: number;
  count: number;
}
export interface CoverageEntry {
  url: string;
  functions: Array<{ ranges: CoverageRange[] }>;
}

export interface ImpactMap {
  version: 1;
  /** Flow file (relative to the map's base dir) -> files that flow depends on. */
  flows: Record<string, { files: string[] }>;
}

export interface SourceMapJson {
  sources: string[];
  sourceRoot?: string;
  mappings: string;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = new Map(Array.from(B64, (c, i) => [c, i]));

function decodeVlqSegment(segment: string): number[] {
  const fields: number[] = [];
  let value = 0;
  let shift = 0;
  let continued = false;
  for (const ch of segment) {
    const digit = B64_INDEX.get(ch);
    if (digit === undefined) throw new Error(`Invalid source map mappings character "${ch}"`);
    value += (digit & 31) * 2 ** shift;
    if (!Number.isSafeInteger(value)) throw new Error("Source map VLQ value too large");
    if (digit & 32) {
      continued = true;
      shift += 5;
    } else {
      continued = false;
      const negative = value % 2 === 1;
      const magnitude = Math.floor(value / 2);
      fields.push(negative ? -magnitude : magnitude);
      value = 0;
      shift = 0;
    }
  }
  if (continued) throw new Error("Unterminated source map VLQ value");
  return fields;
}

function decodeMappingLine(line: string, state: { sourceIndex: number }): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let column = 0;
  for (const segment of line.split(",")) {
    if (!segment) continue;
    const fields = decodeVlqSegment(segment);
    column += fields[0] ?? 0;
    const srcDelta = fields[1];
    if (fields.length >= 4 && srcDelta !== undefined) {
      state.sourceIndex += srcDelta;
      out.push([column, state.sourceIndex]);
    } else if (fields.length === 1) {
      out.push([column, -1]);
    }
  }
  return out;
}

/** Decode source map `mappings` into, per generated line, `[generatedColumn, sourceIndex]` pairs. */
export function decodeMappings(mappings: string): Array<Array<[number, number]>> {
  const state = { sourceIndex: 0 };
  return mappings.split(";").map((line) => decodeMappingLine(line, state));
}

function computeLineStarts(scriptText: string): number[] {
  const lineStarts = [0];
  for (let i = 0; i < scriptText.length; i++) {
    if (scriptText.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  return lineStarts;
}

function buildOffsetSegments(lineStarts: number[], mappings: string): Array<[number, number]> {
  const segments: Array<[number, number]> = [];
  const lines = decodeMappings(mappings);
  const limit = Math.min(lines.length, lineStarts.length);
  for (let line = 0; line < limit; line++) {
    const lineEntries = lines[line];
    const lineStart = lineStarts[line];
    if (!lineEntries || lineStart === undefined) continue;
    for (const [column, sourceIndex] of lineEntries) {
      segments.push([lineStart + column, sourceIndex]);
    }
  }
  return segments;
}

function findFirstSegmentAtOrAfter(segments: Array<[number, number]>, offset: number): number {
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const midSegment = segments[mid];
    if (midSegment && midSegment[0] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findSingleSourceInRange(
  segments: Array<[number, number]>,
  startOffset: number,
  endOffset: number,
): number | undefined {
  const firstInside = findFirstSegmentAtOrAfter(segments, startOffset);
  const firstSegment = segments[firstInside];
  const startIndex =
    firstSegment?.[0] === startOffset || firstInside === 0 ? firstInside : firstInside - 1;
  let only: number | undefined;
  for (let i = startIndex; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg[0] >= endOffset) break;
    if (seg[1] < 0) return undefined;
    if (only === undefined) only = seg[1];
    else if (only !== seg[1]) return undefined;
  }
  return only;
}

/**
 * Source indices whose code ran. A source counts when a function that was called holds code
 * from that source only. Code that every load runs is skipped that way: a script's top level,
 * and a bundle wrapper (esbuild's IIFE, a scope-hoisted chunk) that spans several modules. A file
 * whose top-level code alone changed is then in no flow's map, and a change to it runs every flow.
 */
export function executedSourceIndices(
  scriptText: string,
  coverage: CoverageEntry,
  map: SourceMapJson,
): Set<number> {
  const lineStarts = computeLineStarts(scriptText);
  const segments = buildOffsetSegments(lineStarts, map.mappings);
  const executed = new Set<number>();
  for (const fn of coverage.functions) {
    const range = fn.ranges[0];
    if (!range || range.count <= 0) continue;
    const only = findSingleSourceInRange(segments, range.startOffset, range.endOffset);
    if (only !== undefined) executed.add(only);
  }
  return executed;
}

/** A source map `sources` entry as a path: bundler prefixes and query strings removed. */
export function normalizeSourcePath(source: string, sourceRoot = ""): string {
  let s = `${sourceRoot}${source}`;
  s = s.replace(/^webpack:\/\/[^/]*\//, "").replace(/^[a-z]+:\/\/\/?/i, "");
  s = s.replace(/[?#].*$/, "");
  s = s.replace(/^(\.\.?\/)+/, "").replace(/^\/+/, "");
  return s;
}

function fetchText(url: string): Promise<string | undefined> {
  return fetch(url).then(
    (res) => (res.ok ? res.text() : undefined),
    () => undefined,
  );
}

/** Does `url` match an ignore pattern (a substring; `*` matches anything)? */
function matchesScriptPattern(url: string, pattern: string): boolean {
  if (!pattern.includes("*")) return url.includes(pattern);
  const re = pattern.replaceAll(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(re).test(url);
}

/**
 * The site of a host (its registrable domain), approximated as the last two labels, or three under
 * a country's second level such as "co.uk" or "com.au". IP addresses and
 * single-label hosts are their own site.
 */
export function siteOf(hostname: string): string {
  if (/^[\d.]+$/.test(hostname) || hostname.includes(":") || !hostname.includes("."))
    return hostname;
  const labels = hostname.split(".");
  const secondLevel = ["co", "com", "org", "net", "ac", "gov", "edu", "ne", "or"];
  const lastLabel = labels.at(-1);
  const secondLastLabel = labels.at(-2);
  const take =
    labels.length >= 3 &&
    lastLabel?.length === 2 &&
    secondLastLabel !== undefined &&
    secondLevel.includes(secondLastLabel)
      ? 3
      : 2;
  return labels.slice(-take).join(".");
}

export interface ExecutedSourceOptions {
  /**
   * The app's own origins. A map-less script from another site (not only another origin: an
   * app on several origins of one site keeps them all) is third-party (3.40).
   */
  appOrigins?: string[];
  /** Scripts to leave out (URL substrings, `*` as a wildcard). */
  ignoreScripts?: string[];
}

const SourceMapJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    sources: Schema.Array(Schema.Unknown),
    mappings: Schema.String,
    sourceRoot: Schema.optional(Schema.Unknown),
  }),
);

function parseSourceMapJson(json: string): SourceMapJson | undefined {
  const parsed = Schema.decodeOption(SourceMapJsonSchema)(json);
  if (Option.isNone(parsed)) return undefined;
  const { sources: rawSources, mappings, sourceRoot: rawSourceRoot } = parsed.value;
  const sources = rawSources.map((source) => (typeof source === "string" ? source : ""));
  const sourceRoot = typeof rawSourceRoot === "string" ? rawSourceRoot : undefined;
  return {
    sources,
    ...ifDefined(sourceRoot, (v) => ({ sourceRoot: v })),
    mappings,
  };
}

async function fetchSourceMapText(scriptUrl: string, ref: string): Promise<string | undefined> {
  const inline = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.*)$/.exec(ref);
  const inlineData = inline?.[1];
  if (inlineData !== undefined) return Buffer.from(inlineData, "base64").toString("utf8");
  return fetchText(new URL(ref, scriptUrl).toString());
}

async function loadScriptWithSourceMap(
  scriptUrl: string,
): Promise<{ text: string; map?: SourceMapJson } | undefined> {
  const text = await fetchText(scriptUrl);
  if (text === undefined) return undefined;
  const ref = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(text)?.[1];
  if (!ref) return { text };
  const json = await fetchSourceMapText(scriptUrl, ref);
  if (!json) return { text };
  const map = parseSourceMapJson(json);
  return { text, ...ifDefined(map, (v) => ({ map: v })) };
}

function shouldTrackCoverageEntry(
  entry: CoverageEntry,
  ignoreScripts: string[] | undefined,
): boolean {
  if (!/^https?:/.test(entry.url)) return false;
  if (ignoreScripts?.some((p) => matchesScriptPattern(entry.url, p))) return false;
  return entry.functions.some((f) => f.ranges.some((r) => r.count > 0));
}

function recordEntrySources(
  entry: CoverageEntry,
  script: { text: string; map?: SourceMapJson } | undefined,
  unknownSources: (url: URL) => string,
  files: Set<string>,
): void {
  if (!script) {
    // Fail open: without the script its sources are unknown. A url: entry matches no changed
    // file, so this flow cannot be skipped by a change the map misses.
    const unknown = unknownSources(new URL(entry.url));
    files.add(unknown);
    if (!unknown.startsWith("vendor:")) {
      console.warn(
        `spana --record-impact: could not fetch ${entry.url}; flows that ran it will run on any change`,
      );
    }
    return;
  }
  if (!script.map) {
    files.add(unknownSources(new URL(entry.url)));
    return;
  }
  let indices: Set<number>;
  try {
    indices = executedSourceIndices(script.text, entry, script.map);
  } catch (error) {
    files.add(`url:${new URL(entry.url).pathname}`);
    console.warn(
      `spana --record-impact: malformed source map in ${entry.url}; flows that ran it will run on any change (${Predicate.isError(error) ? error.message : String(error)})`,
    );
    return;
  }
  for (const index of indices) {
    const source = script.map.sources[index];
    if (source && !/node_modules\//.test(source)) {
      files.add(normalizeSourcePath(source, script.map.sourceRoot));
    }
  }
}

/**
 * The app source files a flow's coverage ran, through each script's source map. An app script
 * with no source map (or that could not be fetched) counts as its URL path ("url:/assets/app.js"),
 * which no changed file matches, so a change there runs all flows. A map-less script from another
 * origin (an analytics tag, a payment widget) is recorded as "vendor:<url>": known, and never a
 * reason to run a flow on every change (3.40).
 */
export async function executedSourceFiles(
  entries: CoverageEntry[],
  cache = new Map<string, Promise<{ text: string; map?: SourceMapJson } | undefined>>(),
  options: ExecutedSourceOptions = {},
): Promise<string[]> {
  const files = new Set<string>();
  const appSites = new Set((options.appOrigins ?? []).map((o) => siteOf(new URL(o).hostname)));
  const unknownSources = (url: URL) =>
    appSites.size > 0 && !appSites.has(siteOf(url.hostname))
      ? `vendor:${url.origin}${url.pathname}`
      : `url:${url.pathname}`;

  const pendingEntries = entries.flatMap((entry) => {
    if (!shouldTrackCoverageEntry(entry, options.ignoreScripts)) return [];
    let pending = cache.get(entry.url);
    if (!pending) {
      pending = loadScriptWithSourceMap(entry.url);
      cache.set(entry.url, pending);
    }
    return [{ entry, pending }];
  });

  const resolvedScripts = await Promise.all(pendingEntries.map(({ pending }) => pending));
  for (let i = 0; i < pendingEntries.length; i++) {
    const pendingEntry = pendingEntries[i];
    if (!pendingEntry) continue;
    recordEntrySources(pendingEntry.entry, resolvedScripts[i], unknownSources, files);
  }
  return [...files].toSorted();
}

/**
 * Does a changed repo path refer to a recorded source path? Exact only: source maps often hold
 * paths relative to the app ("src/utils.ts"), and a suffix match would let a change to
 * "server/src/utils.ts" count as covered and skip flows. Use `sourceRoot` for an app in a
 * subfolder (e.g. "apps/web").
 */
function samePath(changed: string, recorded: string, sourceRoot = ""): boolean {
  const root = sourceRoot.replace(/\/+$/, "");
  return changed === recorded || (root !== "" && changed === `${root}/${recorded}`);
}

export interface ImpactSelection {
  /** Flow files to run; `undefined` = all of them. */
  flows: string[] | undefined;
  reason: string;
}

function collectFlowImpactMatches(
  map: ImpactMap,
  flowFiles: string[],
  relevant: string[],
  sourceRoot: string,
) {
  const covered = new Set<string>();
  const selected = new Set<string>();
  for (const flow of flowFiles) {
    const entry = map.flows[flow];
    // Not in the map, or it ran a script whose sources are unknown (no source map, or it could
    // not be fetched while recording): any relevant change may touch it.
    if (!entry || entry.files.some((f) => f.startsWith("url:"))) {
      selected.add(flow);
      continue;
    }
    for (const changed of relevant) {
      if (entry.files.some((f) => samePath(changed, f, sourceRoot))) {
        selected.add(flow);
        covered.add(changed);
      }
    }
  }
  return { covered, selected };
}

function markMapCoveredChanges(
  map: ImpactMap,
  relevant: string[],
  sourceRoot: string,
  covered: Set<string>,
): void {
  const allEntries = Object.values(map.flows);
  for (const changed of relevant) {
    if (allEntries.some((e) => e.files.some((f) => samePath(changed, f, sourceRoot)))) {
      covered.add(changed);
    }
  }
}

function formatUncoveredReason(uncovered: string[]): string {
  const suffix = uncovered.length > 3 ? ` (+${uncovered.length - 3} more)` : "";
  return `no flow's map covers ${uncovered.slice(0, 3).join(", ")}${suffix}: running all flows`;
}

/**
 * Which flows a change set needs. `flowFiles` and `changedFiles` are relative to `baseDir`
 * (the repo root); changed files matching `ignore` (e.g. docs) never force a full run.
 */
export function selectImpactedFlows(
  map: ImpactMap | undefined,
  flowFiles: string[],
  changedFiles: string[],
  ignore: (path: string) => boolean = (p) => /\.(md|mdx|txt)$/i.test(p),
  sourceRoot = "",
): ImpactSelection {
  if (!map) return { flows: undefined, reason: "no impact map yet: running all flows" };
  const relevant = changedFiles.filter((f) => !ignore(f));
  if (relevant.length === 0) return { flows: [], reason: "no relevant file changed" };

  const { covered, selected } = collectFlowImpactMatches(map, flowFiles, relevant, sourceRoot);
  markMapCoveredChanges(map, relevant, sourceRoot, covered);

  const uncovered = relevant.filter((f) => !covered.has(f));
  if (uncovered.length > 0) {
    return { flows: undefined, reason: formatUncoveredReason(uncovered) };
  }
  return {
    flows: [...selected].toSorted(),
    reason: `${selected.size} of ${flowFiles.length} flows touch the ${relevant.length} changed file(s)`,
  };
}

const DEFAULT_IMPACT_MAP_FILE = ".spana/impact-map.json";

const RawImpactMapJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    flows: Schema.Record(Schema.String, Schema.Unknown),
  }),
);

const RawImpactFlowEntrySchema = Schema.Struct({
  files: Schema.Array(Schema.Unknown),
});

function readImpactMap(path: string): ImpactMap | undefined {
  if (!existsSync(path) || !statSync(path).isFile()) return undefined;
  const content = readFileSync(path, "utf8");
  const parsed = Schema.decodeOption(RawImpactMapJsonSchema)(content);
  if (Option.isNone(parsed)) return undefined;
  const flows: Record<string, { files: string[] }> = {};
  for (const [k, v] of Object.entries(parsed.value.flows)) {
    const entry = Schema.decodeUnknownOption(RawImpactFlowEntrySchema)(v);
    if (Option.isNone(entry)) continue;
    flows[k] = {
      files: entry.value.files.filter((f): f is string => typeof f === "string"),
    };
  }
  return { version: 1, flows };
}

export interface CoverageImpactFilterOptions {
  /** Map written by `spana test --record-impact`. Default: `.spana/impact-map.json`. */
  mapFile?: string;
  /** Changed files that never force a run (default: Markdown and text files). */
  ignore?: (path: string) => boolean;
  /**
   * Folder (relative to the repo root) that the app's source map paths are relative to, e.g.
   * "apps/web" when the map says "src/App.tsx" for apps/web/src/App.tsx. Default: the repo root.
   */
  sourceRoot?: string;
}

/**
 * `--changed-since` filter: keeps the flows whose recorded app sources (from
 * `--record-impact`), flow file or imported helpers changed, and flows not in the map yet.
 * Runs everything when a changed file is in no flow's map, or config / a lockfile changed.
 */
export function coverageImpactFilter(options: CoverageImpactFilterOptions = {}): TestFilter {
  return {
    name: "coverage-impact",
    filter(flows, context) {
      const { changes, cwd, configPath } = context;
      if (changes.files.some((f) => isConfigOrLockfile(f, configPath))) {
        return { exclude: {}, note: "config or lockfile changed — running all flows" };
      }
      const recorded = readImpactMap(resolve(cwd, options.mapFile ?? DEFAULT_IMPACT_MAP_FILE));
      const fileCache = new Map<string, string[]>();
      const merged: ImpactMap | undefined = recorded && {
        version: 1,
        flows: Object.fromEntries(
          flows.flatMap((c) => {
            const recordedEntry = recorded.flows[c.file];
            if (!recordedEntry) return [];
            const imports = collectTransitiveImports(resolve(cwd, c.file), cwd, 12, fileCache);
            return [[c.file, { files: [...recordedEntry.files, c.file, ...imports] }]];
          }),
        ),
      };
      const selection = selectImpactedFlows(
        merged,
        [...new Set(flows.map((c) => c.file))],
        changes.files,
        options.ignore,
        options.sourceRoot,
      );
      if (!selection.flows) return { exclude: {}, note: selection.reason };
      const keep = new Set(selection.flows);
      const exclude: Record<string, string> = {};
      for (const c of flows) {
        if (!keep.has(c.file)) exclude[c.id] = "its recorded app sources did not change";
      }
      return { exclude, note: selection.reason };
    },
  };
}

const ImpactAttachmentJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    files: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
);

function readAttachmentImpactFiles(attachmentPath: string): string[] {
  const parsed = Schema.decodeSync(ImpactAttachmentJsonSchema)(
    readFileSync(attachmentPath, "utf8"),
  );
  if (!parsed.files) return [];
  return parsed.files.filter((f): f is string => typeof f === "string");
}

function addFilesToFlowSet(fresh: Map<string, Set<string>>, rel: string, files: string[]): void {
  const set = fresh.get(rel) ?? new Set<string>();
  for (const f of files) set.add(f);
  fresh.set(rel, set);
}

/**
 * Merge a run's `impact-sources` attachments into the map (flows of this run are replaced, the
 * others kept). Only passed flows count: a failed flow may not have reached all of its code.
 */
export function mergeImpactMap(
  results: Array<{
    name: string;
    status: string;
    attachments?: Array<{ name: string; path: string }>;
  }>,
  sourcePathsByFlowName: Map<string, string>,
  cwd: string,
  mapFile = DEFAULT_IMPACT_MAP_FILE,
): string {
  const mapPath = resolve(cwd, mapFile);
  const map: ImpactMap = readImpactMap(mapPath) ?? { version: 1, flows: {} };
  const fresh = new Map<string, Set<string>>();
  for (const r of results) {
    const source = sourcePathsByFlowName.get(r.name);
    const att = r.attachments?.find((a) => a.name === "impact-sources");
    if (!source || !att || r.status !== "passed") continue;
    const rel = relative(cwd, resolve(cwd, source)).split("\\").join("/");
    addFilesToFlowSet(fresh, rel, readAttachmentImpactFiles(att.path));
  }
  for (const [flow, files] of fresh) map.flows[flow] = { files: [...files].toSorted() };
  mkdirSync(dirname(mapPath), { recursive: true });
  writeFileSync(mapPath, `${JSON.stringify(map, null, 2)}\n`, "utf8");
  return mapPath;
}
