import { describe, expect, test } from "bun:test";
import type { Element } from "../../schemas/element.js";
import { parseWindowsUIATree } from "./uia-tree.js";

function isElement(value: unknown): value is Element {
  return typeof value === "object" && value !== null && "bounds" in value;
}

function childOf(element: Element): Element {
  const child: unknown = element.children?.[0];
  if (!isElement(child)) throw new Error("expected one child element");
  return child;
}

describe("parseWindowsUIATree JSON", () => {
  test("maps control types, string rectangles, flags, roles, attributes, and children", () => {
    const root = parseWindowsUIATree(
      JSON.stringify({
        AutomationId: "main-win",
        Name: "Notepad",
        ControlType: "ControlType.Window",
        BoundingRectangle: "1.4, 2.6, 800.5, 600.4",
        IsEnabled: true,
        IsOffscreen: false,
        Children: [
          {
            AutomationId: "editor",
            Name: "Text editor",
            ControlType: "ControlType.Edit",
            BoundingRectangle: { x: 10, y: 20, width: 100, height: 30 },
            HasKeyboardFocus: true,
            ValuePattern: "hello",
          },
        ],
      }),
    );

    expect(root).toMatchObject({
      id: "main-win",
      text: "Notepad",
      accessibilityLabel: "Notepad",
      elementType: "Window",
      role: "window",
      bounds: { x: 1, y: 3, width: 801, height: 600 },
      enabled: true,
      visible: true,
      clickable: false,
      editable: false,
      attributes: {
        AutomationId: "main-win",
        ControlType: "ControlType.Window",
        Name: "Notepad",
      },
    });
    expect(childOf(root)).toMatchObject({
      id: "editor",
      text: "Text editor",
      value: "hello",
      accessibilityLabel: "Text editor",
      elementType: "Edit",
      role: "textbox",
      bounds: { x: 10, y: 20, width: 100, height: 30 },
      visible: true,
      clickable: true,
      editable: true,
      focused: true,
    });
  });

  test("keeps malformed JSON an error and tolerates malformed nodes", () => {
    expect(() => parseWindowsUIATree("not json")).toThrow();
    expect(parseWindowsUIATree("null")).toEqual({
      elementType: "Unknown",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: false,
    });
  });

  test("sanitizes non-finite object coordinates instead of emitting invalid schema bounds", () => {
    const root = parseWindowsUIATree(
      '{"ControlType":"ControlType.Button","BoundingRectangle":{"x":1e999,"y":0,"width":10,"height":1e999}}',
    );
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 10, height: 0 });
  });

  test("converts pathologically deep JSON trees without recursive stack overflow", () => {
    const depth = 20_000;
    let node = '{"ControlType":"ControlType.Text","Name":"leaf","BoundingRectangle":"0,0,1,1"}';
    for (let i = 0; i < depth; i++) {
      node = `{"ControlType":"ControlType.Pane","Children":[${node}]}`;
    }
    const root = parseWindowsUIATree(node);

    let element = root;
    let seen = 0;
    while (element.children?.[0]) {
      element = childOf(element);
      seen++;
    }
    expect(seen).toBe(depth);
    expect(element).toMatchObject({ text: "leaf", elementType: "Text" });
  });
});

describe("parseWindowsUIATree XML", () => {
  test("maps WinAppDriver XML attributes and nested children", () => {
    const root = parseWindowsUIATree(
      '<Window AutomationId="calc" Name="Calculator" LocalizedControlType="Window" x="1.4" y="2.6" width="800.5" height="600.4" IsEnabled="true" IsOffscreen="false"><Button AutomationId="equals" Name="Equals" x="10" y="20" width="100" height="30" HasKeyboardFocus="true" /></Window>',
    );

    expect(root).toMatchObject({
      id: "calc",
      text: "Calculator",
      accessibilityLabel: "Calculator",
      elementType: "Window",
      bounds: { x: 1, y: 3, width: 801, height: 600 },
      enabled: true,
      visible: true,
    });
    expect(childOf(root)).toMatchObject({
      id: "equals",
      text: "Equals",
      elementType: "Button",
      bounds: { x: 10, y: 20, width: 100, height: 30 },
      focused: true,
      visible: true,
    });
  });

  test("returns the documented empty window for empty or rootless XML", () => {
    expect(parseWindowsUIATree("")).toEqual({
      elementType: "Window",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: true,
      children: [],
    });
    expect(parseWindowsUIATree("<Root></Root>")).toEqual({
      elementType: "Window",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: true,
      children: [],
    });
  });

  test("converts pathologically deep XML trees without recursive stack overflow", () => {
    const depth = 20_000;
    const xml = `${"<Pane>".repeat(depth)}<Button Name="leaf" x="0" y="0" width="1" height="1" />${"</Pane>".repeat(depth)}`;
    const root = parseWindowsUIATree(xml);

    let element = root;
    let seen = 0;
    while (element.children?.[0]) {
      element = childOf(element);
      seen++;
    }
    expect(seen).toBe(depth);
    expect(element).toMatchObject({ text: "leaf", elementType: "Button" });
  });
});
