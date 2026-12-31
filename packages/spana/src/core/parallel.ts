import { ifDefined, ifTruthy } from "./compact.js";
import { DriverError } from "../errors.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { FlowDefinition } from "../api/flow.js";
import {
  beginManagedSuiteLifecycle,
  reconcileSuiteAfterAllCounts,
  settleSuiteFlow,
} from "../api/suite.js";
import { formatError } from "../errors.js";
import { Cause, Duration, Effect, Predicate } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { TestResult, EngineConfig } from "./engine.js";
import {
  executeFlowSafely,
  missingResults,
  notifySafely,
  warnMissing,
} from "./result-invariant.js";
import { focusFlows, getFlowSkip } from "./runner.js";
import {
  createWorkScheduler,
  unitClaim,
  type ScheduleLocks,
  type SchedulingConfig,
  type UnitClaim,
} from "./scheduling.js";
import { createWorkerHooks, runWorkerCount } from "./worker-hooks.js";

export interface DeviceWorkerConfig {
  id: string;
  name: string;
  driver: RawDriverService;
  engineConfig: EngineConfig;
}

export interface ParallelRunnerConfig {
  workers: DeviceWorkerConfig[];
  flows: FlowDefinition[];
  retries?: number;
  retryDelay?: number;
  bail?: number | undefined;
  /**
   * Flashwright-inspired longest-test-first scheduling: pass previous flow durations
   * (`flowName -> ms`) so slow flows start immediately on workers instead of straggling at the tail.
   */
  durationHintsMs?: Record<string, number> | undefined;
  /** Optional dynamic cross-process queue claimer (used by `spana test --workers N --processes M`). */
  claimNextFlow?: ((affinity?: string) => Promise<FlowDefinition | null>) | undefined;
  /**
   * Optional dynamic cross-process work-unit claimer preserving indivisible serial groups across
   * `--processes M`. `finished` is the unit this worker just completed (its locks are released).
   */
  claimNextWorkUnit?:
    | ((finished?: FlowDefinition[], affinity?: string) => Promise<FlowDefinition[] | null>)
    | undefined;
  /** Give back a claimed unit's locks when a worker stops without claiming again. */
  releaseWorkUnit?: ((unit: FlowDefinition[]) => Promise<void>) | undefined;
  /** Exclusive flows / locks by tag (`config.scheduling`). Flow-level `exclusive` / `locks` always apply. */
  scheduling?: SchedulingConfig | undefined;
  /** The run's shared locks, when other pools run at the same time (projects). */
  scheduleLocks?: ScheduleLocks | undefined;
  /** Extra claim on every unit (a project's `workers` cap in a shared pool). */
  extraClaim?: Pick<UnitClaim, "slots"> | undefined;
  /** Project name for `hooks.beforeWorker` / `afterWorker`. */
  project?: string | undefined;
  onFlowStart?: (name: string, workerName: string) => void;
  onFlowComplete?: (result: TestResult, workerName: string) => void;
}

function validDurationHintMs(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Group flows by `serialGroup` FIRST (preserving definition order inside each serial group),
 * then order work units descending by total known duration hint (longest first, preserving
 * original unit order on ties).
 */
export function buildOrderedWorkUnits(
  flows: FlowDefinition[],
  durationHintsMs?: Record<string, number>,
): FlowDefinition[][] {
  const units: FlowDefinition[][] = [];
  const serialIndexByGroup = new Map<string, number>();
  for (const f of flows) {
    const sg = f.config.serialGroup;
    if (sg) {
      const existingIdx = serialIndexByGroup.get(sg);
      const existingUnit = existingIdx !== undefined ? units[existingIdx] : undefined;
      if (existingUnit) {
        existingUnit.push(f);
      } else {
        serialIndexByGroup.set(sg, units.length);
        units.push([f]);
      }
    } else {
      units.push([f]);
    }
  }
  if (!durationHintsMs || Object.keys(durationHintsMs).length === 0) {
    return units;
  }
  const unitWeight = (unit: FlowDefinition[]): number =>
    unit.reduce((sum, f) => sum + (validDurationHintMs(durationHintsMs[f.name]) ?? 0), 0);
  return units
    .map((unit, idx) => ({ unit, idx, weight: unitWeight(unit) }))
    .toSorted((a, b) => b.weight - a.weight || a.idx - b.idx)
    .map((entry) => entry.unit);
}

/** Order flows descending by known duration (longest first) while preserving serial group order and tie order. */
export function orderFlowsLongestFirst(
  flows: FlowDefinition[],
  durationHintsMs?: Record<string, number>,
): FlowDefinition[] {
  return buildOrderedWorkUnits(flows, durationHintsMs).flat();
}

export interface ParallelResult {
  results: TestResult[];
  totalDurationMs: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  bailedOut?: boolean;
  workerStats: Map<string, { flowCount: number; totalMs: number }>;
}

interface HeldWorkUnitRef {
  current: FlowDefinition[] | undefined;
  lastAffinity: string | undefined;
}

interface WorkerStatsEntry {
  flowCount: number;
  totalMs: number;
}

interface ParallelRunState {
  config: ParallelRunnerConfig;
  retries: number;
  retryDelay: number;
  workerCount: number;
  workerOffset: number;
  scheduler: ReturnType<typeof createWorkScheduler<FlowDefinition>>;
  results: TestResult[];
  expected: Array<{ flow: FlowDefinition; workerName: string }>;
  workerErrors: Map<string, string>;
  failureCount: number;
}

function tryAsDriverEffect<A>(fn: () => Promise<A>): Effect.Effect<A> {
  return Effect.tryPromise({
    try: fn,
    catch: (error) =>
      new DriverError({
        message: Predicate.isError(error) ? error.message : String(error),
      }),
  }).pipe(Effect.orDie);
}

function buildUnitWeightFn(
  durationHintsMs?: Record<string, number>,
): (unit: FlowDefinition[]) => number {
  const knownHints = durationHintsMs
    ? Object.values(durationHintsMs).filter((v) => validDurationHintMs(v) !== undefined && v > 0)
    : [];
  if (knownHints.length === 0 || !durationHintsMs) {
    return (unit) => unit.length;
  }
  const defaultHint = knownHints.reduce((a, b) => a + b, 0) / knownHints.length;
  return (unit) =>
    unit.reduce((sum, f) => sum + (validDurationHintMs(durationHintsMs[f.name]) ?? defaultHint), 0);
}

function buildBailSkipResult(flow: FlowDefinition, platform: EngineConfig["platform"]): TestResult {
  return (
    getFlowSkip(flow, platform) ?? {
      name: flow.name,
      platform,
      status: "skipped",
      skipReason: "Skipped due to bail limit",
      durationMs: 0,
      attempts: 0,
      ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
    }
  );
}

function buildSerialSkipResult(
  flow: FlowDefinition,
  platform: EngineConfig["platform"],
): TestResult {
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

function recordCompletedFlow(
  state: ParallelRunState,
  result: TestResult,
  workerName: string,
): void {
  state.results.push(result);
  notifySafely("onFlowComplete", () => state.config.onFlowComplete?.(result, workerName));
}

function isBailed(state: ParallelRunState): boolean {
  return state.config.bail !== undefined && state.failureCount >= state.config.bail;
}

async function settleSuiteFlowSafely(
  flow: FlowDefinition,
  platform: EngineConfig["platform"],
): Promise<void> {
  try {
    await settleSuiteFlow(flow, platform);
  } catch (hookError) {
    console.warn(`afterAll hook failed: ${formatError(hookError)}`);
  }
}

function executeFlowWithRetries(
  flow: FlowDefinition,
  worker: DeviceWorkerConfig,
  workerEngineConfig: EngineConfig,
  state: ParallelRunState,
  stats: WorkerStatsEntry,
): Effect.Effect<TestResult> {
  return Effect.gen(function* () {
    const skip = getFlowSkip(flow, workerEngineConfig.platform);
    if (skip) {
      recordCompletedFlow(state, skip, worker.name);
      yield* tryAsDriverEffect(() => settleSuiteFlowSafely(flow, workerEngineConfig.platform));
      return skip;
    }
    const flowRetries = flow.config.retries ?? state.retries;
    notifySafely("onFlowStart", () => state.config.onFlowStart?.(flow.name, worker.name));

    let result = yield* tryAsDriverEffect(() =>
      executeFlowSafely(flow, worker.driver, workerEngineConfig),
    );
    let attempts = 1;
    while (result.status === "failed" && attempts <= flowRetries) {
      if (state.retryDelay > 0) {
        yield* Effect.sleep(Duration.millis(state.retryDelay));
      }
      result = yield* tryAsDriverEffect(() =>
        executeFlowSafely(flow, worker.driver, workerEngineConfig),
      );
      attempts++;
    }

    if (result.status === "passed" && attempts > 1) {
      result.flaky = true;
    }
    result.attempts = attempts;
    stats.flowCount++;
    stats.totalMs += result.durationMs;
    if (result.status === "failed") {
      state.failureCount++;
    }
    recordCompletedFlow(state, result, worker.name);
    yield* tryAsDriverEffect(() => settleSuiteFlowSafely(flow, workerEngineConfig.platform));
    return result;
  });
}

function executeWorkUnit(
  unit: FlowDefinition[],
  worker: DeviceWorkerConfig,
  workerEngineConfig: EngineConfig,
  workerHooks: ReturnType<typeof createWorkerHooks>,
  state: ParallelRunState,
  stats: WorkerStatsEntry,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (const flow of unit) state.expected.push({ flow, workerName: worker.name });
    if (!workerHooks.started && unit.some((f) => !getFlowSkip(f, workerEngineConfig.platform))) {
      yield* tryAsDriverEffect(() => workerHooks.start());
    }
    let serialFailed = false;
    yield* Effect.forEach(
      unit,
      (flow) =>
        Effect.gen(function* () {
          if (serialFailed) {
            recordCompletedFlow(
              state,
              buildSerialSkipResult(flow, workerEngineConfig.platform),
              worker.name,
            );
            yield* tryAsDriverEffect(() =>
              settleSuiteFlowSafely(flow, workerEngineConfig.platform),
            );
            return;
          }
          if (isBailed(state)) {
            recordCompletedFlow(
              state,
              buildBailSkipResult(flow, workerEngineConfig.platform),
              worker.name,
            );
            yield* tryAsDriverEffect(() =>
              settleSuiteFlowSafely(flow, workerEngineConfig.platform),
            );
            return;
          }
          const res = yield* executeFlowWithRetries(flow, worker, workerEngineConfig, state, stats);
          if (res.status === "failed" && unit.length > 1) {
            serialFailed = true;
          }
        }),
      { concurrency: 1, discard: true },
    );
  });
}

function processNextWorkerUnit(
  state: ParallelRunState,
  heldRef: HeldWorkUnitRef,
  runUnit: (unit: FlowDefinition[]) => Effect.Effect<void>,
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const { claimNextWorkUnit, claimNextFlow } = state.config;
    const preferredAffinity = heldRef.lastAffinity;
    if (claimNextWorkUnit) {
      const finished = heldRef.current;
      heldRef.current = undefined;
      const claimedUnit = yield* tryAsDriverEffect(() =>
        claimNextWorkUnit(finished, preferredAffinity),
      );
      if (!claimedUnit || claimedUnit.length === 0) return false;
      heldRef.current = claimedUnit;
      heldRef.lastAffinity = claimedUnit[0]?.config.affinity ?? preferredAffinity;
      yield* runUnit(claimedUnit);
      return true;
    }

    if (claimNextFlow) {
      const claimed = yield* tryAsDriverEffect(() => claimNextFlow(preferredAffinity));
      if (!claimed) return false;
      heldRef.lastAffinity = claimed.config.affinity ?? preferredAffinity;
      yield* runUnit([claimed]);
      return true;
    }

    const preference = preferredAffinity
      ? {
          lookahead: 16,
          matches: (unit: FlowDefinition[]) => unit[0]?.config.affinity === preferredAffinity,
        }
      : undefined;
    const lease = yield* tryAsDriverEffect(() => state.scheduler.next(preference));
    if (!lease) return false;
    heldRef.lastAffinity = lease.unit[0]?.config.affinity ?? preferredAffinity;
    yield* runUnit(lease.unit).pipe(Effect.ensuring(Effect.sync(() => lease.release())));
    return true;
  });
}

function runSingleWorker(
  worker: DeviceWorkerConfig,
  localIdx: number,
  state: ParallelRunState,
): Effect.Effect<{ workerId: string; stats: WorkerStatsEntry }> {
  return Effect.gen(function* () {
    const stats: WorkerStatsEntry = { flowCount: 0, totalMs: 0 };
    const workerIndex = worker.engineConfig.workerIndex ?? state.workerOffset + localIdx;
    const parallelIndex = worker.engineConfig.parallelIndex ?? state.workerOffset + localIdx;
    const workerEngineConfig: EngineConfig = {
      ...worker.engineConfig,
      workerIndex,
      parallelIndex,
    };
    const workerHooks = createWorkerHooks(workerEngineConfig.hooks, {
      workerIndex,
      parallelIndex,
      workerCount: state.workerCount,
      platform: workerEngineConfig.platform,
      ...ifTruthy(state.config.project, (v) => ({ project: v })),
    });
    const runUnit = (unit: FlowDefinition[]) =>
      executeWorkUnit(unit, worker, workerEngineConfig, workerHooks, state, stats);

    // A remote unit this worker holds (its locks are given back with the next claim).
    const heldRef: HeldWorkUnitRef = { current: undefined, lastAffinity: undefined };

    yield* Effect.gen(function* () {
      let keepRunning = !isBailed(state);
      while (keepRunning) {
        const processed = yield* processNextWorkerUnit(state, heldRef, runUnit);
        keepRunning = processed && !isBailed(state);
      }
    }).pipe(
      Effect.tapCause((cause) =>
        Effect.logDebug(`parallel worker ${worker.name} stopped: ${Cause.pretty(cause)}`),
      ),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          // The worker stopped; the flows it had taken on are accounted for below.
          state.workerErrors.set(worker.name, Cause.pretty(cause));
        }),
      ),
      Effect.ensuring(
        tryAsDriverEffect(async () => {
          if (heldRef.current && state.config.releaseWorkUnit) {
            await state.config.releaseWorkUnit(heldRef.current).catch(() => {});
          }
        }),
      ),
    );
    yield* tryAsDriverEffect(() => workerHooks.finish());

    return { workerId: worker.id, stats };
  });
}

async function markRemainingBailedUnits(
  state: ParallelRunState,
  primaryWorker: DeviceWorkerConfig | undefined,
): Promise<void> {
  if (!primaryWorker) return;
  for (const unit of state.scheduler.takeRemaining()) {
    for (const flow of unit) {
      recordCompletedFlow(
        state,
        buildBailSkipResult(flow, primaryWorker.engineConfig.platform),
        primaryWorker.name,
      );
      await settleSuiteFlowSafely(flow, primaryWorker.engineConfig.platform);
    }
  }
}

async function reconcileMissingResults(
  state: ParallelRunState,
  primaryWorker: DeviceWorkerConfig | undefined,
  hasRemoteQueue: boolean,
  workUnits: FlowDefinition[][],
): Promise<void> {
  if (!primaryWorker) return;
  const workerOf = new Map<object, string>(state.expected.map((e) => [e.flow, e.workerName]));
  const missing = missingResults(
    state.expected.map((e) => ({
      flow: e.flow,
      platform: primaryWorker.engineConfig.platform,
    })),
    state.results,
    (flow) => {
      const name = workerOf.get(flow);
      const err = name ? state.workerErrors.get(name) : undefined;
      return err
        ? `worker "${name}" stopped: ${err}`
        : `worker "${name ?? "?"}" finished without a result for it`;
    },
  );
  if (!hasRemoteQueue) {
    const taken = new Set(state.expected.map((e) => e.flow));
    const untaken = workUnits.flat().filter((f) => !taken.has(f));
    missing.push(
      ...missingResults(
        untaken.map((flow) => ({
          flow,
          platform: primaryWorker.engineConfig.platform,
        })),
        state.results,
        () => "no worker picked it up (every worker stopped)",
      ),
    );
  }
  warnMissing("parallel run", missing);
  for (const m of missing) {
    state.failureCount++;
    recordCompletedFlow(state, m, primaryWorker.name);
  }
  const missingNames = new Set(missing.map((m) => m.name));
  const candidates = hasRemoteQueue ? state.expected.map((e) => e.flow) : workUnits.flat();
  for (const flow of candidates) {
    if (missingNames.has(flow.name)) {
      await settleSuiteFlowSafely(flow, primaryWorker.engineConfig.platform);
    }
  }
}

function summarizeParallelResult(
  results: TestResult[],
  start: number,
  bailedOut: boolean,
  workerResults: Array<{ workerId: string; stats: WorkerStatsEntry }>,
): ParallelResult {
  const workerStats = new Map<string, WorkerStatsEntry>();
  for (const wr of workerResults) {
    workerStats.set(wr.workerId, wr.stats);
  }
  return {
    results,
    totalDurationMs: Date.now() - start,
    passed: results.filter((r) => r.status === "passed").length,
    failed: results.filter((r) => r.status === "failed").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    flaky: results.filter((r) => r.flaky === true).length,
    ...ifDefined(bailedOut || undefined, (value) => ({ bailedOut: value })),
    workerStats,
  };
}

export async function runParallel(config: ParallelRunnerConfig): Promise<ParallelResult> {
  if (config.workers.length === 0) throw new Error("runParallel requires at least one worker");
  const focusedFlows = focusFlows(config.flows);
  const hasRemoteQueue = Boolean(config.claimNextWorkUnit || config.claimNextFlow);
  // Group serial suites into indivisible work units BEFORE sorting by duration hints (2.5)
  const workUnits: FlowDefinition[][] = hasRemoteQueue
    ? []
    : buildOrderedWorkUnits(focusedFlows, config.durationHintsMs);
  const scheduler = createWorkScheduler(workUnits, {
    claimOf: (unit) => unitClaim(unit, config.scheduling, config.extraClaim?.slots),
    locks: config.scheduleLocks,
    weightOf: buildUnitWeightFn(config.durationHintsMs),
  });
  const start = Date.now();
  const state: ParallelRunState = {
    config,
    retries: config.retries ?? 0,
    retryDelay: config.retryDelay ?? 0,
    workerCount: runWorkerCount(config.workers.length),
    workerOffset: Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0,
    scheduler,
    results: [],
    expected: [],
    workerErrors: new Map(),
    failureCount: 0,
  };

  const primaryWorker = config.workers[0];
  if (!hasRemoteQueue && primaryWorker) {
    const platform = primaryWorker.engineConfig.platform;
    reconcileSuiteAfterAllCounts(focusedFlows, platform);
    beginManagedSuiteLifecycle(focusedFlows, platform);
  }

  const workerResults = await runEffectPromise(
    Effect.forEach(config.workers, (worker, localIdx) => runSingleWorker(worker, localIdx, state), {
      concurrency: Math.max(1, config.workers.length),
    }).pipe(Effect.ensuring(Effect.sync(() => scheduler.close()))),
  );

  let bailedOut = false;
  if (!hasRemoteQueue && isBailed(state)) {
    bailedOut = true;
    await markRemainingBailedUnits(state, primaryWorker);
  }

  await reconcileMissingResults(state, primaryWorker, hasRemoteQueue, workUnits);
  return summarizeParallelResult(state.results, start, bailedOut, workerResults);
}
