import { describe, expect, test } from "bun:test";
import { parseNumericCliOption, validateOptions } from "./test-command-types.js";

describe("validateOptions numeric CLI values", () => {
  test("rejects invalid workers and retries values", () => {
    expect(validateOptions({ platforms: ["web"], workers: Number.NaN })).toBe(
      "Invalid --workers value. Use a positive integer.",
    );
    expect(validateOptions({ platforms: ["web"], workers: 0 })).toBe(
      "Invalid --workers value. Use a positive integer.",
    );
    expect(validateOptions({ platforms: ["web"], retries: Number.NaN })).toBe(
      "Invalid --retries value. Use a non-negative integer.",
    );
    expect(validateOptions({ platforms: ["web"], retries: 1.5 })).toBe(
      "Invalid --retries value. Use a non-negative integer.",
    );
    expect(validateOptions({ platforms: ["web"], retries: -1 })).toBe(
      "Invalid --retries value. Use a non-negative integer.",
    );
  });

  test("accepts zero retries and positive workers", () => {
    expect(validateOptions({ platforms: ["web"], workers: 1, retries: 0 })).toBeNull();
  });
});

describe("parseNumericCliOption", () => {
  test("rejects blank strings instead of treating them as zero", () => {
    expect(Number.isNaN(parseNumericCliOption(" "))).toBe(true);
    expect(Number.isNaN(parseNumericCliOption("\t\n"))).toBe(true);
    expect(parseNumericCliOption("2")).toBe(2);
  });
});
