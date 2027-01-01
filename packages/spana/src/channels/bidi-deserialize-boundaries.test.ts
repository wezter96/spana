import { describe, expect, it } from "bun:test";
import { deserializeBidiRemoteValue } from "./bidi-client.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

describe("deserializeBidiRemoteValue object-pair keys", () => {
  it("formats non-string keys from their remote values", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        [
          { type: "number", value: 42 },
          { type: "string", value: "numeric-key" },
        ],
        [
          { type: "boolean", value: true },
          { type: "string", value: "bool-key" },
        ],
        [{ type: "null" }, { type: "string", value: "null-key" }],
      ],
    });
    expect(value).toEqual({
      "42": "numeric-key",
      true: "bool-key",
      null: "null-key",
    });
  });

  it("formats bigint and undefined keys", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        [
          { type: "bigint", value: "9007199254740993" },
          { type: "string", value: "v1" },
        ],
        [{ type: "undefined" }, { type: "string", value: "v2" }],
      ],
    });
    expect(value).toEqual({
      "9007199254740993": "v1",
      undefined: "v2",
    });
  });

  it("json-stringifies complex keys", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        [
          { type: "array", value: [{ type: "number", value: 1 }] },
          { type: "string", value: "arr-key" },
        ],
      ],
    });
    expect(value).toEqual({ "[1]": "arr-key" });
  });

  it("skips malformed pair entries without dropping valid ones", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        ["only-key"],
        "not-a-pair",
        [],
        [
          { type: "string", value: "good" },
          { type: "number", value: 7 },
        ],
      ],
    });
    expect(value).toEqual({ good: 7 });
  });

  it("keeps __proto__ pair keys as own data properties", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        [
          { type: "string", value: "__proto__" },
          { type: "string", value: "payload" },
        ],
      ],
    });
    const record = uncheckedCast<Record<string, unknown>>(value);
    expect(Object.prototype.hasOwnProperty.call(record, "__proto__")).toBe(true);
    expect(record["__proto__"]).toBe("payload");
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
  });
});

describe("deserializeBidiRemoteValue nesting and degenerate shapes", () => {
  it("deserializes deeply nested mixed structures", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        [
          { type: "string", value: "nested" },
          {
            type: "array",
            value: [
              { type: "set", value: [{ type: "number", value: 1 }] },
              {
                type: "object",
                value: [
                  [
                    { type: "string", value: "deep" },
                    { type: "boolean", value: false },
                  ],
                ],
              },
            ],
          },
        ],
      ],
    });
    expect(value).toEqual({ nested: [[1], { deep: false }] });
  });

  it("non-array object values degrade to empty objects, non-array array values to empty arrays", () => {
    expect(deserializeBidiRemoteValue({ type: "object", value: "junk" })).toEqual({});
    expect(deserializeBidiRemoteValue({ type: "array", value: "junk" })).toEqual([]);
    expect(deserializeBidiRemoteValue({ type: "set", value: 42 })).toEqual([]);
  });

  it("unknown types fall back to their raw value or the object itself", () => {
    expect(deserializeBidiRemoteValue({ type: "map", value: [] })).toEqual([]);
    expect(deserializeBidiRemoteValue({ type: "node" })).toEqual({ type: "node" });
    expect(deserializeBidiRemoteValue({ type: "window", value: "x" })).toBe("x");
  });

  it("string and boolean primitives pass through the primitive path", () => {
    expect(deserializeBidiRemoteValue({ type: "string", value: "hello" })).toBe("hello");
    expect(deserializeBidiRemoteValue({ type: "boolean", value: false })).toBe(false);
    expect(deserializeBidiRemoteValue({ type: "undefined" })).toBeUndefined();
    expect(deserializeBidiRemoteValue({ type: "null" })).toBeNull();
  });

  it("number primitives with plain numeric values pass through", () => {
    expect(deserializeBidiRemoteValue({ type: "number", value: 3.14 })).toBe(3.14);
    expect(deserializeBidiRemoteValue({ type: "number" })).toBeUndefined();
  });

  it("bigint accepts numeric input and degrades malformed input to zero", () => {
    expect(deserializeBidiRemoteValue({ type: "bigint", value: "123" })).toBe(123n);
    expect(deserializeBidiRemoteValue({ type: "bigint", value: "12.5" })).toBe(0n);
    expect(deserializeBidiRemoteValue({ type: "bigint" })).toBe(0n);
  });

  it("objects inside plain json values keep proto keys as data", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        [
          { type: "string", value: "inner" },
          {
            type: "object",
            value: [
              [
                { type: "string", value: "constructor" },
                { type: "number", value: 1 },
              ],
            ],
          },
        ],
      ],
    });
    expect(uncheckedCast<Record<string, unknown>>(value)["inner"]).toEqual({ constructor: 1 });
  });

  it("non-record input passes through unchanged", () => {
    expect(deserializeBidiRemoteValue(42)).toBe(42);
    expect(deserializeBidiRemoteValue(null)).toBeNull();
    expect(deserializeBidiRemoteValue([1, 2])).toEqual([1, 2]);
  });
});
