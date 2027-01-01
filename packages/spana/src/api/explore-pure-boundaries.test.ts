import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { isNonAppChange, summarizeElementTree, safeLink } from "./explore.js";
import type { Element } from "../schemas/element.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function el(overrides: Record<string, unknown> = {}): Element {
  return uncheckedCast<Element>({
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    ...overrides,
  });
}

describe("isNonAppChange classification boundaries", () => {
  test("an empty file list is vacuously a non-app change", () => {
    expect(isNonAppChange([])).toBe(true);
  });

  test("markdown extensions match only lowercase at the very end", () => {
    expect(isNonAppChange(["README.md"])).toBe(true);
    expect(isNonAppChange(["README.MD"])).toBe(false);
    expect(isNonAppChange(["notes.md.bak"])).toBe(false);
    expect(isNonAppChange(["guide.mdx"])).toBe(true);
    expect(isNonAppChange(["guide.txt"])).toBe(true);
  });

  test("docs and test directories match at any depth but need a trailing slash", () => {
    expect(isNonAppChange(["docs/a.ts"])).toBe(true);
    expect(isNonAppChange(["deeply/nested/docs/a.ts"])).toBe(true);
    expect(isNonAppChange(["src/docsify/a.ts"])).toBe(false);
    expect(isNonAppChange(["x/tests/y.ts"])).toBe(true);
    expect(isNonAppChange(["x/contest/y.ts"])).toBe(false);
  });

  test("test and spec suffixes match across script extensions", () => {
    for (const file of [
      "a.test.ts",
      "a.test.tsx",
      "a.test.js",
      "a.test.jsx",
      "a.spec.ts",
      "a.flow.ts",
      "a.test.mts",
    ]) {
      expect(isNonAppChange([file])).toBe(true);
    }
    expect(isNonAppChange(["a.testts"])).toBe(false);
    expect(isNonAppChange(["a.test.py"])).toBe(false);
  });

  test("a single app file anywhere flips the verdict", () => {
    expect(isNonAppChange(["docs/a.md", "docs/b.md", "src/app.ts"])).toBe(false);
  });
});

describe("safeLink injection boundaries", () => {
  const origin = "http://localhost:3000";

  test("protocol-relative URLs to other hosts are refused", () => {
    expect(safeLink("//evil.example/x", origin)).toBeUndefined();
  });

  test("protocol-relative URLs to the same host are accepted", () => {
    expect(safeLink("//localhost:3000/x", origin)).toBe("http://localhost:3000/x");
  });

  test("trailing-dot host lookalikes are different origins", () => {
    expect(safeLink("http://localhost:3000./x", origin)).toBeUndefined();
  });

  test("non-string inputs are always refused", () => {
    for (const input of [42, null, {}, ["/x"], undefined]) {
      expect(safeLink(uncheckedCast<never>(input), origin)).toBeUndefined();
    }
  });

  test("userinfo does not smuggle another host", () => {
    expect(safeLink("http://localhost:3000@evil.example/", origin)).toBeUndefined();
  });

  test("arbitrary strings never throw", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        safeLink(input, origin);
      }),
    );
  });
});

describe("summarizeElementTree formatting boundaries", () => {
  test("text truncates at exactly 60 characters", () => {
    const long = "x".repeat(70);
    const out = summarizeElementTree(el({ text: long }));
    expect(out).toContain("x".repeat(60));
    expect(out).not.toContain("x".repeat(61));
  });

  test("label is dropped when identical to text but kept when different", () => {
    const same = summarizeElementTree(el({ text: "hi", accessibilityLabel: "hi" }));
    expect(same.match(/"hi"/g)).toHaveLength(1);
    const diff = summarizeElementTree(el({ text: "hi", accessibilityLabel: "bye" }));
    expect(diff).toContain('"hi"');
    expect(diff).toContain('"bye"');
  });

  test("id falls back to resourceId; id wins when both exist", () => {
    expect(summarizeElementTree(el({ resourceId: "res" }))).toContain('id="res"');
    expect(summarizeElementTree(el({ id: "real", resourceId: "res" }))).toContain('id="real"');
  });

  test("disabled marker appears only when enabled is explicitly false", () => {
    expect(summarizeElementTree(el({ text: "a", enabled: false }))).toContain("disabled");
    expect(summarizeElementTree(el({ text: "a", enabled: true }))).not.toContain("disabled");
    expect(summarizeElementTree(el({ text: "a" }))).not.toContain("disabled");
  });

  test("kind prefers elementType over role over the node default", () => {
    expect(summarizeElementTree(el({ text: "a", elementType: "button", role: "x" }))).toMatch(
      /^button/,
    );
    expect(summarizeElementTree(el({ text: "a", role: "link" }))).toMatch(/^link/);
    expect(summarizeElementTree(el({ text: "a" }))).toMatch(/^node/);
  });

  test("depth indentation caps at 6 levels", () => {
    let deep = el({ text: "leaf" });
    for (let i = 0; i < 10; i++) {
      deep = el({ text: `d${i}`, children: [deep] });
    }
    const out = summarizeElementTree(deep);
    const lines = out.split("\n");
    const leafLine = lines[lines.length - 1]!;
    // depth 10 must still indent at the level-6 maximum of 12 spaces
    expect(leafLine.startsWith(" ".repeat(12))).toBe(true);
    expect(leafLine.startsWith(" ".repeat(13))).toBe(false);
  });

  test("attribute-less nodes produce no line but their children are still traversed", () => {
    const tree = el({ children: [el({ text: "visible" })] });
    const out = summarizeElementTree(tree);
    expect(out).toBe('  node text="visible"');
  });

  test("max line count is respected", () => {
    const children = Array.from({ length: 10 }, (_, i) => el({ text: `c${i}` }));
    const out = summarizeElementTree(el({ children }), 3);
    expect(out.split("\n")).toHaveLength(3);
  });

  test("children are visited in document order", () => {
    const tree = el({ children: [el({ text: "first" }), el({ text: "second" })] });
    const out = summarizeElementTree(tree);
    expect(out.indexOf("first")).toBeLessThan(out.indexOf("second"));
  });
});
