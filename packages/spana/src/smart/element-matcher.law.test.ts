import { optionalItems } from "../core/compact.js";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Element } from "../schemas/element.js";
import { findElement, findElements, matchesSelector } from "./element-matcher.js";
import { safeLink } from "../api/explore.js";
import { splitGraphemes } from "../core/graphemes.js";

const text = fc.oneof(fc.string({ maxLength: 12 }), fc.string({ unit: "grapheme", maxLength: 12 }));

const element: fc.Arbitrary<Element> = fc.letrec<{ el: Element }>((tie) => ({
  el: fc.record(
    {
      id: fc.option(fc.constantFrom("a", "b", "c", ""), { nil: undefined }),
      text: fc.option(text, { nil: undefined }),
      accessibilityLabel: fc.option(fc.constantFrom("x", "y"), { nil: undefined }),
      elementType: fc.option(fc.constantFrom("button", "XCUIElementTypeButton", "View"), {
        nil: undefined,
      }),
      visible: fc.boolean(),
      bounds: fc.record({
        x: fc.integer({ min: -50, max: 400 }),
        y: fc.integer({ min: -50, max: 800 }),
        width: fc.integer({ min: 0, max: 400 }),
        height: fc.integer({ min: 0, max: 400 }),
      }),
      children: fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        fc.constant([]),
        fc.array(tie("el"), { maxLength: 4 }),
      ),
    },
    { requiredKeys: ["children", "bounds"] },
  ),
})).el;

const flatten = (e: Element): Element[] => [e, ...optionalItems(e.children).flatMap(flatten)];

const selector = fc.oneof(
  fc.record({ testID: fc.constantFrom("a", "b", "c") }),
  fc.record({ text, exact: fc.option(fc.boolean(), { nil: undefined }) }),
  fc.record({ accessibilityLabel: fc.constantFrom("x", "y") }),
  text,
);

describe("element matcher laws", () => {
  test("findElements returns only matching elements from the tree, in tree order", () => {
    fc.assert(
      fc.property(element, selector, (root, sel) => {
        const all = flatten(root);
        const found = findElements(root, sel);
        for (const e of found) expect(matchesSelector(e, sel)).toBe(true);
        const positions = found.map((e) => all.indexOf(e));
        expect(positions.every((p) => p >= 0)).toBe(true);
        expect(positions).toEqual(positions.toSorted((a, b) => a - b));
      }),
    );
  });

  test("findElement picks a visible element out of findElements", () => {
    fc.assert(
      fc.property(element, selector, (root, sel) => {
        const one = findElement(root, sel);
        if (one === undefined) return;
        expect(findElements(root, sel)).toContain(one);
        expect(one.visible).not.toBe(false);
      }),
    );
  });

  test("a text match ignores case and repeated whitespace", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{1,6}( [a-z]{1,6}){0,2}$/), (t) => {
        const el: Element = {
          text: t.toUpperCase().replaceAll(" ", "   "),
          bounds: { x: 0, y: 0, width: 100, height: 24 },
          children: [],
        };
        expect(matchesSelector(el, { text: t })).toBe(true);
      }),
    );
  });
});

describe("safeLink laws", () => {
  const origin = "http://127.0.0.1:4567";
  test("a result is always on the start origin", () => {
    fc.assert(
      fc.property(fc.oneof(fc.webUrl(), fc.webPath(), fc.string()), (url) => {
        const out = safeLink(url, origin);
        expect(out === undefined || new URL(out).origin === origin).toBe(true);
      }),
    );
  });

  test("every path on the start origin is kept", () => {
    fc.assert(
      fc.property(fc.webPath(), (path) => {
        expect(safeLink(`${origin}${path}`, origin)).toBeDefined();
      }),
    );
  });
});

describe("splitGraphemes laws", () => {
  test("joining the pieces gives back the text, and no piece is empty", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 40 }), (s) => {
        const parts = splitGraphemes(s);
        expect(parts.join("")).toBe(s);
        expect(parts.every((p) => p.length > 0)).toBe(true);
      }),
    );
  });
});
