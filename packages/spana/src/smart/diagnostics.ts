import type { Element } from "../schemas/element.js";
import type { ExtendedSelector, Selector } from "../schemas/selector.js";
import { flattenElements, matchesSelector } from "./element-matcher.js";
import { isRelativeSelector } from "../schemas/selector.js";

export interface DiagnosticResult {
  /** Why the element wasn't found */
  reason: "not-found" | "not-visible" | "not-interactive" | "off-screen";
  /** Suggested similar selectors */
  suggestions: string[];
  /** Total elements in the tree */
  totalElements: number;
}

const REASON_MESSAGES: Record<DiagnosticResult["reason"], string | undefined> = {
  "not-found": undefined,
  "not-visible": "Element exists but is not visible.",
  "off-screen": "Element exists but is off-screen or has zero size. Try scrolling to it.",
  "not-interactive": "Element exists but is disabled (not interactive).",
};

function isOffScreenOrEmpty(el: Element): boolean {
  const b = el.bounds;
  if (![b.x, b.y, b.width, b.height].every(Number.isFinite)) return true;
  return b.width <= 0 || b.height <= 0 || b.x + b.width / 2 < 0 || b.y + b.height / 2 < 0;
}

function diagnoseMatchedElementIssue(
  allElements: Element[],
  simpleSelector: Selector,
  totalElements: number,
): DiagnosticResult | null {
  const matching = allElements.filter((el) => matchesSelector(el, simpleSelector));
  const hiddenCount = matching.filter((el) => el.visible === false).length;
  if (hiddenCount > 0) {
    return {
      reason: "not-visible",
      suggestions: [`Element matches selector but has visible=false (${hiddenCount} match(es))`],
      totalElements,
    };
  }

  const visibleMatches = matching.filter((el) => el.visible !== false);
  const offScreenCount = visibleMatches.filter(isOffScreenOrEmpty).length;
  if (offScreenCount > 0) {
    return {
      reason: "off-screen",
      suggestions: [
        `Element matches selector but is off-screen or has zero size (${offScreenCount} match(es))`,
      ],
      totalElements,
    };
  }

  if (visibleMatches.some((el) => el.enabled === false)) {
    return {
      reason: "not-interactive",
      suggestions: ["Element matches selector but is disabled (enabled=false)"],
      totalElements,
    };
  }

  return null;
}

function collectSimilarSuggestions(allElements: Element[], simpleSelector: Selector): string[] {
  if (typeof simpleSelector === "string") {
    return findSimilarByText(allElements, simpleSelector);
  }
  if ("testID" in simpleSelector && simpleSelector.testID) {
    return findSimilarByTestID(allElements, simpleSelector.testID);
  }
  if ("text" in simpleSelector && typeof simpleSelector.text === "string" && simpleSelector.text) {
    return findSimilarByText(allElements, simpleSelector.text);
  }
  return [];
}

/** Analyze why an element wasn't found and suggest alternatives */
export function diagnoseElementNotFound(
  root: Element,
  selector: ExtendedSelector,
): DiagnosticResult {
  const allElements = flattenElements(root);
  const totalElements = allElements.length;
  const simpleSelector = isRelativeSelector(selector) ? selector.selector : selector;

  const matchedIssue = diagnoseMatchedElementIssue(allElements, simpleSelector, totalElements);
  if (matchedIssue) {
    return matchedIssue;
  }

  return {
    reason: "not-found",
    suggestions: collectSimilarSuggestions(allElements, simpleSelector),
    totalElements,
  };
}

function findSimilarByTestID(elements: Element[], targetId: string): string[] {
  const lower = targetId.toLowerCase();
  const prefix = lower.slice(0, Math.max(3, Math.floor(lower.length / 2)));
  return elements
    .filter((el) => el.id && el.id.toLowerCase().includes(prefix))
    .slice(0, 3)
    .map((el) => `Did you mean testID "${el.id}"?`);
}

function findSimilarByText(elements: Element[], targetText: string): string[] {
  if (targetText === "") return [];
  const lower = targetText.toLowerCase();
  const prefix = lower.slice(0, 3);
  return elements
    .filter((el) => {
      if (!el.text) return false;
      const elLower = el.text.toLowerCase();
      // Check if they share a significant substring
      return elLower.includes(prefix) || lower.includes(elLower.slice(0, 3));
    })
    .filter((el) => el.visible !== false)
    .slice(0, 3)
    .map((el) => `Did you mean text "${el.text}"?`);
}

/** Format diagnostic result into a human-readable suggestion string */
export function formatDiagnostic(diag: DiagnosticResult): string {
  const parts: string[] = [];
  const reasonMessage = REASON_MESSAGES[diag.reason];
  if (reasonMessage !== undefined) {
    parts.push(reasonMessage);
  }

  if (diag.suggestions.length > 0) {
    parts.push(...diag.suggestions);
  }

  parts.push(`(${diag.totalElements} elements in hierarchy)`);

  return parts.join("\n");
}
