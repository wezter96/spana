import { Predicate } from "effect";
import { ifTruthy } from "./compact.js";
import type { FlowDefinition } from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";
import { executeFlow, type EngineConfig, type TestResult } from "./engine.js";
import { formatError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";

// A run must never report fewer flows than it set out to run without saying why.
// These helpers turn "a flow vanished" (worker threw, reporter threw, a worker process
// exited, a result was lost) into a failed result that names the reason.

function errorMessage(error: unknown): string {
  return formatError(error);
}

/** A failed result for a flow that has no result of its own. */
function noResultFailure(
  flow: Pick<FlowDefinition, "name"> & { config?: FlowDefinition["config"] },
  platform: Platform,
  reason: string,
): TestResult {
  return {
    name: flow.name,
    platform,
    status: "failed",
    durationMs: 0,
    attempts: 0,
    error: {
      category: "driver-error",
      message: `No result for flow "${flow.name}" on ${platform}: ${reason}`,
      suggestion:
        "spana counted this flow as started or queued but never got a result for it. The reason above says what stopped it; rerun the flow on its own to see its own error.",
    },
    ...ifTruthy(flow.config?.tags, (tags) => ({ tags })),
    ...ifTruthy(flow.config?.annotations, (annotations) => ({ annotations })),
  };
}

/**
 * Run one flow and always get a result back: an exception thrown out of the flow engine
 * (artifact capture, recording, a driver call outside the flow body) becomes a failed result
 * instead of rejecting the worker and dropping the flow and every flow queued after it.
 */
export async function executeFlowSafely(
  flow: FlowDefinition,
  driver: RawDriverService,
  config: EngineConfig,
  run: typeof executeFlow = executeFlow,
): Promise<TestResult> {
  const started = Date.now();
  try {
    return await run(flow, driver, config);
  } catch (error) {
    const result = noResultFailure(
      flow,
      config.platform,
      `the flow engine threw outside the flow body: ${errorMessage(error)}`,
    );
    result.durationMs = Date.now() - started;
    if (Predicate.isError(error) && error.stack && result.error) result.error.stack = error.stack;
    return result;
  }
}

/** Call a result callback (reporters) without letting its exception stop the worker. */
export function notifySafely(label: string, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    console.warn(`spana: ${label} threw and was ignored: ${errorMessage(error)}`);
  }
}

function key(name: string, platform: Platform): string {
  return `${platform}\u0000${name}`;
}

/**
 * Compare the flows a worker or run set out to run with the results it produced (as a
 * multiset over name + platform) and return a failed result for every flow with none.
 */
export function missingResults(
  expected: Array<{
    flow: Pick<FlowDefinition, "name" | "config">;
    platform: Platform;
  }>,
  results: readonly Pick<TestResult, "name" | "platform">[],
  reason: (flow: Pick<FlowDefinition, "name">, platform: Platform) => string,
): TestResult[] {
  const counts = new Map<string, number>();
  for (const r of results) {
    const k = key(r.name, r.platform);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const missing: TestResult[] = [];
  for (const { flow, platform } of expected) {
    const k = key(flow.name, platform);
    const have = counts.get(k) ?? 0;
    if (have > 0) {
      counts.set(k, have - 1);
      continue;
    }
    missing.push(noResultFailure(flow, platform, reason(flow, platform)));
  }
  return missing;
}

/** Print one line per run so a short count is never silent. */
export function warnMissing(scope: string, missing: readonly TestResult[]): void {
  if (missing.length === 0) return;
  const names = missing
    .slice(0, 5)
    .map((r) => JSON.stringify(r.name))
    .join(", ");
  console.warn(
    `spana: ${scope}: ${missing.length} flow(s) produced no result and are reported as failed (${names}${missing.length > 5 ? ", ..." : ""}).`,
  );
}
