import { ifTruthy } from "../core/compact.js";
import { randomUUID, createHash } from "node:crypto";
import { writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Reporter, FlowResult, StepResult } from "./types.js";

function historyId(name: string, platform: string): string {
  return createHash("sha256").update(`${name}:${platform}`).digest("hex").slice(0, 32);
}

function allureStatus(status: string): string {
  if (status === "passed") return "passed";
  if (status === "failed") return "failed";
  if (status === "skipped") return "skipped";
  return "broken";
}

function mapSteps(steps: StepResult[], startTime: number): unknown[] {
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

function copyAttachments(result: FlowResult, outputDir: string): unknown[] {
  const allureAttachments: unknown[] = [];

  // Flow-level attachments
  for (const att of result.attachments ?? []) {
    if (att.path && existsSync(att.path)) {
      const ext = att.contentType === "image/png" ? ".png" : ".json";
      const filename = `${randomUUID()}-attachment${ext}`;
      copyFileSync(att.path, join(outputDir, filename));
      allureAttachments.push({
        name: att.name,
        source: filename,
        type: att.contentType,
      });
    }
  }

  // Step-level attachments
  for (const step of result.steps ?? []) {
    for (const att of step.attachments ?? []) {
      if (att.path && existsSync(att.path)) {
        const ext = att.contentType === "image/png" ? ".png" : ".json";
        const filename = `${randomUUID()}-attachment${ext}`;
        copyFileSync(att.path, join(outputDir, filename));
        allureAttachments.push({
          name: att.name,
          source: filename,
          type: att.contentType,
        });
      }
    }
  }

  // Visual diff attachments from spana-output
  const spanaOutputDir = join(outputDir, "..", "spana-output");
  const diffDir = join(spanaOutputDir, `${result.name}-${result.platform}`);
  if (existsSync(diffDir)) {
    let diffFiles: string[];
    try {
      diffFiles = readdirSync(diffDir).filter(
        (f) => f.endsWith("-expected.png") || f.endsWith("-actual.png") || f.endsWith("-diff.png"),
      );
    } catch {
      diffFiles = [];
    }
    for (const f of diffFiles) {
      const srcPath = join(diffDir, f);
      if (existsSync(srcPath)) {
        const filename = `${randomUUID()}-attachment.png`;
        copyFileSync(srcPath, join(outputDir, filename));
        allureAttachments.push({
          name: f,
          source: filename,
          type: "image/png",
        });
      }
    }
  }

  // A11y violation JSON attachments for failed AccessibilityAudit steps
  for (const step of result.steps ?? []) {
    if (step.status === "failed" && step.command.includes("AccessibilityAudit") && step.error) {
      const violationData = {
        step: step.command,
        selector: step.selector,
        error: step.error,
      };
      const filename = `${randomUUID()}-attachment.json`;
      writeFileSync(join(outputDir, filename), JSON.stringify(violationData, null, 2));
      allureAttachments.push({
        name: `a11y-violations-${step.command}`,
        source: filename,
        type: "application/json",
      });
    }
  }

  return allureAttachments;
}

function writeResult(result: FlowResult, outputDir: string): void {
  const uuid = randomUUID();
  const now = Date.now();
  const startTime = now - result.durationMs;

  const labels: { name: string; value: string }[] = [
    { name: "suite", value: result.platform },
    { name: "framework", value: "spana" },
  ];

  if (result.flaky) {
    labels.push({ name: "tag", value: "flaky" });
  }

  const allureResult: Record<string, unknown> = {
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

  if (result.error) {
    allureResult.statusDetails = {
      message: result.error.message,
      trace: result.error.stack,
    };
  } else if (result.modifier) {
    allureResult.statusDetails = {
      message: result.skipReason ? `${result.modifier}: ${result.skipReason}` : result.modifier,
    };
  } else if (result.flaky) {
    allureResult.statusDetails = {
      message: `Flaky: passed on attempt ${result.attempts}`,
    };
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
