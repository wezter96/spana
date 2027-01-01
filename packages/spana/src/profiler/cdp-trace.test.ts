import { describe, expect, setSystemTime, test } from "bun:test";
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
    expect(report.source).toBe("cdp");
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
        deltas: [10, 0, -5, Number.NaN, null, "30"],
        span: Number.NaN,
        longTasks: [25, 0, -100, null, "40"],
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

    expect(report.frames).toMatchObject({ total: 2, fps: 0, p50Ms: 0 });
    expect(report.cpu).toEqual({ longTasks: 2, maxLongTaskMs: 25, totalCpuMs: 0 });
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
    expect(report.memory).toEqual({ jsHeapMb: 1 });
  });

  test("rejects stop before start", async () => {
    const { profiler } = cdpHarness({}, {}, {});
    expect(await rejectionOf(profiler.stop())).toBe("CDP profiler was not started");
  });

  test("uses the default web platform and evaluates both sampler scripts", async () => {
    const evaluations: string[] = [];
    const profiler = createCdpProfiler({
      evaluate: async (expression) => {
        evaluations.push(expression);
        return evaluations.length === 1 ? true : { deltas: [], span: 0, longTasks: [], heap: 0 };
      },
    });

    await profiler.start();
    const report = await profiler.stop();

    expect(report.source).toBe("cdp");
    expect(report.platform).toBe("web");
    expect(evaluations).toHaveLength(2);
    expect(evaluations[0]).toContain("__spanaProfiler");
    expect(evaluations[1]).toContain("JSON.stringify");
  });

  test("negative per-counter resets do not mask positive CPU counters", async () => {
    const { profiler } = cdpHarness(
      { deltas: [], span: 0, longTasks: [], heap: 0 },
      { ScriptDuration: 2, LayoutDuration: 0, RecalcStyleDuration: 0 },
      { ScriptDuration: 1, LayoutDuration: 0.5, RecalcStyleDuration: 0 },
    );

    await profiler.start();
    const report = await profiler.stop();
    expect(report.cpu?.totalCpuMs).toBe(500);
  });

  test("heap-only CDP metrics do not fabricate zero CPU time", async () => {
    const { profiler } = cdpHarness(
      { deltas: [], span: 0, longTasks: [], heap: 0 },
      { JSHeapUsedSize: 0 },
      { JSHeapUsedSize: 1024 * 1024 },
    );

    await profiler.start();
    const report = await profiler.stop();
    expect(report.cpu?.totalCpuMs).toBeUndefined();
    expect(report.memory).toEqual({ jsHeapMb: 1 });
  });

  test("uses exactly one missed vsync as the strict jank threshold", async () => {
    const { profiler } = cdpHarness(
      { deltas: [25, 24.999], span: 50, longTasks: [], heap: 0 },
      {},
      {},
    );

    await profiler.start();
    const report = await profiler.stop();
    expect(report.frames).toMatchObject({ total: 2, janky: 0, jankPercent: 0 });
  });

  test("a completed stop cannot be stopped again", async () => {
    const { profiler } = cdpHarness({ deltas: [], span: 0, longTasks: [], heap: 0 }, {}, {});
    await profiler.start();
    await profiler.stop();
    expect(await rejectionOf(profiler.stop())).toBe("CDP profiler was not started");
  });

  test("CPU metrics missing on either side are unavailable rather than fabricated", async () => {
    const disappearing = cdpHarness(
      { deltas: [], span: 0, longTasks: [], heap: 0 },
      { ScriptDuration: 2 },
      {},
    );
    await disappearing.profiler.start();
    expect((await disappearing.profiler.stop()).cpu?.totalCpuMs).toBeUndefined();

    const appearing = cdpHarness(
      { deltas: [], span: 0, longTasks: [], heap: 0 },
      {},
      { ScriptDuration: 0.25 },
    );
    await appearing.profiler.start();
    expect((await appearing.profiler.stop()).cpu?.totalCpuMs).toBeUndefined();
  });

  test("malformed CDP metric envelopes and entries are ignored fail-closed", async () => {
    const evaluations: string[] = [];
    let metricReads = 0;
    const profiler = createCdpProfiler({
      evaluate: async (expression) => {
        evaluations.push(expression);
        return evaluations.length === 1 ? true : { deltas: [], span: 0, longTasks: [], heap: 0 };
      },
      cdp: {
        send: async <T = unknown>(method: string): Promise<T> => {
          if (method !== "Performance.getMetrics") return uncheckedCast<T>(undefined);
          metricReads++;
          if (metricReads === 1) return uncheckedCast<T>(null);
          return uncheckedCast<T>({
            metrics: [null, "bad", { name: 42, value: 1 }, { name: "ScriptDuration" }],
          });
        },
      },
    });

    await profiler.start();
    const report = await profiler.stop();
    expect(report.cpu?.totalCpuMs).toBeUndefined();
    expect(report.memory).toEqual({ jsHeapMb: 0 });
  });

  test("records deterministic durations and clamps backward clock movement", async () => {
    const { profiler } = cdpHarness({ deltas: [], span: 0, longTasks: [], heap: 0 }, {}, {});
    try {
      setSystemTime(1_000);
      await profiler.start();
      setSystemTime(1_123);
      const forward = await profiler.stop();
      expect(forward.durationMs).toBe(123);

      setSystemTime(2_000);
      await profiler.start();
      setSystemTime(1_999);
      const backward = await profiler.stop();
      expect(backward.durationMs).toBe(0);
    } finally {
      setSystemTime();
    }
  });
});
