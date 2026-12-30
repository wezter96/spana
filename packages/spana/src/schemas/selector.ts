import { Predicate } from "effect";
export type Platform =
  | "android"
  | "ios"
  | "harmonyos"
  | "web"
  | "electron"
  | "electrobun"
  | "macos"
  | "windows"
  | "linux"
  | "wasm"
  | "tvos"
  | "android-tv";

export type TapMode = "native" | "dom";

/** Cross-platform native control types supported by `systemUI({ type, nth })`. */
export type SystemUIElementType =
  | "textField"
  | "secureTextField"
  | "button"
  | "switch"
  | "link"
  | "text";

/**
 * Composable narrowing / scoping modifiers supported on any object selector.
 * Mirrors Playwright's locator composition (`locator(a).locator(b)`, `.nth()`, `.first()`,
 * `.filter({ hasText })`, `frameLocator(...)`) in plain serializable selector objects.
 */
export interface SelectorModifiers<T extends string = string> {
  /** Scope search inside elements matching this parent selector (`locator(parent).locator(child)`). */
  within?: Selector<T>;
  /** Scope search inside an `<iframe>` matching this selector (`frameLocator(frame)`). */
  frame?: Selector<T>;
  /** Keep only matches whose text contains this string or matches this RegExp (`.filter({ hasText })`). */
  hasText?: string | RegExp;
  /** Exclude matches whose text contains this string or matches this RegExp (`.filter({ hasNotText })`). */
  hasNotText?: string | RegExp;
  /** Keep only matches containing a descendant matching this selector (`.filter({ has })`). */
  has?: Selector<T>;
  /** Exclude matches containing a descendant matching this selector (`.filter({ hasNot })`). */
  hasNot?: Selector<T>;
  /** Select the 0-based Nth match (negative values count from the end, e.g. `-1` for last). */
  nth?: number;
  /** Shorthand for `nth: 0` (`.first()`). */
  first?: boolean;
  /** Shorthand for `nth: -1` (`.last()`). */
  last?: boolean;
}

export type ObjectSelector<T extends string = string> =
  | ({ testID: T } & SelectorModifiers<T>)
  | ({ text: string | RegExp; systemUI?: boolean; exact?: boolean } & SelectorModifiers<T>)
  | ({ accessibilityLabel: string; systemUI?: boolean } & SelectorModifiers<T>)
  | ({ type: SystemUIElementType; systemUI?: boolean } & SelectorModifiers<T>)
  | ({ label: string | RegExp; exact?: boolean } & SelectorModifiers<T>)
  | ({ placeholder: string | RegExp; exact?: boolean } & SelectorModifiers<T>)
  | ({ altText: string | RegExp; exact?: boolean } & SelectorModifiers<T>)
  | ({ title: string | RegExp; exact?: boolean } & SelectorModifiers<T>)
  | ({
      role: string;
      name?: string | RegExp;
      exact?: boolean;
      level?: number;
      pressed?: boolean;
      checked?: boolean;
      selected?: boolean;
      expanded?: boolean;
      disabled?: boolean;
      includeHidden?: boolean;
    } & SelectorModifiers<T>)
  | ({ css: string } & SelectorModifiers<T>)
  | ({ anyOf: Selector<T>[] } & SelectorModifiers<T>)
  | ({ allOf: Selector<T>[] } & SelectorModifiers<T>)
  | { point: { x: number; y: number } };

/**
 * Selector types. Generic parameter `T` lets projects pin a union of known
 * testIDs so `{ testID: "bogus-id" }` becomes a type error.
 *
 * Supports composable Playwright-grade locators:
 * - `{ testID: "submit" }`
 * - `{ role: "button", name: /save/i }`
 * - `{ css: "form.checkout input[name='email']" }`
 * - `{ text: "Continue" }` / `{ accessibilityLabel: "Close" }`
 * - Modifiers: `within`, `frame`, `hasText`, `hasNotText`, `nth`, `first`, `last`
 * - Helpers: `byRole()`, `byCss()`, `within()`, `inFrame()`, `nth()`, `first()`, `last()`, `filterSelector()`
 *
 * Use `systemUI: true` (or the `systemUI(...)` helper) on `{ text }` /
 * `{ accessibilityLabel }` selectors that intentionally target out-of-process
 * OS UI (SFSafariViewController, ASWebAuthenticationSession, Chrome Custom Tabs,
 * permission dialogs) where DOM `data-testid` cannot reach.
 */
export type Selector<T extends string = string> = T | ObjectSelector<T>;

/** Relative selector — find element relative to an anchor element's position. */
export interface RelativeSelector<T extends string = string> {
  selector: Selector<T>;
  below?: Selector<T>;
  above?: Selector<T>;
  leftOf?: Selector<T>;
  rightOf?: Selector<T>;
  childOf?: Selector<T>;
}

/** Extended selector that supports both simple and relative selectors. */
export type ExtendedSelector<T extends string = string> = Selector<T> | RelativeSelector<T>;

export function isRelativeSelector<T extends string = string>(
  sel: ExtendedSelector<T>,
): sel is RelativeSelector<T> {
  return typeof sel === "object" && "selector" in sel;
}

function toObjectSelector<T extends string = string>(sel: Selector<T>): ObjectSelector<T> {
  if (typeof sel === "string") {
    return { text: sel };
  }
  return sel;
}

const TRUTHY_MODIFIER_KEYS = ["within", "frame", "first", "last"] as const;
const DEFINED_MODIFIER_KEYS = ["hasText", "hasNotText", "has", "hasNot", "nth"] as const;

function hasSelectorModifiers<T extends string>(sel: ObjectSelector<T>): boolean {
  if ("point" in sel) return false;
  const modifiers: SelectorModifiers<T> = sel;
  return (
    TRUTHY_MODIFIER_KEYS.some((key) => Boolean(modifiers[key])) ||
    DEFINED_MODIFIER_KEYS.some((key) => modifiers[key] !== undefined)
  );
}

function isUnmodifiedAllOf<T extends string>(
  sel: Selector<T>,
): sel is { allOf: Selector<T>[] } & SelectorModifiers<T> {
  return (
    typeof sel === "object" &&
    "allOf" in sel &&
    Array.isArray(sel.allOf) &&
    !hasSelectorModifiers(sel)
  );
}

function isUnmodifiedAnyOf<T extends string>(
  sel: Selector<T>,
): sel is { anyOf: Selector<T>[] } & SelectorModifiers<T> {
  return (
    typeof sel === "object" &&
    "anyOf" in sel &&
    Array.isArray(sel.anyOf) &&
    !hasSelectorModifiers(sel)
  );
}

/**
 * Build an ARIA role selector (`getByRole(role, { name, exact, level, pressed, checked, selected,
 * expanded, disabled, includeHidden })` or shorthand `byRole(role, name, opts)`). The state options
 * follow Playwright: `checked` reads a checkbox/radio's checked state or `aria-checked`, `selected`
 * an option's selection or `aria-selected`, `expanded` requires `aria-expanded` (or a `<details>`'s
 * `open`), `disabled` counts native disabling and `aria-disabled` on the element or an ancestor.
 */
export function byRole<T extends string = string>(
  role: string,
  opts?: {
    name?: string | RegExp;
    exact?: boolean;
    level?: number;
    pressed?: boolean;
    checked?: boolean;
    selected?: boolean;
    expanded?: boolean;
    disabled?: boolean;
    includeHidden?: boolean;
  } & SelectorModifiers<T>,
): ObjectSelector<T>;
export function byRole<T extends string = string>(
  role: string,
  name: string | RegExp,
  opts?: {
    exact?: boolean;
    level?: number;
    pressed?: boolean;
    checked?: boolean;
    selected?: boolean;
    expanded?: boolean;
    disabled?: boolean;
    includeHidden?: boolean;
  } & SelectorModifiers<T>,
): ObjectSelector<T>;
export function byRole<T extends string = string>(
  role: string,
  nameOrOpts?:
    | string
    | RegExp
    | ({
        name?: string | RegExp;
        exact?: boolean;
        level?: number;
        pressed?: boolean;
        checked?: boolean;
        selected?: boolean;
        expanded?: boolean;
        disabled?: boolean;
        includeHidden?: boolean;
      } & SelectorModifiers<T>),
  opts?: {
    exact?: boolean;
    level?: number;
    pressed?: boolean;
    checked?: boolean;
    selected?: boolean;
    expanded?: boolean;
    disabled?: boolean;
    includeHidden?: boolean;
  } & SelectorModifiers<T>,
): ObjectSelector<T> {
  if (typeof nameOrOpts === "string" || Predicate.isRegExp(nameOrOpts)) {
    return { role, name: nameOrOpts, ...opts };
  }
  return { role, ...nameOrOpts };
}

/** Build a CSS selector (`locator(css)`), piercing Shadow DOM and same-origin iframes. */
export function byCss<T extends string = string>(
  css: string,
  opts?: SelectorModifiers<T>,
): ObjectSelector<T> {
  return { css, ...opts };
}

/** Find a form control by its associated `<label>`, `aria-labelledby`, or `aria-label` (Playwright `getByLabel`). */
export function byLabel<T extends string = string>(
  label: string | RegExp,
  opts?: { exact?: boolean } & SelectorModifiers<T>,
): ObjectSelector<T> {
  return { label, ...opts };
}

/** Find an input/textarea by its `placeholder` attribute (Playwright `getByPlaceholder`). */
export function byPlaceholder<T extends string = string>(
  placeholder: string | RegExp,
  opts?: { exact?: boolean } & SelectorModifiers<T>,
): ObjectSelector<T> {
  return { placeholder, ...opts };
}

/** Find an element by its `alt` attribute (Playwright `getByAltText`). */
export function byAltText<T extends string = string>(
  altText: string | RegExp,
  opts?: { exact?: boolean } & SelectorModifiers<T>,
): ObjectSelector<T> {
  return { altText, ...opts };
}

/** Find an element by its `title` attribute (Playwright `getByTitle`). */
export function byTitle<T extends string = string>(
  title: string | RegExp,
  opts?: { exact?: boolean } & SelectorModifiers<T>,
): ObjectSelector<T> {
  return { title, ...opts };
}

/** Match elements satisfying ALL of the provided selectors (Playwright `locatorA.and(locatorB)`). */
export function and<T extends string = string>(...selectors: Selector<T>[]): ObjectSelector<T> {
  return {
    allOf: selectors.flatMap((s) => (isUnmodifiedAllOf(s) ? s.allOf : [s])),
  };
}

/** Match elements satisfying ANY of the provided selectors (Playwright `locatorA.or(locatorB)`). */
export function or<T extends string = string>(...selectors: Selector<T>[]): ObjectSelector<T> {
  return {
    anyOf: selectors.flatMap((s) => (isUnmodifiedAnyOf(s) ? s.anyOf : [s])),
  };
}

const MAX_SELECTOR_COMPOSITION_DEPTH = 128;

function assertSelectorCompositionDepth(depth: number): void {
  if (depth >= MAX_SELECTOR_COMPOSITION_DEPTH) {
    throw new Error(`selector composition exceeds ${MAX_SELECTOR_COMPOSITION_DEPTH} levels`);
  }
}

function withinAtDepth<T extends string>(
  parent: Selector<T>,
  child: Selector<T>,
  depth: number,
): ObjectSelector<T> {
  assertSelectorCompositionDepth(depth);
  const obj = toObjectSelector(child);
  if ("point" in obj) return obj;
  const chainedWithin = obj.within ? withinAtDepth(parent, obj.within, depth + 1) : parent;
  return { ...obj, within: chainedWithin };
}

/** Scope `child` inside elements matching `parent` (`locator(parent).locator(child)`). */
export function within<T extends string = string>(
  parent: Selector<T>,
  child: Selector<T>,
): ObjectSelector<T> {
  return withinAtDepth(parent, child, 0);
}

function inFrameAtDepth<T extends string>(
  frame: Selector<T>,
  child: Selector<T>,
  depth: number,
): ObjectSelector<T> {
  assertSelectorCompositionDepth(depth);
  const obj = toObjectSelector(child);
  if ("point" in obj) return obj;
  const chainedFrame = obj.frame ? inFrameAtDepth(frame, obj.frame, depth + 1) : frame;
  return { ...obj, frame: chainedFrame };
}

/** Scope `child` inside an `<iframe>` matching `frame` (`frameLocator(frame).locator(child)`). */
export function inFrame<T extends string = string>(
  frame: Selector<T>,
  child: Selector<T>,
): ObjectSelector<T> {
  return inFrameAtDepth(frame, child, 0);
}

/** Narrow a selector to the 0-based `index`-th match (negative counts from the end). */
export function nth<T extends string = string>(sel: Selector<T>, index: number): ObjectSelector<T> {
  const obj = toObjectSelector(sel);
  if ("point" in obj) return obj;
  const result = { ...obj, nth: index };
  delete result.first;
  delete result.last;
  return result;
}

/** Narrow a selector to its first match (`.first()`). */
export function first<T extends string = string>(sel: Selector<T>): ObjectSelector<T> {
  const obj = toObjectSelector(sel);
  if ("point" in obj) return obj;
  const result = { ...obj, first: true };
  delete result.last;
  delete result.nth;
  return result;
}

/** Narrow a selector to its last match (`.last()`). */
export function last<T extends string = string>(sel: Selector<T>): ObjectSelector<T> {
  const obj = toObjectSelector(sel);
  if ("point" in obj) return obj;
  const result = { ...obj, last: true };
  delete result.first;
  delete result.nth;
  return result;
}

/** Filter a selector's matches by text or descendant selector (`locator.filter({ hasText, hasNotText, has, hasNot })`). */
export function filterSelector<T extends string = string>(
  sel: Selector<T>,
  filter: {
    hasText?: string | RegExp;
    hasNotText?: string | RegExp;
    has?: Selector<NoInfer<T>>;
    hasNot?: Selector<NoInfer<T>>;
  },
): ObjectSelector<T> {
  const obj = toObjectSelector(sel);
  if ("point" in obj) return obj;
  return { ...obj, ...filter };
}

/**
 * Marks a label/text selector as targeting out-of-process system UI
 * (e.g. SFSafariViewController, ASWebAuthenticationSession, Chrome Custom Tabs,
 * OS permission alerts). Skips the DOM channel and suppresses brittle-text warnings.
 */
export function systemUI<T extends string = string>(
  selector:
    | ({ text: string | RegExp; exact?: boolean } & SelectorModifiers<T>)
    | ({ accessibilityLabel: string } & SelectorModifiers<T>)
    | ({ type: SystemUIElementType } & SelectorModifiers<T>),
): ObjectSelector<T> & { systemUI: true } {
  return { ...selector, systemUI: true };
}

export function isSystemUISelector<T extends string = string>(sel: ExtendedSelector<T>): boolean {
  if (typeof sel !== "object") return false;
  if (isRelativeSelector(sel)) {
    return isSystemUISelector(sel.selector);
  }
  return "systemUI" in sel && Object.is(sel.systemUI, true);
}

export function isTestIDSelector<T extends string = string>(
  sel: ExtendedSelector<T>,
): sel is { testID: T } {
  return typeof sel === "object" && "testID" in sel && !isRelativeSelector(sel);
}

const COMPOSABLE_DOM_SELECTOR_KEYS = [
  "role",
  "css",
  "label",
  "placeholder",
  "altText",
  "title",
  "anyOf",
  "allOf",
  "within",
  "frame",
  "hasText",
  "hasNotText",
  "has",
  "hasNot",
  "nth",
  "first",
  "last",
] as const;

/** True when a selector uses web/DOM-specific composition (role, css, anyOf, within, frame, nth, filter). */
export function isComposableDomSelector<T extends string = string>(
  sel: ExtendedSelector<T>,
): boolean {
  if (typeof sel !== "object" || isRelativeSelector(sel)) return false;
  return COMPOSABLE_DOM_SELECTOR_KEYS.some((key) => key in sel);
}
