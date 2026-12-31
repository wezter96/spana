import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createStepMatcher } from "./matcher.js";
import type { StepHandler } from "./registry.js";

const step = (
  pattern: string | RegExp,
  keyword: StepHandler["keyword"] = "Given",
): StepHandler => ({
  keyword,
  pattern,
  fn: async () => {},
});
const matcher = (...patterns: (string | RegExp)[]) =>
  createStepMatcher(patterns.map((p) => step(p)));
const thrown = (run: () => unknown): string => {
  try {
    run();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("step matcher laws", () => {
  test("unique cucumber expressions convert parameter types across generated values", () => {
    fc.assert(
      fc.property(fc.integer({ min: -10000, max: 10000 }), (value) => {
        const result = matcher("I have {int} items").match(`I have ${value} items`);
        expect(result?.args).toEqual([value]);
      }),
    );
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9]{1,24}$/), (value) => {
        expect(matcher("I go to {word}").match(`I go to ${value}`)?.args).toEqual([value]);
        expect(matcher("I see {string}").match(`I see "${value}"`)?.args).toEqual([value]);
      }),
    );
  });

  test("numeric and string boundaries stay exact", () => {
    for (const [pattern, text, args] of [
      ["x {int}", "x -5", [-5]],
      ["x {float}", "x -1.5", [-1.5]],
      ["x {float}", "x 1e3", undefined],
      ["x {word}", "x two words", undefined],
      ["x {string}", 'x "a\\"b"', ['a"b']],
      ["x {string}", 'x ""', [""]],
    ] as const) {
      expect(matcher(pattern).match(text)?.args).toEqual(
        args === undefined ? undefined : [...args],
      );
    }
  });

  test("regular expressions preserve capture arity, conversion, anchoring, and flags", () => {
    for (const [pattern, text, args] of [
      [/^x (.+)$/, "x abc", ["abc"]],
      [/^x (\d+)$/, "x 123", [123]],
      [/^x (\d+)?$/, "x ", [null]],
      [/^x (\d+)$/, "xx 123", undefined],
      [/^x [abc]$/i, "x B", []],
      [/^x (\d+) (\d+)$/, "x 1 22", [1, 22]],
    ] as const) {
      expect(matcher(pattern).match(text)?.args).toEqual(
        args === undefined ? undefined : [...args],
      );
    }
  });

  test("absence, multiplicity, ordering, and ambiguity reporting are exact", () => {
    expect(matcher("a user exists").match("no such step")).toBeUndefined();
    const ambiguous = matcher("I have {int} items", "I have {float} items");
    expect(thrown(() => ambiguous.match("I have 5 items"))).toBe(
      'Ambiguous step definition for "I have 5 items". Matches:\n  "I have {int} items"\n  "I have {float} items"',
    );
    expect(thrown(() => ambiguous.match("unrelated"))).toBe("");
    const first = step("same text");
    const second = step(/same text/);
    const both = createStepMatcher([first, second]);
    expect(thrown(() => both.match("same text"))).toContain('  "same text"\n  "/same text/"');
  });

  test("compilation snapshots the input handlers without mutating them", () => {
    const handlers = [step("frozen {word}")];
    const match = createStepMatcher(handlers);
    handlers.pop();
    expect(match.match("frozen solid")?.args).toEqual(["solid"]);
    expect(handlers).toEqual([]);
  });

  test("stateful regex flags never make matching depend on call order", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 99 }), { minLength: 2, maxLength: 12 }),
        fc.constantFrom("g", "y", "gy"),
        (values, statefulFlags) => {
          const match = matcher(new RegExp("^I have (\\d+) items?$", statefulFlags));
          for (const value of values) {
            const suffix = value === 1 ? "item" : "items";
            expect(match.match(`I have ${value} ${suffix}`)?.args).toEqual([value]);
          }
        },
      ),
    );
  });
});
