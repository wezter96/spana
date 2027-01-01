import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseMaskColor } from "./screenshot-compare.js";

const hex3 = fc.stringMatching(/^[0-9a-fA-F]{3}$/);
const hex6 = fc.stringMatching(/^[0-9a-fA-F]{6}$/);
const alphaHex = fc.stringMatching(/^[0-9a-fA-F]{2}$/);
const channel = fc.integer({ min: 0, max: 999 });
const alphaPercent = fc.integer({ min: 0, max: 100 });

describe("screenshot mask color laws", () => {
  test("valid three-digit hex colors expand each nibble exactly", () => {
    fc.assert(
      fc.property(hex3, (hex) => {
        expect(parseMaskColor(`#${hex}`)).toEqual([
          Number.parseInt(hex.charAt(0) + hex.charAt(0), 16),
          Number.parseInt(hex.charAt(1) + hex.charAt(1), 16),
          Number.parseInt(hex.charAt(2) + hex.charAt(2), 16),
          255,
        ]);
      }),
    );
  });

  test("valid six- and eight-digit hex colors preserve channels and alpha exactly", () => {
    fc.assert(
      fc.property(hex6, fc.option(alphaHex, { nil: undefined }), (hex, alpha) => {
        expect(parseMaskColor(`#${hex}${alpha ?? ""}`)).toEqual([
          Number.parseInt(hex.slice(0, 2), 16),
          Number.parseInt(hex.slice(2, 4), 16),
          Number.parseInt(hex.slice(4, 6), 16),
          alpha === undefined ? 255 : Number.parseInt(alpha, 16),
        ]);
      }),
    );
  });

  test("numeric rgb channels clamp and alpha percentages round exactly", () => {
    fc.assert(
      fc.property(channel, channel, channel, alphaPercent, (r, g, b, alpha) => {
        const alphaValue = alpha / 100;
        expect(parseMaskColor(`rgba(${r}, ${g}, ${b}, ${alphaValue.toFixed(2)})`)).toEqual([
          Math.min(255, r),
          Math.min(255, g),
          Math.min(255, b),
          Math.round(alphaValue * 255),
        ]);
      }),
    );
  });
});
