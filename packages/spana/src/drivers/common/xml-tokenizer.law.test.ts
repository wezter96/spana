import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { tokenizeXML, type RawNode } from "./xml-tokenizer.js";

// Page-source XML as UiAutomator2 / WDA write it: nested tags, attributes only, values escaped.
const tagName = fc.stringMatching(/^[A-Za-z][A-Za-z0-9.]{0,20}$/);
const attrName = fc.oneof(fc.stringMatching(/^[a-z][a-zA-Z-]{0,12}$/), fc.constant("__proto__"));
const attrValue = fc.string({ unit: "grapheme", maxLength: 30 });

const node: fc.Arbitrary<RawNode> = fc.letrec<{ node: RawNode }>((tie) => ({
  node: fc.record({
    tagName,
    attrs: fc.dictionary(attrName, attrValue, { maxKeys: 5 }),
    // oneof with depthSize: a plain recursive fc.array overflows bun's stack.
    children: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.constant<RawNode[]>([]),
      fc.array(tie("node"), { maxLength: 3 }),
    ),
  }),
})).node;

/** Escape each code point as a raw char, a decimal or a hex reference: the parser must decode all three. */
function escape(value: string, style: number[]): string {
  let i = 0;
  let out = "";
  for (const ch of value) {
    const mode = style[i++ % style.length]!;
    const cp = ch.codePointAt(0)!;
    if (mode === 1) out += `&#${cp};`;
    else if (mode === 2) out += `&#x${cp.toString(16)};`;
    else if (ch === "&") out += "&amp;";
    else if (ch === "<") out += "&lt;";
    else if (ch === ">") out += "&gt;";
    else if (ch === '"') out += "&quot;";
    else out += ch;
  }
  return out;
}

function serialize(n: RawNode, style: number[], pretty: boolean): string {
  const attrs = Object.entries(n.attrs)
    .map(([k, v]) => ` ${k}="${escape(v, style)}"`)
    .join("");
  const sep = pretty ? "\n  " : "";
  if (n.children.length === 0) return `<${n.tagName}${attrs}/>`;
  return `<${n.tagName}${attrs}>${sep}${n.children.map((c) => serialize(c, style, pretty)).join(sep)}${sep}</${n.tagName}>`;
}

describe("tokenizeXML laws", () => {
  test("serialize → tokenize gives back the same tree", () => {
    fc.assert(
      fc.property(
        fc.array(node, { minLength: 1, maxLength: 3 }),
        fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (roots, style, pretty) => {
          const xml = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">${roots
            .map((r) => serialize(r, style, pretty))
            .join(pretty ? "\n" : "")}</hierarchy>`;
          expect(tokenizeXML(xml, "hierarchy")).toEqual(roots);
        },
      ),
    );
  });

  test("ends without a throw on arbitrary text (a hang here times the test out)", () => {
    const soup = fc
      .array(fc.constantFrom("<", ">", "/", "a", " ", '"', "?", "!", "hierarchy", "=", "x"), {
        maxLength: 60,
      })
      .map((a) => a.join(""));
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 200 }), soup), (xml) => {
        tokenizeXML(xml, "hierarchy");
      }),
    );
  });
});

test("text inside a tag does not hang the tokenizer (found by the law above)", () => {
  expect(tokenizeXML("T l~<>By", "hierarchy")).toEqual([{ tagName: "", attrs: {}, children: [] }]);
  expect(tokenizeXML("<!/", "hierarchy")).toEqual([]);
});
