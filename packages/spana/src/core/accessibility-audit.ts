import { ifDefined } from "./compact.js";
import type { Platform } from "../schemas/selector.js";

// Platform context

export interface A11yPlatformContext {
  platform: Platform;
}

// Violation types

export interface AccessibilityViolation {
  ruleId: string;
  severity: "critical" | "serious" | "moderate" | "minor";
  description: string;
  helpUrl: string;
  wcagCriteria: string[];
  elements: Array<{ selector: string; html: string; failureSummary: string }>;
}

// normalizeRole

const WEB_TAG_ROLE_MAP = new Map<string, string>([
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
  ["section", "region"],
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
]);

const STATIC_INPUT_ROLE_MAP = new Map<string, string>([
  ["checkbox", "checkbox"],
  ["radio", "radio"],
  ["button", "button"],
  ["submit", "button"],
  ["reset", "button"],
  ["image", "button"],
  ["number", "spinbutton"],
  ["range", "slider"],
]);

function resolveHtmlInputRole(attributes: Record<string, string>): string {
  const inputType = (attributes["type"] ?? "text").toLowerCase();
  const staticRole = STATIC_INPUT_ROLE_MAP.get(inputType);
  if (staticRole !== undefined) return staticRole;
  if (attributes["list"]) return "combobox";
  return inputType === "search" ? "searchbox" : "textbox";
}

function resolveAnchorRole(attributes: Record<string, string>): string | undefined {
  return !("href" in attributes) && Object.keys(attributes).length > 0 ? "generic" : undefined;
}

function resolveImgRole(attributes: Record<string, string>): string {
  return attributes["alt"] === "" ? "presentation" : "img";
}

function resolveSectionRole(attributes: Record<string, string>): string {
  return attributes["aria-label"] || attributes["aria-labelledby"] || attributes["title"]
    ? "region"
    : "generic";
}

function resolveThRole(attributes: Record<string, string>): string {
  const scope = (attributes["scope"] ?? "").toLowerCase();
  return scope === "row" || scope === "rowgroup" ? "rowheader" : "columnheader";
}

function resolveSelectRole(attributes: Record<string, string>): string | undefined {
  return attributes["multiple"] !== undefined || Number(attributes["size"]) > 1
    ? "listbox"
    : undefined;
}

const CONTEXTUAL_WEB_ROLE_RESOLVERS = new Map<
  string,
  (attributes: Record<string, string>) => string | undefined
>([
  ["input", resolveHtmlInputRole],
  ["a", resolveAnchorRole],
  ["img", resolveImgRole],
  ["section", resolveSectionRole],
  ["th", resolveThRole],
  ["select", resolveSelectRole],
]);

const ANDROID_CLASS_ROLE_MAP = new Map<string, string>([
  ["android.widget.Button", "button"],
  ["android.widget.EditText", "textbox"],
  ["android.widget.ImageView", "img"],
  ["android.widget.CheckBox", "checkbox"],
  ["android.widget.Switch", "switch"],
]);

const IOS_TRAIT_ROLE_MAP = new Map<string, string>([
  ["button", "button"],
  ["XCUIElementTypeButton", "button"],
  ["header", "heading"],
  ["link", "link"],
  ["XCUIElementTypeLink", "link"],
  ["image", "img"],
  ["XCUIElementTypeImage", "img"],
  ["staticText", "text"],
  ["XCUIElementTypeStaticText", "text"],
]);

function normalizeWebRole(elementType: string, attributes: Record<string, string>): string {
  if (attributes["role"]) {
    return (attributes["role"].trim().split(/\s+/)[0] ?? "").toLowerCase();
  }
  const tag = elementType.toLowerCase();
  const contextual = CONTEXTUAL_WEB_ROLE_RESOLVERS.get(tag)?.(attributes);
  if (contextual !== undefined) return contextual;
  return WEB_TAG_ROLE_MAP.get(tag) ?? "generic";
}

export function normalizeRole(
  platform: Platform,
  elementType: string,
  attributes: Record<string, string> = {},
): string {
  switch (platform) {
    case "web":
    case "electron":
    case "electrobun":
      return normalizeWebRole(elementType, attributes);
    case "android":
    case "android-tv":
    case "harmonyos":
      return ANDROID_CLASS_ROLE_MAP.get(elementType) ?? elementType;
    case "ios":
    case "tvos":
      return IOS_TRAIT_ROLE_MAP.get(elementType) ?? elementType;
    case "macos":
    case "windows":
      return elementType.replace(/^AX/, "").toLowerCase();
    case "linux":
    case "wasm":
      return elementType.toLowerCase();
  }
  return elementType.toLowerCase();
}

// isFocusable

const WEB_FOCUSABLE_TAGS = new Set([
  "a",
  "button",
  "input",
  "textarea",
  "select",
  "details",
  "summary",
]);

function getWebElementTag(element: {
  readonly tag?: string | undefined;
  readonly elementType?: string | undefined;
}): string {
  if (typeof element.tag === "string") return element.tag.toLowerCase();
  if (typeof element.elementType === "string") return element.elementType.toLowerCase();
  return "";
}

function hasNonNegativeTabindex(tabindex: string | number | boolean | null | undefined): boolean {
  if (tabindex === undefined || tabindex === null) return false;
  const idx = Number(tabindex);
  return !Number.isNaN(idx) && idx >= 0;
}

function isWebFocusable(element: {
  readonly tag?: string | undefined;
  readonly elementType?: string | undefined;
  readonly tabindex?: string | number | null | undefined;
  readonly attributes?:
    | Readonly<Record<string, string | number | boolean | null | undefined>>
    | undefined;
}): boolean {
  if (WEB_FOCUSABLE_TAGS.has(getWebElementTag(element))) return true;
  const tabindex = element.tabindex ?? element.attributes?.["tabindex"];
  return hasNonNegativeTabindex(tabindex);
}

export function isFocusable(
  element: {
    readonly tag?: string | undefined;
    readonly elementType?: string | undefined;
    readonly tabindex?: string | number | null | undefined;
    readonly attributes?:
      | Readonly<Record<string, string | number | boolean | null | undefined>>
      | undefined;
    readonly focused?: boolean | undefined;
    readonly clickable?: boolean | undefined;
    readonly accessibilityLabel?: string | undefined;
  },
  context: A11yPlatformContext,
): boolean {
  switch (context.platform) {
    case "web":
    case "electron":
    case "electrobun":
      return isWebFocusable(element);
    case "android":
    case "android-tv":
    case "harmonyos":
      return element.focused === true || element.clickable === true;
    case "ios":
    case "tvos":
      return (
        (typeof element.accessibilityLabel === "string" && element.accessibilityLabel.length > 0) ||
        element.clickable === true
      );
    case "macos":
    case "windows":
    case "linux":
      return element.focused === true || element.clickable === true;
  }
  return false;
}

// filterViolations

const SEVERITY_ORDER: Record<AccessibilityViolation["severity"], number> = {
  minor: 0,
  moderate: 1,
  serious: 2,
  critical: 3,
};

export function filterViolations(
  violations: AccessibilityViolation[],
  minSeverity: AccessibilityViolation["severity"],
): AccessibilityViolation[] {
  const minLevel = SEVERITY_ORDER[minSeverity];
  return violations.filter((v) => SEVERITY_ORDER[v.severity] >= minLevel);
}

// formatViolationSummary

export function formatViolationSummary(violations: AccessibilityViolation[]): string {
  const total = violations.length;
  const critical = violations.filter((v) => v.severity === "critical").length;
  const serious = violations.filter((v) => v.severity === "serious").length;
  return `Accessibility audit failed: ${total} violations (${critical} critical, ${serious} serious)`;
}

// AuditOptions / buildAxeConfig

export interface AuditOptions {
  rules?: string[];
  disabledRules?: string[];
  exclude?: string[];
  include?: string[];
  tags?: string[];
}

function buildAxeRules(
  rules?: string[],
  disabledRules?: string[],
): Record<string, { enabled: boolean }> | undefined {
  const hasRules = Boolean(rules && rules.length > 0);
  const hasDisabled = Boolean(disabledRules && disabledRules.length > 0);
  if (!hasRules && !hasDisabled) return undefined;

  const rulesConfig: Record<string, { enabled: boolean }> = {};
  for (const ruleId of rules ?? []) {
    rulesConfig[ruleId] = { enabled: true };
  }
  for (const ruleId of disabledRules ?? []) {
    rulesConfig[ruleId] = { enabled: false };
  }
  return rulesConfig;
}

function buildAxeContext(
  include?: string[],
  exclude?: string[],
): { include?: string[]; exclude?: string[] } | undefined {
  const validInclude = include && include.length > 0 ? include : undefined;
  const validExclude = exclude && exclude.length > 0 ? exclude : undefined;
  if (!validInclude && !validExclude) return undefined;

  return {
    ...ifDefined(validInclude, (v) => ({ include: v })),
    ...ifDefined(validExclude, (v) => ({ exclude: v })),
  };
}

export function buildAxeConfig(options: AuditOptions) {
  const rules = buildAxeRules(options.rules, options.disabledRules);
  const runOnly =
    options.tags && options.tags.length > 0
      ? { type: "tag" as const, values: options.tags }
      : undefined;
  const context = buildAxeContext(options.include, options.exclude);

  return {
    ...ifDefined(rules, (v) => ({ rules: v })),
    ...ifDefined(runOnly, (v) => ({ runOnly: v })),
    ...ifDefined(context, (v) => ({ context: v })),
  };
}
