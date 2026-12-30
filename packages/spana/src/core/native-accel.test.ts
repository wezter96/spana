import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { decodeNativeXmlJson, type NativeXmlRawNode } from "./native-accel.js";

describe("decodeNativeXmlJson", () => {
  test("parses deep native trees iteratively", () => {
    let node: Record<string, unknown> = { tagName: "leaf", attrs: {}, children: [] };
    for (let i = 0; i < 5_000; i++) node = { tagName: `n${i}`, attrs: {}, children: [node] };
    const parsed = decodeNativeXmlJson(JSON.stringify([node]));
    let depth = 0;
    for (let cur = parsed[0]; cur; cur = cur.children[0]) depth++;
    expect(depth).toBe(5_001);
  });

  test("preserves hostile enumerable attribute keys", () => {
    const raw = [{ tagName: "node", attrs: JSON.parse('{"__proto__":"safe","constructor":"c"}') }];
    const attrs = decodeNativeXmlJson(JSON.stringify(raw))[0]?.attrs;
    expect(Object.getOwnPropertyDescriptor(attrs, "__proto__")?.value).toBe("safe");
    expect(attrs?.["constructor"]).toBe("c");
  });

  test("drops malformed roots and children without dropping valid siblings", () => {
    const parsed = decodeNativeXmlJson(
      JSON.stringify([
        null,
        { tagName: "root", attrs: { ok: "1", bad: 2 }, children: [{}, { tagName: "child" }] },
      ]),
    );
    expect(parsed).toEqual([
      {
        tagName: "root",
        attrs: { ok: "1" },
        children: [{ tagName: "child", attrs: {}, children: [] }],
      },
    ]);
  });

  test("returns empty output for malformed JSON and non-array payloads", () => {
    expect(decodeNativeXmlJson("{")).toEqual([]);
    expect(decodeNativeXmlJson('{"tagName":"root"}')).toEqual([]);
  });

  test("law: valid native node trees round-trip structurally", () => {
    type RawNode = { tagName: string; attrs: Record<string, string>; children: RawNode[] };
    const node: fc.Arbitrary<RawNode> = fc.letrec<{ node: RawNode }>((tie) => ({
      node: fc.record({
        tagName: fc.string(),
        attrs: fc.dictionary(fc.string(), fc.string()),
        children: fc.oneof(
          { depthSize: "small" },
          fc.constant<RawNode[]>([]),
          fc.array(tie("node"), { maxLength: 3 }),
        ),
      }),
    })).node;
    fc.assert(
      fc.property(node, (raw) => {
        const parsed: NativeXmlRawNode[] = decodeNativeXmlJson(JSON.stringify([raw]));
        expect(parsed).toEqual([raw]);
      }),
    );
  });
});
