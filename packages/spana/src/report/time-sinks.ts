import { ifDefined, ifTruthy } from "../core/compact.js";
/**
 * Time-sink report (0.29): where the run's flow time went, summed over every flow that has
 * timings, and the flows that spent the most time idle, each with a one-line fix hint.
 *
 * In real suites most flow time is the test code's own fixed waits (sleeps, waits that always run
 * to their timeout, page-side timer races inside `evaluate`), not the app or spana. This report
 * makes that visible at the end of every run.
 */
import type { FlowTimeSinks, IdleSite } from "../core/flow-timing.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FlowResult, Reporter } from "./types.js";

export interface TimeSinkFlow {
  name: string;
  platform: FlowResult["platform"];
  durationMs: number;
  idleMs: number;
  sleepMs: number;
  timedOutMs: number;
  slowEvaluateMs: number;
  /** Time in the flow's labeled waits (`timeSink.scope` / `waitUntil`), when it has any. */
  labeledWaitMs?: number;
  /** The flow's labeled waits by label. */
  waits?: Record<string, { count: number; ms: number }>;
  /** One line on the largest idle site, e.g. "replace sleep(2000) at a.flow.ts:12 with an expect() …". */
  hint?: string;
  /** The flow's idle sites, largest first. */
  sites: IdleSite[];
}

export interface TimeSinkReport {
  /** Flows with timings (web and native flows that ran). */
  flows: number;
  /** Σ of their durations. */
  flowMs: number;
  /** sleepMs + timedOutMs + slowEvaluateMs. */
  idleMs: number;
  sleepMs: number;
  timedOutMs: number;
  slowEvaluateMs: number;
  navigationMs: number;
  actionMs: number;
  assertionMs: number;
  otherMs: number;
  /**
   * Σ of the labeled waits (0.30.1): time inside `timeSink.scope(label, fn)` and
   * `waitUntil(label, fn)`. Not part of `idleMs`; its sleeps are not in `sleepMs`.
   */
  labeledWaitMs: number;
  /** Labeled waits by label, largest first: how many and their total time. */
  waits: Record<string, { count: number; ms: number }>;
  /** Up to 10 flows with the most idle time, most first. */
  topFlows: TimeSinkFlow[];
}

/** Below this much idle time in total, the console stays quiet. */
const TIME_SINK_CONSOLE_MIN_IDLE_MS = 1000;

/** Print the report when there is idle time or labeled waits worth a look. */
export function shouldPrintTimeSinks(report: TimeSinkReport): boolean {
  return (
    report.idleMs >= TIME_SINK_CONSOLE_MIN_IDLE_MS ||
    report.labeledWaitMs >= TIME_SINK_CONSOLE_MIN_IDLE_MS
  );
}

const idleOf = (s: FlowTimeSinks) => s.sleepMs + s.timedOutMs + s.slowEvaluateMs;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function formatTimeoutHint(site: IdleSite, where: string, times: string): string {
  if (site.call?.endsWith(".isVisible")) {
    // Playwright's isVisible() ignores its timeout and answers at once; spana's waits for it.
    return `${site.call}${where}${times} waited its whole timeout (${secs(site.ms)}) for an element that never showed: drop the timeout to check at once (Playwright's isVisible ignores it), or expect() what should be there`;
  }
  return `${site.call ?? "a wait"}${where}${times} ran to its timeout (${secs(site.ms)}): wait for a condition that comes true, or drop it`;
}

export function hintFor(site: IdleSite | undefined): string | undefined {
  if (!site) return undefined;
  const where = site.site ? ` at ${site.site}` : "";
  const times = site.count > 1 ? ` (×${site.count})` : "";
  switch (site.kind) {
    case "sleep":
      return `replace sleep(${site.delayMs ?? "?"})${where}${times} with an expect() on what it waits for`;
    case "timeout":
      return formatTimeoutHint(site, where, times);
    case "evaluate":
      return `${site.call ?? "app.evaluate"}${where}${times} took ${secs(site.ms)}: a wait inside the page? For images use app.waitForImages() (skips lazy offscreen ones), else wait on a condition`;
    default:
      return undefined;
  }
}

function accumulateFlowSinks(
  report: TimeSinkReport,
  waits: Record<string, { count: number; ms: number }>,
  ranked: TimeSinkFlow[],
  result: FlowResult,
): void {
  const s = result.timings?.sinks;
  if (!s || result.status === "skipped") return;
  report.flows++;
  report.flowMs += result.durationMs;
  report.sleepMs += s.sleepMs;
  report.timedOutMs += s.timedOutMs;
  report.slowEvaluateMs += s.slowEvaluateMs;
  report.navigationMs += s.navigationMs;
  report.actionMs += s.actionMs;
  report.assertionMs += s.assertionMs;
  report.otherMs += s.otherMs;
  report.labeledWaitMs += s.labeledWaitMs ?? 0;
  for (const [label, w] of Object.entries(s.waits ?? {})) {
    const entry = (waits[label] ??= { count: 0, ms: 0 });
    entry.count += w.count;
    entry.ms += w.ms;
  }
  const idleMs = idleOf(s);
  if (idleMs <= 0) return;
  ranked.push({
    name: result.name,
    platform: result.platform,
    durationMs: result.durationMs,
    idleMs: round(idleMs),
    sleepMs: s.sleepMs,
    timedOutMs: s.timedOutMs,
    slowEvaluateMs: s.slowEvaluateMs,
    ...ifTruthy(s.labeledWaitMs, (v) => ({ labeledWaitMs: v, waits: s.waits })),
    ...ifTruthy(s.sites[0], (first) => ifDefined(hintFor(first), (hint) => ({ hint }))),
    sites: s.sites,
  });
}

const ROUNDED_REPORT_KEYS = [
  "flowMs",
  "idleMs",
  "sleepMs",
  "timedOutMs",
  "slowEvaluateMs",
  "navigationMs",
  "actionMs",
  "assertionMs",
  "otherMs",
  "labeledWaitMs",
] as const;

export function buildTimeSinkReport(results: readonly FlowResult[]): TimeSinkReport | undefined {
  const report: TimeSinkReport = {
    flows: 0,
    flowMs: 0,
    idleMs: 0,
    sleepMs: 0,
    timedOutMs: 0,
    slowEvaluateMs: 0,
    navigationMs: 0,
    actionMs: 0,
    assertionMs: 0,
    otherMs: 0,
    labeledWaitMs: 0,
    waits: {},
    topFlows: [],
  };
  const waits: Record<string, { count: number; ms: number }> = {};
  const ranked: TimeSinkFlow[] = [];
  for (const result of results) {
    accumulateFlowSinks(report, waits, ranked, result);
  }
  if (report.flows === 0) return undefined;
  report.idleMs = report.sleepMs + report.timedOutMs + report.slowEvaluateMs;
  for (const key of ROUNDED_REPORT_KEYS) {
    report[key] = round(report[key]);
  }
  for (const [label, w] of Object.entries(waits).toSorted((a, b) => b[1].ms - a[1].ms)) {
    report.waits[label] = { count: w.count, ms: round(w.ms) };
  }
  report.topFlows = ranked.toSorted((a, b) => b.idleMs - a.idleMs).slice(0, 10);
  return report;
}

/** Console lines for the report (no trailing blank line). */
export function formatTimeSinkReport(report: TimeSinkReport): string[] {
  const pct = (ms: number) =>
    report.flowMs > 0 ? ` (${Math.round((ms / report.flowMs) * 100)}%)` : "";
  const parts = [
    `idle ${secs(report.idleMs)}${pct(report.idleMs)}:`,
    `fixed sleeps ${secs(report.sleepMs)},`,
    `waits that hit their timeout ${secs(report.timedOutMs)},`,
    `slow evaluate ${secs(report.slowEvaluateMs)}`,
    `· navigation ${secs(report.navigationMs)}${pct(report.navigationMs)}`,
    `· actions ${secs(report.actionMs)}${pct(report.actionMs)}`,
    `· assertions ${secs(report.assertionMs)}${pct(report.assertionMs)}`,
    `· other ${secs(report.otherMs)}${pct(report.otherMs)}`,
  ];
  const lines = [`--- Where flow time went (Σ ${secs(report.flowMs)} across flows) ---`];
  lines.push(`  ${parts.join(" ")}`);
  const labels = Object.entries(report.waits);
  if (labels.length > 0) {
    const each = labels
      .map(([label, w]) => `${label} ${secs(w.ms)}${w.count > 1 ? ` (×${w.count})` : ""}`)
      .join(", ");
    lines.push(
      `  labeled waits ${secs(report.labeledWaitMs)}${pct(report.labeledWaitMs)}: ${each}`,
    );
  }
  if (report.topFlows.length > 0) {
    lines.push("  Most idle flows:");
    for (const f of report.topFlows) {
      lines.push(`  ${secs(f.idleMs).padStart(6)} idle  ${f.name} [${f.platform}]`);
      if (f.hint) lines.push(`          → ${f.hint}`);
    }
  }
  return lines;
}

export interface TimeSinksReporterOptions {
  /** Where the "written to" line goes (defaults to console.log). */
  write?: (line: string) => void;
}

/**
 * `--reporter time-sinks:<file>` (0.30.1): only the time-sink report, as `{ timeSinks }`, in its
 * own JSON file for CI. The JSON reporter has the same object as `timeSinks` in its summary.
 */
export function createTimeSinksReporter(
  outputPath: string,
  options: TimeSinksReporterOptions = {},
): Reporter {
  const write = options.write ?? ((line: string) => console.log(line));
  return {
    onRunComplete(summary) {
      const timeSinks = summary.timeSinks ?? buildTimeSinkReport(summary.results) ?? null;
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, JSON.stringify({ timeSinks }, null, 2), "utf-8");
      write(`Time-sink report written to ${outputPath}`);
    },
  };
}

function round(ms: number) {
  return Math.round(ms * 10) / 10;
}
