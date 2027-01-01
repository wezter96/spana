import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Reporter, FlowResult, RunSummary, ScenarioStepResult, StepResult } from "./types.js";

function sanitizeXmlChars(str: string): string {
  let sanitized = "";
  for (const char of str) {
    const codePoint = char.codePointAt(0) ?? 0;
    sanitized +=
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0d ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      codePoint >= 0x10000
        ? char
        : "\uFFFD";
  }
  return sanitized;
}

function escapeXml(str: string): string {
  return sanitizeXmlChars(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function safeDurationMs(durationMs: number): number {
  return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
}

function formatSeconds(durationMs: number): string {
  return (safeDurationMs(durationMs) / 1000).toFixed(3);
}

function groupByPlatform(results: readonly FlowResult[]): Map<string, FlowResult[]> {
  const byPlatform = new Map<string, FlowResult[]>();
  for (const result of results) {
    const list = byPlatform.get(result.platform) ?? [];
    list.push(result);
    byPlatform.set(result.platform, list);
  }
  return byPlatform;
}

function buildPropertiesLines(result: FlowResult): string[] {
  const props: Array<{ name: string; value: string }> = [];
  for (const tag of result.tags ?? []) {
    props.push({ name: "tag", value: tag });
  }
  for (const ann of result.annotations ?? []) {
    props.push({ name: ann.type, value: ann.description ?? "" });
  }
  if (props.length === 0) return [];

  const lines = [`      <properties>`];
  for (const prop of props) {
    lines.push(
      `        <property name="${escapeXml(prop.name)}" value="${escapeXml(prop.value)}"/>`,
    );
  }
  lines.push(`      </properties>`);
  return lines;
}

function buildOutcomeLines(result: FlowResult): string[] {
  if (result.status === "failed" && !result.error) {
    return [`      <failure/>`];
  }
  if (result.status === "failed" && result.error) {
    const lines = [`      <failure message="${escapeXml(result.error.message)}">`];
    if (result.error.stack) {
      lines.push(escapeXml(result.error.stack));
    }
    lines.push(`      </failure>`);
    return lines;
  }

  if (result.status === "skipped") {
    const reason = result.skipReason ?? result.modifier;
    return [reason ? `      <skipped message="${escapeXml(reason)}"/>` : `      <skipped/>`];
  }

  return [];
}

function buildTestCaseLines(platform: string, result: FlowResult): string[] {
  const time = formatSeconds(result.durationMs);
  const lines = [
    `    <testcase name="${escapeXml(result.name)}" classname="spana.${escapeXml(platform)}" time="${time}">`,
    ...buildPropertiesLines(result),
    ...buildOutcomeLines(result),
  ];

  const systemOut = buildSystemOut(result);
  if (systemOut) {
    lines.push(`      <system-out>${escapeXml(systemOut)}</system-out>`);
  }

  lines.push(`    </testcase>`);
  return lines;
}

function buildTestSuiteLines(platform: string, results: readonly FlowResult[]): string[] {
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const totalTime = results.reduce((sum, r) => sum + safeDurationMs(r.durationMs), 0);

  const lines = [
    `  <testsuite name="${escapeXml(platform)}" tests="${results.length}" failures="${failed}" skipped="${skipped}" time="${formatSeconds(totalTime)}">`,
  ];
  for (const result of results) {
    lines.push(...buildTestCaseLines(platform, result));
  }
  lines.push(`  </testsuite>`);
  return lines;
}

function buildJUnitXML(summary: RunSummary): string {
  const timestamp = new Date().toISOString();
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="spana" tests="${summary.total}" failures="${summary.failed}" time="${formatSeconds(summary.durationMs)}" timestamp="${timestamp}">`,
  ];

  for (const [platform, results] of groupByPlatform(summary.results)) {
    lines.push(...buildTestSuiteLines(platform, results));
  }

  lines.push(`</testsuites>`);
  return lines.join("\n");
}

function buildScenarioStepLines(steps: readonly ScenarioStepResult[]): string[] {
  const lines: string[] = [];
  for (const step of steps) {
    const durationMs = safeDurationMs(step.durationMs);
    const duration = durationMs > 0 ? ` (${durationMs}ms)` : "";
    lines.push(`${step.keyword} ${step.text} [${step.status}]${duration}`);
    if (step.error) {
      lines.push(`  error: ${step.error}`);
    }
  }
  return lines;
}

function buildDriverStepLines(steps: readonly StepResult[]): string[] {
  const lines: string[] = [];
  for (const [index, step] of steps.entries()) {
    const prefix = `step ${index + 1} ${step.command} [${step.status}]`;
    if (step.selector !== undefined) {
      lines.push(`${prefix} selector=${JSON.stringify(step.selector)}`);
    }
    if (step.error) {
      lines.push(`${prefix} error=${step.error}`);
    }
    for (const attachment of step.attachments ?? []) {
      lines.push(
        `${prefix} attachment ${attachment.name} (${attachment.contentType}): ${attachment.path}`,
      );
    }
  }
  return lines;
}

function buildSystemOut(result: FlowResult): string | undefined {
  const lines: string[] = [];

  if (result.scenarioSteps) {
    lines.push(...buildScenarioStepLines(result.scenarioSteps));
  }

  for (const attachment of result.attachments ?? []) {
    lines.push(`attachment ${attachment.name} (${attachment.contentType}): ${attachment.path}`);
  }

  if (result.steps) {
    lines.push(...buildDriverStepLines(result.steps));
  }

  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function createJUnitReporter(outputDirOrFile: string = "./spana-output"): Reporter {
  return {
    onRunComplete(summary) {
      const xml = buildJUnitXML(summary);
      const isFile = outputDirOrFile.endsWith(".xml");
      const outputPath = isFile ? outputDirOrFile : join(outputDirOrFile, "junit-report.xml");
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, xml, "utf-8");
      console.log(`JUnit report written to ${outputPath}`);
    },
  };
}
