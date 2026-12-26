import { ifDefined } from "../core/compact.js";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import type { TestResult } from "../core/engine.js";
import { createFinalizerScope } from "../core/finalizer-scope.js";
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
import { speculativelyPrelaunchWebBrowser, type PrelaunchedWebBrowser } from "../runtime/local.js";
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
import {
  buildParallelPlatformConfigs,
  buildSerialPlatformConfigs,
} from "./test-command-platforms.js";
import { runProjectsPlan } from "./test-command-projects.js";
import {
  configureReporterFlowCounts,
  createResultHandler,
  finalizeWebPerfProfile,
  loadCustomReporter,
  setupReporters,
} from "./test-command-reporters.js";
import {
  createQueuedFlowClaimer,
  createResultRedactor,
  emptyTestCommandResult,
  resolveEffectivePlatforms,
  resolveExecutionContext,
  resolveOptionsWithDefaultWorkers,
  resolveRawCliFlowPaths,
  resolveReporterNames,
  resolveSpanaCliEntrypoint,
  summarizeTestResults,
  validateOptions,
  type LoadedFlowSource,
  type RunTestCommandOnceResult,
  type TestCommandOptions,
  type TestCommandResult,
} from "./test-command-types.js";
import { collectWatchRoots } from "./watch-mode.js";

export type { TestCommandOptions, TestCommandResult };
export { loadCustomReporter, resolveSpanaCliEntrypoint };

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

async function persistSingleProcessArtifacts(params: {
  opts: TestCommandOptions;
  outputDir: string;
  flowDir: string;
  platforms: Platform[];
  results: TestResult[];
  selectedLoadedFlows: LoadedFlowSource[];
  resolvedWriteTimingsFile?: string | undefined;
}): Promise<void> {
  const sourcePathsByFlowName = new Map(
    params.selectedLoadedFlows.map((loaded) => [loaded.flow.name, loaded.sourcePath]),
  );
  await writeLastRunStateBestEffort(
    params.outputDir,
    params.flowDir,
    params.platforms,
    params.results,
    sourcePathsByFlowName,
  );
  // Worker processes record; the parent, which has every result, writes the map once.
  if (params.opts.recordImpact && !process.env.SPANA_WORKER_PROCESS) {
    await updateImpactMapBestEffort(params.results, sourcePathsByFlowName);
  }
  if (params.resolvedWriteTimingsFile) {
    await writeTimingsFileBestEffort(params.resolvedWriteTimingsFile, params.results);
  }
}

function registerSignalCleanup(
  cleanupScope: ReturnType<typeof createFinalizerScope>,
  runtimes: RuntimeHandle[],
): () => void {
  const handleSignal = () => {
    void cleanupScope.close();
    for (const rt of runtimes) {
      try {
        void rt.cleanup();
      } catch {
        /* ignore */
      }
    }
    process.exit(1);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  return () => {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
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
    onResult,
  });
}

async function executeSingleProcessRun(
  params: SingleProcessExecutionParams,
): Promise<RunTestCommandOnceResult> {
  const { opts, config, executionMode, platforms, selectedFlows, outputDir } = params;
  const rcConfig = config.execution?.resultCache;
  const useResultCache =
    Boolean(rcConfig?.enabled) && !opts.updateBaselines && !process.env.SPANA_WORKER_PROCESS;
  const resultCache = useResultCache ? createFlowResultCache(rcConfig) : null;
  const cacheKeys = new Map<string, string>();
  const cachedResults: TestResult[] = [];
  let flowsToRun = selectedFlows;

  if (resultCache) {
    const configDigest = params.configPath ? hashFileContent(params.configPath) : "none";
    const lockCandidates = ["bun.lock", "package-lock.json", "pnpm-lock.yaml"];
    const lockPath = lockCandidates
      .map((f) => resolve(params.configDir, f))
      .find((p) => existsSync(p));
    const lockfileDigest = lockPath ? hashFileContent(lockPath) : "none";
    let spanaVersion = "0.0.0";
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
        spanaVersion = pkgRaw.version;
      }
    } catch {
      // default version
    }
    const memo = createFlowCacheKeyMemo();
    const flowPathByName = new Map<string, string>();
    for (const src of params.selectedLoadedFlows) {
      flowPathByName.set(src.flow.name, src.sourcePath);
    }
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
            extraFiles: rcConfig?.watchFiles?.map((p) => params.resolveFromConfig(p)),
          },
          memo,
        );
        cacheKeys.set(`${platform}:${flow.name}`, key);
        const hit = resultCache.get(key);
        if (hit) {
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
    flowsToRun = uncached;
    if (flowsToRun.length === 0) {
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
    if (cachedResults.length > 0) {
      console.log(
        `Result cache: ${cachedResults.length} hit(s), running ${flowsToRun.length} uncached flow(s)...\n`,
      );
    }
  }

  console.log(`Running ${flowsToRun.length} flow(s) on ${platforms.join(", ")}...\n`);

  const runtimes: RuntimeHandle[] = [];
  const cleanupScope = createFinalizerScope();
  const unregisterSignals = registerSignalCleanup(cleanupScope, runtimes);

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

    if (resultCache) {
      for (const r of result.results) {
        const key = cacheKeys.get(`${r.platform}:${r.name}`);
        if (key && r.status === "passed") resultCache.set(key, r);
      }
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
    if (config.artifacts?.stepFrames?.enabled && !process.env.SPANA_WORKER_PROCESS) {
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
    await persistSingleProcessArtifacts({
      opts,
      outputDir,
      flowDir: params.flowDir,
      platforms,
      results: result.results,
      selectedLoadedFlows: params.selectedLoadedFlows,
      resolvedWriteTimingsFile: params.resolvedWriteTimingsFile,
    });

    if (shouldReportToProvider && appiumUrl) {
      await reportToCloudProvider(runtimes, appiumUrl, result, platforms);
    }

    const overallSuccess = result.failed === 0 && !webPerfOutcome.budgetFailed;
    return {
      success: overallSuccess,
      watchRoots: params.watchRoots,
      summary: summarizeTestResults(redactedResults, result.totalDurationMs, overallSuccess),
    };
  } finally {
    await Promise.allSettled(runtimes.map((rt) => rt.cleanup()));
    await cleanupScope.close();
    unregisterSignals();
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
}): FlowDiscoveryInput {
  return {
    flowDir: params.flowDir,
    flowDirs: params.flowDirs,
    cwd: params.workDir,
    configPath: params.configPath,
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

async function runStandardFlowExecution(params: {
  opts: TestCommandOptions;
  config: ProvConfig;
  configPath?: string | undefined;
  configDir: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
  runStartedAt: number;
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
    executionMode === "local" &&
    platforms.includes("web") &&
    !config.execution?.resultCache?.enabled
      ? speculativelyPrelaunchWebBrowser(config)
      : undefined;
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
    ...discovered,
  });
}

async function runTestCommandOnce(opts: TestCommandOptions): Promise<RunTestCommandOnceResult> {
  // app.snapshot state lives for one run; watch mode keeps the process between runs.
  const { stateSnapshots } = await import("../api/state-snapshot.js");
  stateSnapshots.clear();
  const runStartedAt = Date.now();

  const validationError = validateOptions(opts);
  if (validationError) {
    console.log(validationError);
    return {
      success: false,
      watchRoots: [],
      summary: emptyTestCommandResult(false, Date.now() - runStartedAt),
    };
  }

  const ctxResult = await resolveExecutionContext(opts);
  if (!ctxResult.ok) {
    return {
      success: ctxResult.success,
      watchRoots: [],
      summary: emptyTestCommandResult(ctxResult.success, Date.now() - runStartedAt),
    };
  }
  const { config, configPath, configDir, executionMode, resolveFromConfig } = ctxResult.context;
  const resolvedOpts = resolveOptionsWithDefaultWorkers(opts, config, executionMode);

  if (config.projects && config.projects.length > 0 && !resolvedOpts.listOnly) {
    return runProjectsPlan({
      opts: resolvedOpts,
      config,
      ...ifDefined(configPath, (value) => ({ configPath: value })),
      configDir,
      executionMode,
      resolveFromConfig,
      runStartedAt,
    });
  }

  return runStandardFlowExecution({
    opts: resolvedOpts,
    config,
    configPath,
    configDir,
    executionMode,
    resolveFromConfig,
    runStartedAt,
  });
}

export async function runTestCommandWithResult(
  opts: TestCommandOptions,
): Promise<TestCommandResult> {
  if (!opts.watch) {
    return (await runTestCommandOnce(opts)).summary;
  }

  let lastResult = await runTestCommandOnce({ ...opts, watch: false });
  if (lastResult.watchRoots.length === 0) {
    return lastResult.summary;
  }

  console.log(
    `Watching ${lastResult.watchRoots.length} path(s) for changes. Press Ctrl+C to stop.`,
  );
  const { runWatchLoop } = await import("./watch-mode.js");
  await runWatchLoop({
    roots: lastResult.watchRoots,
    onChange: async (changedPaths) => {
      console.log(`\nChange detected:\n${changedPaths.map((path) => `  ${path}`).join("\n")}\n`);
      lastResult = await runTestCommandOnce({ ...opts, watch: false });
    },
  });

  return lastResult.summary;
}

export async function runTestCommand(opts: TestCommandOptions): Promise<boolean> {
  return (await runTestCommandWithResult(opts)).success;
}
