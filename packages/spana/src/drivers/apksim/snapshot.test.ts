import { describe, expect, test } from "bun:test";
import type { Element } from "../../schemas/element.js";
import { parseApkSimHierarchy } from "./snapshot.js";

function isElement(value: unknown): value is Element {
  return typeof value === "object" && value !== null && "bounds" in value;
}

function childOf(element: Element): Element {
  const child: unknown = element.children?.[0];
  if (!isElement(child)) throw new Error("expected one child element");
  return child;
}

describe("parseApkSimHierarchy", () => {
  test("maps Android view and Compose semantics with testTag/resource identity precedence", () => {
    const root = parseApkSimHierarchy(
      JSON.stringify({
        display: { width: 1080, height: 2400 },
        windows: [
          {
            resId: "res-email",
            class: "android.widget.EditText",
            bounds: [1.4, 2.6, 101.6, 52.4],
            visibility: "visible",
            enabled: false,
            clickable: true,
            children: [
              {
                text: "Ignored child text",
                bounds: [0, 0, 10, 10],
              },
            ],
            semantics: {
              testTag: "tag-email",
              editableText: "a@b.se",
              desc: "Email",
              role: "EditText",
              editable: true,
              disabled: true,
              toggle: "ON",
              clickable: false,
            },
          },
        ],
      }),
    );

    expect(root).toMatchObject({
      elementType: "android.widget.FrameLayout",
      bounds: { x: 0, y: 0, width: 1080, height: 2400 },
      visible: true,
      enabled: true,
    });
    const window = childOf(root);
    expect(window).toMatchObject({
      id: "tag-email",
      resourceId: "res-email",
      text: "a@b.se",
      value: "a@b.se",
      accessibilityLabel: "Email",
      role: "edittext",
      className: "android.widget.EditText",
      elementType: "android.widget.EditText",
      bounds: { x: 1, y: 3, width: 100, height: 50 },
      enabled: false,
      visible: true,
      clickable: false,
      editable: true,
      checked: true,
    });
    expect(childOf(window)).toMatchObject({
      text: "Ignored child text",
      elementType: "android.widget.TextView",
      bounds: { x: 0, y: 0, width: 10, height: 10 },
    });
  });

  test("returns an empty display root for malformed input and skips malformed windows", () => {
    expect(parseApkSimHierarchy("not json")).toEqual({
      elementType: "android.widget.FrameLayout",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: true,
      enabled: true,
      children: [],
    });
    expect(parseApkSimHierarchy('{"windows":[null,{"bounds":[0,0,1,1]}]}').children).toHaveLength(
      1,
    );
  });

  test("sanitizes non-finite and overflowing numeric bounds", () => {
    const root = parseApkSimHierarchy(
      `{"display":{"width":1e999,"height":20},"windows":[{"bounds":[-1e308,0,1e308,1e999]}]}`,
    );
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 0, height: 20 });
    expect(childOf(root).bounds).toEqual({
      x: -1e308,
      y: 0,
      width: 0,
      height: 0,
    });
  });

  test("converts pathologically deep trees without recursive stack overflow", () => {
    const depth = 20_000;
    let node = '{"text":"leaf","bounds":[0,0,1,1]}';
    for (let i = 0; i < depth; i++) node = `{"children":[${node}],"bounds":[0,0,1,1]}`;
    const root = parseApkSimHierarchy(`{"display":{"width":1,"height":1},"windows":[${node}]}`);

    let element = childOf(root);
    let seen = 0;
    while (element.children?.[0]) {
      element = childOf(element);
      seen++;
    }
    expect(seen).toBe(depth);
    expect(element).toMatchObject({ text: "leaf" });
  });
});
