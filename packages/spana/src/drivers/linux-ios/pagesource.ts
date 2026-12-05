/**
 * Unified accessibility hierarchy parser for Linux iOS simulators (`agent-sim` & `x86Sim`).
 *
 * Converts `agent-sim snapshot --json` or `x86sim snapshot --json` output into Spana's
 * canonical `Element` tree so `{ testID }`, `{ text }`, `{ accessibilityLabel }`,
 * `{ role }`, `systemUI(...)`, relative selectors, and assertions behave identically
 * to macOS WebDriverAgent.
 */
import type { Element } from "../../schemas/element.js";

/** Raw element emitted by `agent-sim snapshot --json` or `x86sim snapshot --json`. */
export interface LinuxIOSSnapshotElement {
  ref?: string;
  role?: string;
  label?: string | null;
  value?: string | null;
  hint?: string | null;
  id?: string | null;
  href?: string | null;
  frame?: [number, number, number, number];
  /** agent-sim state tags: e.g. `["disabled", "selected", "focused"]` */
  states?: string[];
  /** agent-sim process owner (e.g. `"SpringBoard"` or app binary name) */
  owner?: string;
  /** x86sim explicit boolean flags */
  enabled?: boolean;
  selected?: boolean;
  focused?: boolean;
  offscreen?: boolean;
  covered?: boolean;
  web?: boolean;
  ocr?: boolean;
  empty?: boolean;
  /** x86sim bundle id */
  app?: string;
  /** x86sim layer: `"app"` | `"system"` | `"window"` | `"home"` | `"status"` */
  layer?: string;
  window?: string;
  container?: string | null;
}

export interface LinuxIOSSnapshotPayload {
  /** agent-sim: front app bundle id */
  app?: string | null;
  /** x86sim: front app bundle ids */
  front?: string[];
  /** x86sim: screen dimensions in points `[width, height]` */
  screen?: [number, number];
  phone?: string;
  platform?: string;
  locked?: boolean;
  overlay?: boolean;
  orientation?: string | null;
  elements?: LinuxIOSSnapshotElement[];
}

const ROLE_TO_XCUI_TYPE: Record<string, string> = {
  button: "XCUIElementTypeButton",
  link: "XCUIElementTypeLink",
  textfield: "XCUIElementTypeTextField",
  searchfield: "XCUIElementTypeSearchField",
  securefield: "XCUIElementTypeSecureTextField",
  textview: "XCUIElementTypeTextView",
  switch: "XCUIElementTypeSwitch",
  checkbox: "XCUIElementTypeCheckBox",
  slider: "XCUIElementTypeSlider",
  adjustable: "XCUIElementTypeSlider",
  heading: "XCUIElementTypeStaticText",
  text: "XCUIElementTypeStaticText",
  image: "XCUIElementTypeImage",
  key: "XCUIElementTypeKey",
  tabbar: "XCUIElementTypeTabBar",
  tab: "XCUIElementTypeTab",
  icon: "XCUIElementTypeIcon",
  list: "XCUIElementTypeTable",
  cell: "XCUIElementTypeCell",
  element: "XCUIElementTypeOther",
};

const CLICKABLE_ROLES = new Set([
  "button",
  "link",
  "textfield",
  "searchfield",
  "securefield",
  "textview",
  "switch",
  "checkbox",
  "slider",
  "adjustable",
  "key",
  "tab",
  "tabbar",
  "icon",
  "cell",
  "menuitem",
  "radio",
  "combobox",
]);

const EDITABLE_ROLES = new Set(["textfield", "searchfield", "securefield", "textview"]);

function normalizeRole(role?: string): string | undefined {
  if (!role) return undefined;
  const r = role.toLowerCase();
  if (r === "textfield" || r === "searchfield" || r === "securefield" || r === "textview") {
    return "textbox";
  }
  return r;
}

function toElement(raw: LinuxIOSSnapshotElement): Element {
  const rawRole = (raw.role ?? "element").toLowerCase();
  const states = new Set((raw.states ?? []).map((s) => s.toLowerCase()));

  const elementType = ROLE_TO_XCUI_TYPE[rawRole] ?? "XCUIElementTypeOther";
  const role = normalizeRole(rawRole);

  const id = raw.id || undefined;
  const accessibilityLabel = raw.label || undefined;
  const value =
    raw.value !== null && raw.value !== undefined && raw.value !== "" ? raw.value : undefined;
  // Expose label as `text` as well when present (or fall back to `value`), so both
  // `{ text: "Sign In" }` and `{ accessibilityLabel: "Sign In" }` match seamlessly.
  const text = accessibilityLabel ?? value;
  const accessibleDescription = raw.hint || undefined;

  const [x = 0, y = 0, width = 0, height = 0] = raw.frame ?? [0, 0, 0, 0];
  const bounds = {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };

  const disabled = raw.enabled === false || states.has("disabled") || states.has("not-enabled");
  const enabled = !disabled;
  const offscreen = raw.offscreen === true || states.has("offscreen");
  const covered = raw.covered === true || states.has("covered");
  const visible = !offscreen && !covered && bounds.width > 0 && bounds.height > 0;
  const focused = raw.focused === true || states.has("focused");
  const checked =
    raw.selected === true ||
    states.has("selected") ||
    states.has("checked") ||
    (value === "1" && rawRole === "switch")
      ? true
      : rawRole === "switch" && value === "0"
        ? false
        : undefined;
  const editable = EDITABLE_ROLES.has(rawRole) ? true : undefined;
  const clickable = CLICKABLE_ROLES.has(rawRole);

  const attributes: Record<string, string> = {};
  if (role) attributes["role"] = role;
  if (raw.ref) attributes["ref"] = raw.ref;
  if (raw.role) attributes["rawRole"] = raw.role;
  if (raw.owner) attributes["owner"] = raw.owner;
  if (raw.app) attributes["app"] = raw.app;
  if (raw.layer) attributes["layer"] = raw.layer;
  if (raw.window) attributes["window"] = raw.window;
  if (raw.href) attributes["href"] = raw.href;
  if (raw.web) attributes["web"] = "true";
  if (raw.ocr) attributes["ocr"] = "true";
  if (raw.owner === "SpringBoard" || raw.layer === "system" || raw.layer === "status") {
    attributes["systemUI"] = "true";
  }

  return {
    ...(id !== undefined ? { id } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(accessibilityLabel !== undefined ? { accessibilityLabel } : {}),
    ...(accessibleDescription !== undefined ? { accessibleDescription } : {}),
    elementType,
    ...(role !== undefined ? { role } : {}),
    bounds,
    enabled,
    visible,
    clickable,
    ...(focused ? { focused } : {}),
    ...(checked !== undefined ? { checked } : {}),
    ...(editable !== undefined ? { editable } : {}),
    ...(raw.empty ? { empty: true } : {}),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
  };
}

/**
 * Parse a `snapshot --json` payload from `agent-sim` or `x86sim` into a Spana `Element` tree.
 */
export function parseLinuxIOSHierarchy(rawJson: string): Element {
  let payload: LinuxIOSSnapshotPayload;
  try {
    payload = JSON.parse(rawJson) as LinuxIOSSnapshotPayload;
  } catch (err) {
    throw new Error(
      `parseLinuxIOSHierarchy: invalid JSON snapshot (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }

  const elements = Array.isArray(payload.elements) ? payload.elements : [];
  const children = elements.map(toElement);

  const screenWidth =
    payload.screen?.[0] ?? Math.max(0, ...children.map((c) => c.bounds.x + c.bounds.width));
  const screenHeight =
    payload.screen?.[1] ?? Math.max(0, ...children.map((c) => c.bounds.y + c.bounds.height));

  const frontApp = payload.app ?? payload.front?.[0];
  const rootAttributes: Record<string, string> = {};
  if (frontApp) rootAttributes["bundleId"] = frontApp;
  if (payload.phone) rootAttributes["phone"] = payload.phone;
  if (payload.locked) rootAttributes["locked"] = "true";
  if (payload.overlay) rootAttributes["overlay"] = "true";
  if (payload.orientation) rootAttributes["orientation"] = payload.orientation;

  return {
    id: frontApp ?? "XCUIElementTypeApplication",
    elementType: "XCUIElementTypeApplication",
    bounds: { x: 0, y: 0, width: Math.round(screenWidth), height: Math.round(screenHeight) },
    enabled: true,
    visible: true,
    clickable: false,
    ...(Object.keys(rootAttributes).length > 0 ? { attributes: rootAttributes } : {}),
    children,
  };
}
