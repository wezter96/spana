import { Predicate } from "effect";
import type { Element } from "../schemas/element.js";
import type {
  Selector,
  ExtendedSelector,
  RelativeSelector,
  SystemUIElementType,
} from "../schemas/selector.js";
import { isRelativeSelector } from "../schemas/selector.js";
import { isRecord } from "../core/type-guards.js";

const SYSTEM_UI_ELEMENT_TYPES: Record<SystemUIElementType, ReadonlySet<string>> = {
  textField: new Set([
    "xcuielementtypetextfield",
    "xcuielementtypesearchfield",
    "xcuielementtypetextview",
    "android.widget.edittext",
    "android.widget.autocompletetextview",
    "input",
    "textarea",
  ]),
  secureTextField: new Set(["xcuielementtypesecuretextfield", "android.widget.edittext"]),
  button: new Set([
    "xcuielementtypebutton",
    "android.widget.button",
    "android.widget.imagebutton",
    "button",
  ]),
  switch: new Set([
    "xcuielementtypeswitch",
    "xcuielementtypetoggle",
    "android.widget.switch",
    "android.widget.checkbox",
    "android.widget.togglebutton",
  ]),
  link: new Set(["xcuielementtypelink", "a"]),
  text: new Set(["xcuielementtypestatictext", "android.widget.textview"]),
};

/** Flatten an element tree into a list (iterative DFS — avoids recursive spread allocation) */
export function flattenElements(root: Element): Element[] {
  const result: Element[] = [];
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    result.push(node);
    if (node.children) {
      // Push in reverse so left-most children are visited first (preserves DFS order)
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push(node.children[i]);
      }
    }
  }
  return result;
}

const WS_RUN_RE = /[\s\u00a0\u202f]+/g;
const NEEDS_WS_NORM_RE = /[\t\n\r\v\f\u00a0\u202f]|  |^ | $/;

function normalizeWs(s: string): string {
  if (s.length === 0) return "";
  if (!NEEDS_WS_NORM_RE.test(s)) return s;
  return s.replaceAll(WS_RUN_RE, " ").trim();
}

interface CompiledTextSpec {
  readonly regex?: RegExp;
  readonly needle?: string;
  readonly exact: boolean;
}

function compileTextSpec(spec: string | RegExp, exact?: boolean): CompiledTextSpec {
  if (Predicate.isRegExp(spec)) {
    return { regex: spec, exact: Boolean(exact) };
  }
  const norm = normalizeWs(spec);
  return {
    needle: exact ? norm : norm.toLowerCase(),
    exact: Boolean(exact),
  };
}

function matchCompiledTextSpec(actual: string, compiled: CompiledTextSpec): boolean {
  const normActual = normalizeWs(actual);
  if (compiled.regex) {
    return compiled.regex.test(actual) || compiled.regex.test(normActual);
  }
  return compiled.exact
    ? normActual === compiled.needle
    : normActual.toLowerCase().includes(compiled.needle ?? "");
}

function computeAccessibleName(element: Element): string {
  if (element.accessibilityLabel) {
    const norm = normalizeWs(element.accessibilityLabel);
    if (norm.length > 0) return norm;
  }
  const ariaLabel = element.attributes?.["aria-label"];
  if (ariaLabel) {
    const norm = normalizeWs(ariaLabel);
    if (norm.length > 0) return norm;
  }
  if (element.text) {
    const norm = normalizeWs(element.text);
    if (norm.length > 0) return norm;
  }
  if (!element.children || element.children.length === 0) {
    return "";
  }
  const parts: string[] = [];
  const stack: Element[] = [];
  for (let i = element.children.length - 1; i >= 0; i--) {
    stack.push(element.children[i]);
  }
  while (stack.length > 0) {
    const child = stack.pop();
    if (!child) continue;
    if (child.attributes?.["aria-hidden"] === "true") continue;
    if (child.visible === false) continue;
    const childLabel = child.accessibilityLabel ?? child.attributes?.["aria-label"];
    if (childLabel) {
      const norm = normalizeWs(childLabel);
      if (norm.length > 0) {
        parts.push(norm);
        continue;
      }
    }
    if (child.text) {
      const norm = normalizeWs(child.text);
      if (norm.length > 0) parts.push(norm);
    }
    if (child.children && child.children.length > 0) {
      for (let i = child.children.length - 1; i >= 0; i--) {
        stack.push(child.children[i]);
      }
    }
  }
  const onlyPart = parts[0];
  return parts.length === 1 && onlyPart !== undefined ? onlyPart : normalizeWs(parts.join(" "));
}

function hasMatchingDescendant(element: Element, predicate: (el: Element) => boolean): boolean {
  if (!element.children || element.children.length === 0) return false;
  const stack: Element[] = [];
  for (let i = element.children.length - 1; i >= 0; i--) {
    stack.push(element.children[i]);
  }
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (predicate(node)) return true;
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push(node.children[i]);
      }
    }
  }
  return false;
}

/** Compile a selector into a reusable per-element predicate so specs are normalized once per search. */
function compileSelectorMatcher(selector: Selector): (element: Element) => boolean {
  if (typeof selector === "string") {
    const compiled = compileTextSpec(selector, false);
    return (element) => element.text !== undefined && matchCompiledTextSpec(element.text, compiled);
  }

  let baseMatcher: (element: Element) => boolean;
  if ("testID" in selector) {
    const testID = selector.testID;
    baseMatcher = (element) => element.id === testID;
  } else if ("text" in selector) {
    const compiled = compileTextSpec(selector.text, selector.exact);
    baseMatcher = (element) =>
      element.text !== undefined && matchCompiledTextSpec(element.text, compiled);
  } else if ("accessibilityLabel" in selector) {
    const accessibilityLabel = selector.accessibilityLabel;
    baseMatcher = (element) => element.accessibilityLabel === accessibilityLabel;
  } else if ("type" in selector) {
    const allowed = SYSTEM_UI_ELEMENT_TYPES[selector.type];
    baseMatcher = allowed
      ? (element) => allowed.has((element.elementType ?? "").toLowerCase())
      : () => false;
  } else if ("role" in selector) {
    const roleLower = selector.role.toLowerCase();
    const includeHidden = Boolean(selector.includeHidden);
    const pressed = selector.pressed;
    const compiledName =
      selector.name !== undefined ? compileTextSpec(selector.name, selector.exact) : undefined;
    baseMatcher = (element) => {
      // Playwright's role engine hides aria-hidden="true" subtrees but never reads `inert`.
      if (!includeHidden && element.attributes?.["aria-hidden"] === "true") {
        return false;
      }
      const elRole = (element.attributes?.role ?? element.elementType ?? "").toLowerCase();
      if (elRole !== roleLower) return false;
      if (pressed !== undefined) {
        const ariaPressed = (element.attributes?.["aria-pressed"] ?? "").trim().toLowerCase();
        if (pressed ? ariaPressed !== "true" : ariaPressed !== "false") return false;
      }
      if (compiledName === undefined) return true;
      return matchCompiledTextSpec(computeAccessibleName(element), compiledName);
    };
  } else if ("css" in selector) {
    // Native hierarchy fallback cannot evaluate arbitrary CSS; DOM channel handles `{ css }`.
    baseMatcher = () => false;
  } else if ("anyOf" in selector && Array.isArray(selector.anyOf)) {
    const branches = selector.anyOf.map(compileSelectorMatcher);
    baseMatcher = (element) => branches.some((branch) => branch(element));
  } else if ("point" in selector) {
    const { x, y } = selector.point;
    return (element) => {
      const b = element.bounds;
      return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
    };
  } else {
    baseMatcher = () => false;
  }

  const hasTextCompiled =
    selector.hasText !== undefined ? compileTextSpec(selector.hasText, false) : undefined;
  const hasNotTextCompiled =
    selector.hasNotText !== undefined ? compileTextSpec(selector.hasNotText, false) : undefined;
  const hasCompiled = selector.has !== undefined ? compileSelectorMatcher(selector.has) : undefined;
  const hasNotCompiled =
    selector.hasNot !== undefined ? compileSelectorMatcher(selector.hasNot) : undefined;

  if (!hasTextCompiled && !hasNotTextCompiled && !hasCompiled && !hasNotCompiled) {
    return baseMatcher;
  }

  return (element) => {
    if (!baseMatcher(element)) return false;
    if (hasTextCompiled || hasNotTextCompiled) {
      const text = element.text ?? element.accessibilityLabel ?? "";
      if (hasTextCompiled && !matchCompiledTextSpec(text, hasTextCompiled)) return false;
      if (hasNotTextCompiled && matchCompiledTextSpec(text, hasNotTextCompiled)) return false;
    }
    if (hasCompiled && !hasMatchingDescendant(element, hasCompiled)) return false;
    if (hasNotCompiled && hasMatchingDescendant(element, hasNotCompiled)) return false;
    return true;
  };
}

/** Check if an element matches a selector */
export function matchesSelector(element: Element, selector: Selector): boolean {
  return compileSelectorMatcher(selector)(element);
}

/** Find all elements matching a selector */
export function findElements(root: Element, selector: Selector): Element[] {
  const skipAriaHidden =
    typeof selector === "object" &&
    selector !== null &&
    "role" in selector &&
    !selector.includeHidden;
  const matcher = compileSelectorMatcher(selector);
  const stopOnFirst =
    typeof selector === "object" &&
    selector !== null &&
    !("point" in selector) &&
    Boolean(selector.first);

  const matched: Element[] = [];
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (skipAriaHidden && node.attributes?.["aria-hidden"] === "true") {
      continue;
    }
    if (matcher(node)) {
      matched.push(node);
      if (stopOnFirst) return matched;
    }
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push(node.children[i]);
      }
    }
  }

  if (typeof selector === "object" && selector !== null && !("point" in selector)) {
    if (selector.first) {
      const first = matched[0];
      return first ? [first] : [];
    }
    if (selector.last) {
      const last = matched.at(-1);
      return last ? [last] : [];
    }
    if (selector.nth !== undefined) {
      const idx = selector.nth < 0 ? matched.length + selector.nth : selector.nth;
      const item = idx >= 0 && idx < matched.length ? matched[idx] : undefined;
      return item ? [item] : [];
    }
  }
  return matched;
}

interface ElementPath {
  element: Element;
  ancestors: Element[];
}

function isProbablyOnScreen(element: Element): boolean {
  const centerX = element.bounds.x + element.bounds.width / 2;
  const centerY = element.bounds.y + element.bounds.height / 2;

  return element.bounds.width > 0 && element.bounds.height > 0 && centerX >= 0 && centerY >= 0;
}

function isElementNode(value: unknown): value is Element {
  if (!isRecord(value)) return false;
  const bounds = value["bounds"];
  return (
    isRecord(bounds) &&
    typeof bounds["x"] === "number" &&
    typeof bounds["y"] === "number" &&
    typeof bounds["width"] === "number" &&
    typeof bounds["height"] === "number"
  );
}

function findPathToElement(root: Element, target: Element): ElementPath | undefined {
  const stack: ElementPath[] = [{ element: root, ancestors: [] }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.element === target) {
      return current;
    }

    const children: readonly unknown[] | undefined = current.element.children;
    if (!children) {
      continue;
    }

    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (!isElementNode(child)) continue;
      stack.push({
        element: child,
        ancestors: [...current.ancestors, current.element],
      });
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
  if (!path) {
    return element;
  }

  const candidates = [path.element, ...path.ancestors.toReversed()];
  return candidates.find(isActionable) ?? element;
}

/** Find the best matching element — prefer clickable, then deepest */
export function findElement(root: Element, selector: Selector): Element | undefined {
  const matches = findElements(root, selector).filter((el) => el.visible !== false);
  if (matches.length === 0) return undefined;

  const visibleMatches = matches.filter(isProbablyOnScreen);
  if (visibleMatches.length === 0) return undefined;

  // Prefer clickable elements
  const clickable = visibleMatches.filter((el) => el.clickable);
  const lastClickable = clickable.at(-1);
  if (lastClickable) return lastClickable; // deepest clickable
  return visibleMatches.at(-1); // deepest match
}

/** Find the best actionable target for touch-style interactions. */
export function findActionElement(root: Element, selector: Selector): Element | undefined {
  const match = findElement(root, selector);
  return match ? resolveActionTarget(root, match) : undefined;
}

/** Calculate the center point of an element's bounds */
export function centerOf(element: Element): { x: number; y: number } {
  return {
    x: Math.round(element.bounds.x + element.bounds.width / 2),
    y: Math.round(element.bounds.y + element.bounds.height / 2),
  };
}

/** Format a selector (simple or extended) as a human-readable string for error messages */
export function formatSelector(sel: ExtendedSelector): string {
  if (isRelativeSelector(sel)) {
    const parts = [formatSimpleSelector(sel.selector)];
    if (sel.below) parts.push(`below ${formatSimpleSelector(sel.below)}`);
    if (sel.above) parts.push(`above ${formatSimpleSelector(sel.above)}`);
    if (sel.leftOf) parts.push(`leftOf ${formatSimpleSelector(sel.leftOf)}`);
    if (sel.rightOf) parts.push(`rightOf ${formatSimpleSelector(sel.rightOf)}`);
    if (sel.childOf) parts.push(`childOf ${formatSimpleSelector(sel.childOf)}`);
    return parts.join(" ");
  }
  return formatSimpleSelector(sel);
}

function formatSimpleSelector(sel: Selector): string {
  if (typeof sel === "string") return `"${sel}"`;
  let base: string;
  if ("testID" in sel) base = `testID: "${sel.testID}"`;
  else if ("text" in sel)
    base = `text: ${sel.text instanceof RegExp ? sel.text.toString() : JSON.stringify(sel.text)}`;
  else if ("accessibilityLabel" in sel) base = `accessibilityLabel: "${sel.accessibilityLabel}"`;
  else if ("type" in sel) base = `type: "${sel.type}"`;
  else if ("role" in sel) {
    const parts = [`role: "${sel.role}"`];
    if (sel.name !== undefined) {
      parts.push(
        `name: ${sel.name instanceof RegExp ? sel.name.toString() : JSON.stringify(sel.name)}`,
      );
    }
    if (sel.level !== undefined) parts.push(`level: ${sel.level}`);
    base = parts.join(", ");
  } else if ("css" in sel) base = `css: "${sel.css}"`;
  else if ("anyOf" in sel) base = `or(${sel.anyOf.map(formatSimpleSelector).join(", ")})`;
  else if ("point" in sel) return `point: (${sel.point.x}, ${sel.point.y})`;
  else return JSON.stringify(sel);

  const mods: string[] = [];
  if (sel.frame) mods.push(`inFrame(${formatSimpleSelector(sel.frame)})`);
  if (sel.within) mods.push(`within(${formatSimpleSelector(sel.within)})`);
  if (sel.hasText !== undefined) {
    mods.push(
      `hasText(${sel.hasText instanceof RegExp ? sel.hasText.toString() : JSON.stringify(sel.hasText)})`,
    );
  }
  if (sel.hasNotText !== undefined) {
    mods.push(
      `hasNotText(${sel.hasNotText instanceof RegExp ? sel.hasNotText.toString() : JSON.stringify(sel.hasNotText)})`,
    );
  }
  if (sel.has !== undefined) mods.push(`has(${formatSimpleSelector(sel.has)})`);
  if (sel.hasNot !== undefined) mods.push(`hasNot(${formatSimpleSelector(sel.hasNot)})`);
  if (sel.first) mods.push("first");
  else if (sel.last) mods.push("last");
  else if (sel.nth !== undefined) mods.push(`nth(${sel.nth})`);

  return mods.length > 0 ? `${base} [${mods.join(", ")}]` : base;
}

/** Find an element using an extended selector (simple or relative) */
export function findElementExtended(
  root: Element,
  selector: ExtendedSelector,
): Element | undefined {
  if (!isRelativeSelector(selector)) {
    return findElement(root, selector);
  }

  return findRelativeElement(root, selector);
}

/** Find the best actionable element for a simple or relative selector. */
export function findActionElementExtended(
  root: Element,
  selector: ExtendedSelector,
): Element | undefined {
  const match = findElementExtended(root, selector);
  return match ? resolveActionTarget(root, match) : undefined;
}

function findRelativeElement(root: Element, rel: RelativeSelector): Element | undefined {
  // Find all candidates matching the base selector
  const all = flattenElements(root).filter((el) => el.visible !== false && isProbablyOnScreen(el));
  let candidates = all.filter((el) => matchesSelector(el, rel.selector));

  if (candidates.length === 0) return undefined;

  // Apply each relative constraint
  if (rel.below) {
    const anchor = findElement(root, rel.below);
    if (!anchor) return undefined;
    const anchorBottom = anchor.bounds.y + anchor.bounds.height;
    candidates = candidates.filter((el) => el.bounds.y >= anchorBottom);
    // Sort by proximity (closest below first)
    candidates.sort((a, b) => a.bounds.y - b.bounds.y);
  }

  if (rel.above) {
    const anchor = findElement(root, rel.above);
    if (!anchor) return undefined;
    const anchorTop = anchor.bounds.y;
    candidates = candidates.filter((el) => el.bounds.y + el.bounds.height <= anchorTop);
    // Sort by proximity (closest above first = highest y)
    candidates.sort((a, b) => b.bounds.y - a.bounds.y);
  }

  if (rel.leftOf) {
    const anchor = findElement(root, rel.leftOf);
    if (!anchor) return undefined;
    const anchorLeft = anchor.bounds.x;
    candidates = candidates.filter((el) => el.bounds.x + el.bounds.width <= anchorLeft);
    // Sort by proximity (closest left first = highest x)
    candidates.sort((a, b) => b.bounds.x - a.bounds.x);
  }

  if (rel.rightOf) {
    const anchor = findElement(root, rel.rightOf);
    if (!anchor) return undefined;
    const anchorRight = anchor.bounds.x + anchor.bounds.width;
    candidates = candidates.filter((el) => el.bounds.x >= anchorRight);
    // Sort by proximity (closest right first)
    candidates.sort((a, b) => a.bounds.x - b.bounds.x);
  }

  if (rel.childOf) {
    const parent = findElement(root, rel.childOf);
    if (!parent) return undefined;
    // Filter to elements that are descendants of the parent
    const descendants = flattenElements(parent);
    const descendantSet = new Set(descendants);
    candidates = candidates.filter((el) => descendantSet.has(el) && el !== parent);
  }

  return candidates[0];
}
