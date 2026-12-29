import { planProcessPool } from "../core/process-plan.js";
import { rmSync } from "node:fs";
import type { cp as CpFn, readdir as ReaddirFn } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import { ifDefined, ifTruthy, ifTruthyItems, whenItems, whenObj } from "../core/compact.js";
import type { TestResult } from "../core/engine.js";
import { buildOrderedWorkUnits } from "../core/parallel.js";
import {
  formatPoolUtilization,
  runMultiProcessPool,
  startSharedFlowQueueServer,
} from "../core/worker-pool.js";
import { formatError } from "../errors.js";
import type { Reporter } from "../report/types.js";
import {
  buildElectrobunRuntime,
  buildElectronRuntime,
  buildLocalLinuxRuntime,
  buildLocalWasmRuntime,
  buildWebRuntime,
} from "../runtime/local.js";
import type { RuntimeResult } from "../runtime/types.js";
import { startSharedWebServers } from "../runtime/web-server.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import {
  buildLastRunState,
  createLastRunStatePath,
  extractDurationHints,
  readDurationHintsFile,
  readLastRunState,
  writeDurationHintsFile,
  writeLastRunState,
} from "./iteration.js";
import { discoverAndFilterFlows, type FlowDiscoveryInput } from "./test-command-discovery.js";
import { setupReporters } from "./test-command-reporters.js";
import {
  createResultRedactor,
  emptyTestCommandResult,
  queueClaimOf,
  resolveProcessPool,
  summarizeTestResults,
  type LoadedFlowSource,
  type RunTestCommandOnceResult,
  type TestCommandOptions,
} from "./test-command-types.js";

interface WorkerCliArgsInput {
  cliEntrypoint: string;
  flowPaths: string[];
  projectName?: string;
  platforms: Platform[];
  workerCount: number;
  browser?: string | undefined;
  configPath?: string | undefined;
  tags?: string[] | undefined;
  grep?: string | undefined;
  grepInvert?: string | undefined;
  changedSince?: string | undefined;
  retries?: number | undefined;
  jsCoverage?: boolean | undefined;
  recordImpact?: boolean | undefined;
  trace?: boolean | undefined;
  filmstrip?: boolean | undefined;
  profile?: boolean | undefined;
  headed?: boolean | undefined;
  bail?: number | undefined;
  maxContextsPerBrowser?: number | undefined;
  virtualClock?: boolean | undefined;
  strictCache?: boolean | undefined;
  noCache?: boolean | undefined;
  cacheDir?: string | undefined;
}

function buildWorkerFilterArgs(input: WorkerCliArgsInput): string[] {
  return [
    ...ifTruthyItems(input.tags, (tags) => tags.flatMap((t) => ["--tag", t])),
    ...ifTruthyItems(input.grep, (g) => ["--grep", g]),
    ...ifTruthyItems(input.grepInvert, (g) => ["--grep-invert", g]),
    ...ifTruthyItems(input.changedSince, (v) => ["--changed-since", v]),
  ];
}

function buildWorkerFlagArgs(input: WorkerCliArgsInput): string[] {
  return [
    ...whenItems(input.retries !== undefined, ["--retries", String(input.retries)]),
    ...whenItems(input.jsCoverage, ["--js-coverage"]),
    ...whenItems(input.recordImpact, ["--record-impact"]),
    ...whenItems(input.trace, ["--trace"]),
    ...whenItems(input.filmstrip, ["--filmstrip"]),
    ...whenItems(input.profile, ["--profile"]),
    ...whenItems(input.headed, ["--headed"]),
    ...whenItems(input.bail !== undefined, ["--bail", String(input.bail)]),
    ...ifTruthyItems(input.maxContextsPerBrowser, (n) => ["--max-contexts-per-browser", String(n)]),
    ...whenItems(input.virtualClock, ["--virtual-clock"]),
    ...whenItems(input.strictCache, ["--strict-cache"]),
    ...whenItems(input.noCache, ["--no-cache"]),
    // Absolute, because workers may start in another directory.
    ...ifTruthyItems(input.cacheDir, (dir) => ["--cache-dir", resolve(dir)]),
  ];
}

export function buildWorkerCliArgs(input: WorkerCliArgsInput): string[] {
  return [
    input.cliEntrypoint,
    "test",
    ...whenItems(input.flowPaths.length > 0, input.flowPaths),
    ...ifTruthyItems(input.projectName, (name) => ["--project", name]),
    "--platform",
    input.platforms.join(","),
    "--workers",
    String(input.workerCount),
    "--reporter",
    "json",
    "--pass-with-no-tests",
    ...ifTruthyItems(input.browser, (b) => ["--browser", b]),
    ...ifTruthyItems(input.configPath, (p) => ["--config", p]),
    ...buildWorkerFilterArgs(input),
    ...buildWorkerFlagArgs(input),
  ];
}

/**
 * The warm browsers of a worker process outlive the run, so the next run must find them by name.
 * Without a config that asks for that, the process owns its browsers and they end with it.
 */
export function workerWarmScope(config: ProvConfig, shardIndex: number): Record<string, string> {
  const web = config.execution?.web;
  const askedWarm = web?.warmBrowser ?? config.execution?.warmDaemons?.enabled;
  const scope = web?.warmBrowserScope ?? (askedWarm ? "mp" : undefined);
  return scope ? { SPANA_WARM_SCOPE: `${scope}-p${shardIndex}` } : {};
}

async function buildParentHookRuntime(
  hookPlatform: Platform,
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
): Promise<RuntimeResult | undefined> {
  const builders: Partial<Record<Platform, () => Promise<RuntimeResult | null | undefined>>> = {
    web: () => buildWebRuntime(config),
    electron: () => buildElectronRuntime(config, resolveFromConfig),
    electrobun: () => buildElectrobunRuntime(config, resolveFromConfig),
    macos: async () => {
      const { buildLocalMacOSRuntime } = await import("../runtime/local.js");
      return buildLocalMacOSRuntime(config, resolveFromConfig);
    },
    windows: async () => {
      const { buildLocalWindowsRuntime } = await import("../runtime/local.js");
      return buildLocalWindowsRuntime(config, resolveFromConfig);
    },
    linux: () => buildLocalLinuxRuntime(config, resolveFromConfig),
    wasm: () => buildLocalWasmRuntime(config, resolveFromConfig),
    android: async () => {
      const { buildLocalAndroidRuntime } = await import("../runtime/local-mobile.js");
      return buildLocalAndroidRuntime(config, null, resolveFromConfig);
    },
    "android-tv": async () => {
      const { buildLocalAndroidTvRuntime } = await import("../runtime/local-mobile.js");
      return buildLocalAndroidTvRuntime(config, null, resolveFromConfig);
    },
    ios: async () => {
      const { buildLocalIOSRuntime } = await import("../runtime/local-mobile.js");
      return buildLocalIOSRuntime(config, null, resolveFromConfig);
    },
    tvos: async () => {
      const { buildLocalTvOSRuntime } = await import("../runtime/local-mobile.js");
      return buildLocalTvOSRuntime(config, null, resolveFromConfig);
    },
  };
  const builder = builders[hookPlatform];
  if (!builder) return undefined;
  return (await builder()) ?? undefined;
}

function createParentHookContextManager(
  hookPlatform: Platform,
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
  updateBaselines: boolean | undefined,
) {
  let parentHookRuntime: RuntimeResult | undefined;

  const getContext = async () => {
    if (!parentHookRuntime) {
      parentHookRuntime = await buildParentHookRuntime(hookPlatform, config, resolveFromConfig);
    }
    if (!parentHookRuntime) {
      return {
        platform: hookPlatform,
        workerIndex: 0,
        parallelIndex: 0,
      };
    }
    const { runtime: hookRt, engineConfig: hookEngineCfg } = parentHookRuntime;
    const hookApp = createPromiseApp(
      hookRt.driver,
      hookEngineCfg.appId,
      hookEngineCfg.coordinatorConfig,
      undefined,
      {
        platform: hookPlatform,
        ...ifDefined(hookEngineCfg.storybook, (defined) => ({ storybook: defined })),
        ...ifDefined(hookEngineCfg.launchOptions, (defined) => ({ launchOptions: defined })),
        ...ifDefined(hookEngineCfg.visualRegression, (defined) => ({ visualRegression: defined })),
      },
    );
    const hookExpect = createPromiseExpect(
      hookRt.driver,
      hookEngineCfg.coordinatorConfig,
      undefined,
      {
        flowFilePath: "",
        flowName: "beforeAll/afterAll",
        platform: hookPlatform,
        updateBaselines: updateBaselines ?? false,
      },
      hookEngineCfg.visualRegression,
    );
    return {
      app: hookApp,
      expect: hookExpect,
      platform: hookPlatform,
      workerIndex: 0,
      parallelIndex: 0,
    };
  };

  const cleanup = async () => {
    if (!parentHookRuntime) return;
    await parentHookRuntime.runtime.cleanup().catch(() => {});
    parentHookRuntime = undefined;
  };

  return { getContext, cleanup };
}

async function readShardArtifactEntries(
  shardOutDirs: string[],
  readdirFs: typeof ReaddirFn,
): Promise<Array<{ shardDir: string; entries: string[] }>> {
  return Promise.all(
    shardOutDirs.map(async (shardDir) => {
      try {
        const entries = (await readdirFs(shardDir)).filter(
          (entry) => entry !== "results.json" && entry !== ".spana",
        );
        return { shardDir, entries };
      } catch {
        const emptyEntries: string[] = [];
        return { shardDir, entries: emptyEntries };
      }
    }),
  );
}

function groupArtifactCopyTasks(
  shardEntries: Array<{ shardDir: string; entries: string[] }>,
  outputDir: string,
): Map<string, Array<{ src: string; dest: string }>> {
  const tasksByDest = new Map<string, Array<{ src: string; dest: string }>>();
  for (const { shardDir, entries } of shardEntries) {
    for (const entry of entries) {
      const src = join(shardDir, entry);
      const dest = join(outputDir, entry);
      const group = tasksByDest.get(dest);
      if (group) group.push({ src, dest });
      else tasksByDest.set(dest, [{ src, dest }]);
    }
  }
  return tasksByDest;
}

async function copyArtifactGroupSequentially(
  group: Array<{ src: string; dest: string }>,
  cp: typeof CpFn,
  pathRewrites: Array<[string, string]>,
): Promise<void> {
  for (const { src, dest } of group) {
    try {
      await cp(src, dest, { recursive: true, force: true });
      pathRewrites.push([src, dest]);
    } catch {
      // shard wrote no artifacts
    }
  }
}

function rewriteAttachmentPath(p: string, pathRewrites: Array<[string, string]>): string {
  for (const [src, dest] of pathRewrites) {
    if (p === src || p.startsWith(`${src}/`) || p.startsWith(`${src}\\`)) {
      return dest + p.slice(src.length);
    }
  }
  return p;
}

async function mergeShardArtifactsAndRewriteResults(
  shardOutDirs: string[],
  outputDir: string,
  results: TestResult[],
): Promise<TestResult[]> {
  const { cp, mkdir: mkdirFs, readdir: readdirFs } = await import("node:fs/promises");
  const pathRewrites: Array<[string, string]> = [];
  await mkdirFs(outputDir, { recursive: true });
  const shardEntries = await readShardArtifactEntries(shardOutDirs, readdirFs);
  const tasksByDest = groupArtifactCopyTasks(shardEntries, outputDir);
  await Promise.all(
    Array.from(tasksByDest.values(), (group) =>
      copyArtifactGroupSequentially(group, cp, pathRewrites),
    ),
  );
  const rewritten: TestResult[] = [];
  for (const r of results) {
    const nextAttachments = r.attachments
      ? r.attachments.map((a) => ({
          name: a.name,
          contentType: a.contentType,
          path: rewriteAttachmentPath(a.path, pathRewrites),
        }))
      : undefined;
    const nextStepFrames = r.stepFrames
      ? r.stepFrames.map((f) => {
          const nextDiff = f.visualDiff
            ? {
                matched: f.visualDiff.matched,
                diffPixelCount: f.visualDiff.diffPixelCount,
                diffPixelRatio: f.visualDiff.diffPixelRatio,
                baselinePath: f.visualDiff.baselinePath,
                ...ifTruthy(f.visualDiff.diffPath, (dp) => ({
                  diffPath: rewriteAttachmentPath(dp, pathRewrites),
                })),
              }
            : undefined;
          return {
            stepIndex: f.stepIndex,
            label: f.label,
            command: f.command,
            status: f.status,
            durationMs: f.durationMs,
            timestampMs: f.timestampMs,
            framePath: rewriteAttachmentPath(f.framePath, pathRewrites),
            hash: f.hash,
            deduped: f.deduped,
            ...ifTruthy(f.tapPoint, (v) => ({ tapPoint: v })),
            ...ifTruthy(nextDiff, (visualDiff) => ({ visualDiff })),
          };
        })
      : undefined;
    rewritten.push({
      ...r,
      ...ifTruthy(nextAttachments, (attachments) => ({ attachments })),
      ...ifTruthy(nextStepFrames, (stepFrames) => ({ stepFrames })),
    });
  }
  return rewritten;
}

async function persistMultiProcessArtifacts(params: {
  outputDir: string;
  flowDir: string;
  platforms: Platform[];
  mergedResults: TestResult[];
  selectedLoadedFlows: LoadedFlowSource[];
  resolvedWriteTimingsFile: string | undefined;
}): Promise<void> {
  const sourcePathsByFlowName = new Map(
    params.selectedLoadedFlows.map((loaded) => [loaded.flow.name, loaded.sourcePath]),
  );
  try {
    await writeLastRunState(
      createLastRunStatePath(params.outputDir),
      buildLastRunState({
        flowDir: params.flowDir,
        platforms: params.platforms,
        results: params.mergedResults,
        sourcePathsByFlowName,
      }),
    );
  } catch {
    // best-effort state save
  }

  if (params.resolvedWriteTimingsFile) {
    try {
      await writeDurationHintsFile(params.resolvedWriteTimingsFile, params.mergedResults);
    } catch (error) {
      console.log(
        `Warning: Failed to write timings file at ${params.resolvedWriteTimingsFile}: ${formatError(error)}`,
      );
    }
  }
}

function notifyMultiProcessReporters(
  reporters: Reporter[],
  poolResult: {
    passed: number;
    failed: number;
    skipped: number;
    flaky: number;
    totalDurationMs: number;
    bailedOut: boolean;
  },
  redactedResults: TestResult[],
  platforms: Platform[],
  bailLimit: number | undefined,
): void {
  const singlePlatform = platforms.length === 1 ? platforms[0] : undefined;
  const platformDurations = singlePlatform
    ? { [singlePlatform]: poolResult.totalDurationMs }
    : undefined;
  for (const reporter of reporters) {
    reporter.onRunComplete({
      total: redactedResults.length,
      passed: poolResult.passed,
      failed: poolResult.failed,
      skipped: poolResult.skipped,
      flaky: poolResult.flaky,
      durationMs: poolResult.totalDurationMs,
      ...ifDefined(platformDurations, (value) => ({ platformDurations: value })),
      bailedOut: poolResult.bailedOut,
      ...ifDefined(bailLimit, (value) => ({ bailLimit: value })),
      results: redactedResults,
      platforms,
    });
  }
}

interface MultiProcessAttemptParams {
  opts: TestCommandOptions;
  config: ProvConfig;
  platforms: Platform[];
  flowDir: string;
  flowDirs: string[];
  rawCliPaths: string[];
  workDir: string;
  configPath?: string;
  configDir: string;
  outputDir: string;
  reporterNames: string;
  resolvedTimingsFile?: string | undefined;
  resolvedWriteTimingsFile?: string | undefined;
  resolveFromConfig: (p: string) => string;
  runStartedAt: number;
}

async function discoverMultiProcessWorkUnits(params: MultiProcessAttemptParams) {
  const { opts, config, outputDir, resolvedTimingsFile } = params;
  const discoveryInput: FlowDiscoveryInput = {
    flowDir: params.flowDir,
    flowDirs: params.flowDirs,
    cwd: params.workDir,
    configPath: params.configPath,
    tags: opts.tags,
    grep: opts.grep,
    grepInvert: opts.grepInvert,
    passWithNoTests: opts.passWithNoTests,
    platforms: params.platforms,
    timingsFile: resolvedTimingsFile,
    lastFailed: opts.lastFailed,
    changed: opts.changed,
    changedSince: opts.changedSince,
    filters: config.filters,
    outputDir,
  };
  const [mpFlowResult, mpPriorRunState, mpTimingsHints] = await Promise.all([
    discoverAndFilterFlows(discoveryInput),
    readLastRunState(createLastRunStatePath(outputDir)),
    resolvedTimingsFile ? readDurationHintsFile(resolvedTimingsFile) : Promise.resolve({}),
  ]);
  if (!mpFlowResult.ok) {
    return {
      ok: false as const,
      earlyResult: {
        success: mpFlowResult.success,
        watchRoots: mpFlowResult.watchRoots,
        summary: emptyTestCommandResult(mpFlowResult.success, Date.now() - params.runStartedAt),
      },
    };
  }
  const mpDurationHints = {
    ...mpTimingsHints,
    ...extractDurationHints(mpPriorRunState),
  };
  // Group serial suites FIRST before sorting units by duration hints so serial groups stay intact across --processes (2.5)
  const orderedUnits = buildOrderedWorkUnits(mpFlowResult.selectedFlows, mpDurationHints);
  return { ok: true as const, orderedUnits, mpFlowResult };
}

async function executeMultiProcessRun(
  params: MultiProcessAttemptParams,
  cliEntrypoint: string,
  requestedWorkers: number,
  maxWorkersPerProcess: number | undefined,
  effectivePlan: { processCount: number; workersPerProcess: number[] },
  orderedUnits: ReturnType<typeof buildOrderedWorkUnits>,
  mpFlowResult: {
    selectedLoadedFlows: LoadedFlowSource[];
    watchRoots: string[];
    filterSummaries: string[];
  },
): Promise<RunTestCommandOnceResult> {
  const { opts, config, platforms, outputDir, workDir, rawCliPaths } = params;
  const totalFlowCountMp = orderedUnits.reduce((acc, u) => acc + u.length, 0);
  console.log(
    `Running ${totalFlowCountMp} flow(s) across ${effectivePlan.processCount} OS processes (${effectivePlan.workersPerProcess.join("+")} workers, dynamic longest-first queue)...\n`,
  );

  const { redactor, reporters } = await setupReporters(
    params.reporterNames,
    config,
    params.resolveFromConfig,
    opts.appiumUrl,
    opts,
    mpFlowResult.filterSummaries,
  );
  const flatFlows = orderedUnits.flat();
  const affinityByFlow = new Map<string, string>();
  for (const flow of flatFlows) {
    if (flow.config.affinity) affinityByFlow.set(flow.name, flow.config.affinity);
  }
  const queueServer = await startSharedFlowQueueServer(
    orderedUnits.map((unit) => unit.map((f) => f.name)),
    {
      claimOf: queueClaimOf(flatFlows, config.scheduling),
      ...whenObj(affinityByFlow.size > 0, { affinityByFlow }),
      bail: opts.bail,
    },
  );

  const runTag = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
  const shardOutDirs: string[] = [];
  const dropShardDirs = () => {
    for (const dir of shardOutDirs) rmSync(dir, { recursive: true, force: true });
  };
  // A cancelled run exits without reaching the `finally` below.
  process.once("exit", dropShardDirs);

  const hookManager = createParentHookContextManager(
    platforms[0] ?? "web",
    config,
    params.resolveFromConfig,
    opts.updateBaselines,
  );

  try {
    if (config.hooks?.beforeAll) {
      await config.hooks.beforeAll(await hookManager.getContext());
      if (!config.hooks.afterAll) {
        await hookManager.cleanup();
      }
    }

    const poolResult = await runMultiProcessPool({
      queue: queueServer,
      expectedFlowNames: orderedUnits.flat().map((f) => f.name),
      platform: platforms[0],
      totalWorkers: requestedWorkers,
      maxWorkersPerProcess,
      processes: effectivePlan.processCount,
      buildShardCommand: (shardIndex, _shardTotal, workerCount, workerOffset) => {
        const shardOutDir = join(tmpdir(), `spana-mp-${runTag}-p${shardIndex}`);
        const reportPath = join(shardOutDir, "results.json");
        shardOutDirs.push(shardOutDir);
        const args = buildWorkerCliArgs({
          cliEntrypoint,
          flowPaths: rawCliPaths,
          platforms,
          workerCount,
          browser: opts.browser,
          configPath: opts.configPath,
          tags: opts.tags,
          grep: opts.grep,
          grepInvert: opts.grepInvert,
          changedSince: opts.changedSince,
          retries: opts.retries,
          jsCoverage: opts.jsCoverage,
          recordImpact: opts.recordImpact,
          trace: opts.trace,
          filmstrip: opts.filmstrip,
          profile: opts.profile,
          headed: opts.headed,
          bail: opts.bail,
          maxContextsPerBrowser: opts.maxContextsPerBrowser,
          virtualClock: opts.virtualClock,
          strictCache: opts.strictCache,
          noCache: opts.noCache,
          cacheDir: opts.cacheDir,
        });
        return {
          command: process.execPath,
          args,
          cwd: workDir,
          env: {
            SPANA_WORKER_PROCESS: "1",
            SPANA_QUEUE_URL: queueServer.url,
            SPANA_OUTPUT_DIR: shardOutDir,
            SPANA_WORKER_REPORT_PATH: reportPath,
            SPANA_WORKER_INDEX_OFFSET: String(workerOffset),
            SPANA_WORKER_COUNT: String(requestedWorkers),
            ...whenObj(workerCount === 1, { SPANA_WORKER_INDEX: String(workerOffset) }),
            ...workerWarmScope(config, shardIndex),
          },
          reportJsonPath: reportPath,
        };
      },
    });

    const mergedResults = await mergeShardArtifactsAndRewriteResults(
      shardOutDirs,
      outputDir,
      poolResult.results,
    );
    const redactedResults = mergedResults.map(createResultRedactor(redactor));
    console.log(formatPoolUtilization(poolResult));
    notifyMultiProcessReporters(reporters, poolResult, redactedResults, platforms, opts.bail);

    if (config.artifacts?.stepFrames?.enabled) {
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

    if (config.hooks?.afterAll) {
      try {
        const afterHookCtx = await hookManager.getContext();
        await config.hooks.afterAll({ ...afterHookCtx, summary: { results: redactedResults } });
      } catch (hookError) {
        console.warn(`afterAll hook failed: ${formatError(hookError)}`);
      }
    }

    await persistMultiProcessArtifacts({
      outputDir,
      flowDir: params.flowDir,
      platforms,
      mergedResults,
      selectedLoadedFlows: mpFlowResult.selectedLoadedFlows,
      resolvedWriteTimingsFile: params.resolvedWriteTimingsFile,
    });

    return {
      success: poolResult.failed === 0,
      watchRoots: mpFlowResult.watchRoots,
      summary: summarizeTestResults(
        redactedResults,
        poolResult.totalDurationMs,
        poolResult.failed === 0,
      ),
    };
  } finally {
    process.removeListener("exit", dropShardDirs);
    dropShardDirs();
    await hookManager.cleanup();
    await queueServer.close();
  }
}

export async function tryRunMultiProcessMode(
  params: MultiProcessAttemptParams,
): Promise<RunTestCommandOnceResult | null> {
  const { opts, config } = params;
  const pool = resolveProcessPool(opts, config);
  if (!pool) return null;
  const { cliEntrypoint, maxWorkersPerProcess, requestedWorkers, plan } = pool;

  const discovered = await discoverMultiProcessWorkUnits(params);
  if (!discovered.ok) return discovered.earlyResult;

  const effectiveProcesses = Math.min(
    plan.processCount,
    Math.max(1, discovered.orderedUnits.length),
  );
  const effectivePlan = planProcessPool(requestedWorkers, maxWorkersPerProcess, effectiveProcesses);
  if (effectivePlan.processCount <= 1) return null;

  // The worker processes use these servers, so they start and stop here.
  const webServers = await startSharedWebServers(config.webServer, params.configDir);
  try {
    return await executeMultiProcessRun(
      params,
      cliEntrypoint,
      requestedWorkers,
      maxWorkersPerProcess,
      effectivePlan,
      discovered.orderedUnits,
      discovered.mpFlowResult,
    );
  } finally {
    await webServers.stopAll();
  }
}
