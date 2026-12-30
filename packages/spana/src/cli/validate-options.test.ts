import { describe, expect, test } from "bun:test";
import { validateOptions } from "./test-command-types.js";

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
