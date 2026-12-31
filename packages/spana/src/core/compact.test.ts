import { describe, expect, test } from "bun:test";
import {
  ifDefined,
  ifTruthy,
  ifTruthyItems,
  optionalItems,
  whenItems,
  whenItemsLazy,
  whenObj,
} from "./compact.js";

describe("whenObj", () => {
  test("returns the exact object for truthy conditions and a fresh empty object otherwise", () => {
    const value = { alpha: 1 };
    expect(whenObj(true, value)).toBe(value);
    expect(whenObj(1, value)).toBe(value);
    expect(whenObj(false, value)).toEqual({});
    expect(whenObj(false, value)).not.toBe(value);
    expect(whenObj(undefined, value)).toEqual({});
  });
});

describe("ifDefined", () => {
  test("builds only for undefined semantics, preserving null and falsy defined values", () => {
    const undefinedResult = ifDefined(undefined, (value: string | null | number) => ({ value }));
    expect(undefinedResult).toEqual({});
    expect(Object.keys(undefinedResult)).toEqual([]);
    expect(ifDefined(null, (value: string | null | number) => ({ value }))).toEqual({
      value: null,
    });
    expect(ifDefined(0, (value: string | null | number) => ({ value }))).toEqual({ value: 0 });
    expect(ifDefined("", (value: string | null | number) => ({ value }))).toEqual({ value: "" });
  });
});

describe("ifTruthy", () => {
  test("builds only for truthy values", () => {
    expect(ifTruthy("yes", (value) => ({ value }))).toEqual({ value: "yes" });
    expect(ifTruthy("", (value) => ({ value }))).toEqual({});
    expect(ifTruthy(0, (value) => ({ value }))).toEqual({});
    expect(ifTruthy(null, (value) => ({ value }))).toEqual({});
    expect(ifTruthy(undefined, (value) => ({ value }))).toEqual({});
    expect(ifTruthy(false, (value) => ({ value }))).toEqual({});
  });
});

describe("array helpers", () => {
  test("whenItems returns the exact array only for truthy conditions", () => {
    const items = ["a", "b"];
    expect(whenItems(true, items)).toBe(items);
    expect(whenItems(false, items)).toEqual([]);
    expect(whenItems(false, items)).not.toBe(items);
  });

  test("ifTruthyItems mirrors truthiness while preserving built arrays", () => {
    const built = ["x"];
    expect(ifTruthyItems("yes", () => built)).toBe(built);
    expect(ifTruthyItems("", () => built)).toEqual([]);
    expect(ifTruthyItems(null, () => built)).toEqual([]);
  });

  test("optionalItems preserves arrays and materializes other iterables", () => {
    const items = [1, 2];
    expect(optionalItems(items)).toBe(items);
    expect(optionalItems(undefined)).toEqual([]);
    expect(optionalItems(new Set([1, 2]))).toEqual([1, 2]);

    function* generated(): Generator<number> {
      yield 3;
      yield 4;
    }
    expect(optionalItems(generated())).toEqual([3, 4]);
  });

  test("whenItemsLazy evaluates the builder only for truthy conditions", () => {
    let calls = 0;
    const build = () => {
      calls += 1;
      return ["built"];
    };
    expect(whenItemsLazy(false, build)).toEqual([]);
    expect(calls).toBe(0);
    expect(whenItemsLazy(true, build)).toEqual(["built"]);
    expect(calls).toBe(1);
  });
});
