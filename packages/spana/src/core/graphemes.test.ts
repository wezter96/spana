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

  test("joining the parts gives back the text", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 40 }), (text) => {
        expect(splitGraphemes(text).join("")).toBe(text);
      }),
    );
  });
});
