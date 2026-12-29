// Edge cases the Stryker run (bun run mutation) showed no test covered.
import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { Element } from "../schemas/element.js";
import type { Selector } from "../schemas/selector.js";
import {
  findActionElement,
  findElement,
  findElementExtended,
  findElements,
  formatSelector,
  matchesSelector,
} from "./element-matcher.js";

const el = (o: Partial<Element> = {}): Element => ({
  elementType: "View",
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  ...o,
});
const tree = (...children: Element[]): Element => el({ id: "root", children });
const ids = (els: Element[]) => els.map((e) => e.id);

describe("system UI type selectors", () => {
  const table: Array<[Selector, string[], string[]]> = [
    [
      { type: "textField" },
      [
        "XCUIElementTypeTextField",
        "XCUIElementTypeSearchField",
        "XCUIElementTypeTextView",
        "android.widget.EditText",
        "android.widget.AutoCompleteTextView",
        "input",
        "textarea",
      ],
      ["XCUIElementTypeSecureTextField", "button"],
    ],
    [
      { type: "secureTextField" },
      ["XCUIElementTypeSecureTextField", "android.widget.EditText"],
      ["XCUIElementTypeTextField"],
    ],
    [
      { type: "button" },
      ["XCUIElementTypeButton", "android.widget.Button", "android.widget.ImageButton", "button"],
      ["a", "android.widget.TextView"],
    ],
    [
      { type: "switch" },
      [
        "XCUIElementTypeSwitch",
        "XCUIElementTypeToggle",
        "android.widget.Switch",
        "android.widget.CheckBox",
        "android.widget.ToggleButton",
      ],
      ["XCUIElementTypeButton"],
    ],
    [{ type: "link" }, ["XCUIElementTypeLink", "a"], ["button"]],
    [
      { type: "text" },
      ["XCUIElementTypeStaticText", "android.widget.TextView"],
      ["android.widget.EditText"],
    ],
  ];
  for (const [sel, yes, no] of table) {
    test(`${JSON.stringify(sel)} matches its native types, case-insensitively`, () => {
      for (const t of yes) expect(matchesSelector(el({ elementType: t }), sel)).toBe(true);
      for (const t of no) expect(matchesSelector(el({ elementType: t }), sel)).toBe(false);
    });
  }
  test("an element without a type does not match", () => {
    expect(matchesSelector(el({ elementType: undefined }), { type: "button" })).toBe(false);
  });
  test("an unknown type matches nothing", () => {
    expect(matchesSelector(el({ elementType: "button" }), JSON.parse('{"type":"nope"}'))).toBe(
      false,
    );
  });
});

describe("text selectors", () => {
  test("a RegExp matches the raw or the whitespace-normalized text", () => {
    expect(matchesSelector(el({ text: "Pay  now" }), { text: /^Pay now$/ })).toBe(true);
    expect(matchesSelector(el({ text: "Pay  now" }), { text: /Pay {2}now/ })).toBe(true);
    expect(matchesSelector(el({ text: "Pay now" }), { text: /later/ })).toBe(false);
  });
  test("exact compares the whole normalized text, case included", () => {
    expect(matchesSelector(el({ text: " Pay now " }), { text: "Pay now", exact: true })).toBe(true);
    expect(matchesSelector(el({ text: "Pay now!" }), { text: "Pay now", exact: true })).toBe(false);
    expect(matchesSelector(el({ text: "pay now" }), { text: "Pay now", exact: true })).toBe(false);
  });
  test("without exact it is a case-insensitive substring", () => {
    expect(matchesSelector(el({ text: "Please PAY NOW" }), { text: "pay now" })).toBe(true);
    expect(matchesSelector(el({}), { text: "x" })).toBe(false);
    expect(matchesSelector(el({}), "x")).toBe(false);
  });
  test("every normalized whitespace separator counts as one space", () => {
    for (const separator of ["\t", "\n", "\r", "\v", "\f", "\u00a0", "\u202f", "  "]) {
      expect(matchesSelector(el({ text: `Pay${separator}now` }), { text: "pay now" })).toBe(true);
    }
    expect(matchesSelector(el({ text: "Pay\u0008now" }), { text: "pay now" })).toBe(false);
  });
  test("accessibilityLabel and testID compare exactly", () => {
    expect(
      matchesSelector(el({ accessibilityLabel: "Close" }), { accessibilityLabel: "Close" }),
    ).toBe(true);
    expect(
      matchesSelector(el({ accessibilityLabel: "Close" }), { accessibilityLabel: "close" }),
    ).toBe(false);
    expect(matchesSelector(el({ id: "a" }), { testID: "b" })).toBe(false);
  });
});

describe("role selectors and the accessible name", () => {
  const btn = (o: Partial<Element> = {}) => el({ attributes: { role: "button" }, ...o });

  test("role compares to the role attribute, else the element type, case-insensitively", () => {
    expect(matchesSelector(btn(), { role: "BUTTON" })).toBe(true);
    expect(matchesSelector(el({ elementType: "Button" }), { role: "button" })).toBe(true);
    expect(matchesSelector(el({ elementType: undefined }), { role: "button" })).toBe(false);
    expect(matchesSelector(btn(), { role: "link" })).toBe(false);
  });

  test("aria-hidden elements are skipped unless includeHidden", () => {
    const hidden = btn({ attributes: { role: "button", "aria-hidden": "true" } });
    expect(matchesSelector(hidden, { role: "button" })).toBe(false);
    expect(matchesSelector(hidden, { role: "button", includeHidden: true })).toBe(true);
  });

  test("findElements prunes aria-hidden subtrees for role selectors only", () => {
    const root = tree(
      el({
        id: "hid",
        attributes: { "aria-hidden": "true" },
        children: [btn({ id: "in", text: "Go" })],
      }),
      btn({ id: "out", text: "Go" }),
    );
    expect(ids(findElements(root, { role: "button" }))).toEqual(["out"]);
    expect(ids(findElements(root, { role: "button", includeHidden: true }))).toEqual(["in", "out"]);
    expect(ids(findElements(root, "Go"))).toEqual(["in", "out"]);
  });

  test("pressed checks aria-pressed", () => {
    const on = btn({ attributes: { role: "button", "aria-pressed": " TRUE " } });
    const off = btn({ attributes: { role: "button", "aria-pressed": "false" } });
    const none = btn();
    expect(matchesSelector(on, { role: "button", pressed: true })).toBe(true);
    expect(matchesSelector(off, { role: "button", pressed: true })).toBe(false);
    expect(matchesSelector(off, { role: "button", pressed: false })).toBe(true);
    expect(matchesSelector(on, { role: "button", pressed: false })).toBe(false);
    expect(matchesSelector(none, { role: "button", pressed: false })).toBe(false);
  });

  test("name prefers accessibilityLabel, then aria-label, then text", () => {
    const all = btn({
      accessibilityLabel: "A11y",
      attributes: { role: "button", "aria-label": "Aria" },
      text: "Text",
    });
    expect(matchesSelector(all, { role: "button", name: "A11y", exact: true })).toBe(true);
    expect(matchesSelector(all, { role: "button", name: "Aria" })).toBe(false);
    const aria = btn({
      accessibilityLabel: "  ",
      attributes: { role: "button", "aria-label": "Aria" },
      text: "T",
    });
    expect(matchesSelector(aria, { role: "button", name: "Aria", exact: true })).toBe(true);
    const text = btn({ attributes: { role: "button", "aria-label": " " }, text: " Text " });
    expect(matchesSelector(text, { role: "button", name: "Text", exact: true })).toBe(true);
  });

  test("with no own name, the name joins visible descendants in order", () => {
    const b = btn({
      children: [
        el({ text: "Buy" }),
        el({ text: "hidden", visible: false }),
        el({ text: "aria-hidden", attributes: { "aria-hidden": "true" } }),
        el({ accessibilityLabel: "two", children: [el({ text: "skipped under a label" })] }),
        el({ attributes: { "aria-label": "items" } }),
        el({ text: " ", children: [el({ text: "now" })] }),
      ],
    });
    expect(matchesSelector(b, { role: "button", name: "Buy two items now", exact: true })).toBe(
      true,
    );
    expect(matchesSelector(btn(), { role: "button", name: "", exact: true })).toBe(true);
    expect(matchesSelector(btn(), { role: "button", name: "x" })).toBe(false);
  });
});

describe("other selector kinds", () => {
  test("css never matches in the native tree", () => {
    expect(matchesSelector(el({ id: "a" }), { css: "*" })).toBe(false);
  });
  test("anyOf matches when one branch matches", () => {
    expect(matchesSelector(el({ id: "b" }), { anyOf: [{ testID: "a" }, { testID: "b" }] })).toBe(
      true,
    );
    expect(matchesSelector(el({ id: "c" }), { anyOf: [{ testID: "a" }, { testID: "b" }] })).toBe(
      false,
    );
  });
  test("allOf matches only the intersection and an empty allOf never matches", () => {
    const both = { allOf: [{ testID: "b" }, { text: "go" }] } satisfies Selector;
    expect(matchesSelector(el({ id: "b", text: "go" }), both)).toBe(true);
    expect(matchesSelector(el({ id: "b", text: "stop" }), both)).toBe(false);
    expect(matchesSelector(el({ id: "c", text: "go" }), both)).toBe(false);
    expect(matchesSelector(el({ id: "b", text: "go" }), { allOf: [] })).toBe(false);
  });
  test("composition branches apply their own positions before intersecting or unioning", () => {
    const root = tree(
      el({ id: "row-1", text: "row first" }),
      el({ id: "row-2", text: "row second target" }),
      el({ id: "row-3", text: "row third target" }),
    );
    expect(
      ids(findElements(root, { allOf: [{ text: "row", first: true }, { text: "target" }] })),
    ).toEqual([]);
    expect(
      ids(findElements(root, { allOf: [{ text: "row", last: true }, { text: "target" }] })),
    ).toEqual(["row-3"]);
    expect(
      ids(
        findElements(root, {
          anyOf: [
            { text: "row", first: true },
            { text: "row", last: true },
          ],
        }),
      ),
    ).toEqual(["row-1", "row-3"]);
  });

  test("composition evaluation stops at the nested selector depth limit", () => {
    const target = el({ id: "target", children: [el({ id: "child" })] });
    const root = tree(target);
    let atLimitMinusOne: Selector = { testID: "target" };
    for (let i = 0; i < 127; i += 1) atLimitMinusOne = { allOf: [atLimitMinusOne] };
    const atLimit: Selector = { allOf: [atLimitMinusOne] };
    expect(matchesSelector(target, atLimitMinusOne)).toBe(true);
    expect(ids(findElements(root, atLimitMinusOne))).toEqual(["target"]);
    expect(matchesSelector(target, atLimit)).toBe(false);
    expect(findElements(root, atLimit)).toEqual([]);

    let withModifier: Selector = { allOf: [{ testID: "target" }], has: { testID: "child" } };
    for (let i = 0; i < 126; i += 1) withModifier = { allOf: [withModifier] };
    expect(matchesSelector(target, withModifier)).toBe(true);
    expect(ids(findElements(root, withModifier))).toEqual(["target"]);
  });

  test("hasNot fails closed when its operand exceeds the depth limit or cycles", () => {
    const withChild = el({ id: "target", children: [el({ id: "child" })] });
    const withoutChild = el({ id: "target" });
    const wrapAllOf = (inner: Selector, levels: number): Selector => {
      let wrapped = inner;
      for (let i = 0; i < levels; i += 1) wrapped = { allOf: [wrapped] };
      return wrapped;
    };

    // Depth 126: hasNot operand sits at depth 127 (< 128), so normal negation still applies.
    const withinBudget = wrapAllOf({ testID: "target", hasNot: { testID: "child" } }, 126);
    expect(matchesSelector(withChild, withinBudget)).toBe(false);
    expect(findElements(tree(withChild), withinBudget)).toEqual([]);
    expect(matchesSelector(withoutChild, withinBudget)).toBe(true);
    expect(ids(findElements(tree(withoutChild), withinBudget))).toEqual(["target"]);

    // Depth 127: hasNot operand sits at depth 128, so it must fail closed even without child.
    const atCutoff = wrapAllOf({ testID: "target", hasNot: { testID: "child" } }, 127);
    expect(matchesSelector(withChild, atCutoff)).toBe(false);
    expect(findElements(tree(withChild), atCutoff)).toEqual([]);
    expect(matchesSelector(withoutChild, atCutoff)).toBe(false);
    expect(findElements(tree(withoutChild), atCutoff)).toEqual([]);

    // Depth 126 composition whose hasNot branch exceeds depth 128 also fails closed.
    const nestedComposition = wrapAllOf(
      { allOf: [{ testID: "target" }], hasNot: { allOf: [{ testID: "child" }] } },
      126,
    );
    expect(matchesSelector(withChild, nestedComposition)).toBe(false);
    expect(findElements(tree(withChild), nestedComposition)).toEqual([]);
    expect(matchesSelector(withoutChild, nestedComposition)).toBe(false);
    expect(findElements(tree(withoutChild), nestedComposition)).toEqual([]);

    // Double negation must not turn an unevaluable inner hasNot back into a match.
    const container = el({ id: "container", children: [withChild] });
    const doubleNegated = wrapAllOf(
      { testID: "container", hasNot: { testID: "target", hasNot: { testID: "child" } } },
      126,
    );
    expect(matchesSelector(container, doubleNegated)).toBe(false);
    expect(findElements(tree(container), doubleNegated)).toEqual([]);

    // Cyclic hasNot fails closed rather than negating a cycle sentinel into true.
    const cyclic: Record<string, unknown> = { testID: "target" };
    cyclic["hasNot"] = cyclic;
    const cyclicSel = uncheckedCast<Selector>(cyclic);
    const parentTarget = el({ id: "target", children: [el({ id: "target" })] });
    expect(matchesSelector(parentTarget, cyclicSel)).toBe(false);
    expect(findElements(tree(parentTarget), cyclicSel)).toEqual([]);
    expect(matchesSelector(withoutChild, cyclicSel)).toBe(false);
    expect(findElements(tree(withoutChild), cyclicSel)).toEqual([]);
  });

  test("point includes the edges of the bounds", () => {
    const e = el({ bounds: { x: 10, y: 20, width: 30, height: 40 } });
    expect(matchesSelector(e, { point: { x: 10, y: 20 } })).toBe(true);
    expect(matchesSelector(e, { point: { x: 40, y: 60 } })).toBe(true);
    expect(matchesSelector(e, { point: { x: 9, y: 30 } })).toBe(false);
    expect(matchesSelector(e, { point: { x: 41, y: 30 } })).toBe(false);
    expect(matchesSelector(e, { point: { x: 20, y: 19 } })).toBe(false);
    expect(matchesSelector(e, { point: { x: 20, y: 61 } })).toBe(false);
  });
  test("point rejects non-finite coordinates", () => {
    const e = el({ bounds: { x: 10, y: 20, width: 30, height: 40 } });
    for (const point of [
      { x: Number.NaN, y: 20 },
      { x: 10, y: Number.NaN },
      { x: Number.POSITIVE_INFINITY, y: 20 },
      { x: 10, y: Number.NEGATIVE_INFINITY },
    ]) {
      expect(matchesSelector(e, { point })).toBe(false);
    }
  });
});

describe("selector modifiers", () => {
  test("hasText and hasNotText read text, else accessibilityLabel", () => {
    const e = el({ id: "a", accessibilityLabel: "Save draft" });
    expect(matchesSelector(e, { testID: "a", hasText: "draft" })).toBe(true);
    expect(matchesSelector(e, { testID: "a", hasText: "send" })).toBe(false);
    expect(matchesSelector(e, { testID: "a", hasNotText: "draft" })).toBe(false);
    expect(matchesSelector(e, { testID: "a", hasNotText: "send" })).toBe(true);
    expect(matchesSelector(el({ id: "a" }), { testID: "a", hasText: "x" })).toBe(false);
  });
  test("malformed exclusion filters fail closed", () => {
    const e = el({
      id: "a",
      text: "alpha beta",
      children: [el({ id: "deep", text: "alpha beta" })],
    });
    expect(matchesSelector(e, uncheckedCast<Selector>({ testID: "a", hasNotText: null }))).toBe(
      false,
    );
    expect(matchesSelector(e, uncheckedCast<Selector>({ testID: "a", hasNot: null }))).toBe(false);
    expect(matchesSelector(e, uncheckedCast<Selector>({ testID: "a", hasNot: [] }))).toBe(false);
  });

  test("multiple modifiers all have to pass", () => {
    const e = el({ id: "a", text: "alpha beta" });
    expect(matchesSelector(e, { testID: "a", hasText: "alpha", hasNotText: "beta" })).toBe(false);
    expect(matchesSelector(e, { testID: "a", hasText: "alpha", hasNotText: "gamma" })).toBe(true);
  });

  test("has and hasNot look at descendants only, not the element itself", () => {
    const e = el({ id: "a", text: "self", children: [el({ children: [el({ id: "deep" })] })] });
    expect(matchesSelector(e, { testID: "a", has: { testID: "deep" } })).toBe(true);
    expect(matchesSelector(e, { testID: "a", has: { testID: "a" } })).toBe(false);
    expect(matchesSelector(e, { testID: "a", hasNot: { testID: "deep" } })).toBe(false);
    expect(matchesSelector(e, { testID: "a", hasNot: { testID: "a" } })).toBe(true);
  });
  test("first, last and nth pick from the matches in tree order", () => {
    const root = tree(
      el({ id: "x", text: "row 1" }),
      el({ id: "y", text: "row 2" }),
      el({ id: "z", text: "row 3" }),
    );
    expect(ids(findElements(root, { text: "row", first: true }))).toEqual(["x"]);
    expect(ids(findElements(root, { text: "row", last: true }))).toEqual(["z"]);
    expect(ids(findElements(root, { text: "row", nth: 0 }))).toEqual(["x"]);
    expect(ids(findElements(root, { text: "row", nth: 1 }))).toEqual(["y"]);
    expect(ids(findElements(root, { text: "row", nth: 2 }))).toEqual(["z"]);
    expect(ids(findElements(root, { text: "row", nth: -1 }))).toEqual(["z"]);
    expect(ids(findElements(root, { text: "row", nth: -3 }))).toEqual(["x"]);
    expect(ids(findElements(root, { text: "row", nth: 3 }))).toEqual([]);
    expect(ids(findElements(root, { text: "row", nth: -4 }))).toEqual([]);
    expect(ids(findElements(root, { text: "none", first: true }))).toEqual([]);
    expect(ids(findElements(root, { text: "none", last: true }))).toEqual([]);
    expect(ids(findElements(root, "row"))).toEqual(["x", "y", "z"]);
  });
});

describe("malformed selector formatting", () => {
  test("formatSelector stays total for malformed conjunctions", () => {
    expect(formatSelector(uncheckedCast<Selector>({ allOf: null }))).toBe("and()");
    expect(formatSelector(uncheckedCast<Selector>({ allOf: [null, { testID: "x" }] }))).toBe(
      'and(null, testID: "x")',
    );
    expect(formatSelector(uncheckedCast<Selector>({ anyOf: null }))).toBe("or()");
    expect(formatSelector(uncheckedCast<Selector>({ point: null }))).toBe(
      "point: (undefined, undefined)",
    );
  });

  test("formatSelector handles cyclic and deeply nested selectors without throwing", () => {
    const cyclicHasNot: Record<string, unknown> = { testID: "x" };
    cyclicHasNot["hasNot"] = cyclicHasNot;
    expect(formatSelector(uncheckedCast<Selector>(cyclicHasNot))).toBe(
      'testID: "x" [hasNot([circular])]',
    );

    const cyclicHas: Record<string, unknown> = { testID: "x" };
    cyclicHas["has"] = cyclicHas;
    expect(formatSelector(uncheckedCast<Selector>(cyclicHas))).toBe(
      'testID: "x" [has([circular])]',
    );

    const cyclicAllOf: Record<string, unknown> = {};
    cyclicAllOf["allOf"] = [cyclicAllOf];
    expect(formatSelector(uncheckedCast<Selector>(cyclicAllOf))).toBe("and([circular])");

    const cyclicAnyOf: Record<string, unknown> = {};
    cyclicAnyOf["anyOf"] = [cyclicAnyOf];
    expect(formatSelector(uncheckedCast<Selector>(cyclicAnyOf))).toBe("or([circular])");

    const cyclicRelative: Record<string, unknown> = { selector: { testID: "x" } };
    cyclicRelative["below"] = cyclicRelative;
    expect(formatSelector(uncheckedCast<Selector>(cyclicRelative))).toBe(
      'testID: "x" below [circular]',
    );

    const cyclicUnknown: Record<string, unknown> = {};
    cyclicUnknown["self"] = cyclicUnknown;
    expect(formatSelector(uncheckedCast<Selector>(cyclicUnknown))).toBe("[circular]");

    // Shared non-cyclic references should still format normally on each branch.
    const shared: Selector = { testID: "leaf" };
    expect(formatSelector({ anyOf: [shared, shared] })).toBe('or(testID: "leaf", testID: "leaf")');

    let deep: Selector = { testID: "leaf" };
    for (let i = 0; i < 130; i += 1) deep = { allOf: [deep] };
    expect(formatSelector(deep)).toContain("[max-depth]");
  });
});

describe("findElement and findActionElement", () => {
  test("skips invisible, zero-size and off-screen matches", () => {
    const at = (id: string, x: number, y: number, w = 10, h = 10, o: Partial<Element> = {}) =>
      el({ id, text: "t", bounds: { x, y, width: w, height: h }, ...o });
    expect(findElement(tree(at("a", 0, 0, 10, 10, { visible: false })), "t")).toBeUndefined();
    expect(findElement(tree(at("a", 0, 0, 0, 10)), "t")).toBeUndefined();
    expect(findElement(tree(at("a", 0, 0, 10, 0)), "t")).toBeUndefined();
    expect(findElement(tree(at("a", -20, 0)), "t")).toBeUndefined();
    expect(findElement(tree(at("a", 0, -20)), "t")).toBeUndefined();
    expect(findElement(tree(at("a", -5, -5)), "t")?.id).toBe("a");
  });
  test("prefers the last clickable match, else the last match", () => {
    const root = tree(
      el({ id: "c1", text: "t", clickable: true }),
      el({ id: "c2", text: "t", clickable: true }),
      el({ id: "plain", text: "t" }),
    );
    expect(findElement(root, "t")?.id).toBe("c2");
    expect(
      findElement(tree(el({ id: "p1", text: "t" }), el({ id: "p2", text: "t" })), "t")?.id,
    ).toBe("p2");
  });
  test("findActionElement climbs to the nearest actionable ancestor", () => {
    const label = el({ id: "label", text: "Pay" });
    const root = tree(
      el({
        id: "outer",
        clickable: true,
        children: [el({ id: "inner", clickable: true, enabled: false, children: [label] })],
      }),
    );
    expect(findActionElement(root, "Pay")?.id).toBe("outer");
    expect(findActionElement(tree(el({ id: "solo", text: "Pay" })), "Pay")?.id).toBe("solo");
    expect(findActionElement(root, "missing")).toBeUndefined();
  });
});

describe("relative selectors", () => {
  const box = (id: string, x: number, y: number, o: Partial<Element> = {}) =>
    el({ id, text: id.replace(/\d/, ""), bounds: { x, y, width: 10, height: 10 }, ...o });
  const grid = tree(
    box("anchor", 50, 50),
    box("cell1", 50, 70),
    box("cell2", 50, 62),
    box("cell3", 50, 30),
    box("cell4", 50, 38),
    box("cell5", 30, 50),
    box("cell6", 38, 50),
    box("cell7", 70, 50),
    box("cell8", 62, 50),
  );
  test("below, above, leftOf and rightOf pick the closest candidate", () => {
    expect(findElementExtended(grid, { selector: "cell", below: "anchor" })?.id).toBe("cell2");
    expect(findElementExtended(grid, { selector: "cell", above: "anchor" })?.id).toBe("cell4");
    expect(findElementExtended(grid, { selector: "cell", leftOf: "anchor" })?.id).toBe("cell6");
    expect(findElementExtended(grid, { selector: "cell", rightOf: "anchor" })?.id).toBe("cell8");
  });
  test("touching edges count as below, above, leftOf and rightOf", () => {
    const touching = tree(
      box("anchor", 50, 50),
      box("below", 50, 60),
      box("above", 50, 40),
      box("left", 40, 50),
      box("right", 60, 50),
    );
    expect(findElementExtended(touching, { selector: "below", below: "anchor" })?.id).toBe("below");
    expect(findElementExtended(touching, { selector: "above", above: "anchor" })?.id).toBe("above");
    expect(findElementExtended(touching, { selector: "left", leftOf: "anchor" })?.id).toBe("left");
    expect(findElementExtended(touching, { selector: "right", rightOf: "anchor" })?.id).toBe(
      "right",
    );
  });
  test("rightOf picks the element in the anchor's row, not one further down with a smaller x", () => {
    // Settings row: "Sound" label, its switch far right; a nav-bar button sits lower and nearer in x.
    const root = tree(box("label", 0, 500), box("switch1", 300, 500), box("switch2", 20, 1000));
    expect(findElementExtended(root, { selector: "switch", rightOf: "label" })?.id).toBe("switch1");
    expect(
      findElementExtended(root, { selector: "label", leftOf: { testID: "switch1" } })?.id,
    ).toBe("label");
  });
  test("leftOf and rightOf measure between centres, so an element's size counts", () => {
    // cell1's left edge is nearer, but its centre is far away.
    const wide = tree(
      box("anchor", 0, 0),
      box("cell1", 20, 0, { bounds: { x: 20, y: 0, width: 200, height: 10 } }),
      box("cell2", 60, 0),
    );
    expect(findElementExtended(wide, { selector: "cell", rightOf: "anchor" })?.id).toBe("cell2");
    // cell2 reaches above the screen top, but its centre is level with the anchor.
    const tall = tree(
      box("anchor", 0, 0),
      box("cell1", 20, 40),
      box("cell2", 30, -90, { bounds: { x: 30, y: -90, width: 10, height: 200 } }),
    );
    expect(findElementExtended(tall, { selector: "cell", rightOf: "anchor" })?.id).toBe("cell2");
    // The anchor's own size counts too: its centre sits mid-way along it.
    const tallAnchor = tree(
      box("anchor", 0, 0, { bounds: { x: 0, y: 0, width: 10, height: 300 } }),
      box("cell1", 20, 0),
      box("cell2", 60, 150),
    );
    expect(findElementExtended(tallAnchor, { selector: "cell", rightOf: "anchor" })?.id).toBe(
      "cell2",
    );
    const wideAnchor = tree(
      box("anchor", 300, 0, { bounds: { x: 300, y: 0, width: 300, height: 10 } }),
      box("cell1", 0, 0),
      box("cell2", 280, 100),
    );
    expect(findElementExtended(wideAnchor, { selector: "cell", leftOf: "anchor" })?.id).toBe(
      "cell2",
    );
  });
  test("below keeps the nearest top edge, so a full-width field under a label wins", () => {
    // A short label, the full-width input right under it, and a narrow hint two rows down.
    const form = tree(
      box("label", 16, 100, { bounds: { x: 16, y: 100, width: 50, height: 20 } }),
      box("field1", 0, 130, { bounds: { x: 0, y: 130, width: 400, height: 40 } }),
      box("field2", 16, 180, { bounds: { x: 16, y: 180, width: 50, height: 20 } }),
    );
    expect(findElementExtended(form, { selector: "field", below: "label" })?.id).toBe("field1");
  });
  test("a missing anchor or no candidate gives undefined", () => {
    for (const key of ["below", "above", "leftOf", "rightOf", "childOf"] as const) {
      expect(findElementExtended(grid, { selector: "cell", [key]: "missing" })).toBeUndefined();
    }
    expect(findElementExtended(grid, { selector: "missing", below: "anchor" })).toBeUndefined();
  });
  test("childOf keeps descendants of the parent, not the parent itself", () => {
    const root = tree(
      el({ id: "list", text: "item list", children: [el({ id: "inside", text: "item" })] }),
      el({ id: "outside", text: "item" }),
    );
    expect(findElementExtended(root, { selector: "item", childOf: { testID: "list" } })?.id).toBe(
      "inside",
    );
  });
  test("invisible or off-screen candidates are ignored", () => {
    const root = tree(
      box("anchor", 50, 50),
      box("cell1", 50, 62, { visible: false }),
      box("cell2", 50, 80),
    );
    expect(findElementExtended(root, { selector: "cell", below: "anchor" })?.id).toBe("cell2");
  });
});

describe("formatSelector", () => {
  test("formats every selector kind and modifier", () => {
    expect(formatSelector({ text: /a+/ })).toBe("text: /a+/");
    expect(formatSelector({ type: "button" })).toBe('type: "button"');
    expect(formatSelector({ role: "button" })).toBe('role: "button"');
    expect(formatSelector({ role: "heading", name: /Hi/, level: 2 })).toBe(
      'role: "heading", name: /Hi/, level: 2',
    );
    expect(formatSelector({ role: "button", name: "Go" })).toBe('role: "button", name: "Go"');
    expect(formatSelector({ css: ".x" })).toBe('css: ".x"');
    expect(formatSelector({ anyOf: [{ testID: "a" }, "b"] })).toBe('or(testID: "a", "b")');
    expect(formatSelector({ allOf: [{ testID: "a" }, "b"] })).toBe('and(testID: "a", "b")');
    expect(
      formatSelector({
        testID: "a",
        frame: { css: "iframe" },
        within: { testID: "w" },
        hasText: "t",
        hasNotText: /n/,
        has: { testID: "h" },
        hasNot: { testID: "hn" },
        first: true,
      }),
    ).toBe(
      'testID: "a" [inFrame(css: "iframe"), within(testID: "w"), hasText("t"), hasNotText(/n/), has(testID: "h"), hasNot(testID: "hn"), first]',
    );
    expect(formatSelector({ testID: "a", hasText: /x/, hasNotText: "y", last: true })).toBe(
      'testID: "a" [hasText(/x/), hasNotText("y"), last]',
    );
    expect(formatSelector({ testID: "a", nth: 0 })).toBe('testID: "a" [nth(0)]');
    expect(
      formatSelector({ selector: "a", above: "b", leftOf: "c", rightOf: "d", childOf: "e" }),
    ).toBe('"a" above "b" leftOf "c" rightOf "d" childOf "e"');
  });
});
