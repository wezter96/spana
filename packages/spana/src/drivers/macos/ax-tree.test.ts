import { describe, expect, test } from "bun:test";
import type { Element } from "../../schemas/element.js";
import { buildMacOSAXDumpScript, parseMacOSAXTree } from "./ax-tree.js";

function isElement(value: unknown): value is Element {
  return typeof value === "object" && value !== null && "bounds" in value;
}

function childOf(element: Element): Element {
  const child: unknown = element.children?.[0];
  if (!isElement(child)) throw new Error("expected one child element");
  return child;
}

describe("parseMacOSAXTree", () => {
  test("maps roles, metadata, value text, flags, bounds, attributes, and children", () => {
    const root = parseMacOSAXTree(
      JSON.stringify({
        role: "AXWindow",
        identifier: "main-window",
        title: "Editor",
        description: "Main editor window",
        position: [1.4, 2.6],
        size: [800.5, 600.4],
        enabled: true,
        focused: false,
        children: [
          {
            role: "AXSecureTextField",
            identifier: "password",
            value: "secret",
            position: [10, 20],
            size: [100, 30],
            enabled: true,
            focused: true,
          },
        ],
      }),
    );

    expect(root).toMatchObject({
      id: "main-window",
      text: "Editor",
      accessibilityLabel: "Main editor window",
      accessibleDescription: "Main editor window",
      elementType: "AXWindow",
      role: "window",
      bounds: { x: 1, y: 3, width: 801, height: 600 },
      enabled: true,
      visible: true,
      clickable: false,
      focused: false,
      editable: false,
      attributes: {
        AXRole: "AXWindow",
        AXIdentifier: "main-window",
        AXTitle: "Editor",
        AXDescription: "Main editor window",
      },
    });
    expect(childOf(root)).toMatchObject({
      id: "password",
      text: "secret",
      value: "secret",
      elementType: "AXSecureTextField",
      role: "textbox",
      bounds: { x: 10, y: 20, width: 100, height: 30 },
      clickable: true,
      editable: true,
      focused: true,
    });
  });

  test("accepts AX-prefixed keys and stringifies scalar values", () => {
    expect(
      parseMacOSAXTree(
        JSON.stringify({
          AXRole: "AXButton",
          AXIdentifier: "save",
          AXValue: 42,
          AXEnabled: false,
          bounds: { x: 1.5, y: 2.5, width: 10.5, height: 20.5 },
        }),
      ),
    ).toMatchObject({
      id: "save",
      text: "42",
      value: "42",
      elementType: "AXButton",
      role: "button",
      bounds: { x: 2, y: 3, width: 11, height: 21 },
      enabled: false,
      visible: true,
      clickable: true,
    });
  });

  test("keeps malformed JSON an error and tolerates malformed nodes", () => {
    expect(() => parseMacOSAXTree("not json")).toThrow();
    expect(parseMacOSAXTree("null")).toEqual({
      elementType: "AXUnknown",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: false,
    });
  });

  test("sanitizes non-finite coordinates instead of emitting invalid schema bounds", () => {
    const root = parseMacOSAXTree(
      '{"role":"AXButton","position":[1e999,0],"size":[10,10],"children":[{"role":"AXButton","bounds":{"x":0,"y":1e999,"width":10,"height":10}}]}',
    );
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(childOf(root).bounds).toEqual({ x: 0, y: 0, width: 10, height: 10 });
  });

  test("converts pathologically deep trees without recursive stack overflow", () => {
    const depth = 20_000;
    let node = '{"role":"AXStaticText","title":"leaf","position":[0,0],"size":[1,1]}';
    for (let i = 0; i < depth; i++) node = `{"role":"AXGroup","children":[${node}]}`;
    const root = parseMacOSAXTree(node);

    let element = root;
    let seen = 0;
    while (element.children?.[0]) {
      element = childOf(element);
      seen++;
    }
    expect(seen).toBe(depth);
    expect(element).toMatchObject({ text: "leaf", elementType: "AXStaticText" });
  });
});

describe("buildMacOSAXDumpScript", () => {
  test("escapes process names as JSON literals and emits the requested depth", () => {
    const script = buildMacOSAXDumpScript({ appName: 'evil";\nthrow 1;//', maxDepth: 3 });
    expect(script).toContain('se.processes.byName("evil\\";\\nthrow 1;//")');
    expect(script).toContain("if (depth > 3) return null;");
    expect(script).toContain("if (depth < 3) {");
  });

  test("uses bundle lookup or frontmost fallback", () => {
    expect(buildMacOSAXDumpScript({ bundleId: "se.example.App" })).toContain(
      'se.processes.whose({ bundleIdentifier: "se.example.App" })[0]',
    );
    expect(buildMacOSAXDumpScript({})).toContain("se.processes.whose({ frontmost: true })[0]");
  });
});
