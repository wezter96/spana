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
  ),
})).node;

it("round-trips arbitrary primitive and nested BiDi remote values", () => {
  fc.assert(
    fc.property(generatedValue, ({ remote, expected }) => {
      expect(deserializeBidiRemoteValue(remote)).toEqual(expected);
    }),
  );
});
