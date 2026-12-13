import { ifTruthy } from "../core/compact.js";
import { describe, expect, test } from "bun:test";
import type { FlowTimeSinks } from "../core/flow-timing.js";
import type { FlowResult } from "./types.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTimeSinkReport,
  createTimeSinksReporter,
  formatTimeSinkReport,
  hintFor,
  shouldPrintTimeSinks,
} from "./time-sinks.js";

const sinks = (over: Partial<FlowTimeSinks>): FlowTimeSinks => ({
  sleepMs: 0,
  timedOutMs: 0,
  slowEvaluateMs: 0,
  navigationMs: 0,
  actionMs: 0,
  assertionMs: 0,
  otherMs: 0,
  sites: [],
  ...over,
});

const flow = (name: string, durationMs: number, s?: FlowTimeSinks): FlowResult => ({
  name,
  platform: "web",
  status: "passed",
  durationMs,
  ...ifTruthy(s, (val) => ({
    timings: {
      setupMs: 0,
      hooksMs: 0,
      bodyMs: durationMs,
      artifactsMs: 0,
      userCodeMs: 0,
      calls: {},
      sinks: val,
    },
  })),
});

describe("time-sink report", () => {
  const results: FlowResult[] = [
    flow(
      "mobile menu",
      3000,
      sinks({
        sleepMs: 2000,
        navigationMs: 500,
        actionMs: 300,
        assertionMs: 200,
        sites: [
          { kind: "sleep", site: "flows/mobile.flow.ts:42", delayMs: 500, count: 4, ms: 2000 },
        ],
      }),
    ),
    flow(
      "a11y inbox",
      5700,
      sinks({
        slowEvaluateMs: 5400,
        navigationMs: 100,
        assertionMs: 200,
        sites: [
          {
            kind: "evaluate",
            call: "app.evaluate",
            site: "flows/a11y.flow.ts:65",
            count: 1,
            ms: 5400,
          },
        ],
      }),
    ),
    flow(
      "deep scroll",
      6900,
      sinks({
        timedOutMs: 5000,
        navigationMs: 200,
        actionMs: 1700,
        sites: [
          {
            kind: "timeout",
            call: "app.waitForFunction",
            site: "flows/scroll.flow.ts:31",
            count: 1,
            ms: 5000,
          },
        ],
      }),
    ),
    flow("fast", 100, sinks({ actionMs: 100 })),
    flow("native, no timings", 900),
    { ...flow("skipped", 0), status: "skipped" },
  ];

  test("sums every bucket and ranks flows by idle time with a fix hint", () => {
    const report = buildTimeSinkReport(results);
    if (!report) throw new Error("expected time sink report");
    expect(report.flowMs).toBe(3000 + 5700 + 6900 + 100);
    expect(report.sleepMs).toBe(2000);
    expect(report.timedOutMs).toBe(5000);
    expect(report.slowEvaluateMs).toBe(5400);
    expect(report.idleMs).toBe(12_400);
    expect(report.navigationMs).toBe(800);
    expect(report.topFlows.map((f) => f.name)).toEqual([
      "a11y inbox",
      "deep scroll",
      "mobile menu",
    ]);
    expect(report.topFlows[2]?.hint).toBe(
      "replace sleep(500) at flows/mobile.flow.ts:42 (×4) with an expect() on what it waits for",
    );
    expect(report.topFlows[1]?.hint).toContain("app.waitForFunction at flows/scroll.flow.ts:31");
    expect(report.topFlows[0]?.hint).toContain("app.waitForImages()");
  });

  test("keeps at most 10 flows and none without idle time", () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      flow(`f${i}`, 1000, sinks({ sleepMs: 100 + i, sites: [] })),
    );
    const report = buildTimeSinkReport([...many, flow("busy", 500, sinks({ actionMs: 500 }))]);
    if (!report) throw new Error("expected time sink report");
    expect(report.topFlows).toHaveLength(10);
    expect(report.topFlows[0]?.name).toBe("f13");
    expect(report.topFlows.some((f) => f.name === "busy")).toBe(false);
  });

  test("no flow with timings → no report", () => {
    expect(buildTimeSinkReport([flow("native", 100)])).toBeUndefined();
  });

  test("console lines: one breakdown line and the top flows", () => {
    const report = buildTimeSinkReport(results);
    if (!report) throw new Error("expected time sink report");
    const lines = formatTimeSinkReport(report);
    expect(lines[0]).toBe("--- Where flow time went (Σ 15.7s across flows) ---");
    expect(lines[1]).toContain("idle 12.4s (79%)");
    expect(lines[1]).toContain("fixed sleeps 2.0s");
    expect(lines[1]).toContain("waits that hit their timeout 5.0s");
    expect(lines.some((l) => l.includes("5.4s idle  a11y inbox"))).toBe(true);
  });
});

describe("labeled waits in the time-sink report (0.30.1)", () => {
  const results: FlowResult[] = [
    flow(
      "checkout locked",
      10_000,
      sinks({
        sleepMs: 500,
        actionMs: 1000,
        labeledWaitMs: 8000,
        waits: { lock: { count: 2, ms: 6000 }, "backend job": { count: 1, ms: 2000 } },
        sites: [{ kind: "sleep", site: "a.flow.ts:3", delayMs: 500, count: 1, ms: 500 }],
      }),
    ),
    flow(
      "other",
      3000,
      sinks({ actionMs: 1000, labeledWaitMs: 2000, waits: { lock: { count: 1, ms: 2000 } } }),
    ),
  ];

  test("sums labeled waits by label, apart from idle time", () => {
    const report = buildTimeSinkReport(results);
    if (!report) throw new Error("expected time sink report");
    expect(report.idleMs).toBe(500);
    expect(report.labeledWaitMs).toBe(10_000);
    expect(report.waits).toEqual({
      lock: { count: 3, ms: 8000 },
      "backend job": { count: 1, ms: 2000 },
    });
    expect(report.topFlows[0]?.labeledWaitMs).toBe(8000);
  });

  test("console shows labeled waits on their own line, largest first", () => {
    const report = buildTimeSinkReport(results);
    if (!report) throw new Error("expected time sink report");
    const lines = formatTimeSinkReport(report);
    expect(lines[1]).toContain("fixed sleeps 0.5s");
    expect(lines[2]).toBe("  labeled waits 10.0s (77%): lock 8.0s (×3), backend job 2.0s");
  });

  test("the report prints for labeled waits even with no idle time", () => {
    const secondResult = results[1];
    if (!secondResult) throw new Error("expected second result");
    const waitReport = buildTimeSinkReport([secondResult]);
    if (!waitReport) throw new Error("expected wait report");
    expect(shouldPrintTimeSinks(waitReport)).toBe(true);
    const busyReport = buildTimeSinkReport([flow("f", 100, sinks({ actionMs: 100 }))]);
    if (!busyReport) throw new Error("expected busy report");
    expect(shouldPrintTimeSinks(busyReport)).toBe(false);
  });
});

describe("time-sinks reporter: the report as its own JSON file", () => {
  test("writes { timeSinks } to the path on run complete", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-ts-"));
    const out = join(dir, "nested", "time-sinks.json");
    const lines: string[] = [];
    const reporter = createTimeSinksReporter(out, { write: (l) => lines.push(l) });
    reporter.onRunComplete({
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 3000,
      results: [
        flow("x", 3000, sinks({ labeledWaitMs: 2000, waits: { lock: { count: 1, ms: 2000 } } })),
      ],
      platforms: ["web"],
    });
    const json = JSON.parse(readFileSync(out, "utf8"));
    expect(json.timeSinks.waits.lock.ms).toBe(2000);
    expect(lines[0]).toContain(out);
  });
});

test("an isVisible that waited its timeout gets the Playwright note", () => {
  expect(
    hintFor({ kind: "timeout", call: "app.isVisible", site: "a.flow.ts:9", count: 1, ms: 3000 }),
  ).toBe(
    "app.isVisible at a.flow.ts:9 waited its whole timeout (3.0s) for an element that never showed: drop the timeout to check at once (Playwright's isVisible ignores it), or expect() what should be there",
  );
});
