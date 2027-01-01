import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  filterViolations,
  formatViolationSummary,
  isFocusable,
  normalizeRole,
  type AccessibilityViolation,
} from "../core/accessibility-audit.js";
import { ifDefined, optionalItems, whenObj } from "../core/compact.js";
import { Duration, Effect, Predicate, Result } from "effect";
import type { RawDriverService, TouchSequence } from "../drivers/raw-driver.js";
import type { Element } from "../schemas/element.js";
import type {
  ExtendedSelector,
  ObjectSelector,
  Platform,
  Selector,
  SelectorModifiers,
  TapMode,
} from "../schemas/selector.js";
import {
  domMatchToElement,
  type DomWaitForMatchOptions,
  type SelectOptionInput,
} from "../channels/dom-channel.js";
import {
  DriverError,
  ElementNotFoundError,
  TextMismatchError,
  WaitTimeoutError,
} from "../errors.js";
import { runEffectPromise } from "../effect/runtime.js";
import { splitGraphemes } from "../core/graphemes.js";
import { addStepTiming } from "../core/step-timing.js";
import type { VirtualClockConfig } from "../schemas/config.js";
import { centerOf, findElements, formatSelector } from "./element-matcher.js";
import {
  waitForActionElement,
  waitForElement,
  waitForNotVisible,
  waitForResolvedElementResult,
  type WaitOptions,
} from "./auto-wait.js";
import { isNonRetryableDomError, resolveElementAcrossChannels } from "./channel-resolver.js";
import {
  createHierarchyCache,
  type HierarchyCacheConfig,
  type HierarchyCache,
} from "./hierarchy-cache.js";
import {
  assertAttachedEffect,
  assertCountEffect,
  countElementsEffect,
  formatAttributeMismatchError,
  getConnectedDomChannel,
  hasFrameSelector,
  isCheckedElement,
  isDomSelector,
  isRelativeSelectorLike,
  isWebPlatform,
  pickLastPreferVisible,
  pollUntilMatchEffect,
  tryDomQuery,
  waitForDomMatch,
  waitForTitleEffect,
  waitForUrlEffect,
  type PollMatchResult,
  type UrlExpectation,
} from "./coordinator-assertions.js";
import {
  blurElementEffect,
  fillElementEffect,
  focusElementEffect,
  runGuardedPointerActionEffect,
  scrollUntilVisibleEffect,
  selectOptionEffect,
} from "./coordinator-actions.js";

export type Direction = "up" | "down" | "left" | "right";

/** What `waitForURL` / `expect.toHaveURL` take: a substring or exact URL, a RegExp, or Playwright's `(url: URL) => boolean`. */
export type { UrlExpectation };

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

interface AxeModuleState {
  cachedSource: string | null;
  warnedObscura: boolean;
}

const axeModuleState: AxeModuleState = { cachedSource: null, warnedObscura: false };

function resolveAxeModulePath(): string {
  try {
    return fileURLToPath(import.meta.resolve("axe-core/axe.min.js"));
  } catch {
    try {
      return fileURLToPath(import.meta.resolve("axe-core/axe.js"));
    } catch (cause) {
      throw new Error(
        'Accessibility audits (toPassAccessibilityAudit / auditAccessibility) require the optional "axe-core" add-on. Install it with: npm install axe-core',
        { cause },
      );
    }
  }
}

export async function loadCachedAxeSource(): Promise<string> {
  if (axeModuleState.cachedSource !== null) return axeModuleState.cachedSource;
  const axePath = resolveAxeModulePath();
  axeModuleState.cachedSource = readFileSync(axePath, "utf-8");
  return axeModuleState.cachedSource;
}

function toPlatform(value: string): Platform {
  switch (value) {
    case "android":
    case "ios":
    case "harmonyos":
    case "web":
    case "electron":
    case "electrobun":
    case "macos":
    case "windows":
    case "linux":
    case "wasm":
    case "tvos":
    case "android-tv":
      return value;
    default:
      return "web";
  }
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
    return Object.assign({}, selector, modifiers, {
      anyOf: selector.anyOf.map((s) => withIncludeHiddenSelector(s)),
      includeHidden: true,
    });
  }
  if ("allOf" in selector) {
    return Object.assign({}, selector, modifiers, {
      allOf: selector.allOf.map((s) => withIncludeHiddenSelector(s)),
      includeHidden: true,
    });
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
/** Reset the one-time obscura axe warning flag (for tests). */
export function resetObscuraAxeWarningForTest(): void {
  axeModuleState.warnedObscura = false;
}

function maybeWarnObscuraAxeForEngine(webEngine: string | undefined): void {
  if (webEngine === "obscura" && !axeModuleState.warnedObscura) {
    axeModuleState.warnedObscura = true;
    console.warn(
      '[spana] axe-core on engine "obscura" only verifies DOM/ARIA rules — layout-dependent checks (color-contrast, target-size, computed visibility) cannot be trusted without a rendering engine. Run accessibility audits on Chromium for full coverage.',
    );
  }
}

interface TextTreeNode {
  readonly visible?: boolean | undefined;
  readonly text?: string | undefined;
  readonly children?: readonly TextTreeNode[] | undefined;
}

function gestureDirectionForSearch(direction: Direction): Direction {
  const directionMap: Record<Direction, Direction> = {
    up: "down",
    down: "up",
    left: "right",
    right: "left",
  };
  return directionMap[direction];
}

function normalizeWhitespace(s: string): string {
  return s.replaceAll(/[\s\u00a0\u202f]+/g, " ").trim();
}

const isolatedRegexes = new WeakMap<RegExp, RegExp>();

function testIsolatedRegex(pattern: RegExp, value: string): boolean {
  let isolated = isolatedRegexes.get(pattern);
  if (!isolated) {
    isolated = new RegExp(pattern.source, pattern.flags);
    isolatedRegexes.set(pattern, isolated);
  }
  isolated.lastIndex = 0;
  return isolated.test(value);
}

function collectContainerText(el: TextTreeNode): string {
  if (el.text) return el.text;
  const parts: string[] = [];
  const stack: TextTreeNode[] = [...optionalItems(el.children)].toReversed();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || node.visible === false) continue;
    if (node.text) parts.push(node.text);
    if (node.children && node.children.length > 0) {
      stack.push(...node.children.toReversed());
    }
  }
  return parts.join(" ").trim();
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

export interface CoordinatorConfig {
  parse: HierarchyParser;
  defaults?: WaitOptions;
  screenWidth?: number | undefined;
  screenHeight?: number | undefined;
  /** Pause after each action (tap, scroll) to let the UI settle. */
  waitForIdleTimeout?: number | undefined;
  /** Delay between each character when typing. */
  typingDelay?: number | undefined;
  /** Hierarchy cache TTL in ms. Default: 100. Set to 0 to disable caching. */
  hierarchyCacheTtl?: number | undefined;
  /** Default output directory for screenshot diffs. */
  outputDir?: string;
  /** Default tap mode ("native" real touch, or "dom" fast synthetic click). */
  tapMode?: TapMode | undefined;
  /** Platform hint for DOM-to-screen coordinate conversion. */
  platform?: Platform;
  /** Effective web engine when known (e.g. `"obscura"`), used for non-rendering fidelity warnings. */
  webEngine?: "playwright" | "cdp" | "lightpanda" | "obscura" | "bidi" | undefined;
  /** `defaults.virtualClock`: start flows with a running page clock. */
  virtualClock?: VirtualClockConfig | undefined;
}

export function createCoordinator<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  config: CoordinatorConfig,
) {
  const { parse, defaults } = config;

  const cacheConfig: HierarchyCacheConfig = {
    ...ifDefined(config.hierarchyCacheTtl, (value) => ({ hierarchyCacheTtl: value })),
  };
  const cache: HierarchyCache = createHierarchyCache(cacheConfig);

  const idleWait = (): Effect.Effect<void> => {
    const ms = config.waitForIdleTimeout;
    if (!ms || ms <= 0) return Effect.void;
    if (driver.waitForNativeIdle) {
      return driver.waitForNativeIdle(ms).pipe(Effect.ignore);
    }
    return Effect.sleep(Duration.millis(ms));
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

  // app.setViewport can change the dimensions after the coordinator starts.
  const readViewport = Effect.gen(function* () {
    if (isWebPlatform(config.platform)) {
      const vp = yield* driver
        .evaluate<[number, number]>("[window.innerWidth, window.innerHeight]")
        .pipe(
          Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
          Effect.orElseSucceed(() => undefined),
        );
      if (Array.isArray(vp) && vp[0] > 0 && vp[1] > 0) return vp;
    }
    return [config.screenWidth ?? 1280, config.screenHeight ?? 720] as const;
  });

  const scrollEffect = (direction: Direction): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      const [w, h] =
        config.platform === "web" && driver.mouseWheel
          ? yield* readViewport
          : ([config.screenWidth ?? 1080, config.screenHeight ?? 1920] as const);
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
    requireTapPoint = false,
  ): Effect.Effect<boolean, DriverError> =>
    Effect.gen(function* () {
      cache.invalidate();
      const connected = getConnectedDomChannel(driver, selector);
      if (connected) {
        const matches = yield* tryDomQuery(connected.domChannel, connected.domSelector);
        if (matches) {
          return matches.some((m) => m.visible);
        }
      }
      const probeTimeout = opts?.probeTimeout ?? 0; // one poll, no sleep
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
        // A relative selector uses the hierarchy. Its visible flag includes
        // offscreen DOM nodes, but the next tap is sent to the node's centre.
        if (requireTapPoint) {
          const [width, height] = yield* readViewport;
          const b = result.success.bounds;
          const x = b.x + b.width / 2;
          const y = b.y + b.height / 2;
          return b.width > 0 && b.height > 0 && x >= 0 && x < width && y >= 0 && y < height;
        }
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
      if (isRelativeSelectorLike(selector)) {
        const found = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
          forAction: false,
          ...ifDefined(config.platform, (defined) => ({ platform: defined })),
        });
        return found ? [found.element.bounds] : [];
      }
      const connected = getConnectedDomChannel(driver, selector);
      if (connected) {
        const matches = yield* tryDomQuery(connected.domChannel, connected.domSelector);
        if (matches) {
          return matches.filter((m) => m.visible).map((m) => domMatchToElement(m).bounds);
        }
      }
      const root = parse(yield* driver.dumpHierarchy);
      return findElements(root, selector)
        .filter((el) => el.visible !== false)
        .map((el) => el.bounds);
    });

  const runDomMatchPromise = async (
    selector: ExtendedSelector,
    opts: WaitOptions | undefined,
    domMatchSpec: Omit<DomWaitForMatchOptions, "timeoutMs">,
    negate: boolean,
    formatError: (
      actual: string | undefined,
      timeout: number,
    ) => { message: string; expected: string },
    fallback: () => Effect.Effect<
      void,
      ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
    >,
  ): Promise<void> => {
    const domChannel = driver.domChannel;
    const platform = opts?.platform ?? config.platform;
    const failFast = Boolean(opts?.failFastWhenIdle ?? defaults?.failFastWhenIdle);
    if (
      !failFast &&
      isWebPlatform(platform) &&
      domChannel?.isConnected() &&
      domChannel.waitForMatch &&
      isDomSelector(selector)
    ) {
      const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
      const deadline = Date.now() + timeout;
      let lastActual: string | undefined;
      let lastError: string | undefined;
      let sawResult = false;
      try {
        const res = await domChannel.waitForMatch(selector, {
          ...domMatchSpec,
          ...whenObj(negate, { negate: true }),
          timeoutMs: Math.max(10, timeout),
        });
        if (res.matched) return;
        sawResult = true;
        lastActual = res.actual;
      } catch (err) {
        const msg = Predicate.isError(err) ? err.message : String(err);
        if (isNonRetryableDomError(err) || /context closed/i.test(msg)) {
          throw new DriverError({ message: msg });
        }
        lastError = msg;
      }
      if (sawResult && Date.now() >= deadline) {
        const err = formatError(lastActual, timeout);
        throw new TextMismatchError({
          message: err.message,
          expected: err.expected,
          actual: lastActual,
          selector,
        });
      }
      if (lastError && /Iframe matching .* not found/i.test(lastError)) {
        const err = formatError(lastActual, timeout);
        throw new TextMismatchError({
          message: `${err.message} (${lastError})`,
          expected: err.expected,
          actual: lastActual,
          selector,
        });
      }
    }
    return runEffectPromise(fallback());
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
    pollUntilMatchEffect({
      driver,
      parse,
      cache,
      defaults,
      configPlatform: config.platform,
      selector,
      opts,
      check,
      formatError,
      domMatchSpec,
      negate,
    });

  interface KeyboardProbe {
    readonly supported: boolean;
    readonly shown?: boolean;
    readonly error?: DriverError;
  }

  const probeKeyboardShown = (): Effect.Effect<KeyboardProbe> =>
    Effect.gen(function* () {
      if (!driver.isKeyboardShown) return { supported: false };
      const result = yield* Effect.result(driver.isKeyboardShown);
      if (Result.isSuccess(result)) {
        return { supported: true, shown: result.success };
      }
      return { supported: true, error: result.failure };
    });

  const KEYBOARD_DISMISS_VERIFY_TIMEOUT_MS = 1_000;
  const KEYBOARD_DISMISS_VERIFY_POLL_MS = 100;

  const verifyKeyboardGone = (
    action: "hideKeyboard()" | "back()",
  ): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      const deadline = Date.now() + KEYBOARD_DISMISS_VERIFY_TIMEOUT_MS;
      while (true) {
        const probe = yield* probeKeyboardShown();
        if (!probe.supported || probe.shown === false) return undefined;
        if (probe.shown !== true) {
          const detail = probe.error?.message ?? "unknown probe error";
          return yield* new DriverError({
            message: `${action} succeeded but keyboard dismissal could not be verified: ${detail}`,
          });
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return yield* new DriverError({
            message: `${action} reported success but the keyboard is still visible`,
          });
        }
        yield* Effect.sleep(
          Duration.millis(Math.min(KEYBOARD_DISMISS_VERIFY_POLL_MS, remainingMs)),
        );
      }
    });

  const dismissKeyboardWithDriver = (): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      const initial = yield* probeKeyboardShown();
      if (initial.shown === false) return undefined;
      yield* driver.hideKeyboard;
      yield* afterMutation();
      if (initial.supported) {
        yield* verifyKeyboardGone("hideKeyboard()");
      }
      return undefined;
    });

  const dismissKeyboardWithBack = (): Effect.Effect<void, DriverError> =>
    Effect.gen(function* () {
      const initial = yield* probeKeyboardShown();
      if (initial.shown === false) return undefined;
      if (initial.shown !== true) {
        const detail = initial.supported
          ? (initial.error?.message ?? "unknown probe error")
          : "driver does not expose keyboard visibility";
        return yield* new DriverError({
          message: `keyboard visibility could not be verified, so Back was not pressed: ${detail}`,
        });
      }
      yield* driver.back;
      yield* afterMutation();
      yield* verifyKeyboardGone("back()");
      return undefined;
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
    const axeState = { hasInjectedAxe: false };

    const auditWithAxe = (options: {
      rules?: string[];
      disableRules?: string[];
      tags?: string[];
      targetSelector?: string;
      includeSelectors?: string[];
      excludeSelectors?: string[];
    }): Effect.Effect<AccessibilityViolation[], DriverError> =>
      Effect.promise(() => import("./coordinator-visual.js")).pipe(
        Effect.flatMap(({ runAxeAuditEffect }) =>
          runAxeAuditEffect({
            driver,
            options,
            state: axeState,
            loadAxeSource: loadCachedAxeSource,
            maybeWarnObscura: () => maybeWarnObscuraAxeForEngine(config.webEngine),
          }),
        ),
      );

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
              return { matched: testIsolatedRegex(expected, actual), actual };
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
        countElementsEffect({
          driver,
          parse,
          cache,
          configPlatform: config.platform,
          selector,
          effectiveSelector:
            opts?.includeHidden === true ? withIncludeHiddenSelector(selector) : selector,
          opts,
        }),

      isElementEnabled: (
        selector: ExtendedSelector,
        opts?: WaitOptions & { includeHidden?: boolean },
      ): Effect.Effect<boolean, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        Effect.gen(function* () {
          const connected = opts?.includeHidden
            ? getConnectedDomChannel(driver, selector)
            : undefined;
          if (connected) {
            const target = yield* waitForDomMatch({
              domChannel: connected.domChannel,
              effectiveSelector: withIncludeHiddenSelector(connected.domSelector),
              originalSelector: selector,
              timeout: opts?.timeout ?? defaults?.timeout ?? 5000,
              pollInterval: opts?.pollInterval ?? defaults?.pollInterval ?? 100,
              includeHiddenInWait: true,
              pickMatch: (matches) => matches[matches.length - 1],
            });
            return target.enabled;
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
          const connected = getConnectedDomChannel(driver, selector);
          if (connected) {
            const effectiveSelector = opts?.includeHidden
              ? withIncludeHiddenSelector(connected.domSelector)
              : connected.domSelector;
            const target = yield* waitForDomMatch({
              domChannel: connected.domChannel,
              effectiveSelector,
              originalSelector: selector,
              timeout: opts?.timeout ?? defaults?.timeout ?? 5000,
              pollInterval: opts?.pollInterval ?? defaults?.pollInterval ?? 100,
              includeHiddenInWait: opts?.includeHidden !== false,
              pickMatch: (matches) => pickLastPreferVisible(matches, opts?.includeHidden === false),
            });
            return isCheckedElement(target);
          }
          const element = yield* waitForElement(
            driver,
            selector,
            parse,
            { ...defaults, ...opts, platform: opts?.platform ?? config.platform },
            cache,
          );
          return isCheckedElement(element);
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
            const matched = Predicate.isRegExp(expected)
              ? testIsolatedRegex(expected, actual)
              : actual === expectedStr;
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
            const matched = Predicate.isRegExp(expectedValue)
              ? actual !== undefined && testIsolatedRegex(expectedValue, actual)
              : actual === expectedValue;
            return { matched, actual };
          },
          (actual, timeout) =>
            formatAttributeMismatchError(name, expectedValue, actual, timeout, negate),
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
        assertAttachedEffect({
          driver,
          parse,
          cache,
          defaults,
          configPlatform: config.platform,
          selector,
          opts,
          negate,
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
        return Effect.flatMap(readViewport, ([vpW, vpH]) =>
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
        expectedValue: DomWaitForMatchOptions["expectedValue"],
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
            const entry = Object.entries(el).find(([key]) => key === propertyName);
            const raw: unknown = entry?.[1];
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
            return { matched: testIsolatedRegex(pattern, actual), actual };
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
          const effectiveSelector = opts?.includeHidden
            ? withIncludeHiddenSelector(selector)
            : selector;

          // On web/DOM channels, allow reading attributes from any attached element
          // (including display:none, <input type="hidden">, or zero-size elements without a layout box).
          const connected = getConnectedDomChannel(driver, effectiveSelector);
          if (connected) {
            const target = yield* waitForDomMatch({
              domChannel: connected.domChannel,
              effectiveSelector: connected.domSelector,
              originalSelector: selector,
              timeout: opts?.timeout ?? defaults?.timeout ?? 5000,
              pollInterval: opts?.pollInterval ?? defaults?.pollInterval ?? 100,
              includeHiddenInWait: opts?.includeHidden !== false,
              pickMatch: (matches) =>
                opts?.includeHidden === false
                  ? matches.findLast((m) => m.visible)
                  : matches[matches.length - 1],
            });
            return target.attributes?.[name] ?? null;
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
          threshold?: number | undefined;
          maxDiffPixelRatio?: number | undefined;
          comparisonWorkers?: number | undefined;
          mask?: Array<{ x: number; y: number; width: number; height: number }>;
          maskSelectors?: ExtendedSelector[] | undefined;
          maskColor?: string | undefined;
          fullPage?: boolean | undefined;
          updateBaselines?: boolean | undefined;
          /** What to do when the baseline file does not exist. Default: `"fail"`. */
          missingBaseline?: "write" | "fail" | undefined;
          outputDir?: string;
          baselinesDir?: string | undefined;
        },
      ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
        Effect.promise(() => import("./coordinator-visual.js")).pipe(
          Effect.flatMap(({ assertScreenshotEffect }) =>
            assertScreenshotEffect({
              driver,
              parse,
              defaults,
              configPlatform: config.platform,
              configOutputDir: config.outputDir,
              cache,
              resolveAllBounds,
              selector,
              name,
              flowFilePath,
              flowName,
              platform,
              options,
            }),
          ),
        ),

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
              ? testIsolatedRegex(expected, actual)
              : actual.trim() === expected.trim();
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected accessible name NOT to match ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected accessible name ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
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
              ? testIsolatedRegex(expected, actual)
              : actual.trim() === expected.trim();
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected accessible description NOT to match ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected accessible description ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? "(none)"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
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
              ? testIsolatedRegex(expected, cls)
              : expected
                  .trim()
                  .split(/\s+/)
                  .filter(Boolean)
                  .every((tok) => cls.trim().split(/\s+/).includes(tok));
            return { matched, actual: cls };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected class NOT to match ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected class ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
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
              ? testIsolatedRegex(expected, actual)
              : actual.trim() === expected.trim();
            return { matched, actual };
          },
          (actual, timeout) => ({
            message: negate
              ? `Expected CSS "${property}" NOT to match ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected CSS "${property}" to be ${Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)} but got "${actual ?? ""}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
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
        waitForTitleEffect({
          driver,
          defaults,
          configPlatform: config.platform,
          expected,
          opts,
          negate,
        }),

      assertCount: (
        selector: ExtendedSelector,
        expectedCount: number,
        opts?: WaitOptions & { visible?: boolean },
        negate: boolean = false,
      ): Effect.Effect<void, TextMismatchError | DriverError> =>
        assertCountEffect({
          driver,
          parse,
          cache,
          defaults,
          configPlatform: config.platform,
          selector,
          expectedCount,
          opts,
          negate,
        }),

      waitForURL: (
        expected: UrlExpectation,
        opts?: WaitOptions,
        negate: boolean = false,
      ): Effect.Effect<void, TextMismatchError | DriverError> =>
        waitForUrlEffect({
          driver,
          defaults,
          configPlatform: config.platform,
          expected,
          opts,
          negate,
        }),

      assertFocusable: (
        selector: ExtendedSelector,
        platform: string,
        opts?: WaitOptions,
      ): Effect.Effect<
        void,
        ElementNotFoundError | WaitTimeoutError | TextMismatchError | DriverError
      > =>
        pollUntilMatch(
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
        ),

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
        pollUntilMatch(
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
        ),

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
    runGuardedPointerActionEffect({
      driver,
      parse,
      cache,
      defaults,
      configTapMode: config.tapMode,
      configPlatform: config.platform,
      afterMutation,
      selector,
      opts,
      actionLabel,
      performPointer,
      options,
    });

  const doubleTapAt = (x: number, y: number): Effect.Effect<void, DriverError> =>
    driver.domChannel
      ? driver.doubleTapAtCoordinate(x, y)
      : Effect.gen(function* () {
          yield* driver.tapAtCoordinate(x, y);
          yield* Effect.sleep(Duration.millis(200));
          yield* driver.tapAtCoordinate(x, y);
        });

  const api = {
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

    doubleTapXY: (x: number, y: number): Effect.Effect<void, DriverError> =>
      Effect.gen(function* () {
        yield* doubleTapAt(x, y);
        yield* afterMutation();
      }),

    doubleTap: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      Effect.asVoid(runGuardedPointerAction(selector, opts, "doubleTap", doubleTapAt)),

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
      fillElementEffect({
        driver,
        parse,
        cache,
        defaults,
        configPlatform: config.platform,
        afterMutation,
        selector,
        text,
        opts,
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
      blurElementEffect({
        driver,
        parse,
        cache,
        defaults,
        configPlatform: config.platform,
        afterMutation,
        selector,
        opts,
      }),

    selectOption: (
      selector: ExtendedSelector,
      option: SelectOptionInput,
      opts?: WaitOptions,
    ): Effect.Effect<string[], ElementNotFoundError | WaitTimeoutError | DriverError> =>
      selectOptionEffect({
        driver,
        parse,
        cache,
        defaults,
        configPlatform: config.platform,
        afterMutation,
        selector,
        option,
        opts,
      }),

    focus: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
    ): Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError> =>
      focusElementEffect({
        driver,
        parse,
        cache,
        defaults,
        configPlatform: config.platform,
        afterMutation,
        selector,
        opts,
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

    hideKeyboard: (): Effect.Effect<void, DriverError> => dismissKeyboardWithDriver(),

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
        const hideKeyboardResult = yield* Effect.result(dismissKeyboardWithDriver());
        if (Result.isSuccess(hideKeyboardResult)) {
          return undefined;
        }

        if (platform === "android") {
          const backResult = yield* Effect.result(dismissKeyboardWithBack());
          if (Result.isSuccess(backResult)) {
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
    ): Effect.Effect<void, ElementNotFoundError | DriverError> => {
      const searchDirection = opts?.direction ?? DEFAULT_SCROLL_SEARCH_DIRECTION;
      return scrollUntilVisibleEffect({
        driver,
        defaults,
        configPlatform: config.platform,
        selector,
        searchDirection,
        gestureDirection: gestureDirectionForSearch(searchDirection),
        maxScrolls: Math.max(0, opts?.maxScrolls ?? DEFAULT_MAX_SCROLLS),
        opts,
        probeVisible: (target, wait) =>
          probeVisible(
            target,
            wait,
            isWebPlatform(config.platform) && isRelativeSelectorLike(target),
          ),
        scrollOnce: scrollEffect,
      });
    },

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

  const fastGuardedTap = async (
    selector: ExtendedSelector,
    opts: WaitOptions | undefined,
    mode: "tap" | "check" | "uncheck",
    fallback: () => Effect.Effect<void, ElementNotFoundError | WaitTimeoutError | DriverError>,
  ): Promise<void> => {
    const domChannel = driver.domChannel;
    const tapAt = driver.fastPromise?.tapAtCoordinate;
    const platform = opts?.platform ?? config.platform;
    const effectiveTapMode = opts?.tapMode ?? defaults?.tapMode ?? config.tapMode ?? "native";
    const settle = opts?.settleTimeout ?? defaults?.settleTimeout ?? 0;
    const skipHitTestGuard =
      opts?.force === true || (opts?.checkHitTest ?? defaults?.checkHitTest) === false;
    const failFast = Boolean(opts?.failFastWhenIdle ?? defaults?.failFastWhenIdle);
    if (
      !config.waitForIdleTimeout &&
      !failFast &&
      tapAt &&
      isWebPlatform(platform) &&
      domChannel?.isConnected() &&
      domChannel.waitForSelector &&
      domChannel.supportsInlineTapGuard?.() &&
      isDomSelector(selector) &&
      !hasFrameSelector(selector) &&
      settle === 0 &&
      !skipHitTestGuard &&
      effectiveTapMode !== "dom" &&
      (mode === "tap" || domChannel.waitForMatch !== undefined)
    ) {
      const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
      const deadline = Date.now() + timeout;
      try {
        const matches = await domChannel.waitForSelector(selector, {
          timeoutMs: timeout,
          forAction: true,
          armTapGuard: true,
        });
        const target = matches.findLast((m) => m.visible) ?? matches[matches.length - 1];
        if (target) {
          const checked = isCheckedElement(target);
          if ((mode === "check" && checked) || (mode === "uncheck" && !checked)) {
            await domChannel.checkTapGuard?.().catch(() => false);
            return;
          }
          const pt = target.clickPoint ?? {
            x: target.rect.x + target.rect.width / 2,
            y: target.rect.y + target.rect.height / 2,
          };
          addStepTiming("attempts", 1);
          await tapAt(pt.x, pt.y);
          const missed = (await domChannel.checkTapGuard?.().catch(() => false)) ?? false;
          if (!missed) {
            cache.invalidate();
            if (mode === "check" || mode === "uncheck") {
              const verifyTimeout = Math.max(500, deadline - Date.now());
              const verified = await domChannel.waitForMatch?.(selector, {
                kind: "checked",
                ...whenObj(mode === "uncheck", { negate: true }),
                timeoutMs: verifyTimeout,
              });
              if (!verified?.matched) {
                throw new DriverError({
                  message: `${mode}() clicked element but it did not become ${mode === "check" ? "checked" : "unchecked"} within ${verifyTimeout}ms — selector: ${formatSelector(selector)}`,
                });
              }
            }
            return;
          }
        }
      } catch (err) {
        if (err instanceof DriverError) throw err;
        if (isNonRetryableDomError(err)) {
          throw new DriverError({
            message: Predicate.isError(err) ? err.message : String(err),
          });
        }
      }
    }
    return runEffectPromise(fallback());
  };

  const fast = {
    tap: (selector: ExtendedSelector, opts?: WaitOptions): Promise<void> =>
      fastGuardedTap(selector, opts, "tap", () => api.tap(selector, opts)),

    check: (selector: ExtendedSelector, opts?: WaitOptions): Promise<void> =>
      fastGuardedTap(selector, opts, "check", () => api.check(selector, opts)),

    uncheck: (selector: ExtendedSelector, opts?: WaitOptions): Promise<void> =>
      fastGuardedTap(selector, opts, "uncheck", () => api.uncheck(selector, opts)),

    pressKey: async (key: string): Promise<void> => {
      if (!config.waitForIdleTimeout && driver.fastPromise?.pressKey) {
        await driver.fastPromise.pressKey(key);
        cache.invalidate();
        return;
      }
      return runEffectPromise(api.pressKey(key));
    },
    fill: async (selector: ExtendedSelector, text: string, opts?: WaitOptions): Promise<void> => {
      const failFast = Boolean(opts?.failFastWhenIdle ?? defaults?.failFastWhenIdle);
      if (!config.waitForIdleTimeout && !failFast) {
        const connected = getConnectedDomChannel(driver, selector);
        if (connected?.domChannel.fillDom) {
          const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
          const verifyDelayMs = opts?.fillVerifyMs ?? defaults?.fillVerifyMs;
          try {
            const ok = await connected.domChannel.fillDom(connected.domSelector, text, {
              timeoutMs: timeout,
              ...ifDefined(verifyDelayMs, (value) => ({ verifyDelayMs: value })),
            });
            if (ok) {
              cache.invalidate();
              return;
            }
          } catch (err) {
            if (isNonRetryableDomError(err)) {
              throw new DriverError({
                message: Predicate.isError(err) ? err.message : String(err),
              });
            }
          }
        }
      }
      return runEffectPromise(api.fill(selector, text, opts));
    },

    assertVisible: async (selector: ExtendedSelector, opts?: WaitOptions): Promise<void> => {
      const domChannel = driver.domChannel;
      const platform = opts?.platform ?? config.platform;
      const failFast = Boolean(opts?.failFastWhenIdle ?? defaults?.failFastWhenIdle);
      if (
        !failFast &&
        isWebPlatform(platform) &&
        domChannel?.isConnected() &&
        domChannel.waitForSelector &&
        isDomSelector(selector) &&
        !opts?.force &&
        !(opts?.settleTimeout ?? defaults?.settleTimeout)
      ) {
        const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        try {
          const matches = await domChannel.waitForSelector(selector, {
            timeoutMs: timeout,
            forAction: false,
          });
          if (matches.length > 0) return;
        } catch (err) {
          if (isNonRetryableDomError(err)) {
            throw new DriverError({
              message: Predicate.isError(err) ? err.message : String(err),
            });
          }
        }
      }
      await runEffectPromise(api.assertVisible(selector, opts));
    },

    assertHidden: async (selector: ExtendedSelector, opts?: WaitOptions): Promise<void> => {
      const domChannel = driver.domChannel;
      const platform = opts?.platform ?? config.platform;
      const failFast = Boolean(opts?.failFastWhenIdle ?? defaults?.failFastWhenIdle);
      if (
        !failFast &&
        isWebPlatform(platform) &&
        domChannel?.isConnected() &&
        domChannel.waitForHidden &&
        isDomSelector(selector)
      ) {
        const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        const start = Date.now();
        try {
          const hidden = await domChannel.waitForHidden(selector, { timeoutMs: timeout });
          if (hidden) return;
          if (Date.now() - start >= timeout) {
            throw new WaitTimeoutError({
              message: `Element still visible after ${timeout}ms — selector: ${formatSelector(selector)}`,
              selector,
              timeoutMs: timeout,
            });
          }
        } catch (err) {
          if (err instanceof WaitTimeoutError) throw err;
          const msg = Predicate.isError(err) ? err.message : String(err);
          if (isNonRetryableDomError(err) || /context closed/i.test(msg)) {
            throw new DriverError({ message: msg });
          }
        }
      }
      return runEffectPromise(api.assertHidden(selector, opts));
    },

    assertText: (
      selector: ExtendedSelector,
      expected: string | RegExp,
      opts?: WaitOptions,
      negate = false,
    ): Promise<void> => {
      if (Predicate.isRegExp(expected)) {
        return runDomMatchPromise(
          selector,
          opts,
          { kind: "matchesText", patternSource: expected.source, patternFlags: expected.flags },
          negate,
          (actual, timeout) => ({
            message: negate
              ? `Expected text NOT to match ${expected} but got "${actual ?? "(no text)"}" after ${timeout}ms`
              : `Expected text to match ${expected} but got "${actual ?? "(no text)"}" after ${timeout}ms`,
            expected: negate ? `not ${String(expected)}` : String(expected),
          }),
          () => api.assertText(selector, expected, opts, negate),
        );
      }
      return runDomMatchPromise(
        selector,
        opts,
        { kind: "text", expected },
        negate,
        (actual, timeout) => ({
          message: negate
            ? `Expected text NOT to be "${expected}" after ${timeout}ms`
            : `Expected text "${expected}" but got "${actual ?? "(no text)"}" after ${timeout}ms`,
          expected: negate ? `not ${expected}` : expected,
        }),
        () => api.assertText(selector, expected, opts, negate),
      );
    },

    assertContainsText: (
      selector: ExtendedSelector,
      expected: string,
      opts?: WaitOptions & { ignoreCase?: boolean },
      negate = false,
    ): Promise<void> => {
      const ignoreCase = Boolean(opts?.ignoreCase);
      return runDomMatchPromise(
        selector,
        opts,
        { kind: "containsText", expected, ...whenObj(ignoreCase, { ignoreCase: true }) },
        negate,
        (actual, timeout) => ({
          message: negate
            ? `Expected text NOT to contain "${expected}" but got "${actual ?? "(no text)"}" after ${timeout}ms`
            : `Expected text to contain "${expected}" but got "${actual ?? "(no text)"}" after ${timeout}ms`,
          expected: negate ? `not containing ${expected}` : expected,
        }),
        () => api.assertContainsText(selector, expected, opts, negate),
      );
    },

    assertMatchesText: (
      selector: ExtendedSelector,
      pattern: RegExp,
      opts?: WaitOptions,
      negate = false,
    ): Promise<void> =>
      runDomMatchPromise(
        selector,
        opts,
        { kind: "matchesText", patternSource: pattern.source, patternFlags: pattern.flags },
        negate,
        (actual, timeout) => ({
          message: negate
            ? `Expected text NOT to match ${pattern} but got "${actual ?? "(no text)"}" after ${timeout}ms`
            : `Expected text to match ${pattern} but got "${actual ?? "(no text)"}" after ${timeout}ms`,
          expected: negate ? `not ${String(pattern)}` : String(pattern),
        }),
        () => api.assertMatchesText(selector, pattern, opts, negate),
      ),

    assertEnabled: (selector: ExtendedSelector, opts?: WaitOptions): Promise<void> =>
      runDomMatchPromise(
        selector,
        opts,
        { kind: "enabled" },
        false,
        (actual, timeout) => ({
          message: `Expected element to be enabled but it is ${actual ?? "disabled"} after ${timeout}ms — selector: ${formatSelector(selector)}`,
          expected: "enabled",
        }),
        () => api.assertEnabled(selector, opts),
      ),

    assertDisabled: (selector: ExtendedSelector, opts?: WaitOptions): Promise<void> =>
      runDomMatchPromise(
        selector,
        opts,
        { kind: "enabled" },
        true,
        (actual, timeout) => ({
          message: `Expected element to be disabled but it is ${actual ?? "enabled"} after ${timeout}ms — selector: ${formatSelector(selector)}`,
          expected: "disabled",
        }),
        () => api.assertDisabled(selector, opts),
      ),

    assertValue: (
      selector: ExtendedSelector,
      expected: string | number | RegExp,
      opts?: WaitOptions,
      negate = false,
    ): Promise<void> => {
      const isRe = Predicate.isRegExp(expected);
      const expectedStr = String(expected);
      return runDomMatchPromise(
        selector,
        opts,
        isRe
          ? { kind: "value", patternSource: expected.source, patternFlags: expected.flags }
          : { kind: "value", expected: expectedStr },
        negate,
        (actual, timeout) => ({
          message: negate
            ? `Expected value NOT to ${isRe ? "match" : "be"} ${isRe ? expectedStr : JSON.stringify(expectedStr)} after ${timeout}ms`
            : `Expected value ${isRe ? expectedStr : JSON.stringify(expectedStr)} but got "${actual ?? "(no value)"}" after ${timeout}ms`,
          expected: negate ? `not ${expectedStr}` : expectedStr,
        }),
        () => api.assertValue(selector, expected, opts, negate),
      );
    },

    assertChecked: (
      selector: ExtendedSelector,
      opts?: WaitOptions,
      negate = false,
    ): Promise<void> =>
      runDomMatchPromise(
        selector,
        opts,
        { kind: "checked" },
        negate,
        (actual, timeout) => ({
          message: negate
            ? `Expected element NOT to be checked but it was "${actual ?? "checked"}" after ${timeout}ms — selector: ${formatSelector(selector)}`
            : `Expected element to be checked but it was "${actual ?? "unchecked"}" after ${timeout}ms — selector: ${formatSelector(selector)}`,
          expected: negate ? "unchecked" : "checked",
        }),
        () => api.assertChecked(selector, opts, negate),
      ),

    assertCount: async (
      selector: ExtendedSelector,
      expectedCount: number,
      opts?: WaitOptions & { visible?: boolean },
      negate = false,
    ): Promise<void> => {
      const domChannel = driver.domChannel;
      const platform = opts?.platform ?? config.platform;
      if (
        isWebPlatform(platform) &&
        domChannel?.isConnected() &&
        domChannel.waitForMatch &&
        isDomSelector(selector)
      ) {
        const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
        const deadline = Date.now() + timeout;
        const visibleOnly = Boolean(opts?.visible);
        let lastActual: string | undefined;
        let sawResult = false;
        try {
          const res = await domChannel.waitForMatch(selector, {
            kind: "count",
            expectedCount,
            ...whenObj(visibleOnly, { visibleOnly: true }),
            ...whenObj(negate, { negate: true }),
            timeoutMs: Math.max(50, timeout),
          });
          if (res.matched) return;
          sawResult = true;
          lastActual = res.actual;
        } catch (err) {
          if (isNonRetryableDomError(err)) {
            throw new DriverError({
              message: Predicate.isError(err) ? err.message : String(err),
            });
          }
        }
        if (sawResult && Date.now() >= deadline) {
          const qualifier = visibleOnly ? " visible" : "";
          const got = lastActual ?? "-1";
          throw new TextMismatchError({
            message: negate
              ? `Expected${qualifier} count NOT to be ${expectedCount} after ${timeout}ms — selector: ${formatSelector(selector)}`
              : `Expected${qualifier} count ${expectedCount} but got ${got} after ${timeout}ms — selector: ${formatSelector(selector)}`,
            expected: negate ? `not ${expectedCount}` : String(expectedCount),
            actual: got,
            selector,
          });
        }
      }
      return runEffectPromise(api.assertCount(selector, expectedCount, opts, negate));
    },

    assertAttribute: (
      selector: ExtendedSelector,
      name: string,
      expectedValue?: string | RegExp,
      opts?: WaitOptions,
      negate = false,
    ): Promise<void> => {
      const isRe = Predicate.isRegExp(expectedValue);
      return runDomMatchPromise(
        selector,
        opts,
        isRe
          ? {
              kind: "attribute",
              attributeName: name,
              patternSource: expectedValue.source,
              patternFlags: expectedValue.flags,
            }
          : {
              kind: "attribute",
              attributeName: name,
              ...ifDefined(expectedValue, (value) => ({ expected: value })),
            },
        negate,
        (actual, timeout) =>
          formatAttributeMismatchError(name, expectedValue, actual, timeout, negate),
        () => api.assertAttribute(selector, name, expectedValue, opts, negate),
      );
    },
  };

  return { ...api, fast };
}
