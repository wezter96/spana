import type { Element } from "../../schemas/element.js";
import { ifDefined, whenObj } from "../../core/compact.js";
import { asOptBoolean, asOptString, isRecord } from "../../core/type-guards.js";

type Bounds = Element["bounds"];
type Node = Record<string, unknown>;

const EMPTY_BOUNDS: Bounds = { x: 0, y: 0, width: 0, height: 0 };

const ROLE_ELEMENT_TYPES: Record<string, string> = {
  button: "android.widget.Button",
  checkbox: "android.widget.CheckBox",
  switch: "android.widget.Switch",
  tab: "android.widget.TabWidget",
  image: "android.widget.ImageView",
  edittext: "android.widget.EditText",
};

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** apksim bounds are `[left, top, right, bottom]`. */
function parseBoundsTuple(raw: unknown): Bounds {
  if (!Array.isArray(raw) || raw.length < 4) return EMPTY_BOUNDS;
  const left = num(raw[0], 0);
  const top = num(raw[1], 0);
  const right = num(raw[2], left);
  const bottom = num(raw[3], top);
  const width = right - left;
  const height = bottom - top;
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Number.isFinite(width) ? Math.max(0, Math.round(width)) : 0,
    height: Number.isFinite(height) ? Math.max(0, Math.round(height)) : 0,
  };
}

/** The first string value among the `[source, key]` pairs, in order. */
function pick(sources: ReadonlyArray<readonly [Node | undefined, string]>): string | undefined {
  for (const [source, key] of sources) {
    const value = asOptString(source?.[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function isNodeVisible(node: Node, bounds: Bounds): boolean {
  const visibility = asOptString(node["visibility"]);
  return (
    visibility !== "gone" && visibility !== "invisible" && bounds.width > 0 && bounds.height > 0
  );
}

function resolveElementType(
  editable: boolean,
  role: string | undefined,
  className: string | undefined,
  text: string | undefined,
): string {
  if (editable) return "android.widget.EditText";
  const byRole = role ? ROLE_ELEMENT_TYPES[role.toLowerCase()] : undefined;
  const fallback = text !== undefined ? "android.widget.TextView" : "android.view.View";
  return byRole ?? className ?? fallback;
}

function resolveChecked(sem: Node | undefined, node: Node): boolean | undefined {
  const toggle = asOptString(sem?.["toggle"]);
  if (toggle !== undefined) return toggle.toLowerCase() === "on";
  return asOptBoolean(sem?.["selected"]) ?? asOptBoolean(node["checked"]);
}

function resolveClickable(sem: Node | undefined, node: Node): boolean {
  return asOptBoolean(sem?.["clickable"]) ?? asOptBoolean(node["clickable"]) ?? false;
}

function resolveEnabled(sem: Node | undefined, node: Node): boolean {
  return !(asOptBoolean(sem?.["disabled"]) ?? false) && (asOptBoolean(node["enabled"]) ?? true);
}

/** Identity fields: Compose `testTag` wins for `id`, Android View `resId` for `resourceId`. */
function identityFields(sem: Node | undefined, node: Node): Partial<Element> {
  const testTag = asOptString(sem?.["testTag"]) || undefined;
  const resId = asOptString(node["resId"]) || undefined;
  const id = testTag ?? resId;
  const resourceId = resId ?? testTag;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(resourceId !== undefined ? { resourceId } : {}),
  };
}

interface NodeFrame {
  readonly element: Element;
  readonly rawChildren: readonly Node[];
  readonly children: Element[];
  index: number;
}

function convertApkSimNodeShallow(node: Node): Element {
  const sem = isRecord(node["semantics"]) ? node["semantics"] : undefined;
  const bounds = parseBoundsTuple(node["bounds"]);
  const text = pick([
    [sem, "text"],
    [sem, "editableText"],
    [node, "text"],
  ]);
  const accessibilityLabel = pick([
    [sem, "desc"],
    [sem, "contentDescription"],
    [node, "desc"],
  ]);
  const role = pick([
    [sem, "role"],
    [node, "role"],
  ]);
  const className = asOptString(node["class"]);
  const editable = asOptBoolean(sem?.["editable"]) ?? className === "android.widget.EditText";
  const checked = resolveChecked(sem, node);

  return {
    ...identityFields(sem, node),
    ...ifDefined(text, (v) => ({ text: v, ...whenObj(editable, { value: v }) })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(role, (v) => ({ role: v.toLowerCase() })),
    ...ifDefined(className, (v) => ({ className: v })),
    elementType: resolveElementType(editable, role, className, text),
    bounds,
    enabled: resolveEnabled(sem, node),
    visible: isNodeVisible(node, bounds),
    clickable: resolveClickable(sem, node),
    ...whenObj(editable, { editable: true }),
    ...ifDefined(checked, (v) => ({ checked: v })),
  };
}

function nodeFrame(node: Node): NodeFrame {
  const raw = Array.isArray(node["children"]) ? node["children"] : [];
  return {
    element: convertApkSimNodeShallow(node),
    rawChildren: raw.filter(isRecord),
    children: [],
    index: 0,
  };
}

function convertApkSimNode(node: Node): Element {
  const root = nodeFrame(node);
  const stack: NodeFrame[] = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index < frame.rawChildren.length) {
      const childNode = frame.rawChildren[frame.index];
      frame.index++;
      if (childNode === undefined) continue;
      const child = nodeFrame(childNode);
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

function parseJsonRecord(raw: string): Node | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function displayBounds(display: unknown): Bounds {
  if (!isRecord(display)) return EMPTY_BOUNDS;
  return {
    x: 0,
    y: 0,
    width: Math.round(num(display["width"], 0)),
    height: Math.round(num(display["height"], 0)),
  };
}

/**
 * Parse `apksim` `ui tree` JSON into Spana's shared `Element` tree. Keeps both Android View
 * attributes (`resId`, `class`, `visibility`) and Jetpack Compose semantics (`testTag`, `text`,
 * `desc`, `role`, `clickable`, `editable`, `toggle`, `selected`).
 */
export function parseApkSimHierarchy(raw: string): Element {
  const parsed = parseJsonRecord(raw);
  const windows = parsed && Array.isArray(parsed["windows"]) ? parsed["windows"] : [];
  return {
    elementType: "android.widget.FrameLayout",
    bounds: displayBounds(parsed?.["display"]),
    visible: true,
    enabled: true,
    children: windows.filter(isRecord).map(convertApkSimNode),
  };
}
