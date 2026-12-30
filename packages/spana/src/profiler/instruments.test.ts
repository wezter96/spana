import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import {
  buildXctraceExportArgs,
  buildXctraceRecordArgs,
  type InstrumentsTemplate,
  parseXctraceExportXml,
} from "./instruments.js";

describe("xctrace argv builders", () => {
  test("builds exact record and export argv without shell interpretation", () => {
    expect(
      buildXctraceRecordArgs({
        template: "Time Profiler",
        udid: "device-1",
        attach: "ExampleApp",
        outputPath: "/tmp/out.trace",
        timeLimitMs: 1200.1,
      }),
    ).toEqual([
      "xctrace",
      "record",
      "--template",
      "Time Profiler",
      "--device",
      "device-1",
      "--attach",
      "ExampleApp",
      "--output",
      "/tmp/out.trace",
      "--no-prompt",
      "--time-limit",
      "1201ms",
    ]);
    expect(buildXctraceExportArgs("/tmp/out.trace", "time-profile")).toEqual([
      "xctrace",
      "export",
      "--input",
      "/tmp/out.trace",
      "--xpath",
      '/trace-toc/run[@number="1"]/data/table[@schema="time-profile"]',
    ]);
  });

  test("rejects flag-like arguments, unknown templates, schemas, and invalid time limits", () => {
    expect(() =>
      buildXctraceRecordArgs({
        template: "Time Profiler",
        udid: "-device",
        attach: "app",
        outputPath: "out",
      }),
    ).toThrow("Invalid xctrace device");
    expect(() =>
      buildXctraceRecordArgs({
        template: uncheckedCast<InstrumentsTemplate>("bad"),
        udid: "device",
        attach: "app",
        outputPath: "out",
      }),
    ).toThrow("Unsupported Instruments template");
    expect(() => buildXctraceExportArgs("out", 'bad schema"')).toThrow("Invalid xctrace schema");
    for (const timeLimitMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      expect(() =>
        buildXctraceRecordArgs({
          template: "Time Profiler",
          udid: "device",
          attach: "app",
          outputPath: "out",
          timeLimitMs,
        }),
      ).toThrow("timeLimitMs");
    }
  });
});

describe("parseXctraceExportXml", () => {
  test("aggregates time-profile backtrace leaves and resolves repeated-value refs", () => {
    const xml = `<trace-toc><run><data><table schema="time-profile">
      <frame id="7" name="sharedLeaf" />
      <row><weight>2000000</weight><backtrace><frame ref="7" /></backtrace></row>
      <row><weight>3000000</weight><backtrace><frame ref="7" /></backtrace></row>
      <row><weight>1000000</weight><backtrace><frame name="otherLeaf" /></backtrace></row>
    </table></data></run></trace-toc>`;

    expect(parseXctraceExportXml(xml).cpu).toEqual({
      totalCpuMs: 6,
      topFunctions: [
        { functionName: "sharedLeaf", selfTimeMs: 5, hitCount: 2 },
        { functionName: "otherLeaf", selfTimeMs: 1, hitCount: 1 },
      ],
    });
  });

  test("summarizes animation hitches, frame intervals, and hitch-time ratio", () => {
    const xml = `<trace-toc><run><data>
      <hitch-time-ratio>0.5</hitch-time-ratio>
      <table schema="hitches-summary"><row><duration>33000000</duration></row></table>
      <table schema="coreanimation-lifetime-interval">
        <row><start-time>1000000000</start-time><duration>16666666</duration></row>
        <row><start-time>1016666666</start-time><duration>16666666</duration></row>
      </table>
    </data></run></trace-toc>`;

    expect(parseXctraceExportXml(xml).frames).toMatchObject({
      total: 2,
      janky: 1,
      jankPercent: 50,
      hitchTimeRatio: 0.5,
    });
  });

  test("handles very large frame tables without spread stack overflow", () => {
    const rowCount = 100_000;
    const rows = Array.from(
      { length: rowCount },
      (_, i) =>
        `<row><start-time>${i * 16_666_666}</start-time><duration>16666666</duration></row>`,
    ).join("");
    const xml = `<trace-toc><run><data><table schema="coreanimation-lifetime-interval">${rows}</table></data></run></trace-toc>`;

    const frames = parseXctraceExportXml(xml).frames;
    expect(frames?.total).toBe(rowCount);
    expect(Number.isFinite(frames?.fps)).toBe(true);
  });

  test("ignores malformed negative weights, durations, and hitch ratios", () => {
    const xml = `<trace-toc><run><data>
      <hitch-time-ratio>-1</hitch-time-ratio>
      <table schema="time-profile"><row><weight>-5</weight><backtrace><frame name="leaf" /></backtrace></row></table>
      <table schema="hitches-summary"><row><duration>-10</duration></row><row><duration>16666666</duration></row></table>
    </data></run></trace-toc>`;
    const parsed = parseXctraceExportXml(xml);
    expect(parsed.cpu?.totalCpuMs).toBe(1);
    expect(parsed.frames?.total).toBe(1);
    expect(parsed.frames?.hitchTimeRatio).toBeUndefined();
  });

  test("invalid frame rows do not stretch the span or inflate hitch counts", () => {
    const xml = `<trace-toc><run><data>
      <table schema="hitches-summary"><row><duration>-1</duration></row><row><duration>20000000</duration></row></table>
      <table schema="coreanimation-lifetime-interval">
        <row><start-time>0</start-time><duration>16666666</duration></row>
        <row><start-time>16666666</start-time><duration>16666666</duration></row>
        <row><start-time>1000000000000</start-time><duration>-1</duration></row>
      </table>
    </data></run></trace-toc>`;

    expect(parseXctraceExportXml(xml).frames).toMatchObject({
      total: 2,
      janky: 1,
      jankPercent: 50,
      fps: 60,
    });
  });

  test("warns when neither supported table is present", () => {
    expect(parseXctraceExportXml("<trace-toc />")).toEqual({
      warnings: ["xctrace export held no Time Profiler or hitch rows"],
    });
  });
});
