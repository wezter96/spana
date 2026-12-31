import { Predicate } from "effect";
import { isRecord } from "../core/type-guards.js";
import type { Element } from "../schemas/element.js";
import {
  isRelativeSelector,
  type ExtendedSelector,
  type ObjectSelector,
  type RelativeSelector,
  type Selector,
  type SelectorModifiers,
  type SystemUIElementType,
} from "../schemas/selector.js";

const SYSTEM_UI_ELEMENT_TYPES: ReadonlyMap<string, ReadonlySet<string>> = new Map<
  SystemUIElementType,
  ReadonlySet<string>
>([
  [
    "textField",
    new Set([
      "xcuielementtypetextfield",
      "xcuielementtypesearchfield",
      "xcuielementtypetextview",
      "android.widget.edittext",
      "android.widget.autocompletetextview",
      "input",
      "textarea",
    ]),
  ],
  ["secureTextField", new Set(["xcuielementtypesecuretextfield", "android.widget.edittext"])],
  [
    "button",
    new Set([
      "xcuielementtypebutton",
      "android.widget.button",
      "android.widget.imagebutton",
      "button",
    ]),
  ],
  [
    "switch",
    new Set([
      "xcuielementtypeswitch",
      "xcuielementtypetoggle",
      "android.widget.switch",
      "android.widget.checkbox",
      "android.widget.togglebutton",
    ]),
  ],
  ["link", new Set(["xcuielementtypelink", "a"])],
  ["text", new Set(["xcuielementtypestatictext", "android.widget.textview"])],
]);

type RoleSelector = Extract<ObjectSelector, { role: string }>;
type NonPointObjectSelector = Exclude<ObjectSelector, { point: { x: number; y: number } }>;
type RuntimeObjectSelector = Exclude<Selector, string>;
type CompositionSelector =
  | Extract<ObjectSelector, { anyOf: Selector[] }>
  | Extract<ObjectSelector, { allOf: Selector[] }>;
type ElementMatcher = (element: Element) => boolean;

interface CompiledSelector {
  readonly match: ElementMatcher;
  readonly unevaluable: boolean;
}

interface CompiledModifiers {
  readonly checks: ElementMatcher[];
  readonly unevaluable: boolean;
}

const NEVER_MATCH: ElementMatcher = () => false;
const UNEVALUABLE_SELECTOR: CompiledSelector = { match: NEVER_MATCH, unevaluable: true };

function isObjectSelector(selector: Selector): selector is RuntimeObjectSelector {
  return typeof selector === "object" && selector !== null && !Array.isArray(selector);
}

function isRuntimeSelectorInput(selector: unknown): selector is Selector {
  return (
    typeof selector === "string" ||
    (typeof selector === "object" && selector !== null && !Array.isArray(selector))
  );
}

function pushChildrenReversed(stack: Element[], children: readonly Element[] | undefined): void {
  if (!children) return;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child) stack.push(child);
  }
}

/** Flatten an element tree into a list (iterative DFS — avoids recursive spread allocation) */
export function flattenElements(root: Element): Element[] {
  const result: Element[] = [];
  const seen = new Set<Element>();
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    result.push(node);
    pushChildrenReversed(stack, node.children);
  }
  return result;
}

const WS_RUN_RE = /\s+/g;
const NEEDS_WS_NORM_RE =
  /[\t\n\r\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|  |^ | $/;

function normalizeWs(s: string): string {
  if (s.length === 0 || !NEEDS_WS_NORM_RE.test(s)) return s;
  return s.replaceAll(WS_RUN_RE, " ").trim();
}

function normalizeNonEmpty(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const norm = normalizeWs(s);
  return norm.length > 0 ? norm : undefined;
}

interface CompiledTextSpec {
  readonly regex?: RegExp;
  readonly needle?: string;
  readonly exact: boolean;
  readonly never?: boolean;
}

function compileTextSpec(spec: unknown, exact?: boolean): CompiledTextSpec {
  if (Predicate.isRegExp(spec)) {
    return { regex: new RegExp(spec.source, spec.flags), exact: Boolean(exact) };
  }
  if (typeof spec !== "string") return { exact: Boolean(exact), never: true };
  const norm = normalizeWs(spec);
  if (norm.length === 0 && (spec.length > 0 || !exact)) {
    return { exact: Boolean(exact), never: true };
  }
  return { needle: exact ? norm : norm.toLowerCase(), exact: Boolean(exact) };
}

function matchCompiledTextSpec(actual: string, compiled: CompiledTextSpec): boolean {
  if (compiled.never) return false;
  const normActual = normalizeWs(actual);
  if (compiled.regex) {
    compiled.regex.lastIndex = 0;
    return compiled.regex.test(actual) || compiled.regex.test(normActual);
  }
  return compiled.exact
    ? normActual === compiled.needle
    : normActual.toLowerCase().includes(compiled.needle ?? "");
}

function getOwnAccessibleName(element: Element): string | undefined {
  return (
    normalizeNonEmpty(element.accessibilityLabel) ??
    normalizeNonEmpty(element.attributes?.["aria-label"]) ??
    normalizeNonEmpty(element.text)
  );
}

function collectDescendantNames(children: readonly Element[]): string[] {
  const parts: string[] = [];
  const seen = new Set<Element>();
  const stack: Element[] = [];
  pushChildrenReversed(stack, children);

  while (stack.length > 0) {
    const child = stack.pop();
    if (!child || seen.has(child)) continue;
    seen.add(child);
    if (child.attributes?.["aria-hidden"] === "true" || child.visible === false) {
      continue;
    }
    const directLabel = normalizeNonEmpty(
      child.accessibilityLabel ?? child.attributes?.["aria-label"],
    );
    if (directLabel) {
      parts.push(directLabel);
      continue;
    }
    const text = normalizeNonEmpty(child.text);
    if (text) parts.push(text);
    pushChildrenReversed(stack, child.children);
  }

  return parts;
}

function computeAccessibleName(element: Element): string {
  const ownName = getOwnAccessibleName(element);
  if (ownName !== undefined) return ownName;
  if (!element.children || element.children.length === 0) return "";
  const parts = collectDescendantNames(element.children);
  const onlyPart = parts[0];
  return parts.length === 1 && onlyPart !== undefined ? onlyPart : normalizeWs(parts.join(" "));
}

function hasMatchingDescendant(element: Element, predicate: (el: Element) => boolean): boolean {
  if (!element.children || element.children.length === 0) return false;
  const seen = new Set<Element>();
  const stack: Element[] = [];
  pushChildrenReversed(stack, element.children);
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    if (node !== element && predicate(node)) return true;
    pushChildrenReversed(stack, node.children);
  }
  return false;
}

function matchesPressedState(element: Element, pressed: boolean | undefined): boolean {
  if (pressed === undefined) return true;
  const ariaPressed = (element.attributes?.["aria-pressed"] ?? "").trim().toLowerCase();
  return pressed ? ariaPressed === "true" : ariaPressed === "false";
}

function compileRoleMatcher(selector: RoleSelector): CompiledSelector {
  const roleLower = selector.role.toLowerCase();
  const includeHidden = Boolean(selector.includeHidden);
  const pressed = selector.pressed;
  const compiledName =
    selector.name !== undefined ? compileTextSpec(selector.name, selector.exact) : undefined;

  return {
    match: (element) => {
      if (!includeHidden && element.attributes?.["aria-hidden"] === "true") return false;
      const elRole = (element.attributes?.role ?? element.elementType ?? "").toLowerCase();
      if (elRole !== roleLower || !matchesPressedState(element, pressed)) return false;
      return compiledName === undefined
        ? true
        : matchCompiledTextSpec(computeAccessibleName(element), compiledName);
    },
    unevaluable: Boolean(compiledName?.never),
  };
}

function compileIdentityMatcher(selector: NonPointObjectSelector): CompiledSelector | undefined {
  if ("testID" in selector) return { match: (el) => el.id === selector.testID, unevaluable: false };
  if ("text" in selector) {
    const compiled = compileTextSpec(selector.text, selector.exact);
    return {
      match: (el) => el.text !== undefined && matchCompiledTextSpec(el.text, compiled),
      unevaluable: Boolean(compiled.never),
    };
  }
  if ("accessibilityLabel" in selector) {
    return {
      match: (el) => el.accessibilityLabel === selector.accessibilityLabel,
      unevaluable: false,
    };
  }
  if ("type" in selector) {
    const allowed = SYSTEM_UI_ELEMENT_TYPES.get(selector.type);
    return {
      match: allowed ? (el) => allowed.has((el.elementType ?? "").toLowerCase()) : NEVER_MATCH,
      unevaluable: false,
    };
  }
  return undefined;
}

function compileBaseMatcher(
  selector: NonPointObjectSelector,
  visiting: Set<object>,
  depth: number,
): CompiledSelector {
  const identityMatcher = compileIdentityMatcher(selector);
  if (identityMatcher) return identityMatcher;
  if ("role" in selector) {
    return typeof selector.role === "string" ? compileRoleMatcher(selector) : UNEVALUABLE_SELECTOR;
  }
  if ("css" in selector) return { match: NEVER_MATCH, unevaluable: false };
  if ("anyOf" in selector && Array.isArray(selector.anyOf)) {
    const branches = selector.anyOf.map((branch) =>
      compileSelectorResult(branch, visiting, depth + 1),
    );
    return {
      match: (el) => branches.some((branch) => branch.match(el)),
      unevaluable: branches.some((branch) => branch.unevaluable),
    };
  }
  if ("allOf" in selector && Array.isArray(selector.allOf)) {
    if (selector.allOf.length === 0) return { match: NEVER_MATCH, unevaluable: false };
    const branches = selector.allOf.map((branch) =>
      compileSelectorResult(branch, visiting, depth + 1),
    );
    return {
      match: (el) => branches.every((branch) => branch.match(el)),
      unevaluable: branches.some((branch) => branch.unevaluable),
    };
  }
  return UNEVALUABLE_SELECTOR;
}

function compileModifierChecks(
  selector: SelectorModifiers,
  visiting: Set<object>,
  depth: number,
): CompiledModifiers {
  const checks: ElementMatcher[] = [];
  let unevaluable = false;
  if (selector.hasText !== undefined) {
    const compiled = compileTextSpec(selector.hasText, false);
    if (compiled.never) unevaluable = true;
    checks.push((el) => matchCompiledTextSpec(el.text ?? el.accessibilityLabel ?? "", compiled));
  }
  if (selector.hasNotText !== undefined) {
    const compiled = compileTextSpec(selector.hasNotText, false);
    if (compiled.never) {
      unevaluable = true;
      checks.push(NEVER_MATCH);
    } else {
      checks.push((el) => !matchCompiledTextSpec(el.text ?? el.accessibilityLabel ?? "", compiled));
    }
  }
  if (selector.has !== undefined) {
    const desc = compileSelectorResult(selector.has, visiting, depth + 1);
    if (desc.unevaluable) unevaluable = true;
    checks.push((el) => hasMatchingDescendant(el, desc.match));
  }
  if (selector.hasNot !== undefined) {
    const desc = compileSelectorResult(selector.hasNot, visiting, depth + 1);
    if (desc.unevaluable) {
      // Fail closed when negation cannot evaluate (depth limit, cycle, or malformed operand).
      unevaluable = true;
      checks.push(NEVER_MATCH);
    } else {
      checks.push((el) => !hasMatchingDescendant(el, desc.match));
    }
  }
  return { checks, unevaluable };
}

function compileSelectorResult(
  selector: Selector,
  visiting: Set<object> = new Set(),
  depth = 0,
): CompiledSelector {
  if (typeof selector === "string") {
    const compiled = compileTextSpec(selector, false);
    return {
      match: (el) => el.text !== undefined && matchCompiledTextSpec(el.text, compiled),
      unevaluable: Boolean(compiled.never),
    };
  }
  if (!isObjectSelector(selector) || visiting.has(selector) || depth >= 128) {
    return UNEVALUABLE_SELECTOR;
  }
  visiting.add(selector);
  try {
    if ("point" in selector) {
      const point: unknown = selector.point;
      const x = isRecord(point) ? point["x"] : undefined;
      const y = isRecord(point) ? point["y"] : undefined;
      if (
        typeof x !== "number" ||
        typeof y !== "number" ||
        !Number.isFinite(x) ||
        !Number.isFinite(y)
      ) {
        return UNEVALUABLE_SELECTOR;
      }
      return {
        match: (el) => {
          const b = el.bounds;
          return (
            [b.x, b.y, b.width, b.height].every(Number.isFinite) &&
            x >= b.x &&
            x <= b.x + b.width &&
            y >= b.y &&
            y <= b.y + b.height
          );
        },
        unevaluable: false,
      };
    }
    const base = compileBaseMatcher(selector, visiting, depth);
    const modifiers = compileModifierChecks(selector, visiting, depth);
    const unevaluable = base.unevaluable || modifiers.unevaluable;
    if (modifiers.checks.length === 0) return { match: base.match, unevaluable };
    return {
      match: (el) => base.match(el) && modifiers.checks.every((check) => check(el)),
      unevaluable,
    };
  } finally {
    visiting.delete(selector);
  }
}

/** Compile a selector into a reusable per-element predicate so specs are normalized once per search. */
function compileSelectorMatcher(
  selector: Selector,
  visiting: Set<object> = new Set(),
  depth = 0,
): ElementMatcher {
  return compileSelectorResult(selector, visiting, depth).match;
}

/** Check if an element matches a selector */
export function matchesSelector(element: Element, selector: Selector): boolean {
  return compileSelectorMatcher(selector)(element);
}

function pickSingleMatch(item: Element | undefined): Element[] {
  return item ? [item] : [];
}

function sliceMatchedElements(matched: Element[], selector: Selector): Element[] {
  if (!isObjectSelector(selector) || "point" in selector) return matched;
  if (selector.first) return pickSingleMatch(matched[0]);
  if (selector.last) return pickSingleMatch(matched.at(-1));
  if (selector.nth !== undefined) {
    const idx = selector.nth < 0 ? matched.length + selector.nth : selector.nth;
    return pickSingleMatch(idx >= 0 ? matched[idx] : undefined);
  }
  return matched;
}

function shouldSkipAriaHidden(selector: Selector): boolean {
  return isObjectSelector(selector) && "role" in selector && !selector.includeHidden;
}

function isFirstOnlySelector(selector: Selector): boolean {
  return isObjectSelector(selector) && !("point" in selector) && Boolean(selector.first);
}

function isOperativeCompositionSelector(selector: Selector): selector is CompositionSelector {
  if (!isObjectSelector(selector) || "point" in selector) return false;
  if (
    "testID" in selector ||
    "text" in selector ||
    "accessibilityLabel" in selector ||
    "type" in selector ||
    "role" in selector ||
    "css" in selector
  ) {
    return false;
  }
  return (
    ("anyOf" in selector && Array.isArray(selector.anyOf)) ||
    ("allOf" in selector && Array.isArray(selector.allOf))
  );
}

function unionBranchMatches(flat: readonly Element[], branches: readonly Element[][]): Element[] {
  const union = new Set(branches.flat());
  return flat.filter((element) => union.has(element));
}

function intersectBranchMatches(
  flat: readonly Element[],
  branches: readonly Element[][],
): Element[] {
  if (branches.length === 0) return [];
  const sets = branches.map((branch) => new Set(branch));
  return flat.filter((element) => sets.every((branch) => branch.has(element)));
}

function evaluateSimpleSelectorSet(
  root: Element,
  selector: Selector,
  visiting: Set<object>,
  depth: number,
): Element[] {
  const skipAriaHidden = shouldSkipAriaHidden(selector);
  const matcher = compileSelectorMatcher(selector, visiting, depth);
  const stopOnFirst = isFirstOnlySelector(selector);
  const matched: Element[] = [];
  const seen = new Set<Element>();
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const element = stack.pop();
    if (!element || seen.has(element)) continue;
    seen.add(element);
    if (skipAriaHidden && element.attributes?.["aria-hidden"] === "true") continue;
    if (matcher(element)) {
      matched.push(element);
      if (stopOnFirst) return matched;
    }
    pushChildrenReversed(stack, element.children);
  }
  return sliceMatchedElements(matched, selector);
}

function evaluateSelectorSet(
  root: Element,
  getFlat: () => readonly Element[],
  selector: Selector,
  visiting: Set<object>,
  depth: number,
): Element[] {
  if (!isOperativeCompositionSelector(selector)) {
    return evaluateSimpleSelectorSet(root, selector, visiting, depth);
  }
  if (visiting.has(selector) || depth >= 128) return [];

  visiting.add(selector);
  try {
    const branches = (
      "anyOf" in selector && Array.isArray(selector.anyOf)
        ? selector.anyOf
        : "allOf" in selector && Array.isArray(selector.allOf)
          ? selector.allOf
          : []
    ).map((branch) => evaluateSelectorSet(root, getFlat, branch, visiting, depth + 1));
    const flat = branches.length > 0 ? getFlat() : [];
    let matched =
      "anyOf" in selector && Array.isArray(selector.anyOf)
        ? unionBranchMatches(flat, branches)
        : intersectBranchMatches(flat, branches);
    const modifierChecks = compileModifierChecks(selector, visiting, depth).checks;
    if (modifierChecks.length > 0) {
      matched = matched.filter((element) => modifierChecks.every((check) => check(element)));
    }
    return sliceMatchedElements(matched, selector);
  } finally {
    visiting.delete(selector);
  }
}

/** Find all elements matching a selector */
export function findElements(root: Element, selector: Selector): Element[] {
  let flat: Element[] | undefined;
  const getFlat = () => (flat ??= flattenElements(root));
  return evaluateSelectorSet(root, getFlat, selector, new Set(), 0);
}

interface ElementPath {
  element: Element;
  ancestors: Element[];
}

function isProbablyOnScreen(element: Element): boolean {
  const b = element.bounds;
  if (![b.x, b.y, b.width, b.height].every(Number.isFinite)) return false;
  const centerX = b.x + b.width / 2;
  const centerY = b.y + b.height / 2;
  return b.width > 0 && b.height > 0 && centerX >= 0 && centerY >= 0;
}

function isElementNode(value: unknown): value is Element {
  if (!isRecord(value)) return false;
  const b = value["bounds"];
  return (
    isRecord(b) &&
    typeof b["x"] === "number" &&
    typeof b["y"] === "number" &&
    typeof b["width"] === "number" &&
    typeof b["height"] === "number"
  );
}

function findPathToElement(root: Element, target: Element): ElementPath | undefined {
  const seen = new Set<Element>();
  const stack: ElementPath[] = [{ element: root, ancestors: [] }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current.element)) continue;
    seen.add(current.element);
    if (current.element === target) return current;
    const children: readonly unknown[] | undefined = current.element.children;
    if (!children) continue;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (isElementNode(child)) {
        stack.push({ element: child, ancestors: [...current.ancestors, current.element] });
      }
    }
  }
  return undefined;
}

function isActionable(element: Element): boolean {
  return (
    element.visible !== false &&
    element.enabled !== false &&
    element.clickable === true &&
    isProbablyOnScreen(element)
  );
}

function resolveActionTarget(root: Element, element: Element): Element {
  const path = findPathToElement(root, element);
  if (!path) return element;
  return [path.element, ...path.ancestors.toReversed()].find(isActionable) ?? element;
}

/** Find the best matching element — prefer clickable, then deepest */
export function findElement(root: Element, selector: Selector): Element | undefined {
  const visibleMatches = findElements(root, selector).filter(
    (el) => el.visible !== false && isProbablyOnScreen(el),
  );
  if (visibleMatches.length === 0) return undefined;
  return visibleMatches.findLast((el) => el.clickable) ?? visibleMatches.at(-1);
}

/** Find the best actionable target for touch-style interactions. */
export function findActionElement(root: Element, selector: Selector): Element | undefined {
  const match = findElement(root, selector);
  return match ? resolveActionTarget(root, match) : undefined;
}

/** Calculate the center point of an element's bounds */
export function centerOf(element: Element) {
  return {
    x: Math.round(element.bounds.x + element.bounds.width / 2),
    y: Math.round(element.bounds.y + element.bounds.height / 2),
  };
}

/** Format a selector (simple or extended) as a human-readable string for error messages */
export function formatSelector(sel: ExtendedSelector): string {
  const visiting = new Set<object>();
  if (!isRelativeSelector(sel)) return formatSimpleSelector(sel, visiting, 0);
  visiting.add(sel);
  try {
    const parts = [formatSimpleSelector(sel.selector, visiting, 1)];
    if (sel.below) parts.push(`below ${formatSimpleSelector(sel.below, visiting, 1)}`);
    if (sel.above) parts.push(`above ${formatSimpleSelector(sel.above, visiting, 1)}`);
    if (sel.leftOf) parts.push(`leftOf ${formatSimpleSelector(sel.leftOf, visiting, 1)}`);
    if (sel.rightOf) parts.push(`rightOf ${formatSimpleSelector(sel.rightOf, visiting, 1)}`);
    if (sel.childOf) parts.push(`childOf ${formatSimpleSelector(sel.childOf, visiting, 1)}`);
    return parts.join(" ");
  } finally {
    visiting.delete(sel);
  }
}

function formatTextPattern(spec: string | RegExp): string {
  return Predicate.isRegExp(spec) ? spec.toString() : JSON.stringify(spec);
}

function formatRoleSelector(sel: RoleSelector): string {
  const parts = [`role: ${JSON.stringify(sel.role)}`];
  if (sel.name !== undefined) parts.push(`name: ${formatTextPattern(sel.name)}`);
  if (sel.level !== undefined) parts.push(`level: ${sel.level}`);
  return parts.join(", ");
}

function formatIdentitySelectorBase(sel: NonPointObjectSelector): string | undefined {
  if ("testID" in sel) return `testID: ${JSON.stringify(sel.testID)}`;
  if ("text" in sel) return `text: ${formatTextPattern(sel.text)}`;
  if ("accessibilityLabel" in sel) {
    return `accessibilityLabel: ${JSON.stringify(sel.accessibilityLabel)}`;
  }
  if ("type" in sel) return `type: ${JSON.stringify(sel.type)}`;
  return undefined;
}

function formatSelectorBase(
  sel: NonPointObjectSelector,
  visiting: Set<object>,
  depth: number,
): string | undefined {
  const identity = formatIdentitySelectorBase(sel);
  if (identity !== undefined) return identity;
  if ("role" in sel) return formatRoleSelector(sel);
  if ("css" in sel) return `css: ${JSON.stringify(sel.css)}`;
  if ("anyOf" in sel) {
    const branches = Array.isArray(sel.anyOf) ? sel.anyOf : [];
    return `or(${branches.map((branch) => formatSimpleSelector(branch, visiting, depth)).join(", ")})`;
  }
  if ("allOf" in sel) {
    const branches = Array.isArray(sel.allOf) ? sel.allOf : [];
    return `and(${branches.map((branch) => formatSimpleSelector(branch, visiting, depth)).join(", ")})`;
  }
  return undefined;
}

function formatIndexModifier(sel: SelectorModifiers): string | undefined {
  if (sel.first) return "first";
  if (sel.last) return "last";
  if (sel.nth !== undefined) return `nth(${sel.nth})`;
  return undefined;
}

function formatSelectorModifiers(
  sel: SelectorModifiers,
  visiting: Set<object>,
  depth: number,
): string[] {
  const mods: string[] = [];
  if (sel.frame) mods.push(`inFrame(${formatSimpleSelector(sel.frame, visiting, depth)})`);
  if (sel.within) mods.push(`within(${formatSimpleSelector(sel.within, visiting, depth)})`);
  if (sel.hasText !== undefined) mods.push(`hasText(${formatTextPattern(sel.hasText)})`);
  if (sel.hasNotText !== undefined) mods.push(`hasNotText(${formatTextPattern(sel.hasNotText)})`);
  if (sel.has !== undefined) mods.push(`has(${formatSimpleSelector(sel.has, visiting, depth)})`);
  if (sel.hasNot !== undefined) {
    mods.push(`hasNot(${formatSimpleSelector(sel.hasNot, visiting, depth)})`);
  }
  const indexMod = formatIndexModifier(sel);
  if (indexMod !== undefined) mods.push(indexMod);
  return mods;
}

function formatSimpleSelector(sel: Selector, visiting: Set<object>, depth: number): string {
  if (typeof sel === "string") return JSON.stringify(sel);
  if (!isRuntimeSelectorInput(sel)) return JSON.stringify(sel) ?? "undefined";
  if (visiting.has(sel)) return "[circular]";
  if (depth >= 128) return "[max-depth]";
  if ("point" in sel) {
    const point: unknown = sel.point;
    const x = isRecord(point) ? point["x"] : undefined;
    const y = isRecord(point) ? point["y"] : undefined;
    return `point: (${String(x)}, ${String(y)})`;
  }
  visiting.add(sel);
  try {
    const base = formatSelectorBase(sel, visiting, depth + 1);
    if (base === undefined) {
      try {
        return JSON.stringify(sel);
      } catch {
        return "[circular]";
      }
    }
    const mods = formatSelectorModifiers(sel, visiting, depth + 1);
    return mods.length > 0 ? `${base} [${mods.join(", ")}]` : base;
  } finally {
    visiting.delete(sel);
  }
}

/** Find an element using an extended selector (simple or relative) */
export function findElementExtended(
  root: Element,
  selector: ExtendedSelector,
): Element | undefined {
  return isRelativeSelector(selector)
    ? findRelativeElement(root, selector)
    : findElement(root, selector);
}

/** Find the best actionable element for a simple or relative selector. */
export function findActionElementExtended(
  root: Element,
  selector: ExtendedSelector,
): Element | undefined {
  const match = findElementExtended(root, selector);
  return match ? resolveActionTarget(root, match) : undefined;
}

interface DirectionalConstraint {
  readonly anchor: Selector;
  readonly filter: (el: Element, anchor: Element) => boolean;
  readonly sort: (a: Element, b: Element, anchor: Element) => number;
}

function centreDistance(a: Element, b: Element): number {
  return Math.hypot(
    a.bounds.x + a.bounds.width / 2 - (b.bounds.x + b.bounds.width / 2),
    a.bounds.y + a.bounds.height / 2 - (b.bounds.y + b.bounds.height / 2),
  );
}

// leftOf/rightOf rank by centre distance, as Maestro does: sorting by x alone picks an element
// in another row (`rightOf: "Sound"` hit the nav bar, not the switch beside the label).
function collectDirectionalConstraints(rel: RelativeSelector): DirectionalConstraint[] {
  const constraints: DirectionalConstraint[] = [];
  if (rel.below) {
    constraints.push({
      anchor: rel.below,
      filter: (el, a) => el.bounds.y >= a.bounds.y + a.bounds.height,
      sort: (a, b) => a.bounds.y - b.bounds.y,
    });
  }
  if (rel.above) {
    constraints.push({
      anchor: rel.above,
      filter: (el, a) => el.bounds.y + el.bounds.height <= a.bounds.y,
      sort: (a, b) => b.bounds.y - a.bounds.y,
    });
  }
  if (rel.leftOf) {
    constraints.push({
      anchor: rel.leftOf,
      filter: (el, a) => el.bounds.x + el.bounds.width <= a.bounds.x,
      sort: (a, b, anchor) => centreDistance(a, anchor) - centreDistance(b, anchor),
    });
  }
  if (rel.rightOf) {
    constraints.push({
      anchor: rel.rightOf,
      filter: (el, a) => el.bounds.x >= a.bounds.x + a.bounds.width,
      sort: (a, b, anchor) => centreDistance(a, anchor) - centreDistance(b, anchor),
    });
  }
  return constraints;
}

function applyDirectionalConstraints(
  root: Element,
  candidates: Element[],
  constraints: readonly DirectionalConstraint[],
): Element[] | undefined {
  let narrowed = candidates;
  for (const constraint of constraints) {
    const anchor = findElement(root, constraint.anchor);
    if (!anchor) return undefined;
    narrowed = narrowed
      .filter((el) => constraint.filter(el, anchor))
      .toSorted((a, b) => constraint.sort(a, b, anchor));
  }
  return narrowed;
}

function applyChildOfConstraint(
  root: Element,
  candidates: Element[],
  childOf: Selector,
): Element[] | undefined {
  const parent = findElement(root, childOf);
  if (!parent) return undefined;
  const descendantSet = new Set(flattenElements(parent));
  return candidates.filter((el) => descendantSet.has(el) && el !== parent);
}

function hasLayoutGeometry(element: Element): boolean {
  const bounds = element.bounds;
  if (
    ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) ||
    bounds.width < 0 ||
    bounds.height < 0
  ) {
    return false;
  }
  return element.visible === true || (bounds.width > 0 && bounds.height > 0);
}

function resolveRelativeElements(
  root: Element,
  rel: RelativeSelector,
  initial: readonly Element[],
): Element[] {
  if (initial.length === 0) return [];
  const constraints = collectDirectionalConstraints(rel);
  const candidates = constraints.length > 0 ? initial.filter(hasLayoutGeometry) : [...initial];
  const narrowed = applyDirectionalConstraints(root, candidates, constraints);
  if (!narrowed) return [];
  return (rel.childOf ? applyChildOfConstraint(root, narrowed, rel.childOf) : narrowed) ?? [];
}

function findRelativeElements(root: Element, rel: RelativeSelector): Element[] {
  return resolveRelativeElements(root, rel, findElements(root, rel.selector));
}

function findRelativeElement(root: Element, rel: RelativeSelector): Element | undefined {
  const initial = findElements(root, rel.selector).filter(
    (el) => el.visible !== false && isProbablyOnScreen(el),
  );
  return resolveRelativeElements(root, rel, initial)[0];
}

/** Find every element structurally matching a simple or relative selector. */
export function findElementsExtended(root: Element, selector: ExtendedSelector): Element[] {
  return isRelativeSelector(selector)
    ? findRelativeElements(root, selector)
    : findElements(root, selector);
}
