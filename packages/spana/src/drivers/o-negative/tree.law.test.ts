import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Element } from "../../schemas/element.js";
import { extractDoubledTestIds, parseONegativeTree } from "./tree.js";

function leaf(overrides: Record<string, unknown> = {}) {
  return {
    name: "node",
    role: "row",
    text: "text",
    value: "value",
    x: 1,
    y: 2,
    w: 3,
    h: 4,
    parent: -1,
    seen: true,
    on: true,
    focused: false,
    selected: false,
    checked: false,
    ...overrides,
  };
}

function payload(
  nodes: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
) {
  return JSON.stringify({
    ok: true,
    frame: 7,
    moves: false,
    w: 800,
    h: 600,
    doubled: [],
    nodes,
    ...overrides,
  });
}

function parentByChildName(root: Element): Map<string, string> {
  const parents = new Map<string, string>();
  const visit = (parent: Element) => {
    for (const child of parent.children ?? []) {
      if (child.id) parents.set(child.id, parent.id ?? parent.elementType ?? "");
      visit(child);
    }
  };
  visit(root);
  return parents;
}

describe("O-negative tree laws", () => {
  test("only backward integer parent indexes retain hierarchy edges", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -3, max: 18 }), { minLength: 0, maxLength: 12 }),
        (parents) => {
          const nodes = parents.map((parent, index) =>
            leaf({ name: `n${index}`, parent, text: "", value: "" }),
          );
          const root = parseONegativeTree(payload(nodes));
          const actualParents = parentByChildName(root);
          expect(root.children).toHaveLength(
            parents.filter((parent, index) => !(parent >= 0 && parent < index)).length,
          );
          for (const [index, parent] of parents.entries()) {
            const expectedParent = parent >= 0 && parent < index ? `n${parent}` : "oneg-root";
            expect(actualParents.get(`n${index}`)).toBe(expectedParent);
          }
        },
      ),
    );
  });

  test("forward, self, fractional, and out-of-range parents become root children", () => {
    const root = parseONegativeTree(
      payload([
        leaf({ name: "forward", parent: 1 }),
        leaf({ name: "self", parent: 1 }),
        leaf({ name: "fractional", parent: 0.5 }),
        leaf({ name: "negative", parent: -1 }),
        leaf({ name: "large", parent: 99 }),
      ]),
    );
    expect(root.children?.map((child) => child.id)).toEqual([
      "forward",
      "self",
      "fractional",
      "negative",
      "large",
    ]);
  });

  test("valid backward chains nest in index order", () => {
    const root = parseONegativeTree(
      payload([
        leaf({ name: "parent" }),
        leaf({ name: "child", parent: 0 }),
        leaf({ name: "grandchild", parent: 1 }),
      ]),
    );
    const parent = root.children?.[0];
    const child = parent?.children?.[0];
    expect(parent?.id).toBe("parent");
    expect(child?.id).toBe("child");
    expect(child?.children?.[0]?.id).toBe("grandchild");
  });

  test("clickable and editable flags derive exactly from protocol roles", () => {
    fc.assert(
      fc.property(fc.string(), (role) => {
        const root = parseONegativeTree(payload([leaf({ role })]));
        const node = root.children?.[0];
        expect(node?.clickable).toBe(["button", "switch", "field", "row"].includes(role));
        expect(node?.editable).toBe(role === "field" ? true : undefined);
        expect(node?.role).toBe(role);
        expect(node?.elementType).toBe(role);
      }),
    );
  });

  test("leaf state maps without dropping falsy values", () => {
    const root = parseONegativeTree(
      payload([
        leaf({
          name: "",
          role: "field",
          text: "",
          value: "",
          x: -1,
          y: 0,
          w: 0,
          h: 0,
          seen: false,
          on: false,
          focused: false,
          selected: true,
          checked: false,
        }),
      ]),
    );
    const node = root.children?.[0];
    expect(node?.id).toBeUndefined();
    expect(node?.text).toBeUndefined();
    expect(node?.value).toBeUndefined();
    expect(node?.bounds).toEqual({ x: -1, y: 0, width: 0, height: 0 });
    expect(node?.visible).toBe(false);
    expect(node?.enabled).toBe(false);
    expect(node?.editable).toBe(true);
    expect(node?.attributes).toEqual({ selected: "true", seen: "false" });
  });

  test("root metadata includes frame, moves, and doubled test ids", () => {
    const raw = payload([], { frame: 42, moves: true, doubled: ["a", "b"] });
    const root = parseONegativeTree(raw);
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    expect(root.attributes).toEqual({ onegFrame: "42", onegMoves: "true", onegDoubled: "a,b" });
    expect(extractDoubledTestIds(raw)).toEqual(["a", "b"]);
  });

  test("every clickable protocol role and no other role is clickable", () => {
    for (const [role, clickable] of [
      ["button", true],
      ["switch", true],
      ["field", true],
      ["row", true],
      ["label", false],
      ["", false],
    ] as const) {
      const node = parseONegativeTree(payload([leaf({ role })])).children?.[0];
      expect(node?.clickable).toBe(clickable);
    }
  });

  test("nonempty leaf identity, text, value, and state fields are preserved", () => {
    const root = parseONegativeTree(
      payload([
        leaf({
          name: "login",
          role: "button",
          text: "Sign in",
          value: "enabled",
          focused: true,
          checked: true,
        }),
      ]),
    );
    const node = root.children?.[0];
    expect(node).toMatchObject({
      id: "login",
      resourceId: "login",
      text: "Sign in",
      accessibilityLabel: "Sign in",
      value: "enabled",
      focused: true,
      checked: true,
      clickable: true,
      children: [],
    });
    expect(node?.children).toEqual([]);
  });

  test("valid roots expose exact window metadata and omit empty duplicate ids", () => {
    const root = parseONegativeTree(payload([]));
    expect(root).toEqual({
      id: "oneg-root",
      role: "window",
      elementType: "ONegativeWindow",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      enabled: true,
      visible: true,
      clickable: false,
      attributes: { onegFrame: "7", onegMoves: "false" },
      children: [],
    });
  });

  test("malformed payloads degrade to an empty fallback root", () => {
    for (const raw of ["", "not json", "{}", JSON.stringify({ ok: true, nodes: [] })]) {
      const root = parseONegativeTree(raw);
      expect(root).toEqual({
        id: "oneg-root",
        elementType: "ONegativeWindow",
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        enabled: true,
        visible: true,
        clickable: false,
        children: [],
      });
      expect(extractDoubledTestIds(raw)).toEqual([]);
    }
  });
});
