import type { Element } from "../../schemas/element.js";

export interface AgentSimElement {
  ref?: string;
  role: string;
  label?: string | null;
  value?: string | null;
  hint?: string | null;
  id?: string | null;
  states?: string[];
  /** `[x, y, width, height]` in logical screen points. */
  frame: [number, number, number, number];
  owner?: string;
}

export interface AgentSimSnapshot {
  app?: string | null;
  locked?: boolean;
  notification_center?: boolean;
  modal?: string | null;
  orientation?: string | null;
  elements?: AgentSimElement[];
}

const ROLE_TO_XCUI_TYPE: Record<string, string> = {
  button: "XCUIElementTypeButton",
  textfield: "XCUIElementTypeTextField",
  searchfield: "XCUIElementTypeSearchField",
  link: "XCUIElementTypeLink",
  switch: "XCUIElementTypeSwitch",
  toggle: "XCUIElementTypeSwitch",
  slider: "XCUIElementTypeSlider",
  adjustable: "XCUIElementTypeSlider",
  key: "XCUIElementTypeKey",
  tab: "XCUIElementTypeTab",
  cell: "XCUIElementTypeCell",
  image: "XCUIElementTypeImage",
  heading: "XCUIElementTypeStaticText",
  header: "XCUIElementTypeStaticText",
  statictext: "XCUIElementTypeStaticText",
  text: "XCUIElementTypeStaticText",
  alert: "XCUIElementTypeAlert",
};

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

/**
 * Parse `agent-sim snapshot --json` output into Spana's shared `Element[]` array.
 *
 * Maps `agent-sim` roles onto `XCUIElementType*` equivalents so existing iOS selectors
 * (`type: "button"`, `type: "textField"`, `accessibilityLabel`, `text`, etc.) work
 * seamlessly across both macOS WDA and Linux `agent-sim`.
 */
export function parseAgentSimSnapshot(raw: string): Element[] {
  let parsed: AgentSimSnapshot;
  try {
    parsed = JSON.parse(raw) as AgentSimSnapshot;
  } catch {
    return [];
  }

  const items = Array.isArray(parsed.elements) ? parsed.elements : [];
  const elements: Element[] = [];

  for (const item of items) {
    if (!item || !Array.isArray(item.frame) || item.frame.length < 4) continue;
    const roleKey = (item.role ?? "").toLowerCase();
    const isSecure = item.states?.includes("secure") ?? false;
    const elementType =
      isSecure && TEXT_FIELD_ROLES.has(roleKey)
        ? "XCUIElementTypeSecureTextField"
        : (ROLE_TO_XCUI_TYPE[roleKey] ?? (item.role || undefined));

    const bounds = {
      x: Math.round(item.frame[0] ?? 0),
      y: Math.round(item.frame[1] ?? 0),
      width: Math.round(item.frame[2] ?? 0),
      height: Math.round(item.frame[3] ?? 0),
    };

    const id = item.id || undefined;
    const accessibilityLabel = item.label || undefined;
    const rawVal = item.value || undefined;
    const isTextField = TEXT_FIELD_ROLES.has(roleKey);
    const value = isTextField ? rawVal : undefined;
    const text = rawVal ?? (!isTextField ? accessibilityLabel : undefined);
    const enabled = !(item.states?.includes("disabled") ?? false);
    const visible = bounds.width > 0 && bounds.height > 0;
    const clickable = CLICKABLE_ROLES.has(roleKey);

    elements.push({
      ...(id !== undefined ? { id } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(accessibilityLabel !== undefined ? { accessibilityLabel } : {}),
      ...(elementType !== undefined ? { elementType } : {}),
      bounds,
      enabled,
      visible,
      clickable,
    });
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
    maxX = Math.max(maxX, child.bounds.x + child.bounds.width);
    maxY = Math.max(maxY, child.bounds.y + child.bounds.height);
  }
  return {
    elementType: "XCUIElementTypeApplication",
    bounds: { x: 0, y: 0, width: maxX, height: maxY },
    visible: true,
    children,
  };
}
