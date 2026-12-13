import { describe, expect, test } from "bun:test";
import { createJsonReporter } from "./json.js";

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
