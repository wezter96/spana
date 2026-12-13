import { ifTruthy } from "./compact.js";
import { DriverError } from "../errors.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { FlowDefinition } from "../api/flow.js";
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
  bail?: number;
  /**
   * Flashwright-inspired longest-test-first scheduling: pass previous flow durations
   * (`flowName -> ms`) so slow flows start immediately on workers instead of straggling at the tail.
   */
  durationHintsMs?: Record<string, number>;
  /** Optional dynamic cross-process queue claimer (used by `spana test --workers N --processes M`). */
  claimNextFlow?: () => Promise<FlowDefinition | null>;
  /**
   * Optional dynamic cross-process work-unit claimer preserving indivisible serial groups across
   * `--processes M`. `finished` is the unit this worker just completed (its locks are released).
   */
  claimNextWorkUnit?: (finished?: FlowDefinition[]) => Promise<FlowDefinition[] | null>;
  /** Give back a claimed unit's locks when a worker stops without claiming again. */
  releaseWorkUnit?: (unit: FlowDefinition[]) => Promise<void>;
  /** Exclusive flows / locks by tag (`config.scheduling`). Flow-level `exclusive` / `locks` always apply. */
  scheduling?: SchedulingConfig;
  /** The run's shared locks, when other pools run at the same time (projects). */
  scheduleLocks?: ScheduleLocks;
  /** Extra claim on every unit (a project's `workers` cap in a shared pool). */
  extraClaim?: Pick<UnitClaim, "slots">;
  /** Project name for `hooks.beforeWorker` / `afterWorker`. */
  project?: string;
  onFlowStart?: (name: string, workerName: string) => void;
  onFlowComplete?: (result: TestResult, workerName: string) => void;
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
    unit.reduce((sum, f) => sum + (durationHintsMs[f.name] ?? 0), 0);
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

export async function runParallel(config: ParallelRunnerConfig): Promise<ParallelResult> {
  const {
    workers,
    flows: rawFlows,
    onFlowComplete,
    onFlowStart,
    retries = 0,
    retryDelay = 0,
    bail,
    durationHintsMs,
    claimNextFlow,
    claimNextWorkUnit,
  } = config;
  const focusedFlows = focusFlows(rawFlows);
  const hasRemoteQueue = Boolean(claimNextWorkUnit || claimNextFlow);
  // Group serial suites into indivisible work units BEFORE sorting by duration hints (2.5)
  const workUnits: FlowDefinition[][] = hasRemoteQueue
    ? []
    : buildOrderedWorkUnits(focusedFlows, durationHintsMs);
  const knownHints = durationHintsMs ? Object.values(durationHintsMs).filter((v) => v > 0) : [];
  const defaultHint =
    knownHints.length > 0 ? knownHints.reduce((a, b) => a + b, 0) / knownHints.length : 1;
  const scheduler = createWorkScheduler(workUnits, {
    claimOf: (unit) => unitClaim(unit, config.scheduling, config.extraClaim?.slots),
    locks: config.scheduleLocks,
    weightOf: (unit) =>
      unit.reduce(
        (sum, f) =>
          sum +
          (knownHints.length > 0 && durationHintsMs ? (durationHintsMs[f.name] ?? defaultHint) : 1),
        0,
      ),
  });
  const workerCount = runWorkerCount(workers.length);
  const start = Date.now();
  const results: TestResult[] = [];
  let failureCount = 0;
  let bailedOut = false;
  const workerOffset = Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
  // Every flow a worker takes on (from the local queue or a remote claim) is recorded here, so
  // the run can prove each one produced a result.
  const expected: Array<{ flow: FlowDefinition; workerName: string }> = [];
  const workerErrors = new Map<string, string>();
  const complete = (result: TestResult, workerName: string) => {
    results.push(result);
    notifySafely("onFlowComplete", () => onFlowComplete?.(result, workerName));
  };
  const bailed = () => bail !== undefined && failureCount >= bail;
  const bailSkip = (flow: FlowDefinition, platform: EngineConfig["platform"]): TestResult =>
    getFlowSkip(flow, platform) ?? {
      name: flow.name,
      platform,
      status: "skipped",
      skipReason: "Skipped due to bail limit",
      durationMs: 0,
      attempts: 0,
      ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
    };

  // Each worker pulls from the shared queue (local or cross-process HTTP work-stealing)
  const runWorker = (
    worker: DeviceWorkerConfig,
    localIdx: number,
  ): Effect.Effect<{ workerId: string; stats: { flowCount: number; totalMs: number } }> =>
    Effect.gen(function* () {
      const stats = { flowCount: 0, totalMs: 0 };
      const workerIndex = worker.engineConfig.workerIndex ?? workerOffset + localIdx;
      const parallelIndex = worker.engineConfig.parallelIndex ?? workerOffset + localIdx;
      const workerEngineConfig: EngineConfig = {
        ...worker.engineConfig,
        workerIndex,
        parallelIndex,
      };

      const runOne = (flow: FlowDefinition): Effect.Effect<TestResult> =>
        Effect.gen(function* () {
          const skip = getFlowSkip(flow, workerEngineConfig.platform);
          if (skip) {
            complete(skip, worker.name);
            return skip;
          }
          const flowRetries = flow.config.retries ?? retries;
          notifySafely("onFlowStart", () => onFlowStart?.(flow.name, worker.name));

          let result = yield* Effect.tryPromise({
            try: () => executeFlowSafely(flow, worker.driver, workerEngineConfig),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          let attempts = 1;
          while (result.status === "failed" && attempts <= flowRetries) {
            if (retryDelay > 0) {
              yield* Effect.sleep(Duration.millis(retryDelay));
            }

            result = yield* Effect.tryPromise({
              try: () => executeFlowSafely(flow, worker.driver, workerEngineConfig),
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie);
            attempts++;
          }

          if (result.status === "passed" && attempts > 1) {
            result.flaky = true;
          }
          result.attempts = attempts;

          stats.flowCount++;
          stats.totalMs += result.durationMs;

          if (result.status === "failed") {
            failureCount++;
          }

          complete(result, worker.name);
          return result;
        });

      const workerHooks = createWorkerHooks(workerEngineConfig.hooks, {
        workerIndex,
        parallelIndex,
        workerCount,
        platform: workerEngineConfig.platform,
        ...ifTruthy(config.project, (v) => ({ project: v })),
      });

      const runWorkUnit = (unit: FlowDefinition[]): Effect.Effect<void> =>
        Effect.gen(function* () {
          for (const flow of unit) expected.push({ flow, workerName: worker.name });
          if (
            !workerHooks.started &&
            unit.some((f) => !getFlowSkip(f, workerEngineConfig.platform))
          ) {
            yield* Effect.tryPromise({
              try: () => workerHooks.start(),
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie);
          }
          let serialFailed = false;
          yield* Effect.forEach(
            unit,
            (flow) =>
              Effect.gen(function* () {
                if (serialFailed) {
                  const skipped: TestResult = {
                    name: flow.name,
                    platform: workerEngineConfig.platform,
                    status: "skipped",
                    skipReason: "Skipped because an earlier flow in this serial suite failed",
                    durationMs: 0,
                    ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
                    ...ifTruthy(flow.config.annotations, (v) => ({ annotations: v })),
                  };
                  complete(skipped, worker.name);
                  return;
                }
                if (bailed()) {
                  complete(bailSkip(flow, workerEngineConfig.platform), worker.name);
                  return;
                }
                const res = yield* runOne(flow);
                if (res.status === "failed" && unit.length > 1) {
                  serialFailed = true;
                }
              }),
            { concurrency: 1, discard: true },
          );
        });

      // A remote unit this worker holds (its locks are given back with the next claim).
      let held: FlowDefinition[] | undefined;
      yield* Effect.gen(function* () {
        while (true) {
          // Check bail before picking up a new unit
          if (bailed()) break;

          if (claimNextWorkUnit) {
            const finished = held;
            held = undefined;
            const claimedUnit = yield* Effect.tryPromise({
              try: () => claimNextWorkUnit(finished),
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie);
            if (!claimedUnit || claimedUnit.length === 0) break;
            held = claimedUnit;
            yield* runWorkUnit(claimedUnit);
            continue;
          }

          if (claimNextFlow) {
            const claimed = yield* Effect.tryPromise({
              try: () => claimNextFlow(),
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie);
            if (!claimed) break;
            yield* runWorkUnit([claimed]);
            continue;
          }

          const lease = yield* Effect.tryPromise({
            try: () => scheduler.next(),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          if (!lease) break;
          yield* runWorkUnit(lease.unit).pipe(Effect.ensuring(Effect.sync(() => lease.release())));
        }
      }).pipe(
        Effect.tapCause((cause) =>
          Effect.logDebug(`parallel worker ${worker.name} stopped: ${Cause.pretty(cause)}`),
        ),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            // The worker stopped; the flows it had taken on are accounted for below.
            workerErrors.set(worker.name, Cause.pretty(cause));
          }),
        ),
        Effect.ensuring(
          Effect.tryPromise({
            try: async () => {
              if (held && config.releaseWorkUnit) {
                await config.releaseWorkUnit(held).catch(() => {});
              }
            },
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie),
        ),
      );
      yield* Effect.tryPromise({
        try: () => workerHooks.finish(),
        catch: (error) =>
          new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
      }).pipe(Effect.orDie);

      return { workerId: worker.id, stats };
    });

  const workerResults = await runEffectPromise(
    Effect.forEach(workers, (worker, localIdx) => runWorker(worker, localIdx), {
      concurrency: Math.max(1, workers.length),
    }).pipe(Effect.ensuring(Effect.sync(() => scheduler.close()))),
  );

  const primaryWorker = workers[0];

  // Mark remaining un-processed flows as skipped if bailed out (local queue only)
  if (!hasRemoteQueue && bail !== undefined && failureCount >= bail) {
    bailedOut = true;
    for (const unit of scheduler.takeRemaining()) {
      if (!primaryWorker) break;
      for (const flow of unit) {
        const skipped: TestResult = getFlowSkip(flow, primaryWorker.engineConfig.platform) ?? {
          name: flow.name,
          platform: primaryWorker.engineConfig.platform,
          status: "skipped",
          skipReason: "Skipped due to bail limit",
          durationMs: 0,
          attempts: 0,
          ...ifTruthy(flow.config.tags, (v) => ({ tags: v })),
        };
        complete(skipped, primaryWorker.name);
      }
    }
  }

  // Invariant: every flow a worker took on has a result. One without is a failure with a reason.
  const workerOf = new Map<object, string>(expected.map((e) => [e.flow, e.workerName]));
  const missing = primaryWorker
    ? missingResults(
        expected.map((e) => ({
          flow: e.flow,
          platform: primaryWorker.engineConfig.platform,
        })),
        results,
        (flow) => {
          const name = workerOf.get(flow);
          const err = name ? workerErrors.get(name) : undefined;
          return err
            ? `worker "${name}" stopped: ${err}`
            : `worker "${name ?? "?"}" finished without a result for it`;
        },
      )
    : [];
  if (!hasRemoteQueue && primaryWorker) {
    // Local queue: every unit must have been taken, or skipped above on bail.
    const taken = new Set(expected.map((e) => e.flow));
    const untaken = workUnits.flat().filter((f) => !taken.has(f));
    missing.push(
      ...missingResults(
        untaken.map((flow) => ({
          flow,
          platform: primaryWorker.engineConfig.platform,
        })),
        results,
        () => "no worker picked it up (every worker stopped)",
      ),
    );
  }
  warnMissing("parallel run", missing);
  if (primaryWorker) {
    for (const m of missing) {
      failureCount++;
      complete(m, primaryWorker.name);
    }
  }

  const workerStats = new Map<string, { flowCount: number; totalMs: number }>();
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
    bailedOut: bailedOut || undefined,
    workerStats,
  };
}
