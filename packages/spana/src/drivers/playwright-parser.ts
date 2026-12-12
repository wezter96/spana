import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import type { Element } from "../schemas/element.js";

/**
 * Raw JSON node shape emitted by the page.evaluate walk in playwright.ts.
 */
interface RawWebNode {
  tag?: string;
  id?: string;
  text?: string;
  value?: string;
  accessibilityLabel?: string;
  role?: string;
  bounds: { x: number; y: number; width: number; height: number };
  enabled?: boolean;
  visible?: boolean;
  clickable?: boolean;
  attributes?: Record<string, string>;
  children?: RawWebNode[];
}

function rawNodeToElement(node: RawWebNode): Element {
  const children =
    node.children && node.children.length > 0 ? node.children.map(rawNodeToElement) : undefined;

  return {
    ...(node.id !== undefined ? { id: node.id } : {}),
    ...(node.text !== undefined ? { text: node.text } : {}),
    ...(node.value !== undefined ? { value: node.value } : {}),
    ...(node.accessibilityLabel !== undefined
      ? { accessibilityLabel: node.accessibilityLabel }
      : {}),
    // Use role as elementType when present, otherwise fall back to HTML tag name
    ...(node.role !== undefined
      ? { elementType: node.role }
      : node.tag !== undefined
        ? { elementType: node.tag }
        : {}),
    bounds: {
      x: node.bounds.x,
      y: node.bounds.y,
      width: node.bounds.width,
      height: node.bounds.height,
    },
    ...(node.enabled !== undefined ? { enabled: node.enabled } : {}),
    ...(node.visible !== undefined ? { visible: node.visible } : {}),
    ...(node.clickable !== undefined ? { clickable: node.clickable } : {}),
    ...(node.attributes !== undefined ? { attributes: node.attributes } : {}),
    ...(children !== undefined ? { children } : {}),
  };
}

/**
 * Parses the JSON string produced by Playwright's dumpHierarchy into the unified Element tree.
 *
 * The JSON shape matches what page.evaluate produces in playwright.ts:
 * - `id` comes from data-testid / testID attributes
 * - `accessibilityLabel` comes from aria-label
 * - `role` is preferred over `tag` as the elementType
 * - `bounds` is a {x, y, width, height} object from getBoundingClientRect
 * - `enabled`, `visible`, `clickable` are booleans
 *
 * @throws SyntaxError if the string is not valid JSON
 * @throws Error if the JSON does not have a `bounds` field at the root
 */
function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function toRawWebNode(value: unknown): RawWebNode {
  if (!isRecord(value) || !isRecord(value["bounds"])) {
    throw new Error("Invalid web hierarchy node: missing bounds");
  }
  const b = value["bounds"];
  const x = asOptNumber(b["x"]);
  const y = asOptNumber(b["y"]);
  const width = asOptNumber(b["width"]);
  const height = asOptNumber(b["height"]);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    throw new Error("Invalid web hierarchy node: bounds must have numeric x, y, width, height");
  }
  const id = asOptString(value["id"]);
  const text = asOptString(value["text"]);
  const val = asOptString(value["value"]);
  const accessibilityLabel = asOptString(value["accessibilityLabel"]);
  const role = asOptString(value["role"]);
  const tag = asOptString(value["tag"]);
  const enabled = asOptBoolean(value["enabled"]);
  const visible = asOptBoolean(value["visible"]);
  const clickable = asOptBoolean(value["clickable"]);
  const attributes = toStringRecord(value["attributes"]);
  const rawChildren = Array.isArray(value["children"]) ? value["children"] : undefined;
  const children = rawChildren ? rawChildren.map(toRawWebNode) : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(val !== undefined ? { value: val } : {}),
    ...(accessibilityLabel !== undefined ? { accessibilityLabel } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(tag !== undefined ? { tag } : {}),
    bounds: { x, y, width, height },
    ...(enabled !== undefined ? { enabled } : {}),
    ...(visible !== undefined ? { visible } : {}),
    ...(clickable !== undefined ? { clickable } : {}),
    ...(attributes !== undefined ? { attributes } : {}),
    ...(children !== undefined ? { children } : {}),
  };
}

export function parseWebHierarchy(json: string): Element {
  const parsed: unknown = JSON.parse(json);
  return rawNodeToElement(toRawWebNode(parsed));
}
