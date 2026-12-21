import { ifDefined, whenObj } from "../../core/compact.js";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../../core/type-guards.js";
import type { Element } from "../../schemas/element.js";
import { parseIOSHierarchy } from "../wda/pagesource.js";

export interface MacOSAXNode {
  role?: string;
  identifier?: string;
  title?: string;
  description?: string;
  value?: string;
  position?: [number, number];
  size?: [number, number];
  enabled?: boolean;
  focused?: boolean;
  children?: MacOSAXNode[];
}

const AX_CLICKABLE_ROLES = new Set([
  "AXButton",
  "AXCheckBox",
  "AXRadioButton",
  "AXMenuItem",
  "AXMenuButton",
  "AXPopUpButton",
  "AXTextField",
  "AXSecureTextField",
  "AXTextArea",
  "AXLink",
  "AXTab",
  "AXComboBox",
  "AXDisclosureTriangle",
]);

const AX_EDITABLE_ROLES = new Set(["AXTextField", "AXSecureTextField", "AXTextArea", "AXComboBox"]);

const AX_ROLE_MAP = new Map<string, string>([
  ["AXButton", "button"],
  ["AXTextField", "textbox"],
  ["AXSecureTextField", "textbox"],
  ["AXTextArea", "textbox"],
  ["AXStaticText", "text"],
  ["AXCheckBox", "checkbox"],
  ["AXRadioButton", "radio"],
  ["AXMenuItem", "menuitem"],
  ["AXMenu", "menu"],
  ["AXWindow", "window"],
  ["AXLink", "link"],
  ["AXTab", "tab"],
  ["AXList", "list"],
  ["AXGroup", "group"],
  ["AXImage", "img"],
]);

const EMPTY_BOUNDS: Element["bounds"] = { x: 0, y: 0, width: 0, height: 0 };

function parsePair(raw: unknown): [number, number] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  const a = asOptNumber(raw[0]);
  const b = asOptNumber(raw[1]);
  if (a === undefined || b === undefined) return undefined;
  return [Math.round(a), Math.round(b)];
}

function parseBounds(node: Record<string, unknown>): Element["bounds"] {
  const pos = parsePair(node["position"] ?? node["AXPosition"]);
  const size = parsePair(node["size"] ?? node["AXSize"]);
  if (pos && size) {
    return {
      x: pos[0],
      y: pos[1],
      width: Math.max(0, size[0]),
      height: Math.max(0, size[1]),
    };
  }
  const directBounds = node["bounds"];
  if (isRecord(directBounds)) {
    return {
      x: Math.round(asOptNumber(directBounds["x"]) ?? 0),
      y: Math.round(asOptNumber(directBounds["y"]) ?? 0),
      width: Math.max(0, Math.round(asOptNumber(directBounds["width"]) ?? 0)),
      height: Math.max(0, Math.round(asOptNumber(directBounds["height"]) ?? 0)),
    };
  }
  return { ...EMPTY_BOUNDS };
}

function stringifyValue(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw.length > 0 ? raw : undefined;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return undefined;
}

function buildAXAttributes(
  rawRole: string | undefined,
  identifier: string | undefined,
  title: string | undefined,
  description: string | undefined,
  value: string | undefined,
): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (rawRole) attrs["AXRole"] = rawRole;
  if (identifier) attrs["AXIdentifier"] = identifier;
  if (title) attrs["AXTitle"] = title;
  if (description) attrs["AXDescription"] = description;
  if (value) attrs["AXValue"] = value;
  return attrs;
}

function convertAXNode(raw: unknown): Element {
  if (!isRecord(raw)) {
    return { elementType: "AXUnknown", bounds: { ...EMPTY_BOUNDS }, visible: false };
  }
  const rawRole = asOptString(raw["role"] ?? raw["AXRole"]);
  const identifier = asOptString(raw["identifier"] ?? raw["AXIdentifier"] ?? raw["id"]);
  const title = asOptString(raw["title"] ?? raw["AXTitle"]);
  const description = asOptString(raw["description"] ?? raw["AXDescription"]);
  const value = stringifyValue(raw["value"] ?? raw["AXValue"]);
  const text = title ?? value ?? description;
  const accessibilityLabel = description ?? title;
  const bounds = parseBounds(raw);
  const enabled = asOptBoolean(raw["enabled"] ?? raw["AXEnabled"]);
  const focused = asOptBoolean(raw["focused"] ?? raw["AXFocused"]);
  const clickable = rawRole ? AX_CLICKABLE_ROLES.has(rawRole) : undefined;
  const editable = rawRole ? AX_EDITABLE_ROLES.has(rawRole) : undefined;
  const mappedRole = rawRole ? AX_ROLE_MAP.get(rawRole) : undefined;
  const visible = asOptBoolean(raw["visible"]) ?? (bounds.width > 0 && bounds.height > 0);
  const rawChildren = Array.isArray(raw["children"]) ? raw["children"] : undefined;
  const children = rawChildren ? rawChildren.map(convertAXNode) : undefined;
  const attributes = buildAXAttributes(rawRole, identifier, title, description, value);

  return {
    ...ifDefined(identifier, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(value, (v) => ({ value: v })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(description, (v) => ({ accessibleDescription: v })),
    ...ifDefined(rawRole, (v) => ({ elementType: v })),
    ...ifDefined(mappedRole, (v) => ({ role: v })),
    bounds,
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    visible,
    ...ifDefined(clickable, (v) => ({ clickable: v })),
    ...ifDefined(focused, (v) => ({ focused: v })),
    ...ifDefined(editable, (v) => ({ editable: v })),
    ...whenObj(Object.keys(attributes).length > 0, { attributes }),
    ...whenObj(children && children.length > 0, { children }),
  };
}

/**
 * Parse a macOS Accessibility tree dump into Spana's unified `Element` tree.
 * Accepts JSON emitted by the JXA System Events walker or XML returned by Appium Mac2.
 */
export function parseMacOSAXTree(raw: string): Element {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      elementType: "AXApplication",
      bounds: { ...EMPTY_BOUNDS },
      visible: true,
      children: [],
    };
  }
  if (trimmed.startsWith("<")) {
    return parseIOSHierarchy(trimmed);
  }
  const parsed: unknown = JSON.parse(trimmed);
  return convertAXNode(parsed);
}

/** Escape a string for safe embedding inside a single-quoted or JSON JS literal. */
function jsLiteral(value: string): string {
  return JSON.stringify(value);
}

/**
 * Build the JXA (`osascript -l JavaScript`) script that dumps the live
 * System Events Accessibility hierarchy of a macOS app process as JSON.
 */
export function buildMacOSAXDumpScript(target: {
  appName?: string;
  bundleId?: string;
  maxDepth?: number;
}): string {
  const maxDepth = target.maxDepth ?? 12;
  const lookupExpr = target.appName
    ? `se.processes.byName(${jsLiteral(target.appName)})`
    : target.bundleId
      ? `se.processes.whose({ bundleIdentifier: ${jsLiteral(target.bundleId)} })[0]`
      : `se.processes.whose({ frontmost: true })[0]`;

  return [
    `function safe(fn, fallback) { try { const v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; } }`,
    `function readAttr(el, name) { return safe(() => el.attributes.byName(name).value(), undefined); }`,
    `function walk(el, depth) {`,
    `  if (depth > ${maxDepth}) return null;`,
    `  const role = safe(() => String(el.role()), "AXUnknown");`,
    `  const pos = safe(() => el.position(), null);`,
    `  const sz = safe(() => el.size(), null);`,
    `  const node = { role };`,
    `  const id = readAttr(el, "AXIdentifier"); if (id !== undefined) node.identifier = String(id);`,
    `  const title = safe(() => el.title(), null); if (title) node.title = String(title);`,
    `  const desc = safe(() => el.description(), null); if (desc) node.description = String(desc);`,
    `  const val = safe(() => el.value(), null); if (val !== null && val !== undefined) node.value = String(val);`,
    `  const en = safe(() => Boolean(el.enabled()), null); if (en !== null) node.enabled = en;`,
    `  const foc = safe(() => Boolean(el.focused()), null); if (foc !== null) node.focused = foc;`,
    `  if (Array.isArray(pos) && pos.length >= 2) node.position = [Number(pos[0]), Number(pos[1])];`,
    `  if (Array.isArray(sz) && sz.length >= 2) node.size = [Number(sz[0]), Number(sz[1])];`,
    `  if (depth < ${maxDepth}) {`,
    `    const kids = safe(() => el.uiElements(), []);`,
    `    const out = [];`,
    `    for (let i = 0; i < kids.length; i++) { const c = walk(kids[i], depth + 1); if (c) out.push(c); }`,
    `    if (out.length > 0) node.children = out;`,
    `  }`,
    `  return node;`,
    `}`,
    `const se = Application("System Events");`,
    `const proc = ${lookupExpr};`,
    `if (!proc || !proc.exists()) { throw new Error("Target macOS process not found"); }`,
    `const wins = safe(() => proc.windows(), []);`,
    `const root = { role: "AXApplication", title: safe(() => String(proc.name()), ""), position: [0, 0], size: [1440, 900], children: [] };`,
    `for (let i = 0; i < wins.length; i++) { const w = walk(wins[i], 1); if (w) root.children.push(w); }`,
    `JSON.stringify(root);`,
  ].join("\n");
}
