import { createCdpProfiler, type CdpProfilerOptions } from "./cdp-trace.js";
import { createHermesProfiler, type HermesProfilerOptions } from "./hermes.js";
import { createIosProfiler, type IosProfilerOptions } from "./instruments.js";
import { createAndroidProfiler, type AndroidProfilerOptions } from "./perfetto.js";
import type { ProfileBudget, Profiler, ProfileReport } from "./types.js";

export type * from "./types.js";
export { createCdpProfiler, type CdpProfilerOptions } from "./cdp-trace.js";
export {
  createHermesProfiler,
  discoverHermesTarget,
  waitForReactNativeIdle,
  type HermesProfilerOptions,
} from "./hermes.js";
export {
  buildXctraceExportArgs,
  buildXctraceRecordArgs,
  createIosProfiler,
  parseXctraceExportXml,
  type InstrumentsTemplate,
  type IosProfilerOptions,
  type XctraceRecordOptions,
} from "./instruments.js";
export {
  createAndroidProfiler,
  parseAndroidGfxInfoFramestats,
  parseAndroidMemInfo,
  type AndroidProfilerOptions,
} from "./perfetto.js";

export {
  buildONegativeProfileReport,
  type ONegativePhaseAverages,
  type ONegativeProfileReport,
} from "../drivers/o-negative/profiler.js";

export type CreateProfilerOptions =
  | ({ source: "cdp" } & CdpProfilerOptions)
  | ({ source: "hermes" } & HermesProfilerOptions)
  | ({ source: "gfxinfo" | "perfetto" } & Omit<AndroidProfilerOptions, "perfetto">)
  | ({ source: "instruments" } & IosProfilerOptions);

/** One profiler for any source. */
export function createProfiler(options: CreateProfilerOptions): Profiler {
  if (options.source === "cdp") return createCdpProfiler(options);
  if (options.source === "hermes") return createHermesProfiler(options);
  if (options.source === "instruments") return createIosProfiler(options);
  return createAndroidProfiler({ ...options, perfetto: options.source === "perfetto" });
}

type BudgetCheck = readonly [
  key: keyof ProfileBudget,
  metric: string,
  read: (r: ProfileReport) => number | undefined,
  unit: string,
];

const BUDGET_CHECKS: readonly BudgetCheck[] = [
  ["maxJankPercent", "jankPercent", (r) => r.frames?.jankPercent, "%"],
  ["maxP95FrameMs", "p95FrameMs", (r) => r.frames?.p95Ms, " ms"],
  ["minFps", "fps", (r) => r.frames?.fps, " fps"],
  ["maxJsHeapMb", "jsHeapMb", (r) => r.memory?.jsHeapMb, " MB"],
  ["maxRssMb", "rssMb", (r) => r.memory?.rssMb, " MB"],
  ["maxLongTasks", "longTasks", (r) => r.cpu?.longTasks, ""],
  ["maxLongTaskMs", "maxLongTaskMs", (r) => r.cpu?.maxLongTaskMs, " ms"],
];

/** Throw one error listing every budget the report breaks. A budgeted metric the report lacks breaks it too. */
export function assertProfileBudget(report: ProfileReport, budget: ProfileBudget): void {
  const breaches: string[] = [];
  let checked = 0;
  for (const [key, metric, read, unit] of BUDGET_CHECKS) {
    const limit = budget[key];
    if (limit === undefined) continue;
    if (!Number.isFinite(limit)) throw new Error(`${key} must be a finite number`);
    checked++;
    const actual = read(report) ?? Number.NaN;
    const isMin = key.startsWith("min");
    if (!Number.isFinite(actual)) {
      breaches.push(`${metric} was not measured by ${report.source} (${key}: ${limit}${unit})`);
    } else if (isMin ? actual < limit : actual > limit) {
      breaches.push(
        `${metric} ${actual}${unit} is ${isMin ? "below" : "above"} ${key} ${limit}${unit}`,
      );
    }
  }
  if (breaches.length === 0) return;
  const notes = report.warnings?.length ? `\n  warnings: ${report.warnings.join("; ")}` : "";
  throw new Error(
    `Profile (${report.source} on ${report.platform}, ${report.durationMs} ms) broke ${breaches.length} of ${checked} budgets:\n  - ${breaches.join("\n  - ")}${notes}`,
  );
}
