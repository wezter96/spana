import { describe, expect, test } from "bun:test";
import {
  buildAxeConfig,
  filterViolations,
  formatViolationSummary,
  isFocusable,
  normalizeRole,
  type AccessibilityViolation,
} from "./accessibility-audit.js";

describe("web tag role map is exact", () => {
  const cases: Array<[string, string]> = [
    ["button", "button"],
    ["a", "link"],
    ["h1", "heading"],
    ["h2", "heading"],
    ["h3", "heading"],
    ["h4", "heading"],
    ["h5", "heading"],
    ["h6", "heading"],
    ["textarea", "textbox"],
    ["select", "combobox"],
    ["img", "img"],
    ["nav", "navigation"],
    ["main", "main"],
    ["header", "banner"],
    ["footer", "contentinfo"],
    ["aside", "complementary"],
    ["article", "article"],
    ["form", "form"],
    ["fieldset", "group"],
    ["table", "table"],
    ["tr", "row"],
    ["td", "cell"],
    ["th", "columnheader"],
    ["ul", "list"],
    ["ol", "list"],
    ["li", "listitem"],
    ["dialog", "dialog"],
    ["progress", "progressbar"],
    ["hr", "separator"],
    ["option", "option"],
  ];
  for (const [tag, role] of cases) {
    test(`${tag} maps to ${role}`, () => {
      expect(normalizeRole("web", tag)).toBe(role);
    });
  }

  test("unknown tags fall back to generic", () => {
    expect(normalizeRole("web", "marquee")).toBe("generic");
    expect(normalizeRole("web", "div")).toBe("generic");
  });
});

describe("contextual web role resolvers", () => {
  test("input type map is exact and case-insensitive", () => {
    const typed: Array<[string, string]> = [
      ["checkbox", "checkbox"],
      ["radio", "radio"],
      ["button", "button"],
      ["submit", "button"],
      ["reset", "button"],
      ["image", "button"],
      ["number", "spinbutton"],
      ["range", "slider"],
    ];
    for (const [type, role] of typed) {
      expect(normalizeRole("web", "input", { type })).toBe(role);
    }
    expect(normalizeRole("web", "input", { type: "CHECKBOX" })).toBe("checkbox");
    expect(normalizeRole("web", "input", {})).toBe("textbox");
    expect(normalizeRole("web", "input", { type: "email" })).toBe("textbox");
    expect(normalizeRole("web", "input", { type: "search" })).toBe("searchbox");
    expect(normalizeRole("web", "input", { type: "search", list: "x" })).toBe("combobox");
    expect(normalizeRole("web", "input", { list: "opts" })).toBe("combobox");
  });

  test("anchors without href but with attributes are generic", () => {
    expect(normalizeRole("web", "a", { id: "x" })).toBe("generic");
    expect(normalizeRole("web", "a", { href: "/x" })).toBe("link");
    expect(normalizeRole("web", "a", {})).toBe("link");
  });

  test("images with empty alt are presentation", () => {
    expect(normalizeRole("web", "img", { alt: "" })).toBe("presentation");
    expect(normalizeRole("web", "img", { alt: "cat" })).toBe("img");
    expect(normalizeRole("web", "img", {})).toBe("img");
  });

  test("sections need a label to be regions", () => {
    expect(normalizeRole("web", "section", { "aria-label": "x" })).toBe("region");
    expect(normalizeRole("web", "section", { "aria-labelledby": "x" })).toBe("region");
    expect(normalizeRole("web", "section", { title: "x" })).toBe("region");
    expect(normalizeRole("web", "section", {})).toBe("generic");
  });

  test("th scope row or rowgroup becomes rowheader case-insensitively", () => {
    expect(normalizeRole("web", "th", { scope: "row" })).toBe("rowheader");
    expect(normalizeRole("web", "th", { scope: "ROWGROUP" })).toBe("rowheader");
    expect(normalizeRole("web", "th", { scope: "col" })).toBe("columnheader");
    expect(normalizeRole("web", "th", {})).toBe("columnheader");
  });

  test("select with multiple or size above one is listbox", () => {
    expect(normalizeRole("web", "select", { multiple: "" })).toBe("listbox");
    expect(normalizeRole("web", "select", { size: "2" })).toBe("listbox");
    expect(normalizeRole("web", "select", { size: "1" })).toBe("combobox");
    expect(normalizeRole("web", "select", {})).toBe("combobox");
  });

  test("explicit role attribute wins with first token lowercased", () => {
    expect(normalizeRole("web", "div", { role: "BUTTON extra" })).toBe("button");
    expect(normalizeRole("web", "a", { role: "  tab  " })).toBe("tab");
  });
});

describe("native platform role maps", () => {
  test("android classes map exactly", () => {
    expect(normalizeRole("android", "android.widget.Button")).toBe("button");
    expect(normalizeRole("android", "android.widget.EditText")).toBe("textbox");
    expect(normalizeRole("android", "android.widget.ImageView")).toBe("img");
    expect(normalizeRole("android", "android.widget.CheckBox")).toBe("checkbox");
    expect(normalizeRole("android", "android.widget.Switch")).toBe("switch");
    expect(normalizeRole("android", "android.widget.TextView")).toBe("android.widget.TextView");
  });

  test("ios traits map exactly", () => {
    expect(normalizeRole("ios", "XCUIElementTypeButton")).toBe("button");
    expect(normalizeRole("ios", "header")).toBe("heading");
    expect(normalizeRole("ios", "XCUIElementTypeLink")).toBe("link");
    expect(normalizeRole("ios", "XCUIElementTypeImage")).toBe("img");
    expect(normalizeRole("ios", "XCUIElementTypeStaticText")).toBe("text");
    expect(normalizeRole("ios", "XCUIElementTypeCell")).toBe("XCUIElementTypeCell");
  });

  test("macos strips the AX prefix and lowercases", () => {
    expect(normalizeRole("macos", "AXButton")).toBe("button");
    expect(normalizeRole("macos", "AXCheckBox")).toBe("checkbox");
  });

  test("linux and wasm lowercase without stripping", () => {
    expect(normalizeRole("linux", "AXButton")).toBe("axbutton");
    expect(normalizeRole("wasm", "Button")).toBe("button");
  });
});

describe("focusability boundaries", () => {
  test("web focusable tags are exact", () => {
    for (const tag of ["a", "button", "input", "textarea", "select", "details", "summary"]) {
      expect(isFocusable({ tag }, { platform: "web" })).toBe(true);
    }
    expect(isFocusable({ tag: "div" }, { platform: "web" })).toBe(false);
    expect(isFocusable({ tag: "span" }, { platform: "web" })).toBe(false);
  });

  test("web tabindex zero or positive makes any tag focusable", () => {
    expect(isFocusable({ tag: "div", tabindex: 0 }, { platform: "web" })).toBe(true);
    expect(isFocusable({ tag: "div", tabindex: "2" }, { platform: "web" })).toBe(true);
    expect(isFocusable({ tag: "div", tabindex: -1 }, { platform: "web" })).toBe(false);
    expect(isFocusable({ tag: "div", tabindex: "abc" }, { platform: "web" })).toBe(false);
    expect(isFocusable({ tag: "div", attributes: { tabindex: 0 } }, { platform: "web" })).toBe(
      true,
    );
  });

  test("web elementType falls back when tag is absent", () => {
    expect(isFocusable({ elementType: "button" }, { platform: "web" })).toBe(true);
    expect(isFocusable({ elementType: "DIV" }, { platform: "web" })).toBe(false);
  });

  test("android focusability needs focused or clickable", () => {
    expect(isFocusable({ tag: "x", focused: true }, { platform: "android" })).toBe(true);
    expect(isFocusable({ tag: "x", clickable: true }, { platform: "android" })).toBe(true);
    expect(isFocusable({ tag: "x" }, { platform: "android" })).toBe(false);
    expect(isFocusable({ tag: "x", accessibilityLabel: "y" }, { platform: "android" })).toBe(false);
  });

  test("ios focusability needs a non-empty label or clickable", () => {
    expect(isFocusable({ tag: "x", accessibilityLabel: "y" }, { platform: "ios" })).toBe(true);
    expect(isFocusable({ tag: "x", accessibilityLabel: "" }, { platform: "ios" })).toBe(false);
    expect(isFocusable({ tag: "x", clickable: true }, { platform: "ios" })).toBe(true);
    expect(isFocusable({ tag: "x", focused: true }, { platform: "ios" })).toBe(false);
  });

  test("desktop platforms mirror the android rule", () => {
    for (const platform of ["macos", "windows", "linux"] as const) {
      expect(isFocusable({ tag: "x", focused: true }, { platform })).toBe(true);
      expect(isFocusable({ tag: "x", clickable: true }, { platform })).toBe(true);
      expect(isFocusable({ tag: "x" }, { platform })).toBe(false);
    }
  });
});

describe("violation filtering and summary boundaries", () => {
  function violation(severity: AccessibilityViolation["severity"]): AccessibilityViolation {
    return {
      ruleId: "r",
      severity,
      description: "d",
      helpUrl: "u",
      wcagCriteria: [],
      elements: [],
    };
  }

  test("severity filtering is inclusive at the exact threshold", () => {
    const all = [
      violation("minor"),
      violation("moderate"),
      violation("serious"),
      violation("critical"),
    ];
    expect(filterViolations(all, "minor")).toHaveLength(4);
    expect(filterViolations(all, "moderate").map((v) => v.severity)).toEqual([
      "moderate",
      "serious",
      "critical",
    ]);
    expect(filterViolations(all, "serious").map((v) => v.severity)).toEqual([
      "serious",
      "critical",
    ]);
    expect(filterViolations(all, "critical").map((v) => v.severity)).toEqual(["critical"]);
  });

  test("summary counts violations exactly", () => {
    const violations = [violation("critical"), violation("critical"), violation("serious")];
    expect(formatViolationSummary(violations)).toBe(
      "Accessibility audit failed: 3 violations (2 critical, 1 serious)",
    );
    expect(formatViolationSummary([])).toBe(
      "Accessibility audit failed: 0 violations (0 critical, 0 serious)",
    );
  });
});

describe("axe config builder boundaries", () => {
  test("empty options produce an empty config", () => {
    expect(buildAxeConfig({})).toEqual({});
  });

  test("rules enable and disabled rules disable exactly", () => {
    expect(buildAxeConfig({ rules: ["a", "b"], disabledRules: ["c"] })).toEqual({
      rules: { a: { enabled: true }, b: { enabled: true }, c: { enabled: false } },
    });
  });

  test("empty rule lists produce no rules key", () => {
    expect(buildAxeConfig({ rules: [], disabledRules: [] })).toEqual({});
  });

  test("tags produce a runOnly tag filter", () => {
    expect(buildAxeConfig({ tags: ["wcag2a"] })).toEqual({
      runOnly: { type: "tag", values: ["wcag2a"] },
    });
    expect(buildAxeConfig({ tags: [] })).toEqual({});
  });

  test("include and exclude form the context only when non-empty", () => {
    expect(buildAxeConfig({ include: ["#a"], exclude: ["#b"] })).toEqual({
      context: { include: ["#a"], exclude: ["#b"] },
    });
    expect(buildAxeConfig({ include: ["#a"] })).toEqual({ context: { include: ["#a"] } });
    expect(buildAxeConfig({ exclude: ["#b"] })).toEqual({ context: { exclude: ["#b"] } });
    expect(buildAxeConfig({ include: [], exclude: [] })).toEqual({});
  });
});
