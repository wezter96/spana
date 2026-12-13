import { ifDefined, ifTruthyItems, optionalItems, whenObj } from "../core/compact.js";
import type { TouchSequence } from "../drivers/raw-driver.js";
import { addStepTimingEffect, timedPhase } from "../core/step-timing.js";
import { Duration, Effect, Predicate, Result, Schema } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { Element } from "../schemas/element.js";
import type {
  ExtendedSelector,
  ObjectSelector,
  Platform,
  RelativeSelector,
  Selector,
  SelectorModifiers,
  TapMode,
} from "../schemas/selector.js";
import { isSystemUISelector } from "../schemas/selector.js";
import {
  buildDomActionabilityDiagScript,
  buildDomArmTapGuardBySelectorScript,
  buildDomFindElementScript,
  buildDomFocusScript,
  buildDomSelectEditableContentsScript,
  buildDomSelectOptionScript,
  type DomChannel,
  type DomWaitForMatchOptions,
  type SelectOptionInput,
} from "../channels/dom-channel.js";
import type { WaitTimeoutError } from "../errors.js";
import {
  DriverError,
  ElementNotFoundError,
  TextMismatchError,
  formatError as formatUnknownError,
} from "../errors.js";
import {
  filterViolations,
  formatViolationSummary,
  type AccessibilityViolation,
} from "../core/accessibility-audit.js";
import { splitGraphemes } from "../core/graphemes.js";
import { centerOf, findElements, formatSelector } from "./element-matcher.js";
import {
  waitForActionElement,
  waitForElement,
  waitForNotVisible,
  waitForResolvedElementResult,
  type WaitOptions,
} from "./auto-wait.js";
import { isNonRetryableDomError, resolveElementAcrossChannels } from "./channel-resolver.js";
import { domMatchToElement } from "../channels/dom-channel.js";
import {
  createHierarchyCache,
  type HierarchyCacheConfig,
  type HierarchyCache,
} from "./hierarchy-cache.js";

export type Direction = "up" | "down" | "left" | "right";

/** What `waitForURL` / `expect.toHaveURL` take: a substring or exact URL, a RegExp, or Playwright's `(url: URL) => boolean`. */
export type UrlExpectation = string | RegExp | ((url: URL) => boolean);

type HierarchyParser = (raw: string) => Element;

// The `_T` type parameter is reserved for typed-testID projects that want to
// thread a testID union through options. It's unused in the interface body
// but enabled at the type level so `ScrollUntilVisibleOptions<"foo"|"bar">`
// works when called from a typed app.
export interface ScrollUntilVisibleOptions<_T extends string = string> extends WaitOptions {
  /** Where the target is relative to the current viewport. Default: "down". */
  direction?: Direction;
  /** Max number of scroll gestures to attempt before failing. Default: 5. */
  maxScrolls?: number;
}

type KeyboardDismissStrategy = "auto" | "driver" | "back";

export interface DismissKeyboardOptions {
  /** Default: "auto" (driver hideKeyboard, then Android back fallback). */
  strategy?: KeyboardDismissStrategy;
}

export interface BackUntilVisibleOptions<_T extends string = string> extends WaitOptions {
  /** Max number of back actions to attempt before failing. Default: 3. */
  maxBacks?: number;
}

const DEFAULT_SCROLL_SEARCH_DIRECTION: Direction = "down";

let cachedAxeSource: string | null = null;
export async function loadCachedAxeSource(): Promise<string> {
  if (cachedAxeSource !== null) return cachedAxeSource;
  const { readFileSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  let axePath: string;
  try {
    axePath = require.resolve("axe-core/axe.min.js");
  } catch {
    try {
      axePath = require.resolve("axe-core/axe.js");
    } catch (cause) {
      throw new Error(
        'Accessibility audits (toPassAccessibilityAudit / auditAccessibility) require the optional "axe-core" add-on. Install it with: npm install axe-core',
        { cause },
      );
    }
  }
  cachedAxeSource = readFileSync(axePath, "utf-8");
  return cachedAxeSource;
}

function toAccessibilitySeverity(
  impact: string | null | undefined,
): AccessibilityViolation["severity"] {
  switch (impact) {
    case "critical":
    case "serious":
    case "moderate":
    case "minor":
      return impact;
    default:
      return "minor";
  }
}

function toPlatform(value: string): Platform {
  switch (value) {
    case "android":
    case "ios":
    case "harmonyos":
    case "web":
    case "electron":
    case "electrobun":
      return value;
    default:
      return "web";
  }
}

function hasEvaluateFast(
  channel: DomChannel,
): channel is DomChannel & { evaluateFast: <U>(script: string) => Promise<U> } {
  return "evaluateFast" in channel && typeof channel.evaluateFast === "function";
}

function withIncludeHiddenObjectSelector(selector: ObjectSelector): ObjectSelector {
  if ("point" in selector) return selector;
  const modifiers: SelectorModifiers = {
    ...ifDefined(selector.within, (v) => ({ within: withIncludeHiddenSelector(v) })),
    ...ifDefined(selector.frame, (v) => ({ frame: withIncludeHiddenSelector(v) })),
    ...ifDefined(selector.has, (v) => ({ has: withIncludeHiddenSelector(v) })),
    ...ifDefined(selector.hasNot, (v) => ({ hasNot: withIncludeHiddenSelector(v) })),
  };
  if ("anyOf" in selector) {
    return Object.assign(
      {},
      selector,
      modifiers,
      { anyOf: selector.anyOf.map((s) => withIncludeHiddenSelector(s)) },
      { includeHidden: true },
    );
  }
  if ("allOf" in selector) {
    return Object.assign(
      {},
      selector,
      modifiers,
      { allOf: selector.allOf.map((s) => withIncludeHiddenSelector(s)) },
      { includeHidden: true },
    );
  }
  // Always set top-level includeHidden so slicing/query paths skip hidden pruning
  return Object.assign({}, selector, modifiers, { includeHidden: true });
}

/** Recursively mark object/role/composite selectors with `includeHidden: true` when requested. */
function withIncludeHiddenSelector(selector: Selector): Selector;
function withIncludeHiddenSelector(selector: ExtendedSelector): ExtendedSelector;
function withIncludeHiddenSelector(selector: ExtendedSelector): ExtendedSelector {
  if (typeof selector === "string") return selector;
  if (isRelativeSelectorLike(selector)) {
    return Object.assign(
      {},
      selector,
      {
        selector: withIncludeHiddenSelector(selector.selector),
        ...ifDefined(selector.below, (v) => ({ below: withIncludeHiddenSelector(v) })),
        ...ifDefined(selector.above, (v) => ({ above: withIncludeHiddenSelector(v) })),
        ...ifDefined(selector.leftOf, (v) => ({ leftOf: withIncludeHiddenSelector(v) })),
        ...ifDefined(selector.rightOf, (v) => ({ rightOf: withIncludeHiddenSelector(v) })),
        ...ifDefined(selector.childOf, (v) => ({ childOf: withIncludeHiddenSelector(v) })),
      },
      { includeHidden: true },
    );
  }
  return withIncludeHiddenObjectSelector(selector);
}
let warnedObscuraAxe = false;
/** Reset the one-time obscura axe warning flag (for tests). */
export function resetObscuraAxeWarningForTest(): void {
  warnedObscuraAxe = false;
}

const DEFAULT_MAX_SCROLLS = 5;
const DEFAULT_DISMISS_KEYBOARD_STRATEGY: KeyboardDismissStrategy = "auto";
const DEFAULT_MAX_BACKS = 3;

function computeSwipeCoords(
  direction: Direction,
  screenW: number,
  screenH: number,
  offsetFraction: number,
): { startX: number; startY: number; endX: number; endY: number } {
  const cx = screenW / 2;
  const cy = screenH / 2;
  const offset = Math.min(screenW, screenH) * offsetFraction;

  return {
    up: { startX: cx, startY: cy + offset, endX: cx, endY: cy - offset },
    down: { startX: cx, startY: cy - offset, endX: cx, endY: cy + offset },
    left: { startX: cx + offset, startY: cy, endX: cx - offset, endY: cy },
    right: { startX: cx - offset, startY: cy, endX: cx + offset, endY: cy },
  }[direction];
}

type PollMatchResult = { matched: boolean; actual?: string };

export interface CoordinatorConfig {
  parse: HierarchyParser;
  defaults?: WaitOptions;
  screenWidth?: number;
  screenHeight?: number;
  /** Pause after each action (tap, scroll) to let the UI settle. */
  waitForIdleTimeout?: number;
  /** Delay between each character when typing. */
  typingDelay?: number;
  /** Hierarchy cache TTL in ms. Default: 100. Set to 0 to disable caching. */
  hierarchyCacheTtl?: number;
  /** Default output directory for screenshot diffs. */
  outputDir?: string;
  /** Default tap mode ("native" real touch, or "dom" fast synthetic click). */
  tapMode?: TapMode;
  /** Platform hint for DOM-to-screen coordinate conversion. */
  platform?: Platform;
  /** Effective web engine when known (e.g. `"obscura"`), used for non-rendering fidelity warnings. */
  webEngine?: "playwright" | "cdp" | "lightpanda" | "obscura";
}

function isRelativeSelectorLike(selector: ExtendedSelector): selector is RelativeSelector {
  if (typeof selector !== "object" || selector === null) return false;
  return (
    "selector" in selector ||
    "below" in selector ||
    "above" in selector ||
    "leftOf" in selector ||
    "rightOf" in selector ||
    "childOf" in selector
  );
}

export function createCoordinator<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  config: CoordinatorConfig,
) {
  const { parse, defaults } = config;

  const cacheConfig: HierarchyCacheConfig = {
    hierarchyCacheTtl: config.hierarchyCacheTtl,
  };
  const cache: HierarchyCache = createHierarchyCache(cacheConfig);

  const idleWait = (): Effect.Effect<void> => {
    const ms = config.waitForIdleTimeout;
    return ms && ms > 0 ? Effect.sleep(Duration.millis(ms)) : Effect.void;
  };

  /** Invalidate cache after any mutation action (and apply explicit waitForIdleTimeout if configured) */
  const afterMutation = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      cache.invalidate();
      yield* idleWait();
    });

  // Clamp Y to avoid iOS system gesture zones (home indicator, notification center).
  // Uses screen dimensions from coordinator config (fetched once at init).
  const screenH = config.screenHeight ?? 1920;
  const safeMinY = screenH * 0.15;
  const safeMaxY = screenH * 0.85;
  const clampY = (y: number): number => Math.max(safeMinY, Math.min(safeMaxY, y));

  const swipeEffect = (
    direction: Direction,
    opts?: { duration?: number },
  ): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      const w = config.screenWidth ?? 1080;
      const h = config.screenHeight ?? 1920;
      const coords = computeSwipeCoords(direction, w, h, 0.2);
      yield* driver.swipe(
        coords.startX,
        clampY(coords.startY),
        coords.endX,
        clampY(coords.endY),
        opts?.duration ?? 300,
      );
      yield* afterMutation();
    });

  const scrollEffect = (direction: Direction): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      const w = config.screenWidth ?? 1080;
      const h = config.screenHeight ?? 1920;
      const coords = computeSwipeCoords(direction, w, h, 0.3);
      if (config.platform === "web" && driver.mouseWheel) {
        yield* driver.mouseWheel(
          w / 2,
          h / 2,
          coords.startX - coords.endX,
          coords.startY - coords.endY,
        );
      } else {
        yield* driver.swipe(
          coords.startX,
          clampY(coords.startY),
          coords.endX,
          clampY(coords.endY),
          500,
        );
      }
      // On mobile, settle scroll momentum reactively when a DOM channel is live,
      // otherwise use a compact 100ms settle instead of a long fixed sleep; web scroll is immediate.
      if (config.platform !== "web") {
        if (driver.domChannel?.isConnected() && driver.domChannel.waitForIdle) {
          yield* Effect.tryPromise({
            try: () =>
              driver.domChannel?.waitForIdle?.({ timeout: 150, quietPeriodMs: 30 }) ??
              Promise.resolve(),
            catch: () => undefined,
          }).pipe(
            Effect.tapError((error) =>
              Effect.logDebug(`coordinator ignored error: ${String(error)}`),
            ),
            Effect.ignore,
          );
        } else {
          yield* Effect.sleep(Duration.millis(100));
        }
      }
      yield* afterMutation();
    });

  const probeVisible = (
    selector: ExtendedSelector,
    opts?: WaitOptions & { probeTimeout?: number },
  ): Effect.Effect<boolean, DriverError> =>
    Effect.gen(function* () {
      cache.invalidate();
      const domChannel = driver.domChannel;
      if (
        !isSystemUISelector(selector) &&
        !isRelativeSelectorLike(selector) &&
        domChannel?.isConnected()
      ) {
        const matches = yield* Effect.tryPromise({
          try: () => domChannel.query(selector),
          catch: (err) =>
            isNonRetryableDomError(err)
              ? new DriverError({ message: Predicate.isError(err) ? err.message : String(err) })
              : null,
        }).pipe(
          Effect.catchIf(
            (err): err is null => !Schema.is(DriverError)(err),
            () => Effect.succeed(null),
          ),
        );
        if (matches) {
          return matches.some((m) => m.visible);
        }
      }
      const probeTimeout = opts?.probeTimeout ?? 1;
      const result = yield* Effect.result(
        waitForElement(
          driver,
          selector,
          parse,
          { ...defaults, ...opts, timeout: probeTimeout, diagnoseOnTimeout: false },
          cache,
        ),
      );

      if (Result.isSuccess(result)) {
        return true;
      }

      if (
        Predicate.isTagged(result.failure, "ElementNotFoundError") ||
        Predicate.isTagged(result.failure, "WaitTimeoutError")
      ) {
        return false;
      }

      return yield* result.failure;
    });

  /** Bounds of every visible match of `selector` (one for a relative selector). */
  const resolveAllBounds = (
    selector: ExtendedSelector,
  ): Effect.Effect<Element["bounds"][], DriverError> =>
    Effect.gen(function* () {
      cache.invalidate();
      const domChannel = driver.domChannel;
      if (isRelativeSelectorLike(selector)) {
        const found = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
          forAction: false,
          platform: config.platform,
        });
        return found?.element?.bounds ? [found.element.bounds] : [];
      }
      if (!isSystemUISelector(selector) && domChannel?.isConnected()) {
        const matches = yield* Effect.tryPromise({
          try: () => domChannel.query(selector),
          catch: (err) =>
            isNonRetryableDomError(err)
              ? new DriverError({ message: Predicate.isError(err) ? err.message : String(err) })
              : null,
        }).pipe(
          Effect.catchIf(
            (err): err is null => !Schema.is(DriverError)(err),
            () => Effect.succeed(null),
          ),
        );
        if (matches) {
          return matches.filter((m) => m.visible).map((m) => domMatchToElement(m).bounds);
        }
      }
      const root = parse(yield* driver.dumpHierarchy);
      return findElements(root, selector)
        .filter((el) => el.visible !== false)
        .map((el) => el.bounds);
    });

  const gestureDirectionForSearch = (direction: Direction): Direction => {
    const directionMap: Record<Direction, Direction> = {
      up: "down",
      down: "up",
      left: "right",
      right: "left",
    };

    return directionMap[direction];
  };

  const normalizeWhitespace = (s: string): string => s.replaceAll(/[\s\u00a0\u202f]+/g, " ").trim();

  const collectContainerText = (el: Element): string => {
    if (el.text) return el.text;
    const parts: string[] = [];
    const stack: Element[] = [...optionalItems(el.children)].toReversed();
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (node.visible === false) continue;
      if (node.text) parts.push(node.text);
      if (node.children) {
        for (let i = node.children.length - 1; i >= 0; i--) {
          stack.push(node.children[i]);
        }
      }
    }
    return parts.join(" ").trim();
  };

  const pollUntilMatch = (
    selector: ExtendedSelector,
    opts: WaitOptions | undefined,
    check: (el: Element) => PollMatchResult,
    formatError: (
      actual: string | undefined,
      timeout: number,
    ) => {
      message: string;
      expected: string;
    },
    domMatchSpec?: Omit<DomWaitForMatchOptions, "timeoutMs">,
    negate: boolean = false,
  ): Effect.Effect<
    void,
    ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
  > =>
    Effect.gen(function* () {
      const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
      const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 200;
      const start = Date.now();
      const deadline = start + timeout;
      let lastActual: string | undefined;
      let lastReactiveError: string | undefined;

      // Single-round-trip MutationObserver assertion wait on web/DOM channels (0 runner polling).
      // Never treat an early `{ matched: false }` (e.g. empty/undefined actual or document swap)
      // as final before `deadline` expires (2.13, 2.30).
      const domChannel = driver.domChannel;
      if (
        domMatchSpec &&
        (config.platform === "web" || !config.platform) &&
        !isSystemUISelector(selector) &&
        !isRelativeSelectorLike(selector) &&
        domChannel?.isConnected() &&
        domChannel.waitForMatch
      ) {
        let sawReactiveResult = false;
        let attemptIdx = 0;
        while (attemptIdx === 0 || Date.now() < deadline) {
          attemptIdx += 1;
          const remaining = Math.max(10, deadline - Date.now());
          const reactive = yield* Effect.tryPromise({
            try: () =>
              domChannel.waitForMatch!(selector, {
                ...domMatchSpec,
                ...whenObj(negate, { negate: true }),
                timeoutMs: remaining,
              }),
            catch: (err) => {
              const msg = Predicate.isError(err) ? err.message : String(err);
              lastReactiveError = msg;
              if (isNonRetryableDomError(err) || /context closed/i.test(msg)) {
                return new DriverError({ message: msg });
              }
              return null;
            },
          }).pipe(
            Effect.catchIf(
              (err): err is null => !Schema.is(DriverError)(err),
              () => Effect.succeed(null),
            ),
          );

          if (reactive) {
            sawReactiveResult = true;
            if (reactive.matched) return undefined;
            if (reactive.actual !== undefined) {
              lastActual = reactive.actual;
            }
            const earlyEmptyOrTransient =
              Date.now() < deadline - 30 &&
              (reactive.actual === undefined ||
                reactive.actual === "" ||
                Date.now() - start < Math.min(timeout, 250));
            if (Date.now() >= deadline || !earlyEmptyOrTransient) {
              if (Date.now() >= deadline) break;
            }
            yield* Effect.sleep(Duration.millis(Math.min(60, Math.max(10, deadline - Date.now()))));
            continue;
          }

          if (lastReactiveError && /Iframe matching .* not found/i.test(lastReactiveError)) {
            const err = formatError(lastActual, timeout);
            return yield* new TextMismatchError({
              message: `${err.message} (${lastReactiveError})`,
              expected: err.expected,
              actual: lastActual,
              selector,
            });
          }
          if (Date.now() >= deadline) break;
          yield* Effect.sleep(Duration.millis(Math.min(60, Math.max(10, deadline - Date.now()))));
        }

        if (sawReactiveResult || Date.now() >= deadline) {
          const err = formatError(lastActual, timeout);
          const detail =
            lastActual === undefined && lastReactiveError ? ` (${lastReactiveError})` : "";
          return yield* new TextMismatchError({
            message: `${err.message}${detail}`,
            expected: err.expected,
            actual: lastActual,
            selector,
          });
        }
      }

      const allowHiddenDom =
        domMatchSpec?.kind === "text" ||
        domMatchSpec?.kind === "containsText" ||
        domMatchSpec?.kind === "matchesText" ||
        domMatchSpec?.kind === "value" ||
        domMatchSpec?.kind === "attribute" ||
        domMatchSpec?.kind === "attached";

      while (Date.now() - start < timeout) {
        if (cache) cache.invalidate();
        let element: Element | undefined;
        if (
          allowHiddenDom &&
          !isSystemUISelector(selector) &&
          !isRelativeSelectorLike(selector) &&
          domChannel?.isConnected()
        ) {
          const domMatches = yield* Effect.tryPromise({
            try: () => domChannel.query(selector),
            catch: (err) =>
              isNonRetryableDomError(err)
                ? new DriverError({ message: Predicate.isError(err) ? err.message : String(err) })
                : null,
          }).pipe(
            Effect.catchIf(
              (err): err is null => !Schema.is(DriverError)(err),
              () => Effect.succeed(null),
            ),
          );
          if (domMatches && domMatches.length > 0) {
            const match = domMatches[domMatches.length - 1];
            if (!match) return null;
            element = domMatchToElement(match);
          }
        }
        if (!element) {
          const resolved = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
            forAction: false,
            platform: config.platform,
          });
          element = resolved?.element;
        }
        if (element) {
          const result = check(element);
          if (negate ? !result.matched : result.matched) return undefined;
          lastActual = result.actual;
        }
        yield* Effect.sleep(Duration.millis(pollInterval));
      }

      const err = formatError(lastActual, timeout);
      return yield* new TextMismatchError({
        message: err.message,
        expected: err.expected,
        actual: lastActual,
        selector,
      });
    });

  const dismissKeyboardWithDriver = (): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      yield* driver.hideKeyboard;
      yield* afterMutation();
    });

  const dismissKeyboardWithBack = (): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      yield* driver.back;
      yield* afterMutation();
    });

  const scaleGesture = (
    methodName: "pinch" | "zoom",
    selector: ExtendedSelector,
    opts?: { scale?: number; duration?: number } & WaitOptions,
  ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
    Effect.gen(function* () {
      const element = yield* waitForActionElement(
        driver,
        selector,
        parse,
        { ...defaults, ...opts },
        cache,
      );
      const { x, y } = centerOf(element);
      const scale = opts?.scale ?? 0.5;
      const duration = opts?.duration ?? 1500;
      const fn = methodName === "pinch" ? driver.pinch : driver.zoom;
      if (!fn) {
        return yield* new DriverError({
          message: `${methodName}() is only supported on mobile platforms (Android/iOS)`,
        });
      }
      yield* fn.call(driver, x, y, scale, duration);
      yield* afterMutation();
      return undefined;
    });

  const assertEnabledState = (
    selector: ExtendedSelector,
    expectedEnabled: boolean,
    opts?: WaitOptions,
  ): Effect.Effect<
    void,
    ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
  > =>
    pollUntilMatch(
      selector,
      opts,
      (el) => {
        const isEnabled = el.enabled !== false;
        return {
          matched: isEnabled,
          actual: isEnabled ? "enabled" : "disabled",
        };
      },
      (actual, timeout) => {
        const state = expectedEnabled ? "enabled" : "disabled";
        const got = actual ?? (expectedEnabled ? "disabled" : "enabled");
        return {
          message: `Expected element to be ${state} but it is ${got} after ${timeout}ms — selector: ${formatSelector(selector)}`,
          expected: state,
        };
      },
      { kind: "enabled" },
      !expectedEnabled,
    );

  const createAssertions = () => {
    let hasInjectedAxe = false;
    /**
     * Runs axe-core on the page and returns its violations. Only violations are collected
     * (`resultTypes`) and only the fields spana reads cross CDP: the full result lists every
     * passing node's HTML and cost ~80 ms per audit on a 1,000-element page to serialize.
     */
    const auditWithAxe = (options: {
      rules?: string[];
      disableRules?: string[];
      tags?: string[];
      targetSelector?: string;
      includeSelectors?: string[];
      excludeSelectors?: string[];
    }): Effect.Effect<AccessibilityViolation[], DriverError> =>
      Effect.gen(function* () {
        if (config.webEngine === "obscura" && !warnedObscuraAxe) {
          warnedObscuraAxe = true;
          console.warn(
            '[spana] axe-core on engine "obscura" only verifies DOM/ARIA rules — layout-dependent checks (color-contrast, target-size, computed visibility) cannot be trusted without a rendering engine. Run accessibility audits on Chromium for full coverage.',
          );
        }
        const axeContext: Record<string, string[][]> = {};
        const includes = [
          ...ifTruthyItems(options.targetSelector, (t) => [t]),
          ...optionalItems(options.includeSelectors),
        ];
        if (includes.length > 0) {
          axeContext["include"] = includes.map((s) => [s]);
        }
        if (options.excludeSelectors && options.excludeSelectors.length > 0) {
          axeContext["exclude"] = options.excludeSelectors.map((s) => [s]);
        }
        const serializedContext =
          Object.keys(axeContext).length > 0 ? JSON.stringify(axeContext) : "document";

        const axeOptions: Record<string, unknown> = { resultTypes: ["violations"] };
        const rulesConfig: Record<string, { enabled: boolean }> = {};
        for (const r of options.rules ?? []) rulesConfig[r] = { enabled: true };
        for (const r of options.disableRules ?? []) rulesConfig[r] = { enabled: false };
        if (Object.keys(rulesConfig).length > 0) {
          axeOptions["rules"] = rulesConfig;
        }
        if (options.tags && options.tags.length > 0) {
          axeOptions["runOnly"] = { type: "tag", values: options.tags };
        }

        type AxeResult = {
          violations: Array<{
            id: string;
            impact: string | null;
            description: string;
            helpUrl: string;
            tags: string[];
            nodes: Array<{ target: string[]; html: string; failureSummary: string }>;
          }>;
        };

        // spana's own read-only script: on a DOM channel it skips `driver.evaluate`'s run-once
        // probe, whose per-call token made the ~640 KB source differ on every call and so missed
        // V8's compilation cache (a full re-parse of axe-core, ~45 ms, on every new document).
        const evaluateAxe = <A>(script: string): Effect.Effect<A, DriverError> => {
          const channel = driver.domChannel;
          return channel?.isConnected()
            ? Effect.tryPromise({
                try: () => channel.evaluate<A>(script),
                catch: (e) =>
                  new DriverError({
                    message: `Accessibility audit failed: ${formatUnknownError(e)}`,
                  }),
              })
            : driver.evaluate<A>(script);
        };
        // Fast path: check whether `window.axe` is already loaded in the current document before
        // transmitting ~640 KB of axe-core source over CDP.
        const runExpr = `axe.run(${serializedContext}, ${JSON.stringify(axeOptions)}).then(function (r) { return { violations: r.violations.map(function (v) { return { id: v.id, impact: v.impact, description: v.description, helpUrl: v.helpUrl, tags: v.tags, nodes: v.nodes.map(function (n) { return { target: n.target, html: n.html, failureSummary: n.failureSummary }; }) }; }) }; })`;
        let rawResult: AxeResult | { __spanaNeedAxe: true };
        if (hasInjectedAxe) {
          const fastScript = `(function() { if (typeof axe === "undefined") return { __spanaNeedAxe: true }; return ${runExpr}; })()`;
          rawResult = yield* evaluateAxe<AxeResult | { __spanaNeedAxe: true }>(fastScript);
        } else {
          rawResult = { __spanaNeedAxe: true };
        }
        if (rawResult && typeof rawResult === "object" && "__spanaNeedAxe" in rawResult) {
          const axeSource = yield* Effect.tryPromise({
            try: () => loadCachedAxeSource(),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          const injectAndRunScript = `(function() { if (typeof axe === "undefined") { ${axeSource} } return ${runExpr}; })()`;
          rawResult = yield* evaluateAxe<AxeResult>(injectAndRunScript);
          hasInjectedAxe = true;
        }
        const axeResult = rawResult;
        return (axeResult?.violations ?? []).map((v) => ({
          ruleId: v.id,
          severity: toAccessibilitySeverity(v.impact),
          description: v.description,
          helpUrl: v.helpUrl,
          wcagCriteria: v.tags.filter((t) => t.startsWith("wcag")),
          elements: v.nodes.map((n) => ({
            selector: n.target.join(", "),
            html: n.html,
            failureSummary: n.failureSummary,
          })),
        }));
      });

    return {
      assertVisible: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
      ): Effect.Effect<Element, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        waitForElement(
          driver,
          selector,
          parse,
          { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
          cache,
        ),

      assertHidden: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
      ): Effect.Effect<void, WaitTimeoutError | DriverError> =>
        waitForNotVisible(
          driver,
          selector,
          parse,
          { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
          cache,
        ),

      assertText: (
        selector: ExtendedSelector,
        expected: string | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > => {
        if (Predicate.isRegExp(expected)) {
          return pollUntilMatch(
            selector,
            opts,
            (el) => {
              const actual = normalizeWhitespace(el.textContent ?? el.text ?? "");
              return { matched: expected.test(actual), actual };
            },
            (actual, timeout) => ({
              message: negate
                ? `Expected text NOT to match ${expected} but got "${actual ?? "(no text)"}" after ${timeout}ms`
                : `Expected text to match ${expected} but got "${actual ?? "(no text)"}" after ${timeout}ms`,
              expected: negate ? `not ${String(expected)}` : String(expected),
            }),
            { kind: "matchesText", patternSource: expected.source, patternFlags: expected.flags },
            negate,
          );
        }
        const normalizedExpected = normalizeWhitespace(expected);
        return pollUntilMatch(
          selector,
          opts,
          (el) => {
            const raw = el.textContent ?? el.text;
            const actual = raw !== undefined ? normalizeWhitespace(raw) : undefined;
            return { matched: actual === normalizedExpected, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected text NOT to be "${expected}" after ${timeout}ms`
              : `Expected text "${expected}" but got "${actual ?? "(no text)"}" after ${timeout}ms`,
            expected: negate ? `not ${expected}` : expected,
          }),
          { kind: "text", expected },
          negate,
        );
      },

      assertContainsText: (
        selector: ExtendedSelector,
        expected: string,
        opts?: WaitOptions & { ignoreCase?: boolean },
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > => {
        const ignoreCase = Boolean(opts?.ignoreCase);
        const normalizedExpected = ignoreCase
          ? normalizeWhitespace(expected).toLowerCase()
          : normalizeWhitespace(expected);
        return pollUntilMatch(
          selector,
          opts,
          (el) => {
            const raw = el.textContent ?? el.text ?? "";
            const actual = normalizeWhitespace(raw);
            const matched = ignoreCase
              ? actual.toLowerCase().includes(normalizedExpected)
              : actual.includes(normalizedExpected);
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected text NOT to contain "${expected}" but got "${actual ?? "(no text)"}" after ${timeout}ms`
              : `Expected text to contain "${expected}" but got "${actual ?? "(no text)"}" after ${timeout}ms`,
            expected: negate ? `not containing ${expected}` : expected,
          }),
          { kind: "containsText", expected, ...whenObj(ignoreCase, { ignoreCase: true }) },
          negate,
        );
      },

      assertEnabled: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > => assertEnabledState(selector, true, opts),

      assertDisabled: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > => assertEnabledState(selector, false, opts),

      getText: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
      ): Effect.Effect<string, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        Effect.gen(function* () {
          const element = yield* waitForElement(
            driver,
            selector,
            parse,
            { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
            cache,
          );
          return collectContainerText(element);
        }),

      count: (
        selector: ExtendedSelector,
        opts?: WaitOptions & { visible?: boolean; includeHidden?: boolean },
      ): Effect.Effect<number, DriverError> =>
        Effect.gen(function* () {
          cache.invalidate();
          const includeHidden = opts?.includeHidden;
          const visibleOnly = includeHidden === false || Boolean(opts?.visible);
          const effectiveSelector =
            includeHidden === true ? withIncludeHiddenSelector(selector) : selector;
          const domChannel = driver.domChannel;
          if (
            !isSystemUISelector(effectiveSelector) &&
            !isRelativeSelectorLike(effectiveSelector) &&
            domChannel?.isConnected()
          ) {
            const matches = yield* Effect.tryPromise({
              try: () => domChannel.query(effectiveSelector),
              catch: (err) =>
                isNonRetryableDomError(err)
                  ? new DriverError({ message: Predicate.isError(err) ? err.message : String(err) })
                  : null,
            }).pipe(
              Effect.catchIf(
                (err): err is null => !Schema.is(DriverError)(err),
                () => Effect.succeed(null),
              ),
            );
            if (matches) {
              return visibleOnly ? matches.filter((m) => m.visible).length : matches.length;
            }
          }
          const raw = yield* driver.dumpHierarchy;
          const root = parse(raw);
          if (isRelativeSelectorLike(effectiveSelector)) {
            const resolved = yield* resolveElementAcrossChannels(
              driver,
              effectiveSelector,
              parse,
              cache,
              {
                forAction: false,
                platform: opts?.platform ?? config.platform,
              },
            );
            return resolved ? 1 : 0;
          }
          const matched = findElements(root, effectiveSelector);
          return visibleOnly ? matched.filter((el) => el.visible !== false).length : matched.length;
        }),

      isElementEnabled: (
        selector: ExtendedSelector,
        opts?: WaitOptions & { includeHidden?: boolean },
      ): Effect.Effect<boolean, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        Effect.gen(function* () {
          if (
            opts?.includeHidden &&
            !isSystemUISelector(selector) &&
            !isRelativeSelectorLike(selector) &&
            driver.domChannel?.isConnected()
          ) {
            const timeout = opts.timeout ?? defaults?.timeout ?? 5000;
            const pollInterval = opts.pollInterval ?? defaults?.pollInterval ?? 100;
            const effectiveSelector = withIncludeHiddenSelector(selector);
            const domCh = driver.domChannel;
            if (domCh.waitForSelector) {
              const reactiveMatches = yield* Effect.tryPromise({
                try: () =>
                  domCh.waitForSelector!(effectiveSelector, {
                    timeoutMs: timeout,
                    forAction: false,
                    includeHidden: true,
                    stableFrames: 0,
                  }),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );
              if (reactiveMatches && reactiveMatches.length > 0) {
                return reactiveMatches[reactiveMatches.length - 1]?.enabled ?? false;
              }
              if (Array.isArray(reactiveMatches)) {
                return yield* new ElementNotFoundError({
                  message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
                  selector,
                  timeoutMs: timeout,
                });
              }
            }
            const start = Date.now();
            while (true) {
              const matches = yield* Effect.tryPromise({
                try: () => domCh.query(effectiveSelector),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );
              if (matches && matches.length > 0) {
                const target = matches[matches.length - 1];
                if (!target) return false;
                return target.enabled;
              }
              if (Date.now() - start >= timeout) {
                return yield* new ElementNotFoundError({
                  message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
                  selector,
                  timeoutMs: timeout,
                });
              }
              yield* Effect.sleep(Duration.millis(Math.min(pollInterval, 100)));
            }
          }
          const element = yield* waitForElement(
            driver,
            selector,
            parse,
            { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
            cache,
          );
          return element.enabled !== false;
        }),

      isChecked: (
        selector: ExtendedSelector,
        opts?: WaitOptions & { includeHidden?: boolean },
      ): Effect.Effect<boolean, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        Effect.gen(function* () {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
          const domChannel = driver.domChannel;
          if (
            !isSystemUISelector(selector) &&
            !isRelativeSelectorLike(selector) &&
            domChannel?.isConnected()
          ) {
            const effectiveSelector = opts?.includeHidden
              ? withIncludeHiddenSelector(selector)
              : selector;
            const includeHiddenInWait = opts?.includeHidden !== false;
            if (domChannel.waitForSelector) {
              const reactiveMatches = yield* Effect.tryPromise({
                try: () =>
                  domChannel.waitForSelector!(effectiveSelector, {
                    timeoutMs: timeout,
                    forAction: false,
                    includeHidden: includeHiddenInWait,
                    stableFrames: 0,
                  }),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );
              if (reactiveMatches && reactiveMatches.length > 0) {
                const visibleMatches = reactiveMatches.filter((m) => m.visible);
                const target =
                  opts?.includeHidden === false
                    ? visibleMatches[visibleMatches.length - 1]
                    : (visibleMatches[visibleMatches.length - 1] ??
                      reactiveMatches[reactiveMatches.length - 1]);
                if (target) {
                  return target.checked === true || target.attributes?.["aria-checked"] === "true";
                }
              }
              if (Array.isArray(reactiveMatches)) {
                return yield* new ElementNotFoundError({
                  message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
                  selector,
                  timeoutMs: timeout,
                });
              }
            }
            const start = Date.now();
            while (true) {
              const matches = yield* Effect.tryPromise({
                try: () => domChannel.query(effectiveSelector),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );
              if (matches && matches.length > 0) {
                const visibleMatches = matches.filter((m) => m.visible);
                const target =
                  opts?.includeHidden === false
                    ? visibleMatches[visibleMatches.length - 1]
                    : (visibleMatches[visibleMatches.length - 1] ?? matches[matches.length - 1]);
                if (target) {
                  return target.checked === true || target.attributes?.["aria-checked"] === "true";
                }
              }
              if (Date.now() - start >= timeout) {
                return yield* new ElementNotFoundError({
                  message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
                  selector,
                  timeoutMs: timeout,
                });
              }
              yield* Effect.sleep(Duration.millis(Math.min(pollInterval, 100)));
            }
          }
          const element = yield* waitForElement(
            driver,
            selector,
            parse,
            { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
            cache,
          );
          return element.checked === true || element.attributes?.["aria-checked"] === "true";
        }),

      assertValue: (
        selector: ExtendedSelector,
        expected: string | number | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > => {
        const isRe = Predicate.isRegExp(expected);
        const expectedStr = isRe ? String(expected) : String(expected);
        return pollUntilMatch(
          selector,
          opts,
          (el) => {
            const actual = el.value ?? "";
            const matched = isRe ? expected.test(actual) : actual === expectedStr;
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected value NOT to ${isRe ? "match" : "be"} ${isRe ? expectedStr : JSON.stringify(expectedStr)} after ${timeout}ms`
              : `Expected value ${isRe ? expectedStr : JSON.stringify(expectedStr)} but got "${actual ?? "(no value)"}" after ${timeout}ms`,
            expected: negate ? `not ${expectedStr}` : expectedStr,
          }),
          isRe
            ? { kind: "value", patternSource: expected.source, patternFlags: expected.flags }
            : { kind: "value", expected: expectedStr },
          negate,
        );
      },

      assertAttribute: (
        selector: ExtendedSelector,
        name: string,
        expectedValue?: string | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > => {
        const isRe = Predicate.isRegExp(expectedValue);
        return pollUntilMatch(
          selector,
          opts,
          (el) => {
            const actual = el.attributes?.[name];
            if (expectedValue === undefined) {
              return { matched: actual !== undefined, actual };
            }
            const matched = isRe
              ? actual !== undefined && expectedValue.test(actual)
              : actual === expectedValue;
            return { matched, actual };
          },
          (actual, timeout) =>
            negate
              ? expectedValue === undefined
                ? {
                    message: `Expected attribute "${name}" NOT to exist but got "${actual ?? ""}" after ${timeout}ms`,
                    expected: `not ${name}`,
                  }
                : {
                    message: `Expected attribute "${name}" NOT to ${isRe ? "match" : "be"} ${isRe ? String(expectedValue) : JSON.stringify(expectedValue)} after ${timeout}ms`,
                    expected: `not ${String(expectedValue)}`,
                  }
              : expectedValue === undefined
                ? {
                    message: `Expected attribute "${name}" to exist but it was not found after ${timeout}ms`,
                    expected: name,
                  }
                : {
                    message: `Expected attribute "${name}" to ${isRe ? "match" : "be"} ${isRe ? String(expectedValue) : JSON.stringify(expectedValue)} but got "${actual ?? "(not found)"}" after ${timeout}ms`,
                    expected: String(expectedValue),
                  },
          isRe
            ? {
                kind: "attribute",
                attributeName: name,
                patternSource: expectedValue.source,
                patternFlags: expectedValue.flags,
              }
            : { kind: "attribute", attributeName: name, expected: expectedValue },
          negate,
        );
      },

      assertAttached: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<void, TextMismatchError | DriverError> =>
        Effect.gen(function* () {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
          const start = Date.now();
          const deadline = start + timeout;
          let lastActual: string | undefined;

          while (true) {
            const domChannel = driver.domChannel;
            if (
              (config.platform === "web" || !config.platform) &&
              !isSystemUISelector(selector) &&
              !isRelativeSelectorLike(selector) &&
              domChannel?.isConnected() &&
              domChannel.waitForMatch
            ) {
              const remaining = Math.max(50, deadline - Date.now());
              const reactive = yield* Effect.tryPromise({
                try: () =>
                  domChannel.waitForMatch!(selector, {
                    kind: "attached",
                    ...whenObj(negate, { negate: true }),
                    timeoutMs: remaining,
                  }),
                catch: (err) =>
                  isNonRetryableDomError(err)
                    ? new DriverError({
                        message: Predicate.isError(err) ? err.message : String(err),
                      })
                    : null,
              }).pipe(
                Effect.catchIf(
                  (err): err is null => !Schema.is(DriverError)(err),
                  () => Effect.succeed(null),
                ),
              );
              if (reactive) {
                if (reactive.matched) return undefined;
                if (reactive.actual !== undefined) lastActual = reactive.actual;
                if (Date.now() >= deadline) break;
                yield* Effect.sleep(
                  Duration.millis(Math.min(30, Math.max(10, deadline - Date.now()))),
                );
                continue;
              }
            }

            cache.invalidate();
            let attached = false;
            if (
              !isSystemUISelector(selector) &&
              !isRelativeSelectorLike(selector) &&
              domChannel?.isConnected()
            ) {
              const matches = yield* Effect.tryPromise({
                try: () => domChannel.query(selector),
                catch: (err) =>
                  isNonRetryableDomError(err)
                    ? new DriverError({
                        message: Predicate.isError(err) ? err.message : String(err),
                      })
                    : null,
              }).pipe(
                Effect.catchIf(
                  (err): err is null => !Schema.is(DriverError)(err),
                  () => Effect.succeed(null),
                ),
              );
              if (matches) {
                attached = matches.length > 0;
              }
            } else {
              const raw = yield* driver.dumpHierarchy;
              const root = parse(raw);
              attached =
                findElements(root, isRelativeSelectorLike(selector) ? selector.selector : selector)
                  .length > 0;
            }
            lastActual = attached ? "attached" : "detached";
            if (negate ? !attached : attached) return undefined;
            if (Date.now() >= deadline) break;
            yield* Effect.sleep(
              Duration.millis(Math.min(pollInterval, Math.max(10, deadline - Date.now()))),
            );
          }

          return yield* new TextMismatchError({
            message: negate
              ? `Expected element NOT to be attached after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected element to be attached after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? "detached" : "attached",
            actual: lastActual ?? (negate ? "attached" : "detached"),
            selector,
          });
        }),

      assertInViewport: (
        selector: ExtendedSelector,
        opts?: WaitOptions & { ratio?: number },
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > => {
        // Playwright parity: `ratio` is the minimum share of the element's area inside the
        // viewport; 0 (default) means any positive intersection.
        const minRatio = opts?.ratio ?? 0;
        // The page's current viewport (after app.setViewport), not the configured screen (3.36).
        let vpW = config.screenWidth ?? 1280;
        let vpH = config.screenHeight ?? 720;
        let viewportRead = config.platform !== undefined && config.platform !== "web";
        const readViewport = Effect.gen(function* () {
          if (viewportRead) return undefined;
          viewportRead = true;
          const vp = yield* driver
            .evaluate<[number, number]>("[window.innerWidth, window.innerHeight]")
            .pipe(
              Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
              Effect.orElseSucceed(() => undefined),
            );
          if (Array.isArray(vp) && vp[0] > 0 && vp[1] > 0) [vpW, vpH] = vp;
          return undefined;
        });
        return Effect.flatMap(readViewport, () =>
          pollUntilMatch(
            selector,
            opts,
            (el) => {
              const b = el.bounds;
              const visibleW = Math.min(b.x + b.width, vpW) - Math.max(b.x, 0);
              const visibleH = Math.min(b.y + b.height, vpH) - Math.max(b.y, 0);
              const ratio =
                b.width > 0 && b.height > 0 && visibleW > 0 && visibleH > 0
                  ? (visibleW * visibleH) / (b.width * b.height)
                  : 0;
              const inVp = minRatio > 0 ? ratio > minRatio - 1e-9 : ratio > 0;
              return {
                matched: inVp,
                actual: ratio > 0 ? `${Math.round(ratio * 100)}% in viewport` : "outside viewport",
              };
            },
            (actual, timeout) => ({
              message: negate
                ? `Expected element NOT to be in viewport${minRatio > 0 ? ` (ratio ${minRatio})` : ""} but it was "${actual ?? "in viewport"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
                : `Expected element to be in viewport${minRatio > 0 ? ` (ratio ${minRatio})` : ""} but it was "${actual ?? "outside viewport"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
              expected: negate ? "outside viewport" : "in viewport",
            }),
            { kind: "inViewport", ...whenObj(minRatio > 0, { viewportRatio: minRatio }) },
            negate,
          ),
        );
      },

      assertJSProperty: (
        selector: ExtendedSelector,
        propertyName: string,
        expectedValue: unknown,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const raw: unknown = Reflect.get(el, propertyName);
            const matched = JSON.stringify(raw) === JSON.stringify(expectedValue);
            return {
              matched,
              actual: typeof raw === "string" ? raw : JSON.stringify(raw),
            };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected JS property "${propertyName}" NOT to equal ${JSON.stringify(expectedValue)} after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected JS property "${propertyName}" to equal ${JSON.stringify(expectedValue)} but got ${actual ?? "undefined"} after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate
              ? `not ${JSON.stringify(expectedValue)}`
              : JSON.stringify(expectedValue),
          }),
          { kind: "jsProperty", propertyName, expectedValue },
          negate,
        ),

      assertMatchesText: (
        selector: ExtendedSelector,
        pattern: RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const actual = normalizeWhitespace(el.textContent ?? el.text ?? "");
            return { matched: pattern.test(actual), actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected text NOT to match ${pattern} but got "${actual ?? "(no text)"}" after ${timeout}ms`
              : `Expected text to match ${pattern} but got "${actual ?? "(no text)"}" after ${timeout}ms`,
            expected: negate ? `not ${String(pattern)}` : String(pattern),
          }),
          { kind: "matchesText", patternSource: pattern.source, patternFlags: pattern.flags },
          negate,
        ),

      getAttribute: (
        selector: ExtendedSelector,
        name: string,
        opts?: WaitOptions & { includeHidden?: boolean },
      ): Effect.Effect<string | null, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        Effect.gen(function* () {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
          const domChannel = driver.domChannel;
          const effectiveSelector = opts?.includeHidden
            ? withIncludeHiddenSelector(selector)
            : selector;

          // On web/DOM channels, allow reading attributes from any attached element
          // (including display:none, <input type="hidden">, or zero-size elements without a layout box).
          if (
            !isSystemUISelector(effectiveSelector) &&
            !isRelativeSelectorLike(effectiveSelector) &&
            domChannel?.isConnected()
          ) {
            const domSelector = effectiveSelector;
            const includeHiddenInWait = opts?.includeHidden !== false;
            if (domChannel.waitForSelector) {
              const reactiveMatches = yield* Effect.tryPromise({
                try: () =>
                  domChannel.waitForSelector!(domSelector, {
                    timeoutMs: timeout,
                    forAction: false,
                    includeHidden: includeHiddenInWait,
                    stableFrames: 0,
                  }),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );
              if (reactiveMatches && reactiveMatches.length > 0) {
                const target =
                  opts?.includeHidden === false
                    ? reactiveMatches.findLast((m) => m.visible)
                    : reactiveMatches[reactiveMatches.length - 1];
                if (target) {
                  return target.attributes?.[name] ?? null;
                }
              }
              if (Array.isArray(reactiveMatches)) {
                return yield* new ElementNotFoundError({
                  message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
                  selector,
                  timeoutMs: timeout,
                });
              }
            }
            const start = Date.now();
            while (true) {
              const matches = yield* Effect.tryPromise({
                try: () => domChannel.query(domSelector),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );
              if (matches && matches.length > 0) {
                const target =
                  opts?.includeHidden === false
                    ? matches.findLast((m) => m.visible)
                    : matches[matches.length - 1];
                if (target) {
                  return target.attributes?.[name] ?? null;
                }
              }
              if (Date.now() - start >= timeout) {
                return yield* new ElementNotFoundError({
                  message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
                  selector,
                  timeoutMs: timeout,
                });
              }
              yield* Effect.sleep(Duration.millis(Math.min(pollInterval, 100)));
            }
          }

          const element = yield* waitForElement(
            driver,
            effectiveSelector,
            parse,
            { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
            cache,
          );
          return element.attributes?.[name] ?? null;
        }),

      assertScreenshot: (
        selector: ExtendedSelector | undefined,
        name: string,
        flowFilePath: string,
        flowName: string,
        platform: string,
        options: {
          threshold?: number;
          maxDiffPixelRatio?: number;
          mask?: Array<{ x: number; y: number; width: number; height: number }>;
          maskSelectors?: ExtendedSelector[];
          maskColor?: string;
          fullPage?: boolean;
          updateBaselines?: boolean;
          /** What to do when the baseline file does not exist. Default: `"fail"`. */
          missingBaseline?: "write" | "fail";
          outputDir?: string;
          baselinesDir?: string;
        },
      ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        Effect.gen(function* () {
          const { resolveBaselinePath, readBaseline, writeBaseline } = yield* Effect.tryPromise({
            try: () => import("../core/baseline-manager.js"),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          const { writeFileSync, mkdirSync } = yield* Effect.tryPromise({
            try: () => import("node:fs"),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          const { join } = yield* Effect.tryPromise({
            try: () => import("node:path"),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          const { cropToElement, applyMask, compareScreenshots } = yield* Effect.tryPromise({
            try: () => import("../core/screenshot-compare.js"),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);

          // 1. Resolve target element first when taking an element screenshot so CDP can clip compositor-side
          let targetElement: Element | undefined;
          if (selector !== undefined) {
            targetElement = yield* waitForElement(
              driver,
              selector,
              parse,
              { ...defaults, platform: config.platform },
              cache,
            );
          }

          // 2. Take screenshot (clipped compositor-side for element shots when supported)
          let screenshotBuf: Buffer;
          let cropOriginX = 0;
          let cropOriginY = 0;
          const canDirectClip =
            targetElement !== undefined &&
            !options.fullPage &&
            targetElement.bounds.width > 0 &&
            targetElement.bounds.height > 0 &&
            typeof driver.takeClippedScreenshot === "function";

          if (canDirectClip && targetElement) {
            cropOriginX = targetElement.bounds.x;
            cropOriginY = targetElement.bounds.y;
            const clipped = yield* driver.takeClippedScreenshot(targetElement.bounds);
            screenshotBuf = Buffer.from(clipped);
          } else {
            const raw =
              options.fullPage && driver.takeFullPageScreenshot
                ? yield* driver.takeFullPageScreenshot()
                : yield* driver.takeScreenshot;
            if (targetElement !== undefined) {
              cropOriginX = targetElement.bounds.x;
              cropOriginY = targetElement.bounds.y;
              screenshotBuf = yield* Effect.tryPromise({
                try: () => cropToElement(raw, targetElement.bounds),
                catch: (error) =>
                  new DriverError({
                    message: Predicate.isError(error) ? error.message : String(error),
                  }),
              }).pipe(Effect.orDie);
            } else {
              screenshotBuf = Buffer.from(raw);
            }
          }

          // Resolve mask selectors to pixel bounds if provided (3.2)
          const resolvedMasks: Array<{ x: number; y: number; width: number; height: number }> = [
            ...optionalItems(options.mask),
          ];
          if (options.maskSelectors && options.maskSelectors.length > 0) {
            // A full-page shot starts at the document origin, element rects at the viewport's.
            const scroll =
              options.fullPage && driver.takeFullPageScreenshot && driver.domChannel?.isConnected()
                ? yield* Effect.tryPromise({
                    try: () =>
                      driver.domChannel!.evaluate<{ x: number; y: number }>(
                        "({ x: window.scrollX, y: window.scrollY })",
                      ),
                    catch: () => null,
                  }).pipe(
                    Effect.tapError((error) =>
                      Effect.logDebug(`coordinator fallback: ${String(error)}`),
                    ),
                    Effect.orElseSucceed(() => ({ x: 0, y: 0 })),
                  )
                : { x: 0, y: 0 };
            // Every match of each mask selector is covered (Playwright's `mask: [locator]`).
            yield* Effect.forEach(
              options.maskSelectors,
              (maskSel) =>
                Effect.map(resolveAllBounds(maskSel), (allBounds) => {
                  for (const bounds of allBounds) {
                    resolvedMasks.push({
                      ...bounds,
                      x: bounds.x + scroll.x,
                      y: bounds.y + scroll.y,
                    });
                  }
                }),
              { concurrency: 1, discard: true },
            );
          }

          // Adjust mask coordinates relative to cropped element origin
          const effectiveMasks =
            selector !== undefined
              ? resolvedMasks.map((m) => ({
                  x: Math.max(0, m.x - cropOriginX),
                  y: Math.max(0, m.y - cropOriginY),
                  width: m.width,
                  height: m.height,
                }))
              : resolvedMasks;

          // 3. Resolve baseline path
          const baselinePath = resolveBaselinePath(
            flowFilePath,
            flowName,
            platform,
            name,
            options.baselinesDir,
          );

          // 4. If updateBaselines: write baseline and return
          if (options.updateBaselines) {
            const toWrite =
              effectiveMasks.length > 0
                ? yield* Effect.tryPromise({
                    try: () => applyMask(screenshotBuf, effectiveMasks, options.maskColor),
                    catch: (error) =>
                      new DriverError({
                        message: Predicate.isError(error) ? error.message : String(error),
                      }),
                  }).pipe(Effect.orDie)
                : screenshotBuf;
            yield* Effect.tryPromise({
              try: () => Promise.resolve(writeBaseline(baselinePath, toWrite)),
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie);
            return undefined;
          }

          const outputPrefix = () => {
            const outDir = options.outputDir ?? config.outputDir ?? "spana-output";
            mkdirSync(outDir, { recursive: true });
            const safeFlowName = flowName
              .toLowerCase()
              .replaceAll(/[^a-z0-9]+/g, "-")
              .replaceAll(/^-|-$/g, "");
            return join(outDir, `${safeFlowName}-${platform}-${name}`);
          };

          // 5. No baseline: fail and write the actual for review (Playwright parity), unless
          //    `visualRegression.missingBaseline: "write"` asks to record it as the new baseline.
          const existing = readBaseline(baselinePath);
          if (existing === null) {
            const toWrite =
              effectiveMasks.length > 0
                ? yield* Effect.tryPromise({
                    try: () => applyMask(screenshotBuf, effectiveMasks, options.maskColor),
                    catch: (error) =>
                      new DriverError({
                        message: Predicate.isError(error) ? error.message : String(error),
                      }),
                  }).pipe(Effect.orDie)
                : screenshotBuf;
            if (options.missingBaseline === "write") {
              writeBaseline(baselinePath, toWrite);
              return undefined;
            }
            const actualPath = `${outputPrefix()}-actual.png`;
            writeFileSync(actualPath, toWrite);
            return yield* new DriverError({
              message: `Screenshot baseline for "${name}" does not exist: ${baselinePath}. Wrote the actual to ${actualPath}. Re-run with --update-baselines to record it (or set visualRegression.missingBaseline: "write").`,
            });
          }

          // 6. Apply masks if provided
          let actualBuf: Buffer = screenshotBuf;
          let expectedBuf: Buffer = existing;
          if (effectiveMasks.length > 0) {
            actualBuf = yield* Effect.tryPromise({
              try: () => applyMask(screenshotBuf, effectiveMasks, options.maskColor),
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie);
            expectedBuf = yield* Effect.tryPromise({
              try: () => applyMask(existing, effectiveMasks, options.maskColor),
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie);
          }

          // 7. Compare
          const result = compareScreenshots(expectedBuf, actualBuf, {
            threshold: options.threshold,
            maxDiffPixelRatio: options.maxDiffPixelRatio,
          });

          // 8. If mismatch: write output images and fail
          if (!result.match) {
            const prefix = outputPrefix();
            writeFileSync(`${prefix}-expected.png`, existing);
            writeFileSync(`${prefix}-actual.png`, actualBuf);
            if (result.diffImage) {
              writeFileSync(`${prefix}-diff.png`, result.diffImage);
            }
            const detail = result.sizeMismatch
              ? "image dimensions differ"
              : `${result.diffPixelCount} differing pixels (ratio: ${(result.diffPixelRatio * 100).toFixed(2)}%)`;
            return yield* new DriverError({
              message: `Screenshot mismatch for "${name}": ${detail}. Expected: ${prefix}-expected.png, Actual: ${prefix}-actual.png${result.diffImage ? `, Diff: ${prefix}-diff.png` : ""}`,
            });
          }
          return undefined;
        }),

      assertAccessibilityLabel: (
        selector: ExtendedSelector,
        expected?: string,
        opts?: WaitOptions,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const label = el.accessibilityLabel;
            if (expected === undefined) {
              return { matched: label !== undefined && label.length > 0, actual: label };
            }
            return { matched: label === expected, actual: label };
          },
          (actual, timeout) =>
            expected === undefined
              ? {
                  message: `Expected element to have a non-empty accessibilityLabel but got "${actual ?? "(none)"}" after ${timeout}ms`,
                  expected: "(non-empty)",
                }
              : {
                  message: `Expected accessibilityLabel "${expected}" but got "${actual ?? "(none)"}" after ${timeout}ms`,
                  expected,
                },
          { kind: "accessibilityLabel", expected },
        ),

      assertAccessibleName: (
        selector: ExtendedSelector,
        expected: string | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const actual = el.accessibilityLabel || el.text || "";
            const matched = Predicate.isRegExp(expected)
              ? expected.test(actual)
              : actual.trim() === expected.trim();
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected accessible name NOT to match ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected accessible name ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? `not ${String(expected)}` : String(expected),
          }),
          Predicate.isRegExp(expected)
            ? {
                kind: "accessibleName",
                patternSource: expected.source,
                patternFlags: expected.flags,
              }
            : { kind: "accessibleName", expected },
          negate,
        ),

      assertAccessibleDescription: (
        selector: ExtendedSelector,
        expected: string | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const actual = el.accessibleDescription ?? el.attributes?.["aria-description"] ?? "";
            const matched = Predicate.isRegExp(expected)
              ? expected.test(actual)
              : actual.trim() === expected.trim();
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected accessible description NOT to match ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected accessible description ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? `not ${String(expected)}` : String(expected),
          }),
          Predicate.isRegExp(expected)
            ? {
                kind: "accessibleDescription",
                patternSource: expected.source,
                patternFlags: expected.flags,
              }
            : { kind: "accessibleDescription", expected },
          negate,
        ),

      assertFocused: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => ({
            matched: el.focused === true,
            actual: el.focused ? "focused" : "not focused",
          }),
          (actual, timeout) => ({
            message: negate
              ? `Expected element NOT to be focused but it was "${actual ?? "focused"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected element to be focused but it was "${actual ?? "not focused"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? "not focused" : "focused",
          }),
          { kind: "focused" },
          negate,
        ),

      assertChecked: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => ({
            matched: el.checked === true || el.attributes?.["aria-checked"] === "true",
            actual: el.checked ? "checked" : "unchecked",
          }),
          (actual, timeout) => ({
            message: negate
              ? `Expected element NOT to be checked but it was "${actual ?? "checked"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected element to be checked but it was "${actual ?? "unchecked"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? "unchecked" : "checked",
          }),
          { kind: "checked" },
          negate,
        ),

      assertEditable: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => ({
            matched: el.editable === true,
            actual: el.editable ? "editable" : "not editable",
          }),
          (actual, timeout) => ({
            message: negate
              ? `Expected element NOT to be editable but it was "${actual ?? "editable"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected element to be editable but it was "${actual ?? "not editable"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? "not editable" : "editable",
          }),
          { kind: "editable" },
          negate,
        ),

      assertEmpty: (
        selector: ExtendedSelector,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const isEmpty =
              el.empty !== undefined
                ? el.empty
                : (el.value ?? el.textContent ?? el.text ?? "").trim().length === 0;
            return {
              matched: isEmpty,
              actual: isEmpty ? "empty" : (el.value ?? el.text ?? "non-empty"),
            };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected element NOT to be empty after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected element to be empty but got "${actual ?? "(non-empty)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? "non-empty" : "empty",
          }),
          { kind: "empty" },
          negate,
        ),

      assertClass: (
        selector: ExtendedSelector,
        expected: string | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const cls = el.className ?? el.attributes?.["class"] ?? "";
            const matched = Predicate.isRegExp(expected)
              ? expected.test(cls)
              : expected
                  .trim()
                  .split(/\s+/)
                  .filter(Boolean)
                  .every((tok) => cls.trim().split(/\s+/).includes(tok));
            return { matched, actual: cls };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected class NOT to match ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected class ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? `not ${String(expected)}` : String(expected),
          }),
          Predicate.isRegExp(expected)
            ? { kind: "class", patternSource: expected.source, patternFlags: expected.flags }
            : { kind: "class", expected },
          negate,
        ),

      assertCss: (
        selector: ExtendedSelector,
        property: string,
        expected: string | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const actual = el.attributes?.[`style:${property}`] ?? "";
            const matched = Predicate.isRegExp(expected)
              ? expected.test(actual)
              : actual.trim() === expected.trim();
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected CSS "${property}" NOT to match ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected CSS "${property}" to be ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? `not ${String(expected)}` : String(expected),
          }),
          Predicate.isRegExp(expected)
            ? {
                kind: "css",
                cssProperty: property,
                patternSource: expected.source,
                patternFlags: expected.flags,
              }
            : { kind: "css", cssProperty: property, expected },
          negate,
        ),

      waitForTitle: (
        expected: string | RegExp,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<void, TextMismatchError | DriverError> =>
        Effect.gen(function* () {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
          const start = Date.now();
          const deadline = start + timeout;
          let lastTitle = "";
          const matchesTitle = (t: string): boolean =>
            Predicate.isRegExp(expected) ? expected.test(t) : t === expected;

          while (true) {
            const domChannel = driver.domChannel;
            if (
              (config.platform === "web" || !config.platform) &&
              domChannel?.isConnected() &&
              domChannel.waitForMatch
            ) {
              const remaining = Math.max(50, deadline - Date.now());
              const reactive = yield* Effect.tryPromise({
                try: () =>
                  domChannel.waitForMatch!("", {
                    kind: "title",
                    ...(Predicate.isRegExp(expected)
                      ? { patternSource: expected.source, patternFlags: expected.flags }
                      : { expected }),
                    ...whenObj(negate, { negate: true }),
                    timeoutMs: remaining,
                  }),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );

              if (reactive) {
                if (reactive.matched) return undefined;
                if (reactive.actual !== undefined) lastTitle = reactive.actual;
                if (Date.now() >= deadline) break;
                yield* Effect.sleep(
                  Duration.millis(Math.min(30, Math.max(10, deadline - Date.now()))),
                );
                continue;
              }
            }

            const title = yield* driver
              .evaluate<string>(
                "typeof document !== 'undefined' ? String(document.title || '') : ''",
              )
              .pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => ""),
              );
            lastTitle = title;
            if (negate ? !matchesTitle(title) : matchesTitle(title)) return undefined;
            if (Date.now() >= deadline) break;
            yield* Effect.sleep(
              Duration.millis(Math.min(pollInterval, Math.max(10, deadline - Date.now()))),
            );
          }

          return yield* new TextMismatchError({
            message: negate
              ? `Expected title NOT to match ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got ${JSON.stringify(lastTitle)} after ${timeout}ms`
              : `Expected title ${expected instanceof RegExp ? String(expected) : JSON.stringify(expected)} but got ${JSON.stringify(lastTitle)} after ${timeout}ms`,
            expected: negate ? `not ${String(expected)}` : String(expected),
            actual: lastTitle,
            selector: "title",
          });
        }),

      assertCount: (
        selector: ExtendedSelector,
        expectedCount: number,
        opts?: WaitOptions & { visible?: boolean },
        negate: boolean = false,
      ): Effect.Effect<void, TextMismatchError | DriverError> =>
        Effect.gen(function* () {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 200;
          const visibleOnly = Boolean(opts?.visible);
          const start = Date.now();
          const deadline = start + timeout;
          let lastCount = -1;
          let lastActualStr: string | undefined;

          while (true) {
            const domChannel = driver.domChannel;
            if (
              (config.platform === "web" || !config.platform) &&
              !isSystemUISelector(selector) &&
              !isRelativeSelectorLike(selector) &&
              domChannel?.isConnected() &&
              domChannel.waitForMatch
            ) {
              const remaining = Math.max(50, deadline - Date.now());
              const reactive = yield* Effect.tryPromise({
                try: () =>
                  domChannel.waitForMatch!(selector, {
                    kind: "count",
                    expectedCount,
                    ...whenObj(visibleOnly, { visibleOnly: true }),
                    ...whenObj(negate, { negate: true }),
                    timeoutMs: remaining,
                  }),
                catch: (err) =>
                  isNonRetryableDomError(err)
                    ? new DriverError({
                        message: Predicate.isError(err) ? err.message : String(err),
                      })
                    : null,
              }).pipe(
                Effect.catchIf(
                  (err): err is null => !Schema.is(DriverError)(err),
                  () => Effect.succeed(null),
                ),
              );

              if (reactive) {
                if (reactive.matched) return undefined;
                if (reactive.actual !== undefined) lastActualStr = reactive.actual;
                if (Date.now() >= deadline) break;
                yield* Effect.sleep(
                  Duration.millis(Math.min(30, Math.max(10, deadline - Date.now()))),
                );
                continue;
              }
            }

            cache.invalidate();
            if (
              !isSystemUISelector(selector) &&
              !isRelativeSelectorLike(selector) &&
              domChannel?.isConnected()
            ) {
              const matches = yield* Effect.tryPromise({
                try: () => domChannel.query(selector),
                catch: (err) =>
                  isNonRetryableDomError(err)
                    ? new DriverError({
                        message: Predicate.isError(err) ? err.message : String(err),
                      })
                    : null,
              }).pipe(
                Effect.catchIf(
                  (err): err is null => !Schema.is(DriverError)(err),
                  () => Effect.succeed(null),
                ),
              );
              if (matches) {
                const count = visibleOnly
                  ? matches.filter((m) => m.visible).length
                  : matches.length;
                lastCount = count;
                lastActualStr = String(count);
                if (negate ? count !== expectedCount : count === expectedCount) return undefined;
                if (Date.now() >= deadline) break;
                yield* Effect.sleep(
                  Duration.millis(Math.min(pollInterval, Math.max(10, deadline - Date.now()))),
                );
                continue;
              }
            }

            const raw = yield* driver.dumpHierarchy;
            const root = parse(raw);
            const matched = findElements(
              root,
              isRelativeSelectorLike(selector) ? selector.selector : selector,
            );
            const count = visibleOnly
              ? matched.filter((el) => el.visible !== false).length
              : matched.length;
            lastCount = count;
            lastActualStr = String(count);
            if (negate ? count !== expectedCount : count === expectedCount) return undefined;
            if (Date.now() >= deadline) break;
            yield* Effect.sleep(
              Duration.millis(Math.min(pollInterval, Math.max(10, deadline - Date.now()))),
            );
          }

          const finalActual = lastActualStr ?? String(lastCount >= 0 ? lastCount : 0);
          return yield* new TextMismatchError({
            message: negate
              ? `Expected count NOT to be ${expectedCount} after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected count ${expectedCount} but got ${finalActual} after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? `not ${expectedCount}` : String(expectedCount),
            actual: finalActual,
            selector,
          });
        }),

      waitForURL: (
        expected: UrlExpectation,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<void, TextMismatchError | DriverError> =>
        Effect.gen(function* () {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
          const start = Date.now();
          const deadline = start + timeout;
          let lastUrl = "";

          const matchesUrl = (url: string): boolean => {
            if (typeof expected === "function") {
              // Playwright passes the predicate a URL; an unparsable one (about:blank aside) never matches.
              try {
                return expected(new URL(url));
              } catch {
                return false;
              }
            }
            return Predicate.isRegExp(expected)
              ? expected.test(url)
              : url === expected || url.includes(expected);
          };
          // The in-page reactive wait takes a string or RegExp; a predicate is polled from here.
          const staticExpected = typeof expected === "function" ? null : expected;
          const describeExpected =
            typeof expected === "function"
              ? "matching the predicate"
              : Predicate.isRegExp(expected)
                ? String(expected)
                : JSON.stringify(expected);

          const initialNavUrls = driver.getNavigationUrls ? driver.getNavigationUrls() : [];
          const navMark = initialNavUrls.length;
          const lastPreMarkUrl = navMark > 0 ? initialNavUrls[navMark - 1] : undefined;

          const checkRecentNavUrls = (): boolean => {
            if (negate || !driver.getNavigationUrls) return false;
            const all = driver.getNavigationUrls();
            const sinceMark = all.slice(Math.min(navMark, all.length));
            if (sinceMark.some((u) => matchesUrl(u))) return true;
            // Also check the latest committed URL right before waitForURL started (redirect right before call)
            if (lastPreMarkUrl && matchesUrl(lastPreMarkUrl)) return true;
            return false;
          };

          const readCurrentUrl = () =>
            driver.getUrl
              ? driver.getUrl().pipe(
                  Effect.tapError((error) =>
                    Effect.logDebug(`coordinator fallback: ${String(error)}`),
                  ),
                  Effect.orElseSucceed(() => ""),
                )
              : driver
                  .evaluate<string>(
                    "typeof window !== 'undefined' && window.location ? window.location.href : ''",
                  )
                  .pipe(
                    Effect.tapError((error) =>
                      Effect.logDebug(`coordinator fallback: ${String(error)}`),
                    ),
                    Effect.orElseSucceed(() => ""),
                  );

          // Fast path: non-negated waitForURL can resolve in 0 CDP RTTs if a committed navigation URL already matches.
          if (!negate && checkRecentNavUrls()) {
            return undefined;
          }

          // Immediate check before invoking reactive DOM wait (catches rapid redirect & current URL)
          const initialUrl = yield* readCurrentUrl();
          lastUrl = initialUrl;
          if (negate ? !matchesUrl(initialUrl) : matchesUrl(initialUrl) || checkRecentNavUrls()) {
            return undefined;
          }

          while (Date.now() < deadline) {
            if (checkRecentNavUrls()) return undefined;
            const domChannel = driver.domChannel;
            if (
              (config.platform === "web" || !config.platform) &&
              staticExpected !== null &&
              domChannel?.isConnected() &&
              domChannel.waitForMatch
            ) {
              const remaining = Math.max(50, deadline - Date.now());
              const reactive = yield* Effect.tryPromise({
                try: () =>
                  domChannel.waitForMatch!("", {
                    kind: "url",
                    ...(Predicate.isRegExp(staticExpected)
                      ? { patternSource: staticExpected.source, patternFlags: staticExpected.flags }
                      : { expected: staticExpected ?? "" }),
                    ...whenObj(negate, { negate: true }),
                    timeoutMs: Math.min(remaining, 300),
                  }),
                catch: () => null,
              }).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug(`coordinator fallback: ${String(error)}`),
                ),
                Effect.orElseSucceed(() => null),
              );

              if (reactive?.matched) return undefined;
              if (reactive?.actual) lastUrl = reactive.actual;
              if (checkRecentNavUrls()) return undefined;
            }

            const url = yield* readCurrentUrl();
            if (url) lastUrl = url;
            if (negate ? !matchesUrl(url) : matchesUrl(url) || checkRecentNavUrls())
              return undefined;
            if (Date.now() >= deadline) break;
            yield* Effect.sleep(
              Duration.millis(Math.min(pollInterval, Math.max(10, deadline - Date.now()))),
            );
          }

          return yield* new TextMismatchError({
            message: negate
              ? `Expected URL NOT to match ${describeExpected} but got ${JSON.stringify(lastUrl)} after ${timeout}ms`
              : `Expected URL ${describeExpected} but got ${JSON.stringify(lastUrl)} after ${timeout}ms`,
            expected: negate ? `not ${describeExpected}` : describeExpected,
            actual: lastUrl,
            selector: "url",
          });
        }),

      assertFocusable: (
        selector: ExtendedSelector,
        platform: string,
        opts?: WaitOptions,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        Effect.gen(function* () {
          const { isFocusable } = yield* Effect.tryPromise({
            try: () => import("../core/accessibility-audit.js"),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          yield* pollUntilMatch(
            selector,
            opts,
            (el) => {
              const focusable = isFocusable(el, {
                platform: toPlatform(platform),
              });
              return { matched: focusable, actual: focusable ? "focusable" : "not focusable" };
            },
            (actual, timeout) => ({
              message: `Expected element to be focusable but it was "${actual ?? "not focusable"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
              expected: "focusable",
            }),
          );
        }),

      assertRole: (
        selector: ExtendedSelector,
        expectedRole: string,
        platform: string,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        Effect.gen(function* () {
          const { normalizeRole } = yield* Effect.tryPromise({
            try: () => import("../core/accessibility-audit.js"),
            catch: (error) =>
              new DriverError({
                message: Predicate.isError(error) ? error.message : String(error),
              }),
          }).pipe(Effect.orDie);
          yield* pollUntilMatch(
            selector,
            opts,
            (el) => {
              const actual =
                el.role ??
                normalizeRole(toPlatform(platform), el.elementType ?? "", el.attributes ?? {});
              return { matched: actual === expectedRole, actual };
            },
            (actual, timeout) => ({
              message: negate
                ? `Expected role NOT to be "${expectedRole}" after ${timeout}ms — selector: ${formatSelector(selector)}`
                : `Expected role "${expectedRole}" but got "${actual ?? "(unknown)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
              expected: negate ? `not ${expectedRole}` : expectedRole,
            }),
            { kind: "role", expected: expectedRole },
            negate,
          );
        }),

      assertMinTouchTarget: (
        selector: ExtendedSelector,
        minSize: number,
        opts?: WaitOptions,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
          selector,
          opts,
          (el) => {
            const { width, height } = el.bounds;
            const passed = width >= minSize && height >= minSize;
            const actual = `${width}x${height}`;
            return { matched: passed, actual };
          },
          (actual, timeout) => ({
            message: `Expected touch target to be at least ${minSize}x${minSize}px but got "${actual ?? "(unknown)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: `${minSize}x${minSize}`,
          }),
        ),

      runAccessibilityAudit: (
        platform: string,
        options: {
          rules?: string[];
          disableRules?: string[];
          tags?: string[];
          targetSelector?: string;
          includeSelectors?: string[];
          excludeSelectors?: string[];
        } = {},
      ): Effect.Effect<{ violations: AccessibilityViolation[] }, DriverError> =>
        Effect.gen(function* () {
          if (platform !== "web") {
            return yield* new DriverError({
              message: `accessibilityAudit() is only supported on web — platform "${platform}" is not supported`,
            });
          }

          const violations = yield* auditWithAxe(options);
          return { violations };
        }),

      assertAccessibilityAudit: (
        platform: string,
        options: {
          severity?: "critical" | "serious" | "moderate" | "minor";
          rules?: string[];
          disableRules?: string[];
          tags?: string[];
          targetSelector?: string;
          includeSelectors?: string[];
          excludeSelectors?: string[];
        } = {},
      ): Effect.Effect<void, DriverError> =>
        Effect.gen(function* () {
          if (platform !== "web") {
            return yield* new DriverError({
              message: `assertAccessibilityAudit() is only supported on web — platform "${platform}" is not supported`,
            });
          }

          const violations = yield* auditWithAxe(options);

          const minSeverity = options.severity ?? "serious";
          const filtered = filterViolations(violations, minSeverity);

          if (filtered.length > 0) {
            const summary = formatViolationSummary(filtered);
            return yield* new DriverError({ message: summary });
          }
          return undefined;
        }),
    };
  };

  const assertions = createAssertions();

  const runGuardedPointerAction = (
    selector: ExtendedSelector,
    opts: WaitOptions | undefined,
    actionLabel: string,
    performPointer: (
      x: number,
      y: number,
      resolved: { channel: string; element: Element },
    ) => Effect.Effect<void, DriverError>,
    options?: {
      allowDomTap?: boolean;
      shouldSkip?: (element: Element) => boolean;
    },
  ): Effect.Effect<boolean, ElementNotFoundError | WaitTimeoutError | DriverError> =>
    Effect.gen(function* () {
      const effectiveTapMode: TapMode = opts?.tapMode ?? config.tapMode ?? "native";
      const totalTimeout = opts?.timeout ?? defaults?.timeout ?? 5000;
      const deadline = Date.now() + totalTimeout;
      const mergedOpts: WaitOptions = {
        ...defaults,
        ...opts,
        tapMode: effectiveTapMode,
        platform: opts?.platform ?? config.platform,
      };
      let attempts = 0;
      const skipHitTestGuard = opts?.force === true || mergedOpts.checkHitTest === false;
      const canInlineTapGuard =
        !skipHitTestGuard &&
        !(options?.allowDomTap && effectiveTapMode === "dom") &&
        (mergedOpts.platform === "web" || !mergedOpts.platform) &&
        (mergedOpts.settleTimeout ?? 0) === 0 &&
        !isRelativeSelectorLike(selector) &&
        !isSystemUISelector(selector) &&
        !(
          typeof selector === "object" &&
          selector !== null &&
          "frame" in selector &&
          selector.frame
        ) &&
        Boolean(driver.domChannel?.isConnected()) &&
        Boolean(driver.domChannel?.supportsInlineTapGuard?.());

      while (true) {
        attempts += 1;
        // A retried tap (moved or replaced target) counts its tries (3.38).
        yield* addStepTimingEffect("attempts", 1);
        const remaining = Math.max(50, deadline - Date.now());
        const resolved = yield* waitForResolvedElementResult(
          driver,
          selector,
          parse,
          true,
          {
            ...mergedOpts,
            timeout: remaining,
            ...whenObj(canInlineTapGuard, { armTapGuard: true }),
          },
          cache,
        );
        if (options?.shouldSkip?.(resolved.element)) {
          if (canInlineTapGuard && driver.domChannel?.checkTapGuard) {
            yield* Effect.tryPromise({
              try: () => driver.domChannel?.checkTapGuard?.() ?? Promise.resolve(false),
              catch: () => false,
            }).pipe(
              Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
              Effect.orElseSucceed(() => false),
            );
          }
          return false;
        }
        if (
          options?.allowDomTap &&
          resolved.channel === "dom" &&
          effectiveTapMode === "dom" &&
          !isRelativeSelectorLike(selector) &&
          driver.domChannel
        ) {
          const tapped = yield* Effect.tryPromise({
            try: () => driver.domChannel?.tapDom(selector) ?? Promise.resolve(false),
            catch: (e) => new DriverError({ message: `DOM tap failed: ${formatUnknownError(e)}` }),
          });
          if (tapped) {
            yield* timedPhase("settle", afterMutation());
            return true;
          }
        }
        const { x, y } =
          resolved.domMatch?.clickPoint &&
          (!resolved.webViewFrame ||
            (resolved.webViewFrame.x === 0 &&
              resolved.webViewFrame.y === 0 &&
              config.platform !== "ios" &&
              config.platform !== "android"))
            ? resolved.domMatch.clickPoint
            : centerOf(resolved.element);
        const guardActive =
          !skipHitTestGuard &&
          resolved.channel === "dom" &&
          !isSystemUISelector(selector) &&
          driver.domChannel?.isConnected();

        if (guardActive && canInlineTapGuard) {
          yield* timedPhase("dispatch", performPointer(x, y, resolved));
          const missed = yield* timedPhase(
            "guard",
            Effect.tryPromise({
              try: () => driver.domChannel?.checkTapGuard?.() ?? Promise.resolve(false),
              catch: () => false,
            }).pipe(
              Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
              Effect.orElseSucceed(() => false),
            ),
          );
          if (missed) {
            if (Date.now() < deadline && attempts < 20) {
              yield* Effect.sleep(Duration.millis(25));
              continue;
            }
            return yield* new DriverError({
              message: `Element moved before ${actionLabel} could land (suppressed misdirected click after ${attempts} attempt(s) within ${totalTimeout}ms) — selector: ${formatSelector(selector)}`,
            });
          }
        } else if (guardActive) {
          const armScript = !isRelativeSelectorLike(selector)
            ? buildDomArmTapGuardBySelectorScript(selector)
            : `((tx, ty, expectedId, expectedTag, expectedText) => {
                  try {
                    const hit = document.elementFromPoint(tx, ty);
                    if (!hit) return false;
                    let expected = hit;
                    if (expectedId) {
                      const byId = hit.closest ? hit.closest('[data-testid="' + expectedId.replace(/"/g, '\\\\"') + '"], [id="' + expectedId.replace(/"/g, '\\\\"') + '"]') : null;
                      if (!byId) return false;
                      expected = byId;
                    } else if (expectedTag) {
                      const byTag = hit.closest ? hit.closest(expectedTag) : null;
                      if (byTag) expected = byTag;
                    }
                    if (expectedText) {
                      const actualText = (expected.innerText || expected.textContent || "").trim().replace(/\\s+/g, " ");
                      if (actualText && actualText !== expectedText && actualText.indexOf(expectedText) === -1) return false;
                    }
                    if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
                    window.__spanaTapMissed = false;
                    const match = (t) => {
                      if (!t) return false;
                      if (t === expected) return true;
                      if (expected.contains && expected.contains(t)) return true;
                      if (expected.tagName === "INPUT" && t.tagName === "LABEL" && t.control === expected) return true;
                      if (expected.tagName === "LABEL" && expected.control && (t === expected.control || (expected.control.contains && expected.control.contains(t)))) return true;
                      return false;
                    };
                    const cleanup = () => {
                      window.removeEventListener("pointerdown", onEvt, true);
                      window.removeEventListener("mousedown", onEvt, true);
                      window.removeEventListener("mouseup", onMouseUp, true);
                      window.removeEventListener("click", onEvt, true);
                      if (window.__spanaTapGuardCleanup === cleanup) delete window.__spanaTapGuardCleanup;
                    };
                    const onMouseUp = (e) => {
                      if (!e.isTrusted) return;
                      // Content inserted between press and release moves the target away from the point: the
                      // click then goes to a common ancestor. Flag it and keep listening to stop that click
                      // (2.38). A target that went away, or is covered by what the press opened, is not a miss.
                      if (expected.isConnected && !window.__spanaTapMissed) {
                        var ur = expected.getBoundingClientRect();
                        if ((e.clientX < ur.left || e.clientX > ur.right || e.clientY < ur.top || e.clientY > ur.bottom) && !match(e.target)) {
                          e.stopImmediatePropagation();
                          e.preventDefault();
                          window.__spanaTapMissed = true;
                        }
                      }
                      if (window.__spanaTapMissed) return undefined;
                      Promise.resolve().then(cleanup);
                    };
                    const onEvt = (e) => {
                      if (!e.isTrusted) return undefined;
                      const curHit = document.elementFromPoint(e.clientX, e.clientY) || e.target;
                      if (!match(curHit) && !match(e.target)) {
                        e.stopImmediatePropagation();
                        e.preventDefault();
                        window.__spanaTapMissed = true;
                        if (e.type === "click") cleanup();
                      } else if (e.type === "click") {
                        cleanup();
                      }
                    };
                    window.addEventListener("pointerdown", onEvt, true);
                    window.addEventListener("mousedown", onEvt, true);
                    window.addEventListener("mouseup", onMouseUp, true);
                    window.addEventListener("click", onEvt, true);
                    window.__spanaTapGuardCleanup = cleanup;
                    return true;
                  } catch { return false; }
                })(${x}, ${y}, ${JSON.stringify(resolved.domMatch?.id ?? resolved.element.id ?? null)}, ${JSON.stringify(resolved.domMatch?.tag ?? null)}, ${JSON.stringify(resolved.domMatch?.text ?? resolved.element.text ?? null)})`;
          const armed = yield* Effect.tryPromise({
            try: () => driver.domChannel?.evaluate<boolean>(armScript) ?? Promise.resolve(false),
            catch: () => false,
          }).pipe(
            Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
            Effect.orElseSucceed(() => false),
          );

          yield* timedPhase("dispatch", performPointer(x, y, resolved));

          if (armed) {
            const domCh = driver.domChannel!;
            const checkScript = `(() => {
                    const m = Boolean(window.__spanaTapMissed);
                    if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
                    delete window.__spanaTapMissed;
                    return m;
                  })()`;
            const missed = yield* Effect.tryPromise({
              try: () =>
                hasEvaluateFast(domCh)
                  ? domCh.evaluateFast<boolean>(checkScript)
                  : domCh.evaluate<boolean>(checkScript),
              catch: () => false,
            }).pipe(
              Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
              Effect.orElseSucceed(() => false),
            );

            if (missed) {
              if (Date.now() < deadline && attempts < 20) {
                yield* Effect.sleep(Duration.millis(25));
                continue;
              }
              return yield* new DriverError({
                message: `Element moved before ${actionLabel} could land (suppressed misdirected click after ${attempts} attempt(s) within ${totalTimeout}ms) — selector: ${formatSelector(selector)}`,
              });
            }
          }
        } else {
          yield* timedPhase("dispatch", performPointer(x, y, resolved));
        }
        yield* timedPhase("settle", afterMutation());
        return true;
      }
    });

  return {
    tap: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.asVoid(
        runGuardedPointerAction(selector, opts, "tap", (x, y) => driver.tapAtCoordinate(x, y), {
          allowDomTap: true,
        }),
      ),

    tapXY: (x: number, y: number): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        yield* driver.tapAtCoordinate(x, y);
        yield* afterMutation();
      }),

    doubleTap: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.asVoid(
        runGuardedPointerAction(selector, opts, "doubleTap", (x, y) =>
          driver.domChannel && driver.doubleTapAtCoordinate
            ? driver.doubleTapAtCoordinate(x, y)
            : Effect.gen(function* () {
                yield* driver.tapAtCoordinate(x, y);
                yield* Effect.sleep(Duration.millis(200));
                yield* driver.tapAtCoordinate(x, y);
              }),
        ),
      ),

    longPress: (
      selector: ExtendedSelector,
      duration: number = 1000,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.asVoid(
        runGuardedPointerAction(selector, opts, "longPress", (x, y) =>
          driver.longPressAtCoordinate(x, y, duration),
        ),
      ),

    longPressXY: (
      x: number,
      y: number,
      duration: number = 1000,
    ): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        yield* driver.longPressAtCoordinate(x, y, duration);
        yield* afterMutation();
      }),

    inputText: (text: string): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        const delay = config.typingDelay;
        if (delay && delay > 0) {
          yield* Effect.forEach(
            splitGraphemes(text),
            (segment) =>
              driver.inputText(segment).pipe(Effect.andThen(Effect.sleep(Duration.millis(delay)))),
            { concurrency: 1, discard: true },
          );
        } else {
          yield* driver.inputText(text);
        }
        yield* afterMutation();
      }),

    /**
     * Hover the pointer over an actionable element (moves pointer to its center).
     */
    hover: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        const mergedOpts: WaitOptions = {
          ...defaults,
          ...opts,
          platform: opts?.platform ?? config.platform,
        };
        const resolved = yield* waitForResolvedElementResult(
          driver,
          selector,
          parse,
          true,
          mergedOpts,
          cache,
        );
        const { x, y } =
          resolved.domMatch?.clickPoint &&
          (!resolved.webViewFrame ||
            (resolved.webViewFrame.x === 0 &&
              resolved.webViewFrame.y === 0 &&
              config.platform !== "ios" &&
              config.platform !== "android"))
            ? resolved.domMatch.clickPoint
            : centerOf(resolved.element);
        if (driver.hoverAtCoordinate) {
          yield* driver.hoverAtCoordinate(x, y);
        } else if (config.platform === "web") {
          yield* driver.evaluate(
            `(() => {
              const el = document.elementFromPoint(${x}, ${y});
              if (!el) return undefined;
              const init = { bubbles: true, cancelable: true, composed: true, clientX: ${x}, clientY: ${y} };
              try { el.dispatchEvent(new PointerEvent("pointerover", init)); } catch {}
              try { el.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false })); } catch {}
              try { el.dispatchEvent(new MouseEvent("mouseover", init)); } catch {}
              try { el.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false })); } catch {}
              try { el.dispatchEvent(new MouseEvent("mousemove", init)); } catch {}
            })()`,
          );
        } else {
          return yield* new DriverError({
            message: "hover() is not supported on this driver/platform",
          });
        }
        yield* afterMutation();
        return undefined;
      }),

    /**
     * Atomic 1-round-trip form fill: on web/DOM channels, waits for actionability,
     * focuses, clears, sets the React/Vue-safe value, verifies the value survived
     * React re-render/remount, and retries up to 3x. For contenteditable editors
     * (TipTap/ProseMirror/Lexical/Slate) or stubborn controlled inputs, falls back
     * seamlessly to native tap + SelectAll + Backspace + keyboard input.
     */
    fill: (
      selector: ExtendedSelector,
      text: string,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        const fillStart = Date.now();
        const domChannel = driver.domChannel;
        if (
          !isSystemUISelector(selector) &&
          !isRelativeSelectorLike(selector) &&
          domChannel?.isConnected() &&
          domChannel.fillDom
        ) {
          const verifyDelayMs = opts?.fillVerifyMs ?? defaults?.fillVerifyMs;
          const fillAttempt = yield* Effect.result(
            Effect.tryPromise({
              try: () =>
                domChannel.fillDom!(selector, text, {
                  timeoutMs: timeout,
                  ...ifDefined(verifyDelayMs, (v) => ({ verifyDelayMs: v })),
                }),
              catch: (e) =>
                new DriverError({ message: `DOM fill failed: ${formatUnknownError(e)}` }),
            }),
          );
          if (Result.isSuccess(fillAttempt) && fillAttempt.success) {
            yield* afterMutation();
            return undefined;
          }

          // Contenteditable editors (TipTap/ProseMirror/Lexical) need real keyboard input. As in
          // Playwright: focus, select the contents, insertText — no pointer action, so an editor
          // under a popover is filled too.
          const editable = yield* Effect.tryPromise({
            try: () => domChannel.evaluate<string>(buildDomSelectEditableContentsScript(selector)),
            catch: () => null,
          }).pipe(
            Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
            Effect.orElseSucceed(() => null),
          );
          if (editable === "selected") {
            if (text.length > 0) yield* driver.inputText(text);
            else yield* driver.pressKey("Delete");
            yield* afterMutation();
            return undefined;
          }

          // Fallback for stubborn React controlled inputs that rejected/reset synthetic DOM writes
          // (and editors the script above could not reach): check if an actionable element is
          // actually present, then tap + SelectAll + Backspace + inputText.
          const remaining = Math.max(50, timeout - (Date.now() - fillStart));
          const fallbackEl = yield* Effect.result(
            waitForActionElement(
              driver,
              selector,
              parse,
              {
                ...defaults,
                ...opts,
                timeout: Math.min(remaining, 1500),
                platform: opts?.platform ?? config.platform,
              },
              cache,
            ),
          );
          if (Result.isSuccess(fallbackEl)) {
            const { x, y } = centerOf(fallbackEl.success);
            yield* driver.tapAtCoordinate(x, y);
            const selectAllKey = process.platform === "darwin" ? "Meta+a" : "Control+a";
            yield* Effect.result(driver.pressKey(selectAllKey));
            yield* Effect.result(driver.pressKey("Backspace"));
            if (text.length > 0) {
              yield* driver.inputText(text);
            }
            yield* afterMutation();
            return undefined;
          }

          const actionDiag = yield* Effect.tryPromise({
            try: () =>
              domChannel.evaluate<{
                found?: boolean;
                visible?: boolean;
                enabled?: boolean;
                obstructedBy?: string;
              }>(buildDomActionabilityDiagScript(selector)),
            catch: () => null,
          }).pipe(
            Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
            Effect.orElseSucceed(() => null),
          );

          if (actionDiag?.found && actionDiag.visible && actionDiag.enabled === false) {
            return yield* new ElementNotFoundError({
              message: `Element is disabled (not fillable within ${timeout}ms) — selector: ${formatSelector(selector)}`,
              selector,
              timeoutMs: timeout,
            });
          }
          // Only the tap fallback (a value the DOM write could not keep) needs the target hittable.
          if (actionDiag?.found && actionDiag.obstructedBy) {
            return yield* new ElementNotFoundError({
              message: `Element is covered by ${actionDiag.obstructedBy} (not fillable within ${timeout}ms) — selector: ${formatSelector(selector)}`,
              selector,
              timeoutMs: timeout,
            });
          }

          return yield* new ElementNotFoundError({
            message: `Element not fillable within ${timeout}ms — selector: ${formatSelector(selector)}`,
            selector,
            timeoutMs: timeout,
          });
        }

        // Native mobile fallback: tap to focus (skip if already focused), then replace or type text
        const element = yield* waitForActionElement(
          driver,
          selector,
          parse,
          { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
          cache,
        );
        if (element.focused !== true) {
          const { x, y } = centerOf(element);
          yield* driver.tapAtCoordinate(x, y);
        }
        if (driver.replaceFocusedText) {
          yield* driver.replaceFocusedText(text);
        } else {
          yield* driver.inputText(text);
        }
        yield* afterMutation();
        return undefined;
      }),

    pressKey: (key: string): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        yield* driver.pressKey(key);
        cache.invalidate();
      }),

    check: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        const totalTimeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        const deadline = Date.now() + totalTimeout;
        const clicked = yield* runGuardedPointerAction(
          selector,
          opts,
          "check",
          (x, y) => driver.tapAtCoordinate(x, y),
          {
            shouldSkip: (el) => el.checked === true || el.attributes?.["aria-checked"] === "true",
          },
        );
        if (!clicked) return undefined;
        const verifyTimeout = Math.max(500, deadline - Date.now());
        yield* assertions.assertChecked(selector, { ...opts, timeout: verifyTimeout }, false).pipe(
          Effect.catchTag("TextMismatchError", () =>
            Effect.fail(
              new DriverError({
                message: `check() clicked element but it did not become checked within ${verifyTimeout}ms — selector: ${formatSelector(selector)}`,
              }),
            ),
          ),
        );
        return undefined;
      }),

    uncheck: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        const totalTimeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        const deadline = Date.now() + totalTimeout;
        const clicked = yield* runGuardedPointerAction(
          selector,
          opts,
          "uncheck",
          (x, y) => driver.tapAtCoordinate(x, y),
          {
            shouldSkip: (el) =>
              !(el.checked === true || el.attributes?.["aria-checked"] === "true"),
          },
        );
        if (!clicked) return undefined;
        const verifyTimeout = Math.max(500, deadline - Date.now());
        yield* assertions.assertChecked(selector, { ...opts, timeout: verifyTimeout }, true).pipe(
          Effect.catchTag("TextMismatchError", () =>
            Effect.fail(
              new DriverError({
                message: `uncheck() clicked element but it remained checked after ${verifyTimeout}ms — selector: ${formatSelector(selector)}`,
              }),
            ),
          ),
        );
        return undefined;
      }),

    blur: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        if (
          !isRelativeSelectorLike(selector) &&
          !isSystemUISelector(selector) &&
          driver.domChannel?.isConnected()
        ) {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
          const deadline = Date.now() + timeout;
          const script = `(() => {
            const el = ${buildDomFindElementScript(selector)};
            if (el && typeof el.blur === "function") { el.blur(); return true; }
            return false;
          })()`;
          while (true) {
            const ok = yield* Effect.tryPromise({
              try: () => driver.domChannel?.evaluate<boolean>(script) ?? Promise.resolve(false),
              catch: () => false,
            }).pipe(
              Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
              Effect.orElseSucceed(() => false),
            );
            if (ok) {
              yield* afterMutation();
              return undefined;
            }
            if (Date.now() >= deadline) break;
            yield* Effect.sleep(Duration.millis(Math.min(pollInterval, 100)));
          }
        }
        yield* waitForResolvedElementResult(
          driver,
          selector,
          parse,
          false,
          { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
          cache,
        );
        if (!isRelativeSelectorLike(selector) && !isSystemUISelector(selector)) {
          const script = `(() => {
            const el = ${buildDomFindElementScript(selector)};
            if (el && typeof el.blur === "function") { el.blur(); return true; }
            if (document.activeElement && typeof document.activeElement.blur === "function") {
              document.activeElement.blur();
              return true;
            }
            return false;
          })()`;
          yield* driver.evaluate<boolean>(script).pipe(
            Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
            Effect.orElseSucceed(() => false),
          );
        }
        yield* afterMutation();
        return undefined;
      }),

    selectOption: (
      selector: ExtendedSelector,
      option: SelectOptionInput,
      opts?: WaitOptions,
    ): Effect.Effect<string[], ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        yield* waitForResolvedElementResult(
          driver,
          selector,
          parse,
          true,
          { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
          cache,
        );
        if (isRelativeSelectorLike(selector) || isSystemUISelector(selector)) {
          return yield* new DriverError({
            message: "selectOption() requires a DOM selector targeting a <select> element",
          });
        }
        const script = buildDomSelectOptionScript(selector, option);
        const effectiveTimeout = opts?.timeout ?? defaults?.timeout ?? 10_000;
        const deadline = Date.now() + effectiveTimeout;
        let res: { ok: boolean; selected?: string[]; error?: string } | undefined;
        while (true) {
          res = driver.domChannel?.isConnected()
            ? yield* Effect.tryPromise({
                try: () =>
                  driver.domChannel!.evaluate<{ ok: boolean; selected?: string[]; error?: string }>(
                    script,
                  ),
                catch: (e) =>
                  new DriverError({ message: `selectOption() failed: ${formatUnknownError(e)}` }),
              })
            : yield* driver.evaluate<{ ok: boolean; selected?: string[]; error?: string }>(script);
          if (res?.ok) break;
          const retryable =
            res?.error !== undefined &&
            (res.error.startsWith("Option not found") || res.error === "Select element not found");
          if (!retryable || Date.now() >= deadline) break;
          yield* Effect.sleep(Duration.millis(50));
        }
        if (!res?.ok) {
          return yield* new DriverError({
            message: `selectOption() failed for ${formatSelector(selector)}: ${res?.error ?? "unknown error"}`,
          });
        }
        yield* afterMutation();
        return res.selected ?? [];
      }),

    focus: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        // Match Playwright's focus() semantics: on web DOM channels, focus requires the element
        // to be attached (even if opacity:0 or hover-revealed) rather than strictly visible.
        if (
          !isRelativeSelectorLike(selector) &&
          !isSystemUISelector(selector) &&
          driver.domChannel?.isConnected()
        ) {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
          const deadline = Date.now() + timeout;
          const script = buildDomFocusScript(selector);
          const channel = driver.domChannel;
          while (true) {
            const ok = yield* Effect.tryPromise({
              try: () =>
                channel.focusDom ? channel.focusDom(selector) : channel.evaluate<boolean>(script),
              catch: () => false,
            }).pipe(
              Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
              Effect.orElseSucceed(() => false),
            );
            if (ok) {
              yield* afterMutation();
              return undefined;
            }
            if (Date.now() >= deadline) break;
            yield* Effect.sleep(Duration.millis(Math.min(pollInterval, 100)));
          }
          // Inside a frame the fallback below would tap a point that may be off-screen (1.32).
          if (
            channel.focusDom &&
            typeof selector === "object" &&
            selector !== null &&
            "frame" in selector &&
            selector.frame
          ) {
            return yield* new DriverError({
              message: `focus() could not focus the element inside the frame within ${timeout}ms — selector: ${formatSelector(selector)}`,
            });
          }
        }
        const resolved = yield* waitForResolvedElementResult(
          driver,
          selector,
          parse,
          false,
          { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
          cache,
        );
        if (!isRelativeSelectorLike(selector) && !isSystemUISelector(selector)) {
          const script = buildDomFocusScript(selector);
          const ok = yield* driver.evaluate<boolean>(script).pipe(
            Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
            Effect.orElseSucceed(() => false),
          );
          if (ok) {
            yield* afterMutation();
            return undefined;
          }
        }
        const { x, y } =
          resolved.domMatch?.clickPoint &&
          (!resolved.webViewFrame ||
            (resolved.webViewFrame.x === 0 &&
              resolved.webViewFrame.y === 0 &&
              config.platform !== "ios" &&
              config.platform !== "android"))
            ? resolved.domMatch.clickPoint
            : centerOf(resolved.element);
        yield* driver.tapAtCoordinate(x, y);
        yield* afterMutation();
        return undefined;
      }),

    dragTo: (
      source: ExtendedSelector,
      target: ExtendedSelector,
      opts?: WaitOptions & { steps?: number },
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.gen(function* () {
        const merged = { ...defaults, ...opts, platform: opts?.platform ?? config.platform };
        const src = yield* waitForActionElement(driver, source, parse, merged, cache);
        const dst = yield* waitForActionElement(driver, target, parse, merged, cache);
        const from = centerOf(src);
        const to = centerOf(dst);
        if (driver.dragAndDrop) {
          yield* driver.dragAndDrop(from.x, from.y, to.x, to.y, opts?.steps ?? 10);
        } else {
          yield* driver.swipe(from.x, from.y, to.x, to.y, 400);
        }
        yield* afterMutation();
      }),

    hideKeyboard: (): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        yield* driver.hideKeyboard;
        cache.invalidate();
      }),

    dismissKeyboard: (opts?: DismissKeyboardOptions): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        const strategy = opts?.strategy ?? DEFAULT_DISMISS_KEYBOARD_STRATEGY;
        if (strategy === "driver") {
          return yield* dismissKeyboardWithDriver();
        }
        if (strategy === "back") {
          return yield* dismissKeyboardWithBack();
        }

        const platform = (yield* driver.getDeviceInfo).platform;
        const hideKeyboardResult = yield* Effect.result(driver.hideKeyboard);
        if (Result.isSuccess(hideKeyboardResult)) {
          yield* afterMutation();
          return undefined;
        }

        if (platform === "android") {
          const backResult = yield* Effect.result(driver.back);
          if (Result.isSuccess(backResult)) {
            yield* afterMutation();
            return undefined;
          }

          return yield* new DriverError({
            message: `dismissKeyboard() failed with strategy "auto" on android. hideKeyboard(): ${hideKeyboardResult.failure.message}. back(): ${backResult.failure.message}`,
          });
        }

        return yield* new DriverError({
          message: `dismissKeyboard() failed with strategy "auto" on ${platform}. hideKeyboard(): ${hideKeyboardResult.failure.message}`,
        });
      }),

    swipe: (direction: Direction, opts?: { duration?: number }): Effect.Effect<void, DriverError> =>
      swipeEffect(direction, opts),

    scroll: (direction: Direction): Effect.Effect<void, DriverError> => scrollEffect(direction),

    scrollUntilVisible: (
      selector: ExtendedSelector,
      opts?: ScrollUntilVisibleOptions,
    ): Effect.Effect<void, ElementNotFoundError | DriverError> =>
      Effect.gen(function* () {
        const searchDirection = opts?.direction ?? DEFAULT_SCROLL_SEARCH_DIRECTION;
        const gestureDirection = gestureDirectionForSearch(searchDirection);
        const maxScrolls = Math.max(0, opts?.maxScrolls ?? DEFAULT_MAX_SCROLLS);
        const totalTimeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        const deadline = Date.now() + totalTimeout;
        let scrollCount = 0;

        const domChannel = driver.domChannel;
        const webDomSelector: Selector | undefined =
          (config.platform === "web" || !config.platform) &&
          !isSystemUISelector(selector) &&
          !isRelativeSelectorLike(selector) &&
          domChannel?.isConnected()
            ? selector
            : undefined;

        const isRectInViewport = (m: {
          rect: { x: number; y: number; width: number; height: number };
          viewportWidth?: number;
          viewportHeight?: number;
        }): boolean => {
          const vpW = m.viewportWidth || 0;
          const vpH = m.viewportHeight || 0;
          if (vpW <= 0 || vpH <= 0) return true;
          const r = m.rect;
          return (
            r.width > 0 &&
            r.height > 0 &&
            r.x + r.width > 0 &&
            r.y + r.height > 0 &&
            r.x < vpW &&
            r.y < vpH
          );
        };

        const probeVisibleInViewport = (): Effect.Effect<boolean, DriverError> =>
          Effect.gen(function* () {
            if (webDomSelector !== undefined && domChannel) {
              const matches = yield* Effect.tryPromise({
                try: () => domChannel.query(webDomSelector),
                catch: (err) =>
                  isNonRetryableDomError(err)
                    ? new DriverError({
                        message: Predicate.isError(err) ? err.message : String(err),
                      })
                    : null,
              }).pipe(
                Effect.catchIf(
                  (err): err is null => !Schema.is(DriverError)(err),
                  () => Effect.succeed(null),
                ),
              );
              if (matches) {
                const visibleMatches = matches.filter((m) => m.visible);
                if (visibleMatches.length === 0) return false;
                if (visibleMatches.some(isRectInViewport)) return true;
                if (domChannel.scrollIntoView) {
                  const scrolled = yield* Effect.tryPromise({
                    try: () => domChannel.scrollIntoView?.(webDomSelector) ?? Promise.resolve(null),
                    catch: () => null,
                  }).pipe(
                    Effect.tapError((error) =>
                      Effect.logDebug(`coordinator fallback: ${String(error)}`),
                    ),
                    Effect.orElseSucceed(() => null),
                  );
                  if (scrolled && scrolled.visible && isRectInViewport(scrolled)) {
                    return true;
                  }
                }
                return false;
              }
            }
            return yield* probeVisible(selector, opts);
          });

        while (scrollCount <= maxScrolls && Date.now() <= deadline) {
          const found = yield* probeVisibleInViewport();
          if (found) {
            return undefined;
          }

          if (scrollCount === maxScrolls) {
            break;
          }

          yield* scrollEffect(gestureDirection);
          scrollCount += 1;
        }

        return yield* new ElementNotFoundError({
          message: `Element not found after ${scrollCount} scroll(s) toward ${searchDirection} — selector: ${formatSelector(selector)}`,
          selector,
          timeoutMs: totalTimeout,
        });
      }),

    backUntilVisible: (
      selector: ExtendedSelector,
      opts?: BackUntilVisibleOptions,
    ): Effect.Effect<void, ElementNotFoundError | DriverError> =>
      Effect.gen(function* () {
        const maxBacks = Math.max(0, opts?.maxBacks ?? DEFAULT_MAX_BACKS);
        const totalTimeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        const deadline = Date.now() + totalTimeout;
        let backCount = 0;

        while (backCount <= maxBacks && Date.now() <= deadline) {
          const found = yield* probeVisible(selector, opts);
          if (found) {
            return undefined;
          }

          if (backCount === maxBacks) {
            break;
          }

          const backResult = yield* Effect.result(driver.back);
          if (Result.isFailure(backResult)) {
            return yield* new DriverError({
              message: `backUntilVisible() failed on back attempt ${backCount + 1}: ${backResult.failure.message}`,
            });
          }

          yield* afterMutation();
          backCount += 1;
        }

        return yield* new ElementNotFoundError({
          message: `Element not found after ${backCount} back action(s) — selector: ${formatSelector(selector)}. If this screen uses an in-app close or back control, tap that element instead of relying on system back.`,
          selector,
          timeoutMs: totalTimeout,
        });
      }),

    pinch: (
      selector: ExtendedSelector,
      opts?: { scale?: number; duration?: number } & WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      scaleGesture("pinch", selector, opts),

    zoom: (
      selector: ExtendedSelector,
      opts?: { scale?: number; duration?: number } & WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      scaleGesture("zoom", selector, opts),

    multiTouch: (sequences: TouchSequence[]): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        if (!driver.multiTouch) {
          return yield* new DriverError({
            message: "multiTouch() is only supported on mobile platforms (Android/iOS)",
          });
        }
        yield* driver.multiTouch(sequences);
        yield* afterMutation();
        return undefined;
      }),

    ...assertions,
  };
}
