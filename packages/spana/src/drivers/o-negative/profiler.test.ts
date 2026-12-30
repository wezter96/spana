import { describe, expect, test } from "bun:test";
import type { ONegativeEyeSeen, ONegativeEyeShot } from "./client.js";
import { buildONegativeProfileReport } from "./profiler.js";

function shot(
  frame: number,
  totalMs: number,
  overrides: Partial<ONegativeEyeShot> = {},
): ONegativeEyeShot {
  const millisecond = 1_000_000;
  return {
    n: frame,
    frame,
    at: frame * 16,
    kind: "frame",
    message: millisecond,
    draw: millisecond,
    layout: millisecond,
    paint: millisecond,
    hand: millisecond,
    rest: millisecond,
    all: totalMs * millisecond,
    messages: 1,
    draws: 1,
    steps: 1,
    views: 1,
    texts: 1,
    measured: 1,
    hits: 1,
    misses: 0,
    images: 0,
    uploads: 0,
    upload_bytes: 0,
    new: 0,
    gone: 0,
    changed: 0,
    moved: 0,
    what: [`frame ${frame}`],
    why: [],
    ...overrides,
  };
}

function seen(
  shots: ONegativeEyeShot[],
  overrides: Partial<ONegativeEyeSeen> = {},
): ONegativeEyeSeen {
  return {
    ok: true,
    now: 0,
    frame: shots.length,
    since: 0,
    more: false,
    shots,
    heard: [],
    held: {
      pictures: shots.length,
      bytes: 50 * 1024 * 1024,
      limit: 100 * 1024 * 1024,
    },
    model: "",
    ...overrides,
  };
}

describe("buildONegativeProfileReport", () => {
  test("computes exact frame, phase, hotspot, memory, and slowest-frame metrics", () => {
    const report = buildONegativeProfileReport(
      seen([shot(1, 30), shot(2, 10)]),
      "web-test",
      1000,
      250,
    );

    expect(report).toMatchObject({
      source: "o-negative",
      platform: "web-test",
      startedAtMs: 1000,
      durationMs: 250,
      frames: {
        total: 2,
        janky: 1,
        jankPercent: 50,
        fps: 50,
        p50Ms: 10,
        p90Ms: 30,
        p95Ms: 30,
        p99Ms: 30,
      },
      memory: { rssMb: 50, peakMb: 100 },
      cpu: { totalCpuMs: 40, longTasks: 1, maxLongTaskMs: 30 },
      phaseAverages: {
        messageMs: 1,
        drawMs: 1,
        layoutMs: 1,
        paintMs: 1,
        handMs: 1,
        restMs: 1,
        totalMs: 20,
      },
    });
    expect(report.cpu?.topFunctions).toHaveLength(5);
    expect(report.slowestFrames?.[0]).toMatchObject({ frame: 1, totalMs: 30 });
    expect(report.slowestFrames?.[1]).toMatchObject({ frame: 2, totalMs: 10 });
    expect(report.warnings).toBeUndefined();
  });

  test("marks truncation and preserves a non-empty model trace", () => {
    const report = buildONegativeProfileReport(
      seen([shot(1, 10)], { more: true, model: "model trace" }),
      "web",
      0,
      1,
    );
    expect(report.warnings).toEqual([
      "O-negative picture buffer truncated; narrow the capture window.",
    ]);
    expect(report.modelTrace).toBe("model trace");
  });

  test("omits invalid negative frames instead of letting them distort metrics", () => {
    const report = buildONegativeProfileReport(
      seen([shot(1, 10), shot(2, -5), shot(3, 20, { draw: -1 })]),
      "web",
      0,
      1,
    );

    expect(report.frames).toMatchObject({ total: 1, fps: 100, p50Ms: 10 });
    expect(report.cpu).toMatchObject({ totalCpuMs: 10, longTasks: 0, maxLongTaskMs: 10 });
    expect(report.slowestFrames?.map((frame) => frame.frame)).toEqual([1]);
    expect(report.warnings?.join("\n")).toContain("invalid frame");
  });

  test("omits negative memory measurements and empty cpu measurements", () => {
    const report = buildONegativeProfileReport(
      seen([], {
        held: { pictures: 0, bytes: -1024 * 1024, limit: -2048 * 1024 },
      }),
      "web",
      0,
      1,
    );

    expect(report.frames).toBeUndefined();
    expect(report.cpu).toBeUndefined();
    expect(report.memory).toBeUndefined();
    expect(report.warnings?.join("\n")).toContain("memory");
  });

  test("frame capture order does not change rounded phase averages", () => {
    const draws = [1_004_000, 1_004_000, 1_007_000];
    const forward = seen(draws.map((draw, index) => shot(index + 1, 10, { draw })));
    const backward = seen(draws.toReversed().map((draw, index) => shot(index + 1, 10, { draw })));

    expect(buildONegativeProfileReport(forward, "web", 0, 1).phaseAverages?.drawMs).toBe(
      buildONegativeProfileReport(backward, "web", 0, 1).phaseAverages?.drawMs,
    );
  });

  test("keeps extreme finite frame averages finite", () => {
    const huge = Number.MAX_VALUE / 1.5;
    const report = buildONegativeProfileReport(
      seen([shot(1, huge / 1_000_000), shot(2, huge / 1_000_000)]),
      "web",
      0,
      1,
    );

    expect(Number.isFinite(report.phaseAverages?.totalMs)).toBe(true);
    expect(report.phaseAverages?.totalMs).toBeGreaterThan(0);
  });
});
