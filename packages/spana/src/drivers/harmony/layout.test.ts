import { describe, expect, test } from "bun:test";
import type { Element } from "../../schemas/element.js";
import { parseHarmonyBounds, parseHarmonyLayout } from "./layout.js";

function isElement(value: unknown): value is Element {
  return typeof value === "object" && value !== null && "bounds" in value;
}

function childOf(element: Element): Element {
  const child: unknown = element.children?.[0];
  if (!isElement(child)) throw new Error("expected one child element");
  return child;
}

describe("parseHarmonyBounds", () => {
  test("parses exact corners and clamps inverted dimensions", () => {
    expect(parseHarmonyBounds("[3,4][30,44]")).toEqual({ x: 3, y: 4, width: 27, height: 40 });
    expect(parseHarmonyBounds("[-10,-20][-5,-8]")).toEqual({
      x: -10,
      y: -20,
      width: 5,
      height: 12,
    });
    expect(parseHarmonyBounds("[30,44][3,4]")).toEqual({ x: 30, y: 44, width: 0, height: 0 });
  });

  test("rejects missing, partial, trailing, decimal, and non-finite bounds", () => {
    for (const raw of [
      undefined,
      "",
      "[0,0]",
      "[0,0][10]",
      "[0,0][10,10] trailing",
      "prefix [0,0][10,10]",
      "[0.5,0][10,10]",
      `[0,0][${"9".repeat(400)},10]`,
    ]) {
      expect(parseHarmonyBounds(raw)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    }
  });
});

describe("parseHarmonyLayout", () => {
  test("maps metadata, string booleans, inferred visibility, and nested children", () => {
    const root = parseHarmonyLayout(
      JSON.stringify({
        attributes: {
          key: "root-key",
          text: "Root",
          description: "Root description",
          type: "container",
          clickable: "false",
          enabled: true,
          focused: "true",
          checked: false,
          bounds: "[0,0][100,200]",
        },
        children: [
          {
            attributes: {
              id: "leaf",
              hint: "Leaf hint",
              type: "button",
              clickable: "true",
              visible: false,
              bounds: "[1,2][3,4]",
            },
          },
        ],
      }),
    );

    expect(root).toMatchObject({
      id: "root-key",
      text: "Root",
      accessibilityLabel: "Root description",
      elementType: "container",
      bounds: { x: 0, y: 0, width: 100, height: 200 },
      clickable: false,
      enabled: true,
      visible: true,
      focused: true,
      checked: false,
    });
    expect(childOf(root)).toMatchObject({
      id: "leaf",
      accessibilityLabel: "Leaf hint",
      elementType: "button",
      bounds: { x: 1, y: 2, width: 2, height: 2 },
      clickable: true,
      visible: false,
    });
  });

  test("returns the documented empty root for malformed JSON and tolerates malformed nodes", () => {
    expect(parseHarmonyLayout("not json")).toEqual({
      elementType: "root",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: true,
      children: [],
    });
    expect(parseHarmonyLayout(JSON.stringify({ attributes: null, children: [null, []] }))).toEqual({
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: false,
      children: [
        { bounds: { x: 0, y: 0, width: 0, height: 0 }, visible: false },
        { bounds: { x: 0, y: 0, width: 0, height: 0 }, visible: false },
      ],
    });
  });

  test("converts pathologically deep layouts without recursive stack overflow", () => {
    const depth = 20_000;
    let json = JSON.stringify({ attributes: { text: "leaf", bounds: "[0,0][1,1]" } });
    for (let i = 0; i < depth; i++) json = `{"children":[${json}]}`;

    const root = parseHarmonyLayout(json);

    let node = root;
    let seen = 0;
    while (node.children?.[0]) {
      node = childOf(node);
      seen++;
    }
    expect(seen).toBe(depth);
    expect(node).toMatchObject({ text: "leaf", bounds: { x: 0, y: 0, width: 1, height: 1 } });
  });
});
