import { ifDefined, whenObj } from "../../core/compact.js";
import type { Element } from "../../schemas/element.js";
import { tokenizeXML, type RawNode } from "../common/xml-tokenizer.js";

const ANDROID_INPUT_CLASSES = new Set([
  "android.widget.EditText",
  "android.widget.AutoCompleteTextView",
]);

/**
 * Parses Android UiAutomator2 bounds string "[x1,y1][x2,y2]" into {x, y, width, height}.
 */
function parseBounds(s: string): Element["bounds"] {
  // "[x1,y1][x2,y2]" → "x1,y1,x2,y2"
  const normalized = s.replace("][", ",").replaceAll(/[[\]]/g, "");
  const parts = normalized.split(",");
  const [p0, p1, p2, p3] = parts;
  if (
    parts.length !== 4 ||
    p0 === undefined ||
    p1 === undefined ||
    p2 === undefined ||
    p3 === undefined
  ) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const x1 = parseInt(p0, 10);
  const y1 = parseInt(p1, 10);
  const x2 = parseInt(p2, 10);
  const y2 = parseInt(p3, 10);
  if (![x1, y1, x2, y2].every(Number.isFinite)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/**
 * Strips the package prefix from a resource-id.
 * "com.app:id/login_btn" → "login_btn"
 * "login_btn" → "login_btn"
 */
function stripResourceIdPrefix(resourceId: string): string {
  const colonSlash = resourceId.indexOf(":id/");
  if (colonSlash !== -1) {
    return resourceId.slice(colonSlash + 4);
  }
  return resourceId;
}

function parseOptionalBoolAttr(attrs: Record<string, string>, key: string): boolean | undefined {
  const raw = attrs[key];
  return raw !== undefined ? raw === "true" : undefined;
}

function parseOptionalNonEmptyAttr(attrs: Record<string, string>, key: string): string | undefined {
  const raw = attrs[key];
  return raw || undefined;
}

function extractPassThroughAttributes(
  attrs: Record<string, string>,
): NonNullable<Element["attributes"]> {
  const attributes: Record<string, string> = {};
  for (const [key, val] of Object.entries(attrs)) {
    if (key !== "bounds") attributes[key] = val;
  }
  return attributes;
}

/**
 * Post-processes RawNodes from the shared tokenizer for Android.
 * Sets attrs["class"] from tagName if not already present (Appium <node class="..."> pattern).
 */
function prepareAndroidNode(node: RawNode): void {
  if (!node.attrs["class"]) {
    node.attrs["class"] = node.tagName;
  }
  for (const child of node.children) {
    prepareAndroidNode(child);
  }
}

function rawNodeToElement(node: RawNode): Element {
  const a = node.attrs;

  const rawId = parseOptionalNonEmptyAttr(a, "resource-id");
  const id = rawId ? stripResourceIdPrefix(rawId) : undefined;
  const text = parseOptionalNonEmptyAttr(a, "text");
  const accessibilityLabel = parseOptionalNonEmptyAttr(a, "content-desc");
  const elementType = parseOptionalNonEmptyAttr(a, "class");
  const bounds = parseBounds(a["bounds"] ?? "[0,0][0,0]");
  const enabled = parseOptionalBoolAttr(a, "enabled");
  const focused = parseOptionalBoolAttr(a, "focused");
  const clickable = parseOptionalBoolAttr(a, "clickable");

  // For input elements, text is the current value
  const value = elementType && ANDROID_INPUT_CLASSES.has(elementType) ? text : undefined;

  // Pass through raw attributes for getAttribute() introspection
  const attributes = extractPassThroughAttributes(a);
  const children = node.children.length > 0 ? node.children.map(rawNodeToElement) : undefined;

  return {
    ...ifDefined(id, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(value, (v) => ({ value: v })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(elementType, (v) => ({ elementType: v })),
    bounds,
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    ...ifDefined(focused, (v) => ({ focused: v })),
    ...ifDefined(clickable, (v) => ({ clickable: v })),
    ...whenObj(Object.keys(attributes).length > 0, { attributes }),
    ...ifDefined(children, (v) => ({ children: v })),
  };
}

/**
 * Parses Android UiAutomator2 page source XML into the unified Element tree.
 *
 * Supports both formats:
 * - Appium: `<hierarchy><node class="..." ...>...</node></hierarchy>`
 * - UIAutomator dump: `<hierarchy><android.widget.FrameLayout ...>...</android.widget.FrameLayout></hierarchy>`
 *
 * @throws Error if the XML contains no hierarchy element or no root nodes
 */
export function parseAndroidHierarchy(xml: string): Element {
  const roots = tokenizeXML(xml, "hierarchy");
  for (const root of roots) {
    prepareAndroidNode(root);
  }

  if (roots.length === 0) {
    throw new Error("parseAndroidHierarchy: no root elements found in hierarchy");
  }

  const singleRoot = roots.length === 1 ? roots[0] : undefined;
  if (singleRoot) {
    return rawNodeToElement(singleRoot);
  }

  // Multiple roots — wrap in a synthetic root with zero bounds
  return {
    elementType: "hierarchy",
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    children: roots.map(rawNodeToElement),
  };
}
