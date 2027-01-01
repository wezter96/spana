import { ifDefined } from "../core/compact.js";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import type { Element } from "../schemas/element.js";

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      Object.defineProperty(out, key, {
        value: entry,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

function asFiniteNumber(value: unknown): number | undefined {
  const number = asOptNumber(value);
  return number !== undefined && Number.isFinite(number) ? number : undefined;
}

interface ParsedNodeFrame {
  base: Omit<Element, "children">;
  childValues: readonly unknown[] | undefined;
  nextChild: number;
}

function readNodeFrame(value: unknown): ParsedNodeFrame {
  if (!isRecord(value) || !isRecord(value["bounds"])) {
    throw new Error("Invalid web hierarchy node: missing bounds");
  }
  const boundsValue = value["bounds"];
  const x = asFiniteNumber(boundsValue["x"]);
  const y = asFiniteNumber(boundsValue["y"]);
  const width = asFiniteNumber(boundsValue["width"]);
  const height = asFiniteNumber(boundsValue["height"]);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    throw new Error(
      "Invalid web hierarchy node: bounds must have finite numeric x, y, width, height",
    );
  }

  const id = asOptString(value["id"]);
  const text = asOptString(value["text"]);
  const nodeValue = asOptString(value["value"]);
  const accessibilityLabel = asOptString(value["accessibilityLabel"]);
  const role = asOptString(value["role"]);
  const tag = asOptString(value["tag"]);
  const enabled = asOptBoolean(value["enabled"]);
  const visible = asOptBoolean(value["visible"]);
  const clickable = asOptBoolean(value["clickable"]);
  const attributes = toStringRecord(value["attributes"]);
  const childValues = Array.isArray(value["children"]) ? value["children"] : undefined;

  return {
    base: {
      ...ifDefined(id, (v) => ({ id: v })),
      ...ifDefined(text, (v) => ({ text: v })),
      ...ifDefined(nodeValue, (v) => ({ value: v })),
      ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
      ...(role !== undefined
        ? { elementType: role }
        : tag !== undefined
          ? { elementType: tag }
          : {}),
      bounds: { x, y, width, height },
      ...ifDefined(enabled, (v) => ({ enabled: v })),
      ...ifDefined(visible, (v) => ({ visible: v })),
      ...ifDefined(clickable, (v) => ({ clickable: v })),
      ...ifDefined(attributes, (v) => ({ attributes: v })),
    },
    childValues,
    nextChild: 0,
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
 * @throws Error if the JSON does not have finite numeric `bounds` on every node
 */
export function parseWebHierarchy(json: string): Element {
  const parsed: unknown = JSON.parse(json);
  const pending: ParsedNodeFrame[] = [readNodeFrame(parsed)];
  const completed: Element[] = [];

  while (pending.length > 0) {
    const frame = pending[pending.length - 1]!;
    const childValues = frame.childValues;
    if (childValues && frame.nextChild < childValues.length) {
      const child = childValues[frame.nextChild];
      frame.nextChild += 1;
      pending.push(readNodeFrame(child));
      continue;
    }

    pending.pop();
    const childCount = childValues?.length ?? 0;
    const children =
      childCount > 0 ? completed.splice(completed.length - childCount, childCount) : undefined;
    completed.push(children ? { ...frame.base, children } : frame.base);
  }

  return completed[0]!;
}
