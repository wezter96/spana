import { ifTruthyItems } from "../core/compact.js";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FlowResult, Reporter, RunSummary } from "./types.js";

const MARKDOWN_PUNCTUATION = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

function stripControlSequences(value: string): string {
  let output = "";
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code === 27) {
      const next = value.charCodeAt(index + 1);
      if (next === 91) {
        let end = index + 2;
        while (end < value.length) {
          const endCode = value.charCodeAt(end);
          end++;
          if (endCode >= 64 && endCode <= 126) break;
        }
        index = end;
        continue;
      }
      index += (next >= 64 && next <= 90) || (next >= 92 && next <= 95) ? 2 : 1;
      continue;
    }
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      index++;
      continue;
    }
    output += value[index];
    index++;
  }
  return output;
}

function inlineMarkdownText(value: string): string {
  let output = "";
  for (const char of stripControlSequences(value)) {
    output += MARKDOWN_PUNCTUATION.has(char) ? `&#${char.charCodeAt(0)};` : char;
  }
  return output;
}

function codeFenceFor(value: string): string {
  let longestRun = 0;
  for (const match of value.matchAll(/`+/g)) {
    longestRun = Math.max(longestRun, match[0].length);
  }
  return "`".repeat(Math.max(3, longestRun + 1));
}

export interface GitHubPrReporterOptions {
  /** Directory where `github-pr-summary.md` is written (default: `./spana-output`). */
  outputDir?: string;
  /** Optional filter summary lines (from `--changed-since` filters) to include in the comment. */
  filterSummaries?: string[];
  /** Write to `process.env.GITHUB_STEP_SUMMARY` automatically when present (default: true). */
  writeStepSummary?: boolean;
}

function formatFilterSavings(filterSummaries: readonly string[]): string[] {
  if (filterSummaries.length === 0) return [];
  return [
    "",
    "**CI Filter Savings:**",
    ...filterSummaries.map((note) => `- <code>${inlineMarkdownText(note)}</code>`),
  ];
}

function formatPlatformBreakdown(results: readonly FlowResult[]): string[] {
  const byPlatform = new Map<string, FlowResult[]>();
  for (const r of results) {
    const arr = byPlatform.get(r.platform) ?? [];
    arr.push(r);
    byPlatform.set(r.platform, arr);
  }
  if (byPlatform.size === 0) return [];

  const lines = [
    "",
    "### Platform Breakdown",
    "",
    "| Platform | Passed | Failed | Skipped |",
    "| --- | ---: | ---: | ---: |",
  ];
  for (const [platform, platformResults] of byPlatform) {
    const p = platformResults.filter((r) => r.status === "passed").length;
    const f = platformResults.filter((r) => r.status === "failed").length;
    const s = platformResults.filter((r) => r.status === "skipped").length;
    lines.push(`| <code>${inlineMarkdownText(platform)}</code> | ${p} | ${f} | ${s} |`);
  }
  return lines;
}

function formatFailuresSection(results: readonly FlowResult[]): string[] {
  const failures = results.filter((r) => r.status === "failed");
  if (failures.length === 0) return [];

  const lines = ["", "### Failures"];
  for (const f of failures) {
    const message = stripControlSequences(f.error?.message ?? "Unknown failure");
    const fence = codeFenceFor(message);
    lines.push(
      "",
      `<details>`,
      `<summary>❌ <code>${inlineMarkdownText(f.platform)}</code> — ${inlineMarkdownText(f.name)} (${f.durationMs}ms)</summary>`,
      "",
      fence,
      message,
      fence,
      ...ifTruthyItems(f.error?.suggestion, (suggestion) => [
        "",
        `**Suggestion:** ${inlineMarkdownText(suggestion)}`,
      ]),
      `</details>`,
    );
  }
  return lines;
}

/**
 * Format a concise Markdown summary suitable for GitHub Actions Job Summaries
 * and Pull Request comments (inspired by `@e2e-dev/github`).
 */
export function formatGitHubPrMarkdown(
  summary: RunSummary,
  filterSummaries: string[] = [],
): string {
  const icon = summary.failed === 0 ? "✅" : "❌";
  const statusText = summary.failed === 0 ? "All flows passed" : `${summary.failed} flow(s) failed`;
  const durationSec = (summary.durationMs / 1000).toFixed(2);

  const lines: string[] = [
    `## ${icon} Spana E2E — ${statusText}`,
    "",
    `| Passed | Failed | Skipped | Duration |`,
    `| ---: | ---: | ---: | ---: |`,
    `| ${summary.passed} | ${summary.failed} | ${summary.skipped} | ${durationSec}s |`,
    ...formatFilterSavings(filterSummaries),
    ...formatPlatformBreakdown(summary.results),
    ...formatFailuresSection(summary.results),
    "",
  ];
  return lines.join("\n");
}

/**
 * Built-in `"github"` reporter: writes `github-pr-summary.md` to the artifact
 * output directory and appends to `$GITHUB_STEP_SUMMARY` in GitHub Actions.
 */
export function createGitHubPrReporter(options: GitHubPrReporterOptions = {}): Reporter {
  const outputDir = options.outputDir ?? "./spana-output";
  const filterSummaries = options.filterSummaries ?? [];
  const writeStepSummary = options.writeStepSummary ?? true;

  return {
    onRunComplete(summary: RunSummary) {
      const markdown = formatGitHubPrMarkdown(summary, filterSummaries);
      const outPath = join(outputDir, "github-pr-summary.md");
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, markdown, "utf-8");

      const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
      if (writeStepSummary && stepSummaryPath) {
        try {
          appendFileSync(stepSummaryPath, `\n${markdown}\n`, "utf-8");
        } catch {
          // Best-effort in GitHub Actions
        }
      }
    },
  };
}
