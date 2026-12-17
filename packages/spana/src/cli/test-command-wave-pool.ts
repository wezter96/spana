import { resolve } from "node:path";
import { Predicate } from "effect";
import type { FlowDefinition } from "../api/flow.js";
import { ifDefined, ifTruthy } from "../core/compact.js";
import type { EngineConfig, TestResult } from "../core/engine.js";
import { buildOrderedWorkUnits } from "../core/parallel.js";
import type { ProjectConfig } from "../core/projects.js";
import { executeFlowSafely, missingResults, warnMissing } from "../core/result-invariant.js";
import { focusFlows, getFlowSkip } from "../core/runner.js";
import { createWorkScheduler, ScheduleLocks, unitClaim } from "../core/scheduling.js";
import { createWorkerHooks } from "../core/worker-hooks.js";
import { resolveDriverAdapter } from "../drivers/adapter-registry.js";
import { createSharedWebWavePool, getWebDriverReuseKey } from "../runtime/local.js";
import type { RuntimeHandle, RuntimeResult } from "../runtime/types.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import { readDurationHintsFile } from "./iteration.js";
import type { ProjectDiscoveryResult, ProjectRunnerContext } from "./test-command-projects.js";

interface PreparedSharedWebProject {
  project: ProjectConfig;
  projConfig: ProvConfig;
  matched: FlowDefinition[];
  results: TestResult[];
}

interface WaveWorkItem {
  projIndex: number;
  unit: FlowDefinition[];
}

export interface WavePoolCallbacks {
  getProjectWorkerLimit: (project: ProjectConfig) => number | undefined;
  resolveProjectFlowDirs: (
    ctx: ProjectRunnerContext,
    project: ProjectConfig,
  ) => { flowDir: string; flowDirs: string[] };
  resolveProjectPlatforms: (ctx: ProjectRunnerContext, project: ProjectConfig) => Platform[];
  buildProjectConfig: (
    config: ProvConfig,
    project: ProjectConfig,
    resolveFromConfig: (p: string) => string,
  ) => ProvConfig;
  discoverProjectFlows: (
    ctx: ProjectRunnerContext,
    project: ProjectConfig,
    flowDir: string,
    flowDirs: string[],
    projPlatforms: Platform[],
  ) => Promise<ProjectDiscoveryResult>;
  applyProjectShard: (
    ctx: ProjectRunnerContext,
    project: ProjectConfig,
    matched: FlowDefinition[],
  ) => FlowDefinition[];
  executeProject: (
    ctx: ProjectRunnerContext,
    project: ProjectConfig,
    allocatedWorkers?: number,
    scheduleLocks?: ScheduleLocks,
  ) => Promise<boolean>;
}

function isLocalSingleWebMode(
  ctx: ProjectRunnerContext,
  projConfig: ProvConfig,
  projPlatforms: Platform[],
): boolean {
  const requestedProcesses = ctx.opts.processes ?? projConfig.defaults?.processes;
  return (
    ctx.executionMode === "local" &&
    !ctx.opts.device &&
    !ctx.opts.devices &&
    !process.env.SPANA_WORKER_PROCESS &&
    !(requestedProcesses && requestedProcesses > 1) &&
    projPlatforms.length === 1 &&
    projPlatforms[0] === "web"
  );
}

function canUseSharedWebPoolForProject(
  ctx: ProjectRunnerContext,
  projConfig: ProvConfig,
  projPlatforms: Platform[],
): boolean {
  if (!isLocalSingleWebMode(ctx, projConfig, projPlatforms)) return false;
  return (
    !projConfig.hooks?.beforeAll &&
    !projConfig.hooks?.afterAll &&
    !projConfig.apps?.web?.bridge &&
    !projConfig.execution?.bridge &&
    !resolveDriverAdapter("web", projConfig.execution?.web?.engine)
  );
}

function collectDiscoveredSharedWebProjects(
  ctx: ProjectRunnerContext,
  discoveredWebProjects: Array<{
    project: ProjectConfig;
    projConfig: ProvConfig;
    discovered: ProjectDiscoveryResult;
  }>,
  callbacks: WavePoolCallbacks,
  outcomes: Map<string, boolean>,
): PreparedSharedWebProject[] {
  const sharedWebProjects: PreparedSharedWebProject[] = [];
  for (const { project, projConfig, discovered } of discoveredWebProjects) {
    if (!discovered.ok) {
      if (!discovered.success) outcomes.set(project.name, false);
      continue;
    }
    const matched = callbacks.applyProjectShard(ctx, project, discovered.matched);
    if (matched.length === 0) {
      console.log(`[project:${project.name}] No matching flows, skipping.`);
      continue;
    }
    sharedWebProjects.push({ project, projConfig, matched, results: [] });
  }
  return sharedWebProjects;
}

async function classifyWaveProjects(
  ctx: ProjectRunnerContext,
  wave: ProjectConfig[],
  callbacks: WavePoolCallbacks,
  outcomes: Map<string, boolean>,
): Promise<{
  sharedWebProjects: PreparedSharedWebProject[];
  fallbackProjects: ProjectConfig[];
}> {
  const fallbackProjects: ProjectConfig[] = [];
  const eligibleWebProjects: Array<{
    project: ProjectConfig;
    projConfig: ProvConfig;
    flowDir: string;
    flowDirs: string[];
    projPlatforms: Platform[];
  }> = [];

  for (const project of wave) {
    const { flowDir, flowDirs } = callbacks.resolveProjectFlowDirs(ctx, project);
    const projPlatforms = callbacks.resolveProjectPlatforms(ctx, project);
    for (const p of projPlatforms) ctx.allProjectPlatforms.add(p);
    const projConfig = callbacks.buildProjectConfig(ctx.config, project, ctx.resolveFromConfig);
    if (!canUseSharedWebPoolForProject(ctx, projConfig, projPlatforms)) {
      fallbackProjects.push(project);
      continue;
    }
    eligibleWebProjects.push({ project, projConfig, flowDir, flowDirs, projPlatforms });
  }

  const discoveredWebProjects = await Promise.all(
    eligibleWebProjects.map(async (entry) => ({
      project: entry.project,
      projConfig: entry.projConfig,
      discovered: await callbacks.discoverProjectFlows(
        ctx,
        entry.project,
        entry.flowDir,
        entry.flowDirs,
        entry.projPlatforms,
      ),
    })),
  );

  const sharedWebProjects = collectDiscoveredSharedWebProjects(
    ctx,
    discoveredWebProjects,
    callbacks,
    outcomes,
  );
  return { sharedWebProjects, fallbackProjects };
}

function buildSharedWaveQueue(sharedWebProjects: PreparedSharedWebProject[]): WaveWorkItem[] {
  const queue: WaveWorkItem[] = [];
  for (const [projIndex, sp] of sharedWebProjects.entries()) {
    const focused = focusFlows(sp.matched);
    const units = buildOrderedWorkUnits(focused);
    console.log(`\n[project:${sp.project.name}] Running ${focused.length} flow(s)...`);
    for (const unit of units) {
      queue.push({ projIndex, unit });
    }
  }
  return queue;
}

function emitWaveResult(ctx: ProjectRunnerContext, result: TestResult, workerName?: string): void {
  if (!workerName) {
    ctx.waveOnResult(result);
    return;
  }
  const withWorker = { ...result, workerName };
  ctx.waveOnResult(withWorker);
}

function createSkippedFlowResult(
  flow: FlowDefinition,
  skipReason: string,
  includeAnnotations: boolean,
  attempts?: number,
): TestResult {
  return {
    name: flow.name,
    platform: "web",
    status: "skipped",
    skipReason,
    durationMs: 0,
    ...ifDefined(attempts, (v) => ({ attempts: v })),
    ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
    ...ifTruthy(includeAnnotations ? flow.config.annotations : undefined, (v) => ({
      annotations: v,
    })),
  };
}

function collectAllUnitSkips(unit: FlowDefinition[]): TestResult[] | null {
  const skips: TestResult[] = [];
  for (const flow of unit) {
    const skip = getFlowSkip(flow, "web");
    if (!skip) return null;
    skips.push(skip);
  }
  return skips;
}

interface SharedWavePoolRuntime {
  ctx: ProjectRunnerContext;
  sharedWebProjects: PreparedSharedWebProject[];
  wavePool: ReturnType<typeof createSharedWebWavePool>;
  waveScheduler: ReturnType<typeof createWorkScheduler<WaveWorkItem>>;
  workerCount: number;
  workerOffset: number;
  bailLimit: number | undefined;
  failureCount: number;
}

interface WorkerSlotState {
  currentDriverKey: string | null;
  currentRuntime: RuntimeResult | null;
  workerHooksByProject: Map<string, ReturnType<typeof createWorkerHooks>>;
}

function getOrCreateWorkerHooks(
  state: WorkerSlotState,
  sp: PreparedSharedWebProject,
  workerIndex: number,
  workerCount: number,
): ReturnType<typeof createWorkerHooks> {
  let hooks = state.workerHooksByProject.get(sp.project.name);
  if (!hooks) {
    hooks = createWorkerHooks(sp.projConfig.hooks, {
      workerIndex,
      parallelIndex: workerIndex,
      workerCount,
      platform: "web",
      project: sp.project.name,
    });
    state.workerHooksByProject.set(sp.project.name, hooks);
  }
  return hooks;
}

async function ensureWorkerRuntime(
  state: WorkerSlotState,
  slotIdx: number,
  workerIndex: number,
  sp: PreparedSharedWebProject,
  wavePool: ReturnType<typeof createSharedWebWavePool>,
): Promise<RuntimeResult> {
  const neededKey = getWebDriverReuseKey(sp.projConfig, workerIndex);
  if (state.currentDriverKey === neededKey && state.currentRuntime) {
    return state.currentRuntime;
  }
  if (state.currentRuntime) {
    await state.currentRuntime.runtime.cleanup().catch(() => {});
    state.currentRuntime = null;
    state.currentDriverKey = null;
  }
  const acquired = await wavePool.acquireRuntime(slotIdx, sp.projConfig, workerIndex);
  state.currentRuntime = acquired;
  state.currentDriverKey = neededKey;
  return acquired;
}

async function executeFlowWithRetries(
  flow: FlowDefinition,
  driver: RuntimeHandle["driver"],
  flowEngineConfig: EngineConfig,
  flowRetries: number,
  isBailed: () => boolean,
): Promise<TestResult> {
  let res = await executeFlowSafely(flow, driver, flowEngineConfig);
  let attempts = 1;
  while (res.status === "failed" && attempts <= flowRetries) {
    if (isBailed()) break;
    res = await executeFlowSafely(flow, driver, flowEngineConfig);
    attempts++;
  }
  if (res.status === "passed" && attempts > 1) {
    res.flaky = true;
  }
  res.attempts = attempts;
  return res;
}

function isPoolBailed(pool: SharedWavePoolRuntime): boolean {
  return pool.bailLimit !== undefined && pool.failureCount >= pool.bailLimit;
}

function getPreExecutionSkip(
  flow: FlowDefinition,
  serialFailed: boolean,
  bailed: boolean,
): TestResult | null {
  if (serialFailed) {
    return createSkippedFlowResult(
      flow,
      "Skipped because an earlier flow in this serial suite failed",
      true,
    );
  }
  if (bailed) {
    return (
      getFlowSkip(flow, "web") ?? createSkippedFlowResult(flow, "Skipped due to bail limit", false)
    );
  }
  return getFlowSkip(flow, "web") ?? null;
}

async function runSingleSharedFlow(params: {
  flow: FlowDefinition;
  sp: PreparedSharedWebProject;
  runtime: RuntimeResult;
  flowEngineConfig: EngineConfig;
  projRetries: number;
  workerName: string;
  workerIndex: number;
  state: WorkerSlotState;
  pool: SharedWavePoolRuntime;
}): Promise<boolean> {
  const { flow, sp, runtime, flowEngineConfig, projRetries, workerName, workerIndex, state, pool } =
    params;
  const flowRetries = flow.config.retries ?? projRetries;
  await getOrCreateWorkerHooks(state, sp, workerIndex, pool.workerCount).start();
  for (const reporter of pool.ctx.projReporters) {
    reporter.onFlowStart?.(flow.name, "web", workerName);
  }
  const res = await executeFlowWithRetries(
    flow,
    runtime.runtime.driver,
    flowEngineConfig,
    flowRetries,
    () => isPoolBailed(pool),
  );
  const redacted = pool.ctx.redactProjResult(res);
  sp.results.push(redacted);
  emitWaveResult(pool.ctx, redacted, workerName);
  if (redacted.status === "failed") {
    pool.failureCount++;
    return true;
  }
  return false;
}

async function executeSharedUnitFlows(params: {
  unit: FlowDefinition[];
  sp: PreparedSharedWebProject;
  runtime: RuntimeResult;
  flowEngineConfig: EngineConfig;
  workerName: string;
  workerIndex: number;
  state: WorkerSlotState;
  pool: SharedWavePoolRuntime;
}): Promise<void> {
  const { unit, sp, runtime, flowEngineConfig, workerName, workerIndex, state, pool } = params;
  const projRetries = pool.ctx.opts.retries ?? sp.projConfig.defaults?.retries ?? 0;
  let serialFailed = false;

  for (const flow of unit) {
    const preSkip = getPreExecutionSkip(flow, serialFailed, isPoolBailed(pool));
    if (preSkip) {
      sp.results.push(preSkip);
      emitWaveResult(pool.ctx, preSkip, workerName);
      continue;
    }
    const failed = await runSingleSharedFlow({
      flow,
      sp,
      runtime,
      flowEngineConfig,
      projRetries,
      workerName,
      workerIndex,
      state,
      pool,
    });
    if (failed && unit.length > 1) serialFailed = true;
  }
}

async function recordWorkerUnitFailure(
  reason: string,
  unit: FlowDefinition[],
  sp: PreparedSharedWebProject,
  workerName: string,
  state: WorkerSlotState,
  pool: SharedWavePoolRuntime,
): Promise<void> {
  const lost = missingResults(
    unit.map((flow) => ({ flow, platform: "web" as const })),
    sp.results,
    () => reason,
  );
  for (const m of lost) {
    const redacted = pool.ctx.redactProjResult(m);
    sp.results.push(redacted);
    pool.failureCount++;
    emitWaveResult(pool.ctx, redacted, workerName);
  }
  if (state.currentRuntime) {
    await state.currentRuntime.runtime.cleanup().catch(() => {});
  }
  state.currentRuntime = null;
  state.currentDriverKey = null;
}

async function processSharedWaveLease(
  item: WaveWorkItem,
  slotIdx: number,
  workerIndex: number,
  workerName: string,
  state: WorkerSlotState,
  pool: SharedWavePoolRuntime,
): Promise<boolean> {
  const sp = pool.sharedWebProjects[item.projIndex];
  if (!sp) return false;

  const allSkips = collectAllUnitSkips(item.unit);
  if (allSkips) {
    for (const skip of allSkips) {
      sp.results.push(skip);
      emitWaveResult(pool.ctx, skip, workerName);
    }
    return false;
  }

  try {
    const runtime = await ensureWorkerRuntime(state, slotIdx, workerIndex, sp, pool.wavePool);
    const flowEngineConfig: EngineConfig = {
      ...runtime.engineConfig,
      debugOnFailure: pool.ctx.opts.debugOnFailure,
      updateBaselines: pool.ctx.opts.updateBaselines,
      workerIndex,
      parallelIndex: workerIndex,
    };
    await executeSharedUnitFlows({
      unit: item.unit,
      sp,
      runtime,
      flowEngineConfig,
      workerName,
      workerIndex,
      state,
      pool,
    });
    return false;
  } catch (error) {
    const message = Predicate.isError(error) ? error.message : String(error);
    await recordWorkerUnitFailure(
      `worker ${workerName} failed: ${message}`,
      item.unit,
      sp,
      workerName,
      state,
      pool,
    );
    return Predicate.isError(error) && error.name === "WorkerHookError";
  }
}

async function runSharedWebPoolWorker(slotIdx: number, pool: SharedWavePoolRuntime): Promise<void> {
  const workerName = pool.workerCount > 1 ? `Chromium #${slotIdx + 1}` : "web";
  const workerIndex = pool.workerOffset + slotIdx;
  const state: WorkerSlotState = {
    currentDriverKey: null,
    currentRuntime: null,
    workerHooksByProject: new Map(),
  };

  // Driver identity includes the resolved worker URL, emulation, credentials
  // and storage state. Reuse a compatible driver without relaxing flow resets.
  const keys = pool.sharedWebProjects.map((sp) => getWebDriverReuseKey(sp.projConfig, workerIndex));
  const preference = {
    lookahead: pool.workerCount,
    matches: ([item]: WaveWorkItem[]) =>
      item !== undefined && keys[item.projIndex] === state.currentDriverKey,
  };
  try {
    while (!isPoolBailed(pool)) {
      const lease = await pool.waveScheduler.next(state.currentDriverKey ? preference : undefined);
      if (!lease) break;
      const item = lease.unit[0];
      try {
        if (!item) continue;
        const stopWorker = await processSharedWaveLease(
          item,
          slotIdx,
          workerIndex,
          workerName,
          state,
          pool,
        );
        if (stopWorker) break;
      } finally {
        lease.release();
      }
    }
  } finally {
    await Promise.all(Array.from(state.workerHooksByProject.values(), (h) => h.finish()));
    if (state.currentRuntime) {
      await state.currentRuntime.runtime.cleanup().catch(() => {});
    }
  }
}

function drainBailedWaveItems(pool: SharedWavePoolRuntime): void {
  if (!isPoolBailed(pool)) return;
  for (const [item] of pool.waveScheduler.takeRemaining()) {
    if (!item) continue;
    const sp = pool.sharedWebProjects[item.projIndex];
    if (!sp) continue;
    for (const flow of item.unit) {
      const skipped =
        getFlowSkip(flow, "web") ??
        createSkippedFlowResult(flow, "Skipped due to bail limit", false, 0);
      sp.results.push(skipped);
      pool.ctx.waveOnResult(skipped);
    }
  }
}

function finalizeSharedWebProjects(
  ctx: ProjectRunnerContext,
  sharedWebProjects: PreparedSharedWebProject[],
  outcomes: Map<string, boolean>,
): void {
  for (const sp of sharedWebProjects) {
    // Invariant: every flow queued for this project has a result.
    const lost = missingResults(
      focusFlows(sp.matched).map((flow) => ({ flow, platform: "web" as const })),
      sp.results,
      () => "the shared web pool finished without a result for it",
    );
    warnMissing(`project ${sp.project.name}`, lost);
    for (const m of lost) {
      sp.results.push(m);
      ctx.waveOnResult(m);
    }
    ctx.allProjectResults.push(...sp.results);
    const passed = sp.results.filter((r) => r.status === "passed").length;
    const failed = sp.results.filter((r) => r.status === "failed").length;
    const skipped = sp.results.filter((r) => r.status === "skipped").length;
    console.log(
      `[project:${sp.project.name}] ${passed} passed, ${failed} failed, ${skipped} skipped`,
    );
    if (failed > 0) outcomes.set(sp.project.name, false);
  }
}

async function runSharedWebWavePool(
  ctx: ProjectRunnerContext,
  sharedWebProjects: PreparedSharedWebProject[],
  waveLocks: ScheduleLocks,
  callbacks: WavePoolCallbacks,
  outcomes: Map<string, boolean>,
): Promise<void> {
  const queue = buildSharedWaveQueue(sharedWebProjects);
  // Sort complete units only within the current dependency wave. Sorting
  // individual flows would detach serial hooks from their prerequisites.
  const timings = ctx.opts.timingsFile ?? ctx.config.defaults?.timingsFile;
  const costs = new Map<WaveWorkItem, number>();
  if (timings && queue.length > 1) {
    const hints = await readDurationHintsFile(resolve(ctx.opts.cwd ?? process.cwd(), timings));
    for (const item of queue) {
      costs.set(
        item,
        item.unit.reduce((sum, flow) => sum + (hints[flow.name] ?? 0), 0),
      );
    }
    queue.sort((a, b) => (costs.get(b) ?? 0) - (costs.get(a) ?? 0));
  }
  if (queue.length > 0) {
    const workerCount = Math.min(ctx.globalWorkerBudget, queue.length);
    const wavePool = createSharedWebWavePool(workerCount);
    const workerOffset = Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
    const waveScheduler = createWorkScheduler(
      queue.map((item) => [item]),
      {
        weightOf: ([item]) => (item && costs.get(item)) || 1,
        claimOf: ([item]) => {
          const sp = item ? sharedWebProjects[item.projIndex] : undefined;
          if (!item || !sp) return unitClaim([], ctx.config.scheduling);
          const limit = callbacks.getProjectWorkerLimit(sp.project);
          const slots = limit ? [{ key: `project:${sp.project.name}`, max: limit }] : undefined;
          return unitClaim(item.unit, ctx.config.scheduling, slots);
        },
        locks: waveLocks,
      },
    );
    const poolRuntime: SharedWavePoolRuntime = {
      ctx,
      sharedWebProjects,
      wavePool,
      waveScheduler,
      workerCount,
      workerOffset,
      bailLimit: ctx.opts.bail,
      failureCount: 0,
    };

    try {
      try {
        await Promise.all(
          Array.from({ length: workerCount }, (_, s) => runSharedWebPoolWorker(s, poolRuntime)),
        );
      } finally {
        waveScheduler.close();
      }
      drainBailedWaveItems(poolRuntime);
    } finally {
      await wavePool.closeAll();
    }
  }
  finalizeSharedWebProjects(ctx, sharedWebProjects, outcomes);
}

async function runFallbackWaveProjects(
  ctx: ProjectRunnerContext,
  fallbackProjects: ProjectConfig[],
  waveLocks: ScheduleLocks,
  callbacks: WavePoolCallbacks,
  outcomes: Map<string, boolean>,
): Promise<void> {
  const maxConcurrentProjects = Math.min(fallbackProjects.length, ctx.globalWorkerBudget);
  const baseWorkersPerProj = Math.max(
    1,
    Math.floor(ctx.globalWorkerBudget / maxConcurrentProjects),
  );
  const extraWorkerSlots =
    fallbackProjects.length <= ctx.globalWorkerBudget
      ? ctx.globalWorkerBudget - baseWorkersPerProj * maxConcurrentProjects
      : 0;
  const fallbackOutcomes: boolean[] = Array.from({ length: fallbackProjects.length }, () => true);
  let nextFbIdx = 0;

  const runFbSlot = async (slotIdx: number) => {
    const slotBudget = baseWorkersPerProj + (slotIdx < extraWorkerSlots ? 1 : 0);
    while (true) {
      const idx = nextFbIdx++;
      const fbProject = fallbackProjects[idx];
      if (!fbProject) break;
      const limit = callbacks.getProjectWorkerLimit(fbProject);
      fallbackOutcomes[idx] = await callbacks.executeProject(
        ctx,
        fbProject,
        Math.min(slotBudget, limit ?? slotBudget),
        waveLocks,
      );
    }
  };
  await Promise.all(Array.from({ length: maxConcurrentProjects }, (_, s) => runFbSlot(s)));
  fallbackProjects.forEach((p, i) => {
    if (!fallbackOutcomes[i]) outcomes.set(p.name, false);
  });
}

export async function executeWaveDynamicPool(
  ctx: ProjectRunnerContext,
  wave: ProjectConfig[],
  callbacks: WavePoolCallbacks,
): Promise<Map<string, boolean>> {
  const outcomes = new Map<string, boolean>(wave.map((p) => [p.name, true]));
  const [only] = wave;
  if (wave.length === 1 && only) {
    outcomes.set(
      only.name,
      await callbacks.executeProject(
        ctx,
        only,
        callbacks.getProjectWorkerLimit(only) ?? ctx.globalWorkerBudget,
      ),
    );
    return outcomes;
  }

  // Projects of one wave run at the same time: exclusive flows and locks hold across them.
  const waveLocks = new ScheduleLocks();
  const { sharedWebProjects, fallbackProjects } = await classifyWaveProjects(
    ctx,
    wave,
    callbacks,
    outcomes,
  );
  if (sharedWebProjects.length > 0) {
    await runSharedWebWavePool(ctx, sharedWebProjects, waveLocks, callbacks, outcomes);
  }
  if (fallbackProjects.length > 0) {
    await runFallbackWaveProjects(ctx, fallbackProjects, waveLocks, callbacks, outcomes);
  }
  return outcomes;
}
