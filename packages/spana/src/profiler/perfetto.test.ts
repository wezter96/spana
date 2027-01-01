import { describe, expect, test } from "bun:test";
import { parseAndroidGfxInfoFramestats, parseAndroidMemInfo, summarizeFrames } from "./perfetto.js";

describe("summarizeFrames", () => {
  test("computes exact nearest-rank percentiles, jank boundary, and fps", () => {
    expect(summarizeFrames([40, 10, 20, 30], 1000, 16.7)).toEqual({
      total: 4,
      janky: 3,
      jankPercent: 75,
      fps: 4,
      p50Ms: 20,
      p90Ms: 40,
      p95Ms: 40,
      p99Ms: 40,
    });
    expect(summarizeFrames([16.7], 16.7, 16.7).janky).toBe(0);
    expect(summarizeFrames([], 0)).toEqual({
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
});

describe("parseAndroidGfxInfoFramestats", () => {
  test("parses framestats rows by header name across moved Android columns", () => {
    const output = [
      "noise",
      "---PROFILEDATA---",
      "FrameTimelineVsyncId,Flags,IntendedVsync,FrameCompleted",
      "1,0,1000000000,1010000000",
      "2,0,1010000000,1040000000",
      "3,1,1040000000,1990000000",
      "4,0,9223372036854775807,9223372036854775808",
      "---PROFILEDATA---",
      "tail",
    ].join("\n");

    expect(parseAndroidGfxInfoFramestats(output)).toEqual({
      total: 2,
      janky: 1,
      jankPercent: 50,
      fps: 50,
      p50Ms: 10,
      p90Ms: 30,
      p95Ms: 30,
      p99Ms: 30,
    });
  });

  test("ignores valid-looking rows outside PROFILEDATA sections", () => {
    const output = [
      "Flags,IntendedVsync,FrameCompleted",
      "0,1000000000,1010000000",
      "---PROFILEDATA---",
      "Flags,IntendedVsync,FrameCompleted",
      "0,2000000000,2020000000",
      "---PROFILEDATA---",
    ].join("\n");
    expect(parseAndroidGfxInfoFramestats(output)).toMatchObject({ total: 1, p50Ms: 20 });
  });

  test("skips sections missing any required framestats column", () => {
    const section = (header: string, row: string) =>
      ["---PROFILEDATA---", header, row, "---PROFILEDATA---"].join("\n");
    const output = [
      section("IntendedVsync,FrameCompleted", "1000000000,1010000000"),
      section("Flags,FrameCompleted", "0,1010000000"),
      section("Flags,IntendedVsync", "0,1000000000"),
      section("Flags,IntendedVsync,FrameCompleted", "0,2000000000,2010000000"),
    ].join("\n");
    expect(parseAndroidGfxInfoFramestats(output)).toMatchObject({ total: 1, p50Ms: 10 });
  });

  test("falls back to summary percentiles and rejects malformed output", () => {
    expect(
      parseAndroidGfxInfoFramestats(
        "Total frames rendered: 20\nJanky frames: 12\n50th percentile: 5.5ms\n90th percentile: 12.25ms\n95th percentile: 20ms\n99th percentile: 30ms",
      ),
    ).toEqual({
      total: 20,
      janky: 12,
      jankPercent: 60,
      fps: 0,
      p50Ms: 5.5,
      p90Ms: 12.25,
      p95Ms: 20,
      p99Ms: 30,
    });
    expect(parseAndroidGfxInfoFramestats("not gfxinfo")).toBeUndefined();
  });
});

describe("parseAndroidMemInfo", () => {
  test("prefers TOTAL RSS over PSS and converts KiB to MiB", () => {
    expect(parseAndroidMemInfo("TOTAL PSS: 1024\nTOTAL RSS: 2048")).toEqual({ rssMb: 2 });
    expect(parseAndroidMemInfo("TOTAL PSS: 1536")).toEqual({ rssMb: 1.5 });
    expect(parseAndroidMemInfo("  TOTAL: 3072")).toEqual({ rssMb: 3 });
    expect(parseAndroidMemInfo("no memory total")).toBeUndefined();
  });
});
