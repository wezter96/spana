/**
 * Time-sink report (0.29): where the run's flow time went, summed over every flow that has
 * timings, and the flows that spent the most time idle, each with a one-line fix hint.
 *
 * In real suites most flow time is the test code's own fixed waits (sleeps, waits that always run
 * to their timeout, page-side timer races inside `evaluate`), not the app or spana. This report
 * makes that visible at the end of every run.
 */
import type { FlowTimeSinks, IdleSite } from "../core/flow-timing.js";
import type { FlowResult } from "./types.js";

export interface TimeSinkFlow {
  name: string;
  platform: FlowResult["platform"];
  durationMs: number;
  idleMs: number;
  sleepMs: number;
  timedOutMs: number;
  slowEvaluateMs: number;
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
  /** Up to 10 flows with the most idle time, most first. */
  topFlows: TimeSinkFlow[];
}

/** Below this much idle time in total, the console stays quiet. */
export const TIME_SINK_CONSOLE_MIN_IDLE_MS = 1000;

const idleOf = (s: FlowTimeSinks) => s.sleepMs + s.timedOutMs + s.slowEvaluateMs;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function hintFor(site: IdleSite | undefined): string | undefined {
  if (!site) return undefined;
  const where = site.site ? ` at ${site.site}` : "";
  const times = site.count > 1 ? ` (×${site.count})` : "";
  switch (site.kind) {
    case "sleep":
      return `replace sleep(${site.delayMs ?? "?"})${where}${times} with an expect() on what it waits for`;
    case "timeout":
      return `${site.call ?? "a wait"}${where}${times} ran to its timeout (${secs(site.ms)}): wait for a condition that comes true, or drop it`;
    case "evaluate":
      return `${site.call ?? "app.evaluate"}${where}${times} took ${secs(site.ms)}: a wait inside the page? For images use app.waitForImages() (skips lazy offscreen ones), else wait on a condition`;
  }
}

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
    topFlows: [],
  };
  const ranked: TimeSinkFlow[] = [];
  for (const result of results) {
    const s = result.timings?.sinks;
    if (!s || result.status === "skipped") continue;
    report.flows++;
    report.flowMs += result.durationMs;
    report.sleepMs += s.sleepMs;
    report.timedOutMs += s.timedOutMs;
    report.slowEvaluateMs += s.slowEvaluateMs;
    report.navigationMs += s.navigationMs;
    report.actionMs += s.actionMs;
    report.assertionMs += s.assertionMs;
    report.otherMs += s.otherMs;
    const idleMs = idleOf(s);
    if (idleMs <= 0) continue;
    ranked.push({
      name: result.name,
      platform: result.platform,
      durationMs: result.durationMs,
      idleMs: round(idleMs),
      sleepMs: s.sleepMs,
      timedOutMs: s.timedOutMs,
      slowEvaluateMs: s.slowEvaluateMs,
      ...(s.sites[0] ? { hint: hintFor(s.sites[0]) } : {}),
      sites: s.sites,
    });
  }
  if (report.flows === 0) return undefined;
  report.idleMs = report.sleepMs + report.timedOutMs + report.slowEvaluateMs;
  for (const key of [
    "flowMs",
    "idleMs",
    "sleepMs",
    "timedOutMs",
    "slowEvaluateMs",
    "navigationMs",
    "actionMs",
    "assertionMs",
    "otherMs",
  ] as const) {
    report[key] = round(report[key]);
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
  if (report.topFlows.length > 0) {
    lines.push("  Most idle flows:");
    for (const f of report.topFlows) {
      lines.push(`  ${secs(f.idleMs).padStart(6)} idle  ${f.name} [${f.platform}]`);
      if (f.hint) lines.push(`          → ${f.hint}`);
    }
  }
  return lines;
}

function round(ms: number) {
  return Math.round(ms * 10) / 10;
}
