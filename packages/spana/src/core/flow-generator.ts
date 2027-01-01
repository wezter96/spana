import type { Selector } from "../schemas/selector.js";

interface RecordedActionParams {
  readonly expected?: unknown;
  readonly key?: unknown;
  readonly text?: unknown;
  readonly direction?: unknown;
  readonly x?: unknown;
  readonly y?: unknown;
}

export interface RecordedAction {
  id: string;
  type:
    | "tap"
    | "doubleTap"
    | "longPress"
    | "inputText"
    | "scroll"
    | "swipe"
    | "pressKey"
    | "back"
    | "expect.toBeVisible"
    | "expect.toHaveText";
  selector?: Selector;
  selectorAlternatives: Selector[];
  params: RecordedActionParams;
  timestamp: number;
  screenshotPath?: string;
}

function serializeJsValue(value: unknown, seen = new Set<object>()): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "Number.NaN";
    if (value === Infinity) return "Infinity";
    if (value === -Infinity) return "-Infinity";
    return Object.is(value, -0) ? "-0" : String(value);
  }
  if (typeof value === "boolean" || value === null || value === undefined) return String(value);
  if (typeof value === "bigint") return `${value}n`;
  if (value instanceof RegExp) {
    return `new RegExp(${JSON.stringify(value.source)}, ${JSON.stringify(value.flags)})`;
  }
  if (typeof value !== "object") {
    throw new TypeError(`Cannot serialize ${typeof value} into a generated flow`);
  }
  if (seen.has(value)) throw new TypeError("Cannot serialize a cyclic value into a generated flow");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => serializeJsValue(item, seen)).join(", ")}]`;
    }
    const entries = Object.entries(value).map(([key, entry]) => {
      const serializedKey =
        key === "__proto__"
          ? `[${JSON.stringify(key)}]`
          : /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
            ? key
            : JSON.stringify(key);
      return `${serializedKey}: ${serializeJsValue(entry, seen)}`;
    });
    return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
  } finally {
    seen.delete(value);
  }
}

function formatSelector(selector: Selector): string {
  return serializeJsValue(selector);
}

function formatParamLiteral(params: RecordedActionParams, key: keyof RecordedActionParams): string {
  return serializeJsValue(params[key] ?? "");
}

function formatSelectorOrUndefined(selector: Selector | undefined): string {
  return selector ? formatSelector(selector) : "undefined";
}

function formatAppCallWithArg(method: string, arg: string, selector: Selector | undefined): string {
  return selector
    ? `await app.${method}(${arg}, ${formatSelector(selector)});`
    : `await app.${method}(${arg});`;
}

function finiteCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function formatCoordinatePoint(params: RecordedActionParams): string | undefined {
  const { x, y } = params;
  return finiteCoordinate(x) && finiteCoordinate(y)
    ? `${serializeJsValue(x)}, ${serializeJsValue(y)}`
    : undefined;
}

function formatPointerAction(action: RecordedAction): string {
  if (action.selector) return `await app.${action.type}(${formatSelector(action.selector)});`;
  const point = formatCoordinatePoint(action.params);
  if (!point) return `await app.${action.type}();`;
  if (action.type === "tap") return `await app.tapXY(${point});`;
  if (action.type === "longPress") return `await app.longPressXY(${point});`;
  return `await app.tapXY(${point});
  await app.tapXY(${point});`;
}

const ACTION_FORMATTERS = {
  "expect.toBeVisible": (action: RecordedAction) =>
    `await expect(${formatSelectorOrUndefined(action.selector)}).toBeVisible();`,
  "expect.toHaveText": (action: RecordedAction) =>
    `await expect(${formatSelectorOrUndefined(action.selector)}).toHaveText(${formatParamLiteral(action.params, "expected")});`,
  back: () => "await app.back();",
  pressKey: (action: RecordedAction) =>
    `await app.pressKey(${formatParamLiteral(action.params, "key")});`,
  inputText: (action: RecordedAction) =>
    formatAppCallWithArg("inputText", formatParamLiteral(action.params, "text"), action.selector),
  scroll: (action: RecordedAction) =>
    formatAppCallWithArg("scroll", formatParamLiteral(action.params, "direction"), action.selector),
  swipe: (action: RecordedAction) =>
    formatAppCallWithArg("swipe", formatParamLiteral(action.params, "direction"), action.selector),
  tap: formatPointerAction,
  doubleTap: formatPointerAction,
  longPress: formatPointerAction,
} satisfies Record<RecordedAction["type"], (action: RecordedAction) => string>;

function generateActionLine(action: RecordedAction): string {
  return ACTION_FORMATTERS[action.type](action);
}

export function generateFlowCode(flowName: string, actions: RecordedAction[]): string {
  const lines = actions.map((action) => `  ${generateActionLine(action)}`);
  const body = lines.length > 0 ? `\n${lines.join("\n")}\n` : "\n";

  return `import { flow } from "spana-test";

export default flow(${JSON.stringify(flowName)}, async ({ app, expect }) => {${body}});`;
}
