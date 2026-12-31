import { Predicate } from "effect";
import { ifDefined, ifTruthy } from "./compact.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { FlowDefinition } from "../api/flow.js";
import {
  beginManagedSuiteLifecycle,
  reconcileSuiteAfterAllCounts,
  settleSuiteFlow,
} from "../api/suite.js";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import type { Platform } from "../schemas/selector.js";
import type { TestResult, EngineConfig } from "./engine.js";
import {
  executeFlowSafely,
  missingResults,
  notifySafely,
  warnMissing,
} from "./result-invariant.js";
import { classifyError } from "../report/classify-error.js";
import { formatError } from "../errors.js";
import { buildOrderedWorkUnits, runParallel, type DeviceWorkerConfig } from "./parallel.js";
import { focusFlows, getFlowSkip } from "./runner.js";
import {
  createWorkScheduler,
  unitClaim,
  type ScheduleLocks,
  type SchedulingConfig,
  type UnitClaim,
} from "./scheduling.js";
import { createWorkerHooks, runWorkerCount } from "./worker-hooks.js";

export interface PlatformConfig {
  platform: Platform;
  driver: RawDriverService;
  engineConfig: EngineConfig;
  /** Additional workers for parallel execution within this platform. */
  additionalWorkers?: DeviceWorkerConfig[];
}

export interface OrchestrateOptions {
  retries?: number;
  /** Delay in ms between retry attempts. Default: 0 (immediate). */
  retryDelay?: number;
  bail?: number;
  /** Run platforms concurrently instead of serially. Default: false. */
  parallelPlatforms?: boolean | undefined;
  /** Optional prior per-flow durations (ms) to schedule longest flows first in parallel mode. */
  durationHintsMs?: Record<string, number>;
  /** Optional dynamic cross-process flow claimer (for `spana test --workers N --processes M`). */
  claimNextFlow?: () => Promise<FlowDefinition | null>;
  /** Optional dynamic cross-process work-unit claimer preserving indivisible serial groups across `--processes M`. */
  claimNextWorkUnit?: (finished?: FlowDefinition[]) => Promise<FlowDefinition[] | null>;
  /** Give back a claimed unit's locks when a worker stops without claiming again. */
  releaseWorkUnit?: ((unit: FlowDefinition[]) => Promise<void>) | undefined;
  /** Exclusive flows / locks by tag (`config.scheduling`). */
  scheduling?: SchedulingConfig | undefined;
  /** The run's shared locks (projects that run at the same time). */
  scheduleLocks?: ScheduleLocks | undefined;
  /** Extra claim on every unit (a project's `workers` cap). */
  extraClaim?: Pick<UnitClaim, "slots"> | undefined;
  /** Project name, for `hooks.beforeWorker` / `afterWorker`. */
  project?: string | undefined;
  /** Called before each flow starts executing. */
  onFlowStart?: ((name: string, platform: Platform, workerName?: string) => void) | undefined;
  /** Called after each flow finishes (pass, fail, or skip). */
  onResult?: ((result: TestResult) => void) | undefined;
}

export interface OrchestratorResult {
  results: TestResult[];
  totalDurationMs: number;
  platformDurations?: Partial<Record<Platform, number>>;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  bailedOut?: boolean;
  bailLimit?: number;
  workerStats?: Map<string, { flowCount: number; totalMs: number }>;
}

interface SingleWorkerContext {
  platform: Platform;
  driver: RawDriverService;
  singleEngineConfig: EngineConfig;
  options: OrchestrateOptions | undefined;
  retryDelay: number;
  workerHooks: ReturnType<typeof createWorkerHooks>;
  failedSerialGroups: Set<string>;
  results: TestResult[];
  expected: FlowDefinition[];
  shouldBail: () => boolean;
  noteFailure: (count?: number) => void;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function wrapReporterOptions(
  options: OrchestrateOptions | undefined,
): OrchestrateOptions | undefined {
  if (!options) return undefined;
  const { onResult, onFlowStart } = options;
  return {
    ...options,
    onResult: onResult && ((r) => notifySafely("onResult", () => onResult(r))),
    onFlowStart:
      onFlowStart && ((n, p, w) => notifySafely("onFlowStart", () => onFlowStart(n, p, w))),
  };
}

function filterPlatformFlows(flows: FlowDefinition[], platform: Platform): FlowDefinition[] {
  return flows.filter((f) => {
    const fp = f.config.platforms;
    return !fp || fp.includes(platform);
  });
}

function pushAndNotify(
  result: TestResult,
  results: TestResult[],
  onResult?: (result: TestResult) => void,
): void {
  results.push(result);
  onResult?.(result);
}

function makeBailSkipResult(
  flow: FlowDefinition,
  platform: Platform,
  includeTags: boolean,
): TestResult {
  const existing = getFlowSkip(flow, platform);
  if (existing) return existing;
  const base: TestResult = {
    name: flow.name,
    platform,
    status: "skipped",
    skipReason: "Skipped due to bail limit",
    durationMs: 0,
  };
  if (includeTags && flow.config.tags) {
    return { ...base, tags: flow.config.tags };
  }
  return base;
}

async function settleSuiteFlowSafely(flow: FlowDefinition, platform: Platform): Promise<void> {
  try {
    await settleSuiteFlow(flow, platform);
  } catch (hookError) {
    console.warn(`afterAll hook failed: ${formatError(hookError)}`);
  }
}

async function emitBailSkips(
  flows: FlowDefinition[],
  platform: Platform,
  includeTags: boolean,
  results: TestResult[],
  onResult?: (result: TestResult) => void,
): Promise<void> {
  for (const flow of flows) {
    pushAndNotify(makeBailSkipResult(flow, platform, includeTags), results, onResult);
    await settleSuiteFlowSafely(flow, platform);
  }
}

function makeSerialGroupSkip(flow: FlowDefinition, platform: Platform): TestResult {
  return {
    name: flow.name,
    platform,
    status: "skipped",
    skipReason: "Skipped because an earlier flow in this serial suite failed",
    durationMs: 0,
    ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
    ...ifTruthy(flow.config.annotations, (v) => ({ annotations: v })),
  };
}

function buildHookContext(
  driver: RawDriverService,
  engineConfig: EngineConfig,
  platform: Platform,
  workerIndex: number,
  parallelIndex: number,
) {
  const app = createPromiseApp(
    driver,
    engineConfig.appId,
    engineConfig.coordinatorConfig,
    undefined,
    {
      platform,
      ...ifDefined(engineConfig.storybook, (defined) => ({ storybook: defined })),
      ...ifDefined(engineConfig.launchOptions, (defined) => ({ launchOptions: defined })),
      ...ifDefined(engineConfig.visualRegression, (defined) => ({ visualRegression: defined })),
    },
  );
  const expect = createPromiseExpect(
    driver,
    engineConfig.coordinatorConfig,
    undefined,
    {
      flowFilePath: "",
      flowName: "beforeAll/afterAll",
      platform,
      updateBaselines: engineConfig.updateBaselines ?? false,
    },
    engineConfig.visualRegression,
  );
  return { app, expect, platform, workerIndex, parallelIndex };
}

async function runBeforeAllHook(params: {
  hooks: EngineConfig["hooks"];
  isChildWorkerProcess: boolean;
  createHookContext: () => ReturnType<typeof buildHookContext>;
  platformFlows: FlowDefinition[];
  platform: Platform;
  results: TestResult[];
  options: OrchestrateOptions | undefined;
  noteFailure: (count?: number) => void;
}): Promise<boolean> {
  const { hooks, isChildWorkerProcess } = params;
  if (!hooks?.beforeAll || isChildWorkerProcess) return true;
  try {
    await hooks.beforeAll(params.createHookContext());
    return true;
  } catch (error) {
    const classified = classifyError(Predicate.isError(error) ? error : new Error(String(error)));
    for (const flow of params.platformFlows) {
      const result: TestResult = getFlowSkip(flow, params.platform) ?? {
        name: flow.name,
        platform: params.platform,
        status: "failed",
        durationMs: 0,
        error: classified,
        ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
        ...ifTruthy(flow.config.annotations, (v) => ({ annotations: v })),
      };
      pushAndNotify(result, params.results, params.options?.onResult);
    }
    params.noteFailure(params.results.filter((result) => result.status === "failed").length);
    return false;
  }
}

async function runAfterAllHook(
  hooks: EngineConfig["hooks"],
  isChildWorkerProcess: boolean,
  createHookContext: () => ReturnType<typeof buildHookContext>,
  summaryResults: TestResult[],
): Promise<void> {
  if (!hooks?.afterAll || isChildWorkerProcess) return;
  try {
    await hooks.afterAll({
      ...createHookContext(),
      summary: { results: summaryResults },
    });
  } catch (hookError) {
    console.warn(`afterAll hook failed: ${formatError(hookError)}`);
  }
}

async function runParallelPlatform(
  platformConfig: PlatformConfig,
  additionalWorkers: DeviceWorkerConfig[],
  platformFlows: FlowDefinition[],
  options: OrchestrateOptions | undefined,
  noteFailure: (count?: number) => void,
) {
  const { platform, driver, engineConfig } = platformConfig;
  const allWorkers: DeviceWorkerConfig[] = [
    {
      id: `${platform}-primary`,
      name: platform,
      driver,
      engineConfig,
    },
    ...additionalWorkers,
  ];
  return runParallel({
    workers: allWorkers,
    flows: platformFlows,
    retries: options?.retries ?? 0,
    retryDelay: options?.retryDelay ?? 0,
    bail: options?.bail,
    durationHintsMs: options?.durationHintsMs,
    claimNextFlow: options?.claimNextFlow,
    claimNextWorkUnit: options?.claimNextWorkUnit,
    releaseWorkUnit: options?.releaseWorkUnit,
    scheduling: options?.scheduling,
    scheduleLocks: options?.scheduleLocks,
    extraClaim: options?.extraClaim,
    project: options?.project,
    onFlowStart: (name, workerName) => {
      options?.onFlowStart?.(name, platform, workerName);
    },
    onFlowComplete: (result, workerName) => {
      const resultWithWorker = { ...result, workerName };
      options?.onResult?.(resultWithWorker);
      if (result.status === "failed") noteFailure();
    },
  });
}

async function executeFlowWithRetries(
  flow: FlowDefinition,
  driver: RawDriverService,
  singleEngineConfig: EngineConfig,
  retries: number,
  retryDelay: number,
  shouldBail: () => boolean,
): Promise<TestResult> {
  let result = await executeFlowSafely(flow, driver, singleEngineConfig);
  if (result.status !== "failed" || retries <= 0) return result;

  let attempts = 1;
  for (let retry = 0; retry < retries; retry++) {
    if (shouldBail()) break;
    await sleep(retryDelay);
    const retryResult = await executeFlowSafely(flow, driver, singleEngineConfig);
    attempts++;
    if (retryResult.status === "passed") {
      return { ...retryResult, flaky: true, attempts };
    }
    result = { ...retryResult, attempts };
  }
  return { ...result, attempts };
}

async function executeSingleFlow(ctx: SingleWorkerContext, flow: FlowDefinition): Promise<void> {
  const sg = flow.config.serialGroup;
  if (sg && ctx.failedSerialGroups.has(sg)) {
    pushAndNotify(makeSerialGroupSkip(flow, ctx.platform), ctx.results, ctx.options?.onResult);
    await settleSuiteFlowSafely(flow, ctx.platform);
    return;
  }
  const skip = getFlowSkip(flow, ctx.platform);
  if (skip) {
    pushAndNotify(skip, ctx.results, ctx.options?.onResult);
    await settleSuiteFlowSafely(flow, ctx.platform);
    return;
  }
  await ctx.workerHooks.start();
  const retries = flow.config.retries ?? ctx.options?.retries ?? 0;
  ctx.options?.onFlowStart?.(flow.name, ctx.platform);
  const result = await executeFlowWithRetries(
    flow,
    ctx.driver,
    ctx.singleEngineConfig,
    retries,
    ctx.retryDelay,
    ctx.shouldBail,
  );
  pushAndNotify(result, ctx.results, ctx.options?.onResult);
  await settleSuiteFlowSafely(flow, ctx.platform);
  if (result.status === "failed") {
    if (sg) ctx.failedSerialGroups.add(sg);
    ctx.noteFailure();
  }
}

async function runClaimedUnit(
  ctx: SingleWorkerContext,
  unit: FlowDefinition[],
  track = true,
): Promise<void> {
  const own = filterPlatformFlows(unit, ctx.platform);
  if (track) ctx.expected.push(...own);
  for (const flow of own) {
    if (ctx.shouldBail()) {
      pushAndNotify(
        makeBailSkipResult(flow, ctx.platform, true),
        ctx.results,
        ctx.options?.onResult,
      );
      await settleSuiteFlowSafely(flow, ctx.platform);
      continue;
    }
    await executeSingleFlow(ctx, flow);
  }
}

async function runClaimNextWorkUnitMode(
  ctx: SingleWorkerContext,
  claimNextWorkUnit: NonNullable<OrchestrateOptions["claimNextWorkUnit"]>,
): Promise<void> {
  let held: FlowDefinition[] | undefined;
  try {
    while (!ctx.shouldBail()) {
      const finished = held;
      held = undefined;
      const unit = await claimNextWorkUnit(finished);
      if (!unit || unit.length === 0) break;
      held = unit;
      await runClaimedUnit(ctx, unit);
    }
  } finally {
    if (held && ctx.options?.releaseWorkUnit) {
      await ctx.options.releaseWorkUnit(held).catch(() => {});
    }
  }
}

async function runScheduledMode(
  ctx: SingleWorkerContext,
  platformFlows: FlowDefinition[],
): Promise<void> {
  ctx.expected.push(...platformFlows);
  const scheduler = createWorkScheduler(buildOrderedWorkUnits(platformFlows), {
    claimOf: (unit) => unitClaim(unit, ctx.options?.scheduling, ctx.options?.extraClaim?.slots),
    locks: ctx.options?.scheduleLocks,
  });
  try {
    while (!ctx.shouldBail()) {
      const lease = await scheduler.next();
      if (!lease) break;
      try {
        await runClaimedUnit(ctx, lease.unit, false);
      } finally {
        lease.release();
      }
    }
    for (const unit of scheduler.takeRemaining()) {
      await runClaimedUnit(ctx, unit, false);
    }
  } finally {
    scheduler.close();
  }
}

async function runClaimNextFlowMode(
  ctx: SingleWorkerContext,
  claimNextFlow: NonNullable<OrchestrateOptions["claimNextFlow"]>,
): Promise<void> {
  while (!ctx.shouldBail()) {
    const flow = await claimNextFlow();
    if (!flow) break;
    await runClaimedUnit(ctx, [flow]);
  }
}

async function runSerialFlowsMode(
  ctx: SingleWorkerContext,
  platformFlows: FlowDefinition[],
): Promise<void> {
  ctx.expected.push(...platformFlows);
  for (const [index, flow] of platformFlows.entries()) {
    if (ctx.shouldBail()) {
      await emitBailSkips(
        platformFlows.slice(index),
        ctx.platform,
        true,
        ctx.results,
        ctx.options?.onResult,
      );
      break;
    }
    await executeSingleFlow(ctx, flow);
  }
}

function isScheduledRun(
  options: OrchestrateOptions | undefined,
  platformFlows: FlowDefinition[],
): boolean {
  if (options?.claimNextWorkUnit || options?.claimNextFlow) return false;
  if (options?.scheduleLocks !== undefined) return true;
  return platformFlows.some((f) => Object.keys(unitClaim([f], options?.scheduling)).length > 0);
}

async function executeSingleWorkerLoop(
  ctx: SingleWorkerContext,
  platformFlows: FlowDefinition[],
): Promise<string | undefined> {
  try {
    if (ctx.options?.claimNextWorkUnit) {
      await runClaimNextWorkUnitMode(ctx, ctx.options.claimNextWorkUnit);
    } else if (isScheduledRun(ctx.options, platformFlows)) {
      await runScheduledMode(ctx, platformFlows);
    } else if (ctx.options?.claimNextFlow) {
      await runClaimNextFlowMode(ctx, ctx.options.claimNextFlow);
    } else {
      await runSerialFlowsMode(ctx, platformFlows);
    }
    return undefined;
  } catch (error) {
    return Predicate.isError(error) ? error.message : String(error);
  }
}

async function reconcilePlatformMissingResults(
  ctx: SingleWorkerContext,
  stopError: string | undefined,
): Promise<void> {
  const missing = missingResults(
    ctx.expected.map((flow) => ({ flow, platform: ctx.platform })),
    ctx.results,
    () =>
      stopError
        ? `the ${ctx.platform} worker stopped: ${stopError}`
        : "the run finished without a result for it",
  );
  warnMissing(`${ctx.platform} run`, missing);
  for (const m of missing) {
    pushAndNotify(m, ctx.results, ctx.options?.onResult);
  }
  const missingNames = new Set(missing.map((m) => m.name));
  for (const flow of ctx.expected) {
    if (missingNames.has(flow.name)) {
      await settleSuiteFlowSafely(flow, ctx.platform);
    }
  }
  if (missing.length > 0) ctx.noteFailure(missing.length);
}

async function runPlatform(
  flows: FlowDefinition[],
  platformConfig: PlatformConfig,
  rawOptions: OrchestrateOptions | undefined,
  shouldBail: () => boolean,
  noteFailure: (count?: number) => void,
): Promise<{
  results: TestResult[];
  workerStats?: Map<string, { flowCount: number; totalMs: number }>;
}> {
  const { platform, driver, engineConfig } = platformConfig;
  const options = wrapReporterOptions(rawOptions);
  const results: TestResult[] = [];
  const platformFlows = filterPlatformFlows(flows, platform);
  const hasRemoteQueue = Boolean(options?.claimNextWorkUnit || options?.claimNextFlow);
  reconcileSuiteAfterAllCounts(platformFlows, platform);
  if (!hasRemoteQueue) {
    beginManagedSuiteLifecycle(platformFlows, platform);
  }

  if (shouldBail()) {
    await emitBailSkips(platformFlows, platform, false, results, options?.onResult);
    return { results };
  }

  const hooks = engineConfig.hooks;
  const isChildWorkerProcess = process.env.SPANA_WORKER_PROCESS === "1";
  const workerOffset = Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
  const workerIndex = engineConfig.workerIndex ?? workerOffset;
  const parallelIndex = engineConfig.parallelIndex ?? workerOffset;
  const createHookContext = () =>
    buildHookContext(driver, engineConfig, platform, workerIndex, parallelIndex);

  const beforeAllOk = await runBeforeAllHook({
    hooks,
    isChildWorkerProcess,
    createHookContext,
    platformFlows,
    platform,
    results,
    options,
    noteFailure,
  });
  if (!beforeAllOk) return { results };

  const additionalWorkers = platformConfig.additionalWorkers;
  if (additionalWorkers && additionalWorkers.length > 0) {
    const parallelResult = await runParallelPlatform(
      platformConfig,
      additionalWorkers,
      platformFlows,
      options,
      noteFailure,
    );
    await runAfterAllHook(hooks, isChildWorkerProcess, createHookContext, parallelResult.results);
    return {
      results: parallelResult.results,
      workerStats: parallelResult.workerStats,
    };
  }

  const workerHooks = createWorkerHooks(hooks, {
    workerIndex,
    parallelIndex,
    workerCount: runWorkerCount(1),
    platform,
    ...ifTruthy(options?.project, (project) => ({ project })),
  });
  const ctx: SingleWorkerContext = {
    platform,
    driver,
    singleEngineConfig: { ...engineConfig, workerIndex, parallelIndex },
    options,
    retryDelay: options?.retryDelay ?? 0,
    workerHooks,
    failedSerialGroups: new Set<string>(),
    results,
    expected: [],
    shouldBail,
    noteFailure,
  };

  const stopError = await executeSingleWorkerLoop(ctx, platformFlows);
  await workerHooks.finish();
  await reconcilePlatformMissingResults(ctx, stopError);
  await runAfterAllHook(hooks, isChildWorkerProcess, createHookContext, results);
  return { results };
}

export async function orchestrate(
  flows: FlowDefinition[],
  platforms: PlatformConfig[],
  options?: OrchestrateOptions,
): Promise<OrchestratorResult> {
  if (platforms.length === 0) throw new Error("orchestrate requires at least one platform");
  const start = Date.now();
  flows = focusFlows(flows);
  const bail = options?.bail;
  let failureCount = 0;
  let bailedOut = false;

  const shouldBail = () => {
    if (bail !== undefined && failureCount >= bail) {
      bailedOut = true;
      return true;
    }
    return false;
  };

  const noteFailure = (count = 1) => {
    failureCount += count;
  };

  let platformResults: {
    platform: Platform;
    durationMs: number;
    results: TestResult[];
    workerStats?: Map<string, { flowCount: number; totalMs: number }>;
  }[];

  const runTimedPlatform = async (pc: PlatformConfig) => {
    const pStart = Date.now();
    const pr = await runPlatform(flows, pc, options, shouldBail, noteFailure);
    return { platform: pc.platform, durationMs: Date.now() - pStart, ...pr };
  };

  if (options?.parallelPlatforms && platforms.length > 1) {
    platformResults = await Promise.all(platforms.map((pc) => runTimedPlatform(pc)));
  } else {
    platformResults = [];
    for (const pc of platforms) {
      const pr = await runTimedPlatform(pc);
      platformResults.push(pr);
    }
  }

  const allResults = platformResults.flatMap((pr) => pr.results);
  const platformDurations: Partial<Record<Platform, number>> = {};
  for (const pr of platformResults) {
    platformDurations[pr.platform] = (platformDurations[pr.platform] ?? 0) + pr.durationMs;
  }

  const allWorkerStats = new Map<string, { flowCount: number; totalMs: number }>();
  for (const pr of platformResults) {
    if (pr.workerStats) {
      for (const [id, stats] of pr.workerStats) {
        allWorkerStats.set(id, stats);
      }
    }
  }

  return {
    results: allResults,
    totalDurationMs: Date.now() - start,
    platformDurations,
    passed: allResults.filter((r) => r.status === "passed").length,
    failed: allResults.filter((r) => r.status === "failed").length,
    skipped: allResults.filter((r) => r.status === "skipped").length,
    flaky: allResults.filter((r) => r.flaky).length,
    bailedOut,
    ...ifDefined(bail, (defined) => ({ bailLimit: defined })),
    ...ifDefined(allWorkerStats.size > 0 ? allWorkerStats : undefined, (defined) => ({
      workerStats: defined,
    })),
  };
}
