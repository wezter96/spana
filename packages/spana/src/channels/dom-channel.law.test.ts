import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import vm from "node:vm";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import {
  buildDomFrameEvaluateScript,
  buildEmbeddedEvaluateExpression,
  buildEvaluateExpression,
  domMatchToElement,
  serializeEvaluateArg,
  serializeSelectorForDom,
} from "./dom-channel.js";

function evaluate(expr: string): unknown {
  return vm.runInNewContext(`(${expr})`, Object.create(null));
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

describe("DOM channel serialization laws", () => {
  test("primitive evaluation arguments round-trip exactly", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.boolean(),
          fc.integer(),
          fc.double({ noNaN: true }),
          fc.bigInt(),
          fc.string(),
        ),
        (value) => {
          if (typeof value === "number" && !Number.isFinite(value)) return;
          expect(evaluate(serializeEvaluateArg(value))).toBe(value);
        },
      ),
    );
  });

  test("special numbers, bigint, dates, regexps, and unicode separators serialize exactly", () => {
    expect(evaluate(serializeEvaluateArg(Number.NaN))).toBeNaN();
    expect(evaluate(serializeEvaluateArg(Infinity))).toBe(Infinity);
    expect(evaluate(serializeEvaluateArg(-Infinity))).toBe(-Infinity);
    expect(Object.is(evaluate(serializeEvaluateArg(-0)), -0)).toBe(true);
    expect(evaluate(serializeEvaluateArg(123n))).toBe(123n);
    expect(uncheckedCast<Date>(evaluate(serializeEvaluateArg(new Date(1234)))).getTime()).toBe(
      1234,
    );
    expect(
      Number.isNaN(
        uncheckedCast<Date>(evaluate(serializeEvaluateArg(new Date(Number.NaN)))).getTime(),
      ),
    ).toBe(true);
    const regex = uncheckedCast<RegExp>(evaluate(serializeEvaluateArg(/a+b/giu)));
    expect(regex.source).toBe("a+b");
    expect(regex.flags).toBe("giu");
    expect(evaluate(serializeEvaluateArg("\u2028\u2029"))).toBe("\u2028\u2029");
  });

  test("nested arrays and objects preserve undefined and repeated references", () => {
    const shared = { x: 1 };
    const input = {
      missing: undefined,
      list: [undefined, shared, shared],
      nested: { n: Number.NaN, zero: -0 },
    };
    const output = uncheckedCast<{
      missing?: undefined;
      list: [undefined, { x: number }, { x: number }];
      nested: { n: number; zero: number };
    }>(evaluate(serializeEvaluateArg(input)));
    expect(hasOwn(output, "missing")).toBe(true);
    expect(output.list[0]).toBeUndefined();
    expect(output.list[1]).toEqual(shared);
    expect(output.list[2]).toEqual(shared);
    expect(output.list[1]).not.toBe(output.list[2]);
    expect(output.nested.n).toBeNaN();
    expect(Object.is(output.nested.zero, -0)).toBe(true);
  });

  test("cyclic references degrade to null without throwing", () => {
    const input: { self?: unknown } = {};
    input.self = input;
    const output = uncheckedCast<{ self: unknown }>(evaluate(serializeEvaluateArg(input)));
    expect(output.self).toBeNull();
  });

  test("hostile __proto__ keys round-trip as enumerable data properties", () => {
    const input = {};
    Object.defineProperty(input, "__proto__", {
      value: "payload",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const output = uncheckedCast<object>(evaluate(serializeEvaluateArg(input)));
    expect(hasOwn(output, "__proto__")).toBe(true);
    expect(Reflect.get(output, "__proto__")).toBe("payload");
  });

  test("object keys containing quotes, surrogates, and prototype names round-trip", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (key, value) => {
        const input: Record<string, string> = {};
        Object.defineProperty(input, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        const output = uncheckedCast<object>(evaluate(serializeEvaluateArg(input)));
        expect(hasOwn(output, key)).toBe(true);
        expect(Reflect.get(output, key)).toBe(value);
      }),
    );
  });

  test("unsupported evaluation arguments serialize as the undefined literal", () => {
    expect(serializeEvaluateArg(() => 1)).toBe("undefined");
    expect(serializeEvaluateArg(Symbol("hostile"))).toBe("undefined");
  });

  test("nested arrays remain arrays with exact length, holes, and ordering", () => {
    const sparse: unknown[] = [];
    sparse.length = 4;
    sparse[1] = "one";
    sparse[3] = undefined;
    const output = uncheckedCast<{ list: unknown[] }>(
      evaluate(serializeEvaluateArg({ list: sparse })),
    );
    expect(Array.isArray(output.list)).toBe(true);
    expect(output.list).toHaveLength(4);
    expect(0 in output.list).toBe(false);
    expect(output.list[1]).toBe("one");
    expect(2 in output.list).toBe(false);
    expect(3 in output.list).toBe(true);
    expect(output.list[3]).toBeUndefined();
  });

  test("regex literals containing return are not mistaken for top-level returns", () => {
    const source = "/return/.test('return')";
    expect(buildEvaluateExpression(source)).toBe(source);
    expect(evaluate(buildEvaluateExpression(source))).toBe(true);
  });

  test("regex literals with flags, escapes, classes, and expression prefixes are skipped", () => {
    for (const source of [
      "x = /ret\\/urn/.source",
      "x = /[ret/urn]+/y.test('return')",
      "x = /return\\u2028/.source",
    ]) {
      expect(buildEvaluateExpression(source)).toBe(source);
    }
    const statements = "const r = /return/gi; r.test(x)";
    expect(buildEvaluateExpression(statements)).toBe(statements);
  });

  test("division after postfix increments does not hide later returns", () => {
    for (const operator of ["++", "--"]) {
      const source = `let x = 1; x${operator} / 2; return x;`;
      expect(buildEvaluateExpression(source)).toBe(`(function(){ ${source} })()`);
    }
  });

  test("semicolon-terminated expressions keep direct completion semantics", () => {
    const source = "/return/.test('return');";
    expect(buildEvaluateExpression(source)).toBe(source);
    expect(buildEvaluateExpression("document.title;")).toBe("document.title;");
    expect(buildEvaluateExpression("document.title; // title comment")).toBe(
      "document.title; // title comment",
    );
  });

  test("frame evaluation strips only the trailing expression terminator and comment", () => {
    const frame = buildDomFrameEvaluateScript(
      { css: "iframe" },
      "/return/.test('return'); // done",
    );
    expect(frame).toContain("return (/return/.test('return'));");
    const title = buildDomFrameEvaluateScript({ css: "iframe" }, "document.title;");
    expect(title).toContain("return (document.title);");
    const commented = buildDomFrameEvaluateScript({ css: "iframe" }, "document.title // done");
    expect(commented).toContain("return (document.title);");
    const statements = buildDomFrameEvaluateScript({ css: "iframe" }, "const a = 1; a + 2;");
    expect(statements).toContain("{ const a = 1; a + 2; }");
  });

  test("operators inside comments do not change regex detection", () => {
    for (const source of [
      "/*++*/ /return/.test('return')",
      "//--\n/return/.test('return')",
      "/* ; */ /re;turn/.test('re;turn')",
    ]) {
      expect(buildEvaluateExpression(source)).toBe(source);
    }
  });

  test("division after a return property does not hide explicit returns", () => {
    const source = "obj.return / 2; return x;";
    expect(buildEvaluateExpression(source)).toBe(`(function(){ ${source} })()`);
  });

  test("nested templates with URL comments remain intact in frame scripts", () => {
    for (const source of [
      "`outer ${`https://example.com`}`;",
      "`outer ${`https://example.com`} tail` // done",
    ]) {
      const frame = buildDomFrameEvaluateScript({ css: "iframe" }, source);
      expect(() => new vm.Script(frame)).not.toThrow();
      expect(buildEmbeddedEvaluateExpression(source)).toContain("https://example.com");
    }
    const nestedAssignment = "const url = `https://${`nested`}`; url;";
    expect(
      () => new vm.Script(buildDomFrameEvaluateScript({ css: "iframe" }, nestedAssignment)),
    ).not.toThrow();
    expect(buildEmbeddedEvaluateExpression(nestedAssignment)).toContain("https://${`nested`}");
  });

  test("object literals and conditional returns use function-body expression semantics", () => {
    expect(buildEmbeddedEvaluateExpression("{ title: document.title }")).toBe(
      "{ title: document.title }",
    );
    expect(buildEmbeddedEvaluateExpression("{ title: document.title }; // done")).toBe(
      "{ title: document.title }",
    );
    expect(buildEvaluateExpression("{ title: document.title }; // done")).toBe(
      "({ title: document.title })",
    );
    expect(buildEvaluateExpression("if (document.title) return document.title;")).toBe(
      "(function(){ if (document.title) return document.title; })()",
    );
  });

  test("embedded statement wrapping trims outer whitespace exactly", () => {
    expect(buildEmbeddedEvaluateExpression("  const x = 1; x;  ")).toBe(
      "(function(){ const x = 1; x; })()",
    );
  });

  test("already parenthesized object expressions remain direct expressions", () => {
    const source = "({ title: document.title })";
    expect(buildEvaluateExpression(source)).toBe(source);
  });

  test("returns nested inside function values do not count as function-body returns", () => {
    for (const source of [
      "const f = function () { return 1; }; f()",
      "const f = () => { return 1; }; f()",
      "function f() { return 1; } f()",
    ]) {
      expect(buildEvaluateExpression(source)).toBe(source);
    }
  });

  test("a leading expression does not make later statements expression-only", () => {
    const source = "document.title; const marker = 1;";
    expect(buildEmbeddedEvaluateExpression(source)).toBe(`(function(){ ${source} })()`);
  });

  test("object-looking blocks followed by real statements keep program semantics", () => {
    for (const source of ["{ title: document.title }; document.URL;", "{ let x = 1; }"]) {
      expect(buildEvaluateExpression(source)).toBe(source);
    }
  });

  test("top-level returns are wrapped even after leading function or async syntax", () => {
    for (const source of ["(function () {})(); return 1;", "async function load() {} return 1;"]) {
      expect(buildEvaluateExpression(source)).toBe(`(function(){ ${source} })()`);
    }
  });

  test("embedded evaluation handles functions, whitespace, returns, and arguments exactly", () => {
    const fn = ((value: unknown) => value) as (...args: never[]) => unknown;
    expect(buildEmbeddedEvaluateExpression(fn, [1])).toBe(buildEvaluateExpression(fn, [1]));
    expect(buildEmbeddedEvaluateExpression("  document.title;  ")).toBe("document.title");
    expect(buildEmbeddedEvaluateExpression("const x = 1; return x;")).toBe(
      "(function(){ const x = 1; return x; })()",
    );
    expect(buildEmbeddedEvaluateExpression("return arguments[0];", [{ x: 1 }])).toBe(
      '(function(){ return arguments[0]; })({["x"]:1})',
    );
  });

  test("top-level await returns remain function-body returns", () => {
    const source = "return await value;";
    expect(buildEvaluateExpression(source)).toBe(`(function(){ ${source} })()`);
  });

  test("direct evaluation trims function-body whitespace exactly", () => {
    expect(buildEvaluateExpression("  return 1;  ")).toBe("(function(){ return 1; })()");
  });

  test("string-body evaluation serializes multiple arguments in order", () => {
    const source = "return [arguments[0], arguments[1]];";
    expect(buildEvaluateExpression(source, ["first", 2])).toBe(
      '(function(){ return [arguments[0], arguments[1]]; })("first", 2)',
    );
    expect(buildEmbeddedEvaluateExpression(source, ["first", 2])).toBe(
      '(function(){ return [arguments[0], arguments[1]]; })("first", 2)',
    );
  });

  test("frame string bodies receive serialized evaluation arguments", () => {
    const frame = buildDomFrameEvaluateScript({ css: "iframe" }, "return arguments[0].title;", [
      { title: true },
    ]);
    expect(frame).toContain(')({["title"]:true})');
  });

  test("frame function invocation preserves exact receiver and argument boundaries", () => {
    const fn = ((_doc: never, _win: never, first: never, second: never) => [first, second]) as (
      doc: never,
      win: never,
      ...args: never[]
    ) => unknown;
    const withArgs = buildDomFrameEvaluateScript({ css: "iframe" }, fn, ["first", 2]);
    expect(withArgs).toContain(`(${fn.toString()})(fDoc, fWin, "first", 2)`);

    const noArgs = buildDomFrameEvaluateScript({ css: "iframe" }, fn);
    expect(noArgs).toContain(`(${fn.toString()})(fDoc, fWin)`);
    expect(noArgs).not.toContain("(fDoc, fWin,");
  });

  test("frame string invocation serializes multiple arguments in order", () => {
    const frame = buildDomFrameEvaluateScript({ css: "iframe" }, "return arguments;", ["first", 2]);
    expect(frame).toContain('})("first", 2)');
  });

  test("embedded evaluation preserves expression values and wraps statement bodies", () => {
    expect(buildEmbeddedEvaluateExpression("document.title;")).toBe("document.title");
    expect(buildEmbeddedEvaluateExpression("document.title // done")).toBe("document.title");
    expect(buildEmbeddedEvaluateExpression("const a = 1; a + 2;")).toBe(
      "(function(){ const a = 1; a + 2; })()",
    );
  });

  test("top-level returns outside comments and literals still wrap statements", () => {
    expect(buildEvaluateExpression("const x = 1; return x + 1;")).toBe(
      "(function(){ const x = 1; return x + 1; })()",
    );
    expect(buildEvaluateExpression("// return in comment\n2")).toBe("// return in comment\n2");
    expect(buildEvaluateExpression("/* return in block */ 2")).toBe("/* return in block */ 2");
    expect(buildEvaluateExpression("'return in string'")).toBe("'return in string'");
    expect(buildEvaluateExpression("if (x) { return 1 }")).toBe(
      "(function(){ if (x) { return 1 } })()",
    );
  });

  test("function evaluation arguments are serialized after the function expression", () => {
    const fn = ((a: unknown, b: unknown) => [a, b]) as (...args: never[]) => unknown;
    const expr = buildEvaluateExpression(fn, [undefined, { x: 1 }]);
    expect(expr.endsWith(')(undefined, {["x"]:1})')).toBe(true);
  });

  test("selector serialization preserves nested regex source and flags", () => {
    const selector = {
      role: "button",
      name: /sign\s+in/iy,
      within: { css: "form", hasText: /save|draft/g },
      frame: { testID: "checkout" },
      absent: undefined,
    };
    expect(serializeSelectorForDom(selector)).toEqual({
      role: "button",
      name: { __spanaRegex: "sign\\s+in", flags: "iy" },
      within: {
        css: "form",
        hasText: { __spanaRegex: "save|draft", flags: "g" },
      },
      frame: { testID: "checkout" },
    });
  });

  test("selector serialization drops functions and preserves primitive values", () => {
    expect(serializeSelectorForDom(undefined)).toBeUndefined();
    expect(serializeSelectorForDom(null)).toBeNull();
    expect(serializeSelectorForDom(3)).toBe(3);
    expect(serializeSelectorForDom(() => 1)).toBeUndefined();
    expect(serializeSelectorForDom(["a", /x/y])).toEqual(["a", { __spanaRegex: "x", flags: "y" }]);
  });

  test("selector serialization contains cycles and preserves hostile proto keys as data", () => {
    const cyclic: Record<string, unknown> = { text: "ready" };
    cyclic["within"] = cyclic;
    expect(() => serializeSelectorForDom(cyclic)).toThrow("cyclic selector composition");
    expect(() => serializeSelectorForDom({ point: { x: Number.NaN, y: 0 } })).toThrow("finite");

    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "__proto__", {
      value: { testID: "payload" },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const serialized = serializeSelectorForDom(hostile);
    expect(Object.getOwnPropertyDescriptor(serialized ?? {}, "__proto__")?.value).toEqual({
      testID: "payload",
    });
  });

  test("selector object keys omit unsupported and undefined values exactly", () => {
    const serialized = serializeSelectorForDom({
      absent: undefined,
      fn: () => 1,
      symbol: Symbol("hostile"),
      bigint: 1n,
      nested: { text: "ready" },
    });
    expect(Object.keys(uncheckedCast<Record<string, unknown>>(serialized)).toSorted()).toEqual([
      "nested",
    ]);
  });

  test("selector serialization preserves shared DAG objects without confusing them for cycles", () => {
    const shared = { css: ".shared" };
    const serialized = serializeSelectorForDom({ first: shared, second: shared });
    expect(serialized).toEqual({
      first: { css: ".shared" },
      second: { css: ".shared" },
    });
  });

  test("selector serialization writes ordinary mutable data descriptors", () => {
    const serialized = serializeSelectorForDom({ within: { text: "ready" } });
    const descriptor = Object.getOwnPropertyDescriptor(
      uncheckedCast<Record<string, unknown>>(serialized),
      "within",
    );
    expect(descriptor?.enumerable).toBe(true);
    expect(descriptor?.configurable).toBe(true);
    expect(descriptor?.writable).toBe(true);
  });

  test("selector serialization rejects non-finite top-level numbers and serializes top-level regexps", () => {
    expect(() => serializeSelectorForDom(Number.NaN)).toThrow("finite");
    expect(() => serializeSelectorForDom(Infinity)).toThrow("finite");
    expect(serializeSelectorForDom(/x/y)).toEqual({ __spanaRegex: "x", flags: "y" });
  });

  test("finite selector numbers do not throw and empty arrays stay empty", () => {
    expect(serializeSelectorForDom({ point: { x: 0, y: 1 }, items: [] })).toEqual({
      point: { x: 0, y: 1 },
      items: [],
    });
  });

  test("selector arrays preserve holes while unsupported values become explicit undefined", () => {
    const items: unknown[] = [];
    items.length = 3;
    items[1] = () => 1;
    const serialized = serializeSelectorForDom({ items });
    const output = uncheckedCast<{ items: unknown[] }>(serialized);
    expect(output.items).toHaveLength(3);
    expect(0 in output.items).toBe(false);
    expect(1 in output.items).toBe(true);
    expect(output.items[1]).toBeUndefined();
    expect(2 in output.items).toBe(false);
  });

  test("deep selector chains serialize without recursive stack usage", () => {
    const depth = 50_000;
    let selector: Record<string, unknown> = { text: "leaf" };
    for (let index = 0; index < depth; index++) {
      selector = { within: selector };
    }

    const serialized = serializeSelectorForDom(selector);
    let current: unknown = serialized;
    let observedDepth = 0;
    while (isRecord(current) && isRecord(current["within"])) {
      observedDepth += 1;
      current = current["within"];
    }
    expect(observedDepth).toBe(depth);
    expect(isRecord(current) ? current["text"] : undefined).toBe("leaf");
  });

  test("DOM matches convert exactly to rounded element bounds and optional fields", () => {
    const element = domMatchToElement({
      id: "login",
      text: "Sign in",
      textContent: " Sign in ",
      value: "",
      accessibilityLabel: "Sign in button",
      accessibleDescription: "Submit credentials",
      tag: "button",
      role: "button",
      rect: { x: 1.4, y: 2.5, width: 3.6, height: 4.49 },
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      viewportWidth: 800,
      viewportHeight: 600,
      enabled: false,
      visible: true,
      clickable: true,
      focused: false,
      checked: true,
      editable: false,
      empty: false,
      className: "primary",
      attributes: { "aria-hidden": "false" },
    });
    expect(element).toEqual({
      id: "login",
      text: "Sign in",
      textContent: " Sign in ",
      value: "",
      accessibilityLabel: "Sign in button",
      accessibleDescription: "Submit credentials",
      elementType: "button",
      role: "button",
      bounds: { x: 1, y: 3, width: 4, height: 4 },
      enabled: false,
      visible: true,
      clickable: true,
      focused: false,
      checked: true,
      editable: false,
      empty: false,
      className: "primary",
      attributes: { "aria-hidden": "false" },
    });
  });

  test("screen bounds override rounded DOM rects and empty attributes are omitted", () => {
    const element = domMatchToElement(
      {
        rect: { x: 1.4, y: 2.5, width: 3.6, height: 4.49 },
        scrollX: 0,
        scrollY: 0,
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
        enabled: true,
        visible: true,
        clickable: false,
        attributes: {},
      },
      { x: 9, y: 8, width: 7, height: 6 },
    );
    expect(element.bounds).toEqual({ x: 9, y: 8, width: 7, height: 6 });
    expect(element.attributes).toBeUndefined();
  });
});
