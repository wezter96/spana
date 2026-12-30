import { describe, expect, test } from "bun:test";
import type { Element } from "../schemas/element.js";
import {
  findActionElementExtended,
  centerOf,
  findElement,
  findElements,
  flattenElements,
  matchesSelector,
  formatSelector,
} from "./element-matcher.js";

function makeElement(overrides: Partial<Element> = {}): Element {
  return {
    elementType: "View",
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    ...overrides,
  };
}

describe("element-matcher", () => {
  test("cyclic element trees terminate during flattening and action resolution", () => {
    const cyclic = {
      id: "cycle",
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      children: [] as Element[],
    };
    const target: Element = {
      id: "target",
      text: "Target",
      bounds: { x: 20, y: 0, width: 10, height: 10 },
      clickable: true,
      children: [],
    };
    const root: Element = {
      id: "root",
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      children: [cyclic, target],
    };
    cyclic.children = [root];

    expect(flattenElements(root).map((element) => element.id)).toEqual(["root", "cycle", "target"]);
    expect(findElement(root, { testID: "target" })).toBe(target);
    expect(findActionElementExtended(root, { testID: "target" })).toBe(target);
  });

  test("accessible-name collection terminates for cyclic descendants", () => {
    const button = {
      attributes: { role: "button" },
      bounds: { x: 0, y: 0, width: 100, height: 40 },
      children: [] as Element[],
    };
    const label: Element = {
      text: "Open",
      bounds: { x: 0, y: 0, width: 50, height: 20 },
      children: [button],
    };
    button.children = [label];

    expect(matchesSelector(button, { role: "button", name: "Open" })).toBe(true);
  });

  test("unicode whitespace normalizes like ASCII whitespace", () => {
    const element: Element = {
      text: "Save\u2000\u3000now",
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      children: [],
    };
    expect(matchesSelector(element, { text: "save now" })).toBe(true);
  });

  test("whitespace-only text selectors never match every label", () => {
    const element: Element = {
      text: "Save now",
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      children: [],
    };
    for (const text of [" ", "\u3000", "\t\n"]) {
      expect(matchesSelector(element, { text })).toBe(false);
      expect(matchesSelector(element, { text, exact: true })).toBe(false);
    }
  });

  test("cyclic descendant filters do not match the candidate itself", () => {
    const candidate = {
      id: "candidate",
      elementType: "button",
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      children: [] as Element[],
    };
    const child: Element = {
      id: "child",
      bounds: { x: 0, y: 0, width: 5, height: 5 },
      children: [candidate],
    };
    candidate.children = [child];
    const root: Element = {
      id: "root",
      bounds: { x: 0, y: 0, width: 20, height: 20 },
      children: [candidate],
    };

    expect(findElement(root, { type: "button", has: { testID: "candidate" } })).toBeUndefined();
    expect(findElement(root, { type: "button", hasNot: { testID: "candidate" } })).toBe(candidate);
  });

  test("blank shorthand descendant exclusions fail closed", () => {
    const child: Element = {
      text: "labeled",
      bounds: { x: 0, y: 0, width: 5, height: 5 },
      children: [],
    };
    const candidate: Element = {
      elementType: "button",
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      children: [child],
    };
    const root: Element = {
      bounds: { x: 0, y: 0, width: 20, height: 20 },
      children: [candidate],
    };

    expect(findElement(root, { type: "button", hasNot: "\u3000" })).toBeUndefined();
    expect(findElement(root, { type: "button", hasNot: "" })).toBeUndefined();
  });

  test("non-finite bounds are not visible on-screen matches or point hit targets", () => {
    for (const bounds of [
      { x: Infinity, y: 0, width: 10, height: 10 },
      { x: 0, y: Number.NaN, width: 10, height: 10 },
      { x: 0, y: 0, width: Infinity, height: 10 },
      { x: 0, y: 0, width: 10, height: Infinity },
    ]) {
      const element: Element = { id: "target", bounds, children: [] };
      expect(findElement(element, { testID: "target" })).toBeUndefined();
      expect(matchesSelector(element, { point: { x: 1, y: 1 } })).toBe(false);
    }
  });

  test("flattenElements returns a depth-first list", () => {
    const tree = makeElement({
      id: "root",
      children: [
        makeElement({ id: "child-1" }),
        makeElement({
          id: "child-2",
          children: [makeElement({ id: "grandchild" })],
        }),
      ],
    });

    expect(flattenElements(tree).map((element) => element.id)).toEqual([
      "root",
      "child-1",
      "child-2",
      "grandchild",
    ]);
  });

  test("matchesSelector supports text, testID, and point selectors", () => {
    const element = makeElement({
      id: "login-button",
      text: "Log In",
      accessibilityLabel: "Log in",
      bounds: { x: 10, y: 20, width: 80, height: 40 },
    });

    expect(matchesSelector(element, { testID: "login-button" })).toBe(true);
    expect(matchesSelector(element, { text: "log in" })).toBe(true);
    expect(matchesSelector(element, { accessibilityLabel: "Log in" })).toBe(true);
    expect(matchesSelector(element, { point: { x: 30, y: 40 } })).toBe(true);
    expect(matchesSelector(element, { point: { x: 200, y: 200 } })).toBe(false);
  });

  test("findElements does not carry regex lastIndex between matching elements", () => {
    const tree = makeElement({
      children: [
        makeElement({ id: "first", text: "foo  bar" }),
        makeElement({ id: "second", text: "foo  bar" }),
      ],
    });

    const matches = findElements(tree, { text: /^foo {2}bar$/g });
    expect(matches.map((element) => element.id)).toEqual(["first", "second"]);
  });

  test("findElement prefers the deepest clickable visible match", () => {
    const target = makeElement({
      id: "cta",
      clickable: true,
      bounds: { x: 20, y: 20, width: 40, height: 20 },
    });

    const tree = makeElement({
      children: [
        makeElement({
          id: "cta",
          clickable: true,
          children: [target],
        }),
        makeElement({
          id: "cta",
          clickable: true,
          visible: false,
        }),
      ],
    });

    expect(findElement(tree, { testID: "cta" })).toBe(target);
  });

  test("findActionElementExtended prefers a clickable ancestor for nested label targets", () => {
    const label = makeElement({
      id: "card-label",
      text: "Open details",
      clickable: false,
      bounds: { x: 30, y: 40, width: 60, height: 20 },
    });
    const card = makeElement({
      id: "card",
      clickable: true,
      bounds: { x: 10, y: 20, width: 140, height: 80 },
      children: [label],
    });
    const tree = makeElement({ children: [card] });

    expect(findActionElementExtended(tree, { text: "Open details" })).toBe(card);
  });

  test("centerOf rounds the midpoint of bounds", () => {
    expect(
      centerOf(
        makeElement({
          bounds: { x: 11, y: 21, width: 79, height: 39 },
        }),
      ),
    ).toEqual({ x: 51, y: 41 });
  });
});

describe("formatSelector", () => {
  test("formats string selector", () => {
    expect(formatSelector("Login")).toBe('"Login"');
  });

  test("formats hostile selector strings as escaped data", () => {
    expect(formatSelector('x"\ny')).toBe('"x\\"\\ny"');
    expect(formatSelector({ testID: 'x"\ny' })).toBe('testID: "x\\"\\ny"');
    expect(formatSelector({ role: 'button"\ny' })).toBe('role: "button\\"\\ny"');
    expect(formatSelector({ css: '.x"\ny' })).toBe('css: ".x\\"\\ny"');
  });

  test("formats testID selector", () => {
    expect(formatSelector({ testID: "btn-submit" })).toBe('testID: "btn-submit"');
  });

  test("formats text selector", () => {
    expect(formatSelector({ text: "Submit" })).toBe('text: "Submit"');
  });

  test("formats accessibilityLabel selector", () => {
    expect(formatSelector({ accessibilityLabel: "Close" })).toBe('accessibilityLabel: "Close"');
  });

  test("formats point selector", () => {
    expect(formatSelector({ point: { x: 10, y: 20 } })).toBe("point: (10, 20)");
  });

  test("formats relative selector", () => {
    expect(formatSelector({ selector: { text: "Submit" }, below: { text: "Email" } })).toBe(
      'text: "Submit" below text: "Email"',
    );
  });

  test("formats relative selector with multiple constraints", () => {
    expect(
      formatSelector({ selector: { testID: "btn" }, below: "Header", rightOf: { text: "Label" } }),
    ).toBe('testID: "btn" below "Header" rightOf text: "Label"');
  });
});
