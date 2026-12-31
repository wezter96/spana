import { describe, expect, jest, test } from "bun:test";
import * as fc from "fast-check";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  buildXctraceExportArgs,
  buildXctraceRecordArgs,
  parseXctraceExportXml,
} from "./instruments.js";
import {
  createAndroidProfiler,
  parseAndroidGfxInfoFramestats,
  parseAndroidMemInfo,
  summarizeFrames,
} from "./perfetto.js";

// Device output is untrusted text: the parsers must never throw or hang on any of it.
const deviceText = fc.oneof(
  fc.string(),
  fc
    .array(
      fc.constantFrom(
        "---PROFILEDATA---\n",
        "Flags,IntendedVsync,FrameCompleted,\n",
        "0,100,200,\n",
        "1,5,,\n",
        "TOTAL PSS: 12 ",
        "TOTAL RSS:",
        "Total frames rendered: 3\n",
        "<row>",
        "</row>",
        '<schema name="time-profile">',
        '<weight id="1">',
        '<backtrace ref="9"/>',
        "<frame name='x'/>",
        "</backtrace>",
        "<hitch-time-ratio>",
        "<!-- x -->",
        "&amp;",
      ),
    )
    .map((parts) => parts.join("")),
);

describe("profiler parser laws", () => {
  test("never throw on arbitrary device output", () => {
    fc.assert(
      fc.property(deviceText, (text) => {
        parseAndroidGfxInfoFramestats(text);
        parseAndroidMemInfo(text);
        parseXctraceExportXml(text);
      }),
    );
  });

  test("framestats: every valid unflagged row is one frame, janky ones are > 16.67 ms", () => {
    const frame = fc.record({
      flags: fc.constantFrom(0, 0, 0, 1),
      start: fc.integer({ min: 1, max: 1e12 }),
      durationUs: fc.integer({ min: 0, max: 200_000 }),
    });
    fc.assert(
      fc.property(fc.array(frame, { maxLength: 60 }), (frames) => {
        const rows = frames.map((f) => `${f.flags},${f.start},${f.start + f.durationUs * 1000},`);
        const out = `---PROFILEDATA---\nFlags,IntendedVsync,FrameCompleted,\n${rows.join("\n")}\n---PROFILEDATA---`;
        const valid = frames.filter((f) => f.flags === 0 && f.durationUs > 0);
        const metrics = parseAndroidGfxInfoFramestats(out);
        // No valid row: undefined, so 0 frames.
        expect(metrics?.total ?? 0).toBe(valid.length);
        expect(metrics?.janky ?? 0).toBe(
          valid.filter((f) => f.durationUs / 1000 > 1000 / 60).length,
        );
        expect(metrics?.p50Ms ?? 0).toBeLessThanOrEqual(metrics?.p99Ms ?? 0);
      }),
    );
  });
});

describe("Android frame and memory parser boundaries", () => {
  test("summarizeFrames uses nearest-rank percentiles, strict jank, and positive spans", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1000 }), { maxLength: 40 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 1, max: 100 }),
        (input, spanMs, jankMs) => {
          const sorted = input.toSorted((a, b) => a - b);
          const metrics = summarizeFrames(input, spanMs, jankMs);
          const percentile = (p: number) =>
            sorted.length === 0 ? 0 : (sorted[Math.ceil((p / 100) * sorted.length) - 1] ?? 0);
          const janky = input.filter((d) => d > jankMs).length;
          expect(metrics.total).toBe(input.length);
          expect(metrics.janky).toBe(janky);
          expect(metrics.jankPercent).toBe(
            input.length === 0 ? 0 : Math.round((janky / input.length) * 10_000) / 100,
          );
          expect(metrics.fps).toBe(
            spanMs > 0 ? Math.round((input.length * 100_000) / spanMs) / 100 : 0,
          );
          expect(metrics.p50Ms).toBe(percentile(50));
          expect(metrics.p90Ms).toBe(percentile(90));
          expect(metrics.p95Ms).toBe(percentile(95));
          expect(metrics.p99Ms).toBe(percentile(99));
        },
      ),
    );
    expect(summarizeFrames([1000 / 60], 100).janky).toBe(0);
    expect(summarizeFrames([1000 / 60 + 0.001], 100).janky).toBe(1);
    expect(summarizeFrames([], -1)).toEqual({
      total: 0,
      janky: 0,
      jankPercent: 0,
      fps: 0,
      p50Ms: 0,
      p90Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
    });
  });

  test("framestats rejects boundary-invalid rows without discarding valid rows", () => {
    const row = (flags: string, start: string, end: string) => `${flags},${start},${end},`;
    const doc = (rows: readonly string[]) =>
      `---PROFILEDATA---\nFlags,IntendedVsync,FrameCompleted,\n${rows.join("\n")}\n---PROFILEDATA---`;
    const oneValid = row("0", "1000000", "2000000");
    for (const invalid of [
      row("0", "0", "1000000"),
      row("0", "1000000", "1000000"),
      row("0", "9000000000000000000", "9000000000000000001"),
      row("0", "1000000", "9000000000000000000"),
      row("0", "1000000", "Infinity"),
      row("0", "NaN", "2000000"),
      row("1", "1000000", "2000000"),
      row("", "1000000", "2000000"),
    ]) {
      expect(parseAndroidGfxInfoFramestats(doc([invalid, oneValid]))?.total).toBe(1);
    }
    for (const header of [
      "IntendedVsync,FrameCompleted,",
      "Flags,FrameCompleted,",
      "Flags,IntendedVsync,",
    ]) {
      const output = `---PROFILEDATA---\n${header}\n${oneValid}\n---PROFILEDATA---`;
      expect(parseAndroidGfxInfoFramestats(output)).toBeUndefined();
    }
  });
  test("gfx summary accepts flexible whitespace and decimal percentiles exactly", () => {
    expect(
      parseAndroidGfxInfoFramestats(`Total frames rendered:  3
Janky frames:  1
50th percentile:  10.25ms
90th percentile:  20.5ms
95th percentile:  30.75ms
99th percentile:  40.125ms`),
    ).toEqual({
      total: 3,
      janky: 1,
      jankPercent: 33.33,
      fps: 0,
      p50Ms: 10.25,
      p90Ms: 20.5,
      p95Ms: 30.75,
      p99Ms: 40.125,
    });
    expect(parseAndroidGfxInfoFramestats("Total frames rendered: 0")?.jankPercent).toBe(0);
    expect(
      parseAndroidGfxInfoFramestats("Total frames rendered: 1\n50th percentile: 10..25ms")?.p50Ms,
    ).toBe(0);
  });
  test("meminfo prefers RSS, then PSS, then legacy TOTAL and keeps zero measurements", () => {
    expect(parseAndroidMemInfo("TOTAL RSS: 0\nTOTAL PSS: 2048")).toEqual({ rssMb: 0 });
    expect(parseAndroidMemInfo("TOTAL PSS: 0\nTOTAL: 2048")).toEqual({ rssMb: 0 });
    expect(parseAndroidMemInfo("x\n   TOTAL   1024 more")).toEqual({ rssMb: 1 });
    expect(parseAndroidMemInfo("TOTAL RSS: x\nTOTAL PSS: 1024")).toEqual({ rssMb: 1 });
    expect(parseAndroidMemInfo("NOTTOTAL 2048")).toBeUndefined();
  });
});
describe("xctrace XML parser adversarial cases", () => {
  test("missing or malformed weights fall back to one millisecond and unknown leaves", () => {
    for (const weight of ["", "not-a-number", "Infinity", "-1000000"]) {
      const xml = `<x><schema name="time-profile"/><row><weight>${weight}</weight><backtrace/></row></x>`;
      expect(parseXctraceExportXml(xml).cpu).toEqual({
        totalCpuMs: 1,
        topFunctions: [{ functionName: "(unknown)", selfTimeMs: 1, hitCount: 1 }],
      });
    }
    const zero = `<x><schema name="time-profile"/><row><weight>0</weight><backtrace/></row></x>`;
    expect(parseXctraceExportXml(zero).cpu).toEqual({
      totalCpuMs: 0,
      topFunctions: [{ functionName: "(unknown)", selfTimeMs: 0, hitCount: 1 }],
    });
  });
  test("time-sample rows are CPU samples and forward refs stay inert", () => {
    const xml = `<x><schema name="time-sample"/><row><weight ref="later"/><backtrace ref="missing"/></row><weight id="later">2000000</weight></x>`;
    expect(parseXctraceExportXml(xml).cpu).toEqual({
      totalCpuMs: 1,
      topFunctions: [{ functionName: "(unknown)", selfTimeMs: 1, hitCount: 1 }],
    });
  });
  test("frame schemas drive span and hitch counts while hitch-only rows fallback to durations", () => {
    const frames = [
      "<row><start-time>0</start-time><duration>5000000</duration></row>",
      "<row><start-time>10000000</start-time><duration>20000000</duration></row>",
      "<row><start-time>20000000</start-time><duration>5000000</duration></row>",
      "<row><start-time>1000000000</start-time><duration>0</duration></row>",
    ].join("");
    const xml = `<x><schema name="coreanimation-lifetime-interval"/>${frames}<hitch-time-ratio>2.5</hitch-time-ratio></x>`;
    expect(parseXctraceExportXml(xml).frames).toMatchObject({
      total: 3,
      janky: 0,
      fps: 100,
      p50Ms: 5,
      p99Ms: 20,
      hitchTimeRatio: 2.5,
    });
    const hitchesOnly = `<x><schema name="hitches-summary"/><row><duration>-20000000</duration></row><row><duration>0</duration></row><row><duration>20000000</duration></row></x>`;
    expect(parseXctraceExportXml(hitchesOnly).frames).toMatchObject({
      total: 1,
      janky: 1,
      jankPercent: 100,
      p50Ms: 20,
    });
  });
  test("malformed ratios are ignored and unmatched row/schema text only warns", () => {
    const hitches = `<x><schema name="hitches-summary"/><row><duration>20000000</duration></row><hitch-time-ratio>bad</hitch-time-ratio></x>`;
    expect(parseXctraceExportXml(hitches).frames?.hitchTimeRatio).toBeUndefined();
    const dotted = `<x><schema name="hitches-summary"/><row><duration>20000000</duration></row><hitch-time-ratio>2..5</hitch-time-ratio></x>`;
    expect(parseXctraceExportXml(dotted).frames?.hitchTimeRatio).toBeUndefined();
    expect(parseXctraceExportXml("<row><weight>1</weight></row>").warnings).toHaveLength(1);
    expect(parseXctraceExportXml("<x><schema name='time-profile'></x>").warnings).toHaveLength(1);
  });
  test("xctrace argv validation covers every unsafe value and ceil time limits", () => {
    expect(
      buildXctraceRecordArgs({
        template: "Time Profiler",
        udid: "u",
        attach: "a",
        outputPath: "o",
        timeLimitMs: 1.2,
      }).at(-1),
    ).toBe("2ms");
    for (const timeLimitMs of [0, -1, Number.NaN, Infinity]) {
      expect(() =>
        buildXctraceRecordArgs({
          template: "Time Profiler",
          udid: "u",
          attach: "a",
          outputPath: "o",
          timeLimitMs,
        }),
      ).toThrow("Invalid xctrace time limit");
    }
    for (const field of ["udid", "attach", "outputPath"] as const) {
      for (const value of ["", "-x"]) {
        expect(() =>
          buildXctraceRecordArgs({
            template: "Time Profiler",
            udid: "u",
            attach: "a",
            outputPath: "o",
            [field]: value,
          }),
        ).toThrow("Invalid xctrace");
      }
    }
  });
});
describe("parser survivor boundaries", () => {
  test("framestats accepts IntendedVsync in column zero", () => {
    const output = [
      "---PROFILEDATA---",
      "IntendedVsync,Flags,FrameCompleted,",
      "1000000,0,2000000,",
      "---PROFILEDATA---",
    ].join("\n");
    expect(parseAndroidGfxInfoFramestats(output)?.total).toBe(1);
  });
  test("table schema attributes select rows and whitespace-only weight text is trimmed", () => {
    const xml = `<x><table schema="time-profile"><row><weight> 1000000\n</weight><backtrace><frame name="leaf"/></backtrace></row></table></x>`;
    expect(parseXctraceExportXml(xml).cpu).toEqual({
      totalCpuMs: 1,
      topFunctions: [{ functionName: "leaf", selfTimeMs: 1, hitCount: 1 }],
    });
  });

  test("one frame has no honest span, an empty leaf is unknown, and zero hitch ratio is kept", () => {
    const xml = `<x><schema name="hitches-lifetime-interval"/><row><start-time>0</start-time><duration>20000000</duration></row><hitch-time-ratio>0</hitch-time-ratio></x>`;
    expect(parseXctraceExportXml(xml).frames).toMatchObject({ fps: 0, hitchTimeRatio: 0 });
    const emptyLeaf = `<x><schema name="time-profile"/><row><weight>1000000</weight><backtrace><frame name=""/></backtrace></row></x>`;
    expect(parseXctraceExportXml(emptyLeaf).cpu?.topFunctions?.[0]?.functionName).toBe("(unknown)");
  });

  test("CPU hotspots sort by self time and keep only the top ten", () => {
    const rows = Array.from({ length: 11 }, (_, i) => {
      const weight = (11 - i) * 1_000_000;
      return `<row><weight>${weight}</weight><backtrace><frame name="f${i}"/></backtrace></row>`;
    }).join("");
    const cpu = parseXctraceExportXml(`<x><schema name="time-profile"/>${rows}</x>`).cpu;
    expect(cpu?.topFunctions?.map((f) => f.functionName)).toEqual(
      Array.from({ length: 10 }, (_, i) => `f${i}`),
    );
    expect(cpu?.topFunctions).toHaveLength(10);
  });

  test("package and schema anchors reject valid suffixes after hostile prefixes", () => {
    expect(() => createAndroidProfiler({ serial: "x", packageName: ";com.app" })).toThrow(
      "Invalid Android package name",
    );
    expect(() => buildXctraceExportArgs("/tmp/a.trace", "!time-profile")).toThrow(
      "Invalid xctrace schema",
    );
  });
});

describe("profiler parser corruption boundaries", () => {
  test("summarizeFrames drops corrupt durations and keeps huge finite values finite", () => {
    expect(summarizeFrames([10, Number.NaN, Infinity, -1, 20], 100)).toEqual({
      total: 2,
      janky: 1,
      jankPercent: 50,
      fps: 20,
      p50Ms: 10,
      p90Ms: 20,
      p95Ms: 20,
      p99Ms: 20,
    });
    const huge = summarizeFrames([Number.MAX_VALUE], 1);
    expect(huge.p50Ms).toBe(Number.MAX_VALUE);
    expect(Number.isFinite(huge.p99Ms)).toBe(true);
  });

  test("meminfo rejects overflowing totals and accepts compact whitespace", () => {
    expect(parseAndroidMemInfo(`TOTAL RSS: ${"9".repeat(400)}`)).toBeUndefined();
    expect(parseAndroidMemInfo("TOTAL RSS:2048")).toEqual({ rssMb: 2 });
    expect(parseAndroidMemInfo("TOTAL PSS:1536")).toEqual({ rssMb: 1.5 });
  });

  test("gfx summaries accept compact numeric lines", () => {
    expect(
      parseAndroidGfxInfoFramestats(
        "Total frames rendered:2\nJanky frames:1\n50th percentile:10ms",
      ),
    ).toMatchObject({ total: 2, janky: 1, jankPercent: 50, p50Ms: 10 });
  });

  test("multiple framestats sections and first-position columns are parsed independently", () => {
    const output = [
      "noise",
      "---PROFILEDATA---",
      "FrameCompleted,Flags,IntendedVsync,",
      "2000000,0,1000000,",
      "---PROFILEDATA---",
      "between",
      "---PROFILEDATA---",
      "Flags,IntendedVsync,FrameCompleted,\r",
      "0,3000000,5000000,\r",
      "---PROFILEDATA---",
    ].join("\n");
    expect(parseAndroidGfxInfoFramestats(output)).toMatchObject({
      total: 2,
      fps: 500,
      p50Ms: 1,
      p99Ms: 2,
    });
  });

  test("backtrace aliases and referenced backtraces keep their first leaf", () => {
    const row = (tag: string, weightMs: number, body: string) =>
      `<row><weight>${weightMs * 1_000_000}</weight><${tag}>${body}</${tag}></row>`;
    const xml = `<x><schema name="time-profile"/>
      <backtrace id="9"><frame name="referenced"/><frame name="outer"/></backtrace>
      ${row("tagged-backtrace", 3, '<frame name="tagged"/><frame name="tagged-outer"/>')}
      ${row("kperf-bt", 2, '<frame name="kperf"/><frame name="kperf-outer"/>')}
      <row><weight>1000000</weight><backtrace ref="9"/></row>
    </x>`;
    expect(parseXctraceExportXml(xml).cpu).toEqual({
      totalCpuMs: 6,
      topFunctions: [
        { functionName: "tagged", selfTimeMs: 3, hitCount: 1 },
        { functionName: "kperf", selfTimeMs: 2, hitCount: 1 },
        { functionName: "referenced", selfTimeMs: 1, hitCount: 1 },
      ],
    });
  });

  test("rows without backtraces use an unknown leaf rather than crashing", () => {
    const xml = '<x><schema name="time-profile"/><row><weight>1000000</weight></row></x>';
    expect(parseXctraceExportXml(xml).cpu?.topFunctions).toEqual([
      { functionName: "(unknown)", selfTimeMs: 1, hitCount: 1 },
    ]);
  });

  test("hitch events cannot exceed the frame count and corrupt-only rows omit frame metrics", () => {
    const frames = [
      "<row><start-time>0</start-time><duration>10000000</duration></row>",
      "<row><start-time>10000000</start-time><duration>10000000</duration></row>",
      "<row><duration>10000000</duration></row>",
    ].join("");
    const hitches = [
      "<row><duration>10000000</duration></row>",
      "<row><duration>10000000</duration></row>",
      "<row><duration>10000000</duration></row>",
      "<row><duration>10000000</duration></row>",
    ].join("");
    const xml = `<x><schema name="hitches-lifetime-interval"/>${frames}<schema name="hitches-summary"/>${hitches}</x>`;
    expect(parseXctraceExportXml(xml).frames).toMatchObject({
      total: 2,
      janky: 2,
      jankPercent: 100,
      fps: 100,
    });
    const corruptOnly = `<x><schema name="hitches-lifetime-interval"/><row><start-time>bad</start-time><duration>-1</duration></row><schema name="hitches-summary"/><row><duration>0</duration></row></x>`;
    expect(parseXctraceExportXml(corruptOnly).frames).toBeUndefined();
  });

  test("invalid frame timestamps neither stretch span nor count as frame measurements", () => {
    const frames = [
      "<row><start-time>0</start-time><duration>10000000</duration></row>",
      "<row><start-time>20000000</start-time><duration>10000000</duration></row>",
      "<row><duration>10000000</duration></row>",
      "<row><start-time>Infinity</start-time><duration>10000000</duration></row>",
      "<row><start-time>bad</start-time><duration>10000000</duration></row>",
    ].join("");
    const xml = `<x><schema name="hitches-lifetime-interval"/>${frames}<schema name="hitches-summary"/><row><duration>0</duration></row><row><duration>30000000</duration></row></x>`;
    expect(parseXctraceExportXml(xml).frames).toMatchObject({
      total: 2,
      janky: 1,
      jankPercent: 50,
      fps: 66.67,
    });
  });

  test("hitch ratio attributes are accepted and supported tables suppress warnings", () => {
    const hitches =
      '<x><schema name="hitches-summary"/><row><duration>20000000</duration></row><hitch-time-ratio units="percent">0.25</hitch-time-ratio></x>';
    const parsedHitches = parseXctraceExportXml(hitches);
    expect(parsedHitches.frames?.hitchTimeRatio).toBe(0.25);
    expect(parsedHitches.warnings).toBeUndefined();
    const cpuOnly = '<x><schema name="time-profile"/><row><weight>1000000</weight></row></x>';
    expect(parseXctraceExportXml(cpuOnly).warnings).toBeUndefined();
  });

  test("rows in unknown schemas stay inert before and after a supported table", () => {
    const xml = `<x><schema name="unknown"/><row><weight>9000000</weight></row><schema name="time-profile"/><row><weight>1000000</weight><backtrace><frame name="leaf"/></backtrace></row><schema name="unknown"/><row><weight>9000000</weight></row></x>`;
    expect(parseXctraceExportXml(xml).cpu).toEqual({
      totalCpuMs: 1,
      topFunctions: [{ functionName: "leaf", selfTimeMs: 1, hitCount: 1 }],
    });
  });
});

describe("Android profiler error-path contracts", () => {
  test("stop before start rejects without touching adb", async () => {
    const seen: string[] = [];
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      exec: async (args) => {
        seen.push(args.join(" "));
        return "";
      },
    });
    expect(await rejectionOf(profiler.stop())).toBe("Android profiler was not started");
    expect(seen).toEqual([]);
  });

  test("a second start rejects instead of resetting frames and leaking perfetto", async () => {
    const seen: string[] = [];
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      perfetto: true,
      exec: async (args) => {
        const cmd = args.join(" ");
        seen.push(cmd);
        if (cmd.includes("perfetto --background")) return "123";
        if (cmd.includes("kill -0")) throw new Error("process is gone");
        return "Total frames rendered: 1";
      },
    });
    await profiler.start();
    expect(await rejectionOf(profiler.start())).toBe("Android profiler is already running");
    expect(seen.filter((cmd) => cmd.includes("gfxinfo com.app reset"))).toHaveLength(1);
    expect(seen.filter((cmd) => cmd.includes("perfetto --background"))).toHaveLength(1);
    await profiler.stop();
  });

  test("device cleanup failure does not discard a pulled Perfetto trace", async () => {
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      perfetto: true,
      outputPath: "/tmp/local.perfetto-trace",
      exec: async (args) => {
        const cmd = args.join(" ");
        if (cmd.includes("perfetto --background")) return "123";
        if (cmd.endsWith("framestats")) return "Total frames rendered: 1";
        if (cmd.includes("kill -0")) throw new Error("process is gone");
        if (cmd.includes(" pull ")) return "";
        if (cmd.includes("shell rm -f")) throw new Error("device cleanup denied");
        return "";
      },
    });
    await profiler.start();
    const report = await profiler.stop();
    expect(report.rawTracePath).toBe("/tmp/local.perfetto-trace");
    expect(report.warnings).toEqual([
      "could not remove the device Perfetto trace: Error: device cleanup denied",
      "gfxinfo framestats were unavailable; fps comes from the summary and is 0",
    ]);
  });

  const execFor = (framestats: string, meminfo = "") => {
    return async (args: readonly string[]) => {
      const cmd = args.join(" ");
      if (cmd.endsWith("framestats")) return framestats;
      if (cmd.includes("meminfo")) return meminfo;
      return "";
    };
  };

  test("an already-expired Perfetto recorder does not wedge the profiler", async () => {
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      perfetto: true,
      outputPath: "/tmp/expired.perfetto-trace",
      exec: async (args) => {
        const cmd = args.join(" ");
        if (cmd.includes("perfetto --background")) return "123";
        if (cmd.endsWith("framestats")) return "Total frames rendered: 1";
        if (cmd.includes("kill -TERM") || cmd.includes("kill -0")) {
          throw new Error("No such process");
        }
        return "";
      },
    });
    await profiler.start();
    const report = await profiler.stop();
    expect(report.rawTracePath).toBe("/tmp/expired.perfetto-trace");
    await profiler.start();
    await profiler.stop();
  });

  test("a recorder still alive after the stop wait is not pulled or deleted", async () => {
    jest.useFakeTimers();
    try {
      const seen: string[] = [];
      const profiler = createAndroidProfiler({
        serial: "s",
        packageName: "com.app",
        perfetto: true,
        outputPath: "/tmp/live.perfetto-trace",
        exec: async (args) => {
          const cmd = args.join(" ");
          seen.push(cmd);
          if (cmd.includes("perfetto --background")) return "123";
          if (cmd.endsWith("framestats")) return "Total frames rendered: 1";
          if (cmd.includes("kill -0")) return "";
          return "";
        },
      });
      await profiler.start();
      const stopping = profiler.stop();
      for (let elapsed = 0; elapsed < 5_000; elapsed += 100) {
        for (let tick = 0; tick < 20; tick++) await Promise.resolve();
        jest.advanceTimersByTime(100);
      }
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      const report = await stopping;
      expect(report.rawTracePath).toBeUndefined();
      expect(report.warnings).toEqual([
        "perfetto did not exit within 5s; leaving the incomplete trace on the device",
        "gfxinfo framestats were unavailable; fps comes from the summary and is 0",
      ]);
      expect(seen.some((cmd) => cmd.includes(" pull "))).toBe(false);
      expect(seen.some((cmd) => cmd.includes("shell rm -f"))).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a recorder exiting during the final stop wait is still collected", async () => {
    jest.useFakeTimers();
    try {
      let livenessChecks = 0;
      const profiler = createAndroidProfiler({
        serial: "s",
        packageName: "com.app",
        perfetto: true,
        outputPath: "/tmp/final-exit.perfetto-trace",
        exec: async (args) => {
          const cmd = args.join(" ");
          if (cmd.includes("perfetto --background")) return "123";
          if (cmd.endsWith("framestats")) return "Total frames rendered: 1";
          if (cmd.includes("kill -0")) {
            livenessChecks++;
            if (livenessChecks <= 50) return "";
            throw new Error("process is gone");
          }
          return "";
        },
      });
      await profiler.start();
      const stopping = profiler.stop();
      for (let elapsed = 0; elapsed < 5_000; elapsed += 100) {
        for (let tick = 0; tick < 20; tick++) await Promise.resolve();
        jest.advanceTimersByTime(100);
      }
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      const report = await stopping;
      expect(report.rawTracePath).toBe("/tmp/final-exit.perfetto-trace");
    } finally {
      jest.useRealTimers();
    }
  });

  test("missing frames and missing memory become warnings or omissions, never throw", async () => {
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      exec: execFor("nothing"),
    });
    await profiler.start();
    const report = await profiler.stop();
    expect(report.frames).toBeUndefined();
    expect(report.memory).toBeUndefined();
    expect(report.warnings).toEqual(["gfxinfo reported no frames (is the app in the foreground?)"]);
  });
  test("summary-only frames carry the no-fps warning", async () => {
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      exec: execFor("Total frames rendered: 2\nJanky frames: 1", "TOTAL PSS: 1024"),
    });
    await profiler.start();
    const report = await profiler.stop();
    expect(report.frames?.fps).toBe(0);
    expect(report.memory).toEqual({ rssMb: 1 });
    expect(report.warnings).toEqual([
      "gfxinfo framestats were unavailable; fps comes from the summary and is 0",
    ]);
  });
  test("a zero-frame summary does not earn the summary-fps warning", async () => {
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      exec: execFor("Total frames rendered: 0"),
    });
    await profiler.start();
    expect((await profiler.stop()).warnings).toBeUndefined();
  });

  test("a perfetto process without a pid is warned about and not stopped", async () => {
    const seen: string[] = [];
    const exec = async (args: readonly string[]) => {
      const cmd = args.join(" ");
      seen.push(cmd);
      if (cmd.includes("perfetto --background")) return "pid 12x";
      if (cmd.endsWith("framestats")) return "Total frames rendered: 1";
      return "";
    };
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      perfetto: true,
      exec,
    });
    await profiler.start();
    const report = await profiler.stop();
    expect(report.warnings?.join("\n")).toContain("perfetto did not report a pid");
    expect(seen.filter((cmd) => cmd.includes("kill -TERM"))).toEqual([]);
  });
});
