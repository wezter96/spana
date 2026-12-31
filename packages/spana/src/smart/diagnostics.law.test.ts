import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { Element } from "../schemas/element.js";
import { diagnoseElementNotFound, formatDiagnostic, type DiagnosticResult } from "./diagnostics.js";

function el(overrides: Partial<Element> = {}): Element {
  return {
    bounds: { x: 0, y: 0, width: 100, height: 40 },
    visible: true,
    enabled: true,
    children: [],
    ...overrides,
  };
}

function rootWith(children: Element[]): Element {
  return el({ children });
}

describe("diagnostic matching boundary laws", () => {
  test("non-finite bounds are off-screen evidence instead of healthy geometry", () => {
    for (const bounds of [
      { x: 0, y: 0, width: Number.NaN, height: 40 },
      { x: 0, y: 0, width: Infinity, height: 40 },
      { x: 0, y: 0, width: 100, height: -Infinity },
      { x: Number.NaN, y: 0, width: 100, height: 40 },
      { x: 0, y: Infinity, width: 100, height: 40 },
    ]) {
      const result = diagnoseElementNotFound(rootWith([el({ id: "target", bounds })]), {
        testID: "target",
      });
      expect(result.reason).toBe("off-screen");
    }
  });

  test("zero-size and negative centers are off-screen but exact zero centers are not", () => {
    const cases = [
      { bounds: { x: 0, y: 0, width: 0, height: 40 }, reason: "off-screen" },
      { bounds: { x: 0, y: 0, width: 100, height: 0 }, reason: "off-screen" },
      { bounds: { x: -51, y: 0, width: 100, height: 40 }, reason: "off-screen" },
      { bounds: { x: 0, y: -21, width: 100, height: 40 }, reason: "off-screen" },
      { bounds: { x: -50, y: -20, width: 100, height: 40 }, reason: "not-found" },
    ] as const;
    for (const { bounds, reason } of cases) {
      const result = diagnoseElementNotFound(rootWith([el({ id: "target", bounds })]), {
        testID: "target",
      });
      expect(result.reason).toBe(reason);
    }
  });

  test("off-screen diagnostics report the exact match count", () => {
    const result = diagnoseElementNotFound(
      rootWith([
        el({ id: "target", bounds: { x: 0, y: 0, width: 0, height: 1 } }),
        el({ id: "target", bounds: { x: -10, y: 0, width: 4, height: 1 } }),
      ]),
      { testID: "target" },
    );
    expect(result.suggestions).toEqual([
      "Element matches selector but is off-screen or has zero size (2 match(es))",
    ]);
  });

  test("hidden and disabled diagnostic counts and precedence are exact", () => {
    const hidden = diagnoseElementNotFound(
      rootWith([el({ id: "target", visible: false }), el({ id: "target", visible: false })]),
      { testID: "target" },
    );
    expect(hidden).toMatchObject({ reason: "not-visible", totalElements: 3 });
    expect(hidden.suggestions).toEqual([
      "Element matches selector but has visible=false (2 match(es))",
    ]);

    const disabled = diagnoseElementNotFound(rootWith([el({ id: "target", enabled: false })]), {
      testID: "target",
    });
    expect(disabled.reason).toBe("not-interactive");
    expect(disabled.suggestions).toEqual([
      "Element matches selector but is disabled (enabled=false)",
    ]);
  });
});

describe("diagnostic suggestion laws", () => {
  test("empty text selectors produce no similarity suggestions", () => {
    const result = diagnoseElementNotFound(rootWith([el({ text: "anything" })]), "");
    expect(result).toEqual({ reason: "not-found", suggestions: [], totalElements: 2 });
  });

  test("empty object text, empty testIDs, and unsupported selector shapes produce no suggestions", () => {
    const root = rootWith([el({ text: "anything", id: "anything" })]);
    expect(diagnoseElementNotFound(root, { text: "" }).suggestions).toEqual([]);
    expect(diagnoseElementNotFound(root, { testID: "" }).suggestions).toEqual([]);
    expect(diagnoseElementNotFound(root, { accessibilityLabel: "missing" }).suggestions).toEqual(
      [],
    );
  });

  test("testID suggestions use at least a three-character prefix and keep the first three matches", () => {
    const root = rootWith([
      el({ id: "abc-one" }),
      el({ id: "abc-two" }),
      el({ id: "abc-three" }),
      el({ id: "abc-four" }),
      el({ id: "zzz" }),
    ]);
    const result = diagnoseElementNotFound(root, { testID: "abcdef" });
    expect(result.suggestions).toEqual([
      'Did you mean testID "abc-one"?',
      'Did you mean testID "abc-two"?',
      'Did you mean testID "abc-three"?',
    ]);
  });

  test("testID suggestions do not fall back to a weaker two-character prefix", () => {
    const root = rootWith([el({ id: "ab-decoy" }), el({ id: "abc-real" })]);
    expect(diagnoseElementNotFound(root, { testID: "abcd" }).suggestions).toEqual([
      'Did you mean testID "abc-real"?',
    ]);
  });

  test("text suggestions skip hidden nodes and require a shared three-character prefix", () => {
    const root = rootWith([
      el({ text: "sub hidden", visible: false }),
      el({ text: "sub visible" }),
      el({ text: "unrelated" }),
    ]);
    const result = diagnoseElementNotFound(root, "submit");
    expect(result.suggestions).toEqual(['Did you mean text "sub visible"?']);
  });

  test("short text targets match their full available prefix", () => {
    const root = rootWith([el({ text: "go now" }), el({ text: "stop" })]);
    expect(diagnoseElementNotFound(root, "go").suggestions).toEqual([
      'Did you mean text "go now"?',
    ]);
  });

  test("text suggestions are case-insensitive and use the reverse three-character overlap", () => {
    const root = rootWith([el({ text: "Submit payment now" }), el({ text: "unrelated" })]);
    expect(diagnoseElementNotFound(root, "xsubmit").suggestions).toEqual([
      'Did you mean text "Submit payment now"?',
    ]);
  });

  test("object text selectors use the same similarity contract while regex text selectors do not", () => {
    const root = rootWith([el({ text: "Submit payment now" })]);
    expect(diagnoseElementNotFound(root, { text: "xsubmit" }).suggestions).toEqual([
      'Did you mean text "Submit payment now"?',
    ]);
    expect(diagnoseElementNotFound(root, { text: /xsubmit/ }).suggestions).toEqual([]);
  });

  test("text suggestions compare only the target's first three characters", () => {
    const root = rootWith([el({ text: "xxabx" }), el({ text: "unrelated" })]);
    expect(diagnoseElementNotFound(root, "abxy").suggestions).toEqual([
      'Did you mean text "xxabx"?',
    ]);
  });
});

describe("diagnostic formatting laws", () => {
  test("formats reason, every suggestion, and element count in newline order", () => {
    expect(
      formatDiagnostic({
        reason: "off-screen",
        suggestions: ["first", "second"],
        totalElements: 7,
      }),
    ).toBe(
      "Element exists but is off-screen or has zero size. Try scrolling to it.\nfirst\nsecond\n(7 elements in hierarchy)",
    );
    expect(formatDiagnostic({ reason: "not-found", suggestions: [], totalElements: 0 })).toBe(
      "(0 elements in hierarchy)",
    );
  });

  test("formatting is the exact join of optional reason, all suggestions, and count", () => {
    const reason = fc.constantFrom("not-found", "not-visible", "not-interactive", "off-screen");
    const suggestionText = fc
      .array(fc.constantFrom("a", "b", "c", "-"), { minLength: 1, maxLength: 12 })
      .map((chars) => chars.join(""));
    fc.assert(
      fc.property(
        reason,
        fc.array(suggestionText, { maxLength: 4 }),
        fc.integer({ min: 0, max: 10_000 }),
        (selectedReason, suggestions, totalElements) => {
          const diag: DiagnosticResult = {
            reason: selectedReason,
            suggestions,
            totalElements,
          };
          const reasons: Record<DiagnosticResult["reason"], string | undefined> = {
            "not-found": undefined,
            "not-visible": "Element exists but is not visible.",
            "off-screen": "Element exists but is off-screen or has zero size. Try scrolling to it.",
            "not-interactive": "Element exists but is disabled (not interactive).",
          };
          const expected = [
            ...(reasons[selectedReason] === undefined ? [] : [reasons[selectedReason]]),
            ...suggestions,
            `(${totalElements} elements in hierarchy)`,
          ].join("\n");
          expect(formatDiagnostic(diag)).toBe(expected);
        },
      ),
    );
  });
});
