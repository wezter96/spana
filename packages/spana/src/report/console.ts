import type { Platform } from "../schemas/selector.js";
import { analyzeStepQuality } from "./selector-guardrails.js";
import { buildTimeSinkReport, formatTimeSinkReport, shouldPrintTimeSinks } from "./time-sinks.js";
import type { FlowError, FlowResult, Reporter, RunSummary, ScenarioStepResult } from "./types.js";

export interface ConsoleReporterOptions {
  /** Only show failures and the final summary. */
  quiet?: boolean;
  /** Resolved web browser engine label for accurate platform header reporting. */
  webEngine?:
    | "playwright"
    | "cdp"
    | "lightpanda"
    | "obscura"
    | "blood-browser"
    | "bidi"
    | "safaridriver";
  /** Output writer (defaults to console.log). */
  write?: (line: string) => void;
}

function printResultAttachments(result: FlowResult, write: (line: string) => void): void {
  for (const attachment of result.attachments ?? []) {
    write(`    ↳ ${attachment.name}: ${attachment.path}`);
  }

  for (const [index, step] of (result.steps ?? []).entries()) {
    for (const attachment of step.attachments ?? []) {
      write(`    ↳ step ${index + 1} ${step.command}: ${attachment.path}`);
    }
  }
}

function printScenarioSteps(steps: ScenarioStepResult[], write: (line: string) => void): void {
  for (const step of steps) {
    const iconByStatus: Record<string, string> = { passed: "✓", failed: "✗" };
    const icon = iconByStatus[step.status] ?? "○";
    const duration = step.durationMs > 0 ? ` (${step.durationMs}ms)` : "";
    write(`      ${icon} ${step.keyword} ${step.text}${duration}`);
    if (step.error) {
      write(`        ${step.error}`);
    }
  }
}

function printSelectorWarnings(result: FlowResult, write: (line: string) => void): void {
  if (!result.steps || result.steps.length === 0) return;
  const warnings = analyzeStepQuality(result.steps);
  if (warnings.length === 0) return;
  write("    Selector warnings:");
  for (const w of warnings) {
    write(`      ! ${w.message}`);
  }
}

function workerPrefix(workerName?: string): string {
  return workerName ? `[${workerName}] ` : "";
}

const driverNames: Record<Platform, string> = {
  web: "Playwright",
  android: "UiAutomator2",
  ios: "WebDriverAgent",
  harmonyos: "HarmonyOS (hdc/uitest)",
  electron: "Electron",
  electrobun: "Electrobun",
  macos: "macOS (JXA AX)",
  windows: "Windows (UIA)",
  linux: "O-negative (Blood Native)",
  wasm: "WASM",
  tvos: "tvOS (simctl/WDA)",
  "android-tv": "Android TV (adb/D-pad)",
};

function getDriverLabel(
  platform: Platform,
  webEngine?:
    | "playwright"
    | "cdp"
    | "lightpanda"
    | "obscura"
    | "blood-browser"
    | "bidi"
    | "safaridriver",
): string {
  if (platform === "web") {
    if (webEngine === "cdp") return "Direct CDP";
    if (webEngine === "bidi") return "WebDriver BiDi";
    if (webEngine === "obscura") return "obscura";
    if (webEngine === "blood-browser") return "Blood Browser";
    if (webEngine === "lightpanda") return "Lightpanda";
    if (webEngine === "safaridriver") return "Safari WebDriver";
    return "Playwright";
  }
  return driverNames[platform];
}

function printA11yViolations(result: FlowResult, write: (line: string) => void): void {
  for (const step of result.steps ?? []) {
    if (step.status === "failed" && step.command.includes("AccessibilityAudit") && step.error) {
      write(`    Accessibility violations (${step.command}):`);
      for (const line of step.error.split("\n")) {
        write(`      ${line}`);
      }
    }
  }
}

function groupResultsByPlatform(results: FlowResult[]): Map<Platform, FlowResult[]> {
  const byPlatform = new Map<Platform, FlowResult[]>();
  for (const r of results) {
    const list = byPlatform.get(r.platform) ?? [];
    list.push(r);
    byPlatform.set(r.platform, list);
  }
  return byPlatform;
}

function formatFlowSymbol(result: FlowResult): string {
  if (result.flaky) return "~";
  if (result.status === "passed") return "✓";
  if (result.status === "skipped") return "–";
  return "✗";
}

function getTrackedElapsed(
  platform: Platform,
  firstStart: Map<Platform, number>,
  lastEnd: Map<Platform, number>,
): number | undefined {
  const start = firstStart.get(platform);
  const end = lastEnd.get(platform);
  return start !== undefined && end !== undefined ? Math.max(0, end - start) : undefined;
}

function resolvePlatformDuration(
  platform: Platform,
  results: FlowResult[],
  platformCount: number,
  summary: RunSummary,
  firstStart: Map<Platform, number>,
  lastEnd: Map<Platform, number>,
): number {
  if (platformCount === 1 && summary.durationMs > 0) {
    return summary.durationMs;
  }
  return (
    summary.platformDurations?.[platform] ??
    getTrackedElapsed(platform, firstStart, lastEnd) ??
    results.reduce((sum, r) => sum + r.durationMs, 0)
  );
}

function printPlatformSummaries(
  summary: RunSummary,
  webEngine: ConsoleReporterOptions["webEngine"],
  firstStart: Map<Platform, number>,
  lastEnd: Map<Platform, number>,
  write: (line: string) => void,
): void {
  const byPlatform = groupResultsByPlatform(summary.results);
  for (const [platform, results] of byPlatform) {
    const passed = results.filter((r) => r.status === "passed").length;
    const symbols = results.map(formatFlowSymbol).join("");
    const label = `${platform} (${getDriverLabel(platform, webEngine)})`;
    // Report true elapsed platform wall time (never just max single-flow duration)
    const duration = resolvePlatformDuration(
      platform,
      results,
      byPlatform.size,
      summary,
      firstStart,
      lastEnd,
    );
    write(
      `${label.padEnd(25)} ${symbols}  ${passed}/${results.length} passed (${(duration / 1000).toFixed(1)}s)`,
    );
  }
}

function printSkippedModifiers(results: FlowResult[], write: (line: string) => void): void {
  for (const result of results) {
    if (result.status !== "skipped" || !result.modifier) continue;
    const reason = result.skipReason ? `: ${result.skipReason}` : "";
    write(`  – [${result.platform}] ${result.name} (${result.modifier}${reason})`);
  }
}

function printIndentedLines(text: string, prefix: string, write: (line: string) => void): void {
  for (const line of text.split("\n")) {
    write(`${prefix}${line}`);
  }
}

function printFailureError(error: FlowError, write: (line: string) => void): void {
  write(`  Category: ${error.category}`);
  write(`  ${error.message}`);
  if (error.location) {
    write(`  At: ${error.location.file}:${error.location.line}:${error.location.column}`);
  }
  if (error.codeFrame) {
    printIndentedLines(error.codeFrame, "  ", write);
  }
  if (error.suggestion) {
    printIndentedLines(error.suggestion, "  💡 ", write);
  }
}

function printFailuresDetail(results: FlowResult[], write: (line: string) => void): void {
  const failures = results.filter((r) => r.status === "failed");
  if (failures.length === 0) return;
  write("\n--- Failures ---");
  for (const f of failures) {
    const deviceLabel = f.workerName ? `${f.platform} on ${f.workerName}` : f.platform;
    write(`✗ [${deviceLabel}] ${f.name}`);
    if (f.error) printFailureError(f.error, write);
  }
}

function printFlakyDetail(results: FlowResult[], write: (line: string) => void): void {
  const flakyResults = results.filter((r) => r.flaky);
  if (flakyResults.length === 0) return;
  write("\n--- Flaky ---");
  for (const f of flakyResults) {
    write(`~ [${f.platform}] ${f.name} (passed on attempt ${f.attempts})`);
  }
}

function printWorkerStats(
  workerStats: RunSummary["workerStats"],
  write: (line: string) => void,
): void {
  if (!workerStats || workerStats.size === 0) return;
  write("\nWorker Stats:");
  for (const [id, stats] of workerStats) {
    write(`  [${id}]  ${stats.flowCount} flows  ${(stats.totalMs / 1000).toFixed(1)}s`);
  }
}

function printTimeSinks(summary: RunSummary, quiet: boolean, write: (line: string) => void): void {
  if (quiet || process.env.SPANA_TIME_SINKS === "0") return;
  const sinks = summary.timeSinks ?? buildTimeSinkReport(summary.results);
  if (!sinks || !shouldPrintTimeSinks(sinks)) return;
  write("");
  for (const line of formatTimeSinkReport(sinks)) write(line);
}

function printRunFooter(summary: RunSummary, write: (line: string) => void): void {
  if (summary.bailedOut) {
    const limitSuffix = summary.bailLimit ? ` (limit: ${summary.bailLimit})` : "";
    write(`\nBailed out after ${summary.failed} failure(s)${limitSuffix}.`);
  }

  const skippedStr = summary.skipped > 0 ? `, ${summary.skipped} skipped` : "";
  const flakyStr = summary.flaky > 0 ? `, ${summary.flaky} flaky` : "";
  write(
    `\n${summary.passed}/${summary.total} passed, ${summary.failed} failed${skippedStr}${flakyStr} (${(summary.durationMs / 1000).toFixed(1)}s)`,
  );
}

export function createConsoleReporter(options?: ConsoleReporterOptions): Reporter {
  const quiet = options?.quiet ?? false;
  const webEngine = options?.webEngine;
  const write = options?.write ?? ((line: string) => console.log(line));
  let completed = 0;
  let total = 0;
  let currentPlatform: Platform | undefined;
  const platformDone = new Map<Platform, number>();
  const platformFirstStart = new Map<Platform, number>();
  const platformLastEnd = new Map<Platform, number>();
  let platformTotals: Partial<Record<Platform, number>> | undefined;

  function progressPrefix(platform?: Platform): string {
    if (platformTotals && platform) {
      const done = platformDone.get(platform) ?? 0;
      const ptotal = platformTotals[platform] ?? 0;
      if (ptotal > 0) {
        const pct = Math.round((done / ptotal) * 100);
        return `${platform} [${done}/${ptotal} ${pct}%]`;
      }
    }
    return total > 0 ? `[${completed}/${total}]` : "";
  }

  return {
    onFlowStart(name, platform, workerName) {
      if (!platformFirstStart.has(platform)) {
        platformFirstStart.set(platform, Date.now());
      }
      if (quiet) return;

      // Print platform header when switching to a new platform
      if (platform !== currentPlatform) {
        currentPlatform = platform;
        write(`\n  ${platform} (${getDriverLabel(platform, webEngine)})`);
      }

      if (process.stderr.isTTY) {
        process.stderr.write(
          `  ▸ ${workerPrefix(workerName)}${progressPrefix(platform)} ${name}...\r`,
        );
      }
    },

    onFlowPass(result) {
      completed++;
      platformDone.set(result.platform, (platformDone.get(result.platform) ?? 0) + 1);
      platformLastEnd.set(result.platform, Date.now());
      if (quiet) return;

      // Clear progress line
      if (process.stderr.isTTY) {
        process.stderr.write("\x1b[2K");
      }

      const duration = `(${result.durationMs}ms)`;
      const flakyTag = result.flaky ? ` [flaky, passed on attempt ${result.attempts}]` : "";
      write(
        `  ✓ ${workerPrefix(result.workerName)}${progressPrefix(result.platform)} ${result.name} ${duration}${flakyTag}`,
      );
      if (result.scenarioSteps) printScenarioSteps(result.scenarioSteps, write);
      printResultAttachments(result, write);
      printSelectorWarnings(result, write);
    },

    onFlowFail(result) {
      completed++;
      platformDone.set(result.platform, (platformDone.get(result.platform) ?? 0) + 1);
      platformLastEnd.set(result.platform, Date.now());

      // Clear progress line
      if (process.stderr.isTTY) {
        process.stderr.write("\x1b[2K");
      }

      // Always show failures, even in quiet mode
      const duration = `(${result.durationMs}ms)`;
      write(
        `  ✗ ${workerPrefix(result.workerName)}${progressPrefix(result.platform)} [${result.platform}] ${result.name} ${duration}`,
      );
      if (result.scenarioSteps) printScenarioSteps(result.scenarioSteps, write);
      printResultAttachments(result, write);
      printA11yViolations(result, write);
    },

    onFlowSkip(result) {
      completed++;
      platformDone.set(result.platform, (platformDone.get(result.platform) ?? 0) + 1);
      platformLastEnd.set(result.platform, Date.now());
      if (quiet) return;

      if (process.stderr.isTTY) {
        process.stderr.write("\x1b[2K");
      }

      const reason = result.skipReason ? `: ${result.skipReason}` : "";
      const tag = result.modifier ? `(${result.modifier}${reason})` : `(skipped${reason})`;
      write(
        `  – ${workerPrefix(result.workerName)}${progressPrefix(result.platform)} ${result.name} ${tag}`,
      );
    },

    onRunComplete(summary) {
      write("");
      printPlatformSummaries(summary, webEngine, platformFirstStart, platformLastEnd, write);
      printSkippedModifiers(summary.results, write);
      printFailuresDetail(summary.results, write);
      printFlakyDetail(summary.results, write);
      printWorkerStats(summary.workerStats, write);
      // Where flow time went (0.29): fixed sleeps, waits that ran to their timeout, slow evaluates.
      printTimeSinks(summary, quiet, write);
      printRunFooter(summary, write);
    },

    // Allow callers to set total for progress tracking
    set flowCount(n: number) {
      total = n;
    },

    set platformFlowCounts(counts: Partial<Record<Platform, number>>) {
      platformTotals = counts;
    },
  };
}
