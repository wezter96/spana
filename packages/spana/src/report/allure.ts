import { ifDefined, ifTruthy } from "../core/compact.js";
import { randomUUID, createHash } from "node:crypto";
import { writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Attachment, Reporter, FlowResult, StepResult } from "./types.js";

interface AllureStatusDetails {
  message: string;
  trace?: string;
}

interface AllureStep {
  name: string;
  status: string;
  start: number;
  stop: number;
  steps: AllureStep[];
  statusDetails?: AllureStatusDetails;
}

interface AllureAttachment {
  name: string;
  source: string;
  type: string;
}

interface AllureLabel {
  name: string;
  value: string;
}

interface AllureResult {
  uuid: string;
  historyId: string;
  name: string;
  fullName: string;
  status: string;
  stage: string;
  start: number;
  stop: number;
  labels: AllureLabel[];
  steps: AllureStep[];
  attachments: AllureAttachment[];
  statusDetails?: AllureStatusDetails;
}

function historyId(name: string, platform: string): string {
  return createHash("sha256").update(`${name}:${platform}`).digest("hex").slice(0, 32);
}

function allureStatus(status: string): string {
  switch (status) {
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "skipped":
      return "skipped";
    default:
      return "broken";
  }
}

function mapSteps(steps: readonly StepResult[], startTime: number): AllureStep[] {
  let time = startTime;
  return steps.map((step) => {
    const stepStart = time;
    const stepStop = time + step.durationMs;
    time = stepStop;
    return {
      name: step.selector ? `${step.command} ${JSON.stringify(step.selector)}` : step.command,
      status: allureStatus(step.status),
      start: stepStart,
      stop: stepStop,
      steps: [],
      ...ifTruthy(step.error, (v) => ({ statusDetails: { message: v } })),
    };
  });
}

const imageExtensions = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
]);

function copySingleAttachment(att: Attachment, outputDir: string): AllureAttachment | undefined {
  if (!att.path || !existsSync(att.path)) return undefined;
  const ext = imageExtensions.get(att.contentType) ?? ".json";
  const filename = `${randomUUID()}-attachment${ext}`;
  copyFileSync(att.path, join(outputDir, filename));
  return {
    name: att.name,
    source: filename,
    type: att.contentType,
  };
}

function copyDeclaredAttachments(result: FlowResult, outputDir: string): AllureAttachment[] {
  const allAttachments: Attachment[] = [];
  if (result.attachments) {
    allAttachments.push(...result.attachments);
  }
  for (const step of result.steps ?? []) {
    if (step.attachments) {
      allAttachments.push(...step.attachments);
    }
  }

  const copied: AllureAttachment[] = [];
  for (const att of allAttachments) {
    const entry = copySingleAttachment(att, outputDir);
    if (entry) copied.push(entry);
  }
  return copied;
}

function listDiffFiles(diffDir: string): string[] {
  if (!existsSync(diffDir) || !statSync(diffDir).isDirectory()) return [];
  return readdirSync(diffDir).filter(
    (f) => f.endsWith("-expected.png") || f.endsWith("-actual.png") || f.endsWith("-diff.png"),
  );
}

function copyVisualDiffAttachments(result: FlowResult, outputDir: string): AllureAttachment[] {
  const spanaOutputDir = resolve(outputDir, "..", "spana-output");
  const diffDir = resolve(join(spanaOutputDir, `${result.name}-${result.platform}`));
  const outputPrefix = spanaOutputDir.endsWith(sep) ? spanaOutputDir : spanaOutputDir + sep;
  if (!diffDir.startsWith(outputPrefix)) return [];
  const copied: AllureAttachment[] = [];

  for (const file of listDiffFiles(diffDir)) {
    const srcPath = join(diffDir, file);
    if (!existsSync(srcPath)) continue;
    const filename = `${randomUUID()}-attachment.png`;
    copyFileSync(srcPath, join(outputDir, filename));
    copied.push({
      name: file,
      source: filename,
      type: "image/png",
    });
  }

  return copied;
}

function writeA11yViolationAttachments(result: FlowResult, outputDir: string): AllureAttachment[] {
  const written: AllureAttachment[] = [];
  for (const step of result.steps ?? []) {
    if (step.status !== "failed" || !step.command.includes("AccessibilityAudit") || !step.error) {
      continue;
    }
    const violationData = {
      step: step.command,
      selector: step.selector,
      error: step.error,
    };
    const filename = `${randomUUID()}-attachment.json`;
    writeFileSync(join(outputDir, filename), JSON.stringify(violationData, null, 2));
    written.push({
      name: `a11y-violations-${step.command}`,
      source: filename,
      type: "application/json",
    });
  }
  return written;
}

function copyAttachments(result: FlowResult, outputDir: string): AllureAttachment[] {
  return [
    ...copyDeclaredAttachments(result, outputDir),
    ...copyVisualDiffAttachments(result, outputDir),
    ...writeA11yViolationAttachments(result, outputDir),
  ];
}

function buildStatusDetails(result: FlowResult): AllureStatusDetails | undefined {
  if (result.error) {
    return {
      message: result.error.message,
      ...ifDefined(result.error.stack, (defined) => ({ trace: defined })),
    };
  }
  if (result.modifier) {
    return {
      message: result.skipReason ? `${result.modifier}: ${result.skipReason}` : result.modifier,
    };
  }
  if (result.flaky) {
    return {
      message: `Flaky: passed on attempt ${result.attempts}`,
    };
  }
  return undefined;
}

function writeResult(result: FlowResult, outputDir: string): void {
  const uuid = randomUUID();
  const now = Date.now();
  const startTime = now - result.durationMs;

  const labels: AllureLabel[] = [
    { name: "suite", value: result.platform },
    { name: "framework", value: "spana" },
  ];

  if (result.flaky) {
    labels.push({ name: "tag", value: "flaky" });
  }

  const allureResult: AllureResult = {
    uuid,
    historyId: historyId(result.name, result.platform),
    name: result.name,
    fullName: `[${result.platform}] ${result.name}`,
    status: result.flaky ? "passed" : allureStatus(result.status),
    stage: "finished",
    start: startTime,
    stop: now,
    labels,
    steps: result.steps ? mapSteps(result.steps, startTime) : [],
    attachments: copyAttachments(result, outputDir),
  };

  const statusDetails = buildStatusDetails(result);
  if (statusDetails) {
    allureResult.statusDetails = statusDetails;
  }

  writeFileSync(join(outputDir, `${uuid}-result.json`), JSON.stringify(allureResult, null, 2));
}

export function createAllureReporter(outputDir: string = "allure-results"): Reporter {
  mkdirSync(outputDir, { recursive: true });

  return {
    onFlowPass(result: FlowResult) {
      writeResult(result, outputDir);
    },

    onFlowFail(result: FlowResult) {
      writeResult(result, outputDir);
    },

    onRunComplete(summary) {
      const envContent = [
        `Platform=${summary.platforms.join(", ")}`,
        `Framework=spana`,
        `Total=${summary.total}`,
        `Passed=${summary.passed}`,
        `Failed=${summary.failed}`,
      ].join("\n");
      writeFileSync(join(outputDir, "environment.properties"), envContent);

      console.log(`Allure results written to ${outputDir}/`);
      console.log(`Run: npx allure generate ${outputDir} --clean -o allure-report`);
    },
  };
}
