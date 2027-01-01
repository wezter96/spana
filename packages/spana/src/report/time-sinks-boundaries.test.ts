import { describe, expect, test } from "bun:test";
import type { IdleSite } from "../core/flow-timing.js";
import {
  buildTimeSinkReport,
  formatTimeSinkReport,
  hintFor,
  shouldPrintTimeSinks,
  type TimeSinkReport,
} from "./time-sinks.js";
import type { FlowResult } from "./types.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function site(overrides: Partial<IdleSite> = {}): IdleSite {
  return { kind: "sleep", count: 1, ms: 1000, ...overrides };
}

function emptyReport(overrides: Partial<TimeSinkReport> = {}): TimeSinkReport {
  return {
    flows: 1,
    flowMs: 0,
    idleMs: 0,
    sleepMs: 0,
    timedOutMs: 0,
    slowEvaluateMs: 0,
    navigationMs: 0,
    actionMs: 0,
    assertionMs: 0,
    otherMs: 0,
    labeledWaitMs: 0,
    waits: {},
    topFlows: [],
    ...overrides,
  };
}

describe("shouldPrintTimeSinks boundaries", () => {
  test("exactly 1000ms idle prints; 999.9 does not", () => {
    expect(shouldPrintTimeSinks(emptyReport({ flowMs: 5000, idleMs: 1000 }))).toBe(true);
    expect(shouldPrintTimeSinks(emptyReport({ flowMs: 5000, idleMs: 999.9 }))).toBe(false);
  });

  test("exactly 1000ms labeled waits print even with zero idle", () => {
    expect(shouldPrintTimeSinks(emptyReport({ labeledWaitMs: 1000 }))).toBe(true);
    expect(shouldPrintTimeSinks(emptyReport({ labeledWaitMs: 999.9 }))).toBe(false);
  });

  test("zero across the board stays quiet", () => {
    expect(shouldPrintTimeSinks(emptyReport())).toBe(false);
  });
});

describe("hintFor boundaries", () => {
  test("undefined site yields undefined", () => {
    expect(hintFor(undefined)).toBeUndefined();
  });

  test("sleep hint includes delay, site and count multiplier", () => {
    expect(hintFor(site({ delayMs: 2000, site: "a.flow.ts:12", count: 3, ms: 6000 }))).toBe(
      "replace sleep(2000) at a.flow.ts:12 (×3) with an expect() on what it waits for",
    );
  });

  test("sleep hint without delay falls back to ? and count of one has no multiplier", () => {
    expect(hintFor(site())).toBe("replace sleep(?) with an expect() on what it waits for");
  });

  test("timeout hint uses the call name and timeout duration", () => {
    expect(hintFor(site({ kind: "timeout", call: "app.waitFor", site: "f.ts:1", ms: 5000 }))).toBe(
      "app.waitFor at f.ts:1 ran to its timeout (5.0s): wait for a condition that comes true, or drop it",
    );
  });

  test("timeout hint without call names a wait", () => {
    expect(hintFor(site({ kind: "timeout", ms: 2000 }))).toContain("a wait ran to its timeout");
  });

  test("isVisible timeouts get the Playwright-specific guidance", () => {
    const hint = hintFor(site({ kind: "timeout", call: "expect(x).isVisible", ms: 3000 }));
    expect(hint).toContain("Playwright's isVisible ignores it");
    expect(hint).toContain("waited its whole timeout (3.0s)");
  });

  test("evaluate hint names the call or app.evaluate by default", () => {
    expect(hintFor(site({ kind: "evaluate", call: "app.evaluate", ms: 2500 }))).toContain(
      "app.evaluate took 2.5s",
    );
    expect(hintFor(site({ kind: "evaluate", ms: 2500 }))).toContain("app.evaluate took 2.5s");
    expect(hintFor(site({ kind: "evaluate", ms: 2500 }))).toContain("app.waitForImages()");
  });

  test("multi-count formats as exact multiplier", () => {
    expect(hintFor(site({ kind: "timeout", call: "x", count: 12, ms: 100 }))).toContain("(×12)");
  });
});

describe("buildTimeSinkReport boundaries", () => {
  test("skipped flows are excluded even with timings", () => {
    const skipped = uncheckedCast<FlowResult>({
      name: "skipme",
      platform: "web",
      status: "skipped",
      durationMs: 50,
      timings: {
        sinks: {
          sleepMs: 5000,
          timedOutMs: 0,
          slowEvaluateMs: 0,
          navigationMs: 0,
          actionMs: 0,
          assertionMs: 0,
          otherMs: 0,
          sites: [],
        },
      },
    });
    expect(buildTimeSinkReport([skipped])).toBeUndefined();
  });

  test("idle of exactly zero excludes the flow from topFlows but counts it", () => {
    const quiet = uncheckedCast<FlowResult>({
      name: "quiet",
      platform: "web",
      status: "passed",
      durationMs: 50,
      timings: {
        sinks: {
          sleepMs: 0,
          timedOutMs: 0,
          slowEvaluateMs: 0,
          navigationMs: 5,
          actionMs: 5,
          assertionMs: 5,
          otherMs: 5,
          sites: [],
        },
      },
    });
    const report = buildTimeSinkReport([quiet]);
    expect(report?.flows).toBe(1);
    expect(report?.topFlows).toEqual([]);
    expect(report?.navigationMs).toBe(5);
    expect(report?.idleMs).toBe(0);
  });

  test("topFlows sort by idle descending and rounding is one decimal", () => {
    const mk = (name: string, sleepMs: number) =>
      uncheckedCast<FlowResult>({
        name,
        platform: "web",
        status: "passed",
        durationMs: 100,
        timings: {
          sinks: {
            sleepMs,
            timedOutMs: 0,
            slowEvaluateMs: 0,
            navigationMs: 0,
            actionMs: 0,
            assertionMs: 0,
            otherMs: 0,
            sites: [],
          },
        },
      });
    const report = buildTimeSinkReport([mk("small", 10.04), mk("big", 99.96)]);
    expect(report?.topFlows.map((f) => f.name)).toEqual(["big", "small"]);
    expect(report?.sleepMs).toBe(110);
    expect(report?.topFlows[0]?.idleMs).toBe(100);
  });

  test("labeled waits merge across flows per label", () => {
    const mk = (ms: number) =>
      uncheckedCast<FlowResult>({
        name: "f",
        platform: "web",
        status: "passed",
        durationMs: 100,
        timings: {
          sinks: {
            sleepMs: 1,
            timedOutMs: 0,
            slowEvaluateMs: 0,
            navigationMs: 0,
            actionMs: 0,
            assertionMs: 0,
            otherMs: 0,
            labeledWaitMs: ms,
            waits: { boot: { count: 1, ms } },
            sites: [{ kind: "sleep", count: 1, ms: 1 }],
          },
        },
      });
    const report = buildTimeSinkReport([mk(30), mk(70)]);
    expect(report?.labeledWaitMs).toBe(100);
    expect(report?.waits["boot"]).toEqual({ count: 2, ms: 100 });
  });
});

describe("formatTimeSinkReport boundaries", () => {
  test("zero flowMs never divides by zero in percentages", () => {
    const lines = formatTimeSinkReport(emptyReport({ flowMs: 0, idleMs: 500 }));
    const breakdown = lines.find((l) => l.includes("idle"));
    expect(breakdown).toBeDefined();
    expect(breakdown).not.toContain("NaN");
    expect(breakdown).not.toContain("%");
  });

  test("percentages are rounded integers of flowMs share", () => {
    const lines = formatTimeSinkReport(emptyReport({ flowMs: 2000, idleMs: 1000, sleepMs: 1000 }));
    expect(lines.join("\n")).toContain("idle 1.0s (50%)");
  });

  test("labeled wait counts above one get the multiplier", () => {
    const lines = formatTimeSinkReport(
      emptyReport({
        flowMs: 1000,
        labeledWaitMs: 500,
        waits: { boot: { count: 2, ms: 500 } },
      }),
    );
    expect(lines.join("\n")).toContain("boot 0.5s (×2)");
  });

  test("single-count labeled waits omit the multiplier", () => {
    const lines = formatTimeSinkReport(
      emptyReport({
        flowMs: 1000,
        labeledWaitMs: 500,
        waits: { boot: { count: 1, ms: 500 } },
      }),
    );
    expect(lines.join("\n")).toContain("boot 0.5s");
    expect(lines.join("\n")).not.toContain("boot 0.5s (×1)");
  });

  test("empty waits produce no labeled-wait line; empty topFlows no idle-flows section", () => {
    const lines = formatTimeSinkReport(emptyReport({ flowMs: 1000, idleMs: 100 }));
    expect(lines.some((l) => l.includes("labeled waits"))).toBe(false);
    expect(lines.some((l) => l.includes("Most idle flows"))).toBe(false);
  });

  test("top flow lines pad idle time and show platform; hints indent", () => {
    const lines = formatTimeSinkReport(
      emptyReport({
        flowMs: 1000,
        topFlows: [
          uncheckedCast<never>({
            name: "slow flow",
            platform: "ios",
            durationMs: 100,
            idleMs: 2500,
            sleepMs: 2500,
            timedOutMs: 0,
            slowEvaluateMs: 0,
            sites: [],
            hint: "the hint",
          }),
        ],
      }),
    );
    expect(lines.some((l) => l.includes("2.5s idle  slow flow [ios]"))).toBe(true);
    expect(lines.some((l) => l.includes("→ the hint"))).toBe(true);
  });

  test("flows without hints emit no arrow line", () => {
    const lines = formatTimeSinkReport(
      emptyReport({
        flowMs: 1000,
        topFlows: [
          uncheckedCast<never>({
            name: "plain",
            platform: "web",
            durationMs: 1,
            idleMs: 1,
            sleepMs: 1,
            timedOutMs: 0,
            slowEvaluateMs: 0,
            sites: [],
          }),
        ],
      }),
    );
    expect(lines.some((l) => l.includes("→"))).toBe(false);
  });
});
