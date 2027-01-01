import { describe, expect, test } from "bun:test";
import { analyzeStepQuality } from "./selector-guardrails.js";
import type { StepResult } from "./types.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function step(overrides: Record<string, unknown> = {}): StepResult {
  return uncheckedCast<StepResult>({
    command: "tap",
    durationMs: 1,
    status: "passed",
    ...overrides,
  });
}

describe("analyzeStepQuality boundaries", () => {
  test("empty steps yield no warnings", () => {
    expect(analyzeStepQuality([])).toEqual([]);
  });

  test("plain tap is not a coordinate tap; coordinate pointer steps are", () => {
    expect(analyzeStepQuality([step({ command: "tap" })])).toEqual([]);
    for (const command of ["tapXY", "doubleTapXY", "longPressXY"]) {
      const warnings = analyzeStepQuality([step({ command })]);
      expect(warnings.map((w) => w.rule)).toEqual(["coordinate-tap"]);
    }
  });

  test("coordinate-tap message uses the 1-based step index and exact advice", () => {
    const warnings = analyzeStepQuality([
      step({ command: "inputText" }),
      step({ command: "tapXY" }),
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.stepIndex).toBe(1);
    expect(warnings[0]?.message).toBe(
      "Step 2 used coordinate tap — prefer testID or text selectors for stability",
    );
  });

  test("point selectors trigger regardless of command name", () => {
    const warnings = analyzeStepQuality([
      step({ command: "tap", selector: { point: { x: 1, y: 2 } } }),
    ]);
    expect(warnings.map((w) => w.rule)).toContain("coordinate-tap");
  });

  test("bare-string message embeds the selector and exact advice", () => {
    const warnings = analyzeStepQuality([step({ selector: "Login" })]);
    const bare = warnings.find((w) => w.rule === "bare-string");
    expect(bare?.stepIndex).toBe(0);
    expect(bare?.message).toBe(
      "Step 1 uses bare string selector 'Login' — prefer { testID: '...' } for unambiguous targeting",
    );
  });

  test("object selectors never trigger bare-string", () => {
    expect(
      analyzeStepQuality([step({ selector: { testID: "x" } })]).some(
        (w) => w.rule === "bare-string",
      ),
    ).toBe(false);
  });

  test("a single selector step never triggers text-heavy even when textual", () => {
    expect(
      analyzeStepQuality([step({ selector: "text" })]).some((w) => w.rule === "text-heavy"),
    ).toBe(false);
    expect(
      analyzeStepQuality([step({ selector: { text: "hi" } })]).some((w) => w.rule === "text-heavy"),
    ).toBe(false);
  });

  test("text-heavy message reports exact counts", () => {
    const warnings = analyzeStepQuality([
      step({ selector: "one" }),
      step({ selector: { text: "two" } }),
      step({ selector: { testID: "three" } }),
    ]);
    const heavy = warnings.find((w) => w.rule === "text-heavy");
    expect(heavy?.stepIndex).toBeUndefined();
    expect(heavy?.message).toBe(
      "Flow uses text selectors for 2/3 steps — consider adding testID attributes for reliability",
    );
  });

  test("exactly half textual does not trigger; one more does", () => {
    const half = analyzeStepQuality([step({ selector: "a" }), step({ selector: { testID: "b" } })]);
    expect(half.some((w) => w.rule === "text-heavy")).toBe(false);
    const over = analyzeStepQuality([
      step({ selector: "a" }),
      step({ selector: "b" }),
      step({ selector: "c" }),
      step({ selector: { testID: "d" } }),
    ]);
    expect(over.some((w) => w.rule === "text-heavy")).toBe(true);
  });

  test("systemUI selectors count as selector steps but not as text", () => {
    const warnings = analyzeStepQuality([
      step({ selector: { systemUI: true, text: "Wi-Fi" } }),
      step({ selector: { testID: "x" } }),
    ]);
    expect(warnings.some((w) => w.rule === "text-heavy")).toBe(false);
  });

  test("array, numeric and null selectors are neither text nor bare-string", () => {
    const warnings = analyzeStepQuality([
      step({ selector: uncheckedCast<never>([1, 2]) }),
      step({ selector: uncheckedCast<never>(42) }),
      step({ selector: uncheckedCast<never>(null) }),
    ]);
    expect(warnings.filter((w) => w.rule === "bare-string")).toEqual([]);
    expect(warnings.filter((w) => w.rule === "text-heavy")).toEqual([]);
  });

  test("selectorless steps drop out of the text-heavy denominator", () => {
    const warnings = analyzeStepQuality([
      step({ command: "inputText" }),
      step({ command: "pressKey" }),
      step({ command: "inputText" }),
      step({ selector: "t1" }),
      step({ selector: "t2" }),
      step({ selector: { testID: "b" } }),
    ]);
    const heavy = warnings.find((w) => w.rule === "text-heavy");
    expect(heavy?.message).toContain("2/3 steps");
  });

  test("one text and one testID plus selectorless steps stays silent", () => {
    const warnings = analyzeStepQuality([
      step({ command: "inputText" }),
      step({ selector: "texty" }),
      step({ selector: { testID: "b" } }),
    ]);
    expect(warnings.filter((w) => w.rule === "text-heavy")).toEqual([]);
  });
});
