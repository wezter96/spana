import { ifDefined, ifTruthy, whenObj } from "../core/compact.js";
import { Effect } from "effect";
import { type DomElementMatch, type DomWaitForMatchResult } from "../channels/dom-channel.js";
import { isRecord } from "../core/type-guards.js";
import type { Browser, FrameLocator, Locator, Page } from "playwright-core";
import { DriverError, formatError } from "../errors.js";
import type { BrowserName } from "../schemas/config.js";
import type { Selector } from "../schemas/selector.js";
import type { BrowserDialogInfo } from "./raw-driver.js";

import {
  ensureWarmBrowserDaemon,
  getBrowserLauncher,
  loadPlaywrightCore,
  resolvePlaywrightChromiumLaunch,
  type PlaywrightConfig,
} from "./playwright-launch.js";

function escapeCssAttributeValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function selectorToFrameCss(frameSel: Selector): string {
  if (typeof frameSel === "string") return frameSel;
  if (typeof frameSel === "object") {
    if ("css" in frameSel && frameSel.css) return frameSel.css;
    if ("testID" in frameSel && frameSel.testID) {
      return `[data-testid="${escapeCssAttributeValue(frameSel.testID)}"]`;
    }
    if ("accessibilityLabel" in frameSel && frameSel.accessibilityLabel) {
      const label = escapeCssAttributeValue(frameSel.accessibilityLabel);
      return `[aria-label="${label}"], iframe[title="${label}"]`;
    }
  }
  return "iframe";
}

type PlaywrightAriaRole = Parameters<Page["getByRole"]>[0];

const PLAYWRIGHT_ARIA_ROLES: ReadonlySet<string> = new Set<PlaywrightAriaRole>([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "meter",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
]);

function isPlaywrightAriaRole(role: string): role is PlaywrightAriaRole {
  return PLAYWRIGHT_ARIA_ROLES.has(role);
}

export function parseDialogType(type: string): BrowserDialogInfo["type"] {
  switch (type) {
    case "alert":
    case "beforeunload":
    case "confirm":
    case "prompt":
      return type;
    default:
      return "alert";
  }
}

export type PlaywrightInputFiles =
  | string
  | ReadonlyArray<string>
  | { name: string; mimeType: string; buffer: Buffer }
  | ReadonlyArray<{ name: string; mimeType: string; buffer: Buffer }>;

export function splitFrameSelector(
  selector: Selector,
): { frame: Selector; inner: Selector } | null {
  if (typeof selector !== "object" || !("frame" in selector) || !selector.frame) {
    return null;
  }
  const { frame, ...inner } = selector;
  return { frame, inner };
}

function frameHandleIndex(frameSel: Selector, count: number): number {
  if (typeof frameSel === "object" && !("point" in frameSel)) {
    if (frameSel.first) return 0;
    if (frameSel.last) return count - 1;
    if (typeof frameSel.nth === "number") {
      return frameSel.nth < 0 ? count + frameSel.nth : frameSel.nth;
    }
  }
  return 0;
}

function usesFrameSliceSelector(frameSel: Selector): boolean {
  return (
    typeof frameSel === "object" &&
    !("point" in frameSel) &&
    (frameSel.first === true || frameSel.last === true || typeof frameSel.nth === "number")
  );
}

async function waitForFrameMount(page: Page, frameSel: Selector): Promise<boolean> {
  const locator = page.locator(selectorToFrameCss(frameSel));
  let indexed = locator.first();
  if (typeof frameSel === "object" && !("point" in frameSel)) {
    if (frameSel.first === true) indexed = locator.first();
    else if (frameSel.last === true) indexed = locator.last();
    else if (typeof frameSel.nth === "number") indexed = locator.nth(frameSel.nth);
  }
  return indexed.waitFor({ state: "attached" }).then(
    () => true,
    () => false,
  );
}

export async function frameElementHandle(
  page: Page,
  frameSel: Selector,
  opts?: { waitForMount?: boolean },
) {
  if (opts?.waitForMount === true && !(await waitForFrameMount(page, frameSel))) return null;
  const handles = await page
    .locator(selectorToFrameCss(frameSel))
    .elementHandles()
    .catch(() => []);
  let candidates = handles;
  if (
    usesFrameSliceSelector(frameSel) &&
    typeof frameSel === "object" &&
    !("point" in frameSel) &&
    !("includeHidden" in frameSel && frameSel.includeHidden)
  ) {
    const visibility = await Promise.all(
      handles.map((handle) => handle.isVisible().catch(() => false)),
    );
    const visibleHandles = handles.filter((_handle, index) => visibility[index] === true);
    if (visibleHandles.length > 0) candidates = visibleHandles;
  }
  const index = frameHandleIndex(frameSel, candidates.length);
  const selected = index >= 0 && index < candidates.length ? candidates[index] : undefined;
  await Promise.all(
    handles
      .filter((handle) => handle !== selected)
      .map((handle) => handle.dispose().catch(() => undefined)),
  );
  return selected ?? null;
}

export function isDomElementMatch(value: unknown): value is DomElementMatch {
  if (!isRecord(value)) return false;
  const rect = value["rect"];
  return (
    isRecord(rect) &&
    typeof rect["x"] === "number" &&
    typeof rect["y"] === "number" &&
    typeof rect["width"] === "number" &&
    typeof rect["height"] === "number" &&
    typeof value["visible"] === "boolean" &&
    typeof value["enabled"] === "boolean"
  );
}

export function parseDomElementMatches(
  value: DomElementMatch[] | object | string | boolean | null | undefined,
): DomElementMatch[] {
  if (!Array.isArray(value)) return [];
  const items: readonly unknown[] = value;
  return items.filter(isDomElementMatch);
}

export function isDomWaitForMatchResult(value: unknown): value is DomWaitForMatchResult {
  return isRecord(value) && typeof value["matched"] === "boolean";
}

export type PlaywrightLocatorScope = Page | Locator | FrameLocator;
export type NonPointObjectSelector = Exclude<Selector, string | { point: unknown }>;

const ELEMENT_TYPE_CSS_MAP = new Map<string, string>([
  [
    "textField",
    'input:not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), textarea',
  ],
  ["secureTextField", 'input[type="password"]'],
  ["button", 'button, input[type="button"], input[type="submit"], [role="button"]'],
  ["switch", 'input[type="checkbox"], [role="switch"]'],
  ["link", 'a[href], [role="link"]'],
  ["text", "p, span, label, h1, h2, h3, h4, h5, h6"],
]);

function resolveRoleLocator(
  scope: PlaywrightLocatorScope,
  selector: Extract<NonPointObjectSelector, { role: string }>,
): Locator {
  if (!isPlaywrightAriaRole(selector.role)) {
    return scope.locator(`[role="${escapeCssAttributeValue(selector.role)}"]`);
  }
  return scope.getByRole(selector.role, {
    ...ifDefined(selector.name, (v) => ({ name: v })),
    ...ifDefined(selector.exact, (v) => ({ exact: v })),
    ...ifDefined(selector.level, (v) => ({ level: v })),
    ...ifDefined(selector.pressed, (v) => ({ pressed: v })),
    ...ifDefined(selector.checked, (v) => ({ checked: v })),
    ...ifDefined(selector.selected, (v) => ({ selected: v })),
    ...ifDefined(selector.expanded, (v) => ({ expanded: v })),
    ...ifDefined(selector.disabled, (v) => ({ disabled: v })),
    ...ifDefined(selector.includeHidden, (v) => ({ includeHidden: v })),
  });
}

function resolveFormTextLocator(
  scope: PlaywrightLocatorScope,
  selector: NonPointObjectSelector,
): Locator | undefined {
  const exactOpts =
    "exact" in selector && selector.exact !== undefined ? { exact: selector.exact } : undefined;
  if ("label" in selector) return scope.getByLabel(selector.label, exactOpts);
  if ("placeholder" in selector) return scope.getByPlaceholder(selector.placeholder, exactOpts);
  if ("altText" in selector) return scope.getByAltText(selector.altText, exactOpts);
  if ("title" in selector) return scope.getByTitle(selector.title, exactOpts);
  return undefined;
}

function resolveSimpleAttributeLocator(
  scope: PlaywrightLocatorScope,
  selector: NonPointObjectSelector,
): Locator | undefined {
  const formLocator = resolveFormTextLocator(scope, selector);
  if (formLocator) return formLocator;
  if ("testID" in selector) return scope.getByTestId(selector.testID);
  if ("accessibilityLabel" in selector) {
    return scope.getByLabel(selector.accessibilityLabel, { exact: true });
  }
  if ("type" in selector) {
    return scope.locator(ELEMENT_TYPE_CSS_MAP.get(selector.type) ?? "*");
  }
  return undefined;
}

function resolveBaseLocator(
  scope: PlaywrightLocatorScope,
  selector: NonPointObjectSelector,
): Locator {
  if ("anyOf" in selector) {
    const branches = selector.anyOf.map((branch) => resolvePlaywrightLocator(scope, branch));
    return branches.reduce((acc, next) => acc.or(next));
  }
  if ("allOf" in selector) {
    const branches = selector.allOf.map((branch) => resolvePlaywrightLocator(scope, branch));
    return branches.reduce((acc, next) => acc.and(next));
  }
  if ("css" in selector) return scope.locator(selector.css);
  if ("role" in selector) return resolveRoleLocator(scope, selector);
  const simple = resolveSimpleAttributeLocator(scope, selector);
  if (simple) return simple;
  return "text" in selector ? scope.getByText(selector.text, { exact: true }) : scope.locator("*");
}

function applyLocatorModifiers(
  scope: PlaywrightLocatorScope,
  initial: Locator,
  selector: NonPointObjectSelector,
): Locator {
  let locator = initial;
  if (selector.hasText !== undefined) locator = locator.filter({ hasText: selector.hasText });
  if (selector.hasNotText !== undefined) {
    locator = locator.filter({ hasNotText: selector.hasNotText });
  }
  if (selector.has !== undefined) {
    locator = locator.filter({ has: resolvePlaywrightLocator(scope, selector.has) });
  }
  if (selector.hasNot !== undefined) {
    locator = locator.filter({ hasNot: resolvePlaywrightLocator(scope, selector.hasNot) });
  }
  if (selector.first) return locator.first();
  if (selector.last) return locator.last();
  if (typeof selector.nth === "number") return locator.nth(selector.nth);
  return locator;
}

export function resolvePlaywrightLocator(
  root: PlaywrightLocatorScope,
  selector: Selector,
): Locator {
  if (typeof selector === "string") {
    return root.getByLabel(selector, { exact: true });
  }
  if ("point" in selector) {
    throw new DriverError({
      message:
        "uploadFile() does not support point selectors on the web platform. Use testID, css, role, text, or accessibilityLabel.",
    });
  }

  let scope: PlaywrightLocatorScope = root;
  if (selector.frame) {
    scope = scope.frameLocator(selectorToFrameCss(selector.frame));
  }
  if (selector.within) {
    scope = resolvePlaywrightLocator(scope, selector.within);
  }
  const base = resolveBaseLocator(scope, selector);
  return applyLocatorModifiers(scope, base, selector);
}

export function acquirePlaywrightBrowser(
  config: PlaywrightConfig,
  browserName: BrowserName,
): Effect.Effect<Browser, DriverError> {
  if (config.sharedBrowser) return Effect.succeed(config.sharedBrowser);
  if (config.wsEndpoint) {
    const wsEndpoint = config.wsEndpoint;
    return Effect.tryPromise({
      try: async () => (await getBrowserLauncher(browserName)).connect(wsEndpoint),
      catch: (e) =>
        new DriverError({
          message: `Failed to connect to remote Playwright server (${wsEndpoint}): ${formatError(e)}`,
        }),
    });
  }
  if (config.cdpEndpoint) {
    const cdpEndpoint = config.cdpEndpoint;
    return Effect.tryPromise({
      try: async () => (await loadPlaywrightCore()).chromium.connectOverCDP(cdpEndpoint),
      catch: (e) =>
        new DriverError({
          message: `Failed to connect to browser over CDP (${cdpEndpoint}): ${formatError(e)}`,
        }),
    });
  }
  if (config.warmBrowser && browserName === "chromium") {
    return Effect.tryPromise({
      try: async () => (await ensureWarmBrowserDaemon(config)).browser,
      catch: (e) =>
        new DriverError({
          message: `Failed to connect to warm Chromium daemon: ${formatError(e)}`,
        }),
    });
  }
  return Effect.tryPromise({
    try: async () =>
      (await getBrowserLauncher(browserName)).launch({
        headless: config.headless ?? true,
        ...resolvePlaywrightChromiumLaunch(config),
        ...ifTruthy(config.args, (args) => whenObj(args.length > 0, { args })),
      }),
    catch: (e) => new DriverError({ message: `Failed to launch browser: ${formatError(e)}` }),
  });
}
