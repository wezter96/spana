import { ifDefined, whenObj } from "../../core/compact.js";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../../core/type-guards.js";
import type { Element } from "../../schemas/element.js";
import { tokenizeXML, type RawNode } from "../common/xml-tokenizer.js";

export interface WindowsUIANode {
  AutomationId?: string;
  Name?: string;
  ControlType?: string;
  BoundingRectangle?: { x: number; y: number; width: number; height: number } | string;
  IsEnabled?: boolean;
  IsOffscreen?: boolean;
  HasKeyboardFocus?: boolean;
  Value?: string;
  ValuePattern?: string;
  Children?: WindowsUIANode[];
}

const UIA_CLICKABLE_TYPES = new Set([
  "ControlType.Button",
  "ControlType.CheckBox",
  "ControlType.RadioButton",
  "ControlType.Hyperlink",
  "ControlType.MenuItem",
  "ControlType.TabItem",
  "ControlType.ListItem",
  "ControlType.Edit",
  "ControlType.ComboBox",
  "ControlType.SplitButton",
  "Button",
  "CheckBox",
  "RadioButton",
  "Hyperlink",
  "MenuItem",
  "TabItem",
  "ListItem",
  "Edit",
  "ComboBox",
]);

const UIA_EDITABLE_TYPES = new Set([
  "ControlType.Edit",
  "ControlType.Document",
  "ControlType.ComboBox",
  "Edit",
  "Document",
  "ComboBox",
]);

const UIA_ROLE_MAP = new Map<string, string>([
  ["button", "button"],
  ["edit", "textbox"],
  ["document", "textbox"],
  ["text", "text"],
  ["checkbox", "checkbox"],
  ["radiobutton", "radio"],
  ["hyperlink", "link"],
  ["menuitem", "menuitem"],
  ["menu", "menu"],
  ["window", "window"],
  ["tabitem", "tab"],
  ["list", "list"],
  ["listitem", "listitem"],
  ["image", "img"],
  ["group", "group"],
  ["pane", "region"],
]);

const EMPTY_BOUNDS: Element["bounds"] = { x: 0, y: 0, width: 0, height: 0 };

function normalizeControlType(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.replace(/^ControlType\./, "");
}

function parseRectString(raw: string): Element["bounds"] | undefined {
  const parts = raw
    .split(/[,\s]+/)
    .map((p) => Number.parseFloat(p))
    .filter((n) => Number.isFinite(n));
  if (parts.length < 4) return undefined;
  const [x, y, w, h] = parts;
  if (x === undefined || y === undefined || w === undefined || h === undefined) return undefined;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(0, Math.round(w)),
    height: Math.max(0, Math.round(h)),
  };
}

function roundedFinite(raw: unknown): number {
  const value = asOptNumber(raw);
  return value !== undefined && Number.isFinite(value) ? Math.round(value) : 0;
}

function parseUIABounds(raw: unknown): Element["bounds"] {
  if (typeof raw === "string") {
    return parseRectString(raw) ?? { ...EMPTY_BOUNDS };
  }
  if (isRecord(raw)) {
    return {
      x: roundedFinite(raw["x"] ?? raw["X"] ?? raw["left"] ?? raw["Left"]),
      y: roundedFinite(raw["y"] ?? raw["Y"] ?? raw["top"] ?? raw["Top"]),
      width: Math.max(0, roundedFinite(raw["width"] ?? raw["Width"])),
      height: Math.max(0, roundedFinite(raw["height"] ?? raw["Height"])),
    };
  }
  return { ...EMPTY_BOUNDS };
}

function buildUIAAttributes(
  automationId: string | undefined,
  controlType: string | undefined,
  name: string | undefined,
  value: string | undefined,
): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (automationId) attrs["AutomationId"] = automationId;
  if (controlType) attrs["ControlType"] = controlType;
  if (name) attrs["Name"] = name;
  if (value) attrs["Value"] = value;
  return attrs;
}

interface TreeFrame<T> {
  readonly element: Element;
  readonly rawChildren: readonly T[];
  readonly children: Element[];
  index: number;
}

function convertTree<T>(
  rootValue: T,
  childValues: (value: T) => readonly T[],
  shallow: (value: T) => Element,
): Element {
  const frameOf = (value: T): TreeFrame<T> => ({
    element: shallow(value),
    rawChildren: childValues(value),
    children: [],
    index: 0,
  });
  const root = frameOf(rootValue);
  const stack: Array<TreeFrame<T>> = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index < frame.rawChildren.length) {
      const childNode = frame.rawChildren[frame.index];
      frame.index++;
      if (childNode === undefined) continue;
      const child = frameOf(childNode);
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

function convertUIANodeShallow(raw: unknown): Element {
  if (!isRecord(raw)) {
    return { elementType: "Unknown", bounds: { ...EMPTY_BOUNDS }, visible: false };
  }
  const automationId = asOptString(raw["AutomationId"] ?? raw["automationId"] ?? raw["id"]);
  const name = asOptString(raw["Name"] ?? raw["name"]);
  const controlType = asOptString(raw["ControlType"] ?? raw["controlType"]);
  const normalizedType = normalizeControlType(controlType);
  const value = asOptString(raw["ValuePattern"] ?? raw["Value"] ?? raw["value"]);
  const bounds = parseUIABounds(raw["BoundingRectangle"] ?? raw["bounds"]);
  const enabled = asOptBoolean(raw["IsEnabled"] ?? raw["enabled"]);
  const isOffscreen = asOptBoolean(raw["IsOffscreen"]);
  const visible = isOffscreen !== undefined ? !isOffscreen : bounds.width > 0 && bounds.height > 0;
  const focused = asOptBoolean(raw["HasKeyboardFocus"] ?? raw["focused"]);
  const clickable = controlType ? UIA_CLICKABLE_TYPES.has(controlType) : undefined;
  const editable = controlType ? UIA_EDITABLE_TYPES.has(controlType) : undefined;
  const role = normalizedType ? UIA_ROLE_MAP.get(normalizedType.toLowerCase()) : undefined;
  const text = name ?? value;
  const attributes = buildUIAAttributes(automationId, controlType, name, value);

  return {
    ...ifDefined(automationId, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(value, (v) => ({ value: v })),
    ...ifDefined(name, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(normalizedType, (v) => ({ elementType: v })),
    ...ifDefined(role, (v) => ({ role: v })),
    bounds,
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    visible,
    ...ifDefined(clickable, (v) => ({ clickable: v })),
    ...ifDefined(focused, (v) => ({ focused: v })),
    ...ifDefined(editable, (v) => ({ editable: v })),
    ...whenObj(Object.keys(attributes).length > 0, { attributes }),
  };
}

function convertUIANode(raw: unknown): Element {
  return convertTree(
    raw,
    (value) => {
      if (!isRecord(value)) return [];
      const children = value["Children"] ?? value["children"];
      return Array.isArray(children) ? children : [];
    },
    convertUIANodeShallow,
  );
}

function convertXmlNodeShallow(node: RawNode): Element {
  const a = node.attrs;
  const bounds = parseUIABounds({
    x: Number.parseFloat(a["x"] ?? "0"),
    y: Number.parseFloat(a["y"] ?? "0"),
    width: Number.parseFloat(a["width"] ?? "0"),
    height: Number.parseFloat(a["height"] ?? "0"),
  });
  const automationId = a["AutomationId"] || undefined;
  const name = a["Name"] || undefined;
  const controlType = a["LocalizedControlType"] || node.tagName || undefined;
  const isOffscreen = a["IsOffscreen"] !== undefined ? a["IsOffscreen"] === "true" : undefined;
  const enabled = a["IsEnabled"] !== undefined ? a["IsEnabled"] === "true" : undefined;
  const focused =
    a["HasKeyboardFocus"] !== undefined ? a["HasKeyboardFocus"] === "true" : undefined;
  return {
    ...ifDefined(automationId, (v) => ({ id: v })),
    ...ifDefined(name, (v) => ({ text: v, accessibilityLabel: v })),
    ...ifDefined(controlType, (v) => ({ elementType: v })),
    bounds,
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    visible: isOffscreen !== undefined ? !isOffscreen : bounds.width > 0 && bounds.height > 0,
    ...ifDefined(focused, (v) => ({ focused: v })),
    ...whenObj(Object.keys(a).length > 0, { attributes: { ...a } }),
  };
}

function convertXmlNode(node: RawNode): Element {
  return convertTree(node, (value) => value.children, convertXmlNodeShallow);
}

/**
 * Parse Windows UI Automation output into Spana's unified `Element` tree.
 * Accepts JSON emitted by the PowerShell UIA walker or XML returned by WinAppDriver.
 */
export function parseWindowsUIATree(raw: string): Element {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { elementType: "Window", bounds: { ...EMPTY_BOUNDS }, visible: true, children: [] };
  }
  if (trimmed.startsWith("<")) {
    const roots = tokenizeXML(trimmed, "Root");
    const firstRoot = roots[0];
    if (!firstRoot) {
      return { elementType: "Window", bounds: { ...EMPTY_BOUNDS }, visible: true, children: [] };
    }
    return roots.length === 1
      ? convertXmlNode(firstRoot)
      : {
          elementType: "Desktop",
          bounds: { ...EMPTY_BOUNDS },
          visible: true,
          children: roots.map(convertXmlNode),
        };
  }
  const parsed: unknown = JSON.parse(trimmed);
  return convertUIANode(parsed);
}

function psSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Build the PowerShell script that walks the target Windows window via
 * `System.Windows.Automation` and emits a JSON hierarchy tree.
 */
export function buildWindowsUIADumpScript(target: {
  windowTitle?: string;
  maxDepth?: number;
}): string {
  const maxDepth = target.maxDepth ?? 12;
  const titleFilter = target.windowTitle ? psSingleQuote(target.windowTitle) : "''";
  return [
    `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes`,
    `$root = [System.Windows.Automation.AutomationElement]::RootElement`,
    `$title = ${titleFilter}`,
    `$target = $root`,
    `if ($title -ne '') {`,
    `  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)`,
    `  foreach ($w in $wins) { if ($w.Current.Name -like "*$title*") { $target = $w; break } }`,
    `}`,
    `function Walk-Uia($el, $depth) {`,
    `  if ($depth -gt ${maxDepth}) { return $null }`,
    `  $c = $el.Current`,
    `  $r = $c.BoundingRectangle`,
    `  $val = $null`,
    `  try { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); if ($vp) { $val = $vp.Current.Value } } catch {}`,
    `  $node = [ordered]@{`,
    `    AutomationId = $c.AutomationId`,
    `    Name = $c.Name`,
    `    ControlType = $c.ControlType.ProgrammaticName`,
    `    BoundingRectangle = @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height }`,
    `    IsEnabled = [bool]$c.IsEnabled`,
    `    IsOffscreen = [bool]$c.IsOffscreen`,
    `    HasKeyboardFocus = [bool]$c.HasKeyboardFocus`,
    `    ValuePattern = $val`,
    `  }`,
    `  if ($depth -lt ${maxDepth}) {`,
    `    $kids = @()`,
    `    $children = $el.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)`,
    `    foreach ($ch in $children) { $mapped = Walk-Uia $ch ($depth + 1); if ($mapped) { $kids += $mapped } }`,
    `    if ($kids.Count -gt 0) { $node.Children = $kids }`,
    `  }`,
    `  return $node`,
    `}`,
    `(Walk-Uia $target 0) | ConvertTo-Json -Depth ${maxDepth + 2} -Compress`,
  ].join("\n");
}
