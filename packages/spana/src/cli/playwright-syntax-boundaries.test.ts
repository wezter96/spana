import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { Syntax } from "./playwright-syntax.js";

describe("Syntax tokenization boundaries", () => {
  test("empty and whitespace-only sources yield zero tokens", () => {
    expect(new Syntax("").length).toBe(0);
    expect(new Syntax("  \n\t  ").length).toBe(0);
  });

  test("simple statements tokenize in order with source offsets", () => {
    const syntax = new Syntax("foo(bar);");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toEqual(["foo", "(", "bar", ")", ";"]);
    expect(syntax.offset(0)).toBe(0);
    expect(syntax.offset(1)).toBe(3);
  });

  test("regex after an assignment is one literal token including flags", () => {
    const syntax = new Syntax("const re = /ab+c/gi;");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toContain("/ab+c/gi");
  });

  test("regex character classes swallow slashes and escaped brackets", () => {
    const syntax = new Syntax("const r = /[/\\]/]+/;");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toContain("/[/\\]/]+/");
  });

  test("division after an identifier is an operator, not a regex", () => {
    const syntax = new Syntax("a / b / c");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toEqual(["a", "/", "b", "/", "c"]);
  });

  test("regex after return/typeof keywords is a literal", () => {
    const syntax = new Syntax("return /x/;");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toContain("/x/");
  });

  test("unterminated string consumes to end without throwing", () => {
    const syntax = new Syntax("x = 'abc");
    expect(syntax.length).toBeGreaterThan(0);
  });

  test("strings with escaped quotes stay one token", () => {
    const syntax = new Syntax(`'a\\'b'`);
    expect(syntax.at(0)).toBe(`'a\\'b'`);
  });

  test("template interpolation suppresses inner tokens until close", () => {
    const syntax = new Syntax("`a${b(c)}d`");
    expect(syntax.length).toBe(1);
    expect(syntax.at(0)).toBe("`a${b(c)}d`");
  });

  test("nested template literals inside interpolation stay inside the outer token", () => {
    const syntax = new Syntax("`x${`y${z}`}w` + 1");
    expect(syntax.at(0)).toBe("`x${`y${z}`}w`");
  });

  test("unterminated template consumes the rest without throwing", () => {
    const syntax = new Syntax("`abc${def");
    expect(syntax.length).toBeLessThanOrEqual(1);
  });

  test("line comments produce no tokens; block comments likewise", () => {
    const syntax = new Syntax("a // hidden\nb /* also hidden */ c");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toEqual(["a", "b", "c"]);
  });

  test("unterminated block comment swallows the rest", () => {
    const syntax = new Syntax("a /* never closed b c");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toEqual(["a"]);
  });
});

describe("Syntax literal termination boundaries", () => {
  test("a raw newline terminates a single-quoted string (error recovery)", () => {
    const syntax = new Syntax("x = 'ab\ncd'");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens[2]).toBe("'ab");
    expect(tokens).toContain("cd");
  });

  test("regex never spans a newline", () => {
    const syntax = new Syntax("x = /ab\ncd");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens[2]).toBe("/ab");
  });

  test("regex after an open paren is a literal", () => {
    const syntax = new Syntax("f(/x/);");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toContain("/x/");
  });

  test("regex after a comma is a literal", () => {
    const syntax = new Syntax("f(a, /y/);");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toContain("/y/");
  });

  test("slash after a close paren of a call is division", () => {
    const syntax = new Syntax("f() / g");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toEqual(["f", "(", ")", "/", "g"]);
  });

  test("slash after a number is division", () => {
    const syntax = new Syntax("10 / 2");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toEqual(["10", "/", "2"]);
  });

  test("regex after typeof keyword is a literal", () => {
    const syntax = new Syntax("typeof /z/");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens).toContain("/z/");
  });

  test("escaped backslash before quote does not end the string early", () => {
    const syntax = new Syntax(`'a\\\\'`);
    expect(syntax.at(0)).toBe(`'a\\\\'`);
  });

  test("carriage return also terminates a string", () => {
    const syntax = new Syntax("x = 'ab\rcd'");
    const tokens = Array.from({ length: syntax.length }, (_, i) => syntax.at(i));
    expect(tokens[2]).toBe("'ab");
  });
});

describe("Syntax pairing boundaries", () => {
  test("parens pair across nesting", () => {
    const syntax = new Syntax("f(a(b))");
    const open = 1;
    expect(syntax.at(open)).toBe("(");
    expect(syntax.at(syntax.close(open))).toBe(")");
    expect(syntax.close(open)).toBe(6);
  });

  test("braces and brackets pair independently", () => {
    const syntax = new Syntax("x={a:[1]}");
    const brace = Array.from({ length: syntax.length }, (_, i) => syntax.at(i)).indexOf("{");
    const bracket = Array.from({ length: syntax.length }, (_, i) => syntax.at(i)).indexOf("[");
    expect(syntax.at(syntax.close(brace))).toBe("}");
    expect(syntax.at(syntax.close(bracket))).toBe("]");
  });

  test("unmatched opener has no close", () => {
    const syntax = new Syntax("f(a");
    expect(syntax.close(1)).toBe(-1);
  });

  test("stray closer pairs nothing", () => {
    const syntax = new Syntax(")");
    expect(syntax.length).toBe(1);
  });

  test("mismatched closer does not pair with the wrong opener", () => {
    const syntax = new Syntax("(]");
    expect(syntax.close(0)).toBe(-1);
  });
});

describe("Syntax raw/parts/render boundaries", () => {
  test("raw of a whole expression reproduces the original text", () => {
    const source = "call(alpha, beta);";
    const syntax = new Syntax(source);
    expect(syntax.raw({ start: 0, end: syntax.length })).toBe(source);
  });

  test("raw of an empty span is empty", () => {
    const syntax = new Syntax("abc");
    expect(syntax.raw({ start: 1, end: 1 })).toBe("");
  });

  test("parts splits top-level commas respecting nesting", () => {
    const syntax = new Syntax("f(a, g(b, c), d)");
    const spans = syntax.parts(1);
    expect(spans.map((s) => syntax.raw(s))).toEqual(["a", "g(b, c)", "d"]);
  });

  test("single-argument call yields one part without a comma", () => {
    const syntax = new Syntax("f(x)");
    const spans = syntax.parts(1);
    expect(spans).toHaveLength(1);
    expect(syntax.raw(spans[0] ?? { start: 0, end: 0 })).toBe("x");
  });

  test("empty parens yield no parts", () => {
    const syntax = new Syntax("f()");
    expect(syntax.parts(1)).toEqual([]);
  });

  test("render replaces a span and keeps surrounding source", () => {
    const source = "foo(bar);";
    const syntax = new Syntax(source);
    const out = syntax.render([{ start: 0, end: 1, code: "baz" }]);
    expect(out).toBe("baz(bar);");
  });

  test("render with no edits reproduces the source", () => {
    const source = "anything(at, all);";
    expect(new Syntax(source).render([])).toBe(source);
  });
});

describe("Syntax laws", () => {
  test("arbitrary input never throws and offsets are monotonic", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (source) => {
        const syntax = new Syntax(source);
        let prev = -1;
        for (let i = 0; i < syntax.length; i++) {
          const offset = syntax.offset(i);
          expect(offset).toBeGreaterThan(prev);
          prev = offset;
        }
      }),
    );
  });

  test("close() is always -1 or a valid forward index", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (source) => {
        const syntax = new Syntax(source);
        const violations: string[] = [];
        for (let i = 0; i < syntax.length; i++) {
          const close = syntax.close(i);
          if (close !== -1 && (close <= i || close >= syntax.length)) {
            violations.push(`${i}->${close}`);
          }
        }
        expect(violations).toEqual([]);
      }),
    );
  });

  test("token count never exceeds source length", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (source) => {
        expect(new Syntax(source).length).toBeLessThanOrEqual(Math.max(1, source.length));
      }),
    );
  });
});
