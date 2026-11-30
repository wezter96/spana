import { describe, expect, test } from "bun:test";
import type { FlowTimeSinks } from "../core/flow-timing.js";
import type { FlowResult } from "./types.js";
import { buildTimeSinkReport, formatTimeSinkReport } from "./time-sinks.js";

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
  ...(s
    ? {
        timings: {
          setupMs: 0,
          hooksMs: 0,
          bodyMs: durationMs,
          artifactsMs: 0,
          userCodeMs: 0,
          calls: {},
          sinks: s,
        },
      }
    : {}),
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
    const report = buildTimeSinkReport(results)!;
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
    expect(report.topFlows[2]!.hint).toBe(
      "replace sleep(500) at flows/mobile.flow.ts:42 (×4) with an expect() on what it waits for",
    );
    expect(report.topFlows[1]!.hint).toContain("app.waitForFunction at flows/scroll.flow.ts:31");
    expect(report.topFlows[0]!.hint).toContain("app.waitForImages()");
  });

  test("keeps at most 10 flows and none without idle time", () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      flow(`f${i}`, 1000, sinks({ sleepMs: 100 + i, sites: [] })),
    );
    const report = buildTimeSinkReport([...many, flow("busy", 500, sinks({ actionMs: 500 }))])!;
    expect(report.topFlows).toHaveLength(10);
    expect(report.topFlows[0]!.name).toBe("f13");
    expect(report.topFlows.some((f) => f.name === "busy")).toBe(false);
  });

  test("no flow with timings → no report", () => {
    expect(buildTimeSinkReport([flow("native", 100)])).toBeUndefined();
  });

  test("console lines: one breakdown line and the top flows", () => {
    const lines = formatTimeSinkReport(buildTimeSinkReport(results)!);
    expect(lines[0]).toBe("--- Where flow time went (Σ 15.7s across flows) ---");
    expect(lines[1]).toContain("idle 12.4s (79%)");
    expect(lines[1]).toContain("fixed sleeps 2.0s");
    expect(lines[1]).toContain("waits that hit their timeout 5.0s");
    expect(lines.some((l) => l.includes("5.4s idle  a11y inbox"))).toBe(true);
  });
});
