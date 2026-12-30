import { optionalItems } from "../core/compact.js";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Element } from "../schemas/element.js";
import type { Selector } from "../schemas/selector.js";
import {
  findElement,
  findElementExtended,
  findElements,
  flattenElements,
  matchesSelector,
} from "./element-matcher.js";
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

/** Feed bytes corrupted outside the type system into the runtime matcher. */
function corruptRuntimeType(value: unknown): Selector {
  const box: [Selector] = ["corrupt"];
  Reflect.set(box, 0, value);
  return box[0];
}

const selector = fc.oneof(
  fc.record({ testID: fc.constantFrom("a", "b", "c") }),
  fc.record({ text, exact: fc.boolean() }, { requiredKeys: ["text"] }),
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

  test("allOf matches exactly the intersection of its branches", () => {
    fc.assert(
      fc.property(element, selector, selector, (el, left, right) => {
        expect(matchesSelector(el, { allOf: [left, right] })).toBe(
          matchesSelector(el, left) && matchesSelector(el, right),
        );
      }),
    );
  });

  test("deeply nested selectors terminate instead of exhausting the call stack", () => {
    let nested: Record<string, unknown> = { testID: "leaf" };
    for (let i = 0; i < 20_000; i++) nested = { testID: "leaf", has: nested };
    expect(
      matchesSelector(
        { id: "leaf", bounds: { x: 0, y: 0, width: 10, height: 10 }, children: [] },
        corruptRuntimeType(nested),
      ),
    ).toBe(false);
  });

  test("malformed and cyclic selectors fail to match without throwing", () => {
    const el: Element = { bounds: { x: 0, y: 0, width: 10, height: 10 }, children: [] };
    const cyclicAnyOf: { anyOf?: unknown[] } = {};
    cyclicAnyOf.anyOf = [cyclicAnyOf];
    const cyclicHas: { testID: string; has?: unknown } = { testID: "x" };
    cyclicHas.has = cyclicHas;
    const malformed: unknown[] = [
      null,
      undefined,
      42,
      true,
      {},
      [],
      { allOf: null },
      { anyOf: null },
      { anyOf: [null] },
      { point: null },
      { point: {} },
      { role: null },
      { text: null },
      cyclicAnyOf,
      cyclicHas,
    ];
    for (const value of malformed) {
      const sel = corruptRuntimeType(value);
      expect(matchesSelector(el, sel)).toBe(false);
      expect(findElements(el, sel)).toEqual([]);
    }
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

  test("a relative selector returns the nearest on-side visible match (top edge for below/above, centre for left/right)", () => {
    const sides = {
      below: (e: Element, a: Element) => e.bounds.y >= a.bounds.y + a.bounds.height,
      above: (e: Element, a: Element) => e.bounds.y + e.bounds.height <= a.bounds.y,
      leftOf: (e: Element, a: Element) => e.bounds.x + e.bounds.width <= a.bounds.x,
      rightOf: (e: Element, a: Element) => e.bounds.x >= a.bounds.x + a.bounds.width,
    } as const;
    const centre = (e: Element) => [
      e.bounds.x + e.bounds.width / 2,
      e.bounds.y + e.bounds.height / 2,
    ];
    const dist = (e: Element, a: Element) => {
      const [ex, ey] = centre(e);
      const [ax, ay] = centre(a);
      return Math.hypot(ex! - ax!, ey! - ay!);
    };
    fc.assert(
      fc.property(
        element,
        fc.constantFrom("below", "above", "leftOf", "rightOf" as const),
        (root, side) => {
          const anchor = findElement(root, { testID: "a" });
          const found = findElementExtended(root, {
            selector: { testID: "b" },
            [side]: { testID: "a" },
          });
          const eligible = anchor
            ? flatten(root).filter(
                (e) =>
                  e.id === "b" &&
                  e.visible !== false &&
                  e.bounds.width > 0 &&
                  e.bounds.height > 0 &&
                  centre(e).every((c) => c >= 0) &&
                  sides[side](e, anchor),
              )
            : [];
          const ranks = {
            below: (e: Element) => e.bounds.y,
            above: (e: Element) => -e.bounds.y,
            leftOf: (e: Element) => dist(e, anchor!),
            rightOf: (e: Element) => dist(e, anchor!),
          };
          const rank = ranks[side];
          const best = Math.min(...eligible.map(rank));
          const nearest = eligible.filter((e) => rank(e) === best);
          // No anchor or no eligible match gives undefined; otherwise one of the nearest.
          expect(found === undefined ? eligible.length === 0 : nearest.includes(found)).toBe(true);
        },
      ),
    );
  });
});

describe("element-matcher adversarial input laws", () => {
  test("cyclic trees of any generated shape flatten once and still resolve later nodes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 16 }),
        fc.integer({ min: 0, max: 15 }),
        (length, cycleSeed) => {
          const nodes = Array.from({ length }, (_, index) => ({
            id: `n${index}`,
            bounds: { x: index * 10, y: 0, width: 8, height: 8 },
            children: [] as Element[],
          }));
          for (let index = 0; index < length - 1; index++) {
            nodes[index]!.children = [nodes[index + 1]!];
          }
          nodes[length - 1]!.children = [nodes[cycleSeed % length]!];

          const flat = flattenElements(nodes[0]!);
          expect(flat).toHaveLength(length);
          expect(new Set(flat).size).toBe(length);
          expect(findElement(nodes[0]!, { testID: `n${length - 1}` })).toBe(nodes[length - 1]);
        },
      ),
    );
  });

  test("every JavaScript whitespace separator normalizes to one ASCII space", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "\t",
          "\n",
          "\r",
          "\v",
          "\f",
          "\u00a0",
          "\u1680",
          "\u2000",
          "\u200a",
          "\u2028",
          "\u2029",
          "\u202f",
          "\u205f",
          "\u3000",
          "\ufeff",
          "  ",
        ),
        (separator) => {
          const target: Element = {
            text: `save${separator}now`,
            bounds: { x: 0, y: 0, width: 10, height: 10 },
            children: [],
          };
          expect(matchesSelector(target, { text: "save now" })).toBe(true);
        },
      ),
    );
  });

  test("any non-finite bounds component excludes exact and point matches", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("x", "y", "width", "height" as const),
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        (key, value) => {
          const target: Element = {
            id: "target",
            bounds: { x: 0, y: 0, width: 10, height: 10, [key]: value },
            children: [],
          };
          expect(findElement(target, { testID: "target" })).toBeUndefined();
          expect(matchesSelector(target, { point: { x: 1, y: 1 } })).toBe(false);
        },
      ),
    );
  });
});
