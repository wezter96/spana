import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseAttributes, tokenizeXML, type RawNode } from "./xml-tokenizer.js";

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
    const mode = style[i++ % style.length] ?? 0;
    const cp = ch.codePointAt(0) ?? 0;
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

describe("tokenizeXML edge cases", () => {
  const one = (inner: string) => tokenizeXML(`<hierarchy>${inner}</hierarchy>`, "hierarchy");
  const attrsOf = (inner: string) => ({ ...one(inner)[0]?.attrs });

  test("decodes every named and numeric entity", () => {
    expect(attrsOf(`<a v="&amp;&lt;&gt;&quot;&apos;&#65;&#x42;&#x1F600;"/>`)).toEqual({
      v: `&<>"'AB😀`,
    });
    expect(attrsOf(`<a v="&#x10FFFF;&#1114111;"/>`)).toEqual({
      v: `${String.fromCodePoint(0x10ffff)}${String.fromCodePoint(0x10ffff)}`,
    });
  });
  test("tokenizer whitespace includes ASCII controls and Unicode separator boundaries", () => {
    for (const separator of [
      "\t",
      "\n",
      "\r",
      "\v",
      "\f",
      " ",
      "\u00a0",
      "\u2000",
      "\u200a",
      "\u3000",
    ]) {
      const parsed = tokenizeXML(
        `<hierarchy>${separator}<a${separator}k="v"${separator}/>${separator}</hierarchy>`,
        "hierarchy",
      );
      expect(parsed).toEqual([{ tagName: "a", attrs: { k: "v" }, children: [] }]);
    }
  });
  test("leaves unknown and out-of-range entities as text", () => {
    expect(attrsOf(`<a v="&nbsp; &#99999999; &#x110000; &#X41; &amp"/>`)).toEqual({
      v: "&nbsp; &#99999999; &#x110000; &#X41; &amp",
    });
  });
  test("quoted > and /> inside a value do not end the tag", () => {
    expect(one(`<a v="x>y" w='a/>b' k="1"><b/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: { v: "x>y", w: "a/>b", k: "1" },
        children: [{ tagName: "b", attrs: {}, children: [] }],
      },
    ]);
  });
  test("comments, declarations and text between children are skipped", () => {
    expect(one(`<a> text <!-- c --><?pi x?><b/> more <c></c></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [
          { tagName: "b", attrs: {}, children: [] },
          { tagName: "c", attrs: {}, children: [] },
        ],
      },
    ]);
  });
  test("anything after the closing wrapper is ignored", () => {
    expect(tokenizeXML(`<hierarchy><a/></hierarchy><b/>`, "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });
  test("roots without a wrapper still parse, and comments at the top are skipped", () => {
    expect(tokenizeXML(`<!-- x --><?xml?>\n<a/>\n<b k="v"></b>`, "AppiumAUT")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
      { tagName: "b", attrs: { k: "v" }, children: [] },
    ]);
  });
  test("truncated input returns what was parsed so far", () => {
    expect(one(`<a k="v"><b/>`.slice(0))).toEqual([
      { tagName: "a", attrs: { k: "v" }, children: [{ tagName: "b", attrs: {}, children: [] }] },
    ]);
    expect(tokenizeXML(`<hierarchy><a k="v"`, "hierarchy")).toEqual([
      { tagName: "a", attrs: { k: "v" }, children: [] },
    ]);
    expect(tokenizeXML(`<hierarchy`, "hierarchy")).toEqual([]);
    expect(tokenizeXML(`<hierarchy><a></`, "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
    expect(tokenizeXML(`<hierarchy><a><!-- open`, "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });
  test("a closing tag with spaces still closes its parent", () => {
    expect(one(`<a><b></b ></a ><c/>`)).toEqual([
      { tagName: "a", attrs: {}, children: [{ tagName: "b", attrs: {}, children: [] }] },
      { tagName: "c", attrs: {}, children: [] },
    ]);
  });

  test("constructor, prototype and __proto__ attribute names stay ordinary data", () => {
    const parsed = one(`<a __proto__="x" constructor="y" prototype="z"/>`)[0];
    expect(Object.entries(parsed?.attrs ?? {})).toEqual([
      ["__proto__", "x"],
      ["constructor", "y"],
      ["prototype", "z"],
    ]);
    expect(Object.getPrototypeOf(parsed?.attrs)).toBeNull();
  });

  test("single-quoted attributes round-trip with entity decoding", () => {
    expect(parseAttributes(`a='x' b="y" c='&amp;&lt;' d='has "double" quotes'`)).toMatchObject({
      a: "x",
      b: "y",
      c: "&<",
      d: 'has "double" quotes',
    });
    expect(one(`<a single='1' double="2"/>`)).toEqual([
      { tagName: "a", attrs: { single: "1", double: "2" }, children: [] },
    ]);
  });

  test("numeric entities in the surrogate range stay literal", () => {
    expect(parseAttributes('v="&#xD800;&#55296;&#xDFFF;&#xE000;"')).toMatchObject({
      v: `&#xD800;&#55296;&#xDFFF;${String.fromCodePoint(0xe000)}`,
    });
  });

  test("leading text is skipped before the first root node", () => {
    expect(tokenizeXML("leading text <a/> trailing", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("comment, processing-instruction, and CDATA payloads may contain markup brackets", () => {
    expect(one(`<a><!-- > <b/> --><c/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "c", attrs: {}, children: [] }],
      },
    ]);
    expect(one(`<a><?pi > <b/> ?><c/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "c", attrs: {}, children: [] }],
      },
    ]);
    expect(one(`<a><![CDATA[ > <b/> ]]><c/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "c", attrs: {}, children: [] }],
      },
    ]);
  });

  test("doctype and unterminated special sections do not hide following roots", () => {
    expect(tokenizeXML("<!DOCTYPE html><a/>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
    expect(tokenizeXML('<?xml version="1.0"?><a/>', "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
    expect(tokenizeXML("<hierarchy><a><![CDATA[open</a><b/></hierarchy>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("consecutive special sections each consume only their own terminator", () => {
    expect(one(`<a><?one?><?two?><!--first--><!--second--><b/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "b", attrs: {}, children: [] }],
      },
    ]);
  });

  test("markup-looking text immediately before special terminators stays payload text", () => {
    expect(one(`<a><!--<b>--><c/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "c", attrs: {}, children: [] }],
      },
    ]);
    expect(one(`<a><![CDATA[<b>]]><c/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "c", attrs: {}, children: [] }],
      },
    ]);
    expect(one(`<a><?pi <b?><c/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "c", attrs: {}, children: [] }],
      },
    ]);
  });

  test("leading whitespace before the document still reaches the first root", () => {
    expect(tokenizeXML(" \n\t<a/>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("leading text that resembles wrapper markup is still only text", () => {
    expect(tokenizeXML("x/hierarchy <a/>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
    expect(tokenizeXML("xhierarchy <a/>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("slashes in text and repeated closers are not structural markup", () => {
    expect(one(`<a>x/<b/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "b", attrs: {}, children: [] }],
      },
    ]);
    expect(one(`<a>><b/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "b", attrs: {}, children: [] }],
      },
    ]);
  });

  test("consecutive CDATA and declaration sections advance independently", () => {
    expect(one(`<a><![CDATA[1]]><![CDATA[2]]><b/></a>`)).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "b", attrs: {}, children: [] }],
      },
    ]);
    expect(tokenizeXML("<!A><!B><a/>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("an unterminated processing instruction consumes the rest of the input", () => {
    expect(tokenizeXML("<hierarchy><a><?pi<b/></a></hierarchy>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("a malformed slash inside an opener is not self-closing without a greater-than sign", () => {
    expect(tokenizeXML(`<hierarchy><a/<b k="v"></hierarchy>`, "hierarchy")).toEqual([
      { tagName: "a", attrs: { k: "v" }, children: [] },
    ]);
  });

  test("deep nesting parses without exhausting the call stack", () => {
    const depth = 20_000;
    const xml = `<hierarchy>${"<a>".repeat(depth)}${"</a>".repeat(depth)}</hierarchy>`;
    const roots = tokenizeXML(xml, "hierarchy");
    expect(roots).toHaveLength(1);
    let current = roots[0];
    let counted = 0;
    while (current) {
      counted++;
      current = current.children[0];
    }
    expect(counted).toBe(depth);
  });
});

describe("tokenizeXML adversarial boundary contracts", () => {
  test("whitespace lookalikes do not separate tags and attributes", () => {
    for (const separator of ["\x08", "\x0e", "\x1f", "\x7f", "\u200b", "\u00a1"]) {
      const parsed = tokenizeXML(`<hierarchy><a${separator}k="v"/></hierarchy>`, "hierarchy");
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.attrs).toEqual({});
      expect(parsed[0]?.tagName).not.toBe("a");
    }
    for (const separator of ["\u2001", "\u2009", "\ufeff"]) {
      expect(
        tokenizeXML(`<hierarchy>${separator}<a${separator}/></hierarchy>`, "hierarchy"),
      ).toEqual([{ tagName: "a", attrs: {}, children: [] }]);
    }
  });

  test("attribute names accept digit, underscore, and hyphen edges", () => {
    expect(parseAttributes('a0="x" a9="y" 0a="z" _="u" -="h" A-Z_9="m"')).toMatchObject({
      a0: "x",
      a9: "y",
      "0a": "z",
      _: "u",
      "-": "h",
      "A-Z_9": "m",
    });
  });

  test("unterminated or malformed attributes stop without losing earlier attributes", () => {
    expect(parseAttributes('ok="1" bad="unterminated')).toMatchObject({ ok: "1" });
    expect(parseAttributes('ok="1" bad=')).toMatchObject({ ok: "1" });
    expect(parseAttributes('ok="1" bad="')).toMatchObject({ ok: "1" });
    expect(parseAttributes('a="x" b="y"')).toMatchObject({ a: "x", b: "y" });
    expect(Object.entries(parseAttributes('a "x"'))).toEqual([]);
    expect(Object.entries(parseAttributes('a=x"'))).toEqual([]);
    expect(Object.entries(parseAttributes('a!"x"'))).toEqual([]);
    expect(parseAttributes('a="x"b="y"')).toMatchObject({ a: "x", b: "y" });
  });

  test("numeric entities include zero and reject only out-of-range Unicode scalar values", () => {
    expect(parseAttributes('v="&#0;&#x0;&#x10ffff;&#x110000;"')).toMatchObject({
      v: `${String.fromCodePoint(0)}${String.fromCodePoint(0)}${String.fromCodePoint(0x10ffff)}&#x110000;`,
    });
  });

  test("truncated tag openers, self-closing slashes, and closing tags terminate predictably", () => {
    expect(tokenizeXML("<", "hierarchy")).toEqual([]);
    expect(tokenizeXML("<a", "hierarchy")).toEqual([{ tagName: "a", attrs: {}, children: [] }]);
    expect(tokenizeXML("<a/", "hierarchy")).toEqual([{ tagName: "a", attrs: {}, children: [] }]);
    expect(tokenizeXML("</", "hierarchy")).toEqual([]);
    expect(tokenizeXML("<hierarchy><a></</hierarchy>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("nested processing instructions and unclosed comments do not become child nodes", () => {
    expect(tokenizeXML("<hierarchy><a><?pi?><b/></a></hierarchy>", "hierarchy")).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "b", attrs: {}, children: [] }],
      },
    ]);
    expect(tokenizeXML("<hierarchy><a><!--x<b/></a></hierarchy>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("ordinary top-level tag names ending in markup sigils are still nodes", () => {
    expect(tokenizeXML("<x?><a/>", "hierarchy")).toEqual([
      { tagName: "x?", attrs: {}, children: [{ tagName: "a", attrs: {}, children: [] }] },
    ]);
    expect(tokenizeXML("<x!><a/>", "hierarchy")).toEqual([
      { tagName: "x!", attrs: {}, children: [{ tagName: "a", attrs: {}, children: [] }] },
    ]);
  });

  test("unknown top-level closing tags are skipped without null roots", () => {
    expect(tokenizeXML("</other><a/>", "hierarchy")).toEqual([
      { tagName: "a", attrs: {}, children: [] },
    ]);
  });

  test("mismatched nested closing tags preserve already opened child structure", () => {
    expect(tokenizeXML("<hierarchy><a><b></a></b><c/></hierarchy>", "hierarchy")).toEqual([
      {
        tagName: "a",
        attrs: {},
        children: [{ tagName: "b", attrs: {}, children: [] }],
      },
      { tagName: "c", attrs: {}, children: [] },
    ]);
  });
});

describe("valid XML tokenization boundaries", () => {
  test("attributes permit whitespace around equals", () => {
    expect(parseAttributes("a = \"x\"\tb\t=\t'y'")).toMatchObject({ a: "x", b: "y" });
  });

  test("unquoted attribute lookalikes remain malformed", () => {
    expect(Object.entries(parseAttributes("a=xabcx b==y"))).toEqual([]);
  });

  test("wrapper attributes may contain quoted greater-than signs without exposing their text as markup", () => {
    expect(tokenizeXML('<hierarchy rotation="0><bad/>"><good/></hierarchy>', "hierarchy")).toEqual([
      { tagName: "good", attrs: {}, children: [] },
    ]);
  });

  test("generated valid attributes round-trip with optional whitespace around equals", () => {
    const ws = fc.constantFrom("", " ", "\t", "\n");
    fc.assert(
      fc.property(attrName, attrValue, ws, ws, (key, value, beforeEq, afterEq) => {
        const serialized = `${key}${beforeEq}=${afterEq}"${escape(value, [0])}"`;
        expect(parseAttributes(serialized)[key]).toBe(value);
      }),
    );
  });
});
