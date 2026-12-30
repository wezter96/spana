import { Predicate } from "effect";
import { ifDefined, whenObj } from "../core/compact.js";
import type { Bounds, Element } from "../schemas/element.js";
import type { Selector } from "../schemas/selector.js";
import type { DomElementMatch } from "./dom-channel-types.js";
import { SHARED_DOM_TRAVERSAL_HELPERS } from "./dom-channel-traversal.js";

/** Convert a DomElementMatch + resolved screen bounds into Spana's unified Element shape. */
export function domMatchToElement(match: DomElementMatch, screenBounds?: Bounds): Element {
  return {
    ...ifDefined(match.id, (v) => ({ id: v })),
    ...ifDefined(match.text, (v) => ({ text: v })),
    ...ifDefined(match.textContent, (v) => ({ textContent: v })),
    ...ifDefined(match.value, (v) => ({ value: v })),
    ...ifDefined(match.accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(match.accessibleDescription, (v) => ({ accessibleDescription: v })),
    ...ifDefined(match.tag, (v) => ({ elementType: v })),
    ...ifDefined(match.role, (v) => ({ role: v })),
    bounds: screenBounds ?? {
      x: Math.round(match.rect.x),
      y: Math.round(match.rect.y),
      width: Math.round(match.rect.width),
      height: Math.round(match.rect.height),
    },
    enabled: match.enabled,
    visible: match.visible,
    clickable: match.clickable,
    ...ifDefined(match.focused, (v) => ({ focused: v })),
    ...ifDefined(match.checked, (v) => ({ checked: v })),
    ...ifDefined(match.editable, (v) => ({ editable: v })),
    ...ifDefined(match.empty, (v) => ({ empty: v })),
    ...ifDefined(match.className, (v) => ({ className: v })),
    ...whenObj(match.attributes && Object.keys(match.attributes).length > 0, {
      attributes: match.attributes,
    }),
  };
}

/**
 * Recursively serialize an argument into a JS literal expression that preserves
 * `undefined` at top-level AND inside nested arrays/objects (unlike `JSON.stringify`,
 * which turns `undefined` array items into `null` and omits `undefined` object keys),
 * as well as `NaN`, `Infinity`, `-0`, `bigint`, `Date`, and `RegExp`.
 */
function serializeNumberArg(val: number): string {
  if (Number.isNaN(val)) return "NaN";
  if (val === Infinity) return "Infinity";
  if (val === -Infinity) return "-Infinity";
  if (Object.is(val, -0)) return "-0";
  return String(val);
}

function serializeObjectArg(val: object, seen: WeakSet<object>): string {
  if (Predicate.isDate(val)) {
    const t = val.getTime();
    return `new Date(${Number.isNaN(t) ? "NaN" : t})`;
  }
  if (Predicate.isRegExp(val)) {
    return `new RegExp(${JSON.stringify(val.source)}, ${JSON.stringify(val.flags)})`;
  }
  if (seen.has(val)) return "null";
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      return `[${val.map((item) => serializeEvaluateArg(item, seen)).join(",")}]`;
    }
    const entries = Object.entries(val).map(
      ([k, v]) => `${JSON.stringify(k)}:${serializeEvaluateArg(v, seen)}`,
    );
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(val);
  }
}

function serializeScalarArg(val: boolean | number | bigint | string): string {
  if (Predicate.isBoolean(val)) return val ? "true" : "false";
  if (Predicate.isNumber(val)) return serializeNumberArg(val);
  if (Predicate.isBigInt(val)) return `${val.toString()}n`;
  return JSON.stringify(val).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export function serializeEvaluateArg(val: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (val === undefined) return "undefined";
  if (val === null) return "null";
  if (
    Predicate.isBoolean(val) ||
    Predicate.isNumber(val) ||
    Predicate.isBigInt(val) ||
    Predicate.isString(val)
  ) {
    return serializeScalarArg(val);
  }
  if (typeof val === "object") return serializeObjectArg(val, seen);
  return "undefined";
}

function skipLineComment(code: string, start: number): number {
  let idx = start + 2;
  while (idx < code.length && code.charAt(idx) !== "\n") idx++;
  return idx;
}

function skipBlockComment(code: string, start: number): number {
  let idx = start + 2;
  while (idx + 1 < code.length && !(code.charAt(idx) === "*" && code.charAt(idx + 1) === "/")) {
    idx++;
  }
  return idx + 1;
}

function skipStringLiteral(code: string, start: number, quote: string): number {
  let idx = start + 1;
  while (idx < code.length) {
    const cur = code.charAt(idx);
    if (cur === "\\") {
      idx += 2;
      continue;
    }
    if (cur === quote) break;
    idx++;
  }
  return idx;
}

function isIdentChar(ch: string): boolean {
  return ch.length > 0 && /[A-Za-z0-9_$]/.test(ch);
}

function isReturnKeywordAt(code: string, index: number): boolean {
  if (!code.startsWith("return", index)) return false;
  const before = index > 0 ? code.charAt(index - 1) : "";
  const after = code.charAt(index + 6);
  return !isIdentChar(before) && !isIdentChar(after);
}

function bracketDepthDelta(ch: string): number {
  if (ch === "{" || ch === "(" || ch === "[") return 1;
  if (ch === "}" || ch === ")" || ch === "]") return -1;
  return 0;
}

/**
 * Detect whether a JS snippet contains a top-level `return` keyword outside string literals,
 * template literals, comments, and nested blocks/parentheses. Prevents string literals like
 * `"Download the VAT return (file)"` inside serialized selectors from being mistaken for a
 * bare function body needing `(function(){ ... })()` wrapping.
 */
function skipCommentOrLiteral(code: string, index: number, ch: string): number | null {
  if (ch === "/" && code.charAt(index + 1) === "/") {
    return skipLineComment(code, index);
  }
  if (ch === "/" && code.charAt(index + 1) === "*") {
    return skipBlockComment(code, index);
  }
  if (ch === '"' || ch === "'" || ch === "`") {
    return skipStringLiteral(code, index, ch);
  }
  return null;
}

function hasTopLevelReturn(code: string): boolean {
  if (!code.includes("return")) return false;
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code.charAt(i);
    const skipped = skipCommentOrLiteral(code, i, ch);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const delta = bracketDepthDelta(ch);
    if (delta !== 0) {
      depth = Math.max(0, depth + delta);
      continue;
    }
    if (depth === 0 && ch === "r" && isReturnKeywordAt(code, i)) {
      return true;
    }
  }
  return false;
}

/**
 * Build a self-contained JS expression string for evaluating either a string
 * expression/body or a function + serializable arguments inside a remote DOM.
 */
export function buildEvaluateExpression(
  script: string | ((...args: never[]) => unknown),
  args: unknown[] = [],
): string {
  if (typeof script === "function") {
    const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
    return `(${script.toString()})(${serializedArgs})`;
  }
  const trimmed = script.trim();
  if (!trimmed.startsWith("(") && !trimmed.startsWith("async") && hasTopLevelReturn(trimmed)) {
    const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
    return `(function(){ ${trimmed} })(${serializedArgs})`;
  }
  return script;
}

/**
 * Build a parent-realm JS expression that locates a same-origin `<iframe>` matching
 * `frameSelector` and invokes `script(contentDocument, contentWindow, ...args)` in the
 * parent realm — bypassing Chromium's `allow-scripts` block on `<iframe sandbox="allow-same-origin">`.
 */
export function buildDomFrameEvaluateScript(
  frameSelector: Selector,
  script: string | ((doc: never, win: never, ...args: never[]) => unknown),
  args: unknown[] = [],
): string {
  const serializedFrame = JSON.stringify(serializeSelectorForDom(frameSelector));
  const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
  const invoke =
    typeof script === "function"
      ? `(${script.toString()})(fDoc, fWin${serializedArgs ? `, ${serializedArgs}` : ""})`
      : `(function(document, window){ ${hasTopLevelReturn(script.trim()) ? script : `return (${script});`} })(fDoc, fWin)`;
  return `(function(frameSel) {
    ${SHARED_DOM_TRAVERSAL_HELPERS}
    var hits = findAcrossRoots(frameSel, "prefer");
    for (var i = 0; i < hits.length; i++) {
      var el = hits[i].el;
      if (el && el.tagName === "IFRAME") {
        var fDoc = null;
        var fWin = null;
        try { fDoc = el.contentDocument; fWin = el.contentWindow; } catch (e) {}
        if (fDoc && fDoc.documentElement) {
          return { __spanaFrameEvalOk: true, value: (${invoke}) };
        }
      }
    }
    return { __spanaFrameEvalOk: false };
  })(${serializedFrame})`;
}

export type SerializedDomPrimitive = string | number | boolean | null | undefined;
type SerializedDomValue =
  | SerializedDomPrimitive
  | readonly SerializedDomValue[]
  | SerializedDomObject;
interface SerializedDomObject {
  [key: string]: SerializedDomValue;
}

/**
 * Convert a `Selector` (which may contain RegExp values in `name`, `hasText`, `hasNotText`,
 * and nested `within` / `frame` selectors) into a JSON-safe payload for remote DOM evaluation.
 */
function serializeSelectorObject(sel: object): SerializedDomValue {
  if (Predicate.isRegExp(sel)) {
    return { __spanaRegex: sel.source, flags: sel.flags };
  }
  if (Array.isArray(sel)) {
    return sel.map((item) => serializeSelectorForDom(item));
  }
  const out: SerializedDomObject = {};
  for (const [k, v] of Object.entries(sel)) {
    if (v !== undefined) {
      out[k] = serializeSelectorForDom(v);
    }
  }
  return out;
}

function isSerializedDomPrimitive(val: unknown): val is SerializedDomPrimitive {
  return (
    val === null ||
    val === undefined ||
    Predicate.isString(val) ||
    Predicate.isNumber(val) ||
    Predicate.isBoolean(val)
  );
}

export function serializeSelectorForDom(sel: unknown): SerializedDomValue {
  if (isSerializedDomPrimitive(sel)) return sel;
  if (typeof sel === "object") return serializeSelectorObject(sel);
  return undefined;
}
