import { Option, Schema } from "effect";
import { ifTruthy, whenObj } from "../../core/compact.js";
import type { Element } from "../../schemas/element.js";
import { ONegativeTreeResponseSchema, type ONegativeLeaf } from "./client.js";

const TreeFromJson = Schema.fromJsonString(ONegativeTreeResponseSchema);

const CLICKABLE_ROLES = new Set(["button", "switch", "field", "row"]);

function leafToElement(leaf: ONegativeLeaf): Element {
  const isField = leaf.role === "field";
  const clickable = CLICKABLE_ROLES.has(leaf.role);
  return {
    ...ifTruthy(leaf.name, (v) => ({ id: v, resourceId: v })),
    role: leaf.role,
    elementType: leaf.role,
    ...ifTruthy(leaf.text, (v) => ({ text: v, accessibilityLabel: v })),
    ...ifTruthy(leaf.value, (v) => ({ value: v })),
    bounds: { x: leaf.x, y: leaf.y, width: leaf.w, height: leaf.h },
    visible: leaf.seen,
    enabled: leaf.on,
    clickable,
    focused: leaf.focused,
    checked: leaf.checked,
    ...whenObj(isField, { editable: true }),
    attributes: {
      selected: String(leaf.selected),
      seen: String(leaf.seen),
    },
    children: [],
  };
}

/**
 * Convert an O-negative protocol v1 `RemoteTree` JSON payload into Spana's `Element` hierarchy.
 * Reconstructs parent/child relationships safely even if a parent index is invalid or cyclic.
 */
export function parseONegativeTree(raw: string): Element {
  const decoded = Schema.decodeOption(TreeFromJson)(raw);
  if (Option.isNone(decoded)) {
    return {
      id: "oneg-root",
      elementType: "ONegativeWindow",
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      enabled: true,
      visible: true,
      clickable: false,
      children: [],
    };
  }
  const tree = decoded.value;
  const childBuckets: Element[][] = tree.nodes.map(() => []);
  const elements: Element[] = tree.nodes.map((leaf, i) => ({
    ...leafToElement(leaf),
    children: childBuckets[i],
  }));
  const rootChildren: Element[] = [];

  for (let i = 0; i < tree.nodes.length; i++) {
    const node = tree.nodes[i];
    const el = elements[i];
    if (!node || !el) continue;
    const parentIdx = node.parent;
    // Guard against invalid, self, or forward parent references.
    const parentBucket =
      Number.isInteger(parentIdx) && parentIdx >= 0 && parentIdx < i
        ? childBuckets[parentIdx]
        : undefined;
    if (parentBucket) {
      parentBucket.push(el);
    } else {
      rootChildren.push(el);
    }
  }

  return {
    id: "oneg-root",
    role: "window",
    elementType: "ONegativeWindow",
    bounds: { x: 0, y: 0, width: tree.w, height: tree.h },
    enabled: true,
    visible: true,
    clickable: false,
    attributes: {
      onegFrame: String(tree.frame),
      onegMoves: String(tree.moves),
      ...whenObj(tree.doubled.length > 0, { onegDoubled: tree.doubled.join(",") }),
    },
    children: rootChildren,
  };
}

/** Return duplicate `oneg.test_id` names reported on the current O-negative screen. */
export function extractDoubledTestIds(raw: string): string[] {
  const decoded = Schema.decodeOption(TreeFromJson)(raw);
  if (Option.isNone(decoded)) return [];
  return [...decoded.value.doubled];
}
