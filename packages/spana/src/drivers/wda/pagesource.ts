import { ifDefined, whenObj } from "../../core/compact.js";
import type { Element } from "../../schemas/element.js";
import { tokenizeXML, type ParsedAttr, type RawNode } from "../common/xml-tokenizer.js";

/**
 * iOS element types that are considered clickable/interactive.
 * Mirrors isClickableType in the Go WDA driver.
 */
const CLICKABLE_TYPES = new Set([
  "XCUIElementTypeButton",
  "XCUIElementTypeLink",
  "XCUIElementTypeTextField",
  "XCUIElementTypeSecureTextField",
  "XCUIElementTypeSearchField",
  "XCUIElementTypeSwitch",
  "XCUIElementTypeSlider",
  "XCUIElementTypeStepper",
  "XCUIElementTypeSegmentedControl",
  "XCUIElementTypeCell",
  "XCUIElementTypeTab",
  "XCUIElementTypeTabBar",
  "XCUIElementTypeMenu",
  "XCUIElementTypeMenuItem",
  "XCUIElementTypePickerWheel",
  "XCUIElementTypeDatePicker",
  "XCUIElementTypeToggle",
  "XCUIElementTypePageIndicator",
]);

const TEXT_FIELD_TYPES = new Set([
  "XCUIElementTypeTextField",
  "XCUIElementTypeSecureTextField",
  "XCUIElementTypeTextView",
  "XCUIElementTypeSearchField",
]);

interface ResolvedTextAndValue {
  readonly value: string | undefined;
  readonly text: string | undefined;
}

/**
 * Post-processes RawNodes from the shared tokenizer for iOS.
 * Resolves tagName from the `type` attribute (iOS WDA includes both the tag
 * and a redundant `type` attr — they're equal; prefer `type` when present).
 */
function prepareIOSNode(node: RawNode): void {
  node.tagName = node.attrs["type"] ?? node.tagName;
  for (const child of node.children) {
    prepareIOSNode(child);
  }
}

function parseIntAttr(attrs: ParsedAttr, key: string): number {
  const raw = attrs[key];
  return raw !== undefined ? parseInt(raw, 10) : 0;
}

function parseBoolAttr(attrs: ParsedAttr, key: string): boolean | undefined {
  const raw = attrs[key];
  return raw !== undefined ? raw === "true" : undefined;
}

function parseBounds(attrs: ParsedAttr): Element["bounds"] {
  return {
    x: parseIntAttr(attrs, "x"),
    y: parseIntAttr(attrs, "y"),
    width: parseIntAttr(attrs, "width"),
    height: parseIntAttr(attrs, "height"),
  };
}

function resolveTextAndValue(
  attrs: ParsedAttr,
  elementType: string | undefined,
  accessibilityLabel: string | undefined,
): ResolvedTextAndValue {
  // For text fields, `value` is the input value (never fall back to `label`, which is the placeholder/field name)
  const isTextField = elementType !== undefined && TEXT_FIELD_TYPES.has(elementType);
  const rawValue = attrs["value"] || undefined;
  const value = isTextField ? rawValue : undefined;
  // On iOS, buttons and static controls expose their visible caption via `label`
  // with no `value`. Fall back to `label` for non-input elements so `{ text: "Continue" }`
  // matches buttons on iOS just like Android.
  const text = rawValue ?? (!isTextField ? accessibilityLabel : undefined);
  return { value, text };
}

function copyAttributes(attrs: ParsedAttr): ParsedAttr {
  const attributes: ParsedAttr = {};
  for (const [key, val] of Object.entries(attrs)) {
    attributes[key] = val;
  }
  return attributes;
}

function rawNodeToElement(node: RawNode): Element {
  const a = node.attrs;
  const elementType = node.tagName || undefined;

  // `name` is the accessibilityIdentifier — maps to Element.id (testID lives here on iOS)
  const id = a["name"] || undefined;
  // `label` is the human-readable accessibility label
  const accessibilityLabel = a["label"] || undefined;
  const { value, text } = resolveTextAndValue(a, elementType, accessibilityLabel);
  const bounds = parseBounds(a);

  const enabled = parseBoolAttr(a, "enabled");
  // iOS uses `visible` for display state
  const visible = parseBoolAttr(a, "visible");
  const focused = parseBoolAttr(a, "focused");

  // iOS doesn't expose a clickable attribute — infer from element type
  const clickable = elementType !== undefined ? CLICKABLE_TYPES.has(elementType) : undefined;

  // Pass through raw attributes for getAttribute() introspection
  const attributes = copyAttributes(a);
  const children = node.children.length > 0 ? node.children.map(rawNodeToElement) : undefined;

  return {
    ...ifDefined(id, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(value, (v) => ({ value: v })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(elementType, (v) => ({ elementType: v })),
    bounds,
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    ...ifDefined(visible, (v) => ({ visible: v })),
    ...ifDefined(focused, (v) => ({ focused: v })),
    ...ifDefined(clickable, (v) => ({ clickable: v })),
    ...whenObj(Object.keys(attributes).length > 0, { attributes }),
    ...ifDefined(children, (v) => ({ children: v })),
  };
}

/**
 * Parses iOS WebDriverAgent page source XML into the unified Element tree.
 *
 * iOS WDA wraps everything in `<AppiumAUT>` and uses `XCUIElementType*` tag names.
 * The `name` attribute carries the accessibilityIdentifier (where testID maps to).
 * Clickability is inferred from the element type since iOS doesn't expose a clickable attr.
 *
 * @throws Error if no elements are found in the XML
 */
export function parseIOSHierarchy(xml: string): Element {
  const roots = tokenizeXML(xml, "AppiumAUT");
  for (const root of roots) {
    prepareIOSNode(root);
  }

  if (roots.length === 0) {
    throw new Error("parseIOSHierarchy: no elements found in page source");
  }

  const singleRoot = roots.length === 1 ? roots[0] : undefined;
  if (singleRoot) {
    return rawNodeToElement(singleRoot);
  }

  // Multiple roots — wrap in a synthetic root
  return {
    elementType: "AppiumAUT",
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    children: roots.map(rawNodeToElement),
  };
}
