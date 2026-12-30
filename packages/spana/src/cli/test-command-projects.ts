import { planProcessPool } from "../core/process-plan.js";
import { readDurationHintsFile, writeTimingsFileBestEffort } from "./iteration.js";
import { Predicate } from "effect";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import { ifDefined, ifTruthy, whenObj } from "../core/compact.js";
import type { TestResult } from "../core/engine.js";
import { orchestrate, type PlatformConfig } from "../core/orchestrator.js";
import { buildOrderedWorkUnits } from "../core/parallel.js";
import { createQueuedFlowClaimer } from "./queued-flows.js";
import {
  filterFlowsForProject,
  resolveProjectExecutionPlan,
  type ProjectConfig,
} from "../core/projects.js";
import type { ScheduleLocks } from "../core/scheduling.js";
import {
  formatPoolUtilization,
  runMultiProcessPool,
  startSharedFlowQueueServer,
  writeWorkerProcessReport,
} from "../core/worker-pool.js";
import type { Reporter } from "../report/types.js";
import type { RuntimeHandle } from "../runtime/types.js";
import { startSharedWebServers } from "../runtime/web-server.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import { capWorkersAtFlows } from "./default-workers.js";
import { selectShardFlows } from "./shard-plan.js";
import { discoverAndFilterFlows } from "./test-command-discovery.js";
import { buildWorkerCliArgs, workerWarmScope } from "./test-command-multiprocess.js";
import {
  buildParallelPlatformConfigs,
  buildSerialPlatformConfigs,
} from "./test-command-platforms.js";
import {
  createResultHandler,
  finalizeWebPerfProfile,
  setupReporters,
} from "./test-command-reporters.js";
import {
  createResultRedactor,
  emptyTestCommandResult,
  queueClaimOf,
  resolveEffectivePlatforms,
  resolveRawCliFlowPaths,
  resolveReporterNames,
  resolveSpanaCliEntrypoint,
  summarizeTestResults,
  type RunTestCommandOnceResult,
  type TestCommandOptions,
  type TextRedactor,
} from "./test-command-types.js";
import { executeWaveDynamicPool, type WavePoolCallbacks } from "./test-command-wave-pool.js";
import { collectWatchRoots } from "./watch-mode.js";

export type ProjectDiscoveryResult =
  | { ok: false; success: boolean }
  | { ok: true; matched: FlowDefinition[] };

export interface ProjectRunnerContext {
  opts: TestCommandOptions;
  config: ProvConfig;
  configPath?: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
  projRedactor: TextRedactor;
  redactProjResult: <T extends TestResult>(r: T) => T;
  projReporters: Reporter[];
  waveOnResult: (r: TestResult) => void;
  allProjectResults: TestResult[];
  allProjectPlatforms: Set<Platform>;
  cliEntry: string | undefined;
  rawCliFlowPaths: string[];
  requestedProjectSet: Set<string>;
  dependencyProjectNames: Set<string>;
  teardownProjectNames: Set<string>;
  projectDiscoveries: Map<string, Promise<ProjectDiscoveryResult>>;
  shardFlowSet: Map<string, Set<FlowDefinition>> | undefined;
  globalWorkerBudget: number;
  stepReloadKey?: string | undefined;
}

function getProjectWorkerLimit(project: ProjectConfig): number | undefined {
  return process.env.SPANA_WORKER_PROCESS ? undefined : project.workers;
}

function isDependencyOrTeardownProject(ctx: ProjectRunnerContext, project: ProjectConfig): boolean {
  if (ctx.teardownProjectNames.has(project.name)) return true;
  if (!ctx.dependencyProjectNames.has(project.name)) return false;
  return !(ctx.requestedProjectSet.size > 0 && ctx.requestedProjectSet.has(project.name));
}

function resolveProjectFlowDirs(
  ctx: ProjectRunnerContext,
  project: ProjectConfig,
): { flowDir: string; flowDirs: string[] } {
  const cliWorkDir = ctx.opts.cwd ? resolve(ctx.opts.cwd) : process.cwd();
  const isDepOrTd = isDependencyOrTeardownProject(ctx, project);
  const fallback = ctx.resolveFromConfig(project.flowDir ?? ctx.config.flowDir ?? "./flows");
  if (!isDepOrTd && ctx.rawCliFlowPaths.length > 0) {
    const dirs = ctx.rawCliFlowPaths.map((p) => resolve(cliWorkDir, p));
    return { flowDir: dirs[0] ?? fallback, flowDirs: dirs };
  }
  return { flowDir: fallback, flowDirs: [fallback] };
}

function resolveProjectPlatforms(ctx: ProjectRunnerContext, project: ProjectConfig): Platform[] {
  return resolveEffectivePlatforms(ctx.opts.platforms, ctx.config.platforms, project.platform);
}

function buildProjectConfig(
  config: ProvConfig,
  project: ProjectConfig,
  resolveFromConfig: (p: string) => string,
): ProvConfig {
  const base = { ...config };
  delete base.projects;
  delete base.webServer;
  return {
    ...base,
    apps: {
      ...config.apps,
      ...ifTruthy(project.baseUrl, (v) => ({ web: { ...config.apps?.web, url: v } })),
    },
    execution: {
      ...config.execution,
      web: {
        ...config.execution?.web,
        ...project.use,
        ...ifTruthy(project.browser, (v) => ({ browser: v })),
        ...ifTruthy(project.storageState, (v) => ({ storageState: resolveFromConfig(v) })),
      },
    },
    defaults: {
      ...config.defaults,
      ...ifDefined(project.retries, (v) => ({ retries: v })),
    },
  };
}

function discoverProjectFlows(
  ctx: ProjectRunnerContext,
  project: ProjectConfig,
  flowDir: string,
  flowDirs: string[],
  projPlatforms: Platform[],
): Promise<ProjectDiscoveryResult> {
  const cached = ctx.projectDiscoveries.get(project.name);
  if (cached) return cached;

  const isDepOrTd = isDependencyOrTeardownProject(ctx, project);
  const pending = (async (): Promise<ProjectDiscoveryResult> => {
    const discovered = await discoverAndFilterFlows({
      flowDir,
      flowDirs,
      cwd: ctx.opts.cwd ? resolve(ctx.opts.cwd) : process.cwd(),
      configPath: ctx.configPath,
      tags: isDepOrTd ? project.tags : (ctx.opts.tags ?? project.tags),
      grep: isDepOrTd ? project.grep : (ctx.opts.grep ?? project.grep),
      grepInvert: isDepOrTd ? undefined : ctx.opts.grepInvert,
      passWithNoTests: ctx.opts.passWithNoTests ?? true,
      platforms: projPlatforms,
      outputDir: ctx.config.artifacts?.outputDir ?? ctx.resolveFromConfig("./spana-output"),
      ...ifDefined(ctx.stepReloadKey, (value) => ({ stepReloadKey: value })),
    });
    if (!discovered.ok) return { ok: false, success: discovered.success };
    return { ok: true, matched: filterFlowsForProject(discovered.selectedFlows, project) };
  })();
  ctx.projectDiscoveries.set(project.name, pending);
  return pending;
}

function applyProjectShard(
  ctx: ProjectRunnerContext,
  project: ProjectConfig,
  matched: FlowDefinition[],
): FlowDefinition[] {
  if (!ctx.shardFlowSet || isDependencyOrTeardownProject(ctx, project)) {
    return matched;
  }
  const shardSet = ctx.shardFlowSet.get(project.name);
  return matched.filter((f) => shardSet?.has(f));
}

async function resolveProjectsShardFilter(
  ctx: ProjectRunnerContext,
  waves: ProjectConfig[][],
): Promise<{ empty: boolean; shardFlowSet?: Map<string, Set<FlowDefinition>> }> {
  const shard = ctx.opts.shard;
  if (!shard) return { empty: false };

  const shardProjects = waves.flat().filter((p) => !isDependencyOrTeardownProject(ctx, p));
  const shardDiscoveries = await Promise.all(
    shardProjects.map((project) => {
      const { flowDir, flowDirs } = resolveProjectFlowDirs(ctx, project);
      return discoverProjectFlows(
        ctx,
        project,
        flowDir,
        flowDirs,
        resolveProjectPlatforms(ctx, project),
      );
    }),
  );
  const shardItems: Array<{ project: string; flow: FlowDefinition }> = [];
  for (const [index, discovered] of shardDiscoveries.entries()) {
    if (!discovered.ok && !discovered.success)
      throw new Error("Cannot shard an incomplete project inventory.");
    const project = shardProjects[index];
    if (discovered.ok && project) {
      for (const flow of discovered.matched) shardItems.push({ project: project.name, flow });
    }
  }
  const workDir = ctx.opts.cwd ? resolve(ctx.opts.cwd) : process.cwd();
  const resolvedShardTimings = ctx.opts.timingsFile
    ? resolve(workDir, ctx.opts.timingsFile)
    : ctx.config.defaults?.timingsFile;
  const selection = await selectShardFlows(shardItems, shard, {
    getName: ({ flow }) => flow.name,
    getIdentity: ({ project, flow }) => JSON.stringify([project, flow.name]),
    getGroup: ({ project, flow }) =>
      flow.config.serialGroup ? JSON.stringify([project, flow.config.serialGroup]) : undefined,
    timingsFile: resolvedShardTimings,
  });

  if (shard.planOnly) return { empty: true };
  const hintsSuffix = selection.hintsSource === "timings-file" ? " from timings file" : "";
  console.log(
    `Running shard ${shard.current}/${shard.total} (${selection.selected.length}/${shardItems.length} flow(s) across projects, shard plan ${selection.planId}${hintsSuffix})...` +
      "\nEvery shard of this run must print the same shard plan id; if they differ, flows were skipped or run twice.",
  );
  if (selection.selected.length === 0) {
    console.log(`No flows assigned to shard ${shard.current}/${shard.total}.`);
    return { empty: true };
  }
  const shardFlowSet = new Map<string, Set<FlowDefinition>>();
  for (const { project, flow } of selection.selected) {
    const matches = shardFlowSet.get(project) ?? new Set<FlowDefinition>();
    matches.add(flow);
    shardFlowSet.set(project, matches);
  }
  return { empty: false, shardFlowSet };
}

function canRunProjectMultiProcess(
  ctx: ProjectRunnerContext,
  scopedOpts: TestCommandOptions,
  projRequestedWorkers: number | undefined,
): boolean {
  return Boolean(
    projRequestedWorkers &&
    !scopedOpts.shard &&
    !scopedOpts.watch &&
    !scopedOpts.device &&
    !process.env.SPANA_WORKER_PROCESS &&
    ctx.cliEntry,
  );
}

async function readProjectDurationHints(ctx: ProjectRunnerContext) {
  const timings = ctx.opts.timingsFile ?? ctx.config.defaults?.timingsFile;
  return timings ? readDurationHintsFile(resolve(ctx.opts.cwd ?? process.cwd(), timings)) : {};
}

interface ProjectMultiProcessParams {
  ctx: ProjectRunnerContext;
  project: ProjectConfig;
  matched: FlowDefinition[];
  projPlatforms: Platform[];
  scopedProjConfig: ProvConfig;
  scopedOpts: TestCommandOptions;
  effectiveProjWorkers: number | undefined;
  isDepOrTd: boolean;
  scheduleLocks?: ScheduleLocks;
}

async function tryRunProjectMultiProcess(
  params: ProjectMultiProcessParams,
): Promise<boolean | null> {
  const { ctx, project, matched, projPlatforms, scopedProjConfig, scopedOpts, isDepOrTd } = params;
  const projMaxWorkersPerProc = scopedProjConfig.defaults?.maxWorkersPerProcess;
  const projRequestedProcesses = scopedOpts.processes ?? scopedProjConfig.defaults?.processes;
  const projRequestedWorkers = params.effectiveProjWorkers ?? projRequestedProcesses;

  if (
    !canRunProjectMultiProcess(ctx, scopedOpts, projRequestedWorkers) ||
    !projRequestedWorkers ||
    !ctx.cliEntry
  ) {
    return null;
  }

  const orderedProjUnits = buildOrderedWorkUnits(matched, await readProjectDurationHints(ctx));
  const projPlan = planProcessPool(
    projRequestedWorkers,
    projMaxWorkersPerProc,
    projRequestedProcesses,
  );
  const effectiveProjProcs = Math.min(projPlan.processCount, Math.max(1, orderedProjUnits.length));
  const effectiveProjPlan = planProcessPool(
    projRequestedWorkers,
    projMaxWorkersPerProc,
    effectiveProjProcs,
  );
  if (effectiveProjPlan.processCount <= 1) return null;

  console.log(
    `\n[project:${project.name}] Running ${matched.length} flow(s) across ${effectiveProjPlan.processCount} OS processes (${effectiveProjPlan.workersPerProcess.join("+")} workers)...`,
  );
  const queueServer = await startSharedFlowQueueServer(
    orderedProjUnits.map((u) => u.map((f) => f.name)),
    {
      claimOf: queueClaimOf(matched, ctx.config.scheduling),
      ...ifDefined(params.scheduleLocks, (defined) => ({ locks: defined })),
      // shortcut: each project counts its own failures; one count for all needs a shared queue.
      bail: scopedOpts.bail,
    },
  );
  const runTag = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
  const cliEntry = ctx.cliEntry;

  try {
    const poolResult = await runMultiProcessPool({
      queue: queueServer,
      expectedFlowNames: orderedProjUnits.flat().map((f) => f.name),
      platform: projPlatforms[0],
      totalWorkers: projRequestedWorkers,
      maxWorkersPerProcess: projMaxWorkersPerProc,
      processes: effectiveProjPlan.processCount,
      buildShardCommand: (shardIndex, _shardTotal, workerCount, workerOffset) => {
        const shardOutDir = join(tmpdir(), `spana-mp-proj-${runTag}-p${shardIndex}`);
        const reportPath = join(shardOutDir, "results.json");
        const args = buildWorkerCliArgs({
          cliEntrypoint: cliEntry,
          flowPaths: !isDepOrTd ? ctx.rawCliFlowPaths : [],
          projectName: project.name,
          platforms: projPlatforms,
          workerCount,
          browser: scopedOpts.browser,
          configPath: ctx.configPath,
          tags: !isDepOrTd ? scopedOpts.tags : undefined,
          grep: !isDepOrTd ? scopedOpts.grep : undefined,
          grepInvert: !isDepOrTd ? scopedOpts.grepInvert : undefined,
          retries: scopedOpts.retries,
          jsCoverage: scopedOpts.jsCoverage,
          recordImpact: scopedOpts.recordImpact,
          trace: scopedOpts.trace,
          headed: scopedOpts.headed,
          maxContextsPerBrowser: scopedOpts.maxContextsPerBrowser,
          virtualClock: scopedOpts.virtualClock,
          bail: scopedOpts.bail,
          strictCache: scopedOpts.strictCache,
          noCache: scopedOpts.noCache,
          cacheDir: scopedOpts.cacheDir,
        });
        return {
          command: process.execPath,
          args,
          ...ifTruthy(ctx.opts.cwd, (dir) => ({ cwd: resolve(dir) })),
          env: {
            SPANA_WORKER_PROCESS: "1",
            SPANA_QUEUE_URL: queueServer.url,
            SPANA_OUTPUT_DIR: shardOutDir,
            SPANA_WORKER_REPORT_PATH: reportPath,
            SPANA_WORKER_INDEX_OFFSET: String(workerOffset),
            SPANA_WORKER_COUNT: String(projRequestedWorkers),
            ...whenObj(workerCount === 1, { SPANA_WORKER_INDEX: String(workerOffset) }),
            ...workerWarmScope(scopedProjConfig, shardIndex),
          },
          reportJsonPath: reportPath,
        };
      },
    });
    ctx.allProjectResults.push(...poolResult.results);
    console.log(
      `[project:${project.name}] ${poolResult.passed} passed, ${poolResult.failed} failed, ${poolResult.skipped} skipped. ${formatPoolUtilization(poolResult)}`,
    );
    return poolResult.failed === 0;
  } finally {
    await queueServer.close();
  }
}

async function buildProjectPlatformConfigs(params: {
  ctx: ProjectRunnerContext;
  projPlatforms: Platform[];
  scopedOpts: TestCommandOptions;
  scopedProjConfig: ProvConfig;
  matchedCount: number;
  useParallelWorkers: boolean;
  runtimes: RuntimeHandle[];
}): Promise<PlatformConfig[]> {
  const {
    ctx,
    projPlatforms,
    scopedOpts,
    scopedProjConfig,
    matchedCount,
    useParallelWorkers,
    runtimes,
  } = params;
  if (ctx.executionMode === "local" && useParallelWorkers) {
    return buildParallelPlatformConfigs(
      projPlatforms,
      capWorkersAtFlows(scopedOpts, matchedCount),
      scopedProjConfig,
      runtimes,
      ctx.resolveFromConfig,
    );
  }
  const appiumUrl =
    scopedOpts.appiumUrl ??
    process.env.SPANA_APPIUM_URL ??
    scopedProjConfig.execution?.appium?.serverUrl;
  return buildSerialPlatformConfigs(
    projPlatforms,
    scopedOpts,
    scopedProjConfig,
    runtimes,
    ctx.executionMode,
    appiumUrl,
    scopedProjConfig.execution?.appium ?? {},
    undefined,
    null,
    ctx.resolveFromConfig,
  );
}

async function executeProjectInProcess(params: {
  ctx: ProjectRunnerContext;
  project: ProjectConfig;
  matched: FlowDefinition[];
  projPlatforms: Platform[];
  projConfig: ProvConfig;
  scopedProjConfig: ProvConfig;
  scopedOpts: TestCommandOptions;
  effectiveProjWorkers: number | undefined;
  scheduleLocks?: ScheduleLocks | undefined;
}): Promise<boolean> {
  const { ctx, project, matched, projPlatforms, projConfig, scopedProjConfig, scopedOpts } = params;
  console.log(`\n[project:${project.name}] Running ${matched.length} flow(s)...`);
  const runtimes: RuntimeHandle[] = [];
  const useParallelWorkers = Boolean(
    scopedOpts.parallel ||
    scopedOpts.devices ||
    (params.effectiveProjWorkers !== undefined && params.effectiveProjWorkers > 1),
  );
  try {
    const platformConfigs = await buildProjectPlatformConfigs({
      ctx,
      projPlatforms,
      scopedOpts,
      scopedProjConfig,
      matchedCount: matched.length,
      useParallelWorkers,
      runtimes,
    });
    const remoteQueue = process.env.SPANA_QUEUE_URL
      ? createQueuedFlowClaimer(process.env.SPANA_QUEUE_URL, matched)
      : undefined;
    const onResult = createResultHandler(
      ctx.projReporters,
      ctx.redactProjResult,
      ctx.projRedactor,
      ctx.opts,
    );
    const orchResult = await orchestrate(matched, platformConfigs, {
      retries: ctx.opts.retries ?? projConfig.defaults?.retries ?? 0,
      ...ifDefined(ctx.opts.bail, (defined) => ({ bail: defined })),
      durationHintsMs: await readProjectDurationHints(ctx),
      ...ifDefined(remoteQueue?.claim, (defined) => ({ claimNextWorkUnit: defined })),
      releaseWorkUnit: remoteQueue?.release,
      scheduling: ctx.config.scheduling,
      scheduleLocks: params.scheduleLocks,
      project: project.name,
      parallelPlatforms: useParallelWorkers || projConfig.parallelPlatforms,
      onFlowStart(name, platform, workerName) {
        for (const reporter of ctx.projReporters) {
          reporter.onFlowStart?.(name, platform, workerName);
        }
      },
      onResult(result) {
        remoteQueue?.onResult(result);
        onResult(result);
      },
    });
    ctx.allProjectResults.push(...orchResult.results.map(ctx.redactProjResult));
    console.log(
      `[project:${project.name}] ${orchResult.passed} passed, ${orchResult.failed} failed, ${orchResult.skipped} skipped`,
    );
    return orchResult.failed === 0;
  } finally {
    await Promise.all(runtimes.map((rt) => rt.cleanup().catch(() => {})));
  }
}

async function executeProject(
  ctx: ProjectRunnerContext,
  project: ProjectConfig,
  allocatedWorkers?: number,
  scheduleLocks?: ScheduleLocks,
): Promise<boolean> {
  const isDepOrTd = isDependencyOrTeardownProject(ctx, project);
  const { flowDir, flowDirs } = resolveProjectFlowDirs(ctx, project);
  const projPlatforms = resolveProjectPlatforms(ctx, project);
  for (const p of projPlatforms) ctx.allProjectPlatforms.add(p);

  const discovered = await discoverProjectFlows(ctx, project, flowDir, flowDirs, projPlatforms);
  if (!discovered.ok) return discovered.success;
  const matched = applyProjectShard(ctx, project, discovered.matched);
  if (matched.length === 0) {
    console.log(`[project:${project.name}] No matching flows, skipping.`);
    return true;
  }

  const projConfig = buildProjectConfig(ctx.config, project, ctx.resolveFromConfig);
  const effectiveProjWorkers =
    allocatedWorkers !== undefined
      ? Math.max(1, allocatedWorkers)
      : (ctx.opts.workers ?? projConfig.defaults?.workers);
  const scopedProjConfig: ProvConfig =
    effectiveProjWorkers !== undefined
      ? { ...projConfig, defaults: { ...projConfig.defaults, workers: effectiveProjWorkers } }
      : projConfig;
  const scopedOpts: TestCommandOptions =
    allocatedWorkers !== undefined ? { ...ctx.opts, workers: effectiveProjWorkers } : ctx.opts;

  const mpOutcome = await tryRunProjectMultiProcess({
    ctx,
    project,
    matched,
    projPlatforms,
    scopedProjConfig,
    scopedOpts,
    effectiveProjWorkers,
    isDepOrTd,
    ...ifDefined(scheduleLocks, (value) => ({ scheduleLocks: value })),
  });
  if (mpOutcome !== null) return mpOutcome;

  return executeProjectInProcess({
    ctx,
    project,
    matched,
    projPlatforms,
    projConfig,
    scopedProjConfig,
    scopedOpts,
    effectiveProjWorkers,
    scheduleLocks,
  });
}

const WAVE_POOL_CALLBACKS: WavePoolCallbacks = {
  getProjectWorkerLimit,
  resolveProjectFlowDirs,
  resolveProjectPlatforms,
  buildProjectConfig,
  discoverProjectFlows,
  applyProjectShard,
  executeProject,
};

function collectDependencyProjectNames(waves: ProjectConfig[][]): Set<string> {
  const names = new Set<string>();
  for (const wave of waves) {
    for (const proj of wave) {
      for (const dep of proj.dependencies ?? []) {
        names.add(dep);
      }
    }
  }
  return names;
}

function filterRunnableWaveProjects(
  wave: ProjectConfig[],
  notOk: Set<string>,
): { runnable: ProjectConfig[]; anySkipped: boolean } {
  const runnable: ProjectConfig[] = [];
  let anySkipped = false;
  for (const project of wave) {
    const failedDeps = (project.dependencies ?? []).filter((d) => notOk.has(d));
    if (failedDeps.length > 0) {
      notOk.add(project.name);
      anySkipped = true;
      console.log(
        `\nNot running project ${project.name}: it depends on ${failedDeps.join(", ")}, which failed or did not run. Its flows are not in the totals below. (Use \`runAfter\` instead of \`dependencies\` to run it after them regardless.)`,
      );
    } else {
      runnable.push(project);
    }
  }
  return { runnable, anySkipped };
}

function recordWaveFailures(outcomes: Map<string, boolean>, notOk: Set<string>): boolean {
  let waveOk = true;
  for (const [name, ok] of outcomes) {
    if (!ok) {
      notOk.add(name);
      waveOk = false;
    }
  }
  return waveOk;
}

async function runProjectTeardowns(
  ctx: ProjectRunnerContext,
  teardowns: ProjectConfig[],
): Promise<boolean> {
  let allPassed = true;
  for (const td of teardowns) {
    const tdOk = await executeProject(ctx, td, getProjectWorkerLimit(td) ?? ctx.globalWorkerBudget);
    if (!tdOk) allPassed = false;
  }
  return allPassed;
}

async function executeProjectWavesAndTeardowns(
  ctx: ProjectRunnerContext,
  waves: ProjectConfig[][],
  teardowns: ProjectConfig[],
): Promise<boolean> {
  let allPassed = true;
  const notOk = new Set<string>();

  for (const wave of waves) {
    const { runnable, anySkipped } = filterRunnableWaveProjects(wave, notOk);
    if (anySkipped) allPassed = false;
    if (runnable.length === 0) continue;
    const outcomes = await executeWaveDynamicPool(ctx, runnable, WAVE_POOL_CALLBACKS);
    if (!recordWaveFailures(outcomes, notOk)) allPassed = false;
  }

  const teardownsOk = await runProjectTeardowns(ctx, teardowns);
  return allPassed && teardownsOk;
}

interface RunProjectsPlanParams {
  opts: TestCommandOptions;
  config: ProvConfig;
  configPath?: string;
  configDir: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
  runStartedAt: number;
  stepReloadKey?: string | undefined;
}

async function createProjectRunnerContext(
  params: RunProjectsPlanParams,
  plan: ReturnType<typeof resolveProjectExecutionPlan>,
): Promise<ProjectRunnerContext> {
  const { opts, config, configPath, executionMode, resolveFromConfig } = params;
  const projReporterNames = resolveReporterNames(opts.reporter, config.reporters);
  const { redactor: projRedactor, reporters: projReporters } = await setupReporters(
    projReporterNames,
    config,
    resolveFromConfig,
    opts.appiumUrl,
    opts,
  );
  const redactProjResult = createResultRedactor(projRedactor);
  return {
    opts,
    config,
    ...ifDefined(configPath, (defined) => ({ configPath: defined })),
    executionMode,
    resolveFromConfig,
    projRedactor,
    redactProjResult,
    projReporters,
    waveOnResult: createResultHandler(projReporters, redactProjResult, projRedactor, opts),
    allProjectResults: [],
    allProjectPlatforms: new Set<Platform>(),
    cliEntry: resolveSpanaCliEntrypoint(),
    rawCliFlowPaths: resolveRawCliFlowPaths(opts),
    requestedProjectSet: new Set(opts.projects ?? []),
    dependencyProjectNames: collectDependencyProjectNames(plan.waves),
    teardownProjectNames: new Set(plan.teardowns.map((t) => t.name)),
    projectDiscoveries: new Map(),
    shardFlowSet: undefined,
    globalWorkerBudget: Math.max(1, opts.workers ?? config.defaults?.workers ?? 1),
    ...ifDefined(params.stepReloadKey, (value) => ({ stepReloadKey: value })),
  };
}

async function finalizeProjectsRun(
  ctx: ProjectRunnerContext,
  projectsStart: number,
  allPassed: boolean,
): Promise<RunTestCommandOnceResult> {
  const projDurationMs = Date.now() - projectsStart;
  const projSummary = summarizeTestResults(ctx.allProjectResults, projDurationMs, allPassed);
  const platformsList = [...ctx.allProjectPlatforms];
  const singlePlatform = platformsList.length === 1 ? platformsList[0] : undefined;
  const platformDurations = singlePlatform ? { [singlePlatform]: projDurationMs } : undefined;

  for (const reporter of ctx.projReporters) {
    reporter.onRunComplete({
      total: projSummary.total,
      passed: projSummary.passed,
      failed: projSummary.failed,
      skipped: projSummary.skipped,
      flaky: projSummary.flaky,
      durationMs: projDurationMs,
      ...ifDefined(platformDurations, (value) => ({ platformDurations: value })),
      results: ctx.allProjectResults,
      platforms: platformsList,
    });
  }
  if (ctx.opts.writeTimingsFile && !process.env.SPANA_WORKER_PROCESS) {
    await writeTimingsFileBestEffort(
      resolve(ctx.opts.cwd ?? process.cwd(), ctx.opts.writeTimingsFile),
      ctx.allProjectResults,
    );
  }
  await writeWorkerProcessReport(ctx.allProjectResults);
  const projPerf = await finalizeWebPerfProfile(
    ctx.allProjectResults,
    ctx.config,
    ctx.resolveFromConfig(ctx.config.artifacts?.outputDir ?? ".spana"),
  );
  return {
    success: allPassed && !projPerf.budgetFailed,
    watchRoots: collectWatchRoots(
      ctx.resolveFromConfig(ctx.config.flowDir ?? "./flows"),
      ctx.configPath,
    ),
    summary: projSummary,
  };
}

export async function runProjectsPlan(
  params: RunProjectsPlanParams,
): Promise<RunTestCommandOnceResult> {
  let plan;
  try {
    plan = resolveProjectExecutionPlan(params.config.projects ?? [], params.opts.projects);
  } catch (error) {
    console.log(Predicate.isError(error) ? error.message : String(error));
    return {
      success: false,
      watchRoots: [],
      summary: emptyTestCommandResult(false, Date.now() - params.runStartedAt),
    };
  }

  const ctx = await createProjectRunnerContext(params, plan);
  const projectsStart = Date.now();

  const shardResult = await resolveProjectsShardFilter(ctx, plan.waves);
  if (shardResult.empty) {
    return {
      success: true,
      watchRoots: [],
      summary: emptyTestCommandResult(true, Date.now() - params.runStartedAt),
    };
  }
  const webServers = await startSharedWebServers(params.config.webServer, params.configDir);
  try {
    ctx.shardFlowSet = shardResult.shardFlowSet;
    const allPassed = await executeProjectWavesAndTeardowns(ctx, plan.waves, plan.teardowns);
    return await finalizeProjectsRun(ctx, projectsStart, allPassed);
  } finally {
    await webServers.stopAll();
  }
}
