import { describe, expect, test } from "bun:test";
import { configCommandError, normalizeErrorMessage } from "./command-errors.js";

describe("normalizeErrorMessage", () => {
  test("uses Error messages and String conversion for non-errors", () => {
    expect(normalizeErrorMessage(new Error("exact message"))).toBe("exact message");
    expect(normalizeErrorMessage(new TypeError("bad type"))).toBe("bad type");
    expect(normalizeErrorMessage("plain text")).toBe("plain text");
    expect(normalizeErrorMessage(42)).toBe("42");
    expect(normalizeErrorMessage(null)).toBe("null");
    expect(normalizeErrorMessage({ message: "not an Error" })).toBe("[object Object]");
  });
});

describe("configCommandError", () => {
  test("returns the exact machine-readable config error contract", () => {
    expect(configCommandError("invalid platform")).toEqual({
      errorCode: "CONFIG_ERROR",
      message: "invalid platform",
      suggestedFix: "Check your spana.config.ts for syntax errors or invalid values.",
      docsUrl: "https://wezter96.github.io/spana/cli/commands",
    });
  });
});
