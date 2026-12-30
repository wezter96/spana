import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { createCdpProfiler } from "./cdp-trace.js";
import { assertProfileBudget } from "./index.js";

function cdpHarness(
  stopPayload: unknown,
  beforeMetrics: Record<string, number>,
  afterMetrics: Record<string, number>,
) {
  const calls: string[] = [];
  const evaluations: string[] = [];
  let metricReads = 0;
  const profiler = createCdpProfiler({
    platform: "web-test",
    evaluate: async (expression) => {
      evaluations.push(expression);
      return evaluations.length === 1 ? true : stopPayload;
    },
    cdp: {
      send: async <T = unknown>(method: string): Promise<T> => {
        calls.push(method);
        if (method === "Performance.getMetrics") {
          metricReads++;
          const values = metricReads === 1 ? beforeMetrics : afterMetrics;
          return uncheckedCast<T>({
            metrics: Object.entries(values).map(([name, value]) => ({ name, value })),
          });
        }
        return uncheckedCast<T>(undefined);
      },
    },
  });
  return { profiler, calls, evaluations };
}

describe("createCdpProfiler", () => {
  test("uses CDP counter deltas and exact frame/long-task aggregates", async () => {
    const { profiler, calls, evaluations } = cdpHarness(
      JSON.stringify({
        deltas: [10, 30],
        span: 40,
        longTasks: [70, 20],
        heap: 50 * 1024 * 1024,
      }),
      { ScriptDuration: 0, LayoutDuration: 0, RecalcStyleDuration: 0, JSHeapUsedSize: 50 },
      {
        ScriptDuration: 1.5,
        LayoutDuration: 0.5,
        RecalcStyleDuration: 0.25,
        JSHeapUsedSize: 100 * 1024 * 1024,
      },
    );

    await profiler.start();
    const report = await profiler.stop();

    expect(calls).toEqual([
      "Performance.enable",
      "Performance.getMetrics",
      "Performance.getMetrics",
    ]);
    expect(evaluations).toHaveLength(2);
    expect(report.platform).toBe("web-test");
    expect(report.frames).toMatchObject({
      total: 2,
      janky: 1,
      jankPercent: 50,
      fps: 50,
      p50Ms: 10,
      p90Ms: 30,
    });
    expect(report.cpu).toEqual({ longTasks: 2, maxLongTaskMs: 70, totalCpuMs: 2250 });
    expect(report.memory).toEqual({ jsHeapMb: 100 });
    expect(report.warnings).toBeUndefined();
  });

  test("keeps malformed page payloads as warnings instead of throwing", async () => {
    const { profiler } = cdpHarness("{not-json", {}, {});
    await profiler.start();
    const report = await profiler.stop();

    expect(report.frames).toBeUndefined();
    expect(report.cpu).toBeUndefined();
    expect(report.warnings).toEqual([
      "the page returned malformed profiler data",
      "JS heap size is unavailable without a CDP session",
    ]);
    expect(
      await rejectionOf((async () => assertProfileBudget(report, { maxLongTasks: 0 }))()),
    ).toContain("longTasks was not measured");
  });

  test("warns when navigation loses the in-page samples", async () => {
    const { profiler } = cdpHarness(undefined, {}, {});
    await profiler.start();
    const report = await profiler.stop();

    expect(report.frames).toBeUndefined();
    expect(report.cpu).toBeUndefined();
    expect(report.warnings).toEqual([
      "the page navigated while profiling, so frame and long-task samples were lost",
      "JS heap size is unavailable without a CDP session",
    ]);
  });

  test("discards negative and non-finite samples, spans, counters, and heap sizes", async () => {
    const { profiler } = cdpHarness(
      {
        deltas: [10, -5, Number.NaN],
        span: Number.NaN,
        longTasks: [25, -100],
        heap: Number.POSITIVE_INFINITY,
      },
      { ScriptDuration: 2, LayoutDuration: 0, RecalcStyleDuration: 0, JSHeapUsedSize: 10 },
      {
        ScriptDuration: 1,
        LayoutDuration: Number.NaN,
        RecalcStyleDuration: -1,
        JSHeapUsedSize: Number.POSITIVE_INFINITY,
      },
    );

    await profiler.start();
    const report = await profiler.stop();

    expect(report.frames).toMatchObject({ total: 1, fps: 0, p50Ms: 10 });
    expect(report.cpu).toEqual({ longTasks: 1, maxLongTaskMs: 25, totalCpuMs: 0 });
    expect(report.memory).toBeUndefined();
    expect(report.warnings).toContain("JS heap size is unavailable without a CDP session");
  });

  test("handles very large long-task samples without spread stack overflow", async () => {
    const longTasks = Array.from({ length: 100_000 }, (_, index) => (index === 99_999 ? 123 : 1));
    const { profiler } = cdpHarness({ deltas: [], span: 0, longTasks, heap: 1024 * 1024 }, {}, {});

    await profiler.start();
    const report = await profiler.stop();
    expect(report.cpu?.longTasks).toBe(100_000);
    expect(report.cpu?.maxLongTaskMs).toBe(123);
  });
});
