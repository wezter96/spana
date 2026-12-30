import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { Syntax } from "./playwright-syntax.js";

function tokens(syntax: Syntax): string[] {
  return Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
}

describe("playwright syntax scanner laws", () => {
  test("arbitrary input scans without throwing and every token round-trips exactly", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (source) => {
        const syntax = new Syntax(source);
        expect(syntax.source).toBe(source);
        expect(syntax.at(-1)).toBe("");
        expect(syntax.at(syntax.length)).toBe("");
        expect(syntax.offset(syntax.length)).toBe(source.length);
        let previousOffset = -1;
        for (let i = 0; i < syntax.length; i++) {
          const token = syntax.at(i);
          const offset = syntax.offset(i);
          expect(token.length).toBeGreaterThan(0);
          expect(offset).toBeGreaterThan(previousOffset);
          expect(source.startsWith(token, offset)).toBe(true);
          expect(syntax.raw({ start: i, end: i + 1 })).toBe(token);
          previousOffset = offset;
        }
      }),
    );
  });

  test("paired delimiters always point at their matching closer", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (source) => {
        const syntax = new Syntax(source);
        for (let i = 0; i < syntax.length; i++) {
          const close = syntax.close(i);
          if (close < 0) continue;
          const expected = { "(": ")", "[": "]", "{": "}" }[syntax.at(i)];
          if (!expected) throw new Error("paired token was not an opening delimiter");
          expect(syntax.at(close)).toBe(expected);
          expect(close).toBeGreaterThan(i);
          expect(syntax.next(i)).toBe(close + 1);
        }
      }),
    );
  });

  test("nested delimiters pair in outermost-first order", () => {
    const syntax = new Syntax("foo(a, [b, { c: (d) }], e);");
    expect(tokens(syntax)).toEqual([
      "foo",
      "(",
      "a",
      ",",
      "[",
      "b",
      ",",
      "{",
      "c",
      ":",
      "(",
      "d",
      ")",
      "}",
      "]",
      ",",
      "e",
      ")",
      ";",
    ]);
    expect(syntax.close(1)).toBe(17);
    expect(syntax.close(4)).toBe(14);
    expect(syntax.close(7)).toBe(13);
    expect(syntax.close(10)).toBe(12);
    expect(syntax.next(1)).toBe(18);
    expect(syntax.next(2)).toBe(3);
  });

  test("unbalanced and hostile delimiter input stays linear and non-recursive", () => {
    const deep = `${"(".repeat(10_000)}x${")".repeat(10_000)}`;
    const syntax = new Syntax(deep);
    expect(syntax.length).toBe(20_001);
    expect(syntax.close(0)).toBe(20_000);
    expect(syntax.close(9_999)).toBe(10_001);
    expect(() => new Syntax("{".repeat(10_000))).not.toThrow();
    expect(() => new Syntax("}".repeat(10_000))).not.toThrow();
  });

  test("quoted strings honor escapes, flags, and unterminated endings", () => {
    const syntax = new Syntax(String.raw`a('x\'y', "z\\", 'unterminated`);
    expect(tokens(syntax)).toEqual([
      "a",
      "(",
      String.raw`'x\'y'`,
      ",",
      String.raw`"z\\"`,
      ",",
      "'unterminated",
    ]);
  });

  test("regular expressions include flags and character classes while division remains division", () => {
    const regex = new Syntax(String.raw`const x = /a\/[b\/c]+/gi;`);
    expect(tokens(regex)).toEqual(["const", "x", "=", String.raw`/a\/[b\/c]+/gi`, ";"]);

    const division = new Syntax("x / y / z;"); // after identifiers slash is an operator
    expect(tokens(division)).toEqual(["x", "/", "y", "/", "z", ";"]);

    const control = new Syntax("if (x) /re/.test(y);");
    expect(tokens(control)).toContain("/re/");
  });

  test("line endings and unicode line separators terminate regex literals", () => {
    for (const separator of ["\n", "\r", "\u2028", "\u2029"]) {
      const source = `const x = /abc${separator}next();`;
      const syntax = new Syntax(source);
      expect(syntax.at(3)).toBe("/abc");
      expect(tokens(syntax)).toContain("next");
    }
  });

  test("template literals are single raw tokens even with nested expressions", () => {
    const source = "const x = `hello ${fn({ nested: [`${1 + 2}`] })} end`;";
    const syntax = new Syntax(source);
    expect(tokens(syntax)).toEqual([
      "const",
      "x",
      "=",
      "`hello ${fn({ nested: [`${1 + 2}`] })} end`",
      ";",
    ]);
    expect(syntax.raw({ start: 3, end: 4 })).toBe("`hello ${fn({ nested: [`${1 + 2}`] })} end`");
  });

  test("unterminated templates scan to end without throwing", () => {
    const syntax = new Syntax("const x = `unterminated ${fn({a: 1})}");
    expect(syntax.length).toBe(3);
    expect(tokens(syntax)).toEqual(["const", "x", "="]);
  });

  test("comments are skipped as tokens but preserved for render relocation", () => {
    const syntax = new Syntax("// hi\nfoo(/*in*/ 1, //two\n 2);");
    expect(tokens(syntax)).toEqual(["foo", "(", "1", ",", "2", ")", ";"]);
    expect(syntax.parts(1)).toEqual([
      { start: 2, end: 3 },
      { start: 4, end: 5 },
    ]);
    expect(syntax.raw({ start: 2, end: 3 })).toBe("1");
    expect(syntax.raw({ start: 4, end: 5 })).toBe("2");
  });

  test("block and line comments at end of file terminate safely", () => {
    expect(tokens(new Syntax("a//trailing"))).toEqual(["a"]);
    expect(tokens(new Syntax("a/*unterminated"))).toEqual(["a"]);
    expect(tokens(new Syntax("a/*closed*/b"))).toEqual(["a", "b"]);
  });

  test("raw spans preserve original whitespace between tokens", () => {
    const syntax = new Syntax("foo(  one ,\n\ttwo  );");
    expect(syntax.raw({ start: 2, end: 5 })).toBe("one ,\n\ttwo");
    expect(syntax.raw({ start: 2, end: 2 })).toBe("");
    expect(syntax.raw({ start: 5, end: 2 })).toBe("");
  });

  test("parts split only top-level commas", () => {
    const syntax = new Syntax("call(a, fn(b, c), [d, e], { f: g }, h);");
    const parts = syntax.parts(1);
    expect(parts.map((part) => syntax.raw(part))).toEqual([
      "a",
      "fn(b, c)",
      "[d, e]",
      "{ f: g }",
      "h",
    ]);
  });

  test("empty and trailing comma argument positions have exact parts semantics", () => {
    expect(new Syntax("call();").parts(1)).toEqual([]);
    expect(
      new Syntax("call(a,);").parts(1).map((part) => new Syntax("call(a,);").raw(part)),
    ).toEqual(["a"]);
  });

  test("render applies edits in sorted order and preserves untouched source", () => {
    const source = "foo(one, two, three);";
    const syntax = new Syntax(source);
    expect(
      syntax.render([
        { start: 6, end: 7, code: "THREE" },
        { start: 2, end: 3, code: "ONE" },
      ]),
    ).toBe("foo(ONE, two, THREE);");
  });

  test("render moves comments inside replaced calls unless replacement already contains them", () => {
    const source = "// hi\nfoo(/*in*/ 1, //two\n 2);";
    const syntax = new Syntax(source);
    expect(syntax.render([{ start: 1, end: 6, code: "REPLACED" }])).toBe(
      "// hi\nfoo/*in*/\n//two\nREPLACED;",
    );
    expect(syntax.render([{ start: 1, end: 6, code: "REPLACED/*in*/" }])).toBe(
      "// hi\nfoo//two\nREPLACED/*in*/;",
    );
  });

  test("render insertion edits insert at token boundaries without deleting source", () => {
    const syntax = new Syntax("foo(bar);");
    expect(syntax.render([{ start: 2, end: 2, code: "INSERTED " }])).toBe("foo(INSERTED bar);");
    expect(syntax.render([])).toBe("foo(bar);");
  });

  test("regex prefix recognition requires exact prefix tokens", () => {
    expect(tokens(new Syntax("x++ / 2;"))).toEqual(["x", "++", "/", "2", ";"]);
    expect(tokens(new Syntax("inof / 2;"))).toEqual(["inof", "/", "2", ";"]);
    expect(tokens(new Syntax("xreturn / 2;"))).toEqual(["xreturn", "/", "2", ";"]);
    expect(tokens(new Syntax("x==y;"))).toEqual(["x", "=", "=", "y", ";"]);
  });

  test("string literals do not consume following identifier characters as flags", () => {
    expect(tokens(new Syntax("const x='a'bc;"))).toEqual(["const", "x", "=", "'a'", "bc", ";"]);
  });

  test("ordinary strings terminate at newline characters", () => {
    for (const separator of ["\n", "\r"]) {
      const syntax = new Syntax(`const x = 'abc${separator}next();`);
      expect(syntax.at(3)).toBe("'abc");
      expect(tokens(syntax)).toContain("next");
    }
  });

  test("unescaped slashes inside regex character classes do not close the literal", () => {
    const syntax = new Syntax("const x = /[a/]+/g;");
    expect(syntax.at(3)).toBe("/[a/]+/g");
  });

  test("a regex at the start of a file is still a regex", () => {
    expect(tokens(new Syntax("/a/g;"))).toEqual(["/a/g", ";"]);
  });

  test("template escapes do not close text or open interpolation", () => {
    const syntax = new Syntax("const x = `a\\`b \\$notInterpolation`;");
    expect(tokens(syntax)).toEqual(["const", "x", "=", "`a\\`b \\$notInterpolation`", ";"]);
  });

  test("a dollar not followed by a brace remains template text", () => {
    const syntax = new Syntax("const x = `price $usd end`;");
    expect(syntax.at(3)).toBe("`price $usd end`");
  });

  test("slash after a template literal is division, not a regex", () => {
    expect(tokens(new Syntax("`x` / 2;"))).toEqual(["`x`", "/", "2", ";"]);
  });

  test("block comment terminators cannot overlap the opening delimiter", () => {
    expect(tokens(new Syntax("/*/x*/after"))).toEqual(["after"]);
  });

  test("closing ordinary call parentheses does not make a following slash a regex", () => {
    expect(tokens(new Syntax("foo() / 2;"))).toEqual(["foo", "(", ")", "/", "2", ";"]);
    expect(tokens(new Syntax("if (x) /re/.test(y);"))).toContain("/re/");
    expect(tokens(new Syntax("while (x) /re/.test(y);"))).toContain("/re/");
    expect(tokens(new Syntax("for (;;) /re/.test(y);"))).toContain("/re/");
    expect(tokens(new Syntax("with (x) /re/.test(y);"))).toContain("/re/");
    expect(tokens(new Syntax("xif (y) / 2;"))).toContain("/");
  });

  test("keywords used as property names do not enable regex scanning", () => {
    expect(tokens(new Syntax("obj.return / 2;"))).toEqual(["obj", ".", "return", "/", "2", ";"]);
  });

  test("render insertion after whitespace does not duplicate the gap", () => {
    const syntax = new Syntax("foo(  bar);");
    expect(syntax.render([{ start: 2, end: 2, code: "INSERTED " }])).toBe("foo(  INSERTED bar);");
  });

  test("render ordering is deterministic for edits with equal starts", () => {
    const syntax = new Syntax("foo(one);");
    expect(
      syntax.render([
        { start: 2, end: 3, code: "INNER" },
        { start: 2, end: 2, code: "OUTER" },
      ]),
    ).toBe("foo(OUTERINNER);");
  });

  test("operator tokens needed by migration rewrites scan exactly", () => {
    const syntax = new Syntax("a=>b; x++; y--; obj?.key ?? value;");
    expect(tokens(syntax)).toEqual([
      "a",
      "=>",
      "b",
      ";",
      "x",
      "++",
      ";",
      "y",
      "--",
      ";",
      "obj",
      "?",
      ".",
      "key",
      "?",
      "?",
      "value",
      ";",
    ]);
  });
});
