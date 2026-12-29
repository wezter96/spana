import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { splitGraphemes } from "./graphemes.js";

describe("splitGraphemes", () => {
  test("keeps combined emoji and combining marks intact", () => {
    expect(splitGraphemes("A👨‍👩‍👧‍👦e\u0301")).toEqual(["A", "👨‍👩‍👧‍👦", "e\u0301"]);
  });

  test("returns an empty array for empty text", () => {
    expect(splitGraphemes("")).toEqual([]);
  });

  test("falls back to code points when Intl.Segmenter is missing", () => {
    const original = Intl.Segmenter;
    // Simulate a runtime without Segmenter.
    Reflect.deleteProperty(Intl, "Segmenter");
    try {
      expect(splitGraphemes("a😀e\u0301")).toEqual(["a", "😀", "e", "\u0301"]);
    } finally {
      Reflect.set(Intl, "Segmenter", original);
    }
  });

  test("falls back to code points when Intl itself is missing", () => {
    const original = globalThis.Intl;
    Reflect.deleteProperty(globalThis, "Intl");
    try {
      expect(splitGraphemes("a😀")).toEqual(["a", "😀"]);
    } finally {
      Reflect.set(globalThis, "Intl", original);
    }
  });

  test("joining the parts gives back the text", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 40 }), (text) => {
        expect(splitGraphemes(text).join("")).toBe(text);
      }),
    );
  });

  test("arbitrary UTF-16 input, including lone surrogates, round-trips into nonempty parts", () => {
    const utf16Text = fc
      .array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 40 })
      .map((units) => String.fromCharCode(...units));
    fc.assert(
      fc.property(utf16Text, (text) => {
        const parts = splitGraphemes(text);
        expect(parts.join("")).toBe(text);
        expect(parts.every((part) => part.length > 0)).toBe(true);
      }),
    );
  });
});
