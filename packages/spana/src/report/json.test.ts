import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonReporter } from "./json.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("json reporter", () => {
  test("emits structured flow and run events", () => {
    const output: string[] = [];
    const reporter = createJsonReporter(undefined, {
      write: (line) => {
        output.push(line);
      },
    });

    reporter.onFlowPass?.({
      name: "flow",
      platform: "web",
      status: "passed",
      durationMs: 12,
    });
    reporter.onFlowFail?.({
      name: "broken",
      platform: "ios",
      status: "failed",
      durationMs: 34,
      error: { message: "boom", category: "unknown" },
    });
    reporter.onRunComplete({
      total: 2,
      passed: 1,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 46,
      platforms: ["web", "ios"],
      results: [],
    });

    expect(output.map((line) => JSON.parse(line))).toEqual([
      { event: "flowPass", name: "flow", platform: "web", status: "passed", durationMs: 12 },
      {
        event: "flowFail",
        name: "broken",
        platform: "ios",
        status: "failed",
        durationMs: 34,
        error: { message: "boom", category: "unknown" },
      },
      {
        event: "runComplete",
        total: 2,
        passed: 1,
        failed: 1,
        skipped: 0,
        flaky: 0,
        durationMs: 46,
        platforms: ["web", "ios"],
        results: [],
      },
    ]);
  });

  test("emits structured skip events in stream mode", () => {
    const output: string[] = [];
    const reporter = createJsonReporter(undefined, { write: (line) => output.push(line) });

    reporter.onFlowSkip?.({
      name: "mobile-only",
      platform: "web",
      status: "skipped",
      durationMs: 0,
    });

    expect(output.map((line) => JSON.parse(line))).toEqual([
      {
        event: "flowSkip",
        name: "mobile-only",
        platform: "web",
        status: "skipped",
        durationMs: 0,
      },
    ]);
  });

  test("file mode suppresses per-flow streams and serializes worker stats exactly", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-json-report-"));
    tempDirs.push(dir);
    const outputPath = join(dir, "nested", "report.json");
    const output: string[] = [];
    const reporter = createJsonReporter(outputPath, { write: (line) => output.push(line) });

    reporter.onFlowPass?.({
      name: "flow",
      platform: "web",
      status: "passed",
      durationMs: 12,
    });
    reporter.onFlowSkip?.({
      name: "mobile-only",
      platform: "web",
      status: "skipped",
      durationMs: 0,
    });
    reporter.onFlowFail?.({
      name: "broken",
      platform: "web",
      status: "failed",
      durationMs: 12,
      error: { message: "boom", category: "unknown" },
    });
    expect(output).toEqual([]);

    reporter.onRunComplete({
      total: 2,
      passed: 1,
      failed: 0,
      skipped: 1,
      flaky: 0,
      durationMs: 12,
      platforms: ["web"],
      results: [],
      workerStats: new Map([
        ["worker-a", { flowCount: 2, totalMs: 12 }],
        ["worker-b", { flowCount: 0, totalMs: 0 }],
      ]),
    });

    expect(output).toEqual([`JSON report written to ${outputPath}`]);
    expect(existsSync(outputPath)).toBe(true);
    const written = JSON.parse(readFileSync(outputPath, "utf-8"));
    expect(written.workerStats).toEqual({
      "worker-a": { flowCount: 2, totalMs: 12 },
      "worker-b": { flowCount: 0, totalMs: 0 },
    });
    expect(written.timeSinks).toBeUndefined();
  });

  test("preserves explicit timeSinks instead of recomputing them", () => {
    const output: string[] = [];
    const reporter = createJsonReporter(undefined, { write: (line) => output.push(line) });
    const timeSinks = {
      flows: 0,
      flowMs: 0,
      idleMs: 0,
      sleepMs: 123,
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

    reporter.onRunComplete({
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 0,
      platforms: [],
      results: [],
      timeSinks,
    });

    const firstOutput = output[0];
    if (!firstOutput) throw new Error("expected JSON output");
    expect(JSON.parse(firstOutput).timeSinks).toEqual(timeSinks);
  });
});

describe("json reporter: time sinks (0.29)", () => {
  test("adds timeSinks to the run summary", () => {
    const output: string[] = [];
    const reporter = createJsonReporter(undefined, { write: (line) => output.push(line) });
    reporter.onRunComplete({
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 100,
      platforms: ["web"],
      results: [
        {
          name: "f",
          platform: "web",
          status: "passed",
          durationMs: 100,
          timings: {
            setupMs: 0,
            hooksMs: 0,
            bodyMs: 100,
            artifactsMs: 0,
            userCodeMs: 60,
            calls: {},
            sinks: {
              sleepMs: 60,
              timedOutMs: 0,
              slowEvaluateMs: 0,
              navigationMs: 40,
              actionMs: 0,
              assertionMs: 0,
              otherMs: 0,
              sites: [{ kind: "sleep", site: "f.flow.ts:3", delayMs: 60, count: 1, ms: 60 }],
            },
          },
        },
      ],
    });
    const firstOutput = output[0];
    if (!firstOutput) throw new Error("expected JSON output");
    const event = JSON.parse(firstOutput);
    expect(event.timeSinks.sleepMs).toBe(60);
    expect(event.timeSinks.topFlows[0].hint).toContain("sleep(60) at f.flow.ts:3");
  });
});
