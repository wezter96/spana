import { resolve } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import type { TestResult } from "../core/engine.js";
import { createFinalizerScope } from "../core/finalizer-scope.js";
import { orchestrate, type PlatformConfig } from "../core/orchestrator.js";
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
  resolvedTimingsFile?: string;
  prelaunchedWeb?: PrelaunchedWebBrowser;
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
  resolvedWriteTimingsFile?: string;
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
  configDir: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
  platforms: Platform[];
  targetDevice: DiscoveredDevice | null;
  flowDir: string;
  outputDir: string;
  reporterNames: string;
  resolvedWriteTimingsFile?: string;
  prelaunchedWeb?: PrelaunchedWebBrowser;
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
  prelaunchedWeb?: PrelaunchedWebBrowser;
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
): void {
  for (const reporter of reporters) {
    reporter.onRunComplete({
      total: result.results.length,
      passed: result.passed,
      failed: result.failed,
      skipped: result.skipped,
      flaky: result.flaky,
      durationMs: result.totalDurationMs,
      platformDurations: result.platformDurations,
      results: redactedResults,
      platforms,
      bailedOut: result.bailedOut,
      bailLimit: result.bailLimit,
      workerStats: result.workerStats,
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
    bail: opts.bail,
    durationHintsMs:
      Object.keys(params.durationHintsMs).length > 0 ? params.durationHintsMs : undefined,
    claimNextWorkUnit: remoteQueue?.claim,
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
  console.log(`Running ${selectedFlows.length} flow(s) on ${platforms.join(", ")}...\n`);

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
    configureReporterFlowCounts(reporters, platforms, selectedFlows.length);

    const redactResult = createResultRedactor(redactor, true);
    const result = await orchestrateSingleProcessFlows({
      opts,
      config,
      selectedFlows,
      platformConfigs,
      reporters,
      redactResult,
      redactor,
      durationHintsMs: params.durationHintsMs,
    });

    const redactedResults = result.results.map(redactResult);
    notifySingleProcessReporters(reporters, result, redactedResults, platforms);
    await writeWorkerProcessReport(redactedResults);
    const webPerfOutcome = await finalizeWebPerfProfile(redactedResults, config, outputDir);
    if (config.artifacts?.stepFrames?.enabled && !process.env.SPANA_WORKER_PROCESS) {
      const { writeSuiteFilmstrip } = await import("../core/step-filmstrip.js");
      const written = await writeSuiteFilmstrip(redactedResults, outputDir, {
        appLabel: config.artifacts.stepFrames.appLabel,
        exportMp4: config.artifacts.stepFrames.exportMp4,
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
  configPath?: string;
  platforms: Platform[];
  resolvedTimingsFile?: string;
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
  configPath?: string;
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
    configPath,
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
    configPath,
    configDir,
    reporterNames,
    resolveFromConfig,
    runStartedAt,
  });
  if (mpResult) return mpResult;

  const prelaunchedWeb =
    executionMode === "local" && platforms.includes("web")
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
      configPath,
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
