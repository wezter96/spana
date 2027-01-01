import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { rejectionOf } from "../testing/rejection-of.js";
import { parseWebHierarchy } from "./playwright-parser.js";

const bounds = { x: 1, y: 2, width: 30, height: 40 };
const boundsJson = '"bounds":{"x":0,"y":0,"width":1,"height":1}';
const parseError = (json: string) =>
  rejectionOf(Promise.resolve().then(() => parseWebHierarchy(json)));

describe("Playwright web hierarchy parser laws", () => {
  test("preserves exact scalar, boolean, attribute, role, and empty-children contracts", () => {
    const root = parseWebHierarchy(
      JSON.stringify({
        tag: "div",
        role: "main",
        id: "root",
        text: "hello",
        value: "value",
        accessibilityLabel: "label",
        bounds,
        enabled: false,
        visible: false,
        clickable: false,
        attributes: { href: "/", empty: "", missing: 1, enabled: true },
        children: [],
      }),
    );
    expect(root).toEqual({
      id: "root",
      text: "hello",
      value: "value",
      accessibilityLabel: "label",
      elementType: "main",
      bounds,
      enabled: false,
      visible: false,
      clickable: false,
      attributes: { href: "/", empty: "" },
    });

    const fallback = parseWebHierarchy(
      JSON.stringify({ tag: "section", bounds, value: "", role: 7, children: "malformed" }),
    );
    expect(fallback).toEqual({ elementType: "section", bounds, value: "" });
    expect("children" in fallback).toBe(false);
    const untyped = parseWebHierarchy(JSON.stringify({ bounds }));
    expect("elementType" in untyped).toBe(false);
  });

  test("preserves sibling order and nested children exactly", () => {
    const root = parseWebHierarchy(
      JSON.stringify({
        id: "root",
        bounds,
        children: [
          { id: "a", bounds, children: [{ id: "c", bounds }] },
          { id: "b", bounds },
        ],
      }),
    );
    expect(root.children?.map((child) => child.id)).toEqual(["a", "b"]);
    expect(root.children?.[0]?.children?.map((child: { id?: string }) => child.id)).toEqual(["c"]);
  });

  test("rejects missing, malformed, and non-finite bounds at root or nested nodes", async () => {
    expect(await parseError("{}")).toBe("Invalid web hierarchy node: missing bounds");
    expect(await parseError('{"bounds":[]}')).toBe("Invalid web hierarchy node: missing bounds");
    expect(
      await parseError('{"bounds":{"x":0,"y":0,"width":1,"height":1},"children":[null]}'),
    ).toBe("Invalid web hierarchy node: missing bounds");

    const numericError =
      "Invalid web hierarchy node: bounds must have finite numeric x, y, width, height";
    for (const field of ["x", "y", "width", "height"] as const) {
      const values: Partial<Record<"x" | "y" | "width" | "height", number>> = {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      };
      delete values[field];
      expect(await parseError(JSON.stringify({ bounds: values }))).toBe(numericError);
    }
    for (const boundsPayload of [
      '"bounds":{}',
      '"bounds":{"x":"0","y":0,"width":1,"height":1}',
      '"bounds":{"x":null,"y":0,"width":1,"height":1}',
      '"bounds":{"x":1e999,"y":0,"width":1,"height":1}',
      '"bounds":{"x":0,"y":-1e999,"width":1,"height":1}',
    ]) {
      expect(await parseError(`{${boundsPayload}}`)).toBe(numericError);
      expect(await parseError(`{${boundsJson},"children":[{${boundsPayload}}]}`)).toBe(
        numericError,
      );
    }
  });

  test("parses deeply nested hierarchies iteratively", () => {
    const depth = 20_000;
    const open = `{"id":"n",${boundsJson},"children":[`;
    const leaf = `{"id":"leaf",${boundsJson}}`;
    const root = parseWebHierarchy(`${open.repeat(depth)}${leaf}${"]}".repeat(depth)}`);
    let current = root;
    let traversed = 0;
    while (current.children?.[0]) {
      traversed += 1;
      current = current.children[0];
    }
    expect(traversed).toBe(depth);
    expect(current.id).toBe("leaf");
  });

  test("preserves __proto__ attribute keys as data without polluting prototypes", () => {
    const root = parseWebHierarchy(
      `{${boundsJson},"attributes":{"__proto__":"safe-data","constructor":"ctor"}}`,
    );
    const attributes = root.attributes;
    if (!attributes) throw new Error("expected attributes");
    expect(Object.prototype.hasOwnProperty.call(attributes, "__proto__")).toBe(true);
    expect(attributes["__proto__"]).toBe("safe-data");
    expect(attributes["constructor"]).toBe("ctor");
    expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(attributes, "__proto__")).toMatchObject({
      writable: true,
      configurable: true,
    });
  });

  test("valid scalar bounds and arbitrary string attributes round-trip", () => {
    const finite = fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true });
    fc.assert(
      fc.property(
        finite,
        finite,
        finite,
        finite,
        fc.array(fc.tuple(fc.string(), fc.string()), { maxLength: 8 }),
        (x, y, width, height, pairs) => {
          const attributes: Record<string, string> = {};
          const expected = new Map<string, string>();
          for (const [key, value] of pairs) {
            expected.set(key, value);
            Object.defineProperty(attributes, key, {
              value,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          const root = parseWebHierarchy(
            JSON.stringify({ bounds: { x, y, width, height }, attributes }),
          );
          const jsonNumber = (value: number) => (value === 0 ? 0 : value);
          expect(root.bounds).toEqual({
            x: jsonNumber(x),
            y: jsonNumber(y),
            width: jsonNumber(width),
            height: jsonNumber(height),
          });
          const actual = root.attributes;
          if (!actual) throw new Error("expected attributes");
          expect(Object.keys(actual)).toHaveLength(expected.size);
          for (const [key, value] of expected) {
            expect(Object.prototype.hasOwnProperty.call(actual, key)).toBe(true);
            expect(actual[key]).toBe(value);
          }
        },
      ),
    );
  });
});
