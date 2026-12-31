import { Predicate } from "effect";
import { parse } from "acorn";
import { ifDefined, whenObj } from "../core/compact.js";
import { isRecord } from "../core/type-guards.js";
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
      // Computed keys keep an own enumerable "__proto__" key instead of changing the prototype.
      ([k, v]) => `[${JSON.stringify(k)}]:${serializeEvaluateArg(v, seen)}`,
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

interface ScriptAnalysis {
  hasFunctionBodyReturn: boolean;
  expressionStart: number;
  expressionEnd: number;
  objectBlockExpression: boolean;
}

function isNestedFunctionType(type: unknown): boolean {
  return (
    type === "FunctionDeclaration" ||
    type === "FunctionExpression" ||
    type === "ArrowFunctionExpression"
  );
}

function containsReturnOutsideFunction(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsReturnOutsideFunction);
  if (!isRecord(value)) return false;
  const type = value["type"];
  if (type === "ReturnStatement") return true;
  if (isNestedFunctionType(type)) return false;
  return Object.values(value).some(containsReturnOutsideFunction);
}

function expressionBlockRange(
  code: string,
  program: ReturnType<typeof parse>,
): { start: number; end: number } | undefined {
  const first = program.body[0];
  if (
    first?.type !== "BlockStatement" ||
    !program.body.slice(1).every((statement) => statement.type === "EmptyStatement")
  ) {
    return undefined;
  }
  const candidate = code.slice(first.start, first.end);
  try {
    const reparsed = parse(`(${candidate})`, { ecmaVersion: "latest" });
    const statement = reparsed.body.length === 1 ? reparsed.body[0] : undefined;
    if (
      statement?.type === "ExpressionStatement" &&
      statement.expression.type === "ObjectExpression"
    ) {
      return { start: first.start, end: first.end };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Analyze a user script with a real JavaScript parser. Regex/division ambiguity, comments,
 * template interpolation, and string escapes are grammar-sensitive and cannot be scanned
 * reliably with delimiter heuristics.
 */
function analyzeScript(code: string): ScriptAnalysis {
  try {
    const program = parse(code, {
      ecmaVersion: "latest",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    });
    const onlyStatement = program.body.length === 1 ? program.body[0] : undefined;
    const objectBlock = expressionBlockRange(code, program);
    return {
      hasFunctionBodyReturn: program.body.some(containsReturnOutsideFunction),
      expressionStart:
        onlyStatement?.type === "ExpressionStatement"
          ? onlyStatement.expression.start
          : (objectBlock?.start ?? -1),
      expressionEnd:
        onlyStatement?.type === "ExpressionStatement"
          ? onlyStatement.expression.end
          : (objectBlock?.end ?? -1),
      objectBlockExpression: objectBlock !== undefined,
    };
  } catch {
    return {
      hasFunctionBodyReturn: false,
      expressionStart: -1,
      expressionEnd: -1,
      objectBlockExpression: false,
    };
  }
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
  const analysis = analyzeScript(trimmed);
  if (!trimmed.startsWith("(") && !trimmed.startsWith("async") && analysis.hasFunctionBodyReturn) {
    const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
    return `(function(){ ${trimmed} })(${serializedArgs})`;
  }
  if (analysis.objectBlockExpression) {
    return `(${trimmed.slice(analysis.expressionStart, analysis.expressionEnd)})`;
  }
  return script;
}

/**
 * Build an expression suitable for hosts (WebDriver and frame invocations) that execute a
 * function body rather than a top-level JavaScript program. Statement-only scripts become an
 * IIFE, while expressions retain their value.
 */
export function buildEmbeddedEvaluateExpression(
  script: string | ((...args: never[]) => unknown),
  args: unknown[] = [],
): string {
  if (typeof script === "function") return buildEvaluateExpression(script, args);
  const trimmed = script.trim();
  const analysis = analyzeScript(trimmed);
  if (analysis.hasFunctionBodyReturn) return buildEvaluateExpression(trimmed, args);
  if (analysis.expressionStart >= 0) {
    return trimmed.slice(analysis.expressionStart, analysis.expressionEnd);
  }
  const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
  return `(function(){ ${trimmed} })(${serializedArgs})`;
}

function buildFrameStringInvocation(script: string, args: unknown[]): string {
  return `(function(document, window){ return (${buildEmbeddedEvaluateExpression(script, args)}); })(fDoc, fWin)`;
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
      : buildFrameStringInvocation(script, args);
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
function serializeRegexForDom(sel: RegExp): SerializedDomObject {
  return { __spanaRegex: sel.source, flags: sel.flags };
}

function defineSerializedKey(
  target: SerializedDomObject,
  key: string,
  value: SerializedDomValue,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function serializeObjectGraph(rootValue: object): SerializedDomValue {
  type Assign = (value: SerializedDomValue) => void;
  type Task =
    | { readonly type: "value"; readonly value: unknown; readonly assign: Assign }
    | { readonly type: "close"; readonly value: object };

  let root: SerializedDomValue = undefined;
  const active = new Set<object>();
  const tasks: Task[] = [
    {
      type: "value",
      value: rootValue,
      assign: (value) => {
        root = value;
      },
    },
  ];

  while (tasks.length > 0) {
    const task = tasks.pop();
    if (!task) break;
    if (task.type === "close") {
      active.delete(task.value);
      continue;
    }

    const value = task.value;
    if (isSerializedDomPrimitive(value)) {
      if (Predicate.isNumber(value) && !Number.isFinite(value)) {
        throw new TypeError("selector numeric values must be finite");
      }
      task.assign(value);
      continue;
    }
    if (Predicate.isRegExp(value)) {
      task.assign(serializeRegexForDom(value));
      continue;
    }
    if (typeof value !== "object" || value === null) {
      task.assign(undefined);
      continue;
    }
    if (active.has(value)) {
      throw new TypeError("cyclic selector composition is not supported");
    }

    active.add(value);
    if (Array.isArray(value)) {
      const target: SerializedDomValue[] = [];
      target.length = value.length;
      task.assign(target);
      tasks.push({ type: "close", value });
      for (let index = value.length - 1; index >= 0; index--) {
        const itemIndex = index;
        if (!(itemIndex in value)) continue;
        tasks.push({
          type: "value",
          value: value[itemIndex],
          assign: (child) => {
            target[itemIndex] = child;
          },
        });
      }
      continue;
    }

    const target: SerializedDomObject = {};
    task.assign(target);
    tasks.push({ type: "close", value });
    const entries = Object.entries(value);
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (!entry || entry[1] === undefined) continue;
      const [key, childValue] = entry;
      tasks.push({
        type: "value",
        value: childValue,
        assign: (child) => defineSerializedKey(target, key, child),
      });
    }
  }

  return root;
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
  if (Predicate.isNumber(sel) && !Number.isFinite(sel)) {
    throw new TypeError("selector numeric values must be finite");
  }
  if (isSerializedDomPrimitive(sel)) return sel;
  if (Predicate.isRegExp(sel)) return serializeRegexForDom(sel);
  if (typeof sel === "object" && sel !== null) return serializeObjectGraph(sel);
  return undefined;
}
