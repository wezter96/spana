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
  if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) {
    return undefined;
  }
  return [Math.round(a), Math.round(b)];
}

function roundedFinite(raw: unknown): number {
  const value = asOptNumber(raw);
  return value !== undefined && Number.isFinite(value) ? Math.round(value) : 0;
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
      x: roundedFinite(directBounds["x"]),
      y: roundedFinite(directBounds["y"]),
      width: Math.max(0, roundedFinite(directBounds["width"])),
      height: Math.max(0, roundedFinite(directBounds["height"])),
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

interface AXFrame {
  readonly element: Element;
  readonly rawChildren: readonly unknown[];
  readonly children: Element[];
  index: number;
}

function convertAXNodeShallow(raw: unknown): Element {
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
  };
}

function axFrame(raw: unknown): AXFrame {
  const rawChildrenValue = isRecord(raw) ? raw["children"] : undefined;
  return {
    element: convertAXNodeShallow(raw),
    rawChildren: Array.isArray(rawChildrenValue) ? rawChildrenValue : [],
    children: [],
    index: 0,
  };
}

function convertAXNode(raw: unknown): Element {
  const root = axFrame(raw);
  const stack: AXFrame[] = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index < frame.rawChildren.length) {
      const childNode = frame.rawChildren[frame.index];
      frame.index++;
      const child = axFrame(childNode);
      if (child.rawChildren.length > 0) stack.push(child);
      else frame.children.push(child.element);
      continue;
    }
    const completed =
      frame.children.length > 0 ? { ...frame.element, children: frame.children } : frame.element;
    stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(completed);
    else return completed;
  }
  return root.element;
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
    `function asText(v) { return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : null; }`,
    `function readAttr(el, name) { return safe(() => el.attributes.byName(name).value(), undefined); }`,
    `function readProps(el) {`,
    `  const p = safe(() => el.properties(), null);`,
    `  if (p) return p;`,
    `  return {`,
    `    role: safe(() => el.role(), "AXUnknown"),`,
    `    title: safe(() => el.title(), null),`,
    `    description: safe(() => el.description(), null),`,
    `    value: safe(() => el.value(), null),`,
    `    enabled: safe(() => el.enabled(), null),`,
    `    focused: safe(() => el.focused(), null),`,
    `    position: safe(() => el.position(), null),`,
    `    size: safe(() => el.size(), null),`,
    `  };`,
    `}`,
    `function walk(el, depth) {`,
    `  if (depth > ${maxDepth}) return null;`,
    `  const p = readProps(el);`,
    `  const node = { role: asText(p.role) || "AXUnknown" };`,
    `  const id = asText(readAttr(el, "AXIdentifier")); if (id) node.identifier = id;`,
    `  const title = asText(p.title); if (title) node.title = title;`,
    `  const desc = asText(p.description); if (desc) node.description = desc;`,
    `  const val = asText(p.value); if (val !== null) node.value = val;`,
    `  if (typeof p.enabled === "boolean") node.enabled = p.enabled;`,
    `  if (typeof p.focused === "boolean") node.focused = p.focused;`,
    `  if (Array.isArray(p.position) && p.position.length >= 2) node.position = [Number(p.position[0]), Number(p.position[1])];`,
    `  if (Array.isArray(p.size) && p.size.length >= 2) node.size = [Number(p.size[0]), Number(p.size[1])];`,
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
    `const root = { role: "AXApplication", title: asText(safe(() => proc.name(), "")) || "", position: [0, 0], size: [0, 0], children: [] };`,
    `for (let i = 0; i < wins.length; i++) { const w = walk(wins[i], 1); if (w) root.children.push(w); }`,
    `if (root.children.length > 0) {`,
    `  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;`,
    `  for (let i = 0; i < root.children.length; i++) {`,
    `    const c = root.children[i];`,
    `    if (c.position && c.size) {`,
    `      minX = Math.min(minX, c.position[0]); minY = Math.min(minY, c.position[1]);`,
    `      maxX = Math.max(maxX, c.position[0] + c.size[0]); maxY = Math.max(maxY, c.position[1] + c.size[1]);`,
    `    }`,
    `  }`,
    `  if (isFinite(minX) && isFinite(minY)) { root.position = [minX, minY]; root.size = [Math.max(0, maxX - minX), Math.max(0, maxY - minY)]; }`,
    `}`,
    `JSON.stringify(root);`,
  ].join("\n");
}
