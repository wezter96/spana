import { expect, it } from "bun:test";
import fc from "fast-check";
import { deserializeBidiRemoteValue } from "./bidi-client.js";

interface GeneratedRemoteValue {
  readonly remote: unknown;
  readonly expected: unknown;
}

const leaf: fc.Arbitrary<GeneratedRemoteValue> = fc.oneof(
  fc.string().map((value) => ({
    remote: { type: "string", value },
    expected: value,
  })),
  fc.integer().map((value) => ({
    remote: { type: "number", value },
    expected: value,
  })),
  fc.boolean().map((value) => ({
    remote: { type: "boolean", value },
    expected: value,
  })),
  fc.constant({ remote: { type: "null" }, expected: null }),
);

const generatedValue: fc.Arbitrary<GeneratedRemoteValue> = fc.letrec<{
  node: GeneratedRemoteValue;
}>((tie) => ({
  node: fc.oneof(
    { depthSize: "small" },
    leaf,
    fc.array(tie("node"), { maxLength: 4 }).map((items) => ({
      remote: { type: "array", value: items.map((item) => item.remote) },
      expected: items.map((item) => item.expected),
    })),
    fc
      .array(fc.tuple(fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/), tie("node")), {
        maxLength: 4,
      })
      .map((entries) => ({
        remote: {
          type: "object",
          value: entries.map(([key, item]) => [key, item.remote]),
        },
        expected: Object.fromEntries(entries.map(([key, item]) => [key, item.expected])),
      })),
  ),
})).node;

it("round-trips arbitrary primitive and nested BiDi remote values", () => {
  fc.assert(
    fc.property(generatedValue, ({ remote, expected }) => {
      expect(deserializeBidiRemoteValue(remote)).toEqual(expected);
    }),
  );
});

it("decodes every special BiDi number spelling", () => {
  fc.assert(
    fc.property(fc.constantFrom("NaN", "Infinity", "-Infinity", "-0"), (spelling) => {
      const decoded = deserializeBidiRemoteValue({ type: "number", value: spelling });
      const expected = {
        NaN: Number.NaN,
        Infinity: Number.POSITIVE_INFINITY,
        "-Infinity": Number.NEGATIVE_INFINITY,
        "-0": -0,
      }[spelling];
      expect(Object.is(decoded, expected)).toBe(true);
    }),
  );
});
