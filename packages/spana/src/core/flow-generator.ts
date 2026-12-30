import type { Selector } from "../schemas/selector.js";

interface RecordedActionParams {
  readonly expected?: unknown;
  readonly key?: unknown;
  readonly text?: unknown;
  readonly direction?: unknown;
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

function quoteString(value: string): string {
  return JSON.stringify(value);
}

function quoteStringOrRegExp(value: string | RegExp): string {
  return quoteString(typeof value === "string" ? value : String(value));
}

function formatSelector(selector: Selector): string {
  if (typeof selector === "string") {
    return quoteString(selector);
  }
  if ("testID" in selector) {
    return `{ testID: ${quoteString(selector.testID)} }`;
  }
  if ("text" in selector) {
    return `{ text: ${quoteStringOrRegExp(selector.text)} }`;
  }
  if ("accessibilityLabel" in selector) {
    return `{ accessibilityLabel: ${quoteString(selector.accessibilityLabel)} }`;
  }
  if ("point" in selector) {
    return `{ point: { x: ${selector.point.x}, y: ${selector.point.y} } }`;
  }
  return JSON.stringify(selector);
}

function formatParamString(params: RecordedActionParams, key: keyof RecordedActionParams): string {
  const value = params[key];
  return quoteString(typeof value === "string" ? value : String(value));
}

function formatSelectorOrUndefined(selector: Selector | undefined): string {
  return selector ? formatSelector(selector) : "undefined";
}

function formatAppCallWithArg(method: string, arg: string, selector: Selector | undefined): string {
  return selector
    ? `await app.${method}(${arg}, ${formatSelector(selector)});`
    : `await app.${method}(${arg});`;
}

function formatPointerAction(action: RecordedAction): string {
  return action.selector
    ? `await app.${action.type}(${formatSelector(action.selector)});`
    : `await app.${action.type}();`;
}

const ACTION_FORMATTERS = {
  "expect.toBeVisible": (action: RecordedAction) =>
    `await expect(${formatSelectorOrUndefined(action.selector)}).toBeVisible();`,
  "expect.toHaveText": (action: RecordedAction) =>
    `await expect(${formatSelectorOrUndefined(action.selector)}).toHaveText(${formatParamString(action.params, "expected")});`,
  back: () => "await app.back();",
  pressKey: (action: RecordedAction) =>
    `await app.pressKey(${formatParamString(action.params, "key")});`,
  inputText: (action: RecordedAction) =>
    formatAppCallWithArg("inputText", formatParamString(action.params, "text"), action.selector),
  scroll: (action: RecordedAction) =>
    formatAppCallWithArg("scroll", formatParamString(action.params, "direction"), action.selector),
  swipe: (action: RecordedAction) =>
    formatAppCallWithArg("swipe", formatParamString(action.params, "direction"), action.selector),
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

export default flow(${quoteString(flowName)}, async ({ app, expect }) => {${body}});`;
}
