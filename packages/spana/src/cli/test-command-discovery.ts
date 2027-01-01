import { ifDefined } from "../core/compact.js";
import { Predicate } from "effect";
import { dirname } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import type { TestFilter } from "../core/filters.js";
import {
  discoverFlows,
  discoverStepFiles,
  filterFlows,
  focusFlows,
  loadStepFiles,
  loadTestSource,
  type ShardOptions,
} from "../core/runner.js";
import type { Platform } from "../schemas/selector.js";
import {
  createLastRunStatePath,
  getGitChangedFiles,
  readLastRunState,
  selectChangedFlowPaths,
} from "./iteration.js";
import { selectShardFlows } from "./shard-plan.js";
import {
  emptyTestCommandResult,
  type LoadedFlowSource,
  type RunTestCommandOnceResult,
} from "./test-command-types.js";
import { collectWatchRoots } from "./watch-mode.js";

export interface FlowDiscoveryInput {
  flowDir: string;
  flowDirs?: string[];
  cwd?: string;
  configPath?: string | undefined;
  tags?: string[] | undefined;
  grep?: string | undefined;
  grepInvert?: string | undefined;
  passWithNoTests?: boolean | undefined;
  platforms: Platform[];
  shard?: ShardOptions | undefined;
  timingsFile?: string | undefined;
  lastFailed?: boolean | undefined;
  changed?: boolean | undefined;
  changedSince?: string | undefined;
  filters?: TestFilter[] | undefined;
  outputDir: string;
  stepReloadKey?: string | undefined;
}

interface FlowDiscoverySuccess {
  ok: true;
  selectedLoadedFlows: LoadedFlowSource[];
  selectedFlows: FlowDefinition[];
  watchRoots: string[];
  filterSummaries: string[];
}

interface FlowDiscoveryEarlyExit {
  ok: false;
  success: boolean;
  watchRoots: string[];
}

function collectSearchWatchRoots(searchTargets: string[], configPath?: string): string[] {
  const watchRootSet = new Set<string>();
  for (const target of searchTargets) {
    for (const root of collectWatchRoots(target, configPath)) {
      watchRootSet.add(root);
    }
  }
  return [...watchRootSet];
}

async function discoverUniqueFlowPaths(searchTargets: string[]): Promise<string[]> {
  const discoveredByTarget = await Promise.all(
    searchTargets.map((target) => discoverFlows(target)),
  );
  const discoveredSet = new Set<string>();
  for (const paths of discoveredByTarget) {
    for (const p of paths) {
      discoveredSet.add(p);
    }
  }
  return [...discoveredSet];
}

async function discoverFeatureStepPaths(
  searchTargets: string[],
  flowPaths: string[],
): Promise<string[]> {
  if (!flowPaths.some((p) => p.endsWith(".feature"))) return [];
  const { stat: statPath } = await import("node:fs/promises");
  const stepLists = await Promise.all(
    searchTargets.map(async (target) => {
      const flowDirStats = await statPath(target).catch(() => null);
      const stepSearchDir = flowDirStats?.isDirectory() ? target : dirname(target);
      return discoverStepFiles(stepSearchDir);
    }),
  );
  const stepSet = new Set<string>();
  for (const list of stepLists) {
    for (const sp of list) {
      stepSet.add(sp);
    }
  }
  return [...stepSet];
}

function applyChangedFlowFilter(
  flowPaths: string[],
  stepPaths: string[],
  input: Pick<FlowDiscoveryInput, "cwd" | "configPath">,
  watchRoots: string[],
): { ok: true; flowPaths: string[] } | FlowDiscoveryEarlyExit {
  let changedFiles: string[];
  try {
    changedFiles = getGitChangedFiles(input.cwd ?? process.cwd());
  } catch (error) {
    console.log(Predicate.isError(error) ? error.message : String(error));
    return { ok: false, success: false, watchRoots };
  }

  const selection = selectChangedFlowPaths({
    flowPaths,
    changedFiles,
    stepPaths,
    configPath: input.configPath,
  });
  console.log(selection.reason);

  if (selection.mode === "none") {
    return { ok: false, success: true, watchRoots };
  }
  return {
    ok: true,
    flowPaths: selection.mode === "targeted" ? selection.flowPaths : flowPaths,
  };
}

async function loadFlowSourcesConcurrently(flowPaths: string[]): Promise<LoadedFlowSource[]> {
  const loadedFlows: LoadedFlowSource[] = [];
  const IMPORT_CONCURRENCY = 16;
  for (let i = 0; i < flowPaths.length; i += IMPORT_CONCURRENCY) {
    const batch = flowPaths.slice(i, i + IMPORT_CONCURRENCY);
    const batchLoaded = await Promise.all(
      batch.map(async (sourcePath) => ({
        sourcePath,
        flows: await loadTestSource(sourcePath),
      })),
    );
    for (const { sourcePath, flows } of batchLoaded) {
      for (const flow of flows) {
        loadedFlows.push({ sourcePath, flow });
      }
    }
  }
  return loadedFlows;
}

async function resolveDiscoveredFlowPaths(
  searchTargets: string[],
  input: FlowDiscoveryInput,
  watchRoots: string[],
): Promise<{ ok: true; flowPaths: string[]; stepPaths: string[] } | FlowDiscoveryEarlyExit> {
  let flowPaths = await discoverUniqueFlowPaths(searchTargets);
  if (flowPaths.length === 0) {
    console.log("No flow files found.");
    return { ok: false, success: true, watchRoots };
  }

  const stepPaths = await discoverFeatureStepPaths(searchTargets, flowPaths);
  if (input.changed) {
    const changedResult = applyChangedFlowFilter(flowPaths, stepPaths, input, watchRoots);
    if (!changedResult.ok) return changedResult;
    flowPaths = changedResult.flowPaths;
  }
  if (flowPaths.length === 0) {
    console.log("No flow files found.");
    return { ok: false, success: true, watchRoots };
  }
  return { ok: true, flowPaths, stepPaths };
}

async function loadAndBaseFilterFlows(
  flowPaths: string[],
  stepPaths: string[],
  input: Pick<FlowDiscoveryInput, "tags" | "grep" | "grepInvert" | "platforms" | "stepReloadKey">,
): Promise<LoadedFlowSource[]> {
  if (flowPaths.some((p) => p.endsWith(".feature")) && stepPaths.length > 0) {
    await loadStepFiles(
      stepPaths,
      input.stepReloadKey !== undefined ? { reloadKey: input.stepReloadKey } : undefined,
    );
  }
  const loadedFlows = await loadFlowSourcesConcurrently(flowPaths);
  const filteredFlows = filterFlows(
    loadedFlows.map((l) => l.flow),
    {
      tags: input.tags,
      grep: input.grep,
      grepInvert: input.grepInvert,
      platforms: input.platforms,
    },
  );
  const allowedFlows = new Set(focusFlows(filteredFlows));
  return loadedFlows.filter((l) => allowedFlows.has(l.flow));
}

async function applyChangedSinceFilters(
  filteredLoadedFlows: LoadedFlowSource[],
  input: Pick<FlowDiscoveryInput, "changedSince" | "filters" | "cwd" | "configPath" | "platforms">,
  watchRoots: string[],
): Promise<
  { ok: true; flows: LoadedFlowSource[]; filterSummaries: string[] } | FlowDiscoveryEarlyExit
> {
  if (!input.changedSince) {
    return { ok: true, flows: filteredLoadedFlows, filterSummaries: [] };
  }
  if (!input.filters?.length) {
    console.log(
      `Warning: --changed-since ${input.changedSince} has no effect because spana.config.ts has no \`filters\` — running all flows. Add e.g. \`filters: [pathRuleFilter({ rules: [...] })]\`. See https://spana.antonwester.se/guides/ci-integration/`,
    );
    return { ok: true, flows: filteredLoadedFlows, filterSummaries: [] };
  }
  if (filteredLoadedFlows.length === 0) {
    return { ok: true, flows: filteredLoadedFlows, filterSummaries: [] };
  }

  const { applyTestFilters, buildFilterCandidates, collectGitChanges, formatFilterSummary } =
    await import("../core/filters.js");
  try {
    const cwd = input.cwd ?? process.cwd();
    const changes = collectGitChanges(input.changedSince, cwd);
    const candidates = buildFilterCandidates(filteredLoadedFlows, cwd);
    const result = await applyTestFilters(filteredLoadedFlows, candidates, input.filters, {
      cwd,
      changes,
      ...ifDefined(input.configPath, (value) => ({ configPath: value })),
      platforms: input.platforms,
    });
    const filterSummaries = formatFilterSummary(result.reports);
    for (const line of filterSummaries) {
      console.log(line);
    }
    if (result.kept.length === 0) {
      console.log("All flows were filtered out by --changed-since filters.");
      return { ok: false, success: true, watchRoots };
    }
    return { ok: true, flows: result.kept, filterSummaries };
  } catch (err) {
    console.log(
      `Warning: --changed-since ${input.changedSince} failed (${Predicate.isError(err) ? err.message : String(err)}) — failing open and running all flows.`,
    );
    return { ok: true, flows: filteredLoadedFlows, filterSummaries: [] };
  }
}

async function applyLastFailedFilter(
  filteredLoadedFlows: LoadedFlowSource[],
  outputDir: string,
  watchRoots: string[],
): Promise<{ ok: true; flows: LoadedFlowSource[] } | FlowDiscoveryEarlyExit> {
  const lastRunStatePath = createLastRunStatePath(outputDir);
  const state = await readLastRunState(lastRunStatePath);

  if (!state) {
    console.log(
      "No previous Spana run state found. Run `spana test` once before using --last-failed.",
    );
    return { ok: false, success: true, watchRoots };
  }
  if (state.failedFlowNames.length === 0) {
    console.log("No failed flows were recorded in the last Spana run.");
    return { ok: false, success: true, watchRoots };
  }

  const failedFlowNames = new Set(state.failedFlowNames);
  const narrowed = filteredLoadedFlows.filter((l) => failedFlowNames.has(l.flow.name));
  if (narrowed.length === 0) {
    console.log("No last-failed flows match the current filters.");
    return { ok: false, success: true, watchRoots };
  }

  console.log(`Rerunning ${narrowed.length} flow(s) from the last failed run.`);
  return { ok: true, flows: narrowed };
}

async function applyShardSelection(
  filteredLoadedFlows: LoadedFlowSource[],
  input: Pick<FlowDiscoveryInput, "shard" | "timingsFile" | "passWithNoTests">,
  watchRoots: string[],
): Promise<
  | { ok: true; selectedLoadedFlows: LoadedFlowSource[]; selectedFlows: FlowDefinition[] }
  | FlowDiscoveryEarlyExit
> {
  if (filteredLoadedFlows.length === 0 && !input.shard?.planId && !input.shard?.planOnly) {
    console.log("No flows match the given filters.");
    return { ok: false, success: Boolean(input.passWithNoTests), watchRoots };
  }

  if (!input.shard) {
    return {
      ok: true,
      selectedLoadedFlows: filteredLoadedFlows,
      selectedFlows: filteredLoadedFlows.map((l) => l.flow),
    };
  }

  const shardSelection = await selectShardFlows(filteredLoadedFlows, input.shard, {
    getName: (entry) => entry.flow.name,
    getGroup: (entry) => entry.flow.config.serialGroup,
    timingsFile: input.timingsFile,
  });
  const selectedLoadedFlows = shardSelection.selected;
  const selectedFlows = selectedLoadedFlows.map((l) => l.flow);

  if (input.shard.planOnly) return { ok: false, success: true, watchRoots };
  if (selectedFlows.length === 0) {
    console.log(`No flows assigned to shard ${input.shard.current}/${input.shard.total}.`);
    return { ok: false, success: true, watchRoots };
  }

  const hintsSuffix = shardSelection.hintsSource === "timings-file" ? " from timings file" : "";
  console.log(
    `Running shard ${input.shard.current}/${input.shard.total} (${selectedFlows.length}/${filteredLoadedFlows.length} flow(s), shard plan ${shardSelection.planId}${hintsSuffix})...` +
      "\nEvery shard of this run must print the same shard plan id; if they differ, flows were skipped or run twice.",
  );
  return { ok: true, selectedLoadedFlows, selectedFlows };
}

export async function discoverAndFilterFlows(
  input: FlowDiscoveryInput,
): Promise<FlowDiscoverySuccess | FlowDiscoveryEarlyExit> {
  const searchTargets = input.flowDirs?.length ? input.flowDirs : [input.flowDir];
  const watchRoots = collectSearchWatchRoots(searchTargets, input.configPath);

  const pathResult = await resolveDiscoveredFlowPaths(searchTargets, input, watchRoots);
  if (!pathResult.ok) return pathResult;

  let filteredLoadedFlows = await loadAndBaseFilterFlows(
    pathResult.flowPaths,
    pathResult.stepPaths,
    input,
  );

  const changedSinceResult = await applyChangedSinceFilters(filteredLoadedFlows, input, watchRoots);
  if (!changedSinceResult.ok) return changedSinceResult;
  filteredLoadedFlows = changedSinceResult.flows;

  if (input.lastFailed) {
    const lastFailedResult = await applyLastFailedFilter(
      filteredLoadedFlows,
      input.outputDir,
      watchRoots,
    );
    if (!lastFailedResult.ok) return lastFailedResult;
    filteredLoadedFlows = lastFailedResult.flows;
  }

  const shardResult = await applyShardSelection(filteredLoadedFlows, input, watchRoots);
  if (!shardResult.ok) return shardResult;

  return {
    ok: true,
    selectedLoadedFlows: shardResult.selectedLoadedFlows,
    selectedFlows: shardResult.selectedFlows,
    watchRoots,
    filterSummaries: changedSinceResult.filterSummaries,
  };
}

function escapeTerminalText(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function formatListFlowLine(item: {
  name: string;
  sourcePath: string;
  tags: string[];
  only: boolean;
  skip: boolean;
  fixme: boolean;
}): string {
  const tagsText = item.tags.length > 0 ? ` [${item.tags.map(escapeTerminalText).join(", ")}]` : "";
  const flags = [item.only ? "only" : "", item.skip ? "skip" : "", item.fixme ? "fixme" : ""]
    .filter(Boolean)
    .join(",");
  const flagText = flags ? ` (${flags})` : "";
  return `  • ${escapeTerminalText(item.name)}${tagsText}${flagText} — ${escapeTerminalText(item.sourcePath)}`;
}

export async function handleListOnlyMode(
  discoveryInput: FlowDiscoveryInput,
  jsonOutput: boolean | undefined,
  runStartedAt: number,
  log: (line: string) => void = console.log,
): Promise<RunTestCommandOnceResult> {
  const listed = await discoverAndFilterFlows(discoveryInput);
  if (!listed.ok) {
    return {
      success: listed.success,
      watchRoots: listed.watchRoots,
      summary: emptyTestCommandResult(listed.success, Date.now() - runStartedAt),
    };
  }
  const items = listed.selectedLoadedFlows.map((item) => ({
    name: item.flow.name,
    sourcePath: item.sourcePath,
    tags: item.flow.config.tags ?? [],
    platforms: item.flow.config.platforms ?? discoveryInput.platforms,
    skip: Boolean(item.flow.config.skip),
    fixme: Boolean(item.flow.config.fixme),
    only: Boolean(item.flow.config.only),
  }));
  if (jsonOutput) {
    log(JSON.stringify({ count: items.length, flows: items }, null, 2));
  } else {
    log(`Found ${items.length} flow(s):`);
    for (const item of items) {
      log(formatListFlowLine(item));
    }
  }
  return {
    success: true,
    watchRoots: listed.watchRoots,
    summary: emptyTestCommandResult(true, Date.now() - runStartedAt),
  };
}
