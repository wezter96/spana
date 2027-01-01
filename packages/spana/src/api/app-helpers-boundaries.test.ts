import { describe, expect, test } from "bun:test";
import {
  decodeImagesScript,
  describeMatcher,
  formatEvaluateCommand,
  isCallableMethod,
  pendingImagesScript,
  resolveCanvasStableConfig,
  resolveFlowUrl,
  TAP_LIKE_STEP,
  wrapRawPageWithStepRecording,
} from "./app-helpers.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

describe("describeMatcher boundaries", () => {
  test("string matchers pass through verbatim", () => {
    expect(describeMatcher("**/api/*")).toBe("**/api/*");
  });

  test("regex matchers render with slashes and flags", () => {
    expect(describeMatcher(/api\/users/i)).toBe("/api\\/users/i");
  });
});

describe("resolveFlowUrl boundaries", () => {
  test("absolute URLs pass through untouched even with a base", () => {
    expect(resolveFlowUrl("http://other.test/x", "http://base.test")).toBe("http://other.test/x");
    expect(resolveFlowUrl("https://other.test/x", "http://base.test")).toBe("https://other.test/x");
  });

  test("special schemes bypass resolution", () => {
    expect(resolveFlowUrl("about:blank", "http://base.test")).toBe("about:blank");
    expect(resolveFlowUrl("data:text/html,hi", "http://base.test")).toBe("data:text/html,hi");
    expect(resolveFlowUrl("file:///tmp/x", "http://base.test")).toBe("file:///tmp/x");
  });

  test("missing base returns the url unchanged", () => {
    expect(resolveFlowUrl("relative/path", undefined)).toBe("relative/path");
    expect(resolveFlowUrl("/abs/path", undefined)).toBe("/abs/path");
  });

  test("relative paths resolve against the base origin", () => {
    expect(resolveFlowUrl("users", "http://base.test/app/")).toBe("http://base.test/app/users");
    expect(resolveFlowUrl("/users", "http://base.test/app/")).toBe("http://base.test/users");
  });

  test("an invalid base falls back to slash-joined concatenation", () => {
    expect(resolveFlowUrl("users", "not a url")).toBe("not a url/users");
    expect(resolveFlowUrl("/users", "not a url/")).toBe("not a url/users");
  });
});

describe("formatEvaluateCommand boundaries", () => {
  test("short functions are not truncated", () => {
    expect(formatEvaluateCommand("() => 1")).toBe("evaluate(() => 1)");
  });

  test("whitespace collapses to single spaces", () => {
    expect(formatEvaluateCommand("() => {\n  return   1;\n}")).toBe(
      "evaluate(() => { return 1; })",
    );
  });

  test("exactly 72 chars is not truncated; 73 is cut to 69 plus ellipsis", () => {
    const exact = "x".repeat(72);
    expect(formatEvaluateCommand(exact)).toBe(`evaluate(${exact})`);
    const long = "y".repeat(73);
    expect(formatEvaluateCommand(long)).toBe(`evaluate(${"y".repeat(69)}...)`);
  });

  test("function objects use their toString", () => {
    expect(formatEvaluateCommand(function named() {})).toBe("evaluate(function named() {})");
  });
});

describe("script builder validation boundaries", () => {
  test("decodeImagesScript rejects non-finite and negative maxMs", () => {
    expect(failure(() => decodeImagesScript(Number.NaN))).toContain(
      "maxMs must be a non-negative finite number",
    );
    expect(failure(() => decodeImagesScript(Number.POSITIVE_INFINITY))).toContain(
      "non-negative finite",
    );
    expect(failure(() => decodeImagesScript(-1))).toContain("non-negative finite");
    expect(failure(() => decodeImagesScript(-0.5))).toContain("got -0.5");
  });

  test("decodeImagesScript accepts zero and rounds fractional timeouts", () => {
    expect(decodeImagesScript(0)).toContain("setTimeout(r, 0)");
    expect(decodeImagesScript(99.6)).toContain("setTimeout(r, 100)");
    expect(decodeImagesScript(99.4)).toContain("setTimeout(r, 99)");
  });

  test("pendingImagesScript embeds the includeLazy boolean exactly", () => {
    expect(pendingImagesScript(true)).toContain("if (!true");
    expect(pendingImagesScript(false)).toContain("if (!false");
  });
});

describe("resolveCanvasStableConfig boundaries", () => {
  test("defaults fill every field", () => {
    expect(resolveCanvasStableConfig()).toEqual({
      quietMs: 200,
      timeout: 5000,
      intervalMs: 50,
      maxDiffPixelRatio: 0.001,
      threshold: 0.05,
    });
  });

  test("explicit values override defaults", () => {
    const config = resolveCanvasStableConfig({ quietMs: 10, threshold: 0 });
    expect(config.quietMs).toBe(10);
    expect(config.threshold).toBe(0);
    expect(config.timeout).toBe(5000);
  });

  test("invalid values reject naming the field", () => {
    expect(failure(() => resolveCanvasStableConfig({ quietMs: -1 }))).toContain(
      "quietMs must be a non-negative finite number",
    );
    expect(failure(() => resolveCanvasStableConfig({ timeout: Number.NaN }))).toContain("timeout");
    expect(failure(() => resolveCanvasStableConfig({ intervalMs: -0.1 }))).toContain("intervalMs");
    expect(failure(() => resolveCanvasStableConfig({ maxDiffPixelRatio: -1 }))).toContain(
      "maxDiffPixelRatio",
    );
    expect(
      failure(() => resolveCanvasStableConfig({ threshold: Number.NEGATIVE_INFINITY })),
    ).toContain("threshold");
  });
});

describe("wrapRawPageWithStepRecording boundaries", () => {
  test("missing recorder or non-object page returns the input unchanged", () => {
    const page = { goto() {}, click() {} };
    expect(wrapRawPageWithStepRecording(page)).toBe(page);
    expect(wrapRawPageWithStepRecording(null, uncheckedCast<never>({}))).toBeNull();
    expect(wrapRawPageWithStepRecording("string", uncheckedCast<never>({}))).toBe("string");
  });

  test("objects without page navigation methods stay unwrapped", () => {
    const notAPage = { evaluate() {} };
    expect(wrapRawPageWithStepRecording(notAPage, uncheckedCast<never>({}))).toBe(notAPage);
  });

  test("pages with goto and click get proxied into a distinct object", () => {
    const page = { goto() {}, click() {} };
    const wrapped = wrapRawPageWithStepRecording(page, uncheckedCast<never>({ record() {} }));
    expect(wrapped).not.toBe(page);
  });
});

describe("TAP_LIKE_STEP boundaries", () => {
  test("matches exactly the tap-like step names", () => {
    for (const name of [
      "tap",
      "tapXY",
      "doubleTap",
      "doubleTapXY",
      "longPress",
      "longPressXY",
      "mouse.click",
    ]) {
      expect(TAP_LIKE_STEP.test(name)).toBe(true);
    }
  });

  test("rejects near-miss names", () => {
    for (const name of [
      "tapper",
      "xy",
      "doubletap",
      "mouse",
      "mouse.clickx".replace("clickx", "drag"),
      "swipe",
      "fill",
    ]) {
      expect(TAP_LIKE_STEP.test(name)).toBe(false);
    }
  });
});

describe("isCallableMethod boundaries", () => {
  test("only functions are callable", () => {
    expect(isCallableMethod(() => {})).toBe(true);
    expect(isCallableMethod(function () {})).toBe(true);
    expect(isCallableMethod({})).toBe(false);
    expect(isCallableMethod("fn")).toBe(false);
    expect(isCallableMethod(null)).toBe(false);
    expect(isCallableMethod(42)).toBe(false);
  });
});
