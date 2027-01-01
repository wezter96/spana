import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { decodeNativeXmlJson } from "./native-accel.js";

describe("decodeNativeXmlJson boundaries", () => {
  test("invalid JSON and non-array roots yield nothing", () => {
    expect(decodeNativeXmlJson("not json")).toEqual([]);
    expect(decodeNativeXmlJson("{}")).toEqual([]);
    expect(decodeNativeXmlJson('"str"')).toEqual([]);
    expect(decodeNativeXmlJson("")).toEqual([]);
    expect(decodeNativeXmlJson("[]")).toEqual([]);
  });

  test("items without a string tagName are dropped, valid ones kept", () => {
    const json = JSON.stringify([
      { tagName: "div" },
      { noTag: true },
      { tagName: 42 },
      "garbage",
      null,
      { tagName: "span" },
    ]);
    expect(decodeNativeXmlJson(json).map((n) => n.tagName)).toEqual(["div", "span"]);
  });

  test("non-string attr values are dropped; attrs do not inherit Object.prototype", () => {
    const json = JSON.stringify([
      { tagName: "x", attrs: { good: "1", num: 2, nested: {}, nil: null, ok: "2" } },
    ]);
    const [node] = decodeNativeXmlJson(json);
    expect(node?.attrs).toEqual({ good: "1", ok: "2" });
    expect(Object.keys(node?.attrs ?? {}).toSorted((a, b) => (a < b ? -1 : 1))).toEqual([
      "good",
      "ok",
    ]);
  });

  test("__proto__ attr keys are stored as data, never mutating the prototype chain", () => {
    const json = JSON.stringify([{ tagName: "x", attrs: { __proto__: "polluted" } }]);
    const [node] = decodeNativeXmlJson(json);
    expect(node?.attrs["__proto__" as keyof typeof node.attrs]).toBeDefined();
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(Object.getPrototypeOf(node?.attrs ?? {}) === Object.prototype).toBe(true);
  });

  test("children missing tagName or non-array children are skipped", () => {
    const json = JSON.stringify([
      {
        tagName: "root",
        children: [{ tagName: "kid" }, { broken: true }, 42],
      },
      { tagName: "odd", children: "not-an-array" },
    ]);
    const [root, odd] = decodeNativeXmlJson(json);
    expect(root?.children.map((c) => c.tagName)).toEqual(["kid"]);
    expect(odd?.children).toEqual([]);
  });

  test("deep nesting parses iteratively without overflow", () => {
    let node: Record<string, unknown> = { tagName: "leaf" };
    for (let i = 0; i < 5000; i++) node = { tagName: `n${i}`, children: [node] };
    const [root] = decodeNativeXmlJson(JSON.stringify([node]));
    let depth = 0;
    let cursor = root;
    while (cursor && cursor.children.length > 0) {
      depth++;
      cursor = cursor.children[0];
    }
    expect(depth).toBe(5000);
    expect(cursor?.tagName).toBe("leaf");
  });

  test("attrs on nested children attach to their own node", () => {
    const json = JSON.stringify([
      { tagName: "a", attrs: { x: "root" }, children: [{ tagName: "b", attrs: { x: "kid" } }] },
    ]);
    const [root] = decodeNativeXmlJson(json);
    expect(root?.attrs["x"]).toBe("root");
    expect(root?.children[0]?.attrs["x"]).toBe("kid");
  });
});

describe("decodeNativeXmlJson laws", () => {
  const treeArb = fc.letrec((tie) => ({
    node: fc.record({
      tagName: fc.string(),
      attrs: fc.option(fc.dictionary(fc.string(), fc.string()), { nil: undefined }),
      children: fc.option(
        fc.oneof({ depthSize: "small" }, fc.constant([]), fc.array(tie("node"))),
        { nil: undefined },
      ),
    }),
  }));

  test("arbitrary well-formed trees survive the round trip with shape intact", () => {
    fc.assert(
      fc.property(fc.array(treeArb.node, { maxLength: 4 }), (trees) => {
        const out = decodeNativeXmlJson(JSON.stringify(trees));
        expect(out).toHaveLength(trees.length);
        for (const [i, input] of trees.entries()) {
          const node = out[i];
          expect(node?.tagName).toBe(input.tagName);
          const expectedAttrs = Object.fromEntries(
            Object.entries(input.attrs ?? {}).filter(([, v]) => typeof v === "string"),
          );
          expect({ ...node?.attrs }).toEqual({ ...expectedAttrs });
          const expectedKids = (input.children ?? []).length;
          expect(node?.children).toHaveLength(expectedKids);
        }
      }),
    );
  });

  test("arbitrary garbage input never throws", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        decodeNativeXmlJson(input);
      }),
    );
  });

  test("output length never exceeds input array length", () => {
    fc.assert(
      fc.property(fc.array(fc.jsonValue(), { maxLength: 8 }), (items) => {
        const out = decodeNativeXmlJson(JSON.stringify(items));
        expect(out.length).toBeLessThanOrEqual(items.length);
      }),
    );
  });
});
