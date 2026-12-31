import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../testing/rejection-of.js";
import { assertProfileBudget, createProfiler } from "./index.js";
import type { ProfileBudget, ProfileReport } from "./types.js";

const bareReport = (): ProfileReport => ({
  source: "cdp",
  platform: "web",
  startedAtMs: 0,
  durationMs: 7,
});

const fullReport = (): ProfileReport => ({
  ...bareReport(),
  frames: {
    total: 10,
    janky: 1,
    jankPercent: 10,
    fps: 48,
    p50Ms: 10,
    p90Ms: 20,
    p95Ms: 30,
    p99Ms: 40,
  },
  memory: { jsHeapMb: 20, rssMb: 50 },
  cpu: { longTasks: 2, maxLongTaskMs: 30 },
});

function errorMessage(run: () => void): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the budget assertion to throw");
}

describe("createProfiler", () => {
  test("creates the CDP implementation for web profiles", async () => {
    const profiler = createProfiler({ source: "cdp", evaluate: async () => true });
    await profiler.start();
  });

  test("creates the Hermes implementation", async () => {
    const profiler = createProfiler({ source: "hermes" });
    expect(await rejectionOf(profiler.stop())).toBe("Hermes profiler was not started");
  });

  test("creates the Instruments implementation", async () => {
    const profiler = createProfiler({ source: "instruments", udid: "u", attach: "a" });
    expect(await rejectionOf(profiler.stop())).toBe("Instruments profiler was not started");
  });

  test("creates Android gfxinfo and perfetto implementations with their exact modes", async () => {
    const androidProfiler = async (source: "gfxinfo" | "perfetto") => {
      const calls: string[][] = [];
      const profiler = createProfiler({
        source,
        serial: "serial",
        packageName: "com.example.app",
        outputPath: "/tmp/trace",
        exec: async (args) => {
          calls.push([...args]);
          const command = args.join(" ");
          if (command.includes("perfetto --background")) return "123\n";
          if (command.includes("kill -0 123")) throw new Error("process exited");
          return "";
        },
      });
      await profiler.start();
      return { report: await profiler.stop(), calls };
    };

    const gfxinfo = await androidProfiler("gfxinfo");
    expect(gfxinfo.report.source).toBe("gfxinfo");
    expect(gfxinfo.calls.some((args) => args.includes("perfetto"))).toBe(false);

    const perfetto = await androidProfiler("perfetto");
    expect(perfetto.report.source).toBe("perfetto");
    expect(perfetto.calls.some((args) => args.includes("perfetto"))).toBe(true);
    expect(perfetto.report.rawTracePath).toBe("/tmp/trace");
  });
});

describe("assertProfileBudget", () => {
  test("reports every missing budgeted metric by its exact public name", () => {
    const cases: Array<[ProfileBudget, string]> = [
      [{ maxJankPercent: 1 }, "jankPercent was not measured by cdp (maxJankPercent: 1%)"],
      [{ maxP95FrameMs: 1 }, "p95FrameMs was not measured by cdp (maxP95FrameMs: 1 ms)"],
      [{ minFps: 1 }, "fps was not measured by cdp (minFps: 1 fps)"],
      [{ maxJsHeapMb: 1 }, "jsHeapMb was not measured by cdp (maxJsHeapMb: 1 MB)"],
      [{ maxRssMb: 1 }, "rssMb was not measured by cdp (maxRssMb: 1 MB)"],
      [{ maxLongTasks: 1 }, "longTasks was not measured by cdp (maxLongTasks: 1)"],
      [{ maxLongTaskMs: 1 }, "maxLongTaskMs was not measured by cdp (maxLongTaskMs: 1 ms)"],
    ];
    for (const [budget, message] of cases) {
      expect(() => assertProfileBudget(bareReport(), budget)).toThrow(message);
    }
  });

  test("boundary equality passes and non-finite actual metrics fail closed", () => {
    expect(() =>
      assertProfileBudget(fullReport(), {
        maxJankPercent: 10,
        maxP95FrameMs: 30,
        minFps: 48,
        maxJsHeapMb: 20,
        maxRssMb: 50,
        maxLongTasks: 2,
        maxLongTaskMs: 30,
      }),
    ).not.toThrow();

    const nanFps = fullReport();
    nanFps.frames = {
      total: 10,
      janky: 1,
      jankPercent: 10,
      fps: Number.NaN,
      p50Ms: 10,
      p90Ms: 20,
      p95Ms: 30,
      p99Ms: 40,
    };
    expect(errorMessage(() => assertProfileBudget(nanFps, { minFps: 1 }))).toContain(
      "fps was not measured by cdp (minFps: 1 fps)",
    );
  });

  test("rejects non-finite budget limits before comparing metrics", () => {
    expect(
      errorMessage(() => assertProfileBudget(fullReport(), { maxJankPercent: Number.NaN })),
    ).toBe("maxJankPercent must be a finite number");
    expect(
      errorMessage(() => assertProfileBudget(fullReport(), { minFps: Number.POSITIVE_INFINITY })),
    ).toBe("minFps must be a finite number");
  });

  test("formats the complete breach list and warnings exactly", () => {
    const report = { ...bareReport(), warnings: ["first warning", "second warning"] };
    expect(
      errorMessage(() => assertProfileBudget(report, { maxJankPercent: 1, maxP95FrameMs: 2 })),
    ).toBe(
      "Profile (cdp on web, 7 ms) broke 2 of 2 budgets:\n" +
        "  - jankPercent was not measured by cdp (maxJankPercent: 1%)\n" +
        "  - p95FrameMs was not measured by cdp (maxP95FrameMs: 2 ms)\n" +
        "  warnings: first warning; second warning",
    );
  });

  test("omits the warnings section exactly when the report has none", () => {
    expect(errorMessage(() => assertProfileBudget(bareReport(), { maxJankPercent: 1 }))).toBe(
      "Profile (cdp on web, 7 ms) broke 1 of 1 budgets:\n" +
        "  - jankPercent was not measured by cdp (maxJankPercent: 1%)",
    );
  });
});
