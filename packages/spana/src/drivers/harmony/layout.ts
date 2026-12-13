import { Option, Schema } from "effect";
import { ifDefined, whenObj } from "../../core/compact.js";
import type { Element } from "../../schemas/element.js";
import { asOptString } from "../../core/type-guards.js";

interface HarmonyBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

const EMPTY_BOUNDS: HarmonyBounds = { x: 0, y: 0, width: 0, height: 0 };
const HarmonyLayoutJsonSchema = Schema.fromJsonString(Schema.Json);

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse HarmonyOS `uitest` bounds string `"[x1,y1][x2,y2]"` into `{ x, y, width, height }`. */
export function parseHarmonyBounds(raw?: string): HarmonyBounds {
  if (!raw) return { ...EMPTY_BOUNDS };
  const match = raw.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!match) return { ...EMPTY_BOUNDS };
  const [, sx1, sy1, sx2, sy2] = match;
  if (!sx1 || !sy1 || !sx2 || !sy2) return { ...EMPTY_BOUNDS };
  const x1 = Number.parseInt(sx1, 10);
  const y1 = Number.parseInt(sy1, 10);
  const x2 = Number.parseInt(sx2, 10);
  const y2 = Number.parseInt(sy2, 10);
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  };
}

function toBool(v: Schema.Json | undefined): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.toLowerCase() === "true";
  return undefined;
}

function extractNodeMetadata(a: Schema.JsonObject) {
  const id = asOptString(a["id"]) || asOptString(a["key"]) || undefined;
  const text = asOptString(a["text"]) || undefined;
  const accessibilityLabel = asOptString(a["description"]) || asOptString(a["hint"]) || undefined;
  const elementType = asOptString(a["type"]) || undefined;
  return {
    ...ifDefined(id, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(elementType, (v) => ({ elementType: v })),
  };
}

function extractNodeFlags(a: Schema.JsonObject, bounds: HarmonyBounds) {
  const clickable = toBool(a["clickable"]);
  const enabled = toBool(a["enabled"]);
  const visible = toBool(a["visible"]) ?? (bounds.width > 0 && bounds.height > 0);
  const focused = toBool(a["focused"]);
  const checked = toBool(a["checked"]);
  return {
    ...ifDefined(clickable, (v) => ({ clickable: v })),
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    visible,
    ...ifDefined(focused, (v) => ({ focused: v })),
    ...ifDefined(checked, (v) => ({ checked: v })),
  };
}

function convertNode(node: Schema.Json): Element {
  const record: Schema.JsonObject = isJsonObject(node) ? node : {};
  const rawAttrs = record["attributes"];
  const a: Schema.JsonObject = isJsonObject(rawAttrs) ? rawAttrs : {};
  const bounds = parseHarmonyBounds(asOptString(a["bounds"]));
  const rawChildren = record["children"];
  const children = Array.isArray(rawChildren) ? rawChildren.map(convertNode) : undefined;

  return {
    ...extractNodeMetadata(a),
    bounds,
    ...extractNodeFlags(a, bounds),
    ...whenObj(children && children.length > 0, { children }),
  };
}

/**
 * Parse HarmonyOS `uitest dumpLayout` JSON output into Spana's shared `Element` tree.
 */
export function parseHarmonyLayout(rawJson: string): Element {
  const decoded = Schema.decodeOption(HarmonyLayoutJsonSchema)(rawJson);
  if (Option.isNone(decoded)) {
    return {
      elementType: "root",
      bounds: { ...EMPTY_BOUNDS },
      visible: true,
      children: [],
    };
  }
  return convertNode(decoded.value);
}
