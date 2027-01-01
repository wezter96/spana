import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { defaultProfilerSource } from "./app-profiler.js";

describe("app profiler source laws", () => {
  test("only exact android/ios platforms use native defaults; every other platform uses CDP", () => {
    fc.assert(
      fc.property(fc.string(), (platform) => {
        let expected: "cdp" | "gfxinfo" | "instruments" = "cdp";
        if (platform === "android") expected = "gfxinfo";
        if (platform === "ios") expected = "instruments";
        expect(defaultProfilerSource(platform)).toBe(expected);
      }),
    );
  });
});
