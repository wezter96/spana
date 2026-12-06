import type { Element } from "../../schemas/element.js";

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

function toBool(v: string | boolean | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "boolean") return v;
  return v.toLowerCase() === "true";
}

function convertNode(node: HarmonyLayoutNode): Element {
  const a = node.attributes ?? {};
  const bounds = parseHarmonyBounds(a.bounds);
  const id = a.id || a.key || undefined;
  const text = a.text || undefined;
  const accessibilityLabel = a.description || a.hint || undefined;
  const elementType = a.type || undefined;
  const clickable = toBool(a.clickable);
  const enabled = toBool(a.enabled);
  const visible = toBool(a.visible) ?? (bounds.width > 0 && bounds.height > 0);
  const focused = toBool(a.focused);
  const checked = toBool(a.checked);
  const children = Array.isArray(node.children) ? node.children.map(convertNode) : undefined;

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
  let parsed: HarmonyLayoutNode;
  try {
    parsed = JSON.parse(rawJson) as HarmonyLayoutNode;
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
