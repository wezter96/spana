import { describe, expect, test } from "bun:test";
import {
  decodeImagesScript,
  describeMatcher,
  formatEvaluateCommand,
  resolveCanvasStableConfig,
  resolveFlowUrl,
} from "./app-helpers.js";

describe("app helper boundaries", () => {
  test("rejects non-finite canvas stability options", () => {
    for (const [key, value] of [
      ["quietMs", Number.NaN],
      ["timeout", Infinity],
      ["intervalMs", -Infinity],
      ["maxDiffPixelRatio", -1],
      ["threshold", Number.NaN],
    ] as const) {
      expect(() => resolveCanvasStableConfig({ [key]: value })).toThrow(key);
    }
    expect(resolveCanvasStableConfig({ quietMs: 0, timeout: 0, intervalMs: 0 })).toEqual({
      quietMs: 0,
      timeout: 0,
      intervalMs: 0,
      maxDiffPixelRatio: 0.001,
      threshold: 0.05,
    });
  });

  test("rejects malformed image decode budgets before generating page JavaScript", () => {
    for (const maxMs of [Number.NaN, Infinity, -Infinity, -1]) {
      expect(() => decodeImagesScript(maxMs)).toThrow("maxMs");
    }
    expect(decodeImagesScript(25.6)).toContain("setTimeout(r, 26)");
  });

  test("describes route matchers and formats evaluate commands deterministically", () => {
    expect(describeMatcher("/a+b/")).toBe("/a+b/");
    expect(describeMatcher(/a+b/gi)).toBe("/a+b/gi");
    expect(formatEvaluateCommand("() => {  return   document.title }")).toBe(
      "evaluate(() => { return document.title })",
    );
    expect(formatEvaluateCommand(`() => "${"x".repeat(100)}"`)).toContain("...");
  });

  test("resolves flow links against valid bases without altering absolute forms", () => {
    expect(resolveFlowUrl("users/1", "https://example.test/app/")).toBe(
      "https://example.test/app/users/1",
    );
    expect(resolveFlowUrl("/users/1", "https://example.test/app/")).toBe(
      "https://example.test/users/1",
    );
    expect(resolveFlowUrl("https://other.test/x", "https://example.test/")).toBe(
      "https://other.test/x",
    );
    expect(resolveFlowUrl("about:blank", "https://example.test/")).toBe("about:blank");
    expect(resolveFlowUrl("data:text/plain,x", "https://example.test/")).toBe("data:text/plain,x");
  });
});
