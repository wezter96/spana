import { Option, Schema } from "effect";
import { ifDefined } from "../../core/compact.js";
import type { Element } from "../../schemas/element.js";
import { asOptString } from "../../core/type-guards.js";

const ROLE_TO_XCUI_TYPE = new Map<string, string>([
  ["button", "XCUIElementTypeButton"],
  ["textfield", "XCUIElementTypeTextField"],
  ["searchfield", "XCUIElementTypeSearchField"],
  ["link", "XCUIElementTypeLink"],
  ["switch", "XCUIElementTypeSwitch"],
  ["toggle", "XCUIElementTypeSwitch"],
  ["slider", "XCUIElementTypeSlider"],
  ["adjustable", "XCUIElementTypeSlider"],
  ["key", "XCUIElementTypeKey"],
  ["tab", "XCUIElementTypeTab"],
  ["cell", "XCUIElementTypeCell"],
  ["image", "XCUIElementTypeImage"],
  ["heading", "XCUIElementTypeStaticText"],
  ["header", "XCUIElementTypeStaticText"],
  ["statictext", "XCUIElementTypeStaticText"],
  ["text", "XCUIElementTypeStaticText"],
  ["alert", "XCUIElementTypeAlert"],
]);

const CLICKABLE_ROLES = new Set([
  "button",
  "textfield",
  "searchfield",
  "link",
  "switch",
  "toggle",
  "slider",
  "adjustable",
  "key",
  "tab",
  "cell",
]);

const TEXT_FIELD_ROLES = new Set(["textfield", "searchfield"]);

const AgentSimRawItemSchema = Schema.Struct({
  frame: Schema.Array(Schema.Unknown),
  role: Schema.optionalKey(Schema.Unknown),
  states: Schema.optionalKey(Schema.Unknown),
  id: Schema.optionalKey(Schema.Unknown),
  label: Schema.optionalKey(Schema.Unknown),
  value: Schema.optionalKey(Schema.Unknown),
});

type AgentSimRawItem = typeof AgentSimRawItemSchema.Type;

const AgentSimSnapshotSchema = Schema.fromJsonString(
  Schema.Struct({
    elements: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
);

const decodeAgentSimSnapshot = Schema.decodeUnknownOption(AgentSimSnapshotSchema);
const decodeAgentSimRawItem = Schema.decodeUnknownOption(AgentSimRawItemSchema);

interface SnapshotTextFields {
  readonly value: string | undefined;
  readonly text: string | undefined;
}

function roundFrameCoord(frame: readonly unknown[], index: number): number {
  const val = frame[index];
  return typeof val === "number" && Number.isFinite(val) ? Math.round(val) : 0;
}

function parseFrameBounds(frame: readonly unknown[]): Element["bounds"] {
  return {
    x: roundFrameCoord(frame, 0),
    y: roundFrameCoord(frame, 1),
    width: Math.max(0, roundFrameCoord(frame, 2)),
    height: Math.max(0, roundFrameCoord(frame, 3)),
  };
}

function resolveElementType(role: string, roleKey: string, isSecure: boolean): string | undefined {
  if (isSecure && TEXT_FIELD_ROLES.has(roleKey)) {
    return "XCUIElementTypeSecureTextField";
  }
  return ROLE_TO_XCUI_TYPE.get(roleKey) ?? (role || undefined);
}

function hasState(item: AgentSimRawItem, target: string): boolean {
  return Array.isArray(item.states) && item.states.includes(target);
}

function resolveSnapshotText(
  rawVal: string | undefined,
  accessibilityLabel: string | undefined,
  isTextField: boolean,
): SnapshotTextFields {
  return {
    value: isTextField ? rawVal : undefined,
    text: rawVal ?? (!isTextField ? accessibilityLabel : undefined),
  };
}

function snapshotItemToElement(item: AgentSimRawItem): Element | undefined {
  if (item.frame.length < 4) return undefined;

  const role = asOptString(item.role) ?? "";
  const roleKey = role.toLowerCase();
  const isSecure = hasState(item, "secure");
  const elementType = resolveElementType(role, roleKey, isSecure);
  const bounds = parseFrameBounds(item.frame);

  const id = asOptString(item.id) || undefined;
  const accessibilityLabel = asOptString(item.label) || undefined;
  const rawVal = asOptString(item.value) || undefined;
  const { value, text } = resolveSnapshotText(
    rawVal,
    accessibilityLabel,
    TEXT_FIELD_ROLES.has(roleKey),
  );
  const enabled = !hasState(item, "disabled");
  const visible = bounds.width > 0 && bounds.height > 0;
  const clickable = CLICKABLE_ROLES.has(roleKey);

  return {
    ...ifDefined(id, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(value, (v) => ({ value: v })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(elementType, (v) => ({ elementType: v })),
    bounds,
    enabled,
    visible,
    clickable,
  };
}

/**
 * Parse `agent-sim snapshot --json` output into Spana's shared `Element[]` array.
 *
 * Maps `agent-sim` roles onto `XCUIElementType*` equivalents so existing iOS selectors
 * (`type: "button"`, `type: "textField"`, `accessibilityLabel`, `text`, etc.) work
 * seamlessly across both macOS WDA and Linux `agent-sim`.
 */
export function parseAgentSimSnapshot(raw: string): Element[] {
  const decoded = Option.getOrUndefined(decodeAgentSimSnapshot(raw));
  const items = decoded?.elements ?? [];
  const elements: Element[] = [];

  for (const rawItem of items) {
    const parsedItem = Option.getOrUndefined(decodeAgentSimRawItem(rawItem));
    if (parsedItem === undefined) continue;
    const element = snapshotItemToElement(parsedItem);
    if (element !== undefined) {
      elements.push(element);
    }
  }

  return elements;
}

/**
 * HierarchyParser adapter for `agent-sim snapshot --json` returning a synthetic
 * `XCUIElementTypeApplication` root node containing all parsed screen elements.
 */
export function parseAgentSimHierarchy(raw: string): Element {
  const children = parseAgentSimSnapshot(raw);
  let maxX = 0;
  let maxY = 0;
  for (const child of children) {
    const extentX = child.bounds.x + child.bounds.width;
    const extentY = child.bounds.y + child.bounds.height;
    maxX = Math.max(maxX, Number.isFinite(extentX) ? extentX : Number.MAX_VALUE);
    maxY = Math.max(maxY, Number.isFinite(extentY) ? extentY : Number.MAX_VALUE);
  }
  return {
    elementType: "XCUIElementTypeApplication",
    bounds: { x: 0, y: 0, width: maxX, height: maxY },
    visible: true,
    children,
  };
}
