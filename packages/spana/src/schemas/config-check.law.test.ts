import { expect, test } from "bun:test";
import fc from "fast-check";
import * as z from "zod";
import * as c from "./config-check.js";

const isFunction = (value: unknown) => typeof value === "function";

// The same schema in both libraries, for every feature config.ts uses.
const pairs: Array<[string, c.Schema<unknown>, z.ZodType]> = [
  ["string", c.string(), z.string()],
  ["min", c.string().min(2), z.string().min(2)],
  ["min message", c.string().min(1, "needed"), z.string().min(1, "needed")],
  ["url", c.string().url(), z.string().url()],
  ["number", c.number().positive(), z.number().positive()],
  ["int", c.number().int().min(1).max(8), z.number().int().min(1).max(8)],
  ["nonnegative int", c.number().int().nonnegative(), z.number().int().nonnegative()],
  ["enum", c.oneOf(["a", "b"]), z.enum(["a", "b"])],
  ["literal", c.oneOf(["a"]), z.literal("a")],
  ["custom", c.custom(isFunction, "Expected function"), z.custom(isFunction, "Expected function")],
  ["array", c.array(c.string().min(1)), z.array(z.string().min(1))],
  [
    "record",
    c.record(c.string().min(1), c.array(c.number())),
    z.record(z.string().min(1), z.array(z.number())),
  ],
  [
    "url or function",
    c.union([c.string().url(), c.custom(isFunction)]),
    z.union([z.string().url(), z.custom(isFunction)]),
  ],
  [
    "text or pattern",
    c.union([c.string().min(1), c.instanceOf(RegExp)]),
    z.union([z.string().min(1), z.instanceof(RegExp)]),
  ],
  [
    "flag or object",
    c.union([c.boolean(), c.object(() => ({ a: c.string().min(1) })), c.nullValue()]),
    z.union([z.boolean(), z.strictObject({ a: z.string().min(1) }), z.null()]),
  ],
  [
    "strict object",
    c.object(() => ({
      a: c.number().int(),
      b: c.object(() => ({ a: c.unknown().exactOptional() })),
    })),
    z.strictObject({ a: z.number().int(), b: z.strictObject({ a: z.unknown().exactOptional() }) }),
  ],
  [
    "optional keys",
    c.object(() => ({ a: c.string().exactOptional(), b: c.number() }), "drop"),
    z.object({ a: z.string().exactOptional(), b: z.number() }),
  ],
];

class Custom {
  a = 1;
}
const leaf = fc.oneof(
  fc.constantFrom<unknown>("", " ", "a", "é", "😀", "http://a.b", " https://a.b\n/c ", "a:b", "::"),
  fc.constantFrom<unknown>(0, 1, -1, 1.5, 9, NaN, Infinity, 2 ** 60, -(2 ** 60), 1n),
  fc.constantFrom<unknown>(null, true, /x/, new Date(0), new Map(), new Custom(), Symbol.iterator),
  fc.constantFrom<unknown>(() => 1, Object.create(null), new Set()),
);
const input = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    leaf,
    fc.oneof({ depthSize: "small" }, fc.constant([]), fc.array(tie("value"), { maxLength: 3 })),
    fc.dictionary(fc.constantFrom("a", "b", "x", "1", ""), tie("value"), { maxKeys: 3 }),
  ),
})).value;

function outcome(parse: () => unknown): unknown {
  try {
    return { value: parse() };
  } catch (error) {
    if (!(error instanceof c.ConfigCheckError || error instanceof z.ZodError)) throw error;
    const issues = error.issues.map(({ path, message }) => ({ path, message }));
    // Zod says "not a string" and then still measures anything else that has a length.
    return issues.filter(({ path }, at) => {
      const before = issues[at - 1];
      const samePath = JSON.stringify(before?.path) === JSON.stringify(path);
      return !(samePath && before?.message.startsWith("Invalid input: expected string, received"));
    });
  }
}

for (const [name, ours, zods] of pairs) {
  test(`${name}: same value or same messages as Zod`, () => {
    fc.assert(
      fc.property(input, (value) => {
        expect(outcome(() => ours.parse(value))).toEqual(outcome(() => zods.parse(value)));
      }),
      { numRuns: 400 },
    );
  });
}

test("a recursive schema is built once, on first use", () => {
  let built = 0;
  const list: c.Schema<unknown[]> = c.lazy(() => {
    built++;
    return c.array(list);
  });
  expect(built).toBe(0);
  expect(list.parse([[], [[]]])).toEqual([[], [[]]]);
  expect(built).toBe(1);
  expect(() => list.parse([[], [1]])).toThrow(
    "1.0: Invalid input: expected array, received number",
  );
});
