import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseXctraceExportXml } from "./instruments.js";
import { parseAndroidGfxInfoFramestats, parseAndroidMemInfo } from "./perfetto.js";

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
