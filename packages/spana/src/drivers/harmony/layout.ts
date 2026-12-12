import type { Element } from "../../schemas/element.js";
import { asOptString, isRecord } from "../../core/type-guards.js";

export interface HarmonyLayoutNode {
  attributes?: {
    type?: string;
    text?: string;
    id?: string;
    key?: string;
    bounds?: string;
    clickable?: string | boolean;
    enabled?: string | boolean;
    visible?: string | boolean;
    focused?: string | boolean;
    checked?: string | boolean;
    selected?: string | boolean;
    scrollable?: string | boolean;
    description?: string;
    hint?: string;
  };
  children?: HarmonyLayoutNode[];
}

/** Parse HarmonyOS `uitest` bounds string `"[x1,y1][x2,y2]"` into `{ x, y, width, height }`. */
export function parseHarmonyBounds(raw?: string): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  if (!raw) return { x: 0, y: 0, width: 0, height: 0 };
  const match = raw.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!match) return { x: 0, y: 0, width: 0, height: 0 };
  const x1 = Number.parseInt(match[1]!, 10);
  const y1 = Number.parseInt(match[2]!, 10);
  const x2 = Number.parseInt(match[3]!, 10);
  const y2 = Number.parseInt(match[4]!, 10);
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  };
}

function toBool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.toLowerCase() === "true";
  return undefined;
}

function convertNode(node: unknown): Element {
  const record = isRecord(node) ? node : {};
  const rawAttrs = record["attributes"];
  const a = isRecord(rawAttrs) ? rawAttrs : {};
  const bounds = parseHarmonyBounds(asOptString(a["bounds"]));
  const id = asOptString(a["id"]) || asOptString(a["key"]) || undefined;
  const text = asOptString(a["text"]) || undefined;
  const accessibilityLabel = asOptString(a["description"]) || asOptString(a["hint"]) || undefined;
  const elementType = asOptString(a["type"]) || undefined;
  const clickable = toBool(a["clickable"]);
  const enabled = toBool(a["enabled"]);
  const visible = toBool(a["visible"]) ?? (bounds.width > 0 && bounds.height > 0);
  const focused = toBool(a["focused"]);
  const checked = toBool(a["checked"]);
  const rawChildren = record["children"];
  const children = Array.isArray(rawChildren) ? rawChildren.map(convertNode) : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(accessibilityLabel !== undefined ? { accessibilityLabel } : {}),
    ...(elementType !== undefined ? { elementType } : {}),
    bounds,
    ...(clickable !== undefined ? { clickable } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    visible,
    ...(focused !== undefined ? { focused } : {}),
    ...(checked !== undefined ? { checked } : {}),
    ...(children && children.length > 0 ? { children } : {}),
  };
}

/**
 * Parse HarmonyOS `uitest dumpLayout` JSON output into Spana's shared `Element` tree.
 */
export function parseHarmonyLayout(rawJson: string): Element {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      elementType: "root",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      visible: true,
      children: [],
    };
  }
  return convertNode(parsed);
}
