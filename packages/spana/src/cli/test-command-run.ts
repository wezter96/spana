import { ifDefined } from "../core/compact.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import type { TestResult } from "../core/engine.js";
import { collectTransitiveImports } from "../core/filters.js";
import { createFinalizerScope } from "../core/finalizer-scope.js";
import { waitForLiveProcessesToExit } from "../core/live-processes.js";
import { checkResultCacheWithFtlc, findFtlcBinary } from "../core/ftlc-accel.js";
import { orchestrate, type PlatformConfig } from "../core/orchestrator.js";
import {
  computeFlowCacheKey,
  createFlowCacheKeyMemo,
  createFlowResultCache,
  hashFileContent,
} from "../core/result-cache.js";
import { writeWorkerProcessReport } from "../core/worker-pool.js";
import type { DiscoveredDevice } from "../device/discover.js";
import { formatError } from "../errors.js";
import type { Reporter } from "../report/types.js";
import { createQueuedFlowClaimer } from "./queued-flows.js";
import {
  speculativelyPrelaunchWebBrowser,
  willPrelaunchLocalWeb,
  type PrelaunchedWebBrowser,
} from "../runtime/web-prelaunch.js";
import type { RuntimeHandle } from "../runtime/types.js";
import { startSharedWebServers } from "../runtime/web-server.js";
import type { AppiumExecutionConfig, ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import { capWorkersAtFlows } from "./default-workers.js";
import {
  buildLastRunState,
  createLastRunStatePath,
  extractDurationHints,
  readDurationHintsFile,
  readLastRunState,
  writeTimingsFileBestEffort,
  writeLastRunState,
} from "./iteration.js";
import {
  reportToCloudProvider,
  resolveAppiumSessionSetup,
  resolveTargetDevice,
  type CloudHelper,
} from "./test-command-devices.js";
import {
  discoverAndFilterFlows,
  handleListOnlyMode,
  type FlowDiscoveryInput,
} from "./test-command-discovery.js";
import { tryRunMultiProcessMode } from "./test-command-multiprocess.js";
import { resolveProcessPool } from "./test-command-types.js";
import {
  buildParallelPlatformConfigs,
  buildSerialPlatformConfigs,
} from "./test-command-platforms.js";
import {
  configureReporterFlowCounts,
  createResultHandler,
  finalizeWebPerfProfile,
  setupReporters,
} from "./test-command-reporters.js";
import {
  createResultRedactor,
  emptyTestCommandResult,
  resolveEffectivePlatforms,
  resolveRawCliFlowPaths,
  resolveReporterNames,
  summarizeTestResults,
  type LoadedFlowSource,
  type RunTestCommandOnceResult,
  type TestCommandOptions,
} from "./test-command-types.js";
import { collectWatchRoots } from "./watch-mode.js";

async function closePrelaunchedWeb(
  prelaunchedWeb: PrelaunchedWebBrowser | undefined,
): Promise<void> {
  if (!prelaunchedWeb?.ownsBrowser) return;
  await prelaunchedWeb.browserPromise.then((b) => b?.close?.()).catch(() => {});
  await prelaunchedWeb.cdpBrowserPromise?.then((h) => h.close()).catch(() => {});
}

async function discoverSingleProcessInputs(params: {
  discoveryInput: FlowDiscoveryInput;
  outputDir: string;
  resolvedTimingsFile?: string | undefined;
  prelaunchedWeb?: PrelaunchedWebBrowser | undefined;
  runStartedAt: number;
}) {
  let flowResult;
  let priorRunState;
  let externalTimingsHints: Record<string, number> = {};
  try {
    [flowResult, priorRunState, externalTimingsHints] = await Promise.all([
      discoverAndFilterFlows(params.discoveryInput),
      readLastRunState(createLastRunStatePath(params.outputDir)),
      params.resolvedTimingsFile
        ? readDurationHintsFile(params.resolvedTimingsFile)
        : Promise.resolve({}),
    ]);
  } catch (err) {
    await closePrelaunchedWeb(params.prelaunchedWeb);
    throw err;
  }

  if (!flowResult.ok) {
    await closePrelaunchedWeb(params.prelaunchedWeb);
    return {
      ok: false as const,
      earlyResult: {
        success: flowResult.success,
        watchRoots: flowResult.watchRoots,
        summary: emptyTestCommandResult(flowResult.success, Date.now() - params.runStartedAt),
      },
    };
  }

  return {
    ok: true as const,
    selectedLoadedFlows: flowResult.selectedLoadedFlows,
    selectedFlows: flowResult.selectedFlows,
    watchRoots: flowResult.watchRoots,
    filterSummaries: flowResult.filterSummaries,
    durationHintsMs: {
      ...externalTimingsHints,
      ...extractDurationHints(priorRunState),
    },
  };
}

async function writeLastRunStateBestEffort(
  outputDir: string,
  flowDir: string,
  platforms: Platform[],
  results: TestResult[],
  sourcePathsByFlowName: Map<string, string>,
): Promise<void> {
  const iterationStatePath = createLastRunStatePath(outputDir);
  try {
    await writeLastRunState(
      iterationStatePath,
      buildLastRunState({ flowDir, platforms, results, sourcePathsByFlowName }),
    );
  } catch (error) {
    console.log(
      `Warning: Failed to update last run state at ${iterationStatePath}: ${formatError(error)}`,
    );
  }
}

async function updateImpactMapBestEffort(
  results: TestResult[],
  sourcePathsByFlowName: Map<string, string>,
): Promise<void> {
  try {
    const { mergeImpactMap } = await import("../core/impact-map.js");
    const mapPath = mergeImpactMap(results, sourcePathsByFlowName, process.cwd());
    console.log(`Impact map updated: ${mapPath}`);
  } catch (error) {
    console.log(`Warning: Failed to update the impact map: ${formatError(error)}`);
  }
}

export async function persistSingleProcessArtifacts(params: {
  opts: TestCommandOptions;
  outputDir: string;
  flowDir: string;
  platforms: Platform[];
  results: TestResult[];
  selectedLoadedFlows: LoadedFlowSource[];
  resolvedWriteTimingsFile?: string | undefined;
  interrupted?: boolean;
}): Promise<void> {
  const sourcePathsByFlowName = new Map(
    params.selectedLoadedFlows.map((loaded) => [loaded.flow.name, loaded.sourcePath]),
  );
  if (!params.interrupted) {
    await writeLastRunStateBestEffort(
      params.outputDir,
      params.flowDir,
      params.platforms,
      params.results,
      sourcePathsByFlowName,
    );
  }
  // Worker processes record; the parent, which has every result, writes the map once.
  if (params.opts.recordImpact && !process.env.SPANA_WORKER_PROCESS) {
    await updateImpactMapBestEffort(params.results, sourcePathsByFlowName);
  }
  if (params.resolvedWriteTimingsFile) {
    await writeTimingsFileBestEffort(params.resolvedWriteTimingsFile, params.results);
  }
}

export interface SignalCleanupOptions {
  readonly exit?: (code: number) => void;
  readonly timeoutMs?: number;
}

export function registerSignalCleanup(
  cleanupScope: ReturnType<typeof createFinalizerScope>,
  runtimes: RuntimeHandle[],
  cleanupRuntime: (runtime: RuntimeHandle) => Promise<void>,
  options: SignalCleanupOptions = {},
): { interrupted: () => boolean; unregister: () => void } {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = options.timeoutMs ?? 5_000;
  let interrupted = false;
  let finished = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (timeout) clearTimeout(timeout);
    exit(1);
  };
  const handleSignal = () => {
    if (interrupted) {
      finish();
      return;
    }
    interrupted = true;
    // Do not exit synchronously: later signal listeners still have to signal their children.
    const runtimeCleanups = runtimes.map(cleanupRuntime);
    timeout = setTimeout(finish, timeoutMs);
    void Promise.allSettled([
      cleanupScope.close(),
      ...runtimeCleanups,
      waitForLiveProcessesToExit(),
    ]).then(finish);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  return {
    interrupted: () => interrupted,
    unregister: () => {
      process.removeListener("SIGINT", handleSignal);
      process.removeListener("SIGTERM", handleSignal);
      if (timeout) clearTimeout(timeout);
    },
  };
}

interface SingleProcessExecutionParams {
  opts: TestCommandOptions;
  config: ProvConfig;
  configPath?: string | undefined;
  configDir: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
  platforms: Platform[];
  targetDevice: DiscoveredDevice | null;
  flowDir: string;
  outputDir: string;
  reporterNames: string;
  resolvedWriteTimingsFile?: string | undefined;
  prelaunchedWeb?: PrelaunchedWebBrowser | undefined;
  selectedLoadedFlows: LoadedFlowSource[];
  selectedFlows: FlowDefinition[];
  watchRoots: string[];
  filterSummaries: string[];
  durationHintsMs: Record<string, number>;
  runStartedAt: number;
}

async function buildSingleProcessPlatformConfigs(params: {
  opts: TestCommandOptions;
  config: ProvConfig;
  platforms: Platform[];
  selectedFlowCount: number;
  runtimes: RuntimeHandle[];
  executionMode: string;
  appiumUrl: string | undefined;
  appiumConfig: AppiumExecutionConfig;
  cloudHelper: CloudHelper | undefined;
  targetDevice: DiscoveredDevice | null;
  resolveFromConfig: (p: string) => string;
  prelaunchedWeb?: PrelaunchedWebBrowser | undefined;
}): Promise<PlatformConfig[]> {
  if (params.opts.parallel || params.opts.workers || params.opts.devices) {
    return buildParallelPlatformConfigs(
      params.platforms,
      capWorkersAtFlows(params.opts, params.selectedFlowCount),
      params.config,
      params.runtimes,
      params.resolveFromConfig,
      params.prelaunchedWeb,
    );
  }
  return buildSerialPlatformConfigs(
    params.platforms,
    params.opts,
    params.config,
    params.runtimes,
    params.executionMode,
    params.appiumUrl,
    params.appiumConfig,
    params.cloudHelper,
    params.targetDevice,
    params.resolveFromConfig,
    params.prelaunchedWeb,
  );
}

function notifySingleProcessReporters(
  reporters: Reporter[],
  result: Awaited<ReturnType<typeof orchestrate>>,
  redactedResults: TestResult[],
  platforms: Platform[],
  cachedPassedCount = 0,
): void {
  for (const reporter of reporters) {
    reporter.onRunComplete({
      total: redactedResults.length,
      passed: result.passed + cachedPassedCount,
      failed: result.failed,
      skipped: result.skipped,
      flaky: result.flaky,
      durationMs: result.totalDurationMs,
      ...ifDefined(result.platformDurations, (value) => ({ platformDurations: value })),
      results: redactedResults,
      platforms,
      ...ifDefined(result.bailedOut, (value) => ({ bailedOut: value })),
      ...ifDefined(result.bailLimit, (value) => ({ bailLimit: value })),
      ...ifDefined(result.workerStats, (value) => ({ workerStats: value })),
    });
  }
}

async function orchestrateSingleProcessFlows(params: {
  opts: TestCommandOptions;
  config: ProvConfig;
  selectedFlows: FlowDefinition[];
  platformConfigs: PlatformConfig[];
  reporters: Reporter[];
  redactResult: <T extends TestResult>(r: T) => T;
  redactor: { redact: (value: string) => string };
  durationHintsMs: Record<string, number>;
}) {
  const { opts, config, selectedFlows, platformConfigs, reporters } = params;
  const remoteQueue = process.env.SPANA_QUEUE_URL
    ? createQueuedFlowClaimer(process.env.SPANA_QUEUE_URL, selectedFlows)
    : undefined;
  const onResult = createResultHandler(reporters, params.redactResult, params.redactor, opts);
  const parallelPlatforms =
    opts.parallel || config.parallelPlatforms || Boolean(opts.workers) || Boolean(opts.devices);
  return orchestrate(selectedFlows, platformConfigs, {
    retries: opts.retries ?? config.defaults?.retries ?? 0,
    retryDelay: config.defaults?.retryDelay ?? 0,
    ...ifDefined(opts.bail, (defined) => ({ bail: defined })),
    ...ifDefined(
      Object.keys(params.durationHintsMs).length > 0 ? params.durationHintsMs : undefined,
      (defined) => ({ durationHintsMs: defined }),
    ),
    ...ifDefined(remoteQueue?.claim, (defined) => ({ claimNextWorkUnit: defined })),
    releaseWorkUnit: remoteQueue?.release,
    scheduling: config.scheduling,
    parallelPlatforms,
    onFlowStart(name, platform, workerName) {
      for (const reporter of reporters) {
        reporter.onFlowStart?.(name, platform, workerName);
      }
    },
    onResult(result) {
      remoteQueue?.onResult(result);
      onResult(result);
    },
  });
}

function readSpanaPackageVersion(): string {
  try {
    const pkgRaw: unknown = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    if (
      typeof pkgRaw === "object" &&
      pkgRaw !== null &&
      "version" in pkgRaw &&
      typeof pkgRaw.version === "string"
    ) {
      return pkgRaw.version;
    }
  } catch {
    // default version
  }
  return "0.0.0";
}

function buildFlowPathMap(
  selectedLoadedFlows: SingleProcessExecutionParams["selectedLoadedFlows"],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const src of selectedLoadedFlows) {
    map.set(src.flow.name, src.sourcePath);
  }
  return map;
}

function resolveResultCacheWithFtlc(args: {
  ftlcBin: string;
  resultCache: NonNullable<ReturnType<typeof createFlowResultCache>>;
  params: SingleProcessExecutionParams;
  flowPathByName: Map<string, string>;
  configDigest: string;
  lockfileDigest: string;
  spanaVersion: string;
  extraWatchFiles: string[];
  cacheKeys: Map<string, string>;
  cachedResults: TestResult[];
}): FlowDefinition[] | null {
  const {
    ftlcBin,
    resultCache,
    params,
    flowPathByName,
    configDigest,
    lockfileDigest,
    spanaVersion,
    extraWatchFiles,
    cacheKeys,
    cachedResults,
  } = args;
  const { config, platforms, selectedFlows } = params;
  const rcConfig = config.execution?.resultCache;
  const importSpecsMemo = new Map<string, string[]>();
  const resolvedImportsMemo = new Map<string, string[]>();
  const manifestFlows: Array<{
    name: string;
    platform: string;
    file: string;
    watchFiles?: string[];
  }> = [];
  const pairMeta: Array<{ flow: FlowDefinition; platform: Platform }> = [];

  for (const flow of selectedFlows) {
    const rawFlowFile = flowPathByName.get(flow.name) ?? "";
    const absFlow = rawFlowFile ? resolve(rawFlowFile) : "";
    let imports = absFlow ? resolvedImportsMemo.get(absFlow) : undefined;
    if (!imports) {
      const flowDir = absFlow ? dirname(absFlow) : "";
      imports =
        absFlow && existsSync(absFlow)
          ? Array.from(collectTransitiveImports(absFlow, flowDir, 8, importSpecsMemo))
              .map((p) => resolve(flowDir, p))
              .toSorted()
          : [];
      if (absFlow) resolvedImportsMemo.set(absFlow, imports);
    }
    for (const platform of platforms) {
      pairMeta.push({ flow, platform });
      manifestFlows.push({
        name: flow.name,
        platform,
        file: absFlow,
        ...(imports.length > 0 ? { watchFiles: imports } : {}),
      });
    }
  }

  const checked = checkResultCacheWithFtlc(
    {
      cacheDir: resultCache.dir,
      configDigest,
      lockfileDigest,
      spanaVersion,
      ...(config.execution?.web?.engine ? { engine: config.execution.web.engine } : {}),
      ...(config.execution?.web?.browser ? { browser: config.execution.web.browser } : {}),
      ...(rcConfig?.seedKey ? { seedKey: rcConfig.seedKey } : {}),
      maxAgeMs: resultCache.maxAgeMs,
      includeKeys: true,
      ...(extraWatchFiles.length > 0 ? { sharedWatchFiles: extraWatchFiles } : {}),
      flows: manifestFlows,
    },
    ftlcBin,
  );
  if (!checked?.keys || checked.keys.length !== pairMeta.length) return null;

  const hitSet = new Set(checked.hitIndices ?? []);
  const missedFlowNames = new Set<string>();
  for (let i = 0; i < pairMeta.length; i++) {
    const meta = pairMeta[i];
    const key = checked.keys[i];
    if (!meta || !key) continue;
    cacheKeys.set(`${meta.platform}:${meta.flow.name}`, key);
    if (hitSet.has(i)) {
      cachedResults.push({
        name: meta.flow.name,
        platform: meta.platform,
        status: "passed",
        durationMs: 0,
        steps: [],
      });
    } else {
      missedFlowNames.add(meta.flow.name);
    }
  }
  return selectedFlows.filter((f) => missedFlowNames.has(f.name));
}

function resolveResultCacheFallback(args: {
  resultCache: NonNullable<ReturnType<typeof createFlowResultCache>>;
  params: SingleProcessExecutionParams;
  flowPathByName: Map<string, string>;
  configDigest: string;
  lockfileDigest: string;
  spanaVersion: string;
  extraWatchFiles: string[];
  cacheKeys: Map<string, string>;
  cachedResults: TestResult[];
}): FlowDefinition[] {
  const {
    resultCache,
    params,
    flowPathByName,
    configDigest,
    lockfileDigest,
    spanaVersion,
    extraWatchFiles,
    cacheKeys,
    cachedResults,
  } = args;
  const { config, platforms, selectedFlows } = params;
  const rcConfig = config.execution?.resultCache;
  const memo = createFlowCacheKeyMemo();
  const uncached: FlowDefinition[] = [];

  for (const flow of selectedFlows) {
    const flowFile = flowPathByName.get(flow.name) ?? "";
    let allCached = true;
    for (const platform of platforms) {
      const key = computeFlowCacheKey(
        {
          flowName: flow.name,
          flowFile,
          platform,
          engine: config.execution?.web?.engine,
          browser: config.execution?.web?.browser,
          configDigest,
          lockfileDigest,
          spanaVersion,
          seedKey: rcConfig?.seedKey,
          extraFiles: extraWatchFiles,
        },
        memo,
      );
      cacheKeys.set(`${platform}:${flow.name}`, key);
      if (resultCache.get(key)) {
        cachedResults.push({
          name: flow.name,
          platform,
          status: "passed",
          durationMs: 0,
          steps: [],
        });
      } else {
        allCached = false;
      }
    }
    if (!allCached) uncached.push(flow);
  }
  return uncached;
}

function partitionFlowsByResultCache(
  resultCache: NonNullable<ReturnType<typeof createFlowResultCache>>,
  params: SingleProcessExecutionParams,
): { cacheKeys: Map<string, string>; cachedResults: TestResult[]; flowsToRun: FlowDefinition[] } {
  const { config, platforms, selectedFlows } = params;
  const rcConfig = config.execution?.resultCache;
  const configDigest = params.configPath ? hashFileContent(params.configPath) : "none";
  const lockCandidates = ["bun.lock", "package-lock.json", "pnpm-lock.yaml"];
  const lockPath = lockCandidates
    .map((f) => resolve(params.configDir, f))
    .find((p) => existsSync(p));
  const lockfileDigest = lockPath ? hashFileContent(lockPath) : "none";
  const spanaVersion = readSpanaPackageVersion();
  const flowPathByName = buildFlowPathMap(params.selectedLoadedFlows);
  const extraWatchFiles = rcConfig?.watchFiles?.map((p) => params.resolveFromConfig(p)) ?? [];
  const cacheKeys = new Map<string, string>();
  const cachedResults: TestResult[] = [];
  const ftlcBin =
    config.execution?.ftlc?.enabled === false
      ? undefined
      : findFtlcBinary(config.execution?.ftlc?.binaryPath);

  const shared = {
    resultCache,
    params,
    flowPathByName,
    configDigest,
    lockfileDigest,
    spanaVersion,
    extraWatchFiles,
    cacheKeys,
    cachedResults,
  };
  const ftlcFlows =
    ftlcBin && platforms.length > 0 && selectedFlows.length > 0
      ? resolveResultCacheWithFtlc({ ...shared, ftlcBin })
      : null;
  const flowsToRun = ftlcFlows ?? resolveResultCacheFallback(shared);
  return { cacheKeys, cachedResults, flowsToRun };
}

function storePassedCacheResults(
  resultCache: ReturnType<typeof createFlowResultCache> | null,
  cacheKeys: Map<string, string>,
  results: TestResult[],
): void {
  if (!resultCache) return;
  for (const r of results) {
    const key = cacheKeys.get(`${r.platform}:${r.name}`);
    if (key && r.status === "passed") resultCache.set(key, r);
  }
}

async function reportAllCachedRun(
  params: SingleProcessExecutionParams,
  cachedResults: TestResult[],
): Promise<RunTestCommandOnceResult> {
  const { opts, config, platforms } = params;
  await closePrelaunchedWeb(params.prelaunchedWeb);
  const { redactor, reporters } = await setupReporters(
    params.reporterNames,
    config,
    params.resolveFromConfig,
    undefined,
    opts,
    params.filterSummaries,
  );
  configureReporterFlowCounts(reporters, platforms, cachedResults.length);
  const redactResult = createResultRedactor(redactor, true);
  const redactedCached = cachedResults.map(redactResult);
  for (const reporter of reporters) {
    reporter.onRunComplete({
      total: redactedCached.length,
      passed: redactedCached.length,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 0,
      results: redactedCached,
      platforms,
    });
  }
  console.log(
    `Result cache: ${redactedCached.length}/${redactedCached.length} flow(s) unchanged — skipped launch (0 ms).`,
  );
  return {
    success: true,
    watchRoots: params.watchRoots,
    summary: summarizeTestResults(redactedCached, 0, true),
  };
}

function isFtlcBatchCandidate(
  params: SingleProcessExecutionParams,
  flowsToRun: FlowDefinition[],
): boolean {
  const { config, platforms } = params;
  if (config.execution?.ftlc?.enabled === false) return false;
  if (platforms.length !== 1 || platforms[0] !== "web" || flowsToRun.length === 0) return false;
  if (!flowsToRun.every((f) => f.compiledPlan !== undefined)) return false;
  return (
    config.execution?.ftlc?.enabled === true ||
    Boolean(findFtlcBinary(config.execution?.ftlc?.binaryPath))
  );
}

async function tryRunFtlcBatchFastPath(args: {
  params: SingleProcessExecutionParams;
  flowsToRun: FlowDefinition[];
  resultCache: ReturnType<typeof createFlowResultCache> | null;
  cacheKeys: Map<string, string>;
  cachedResults: TestResult[];
}): Promise<RunTestCommandOnceResult | null> {
  const { params, flowsToRun, resultCache, cacheKeys, cachedResults } = args;
  if (!isFtlcBatchCandidate(params, flowsToRun)) return null;

  const { opts, config, platforms, outputDir } = params;
  const { areFlowsFtlcEligible, isFtlcBatchConfigEligible, runFtlcBatchFlows } =
    await import("./ftlc-runner.js");
  if (!isFtlcBatchConfigEligible(opts, config, platforms) || !areFlowsFtlcEligible(flowsToRun)) {
    return null;
  }

  const ftlcOutcome = await runFtlcBatchFlows({
    opts,
    config,
    configDir: params.configDir,
    flows: flowsToRun,
    prelaunchedWeb: params.prelaunchedWeb,
  });
  if (ftlcOutcome?.kind === "unavailable" && ftlcOutcome.required) {
    await closePrelaunchedWeb(params.prelaunchedWeb);
    console.error(ftlcOutcome.message);
    return {
      success: false,
      watchRoots: params.watchRoots,
      summary: emptyTestCommandResult(false, Date.now() - params.runStartedAt),
    };
  }
  if (ftlcOutcome?.kind !== "ran") return null;

  storePassedCacheResults(resultCache, cacheKeys, ftlcOutcome.results);
  const allResults =
    cachedResults.length > 0 ? [...cachedResults, ...ftlcOutcome.results] : ftlcOutcome.results;
  const { redactor, reporters } = await setupReporters(
    params.reporterNames,
    config,
    params.resolveFromConfig,
    undefined,
    opts,
    params.filterSummaries,
  );
  configureReporterFlowCounts(reporters, platforms, flowsToRun.length);
  const redactResult = createResultRedactor(redactor, true);
  const redactedResults = allResults.map(redactResult);
  for (const reporter of reporters) {
    reporter.onRunComplete({
      total: redactedResults.length,
      passed: ftlcOutcome.passed + cachedResults.length,
      failed: ftlcOutcome.failed,
      skipped: 0,
      flaky: 0,
      durationMs: ftlcOutcome.totalDurationMs,
      results: redactedResults,
      platforms,
      ...(ftlcOutcome.bailedOut
        ? { bailedOut: true, ...(opts.bail !== undefined ? { bailLimit: opts.bail } : {}) }
        : {}),
    });
  }
  await writeWorkerProcessReport(redactedResults);
  await persistSingleProcessArtifacts({
    opts,
    outputDir,
    flowDir: params.flowDir,
    platforms,
    results: ftlcOutcome.results,
    selectedLoadedFlows: params.selectedLoadedFlows,
    resolvedWriteTimingsFile: params.resolvedWriteTimingsFile,
  });
  const overallSuccess = ftlcOutcome.failed === 0;
  return {
    success: overallSuccess,
    watchRoots: params.watchRoots,
    summary: summarizeTestResults(redactedResults, ftlcOutcome.totalDurationMs, overallSuccess),
  };
}

async function writeOptionalSuiteFilmstrip(
  config: ProvConfig,
  redactedResults: TestResult[],
  outputDir: string,
): Promise<void> {
  if (!config.artifacts?.stepFrames?.enabled || process.env.SPANA_WORKER_PROCESS) return;
  const { writeSuiteFilmstrip } = await import("../core/step-filmstrip.js");
  const written = await writeSuiteFilmstrip(redactedResults, outputDir, {
    ...ifDefined(config.artifacts.stepFrames.appLabel, (defined) => ({ appLabel: defined })),
    ...ifDefined(config.artifacts.stepFrames.exportMp4, (defined) => ({ exportMp4: defined })),
  });
  if (written) {
    console.log(
      `Filmstrip: ${written.manifest.totalFrames} frames (${written.manifest.dedupedFrames} deduped) → ${written.htmlPath}`,
    );
  }
}

async function executeSingleProcessRun(
  params: SingleProcessExecutionParams,
): Promise<RunTestCommandOnceResult> {
  const { opts, config, executionMode, platforms, selectedFlows, outputDir } = params;
  const rcConfig = config.execution?.resultCache;
  const useResultCache =
    Boolean(rcConfig?.enabled) && !opts.updateBaselines && !process.env.SPANA_WORKER_PROCESS;
  const resultCache = useResultCache ? createFlowResultCache(rcConfig) : null;
  let cacheKeys = new Map<string, string>();
  let cachedResults: TestResult[] = [];
  let flowsToRun = selectedFlows;

  if (resultCache) {
    const partitioned = partitionFlowsByResultCache(resultCache, params);
    cacheKeys = partitioned.cacheKeys;
    cachedResults = partitioned.cachedResults;
    flowsToRun = partitioned.flowsToRun;
    if (flowsToRun.length === 0) {
      return reportAllCachedRun(params, cachedResults);
    }
    if (cachedResults.length > 0) {
      console.log(
        `Result cache: ${cachedResults.length} hit(s), running ${flowsToRun.length} uncached flow(s)...\n`,
      );
    }
  }

  const ftlcResult = await tryRunFtlcBatchFastPath({
    params,
    flowsToRun,
    resultCache,
    cacheKeys,
    cachedResults,
  });
  if (ftlcResult) return ftlcResult;

  console.log(`Running ${flowsToRun.length} flow(s) on ${platforms.join(", ")}...\n`);

  const runtimes: RuntimeHandle[] = [];
  const runtimeCleanups = new Map<RuntimeHandle, Promise<void>>();
  const cleanupRuntime = (runtime: RuntimeHandle) => {
    const existing = runtimeCleanups.get(runtime);
    if (existing) return existing;
    let cleanup: Promise<void>;
    try {
      cleanup = runtime.cleanup();
    } catch {
      cleanup = Promise.resolve();
    }
    runtimeCleanups.set(runtime, cleanup);
    return cleanup;
  };
  const cleanupScope = createFinalizerScope();
  const signalCleanup = registerSignalCleanup(cleanupScope, runtimes, cleanupRuntime);

  let platformConfigsBuilt = false;
  try {
    const startedServers = await startSharedWebServers(config.webServer, params.configDir);
    cleanupScope.add(() => startedServers.stopAll());

    const { appiumConfig, appiumUrl, cloudHelper, shouldReportToProvider } =
      await resolveAppiumSessionSetup(opts, config, executionMode, (fn) => cleanupScope.add(fn));
    const platformConfigs = await buildSingleProcessPlatformConfigs({
      opts,
      config,
      platforms,
      selectedFlowCount: selectedFlows.length,
      runtimes,
      executionMode,
      appiumUrl,
      appiumConfig,
      cloudHelper,
      targetDevice: params.targetDevice,
      resolveFromConfig: params.resolveFromConfig,
      prelaunchedWeb: params.prelaunchedWeb,
    });
    platformConfigsBuilt = true;

    const { redactor, reporters } = await setupReporters(
      params.reporterNames,
      config,
      params.resolveFromConfig,
      appiumUrl,
      opts,
      params.filterSummaries,
    );
    configureReporterFlowCounts(reporters, platforms, flowsToRun.length);

    const redactResult = createResultRedactor(redactor, true);
    const result = await orchestrateSingleProcessFlows({
      opts,
      config,
      selectedFlows: flowsToRun,
      platformConfigs,
      reporters,
      redactResult,
      redactor,
      durationHintsMs: params.durationHintsMs,
    });

    if (!signalCleanup.interrupted()) {
      storePassedCacheResults(resultCache, cacheKeys, result.results);
    }
    const allResults =
      cachedResults.length > 0 ? [...cachedResults, ...result.results] : result.results;
    const redactedResults = allResults.map(redactResult);
    notifySingleProcessReporters(
      reporters,
      result,
      redactedResults,
      platforms,
      cachedResults.length,
    );
    await writeWorkerProcessReport(redactedResults);
    const webPerfOutcome = await finalizeWebPerfProfile(redactedResults, config, outputDir);
    await writeOptionalSuiteFilmstrip(config, redactedResults, outputDir);
    await persistSingleProcessArtifacts({
      opts,
      outputDir,
      flowDir: params.flowDir,
      platforms,
      results: result.results,
      selectedLoadedFlows: params.selectedLoadedFlows,
      resolvedWriteTimingsFile: params.resolvedWriteTimingsFile,
      interrupted: signalCleanup.interrupted(),
    });

    if (!signalCleanup.interrupted() && shouldReportToProvider && appiumUrl) {
      await reportToCloudProvider(runtimes, appiumUrl, result, platforms);
    }

    const overallSuccess =
      result.failed === 0 && !webPerfOutcome.budgetFailed && !signalCleanup.interrupted();
    return {
      success: overallSuccess,
      watchRoots: params.watchRoots,
      summary: summarizeTestResults(redactedResults, result.totalDurationMs, overallSuccess),
    };
  } finally {
    if (!platformConfigsBuilt) await closePrelaunchedWeb(params.prelaunchedWeb);
    await Promise.allSettled(runtimes.map(cleanupRuntime));
    await cleanupScope.close();
    signalCleanup.unregister();
  }
}

function buildFlowDiscoveryInput(params: {
  opts: TestCommandOptions;
  config: ProvConfig;
  flowDir: string;
  flowDirs: string[];
  workDir: string;
  configPath?: string | undefined;
  platforms: Platform[];
  resolvedTimingsFile?: string | undefined;
  outputDir: string;
  stepReloadKey?: string | undefined;
}): FlowDiscoveryInput {
  return {
    flowDir: params.flowDir,
    flowDirs: params.flowDirs,
    cwd: params.workDir,
    configPath: params.configPath,
    ...ifDefined(params.stepReloadKey, (value) => ({ stepReloadKey: value })),
    tags: params.opts.tags,
    grep: params.opts.grep,
    grepInvert: params.opts.grepInvert,
    passWithNoTests: params.opts.passWithNoTests,
    platforms: params.platforms,
    shard: params.opts.shard,
    timingsFile: params.resolvedTimingsFile,
    lastFailed: params.opts.lastFailed,
    changed: params.opts.changed,
    changedSince: params.opts.changedSince,
    filters: params.config.filters,
    outputDir: params.outputDir,
  };
}

function resolveStandardRunPaths(
  opts: TestCommandOptions,
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
) {
  const workDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const rawCliPaths = resolveRawCliFlowPaths(opts);
  const defaultFlowDir = resolveFromConfig(config.flowDir ?? "./flows");
  const flowDirs =
    rawCliPaths.length > 0 ? rawCliPaths.map((p) => resolve(workDir, p)) : [defaultFlowDir];
  return {
    workDir,
    rawCliPaths,
    flowDirs,
    flowDir: flowDirs[0] ?? defaultFlowDir,
    outputDir: config.artifacts?.outputDir ?? resolveFromConfig("./spana-output"),
    resolvedTimingsFile: opts.timingsFile
      ? resolve(workDir, opts.timingsFile)
      : config.defaults?.timingsFile,
    resolvedWriteTimingsFile: opts.writeTimingsFile
      ? resolve(workDir, opts.writeTimingsFile)
      : undefined,
  };
}

async function resolveDeviceForStandardRun(
  deviceId: string | undefined,
  platforms: Platform[],
  cliPlatforms: Platform[],
  flowDir: string,
  configPath: string | undefined,
  runStartedAt: number,
): Promise<
  | { ok: true; device: DiscoveredDevice | null }
  | { ok: false; earlyResult: RunTestCommandOnceResult }
> {
  if (!deviceId) return { ok: true, device: null };
  const deviceResult = await resolveTargetDevice(deviceId, platforms, cliPlatforms);
  if (!deviceResult.ok) {
    return {
      ok: false,
      earlyResult: {
        success: deviceResult.success,
        watchRoots: collectWatchRoots(flowDir, configPath),
        summary: emptyTestCommandResult(deviceResult.success, Date.now() - runStartedAt),
      },
    };
  }
  platforms.length = 0;
  platforms.push(...deviceResult.platforms);
  return { ok: true, device: deviceResult.device };
}

export async function runStandardFlowExecution(params: {
  opts: TestCommandOptions;
  config: ProvConfig;
  configPath?: string | undefined;
  configDir: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
  runStartedAt: number;
  prelaunchedWeb: PrelaunchedWebBrowser | undefined;
  stepReloadKey?: string | undefined;
}): Promise<RunTestCommandOnceResult> {
  const { opts, config, configPath, configDir, executionMode, resolveFromConfig, runStartedAt } =
    params;
  const platforms = resolveEffectivePlatforms(opts.platforms, config.platforms);
  const paths = resolveStandardRunPaths(opts, config, resolveFromConfig);
  const discoveryInput = buildFlowDiscoveryInput({
    opts,
    config,
    ...paths,
    ...ifDefined(configPath, (defined) => ({ configPath: defined })),
    ...ifDefined(params.stepReloadKey, (defined) => ({ stepReloadKey: defined })),
    platforms,
  });

  if (opts.shard?.planOnly) {
    const found = await discoverAndFilterFlows(discoveryInput);
    const success = found.ok || found.success;
    return {
      success,
      watchRoots: found.watchRoots,
      summary: emptyTestCommandResult(success, Date.now() - runStartedAt),
    };
  }
  if (opts.listOnly) {
    return handleListOnlyMode(discoveryInput, opts.json, runStartedAt);
  }

  const deviceResolution = await resolveDeviceForStandardRun(
    opts.device,
    platforms,
    opts.platforms,
    paths.flowDir,
    configPath,
    runStartedAt,
  );
  if (!deviceResolution.ok) return deviceResolution.earlyResult;

  const reporterNames = resolveReporterNames(opts.reporter, config.reporters);
  const canTryFtlcOverMultiProcess =
    config.execution?.ftlc?.enabled !== false &&
    platforms.length === 1 &&
    platforms[0] === "web" &&
    config.execution?.web?.headless !== false &&
    !config.execution?.web?.cdpPipe &&
    !opts.filmstrip &&
    !opts.trace &&
    !opts.profile &&
    !opts.jsCoverage &&
    !opts.recordImpact &&
    !opts.virtualClock &&
    !opts.debugOnFailure &&
    !config.artifacts?.stepFrames?.enabled &&
    !config.artifacts?.trace &&
    !config.artifacts?.har &&
    (!config.artifacts?.video || config.artifacts.video === "off") &&
    !config.profiling?.enabled &&
    !config.defaults?.virtualClock &&
    (opts.retries ?? config.defaults?.retries ?? 0) === 0 &&
    Boolean(resolveProcessPool(opts, config)) &&
    (config.execution?.ftlc?.enabled === true ||
      Boolean(findFtlcBinary(config.execution?.ftlc?.binaryPath)));

  if (canTryFtlcOverMultiProcess) {
    const preDiscovered = await discoverSingleProcessInputs({
      discoveryInput,
      outputDir: paths.outputDir,
      resolvedTimingsFile: paths.resolvedTimingsFile,
      prelaunchedWeb: params.prelaunchedWeb,
      runStartedAt,
    });
    if (!preDiscovered.ok) return preDiscovered.earlyResult;
    if (
      preDiscovered.selectedFlows.length > 0 &&
      preDiscovered.selectedFlows.every((f) => f.compiledPlan !== undefined)
    ) {
      return executeSingleProcessRun({
        opts,
        config,
        configPath,
        configDir,
        executionMode,
        resolveFromConfig,
        platforms,
        targetDevice: deviceResolution.device,
        flowDir: paths.flowDir,
        outputDir: paths.outputDir,
        reporterNames,
        resolvedWriteTimingsFile: paths.resolvedWriteTimingsFile,
        prelaunchedWeb: params.prelaunchedWeb,
        runStartedAt,
        ...preDiscovered,
      });
    }
  }

  const mpResult = await tryRunMultiProcessMode({
    opts,
    config,
    platforms,
    ...paths,
    ...ifDefined(configPath, (value) => ({ configPath: value })),
    configDir,
    reporterNames,
    resolveFromConfig,
    runStartedAt,
  });
  if (mpResult) return mpResult;

  const prelaunchedWeb =
    params.prelaunchedWeb ??
    (willPrelaunchLocalWeb(config, executionMode, platforms)
      ? speculativelyPrelaunchWebBrowser(config)
      : undefined);
  const discovered = await discoverSingleProcessInputs({
    discoveryInput,
    outputDir: paths.outputDir,
    resolvedTimingsFile: paths.resolvedTimingsFile,
    prelaunchedWeb,
    runStartedAt,
  });
  if (!discovered.ok) return discovered.earlyResult;

  return executeSingleProcessRun({
    opts,
    config,
    configPath,
    configDir,
    executionMode,
    resolveFromConfig,
    platforms,
    targetDevice: deviceResolution.device,
    flowDir: paths.flowDir,
    outputDir: paths.outputDir,
    reporterNames,
    resolvedWriteTimingsFile: paths.resolvedWriteTimingsFile,
    prelaunchedWeb,
    runStartedAt,
    ...discovered,
  });
}
