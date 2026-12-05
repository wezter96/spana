import type { RawDriverService } from "../drivers/raw-driver.js";
import type { FlowDefinition } from "../api/flow.js";
import { reconcileSuiteAfterAllCounts } from "../api/suite.js";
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
import { runParallel, type DeviceWorkerConfig } from "./parallel.js";
import { focusFlows, getFlowSkip } from "./runner.js";
import { buildOrderedWorkUnits } from "./parallel.js";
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
  parallelPlatforms?: boolean;
  /** Optional prior per-flow durations (ms) to schedule longest flows first in parallel mode. */
  durationHintsMs?: Record<string, number>;
  /** Optional dynamic cross-process flow claimer (for `spana test --workers N --processes M`). */
  claimNextFlow?: () => Promise<FlowDefinition | null>;
  /** Optional dynamic cross-process work-unit claimer preserving indivisible serial groups across `--processes M`. */
  claimNextWorkUnit?: (finished?: FlowDefinition[]) => Promise<FlowDefinition[] | null>;
  /** Give back a claimed unit's locks when a worker stops without claiming again. */
  releaseWorkUnit?: (unit: FlowDefinition[]) => Promise<void>;
  /** Exclusive flows / locks by tag (`config.scheduling`). */
  scheduling?: SchedulingConfig;
  /** The run's shared locks (projects that run at the same time). */
  scheduleLocks?: ScheduleLocks;
  /** Extra claim on every unit (a project's `workers` cap). */
  extraClaim?: Pick<UnitClaim, "slots">;
  /** Project name, for `hooks.beforeWorker` / `afterWorker`. */
  project?: string;
  /** Called before each flow starts executing. */
  onFlowStart?: (name: string, platform: Platform, workerName?: string) => void;
  /** Called after each flow finishes (pass, fail, or skip). */
  onResult?: (result: TestResult) => void;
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

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPlatform(
  flows: FlowDefinition[],
  platformConfig: PlatformConfig,
  options: OrchestrateOptions | undefined,
  shouldBail: () => boolean,
  noteFailure: (count?: number) => void,
): Promise<{
  results: TestResult[];
  workerStats?: Map<string, { flowCount: number; totalMs: number }>;
}> {
  const { platform, driver, engineConfig } = platformConfig;
  const retryDelay = options?.retryDelay ?? 0;
  const results: TestResult[] = [];
  // Reporter callbacks must never stop a run: an exception there used to drop the flow.
  if (options) {
    const { onResult, onFlowStart } = options;
    options = {
      ...options,
      onResult: onResult && ((r) => notifySafely("onResult", () => onResult(r))),
      onFlowStart:
        onFlowStart && ((n, p, w) => notifySafely("onFlowStart", () => onFlowStart(n, p, w))),
    };
  }

  const platformFlows = flows.filter((f) => {
    const fp = f.config.platforms;
    return !fp || fp.includes(platform);
  });
  reconcileSuiteAfterAllCounts(platformFlows);

  if (shouldBail()) {
    for (const flow of platformFlows) {
      const skipped: TestResult = getFlowSkip(flow, platform) ?? {
        name: flow.name,
        platform,
        status: "skipped",
        skipReason: "Skipped due to bail limit",
        durationMs: 0,
      };
      results.push(skipped);
      options?.onResult?.(skipped);
    }
    return { results };
  }

  const hooks = engineConfig.hooks;
  const isChildWorkerProcess = process.env.SPANA_WORKER_PROCESS === "1";
  const workerOffset = Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
  const workerIndex = engineConfig.workerIndex ?? workerOffset;
  const parallelIndex = engineConfig.parallelIndex ?? workerOffset;

  const createHookContext = () => {
    const app = createPromiseApp(
      driver,
      engineConfig.appId,
      engineConfig.coordinatorConfig,
      undefined,
      {
        platform,
        storybook: engineConfig.storybook,
        launchOptions: engineConfig.launchOptions,
        visualRegression: engineConfig.visualRegression,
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
  };

  if (hooks?.beforeAll && !isChildWorkerProcess) {
    try {
      await hooks.beforeAll(createHookContext() as any);
    } catch (error) {
      for (const flow of platformFlows) {
        const result: TestResult = getFlowSkip(flow, platform) ?? {
          name: flow.name,
          platform,
          status: "failed",
          durationMs: 0,
          error: classifyError(error instanceof Error ? error : new Error(String(error))),
          ...(flow.config.tags ? { tags: flow.config.tags } : {}),
        };
        results.push(result);
        options?.onResult?.(result);
      }
      noteFailure(results.filter((result) => result.status === "failed").length);
      return { results };
    }
  }

  // If we have multiple workers, delegate to parallel runner
  if (platformConfig.additionalWorkers && platformConfig.additionalWorkers.length > 0) {
    const allWorkers: DeviceWorkerConfig[] = [
      {
        id: `${platform}-primary`,
        name: platform,
        driver,
        engineConfig,
      },
      ...platformConfig.additionalWorkers,
    ];

    const parallelResult = await runParallel({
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

    // Run afterAll hook (once per run, skipped in child worker processes)
    if (hooks?.afterAll && !isChildWorkerProcess) {
      try {
        await hooks.afterAll({
          ...createHookContext(),
          summary: { results: parallelResult.results },
        } as any);
      } catch (hookError) {
        console.warn(
          `afterAll hook failed: ${hookError instanceof Error ? hookError.message : hookError}`,
        );
      }
    }

    return {
      results: parallelResult.results,
      workerStats: parallelResult.workerStats,
    };
  }

  const singleEngineConfig: EngineConfig = {
    ...engineConfig,
    workerIndex,
    parallelIndex,
  };
  const workerHooks = createWorkerHooks(hooks, {
    workerIndex,
    parallelIndex,
    workerCount: runWorkerCount(1),
    platform,
    ...(options?.project ? { project: options.project } : {}),
  });
  const failedSerialGroups = new Set<string>();

  const runSingleFlow = async (flow: FlowDefinition) => {
    const sg = flow.config.serialGroup;
    if (sg && failedSerialGroups.has(sg)) {
      const skipped: TestResult = {
        name: flow.name,
        platform,
        status: "skipped",
        skipReason: "Skipped because an earlier flow in this serial suite failed",
        durationMs: 0,
        ...(flow.config.tags ? { tags: flow.config.tags } : {}),
        ...(flow.config.annotations ? { annotations: flow.config.annotations } : {}),
      };
      results.push(skipped);
      options?.onResult?.(skipped);
      return;
    }
    const skip = getFlowSkip(flow, platform);
    if (skip) {
      results.push(skip);
      options?.onResult?.(skip);
      return;
    }
    await workerHooks.start();
    const retries = flow.config.retries ?? options?.retries ?? 0;
    options?.onFlowStart?.(flow.name, platform);
    let result = await executeFlowSafely(flow, driver, singleEngineConfig);
    let attempts = 1;

    if (result.status === "failed" && retries > 0) {
      for (let retry = 0; retry < retries; retry++) {
        if (shouldBail()) break;
        await sleep(retryDelay);
        const retryResult = await executeFlowSafely(flow, driver, singleEngineConfig);
        attempts++;
        if (retryResult.status === "passed") {
          result = { ...retryResult, flaky: true, attempts };
          break;
        }
        result = { ...retryResult, attempts };
      }
      if (result.status === "failed") {
        result = { ...result, attempts };
      }
    }

    results.push(result);
    options?.onResult?.(result);
    if (result.status === "failed") {
      if (sg) failedSerialGroups.add(sg);
      noteFailure();
    }
  };

  const bailSkip = (flow: FlowDefinition): TestResult =>
    getFlowSkip(flow, platform) ?? {
      name: flow.name,
      platform,
      status: "skipped",
      skipReason: "Skipped due to bail limit",
      durationMs: 0,
      ...(flow.config.tags ? { tags: flow.config.tags } : {}),
    };
  // Flows this platform took on; each must end with a result (checked after the loop).
  const expected: FlowDefinition[] = [];
  let stopError: string | undefined;
  const runClaimed = async (unit: FlowDefinition[], track = true) => {
    const own = unit.filter((flow) => {
      const fp = flow.config.platforms;
      return !fp || fp.includes(platform);
    });
    if (track) expected.push(...own);
    for (const flow of own) {
      if (shouldBail()) {
        const skipped = bailSkip(flow);
        results.push(skipped);
        options?.onResult?.(skipped);
        continue;
      }
      await runSingleFlow(flow);
    }
  };

  let held: FlowDefinition[] | undefined;
  // One worker never overlaps itself, but exclusive flows still go first and, when other
  // projects run at the same time, locks are shared with them.
  const scheduled =
    !options?.claimNextWorkUnit &&
    !options?.claimNextFlow &&
    (options?.scheduleLocks !== undefined ||
      platformFlows.some((f) => Object.keys(unitClaim([f], options?.scheduling)).length > 0));
  try {
    if (options?.claimNextWorkUnit) {
      while (!shouldBail()) {
        const finished = held;
        held = undefined;
        const unit = await options.claimNextWorkUnit(finished);
        if (!unit || unit.length === 0) break;
        held = unit;
        await runClaimed(unit);
      }
    } else if (scheduled) {
      expected.push(...platformFlows);
      const scheduler = createWorkScheduler(buildOrderedWorkUnits(platformFlows), {
        claimOf: (unit) => unitClaim(unit, options?.scheduling, options?.extraClaim?.slots),
        locks: options?.scheduleLocks,
      });
      try {
        while (!shouldBail()) {
          const lease = await scheduler.next();
          if (!lease) break;
          try {
            await runClaimed(lease.unit, false);
          } finally {
            lease.release();
          }
        }
        for (const unit of scheduler.takeRemaining()) await runClaimed(unit, false);
      } finally {
        scheduler.close();
      }
    } else if (options?.claimNextFlow) {
      while (!shouldBail()) {
        const flow = await options.claimNextFlow();
        if (!flow) break;
        await runClaimed([flow]);
      }
    } else {
      expected.push(...platformFlows);
      for (let index = 0; index < platformFlows.length; index++) {
        const flow = platformFlows[index]!;
        if (shouldBail()) {
          for (const skippedFlow of platformFlows.slice(index)) {
            const skipped: TestResult = getFlowSkip(skippedFlow, platform) ?? {
              name: skippedFlow.name,
              platform,
              status: "skipped",
              skipReason: "Skipped due to bail limit",
              durationMs: 0,
              ...(skippedFlow.config.tags ? { tags: skippedFlow.config.tags } : {}),
            };
            results.push(skipped);
            options?.onResult?.(skipped);
          }
          break;
        }
        await runSingleFlow(flow);
      }
    }
  } catch (error) {
    stopError = error instanceof Error ? error.message : String(error);
  } finally {
    if (held && options?.releaseWorkUnit) await options.releaseWorkUnit(held).catch(() => {});
  }
  await workerHooks.finish();

  // Invariant: every flow this platform took on has a result; one without fails with a reason.
  const missing = missingResults(
    expected.map((flow) => ({ flow, platform })),
    results,
    () =>
      stopError
        ? `the ${platform} worker stopped: ${stopError}`
        : "the run finished without a result for it",
  );
  warnMissing(`${platform} run`, missing);
  for (const m of missing) {
    results.push(m);
    options?.onResult?.(m);
  }
  if (missing.length > 0) noteFailure(missing.length);

  if (hooks?.afterAll && !isChildWorkerProcess) {
    try {
      await hooks.afterAll({
        ...createHookContext(),
        summary: { results },
      } as any);
    } catch (hookError) {
      console.warn(
        `afterAll hook failed: ${hookError instanceof Error ? hookError.message : hookError}`,
      );
    }
  }

  return { results };
}

export async function orchestrate(
  flows: FlowDefinition[],
  platforms: PlatformConfig[],
  options?: OrchestrateOptions,
): Promise<OrchestratorResult> {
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
    // Run all platforms concurrently
    platformResults = await Promise.all(platforms.map((pc) => runTimedPlatform(pc)));
  } else {
    // Run platforms serially so each runtime has exclusive access to its
    // simulator/emulator/browser resources.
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
    bailLimit: bail,
    workerStats: allWorkerStats.size > 0 ? allWorkerStats : undefined,
  };
}
