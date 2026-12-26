import { ifDefined } from "../core/compact.js";
import { verifyPendingReplays } from "./agent-fixture.js";
import type { BrowserLogWatch } from "../drivers/raw-driver.js";
import { maskLog, maskError } from "../drivers/browser-logs.js";
import { browserRedactor } from "../report/redact.js";
import { assertWasmReplay, type WasmReplayExpectation } from "./wasm-replay.js";
import { runEffectPromise } from "../effect/runtime.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { runInRetryScope } from "./retry-scope.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import { Predicate } from "effect";
import { isRecord } from "../core/type-guards.js";
import { assertDataSnapshot, type DataSnapshotOptions } from "./snapshots.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { isRelativeSelector, type ExtendedSelector } from "../schemas/selector.js";
import {
  createCoordinator,
  type CoordinatorConfig,
  type UrlExpectation,
} from "../smart/coordinator.js";
import type { WaitOptions } from "../smart/auto-wait.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { assertProfileBudget } from "../profiler/index.js";
import type { ProfileBudget, ProfileReport } from "../profiler/types.js";
import {
  formatByteSize,
  isWasmTrapError,
  parseByteSize,
  type WasmMetrics,
  type WasmTrap,
} from "../drivers/wasm-utils.js";

export interface FlowContext {
  flowFilePath: string;
  flowName: string;
  platform: string;
  updateBaselines?: boolean;
  /** Remaining flow deadline timestamp (ms since epoch) used as default timeout for `toPass()` / `expect.poll()`. */
  flowDeadlineMs?: number;
  /** Explicit default timeout for `toPass()` / `expect.poll()`. */
  toPassTimeout?: number | undefined;
  recordSoftFailure?: (error: unknown) => void;
}

export interface NegatedPromiseExpectation {
  toBeVisible(opts?: WaitOptions): Promise<void>;
  toBeHidden(opts?: WaitOptions): Promise<void>;
  toBeAttached(opts?: WaitOptions): Promise<void>;
  toBeInViewport(opts?: WaitOptions & { ratio?: number }): Promise<void>;
  toHaveText(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  toMatchText(pattern: RegExp, opts?: WaitOptions): Promise<void>;
  toHaveValue(expected: string | number | RegExp, opts?: WaitOptions): Promise<void>;
  toHaveAttribute(name: string, value?: string | RegExp, opts?: WaitOptions): Promise<void>;
  toHaveJSProperty(name: string, value: unknown, opts?: WaitOptions): Promise<void>;
  toBeEnabled(opts?: WaitOptions): Promise<void>;
  toBeDisabled(opts?: WaitOptions): Promise<void>;
  toContainText(expected: string, opts?: WaitOptions & { ignoreCase?: boolean }): Promise<void>;
  toHaveCount(expected: number, opts?: WaitOptions & { visible?: boolean }): Promise<void>;
  toHaveVisibleCount(expected: number, opts?: WaitOptions): Promise<void>;
  toBeFocused(opts?: WaitOptions): Promise<void>;
  toBeChecked(opts?: WaitOptions): Promise<void>;
  toBeEditable(opts?: WaitOptions): Promise<void>;
  toBeEmpty(opts?: WaitOptions): Promise<void>;
  toHaveClass(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  toHaveCSS(property: string, expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  toHaveAccessibleName(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  toHaveAccessibleDescription(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  toHaveRole(expected: string, opts?: WaitOptions): Promise<void>;
}

export interface PromiseExpectation<T extends string = string> {
  toBeVisible(opts?: WaitOptions): Promise<void>;
  toBeHidden(opts?: WaitOptions): Promise<void>;
  /** Assert that at least one matching element is attached to the DOM (visible or hidden). */
  toBeAttached(opts?: WaitOptions): Promise<void>;
  /**
   * Assert that the matched element intersects the current viewport. `ratio` (0–1, Playwright
   * parity) is the minimum share of the element's area that must be inside it; `1` = all of it.
   */
  toBeInViewport(opts?: WaitOptions & { ratio?: number }): Promise<void>;
  toHaveText(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  toMatchText(pattern: RegExp, opts?: WaitOptions): Promise<void>;
  toHaveValue(expected: string | number | RegExp, opts?: WaitOptions): Promise<void>;
  toHaveAttribute(name: string, value?: string | RegExp, opts?: WaitOptions): Promise<void>;
  /** Assert that the matched DOM element's JS property equals `value`. */
  toHaveJSProperty(name: string, value: unknown, opts?: WaitOptions): Promise<void>;
  toBeEnabled(opts?: WaitOptions): Promise<void>;
  toBeDisabled(opts?: WaitOptions): Promise<void>;
  /** Case-sensitive substring match on whitespace-normalized text (pass `{ ignoreCase: true }` for case-insensitive). */
  toContainText(expected: string, opts?: WaitOptions & { ignoreCase?: boolean }): Promise<void>;
  /** Assert that the total number of matching elements (visible + hidden, or visible-only with `{ visible: true }`) equals `expected`. */
  toHaveCount(expected: number, opts?: WaitOptions & { visible?: boolean }): Promise<void>;
  /** Assert that the number of visible matching elements equals `expected`. */
  toHaveVisibleCount(expected: number, opts?: WaitOptions): Promise<void>;
  /** Assert that the matched element currently has focus (`document.activeElement`). */
  toBeFocused(opts?: WaitOptions): Promise<void>;
  /** Assert that a checkbox/radio/switch element is checked. */
  toBeChecked(opts?: WaitOptions): Promise<void>;
  /** Assert that the matched element is enabled and editable. */
  toBeEditable(opts?: WaitOptions): Promise<void>;
  /** Assert that the matched input/container has empty value/text. */
  toBeEmpty(opts?: WaitOptions): Promise<void>;
  /** Assert that the matched element has the expected CSS class token(s) or matches a RegExp. */
  toHaveClass(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  /** Assert that the matched element's computed CSS property matches expected value or RegExp. */
  toHaveCSS(property: string, expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  /** Assert that the matched element's computed accessible name matches string or RegExp. */
  toHaveAccessibleName(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  /** Assert that the matched element's computed accessible description matches string or RegExp. */
  toHaveAccessibleDescription(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  /** Negated assertion chain (`expect(selector).not.*`). */
  readonly not: NegatedPromiseExpectation;
  toMatchAriaSnapshot(
    expected: string | { path: string },
    opts?: RetryAssertionOptions,
  ): Promise<void>;

  // Visual regression
  /** Compare a shot cropped to the matched element with its baseline. */
  toMatchScreenshot(name: string, options?: ScreenshotAssertionOptions<T>): Promise<void>;

  // Accessibility
  toPassAccessibilityAudit(options?: {
    severity?: "critical" | "serious" | "moderate" | "minor";
    rules?: string[];
    disableRules?: string[];
    tags?: string[];
    include?: ExtendedSelector<T>[];
    exclude?: ExtendedSelector<T>[];
  }): Promise<void>;

  toHaveAccessibilityLabel(expected?: string): Promise<void>;
  toBeFocusable(): Promise<void>;
  toHaveRole(expected: string, opts?: WaitOptions): Promise<void>;
  toHaveMinTouchTarget(size?: number): Promise<void>;
}

export interface ScreenshotAssertionOptions<T extends string = string> {
  threshold?: number;
  maxDiffPixelRatio?: number;
  comparisonWorkers?: number;
  /** Paint over every element matched by each selector before comparing. */
  mask?: ExtendedSelector<T>[];
  /** Fill color for masked regions (CSS hex `#RGB`/`#RRGGBB` or `rgb(r,g,b)`). Default: `#808080`. */
  maskColor?: string;
  /** Capture the whole scrollable page instead of the viewport (page-level shots). */
  fullPage?: boolean;
  /** Write this shot as the new baseline instead of comparing. Default: the run's `--update-baselines`. */
  updateBaselines?: boolean;
  /** Directory baselines are read from and written to. Default: `visualRegression.baselinesDir`. */
  baselinesDir?: string;
}

export interface RetryAssertionOptions {
  /** Total timeout in ms before failing. Default: 5000. */
  timeout?: number;
  /** Backoff intervals in ms between retries. Default: [50, 100, 250, 500]. */
  intervals?: number[];
}

export interface ToPassExpectation {
  /** Retry the callback until it completes without throwing (Playwright `expect(fn).toPass()`). */
  toPass(opts?: RetryAssertionOptions): Promise<void>;
}

export interface ProfileExpectation {
  /** Fail with every breached metric (actual vs budget) listed. */
  toMeetBudget(budget: ProfileBudget): Promise<void>;
}

export interface PollMatchers<V> {
  toBe(expected: V): Promise<void>;
  toEqual(expected: V): Promise<void>;
  toContain(expected: unknown): Promise<void>;
  toMatch(pattern: string | RegExp): Promise<void>;
  toBeGreaterThan(expected: number): Promise<void>;
  toBeLessThan(expected: number): Promise<void>;
  toBeGreaterThanOrEqual(expected: number): Promise<void>;
  toBeLessThanOrEqual(expected: number): Promise<void>;
  toBeTruthy(): Promise<void>;
  toBeFalsy(): Promise<void>;
  toBeDefined(): Promise<void>;
  toBeUndefined(): Promise<void>;
  toBeNull(): Promise<void>;
  toHaveLength(expected: number): Promise<void>;
}

export interface PollExpectation<V> extends PollMatchers<V> {
  readonly not: PollMatchers<V>;
}

/** Callable `expect(selector)` / `expect(fn).toPass()` helper with `expect.poll(...)` and `expect.toHaveURL(...)`. */
interface LogExpectations {
  toHaveConsoleLog(expected: string | RegExp, since?: BrowserLogWatch): Promise<void>;
  noConsoleErrors(since?: BrowserLogWatch): Promise<void>;
  noJSErrors(since?: BrowserLogWatch): Promise<void>;
}

export interface PromiseExpectFn<T extends string = string> extends LogExpectations {
  (selector: ExtendedSelector<T>): PromiseExpectation<T>;
  (fn: () => unknown): ToPassExpectation;
  soft: ((selector: ExtendedSelector<T>) => PromiseExpectation<T>) &
    LogExpectations & {
      toHaveURL(expected: UrlExpectation, opts?: WaitOptions): Promise<void>;
      toHaveTitle(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
      wasmReplay(report: unknown, expected: WasmReplayExpectation): Promise<void>;
      noWasmTraps(): Promise<void>;
      wasmMemoryBelow(limit: number | string): Promise<void>;
      minFps(minFps: number, opts?: { durationMs?: number }): Promise<void>;
      profile(report: ProfileReport): ProfileExpectation;
    };
  /** Assert that the current page URL matches a substring/exact string or RegExp. */
  toHaveURL(expected: UrlExpectation, opts?: WaitOptions): Promise<void>;
  /** Assert that the current document title matches exact string or RegExp. */
  toHaveTitle(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  /** Compare a shot of the whole viewport (or page, with `fullPage: true`) with its baseline. */
  toMatchScreenshot(name: string, options?: ScreenshotAssertionOptions<T>): Promise<void>;
  /** Check recorded headless reducer states across all required runtimes. */
  wasmReplay(report: unknown, expected: WasmReplayExpectation): Promise<void>;
  /** Assert that zero WebAssembly traps occurred on main thread or any attached Web Worker. */
  noWasmTraps(): Promise<void>;
  /** Assert that live WebAssembly linear memory usage is below `limit` (bytes or e.g. `"64MB"`, `"128MiB"`). */
  wasmMemoryBelow(limit: number | string): Promise<void>;
  /** Sample `requestAnimationFrame` cadence over `durationMs` (default 500ms) and assert FPS >= `minFps`. */
  minFps(minFps: number, opts?: { durationMs?: number }): Promise<void>;
  /** Check an `app.profiler.stop()` report: `await expect.profile(report).toMeetBudget({ maxJankPercent: 5 })`. */
  profile(report: ProfileReport): ProfileExpectation;
  /** Negated page-level matchers (`expect.not.toHaveURL(...)`, `expect.not.toHaveTitle(...)`). */
  readonly not: {
    toHaveURL(expected: UrlExpectation, opts?: WaitOptions): Promise<void>;
    toHaveTitle(expected: string | RegExp, opts?: WaitOptions): Promise<void>;
  };
  /** Poll an async/sync getter until the chained matcher passes (Playwright `expect.poll(fn)`). */
  poll<V>(fn: () => V | Promise<V>, opts?: RetryAssertionOptions): PollExpectation<V>;
  /** Assert that a string or JSON-serializable object matches a persisted disk snapshot. */
  toMatchSnapshot(actual: unknown, name: string, opts?: DataSnapshotOptions): Promise<void>;
}

function formatExpectedLabel(expected: string | number | RegExp): string {
  return Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected);
}

function formatUrlExpectedLabel(expected: UrlExpectation): string {
  if (typeof expected === "function") return "<predicate>";
  return formatExpectedLabel(expected);
}

function selectorToCss<T extends string = string>(sel: ExtendedSelector<T>): string {
  if (typeof sel === "string") return sel;
  if ("css" in sel && sel.css) return sel.css;
  if ("testID" in sel && sel.testID) return `[data-testid="${sel.testID}"]`;
  if ("accessibilityLabel" in sel && sel.accessibilityLabel) {
    return `[aria-label="${sel.accessibilityLabel}"]`;
  }
  return "";
}

function compareSpecialObjects(a: object, b: object): boolean | undefined {
  if (Predicate.isRegExp(a) && Predicate.isRegExp(b)) {
    return a.source === b.source && a.flags === b.flags;
  }
  if (Predicate.isDate(a) && Predicate.isDate(b)) {
    return a.getTime() === b.getTime();
  }
  return undefined;
}

function isNonNullObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function compareArrays(a: object, b: object): boolean | undefined {
  const aIsArr = Array.isArray(a);
  const bIsArr = Array.isArray(b);
  if (!aIsArr && !bIsArr) return undefined;
  if (!aIsArr || !bIsArr || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!deepEqual(a[i], b[i])) return false;
  }
  return true;
}

function recordsDeepEqual(a: object, b: object): boolean {
  const aEntries = Object.entries(a);
  const bMap = new Map(Object.entries(b));
  if (aEntries.length !== bMap.size) return false;
  for (const [k, v] of aEntries) {
    if (!bMap.has(k) || !deepEqual(v, bMap.get(k))) return false;
  }
  return true;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isNonNullObject(a) || !isNonNullObject(b)) return false;
  const special = compareSpecialObjects(a, b);
  if (special !== undefined) return special;
  const arrResult = compareArrays(a, b);
  if (arrResult !== undefined) return arrResult;
  if (!isRecord(a) || !isRecord(b)) return false;
  return recordsDeepEqual(a, b);
}

const retryScope = new AsyncLocalStorage<boolean>();
const defaultRetryIntervals = [50, 100, 250, 500] as const;

function normalizeAriaSnapshot(snapshot: string): string {
  const lines = snapshot.replaceAll("\r\n", "\n").trimEnd().split("\n");
  while (lines[0]?.trim() === "" && lines.length > 1) lines.shift();
  const indentation = lines.reduce(
    (minimum, line) =>
      line.trim() ? Math.min(minimum, (/^ */.exec(line)?.[0] ?? "").length) : minimum,
    Infinity,
  );
  return lines.map((line) => line.slice(indentation)).join("\n");
}

interface RetryState {
  expired: boolean;
  lastFailure: unknown;
  delayTimer: ReturnType<typeof setTimeout> | undefined;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
}

function validateRetryTiming(timeout: number, intervals: readonly number[]): void {
  if (
    !Number.isFinite(timeout) ||
    timeout < 0 ||
    intervals.some((ms) => !Number.isFinite(ms) || ms < 0)
  ) {
    throw new RangeError("Assertion timeout and intervals must be finite, non-negative numbers");
  }
}

async function retryAssertion(
  check: () => Promise<void> | void,
  timeout: number,
  intervals: readonly number[] = defaultRetryIntervals,
): Promise<void> {
  validateRetryTiming(timeout, intervals);
  const resolvedIntervals = intervals.length === 0 ? defaultRetryIntervals : intervals;
  const state: RetryState = {
    expired: false,
    lastFailure: undefined,
    delayTimer: undefined,
    timeoutTimer: undefined,
  };

  const deadline = new Promise<never>((_, reject) => {
    state.timeoutTimer = setTimeout(() => {
      state.expired = true;
      const detail = Predicate.isError(state.lastFailure)
        ? state.lastFailure.message
        : String(state.lastFailure);
      reject(
        new Error(
          `Assertion timed out after ${timeout}ms${state.lastFailure === undefined ? "" : `: ${detail}`}`,
          { cause: state.lastFailure },
        ),
      );
    }, timeout);
  });

  const isExpired = (): boolean => state.expired;

  const runAttempt = async (attempt: number): Promise<void> => {
    if (isExpired()) return;
    try {
      await retryScope.run(true, check);
    } catch (error) {
      if (isExpired()) return;
      state.lastFailure = error;
      const interval =
        resolvedIntervals[Math.min(attempt, resolvedIntervals.length - 1)] ??
        defaultRetryIntervals[0];
      await new Promise<void>((resolve) => {
        state.delayTimer = setTimeout(resolve, interval);
      });
      await runAttempt(attempt + 1);
    }
  };

  try {
    await Promise.race([deadline, runAttempt(0)]);
  } finally {
    clearTimeout(state.timeoutTimer);
    clearTimeout(state.delayTimer);
  }
}

export function createPromiseExpect<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  config: CoordinatorConfig,
  recorder?: StepRecorder,
  flowContext?: FlowContext,
  visualRegression?: {
    threshold?: number;
    maxDiffPixelRatio?: number;
    comparisonWorkers?: number;
    baselinesDir?: string;
    missingBaseline?: "write" | "fail";
  },
): PromiseExpectFn<T> {
  const ctx: FlowContext = flowContext ?? {
    flowFilePath: "",
    flowName: "unknown",
    platform: "web",
  };

  const coord = createCoordinator<T, R>(driver, config);
  const defaultTimeout = config.defaults?.timeout ?? 5000;
  const matchScreenshot = (
    selector: ExtendedSelector<T> | undefined,
    name: string,
    options?: ScreenshotAssertionOptions<T>,
  ) =>
    runEffectPromise(
      coord.assertScreenshot(selector, name, ctx.flowFilePath, ctx.flowName, ctx.platform, {
        threshold: options?.threshold ?? visualRegression?.threshold,
        maxDiffPixelRatio: options?.maxDiffPixelRatio ?? visualRegression?.maxDiffPixelRatio,
        comparisonWorkers: options?.comparisonWorkers ?? visualRegression?.comparisonWorkers,
        mask: [],
        maskSelectors: options?.mask,
        maskColor: options?.maskColor,
        fullPage: options?.fullPage,
        updateBaselines: options?.updateBaselines ?? ctx.updateBaselines,
        missingBaseline: visualRegression?.missingBaseline,
        baselinesDir: options?.baselinesDir ?? visualRegression?.baselinesDir,
      }),
    );
  const resolveRetryTimeout = (explicit?: number): number => {
    if (explicit !== undefined) return explicit;
    if (ctx.toPassTimeout !== undefined) return ctx.toPassTimeout;
    if (ctx.flowDeadlineMs !== undefined) {
      return Math.max(100, ctx.flowDeadlineMs - Date.now());
    }
    return defaultTimeout;
  };

  const recordSoft = async (action: () => Promise<void>) => {
    if (!ctx.recordSoftFailure || retryScope.getStore()) {
      await action();
      return;
    }
    try {
      await action();
    } catch (error) {
      ctx.recordSoftFailure(error);
    }
  };

  const recordStep = (
    command: string,
    action: () => Promise<void>,
    selector?: ExtendedSelector<T>,
  ) =>
    recorder && !retryScope.getStore()
      ? recorder.runStep(command, action, { selector, captureScreenshot: false })
      : action();

  const runSelectorStep = (
    command: string,
    selector: ExtendedSelector<T>,
    action: () => Promise<void>,
  ) =>
    recordStep(command, action, selector).then(() => {
      return verifyPendingReplays(command.split("(")[0] ?? "expect");
    });
  const runSoftSelectorStep: typeof runSelectorStep = (command, selector, action) =>
    recordSoft(() => runSelectorStep(command, selector, action));

  const buildNegatedExpectation = (
    selector: ExtendedSelector<T>,
    runStep: typeof runSelectorStep,
  ): NegatedPromiseExpectation => ({
    toBeVisible: (opts) =>
      runStep("expect.not.toBeVisible", selector, () =>
        runEffectPromise(coord.assertHidden(selector, opts)),
      ),
    toBeHidden: (opts) =>
      runStep("expect.not.toBeHidden", selector, () =>
        runEffectPromise(coord.assertVisible(selector, opts)).then(() => undefined),
      ),
    toBeAttached: (opts) =>
      runStep("expect.not.toBeAttached", selector, () =>
        runEffectPromise(coord.assertAttached(selector, opts, true)),
      ),
    toBeInViewport: (opts) =>
      runStep("expect.not.toBeInViewport", selector, () =>
        runEffectPromise(coord.assertInViewport(selector, opts, true)),
      ),
    toHaveText: (expected, opts) =>
      runStep(`expect.not.toHaveText(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertText(selector, expected, opts, true)),
      ),
    toMatchText: (pattern, opts) =>
      runStep(`expect.not.toMatchText(${pattern})`, selector, () =>
        runEffectPromise(coord.assertMatchesText(selector, pattern, opts, true)),
      ),
    toHaveValue: (expected, opts) =>
      runStep(`expect.not.toHaveValue(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertValue(selector, expected, opts, true)),
      ),
    toHaveAttribute: (name, value, opts) =>
      runStep(`expect.not.toHaveAttribute(${JSON.stringify(name)})`, selector, () =>
        runEffectPromise(coord.assertAttribute(selector, name, value, opts, true)),
      ),
    toHaveJSProperty: (name, value, opts) =>
      runStep(`expect.not.toHaveJSProperty(${JSON.stringify(name)})`, selector, () =>
        runEffectPromise(coord.assertJSProperty(selector, name, value, opts, true)),
      ),
    toBeEnabled: (opts) =>
      runStep("expect.not.toBeEnabled", selector, () =>
        runEffectPromise(coord.assertDisabled(selector, opts)),
      ),
    toBeDisabled: (opts) =>
      runStep("expect.not.toBeDisabled", selector, () =>
        runEffectPromise(coord.assertEnabled(selector, opts)),
      ),
    toContainText: (expected, opts) =>
      runStep(`expect.not.toContainText(${JSON.stringify(expected)})`, selector, () =>
        runEffectPromise(coord.assertContainsText(selector, expected, opts, true)),
      ),
    toHaveCount: (expected, opts) =>
      runStep(`expect.not.toHaveCount(${expected})`, selector, () =>
        runEffectPromise(coord.assertCount(selector, expected, opts, true)),
      ),
    toHaveVisibleCount: (expected, opts) =>
      runStep(`expect.not.toHaveVisibleCount(${expected})`, selector, () =>
        runEffectPromise(coord.assertCount(selector, expected, { ...opts, visible: true }, true)),
      ),
    toBeFocused: (opts) =>
      runStep("expect.not.toBeFocused", selector, () =>
        runEffectPromise(coord.assertFocused(selector, opts, true)),
      ),
    toBeChecked: (opts) =>
      runStep("expect.not.toBeChecked", selector, () =>
        runEffectPromise(coord.assertChecked(selector, opts, true)),
      ),
    toBeEditable: (opts) =>
      runStep("expect.not.toBeEditable", selector, () =>
        runEffectPromise(coord.assertEditable(selector, opts, true)),
      ),
    toBeEmpty: (opts) =>
      runStep("expect.not.toBeEmpty", selector, () =>
        runEffectPromise(coord.assertEmpty(selector, opts, true)),
      ),
    toHaveClass: (expected, opts) =>
      runStep(`expect.not.toHaveClass(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertClass(selector, expected, opts, true)),
      ),
    toHaveCSS: (property, expected, opts) =>
      runStep(
        `expect.not.toHaveCSS(${JSON.stringify(property)}, ${formatExpectedLabel(expected)})`,
        selector,
        () => runEffectPromise(coord.assertCss(selector, property, expected, opts, true)),
      ),
    toHaveAccessibleName: (expected, opts) =>
      runStep(`expect.not.toHaveAccessibleName(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertAccessibleName(selector, expected, opts, true)),
      ),
    toHaveAccessibleDescription: (expected, opts) =>
      runStep(
        `expect.not.toHaveAccessibleDescription(${formatExpectedLabel(expected)})`,
        selector,
        () => runEffectPromise(coord.assertAccessibleDescription(selector, expected, opts, true)),
      ),
    toHaveRole: (expected, opts) =>
      runStep(`expect.not.toHaveRole(${JSON.stringify(expected)})`, selector, () =>
        runEffectPromise(coord.assertRole(selector, expected, ctx.platform, opts, true)),
      ),
  });

  const buildPollMatchers = <V>(
    fn: () => V | Promise<V>,
    opts: RetryAssertionOptions | undefined,
    negate: boolean,
  ): PollMatchers<V> => {
    const check = (
      label: string,
      predicate: (val: V) => boolean,
      describeFail: (val: V) => string,
    ): Promise<void> =>
      recordStep(`expect.poll.${negate ? "not." : ""}${label}`, () =>
        retryAssertion(
          async () => {
            const val = await fn();
            const ok = predicate(val);
            if (negate ? ok : !ok) {
              throw new Error(describeFail(val));
            }
          },
          resolveRetryTimeout(opts?.timeout),
          opts?.intervals,
        ),
      );

    return {
      toBe: (expected) =>
        check(
          `toBe(${JSON.stringify(expected)})`,
          (v) => Object.is(v, expected),
          (v) =>
            negate
              ? `Expected polled value NOT to be ${JSON.stringify(expected)}`
              : `Expected polled value to be ${JSON.stringify(expected)}, received ${JSON.stringify(v)}`,
        ),
      toEqual: (expected) =>
        check(
          `toEqual(${JSON.stringify(expected)})`,
          (v) => deepEqual(v, expected),
          (v) =>
            negate
              ? `Expected polled value NOT to equal ${JSON.stringify(expected)}`
              : `Expected polled value to equal ${JSON.stringify(expected)}, received ${JSON.stringify(v)}`,
        ),
      toContain: (expected) =>
        check(
          `toContain(${JSON.stringify(expected)})`,
          (v) => {
            if (typeof v === "string") return v.includes(String(expected));
            if (Array.isArray(v)) return v.some((item) => deepEqual(item, expected));
            return false;
          },
          (v) =>
            negate
              ? `Expected polled value NOT to contain ${JSON.stringify(expected)}, received ${JSON.stringify(v)}`
              : `Expected polled value to contain ${JSON.stringify(expected)}, received ${JSON.stringify(v)}`,
        ),
      toMatch: (pattern) =>
        check(
          `toMatch(${formatExpectedLabel(pattern)})`,
          (v) => {
            const str = String(v ?? "");
            return Predicate.isRegExp(pattern) ? pattern.test(str) : str.includes(pattern);
          },
          (v) =>
            negate
              ? `Expected polled value NOT to match ${String(pattern)}, received ${JSON.stringify(v)}`
              : `Expected polled value to match ${String(pattern)}, received ${JSON.stringify(v)}`,
        ),
      toBeGreaterThan: (expected) =>
        check(
          `toBeGreaterThan(${expected})`,
          (v) => typeof v === "number" && v > expected,
          (v) =>
            negate
              ? `Expected polled value NOT to be > ${expected}, received ${String(v)}`
              : `Expected polled value > ${expected}, received ${String(v)}`,
        ),
      toBeLessThan: (expected) =>
        check(
          `toBeLessThan(${expected})`,
          (v) => typeof v === "number" && v < expected,
          (v) =>
            negate
              ? `Expected polled value NOT to be < ${expected}, received ${String(v)}`
              : `Expected polled value < ${expected}, received ${String(v)}`,
        ),
      toBeGreaterThanOrEqual: (expected) =>
        check(
          `toBeGreaterThanOrEqual(${expected})`,
          (v) => typeof v === "number" && v >= expected,
          (v) =>
            negate
              ? `Expected polled value NOT to be >= ${expected}, received ${String(v)}`
              : `Expected polled value >= ${expected}, received ${String(v)}`,
        ),
      toBeLessThanOrEqual: (expected) =>
        check(
          `toBeLessThanOrEqual(${expected})`,
          (v) => typeof v === "number" && v <= expected,
          (v) =>
            negate
              ? `Expected polled value NOT to be <= ${expected}, received ${String(v)}`
              : `Expected polled value <= ${expected}, received ${String(v)}`,
        ),
      toBeTruthy: () =>
        check(
          "toBeTruthy",
          (v) => Boolean(v),
          (v) =>
            negate
              ? `Expected polled value NOT to be truthy, received ${JSON.stringify(v)}`
              : `Expected polled value to be truthy, received ${JSON.stringify(v)}`,
        ),
      toBeFalsy: () =>
        check(
          "toBeFalsy",
          (v) => !v,
          (v) =>
            negate
              ? `Expected polled value NOT to be falsy, received ${JSON.stringify(v)}`
              : `Expected polled value to be falsy, received ${JSON.stringify(v)}`,
        ),
      toBeDefined: () =>
        check(
          "toBeDefined",
          (v) => v !== undefined,
          () =>
            negate
              ? `Expected polled value to be undefined`
              : `Expected polled value to be defined`,
        ),
      toBeUndefined: () =>
        check(
          "toBeUndefined",
          (v) => v === undefined,
          (v) =>
            negate
              ? `Expected polled value NOT to be undefined`
              : `Expected polled value to be undefined, received ${JSON.stringify(v)}`,
        ),
      toBeNull: () =>
        check(
          "toBeNull",
          (v) => v === null,
          (v) =>
            negate
              ? `Expected polled value NOT to be null`
              : `Expected polled value to be null, received ${JSON.stringify(v)}`,
        ),
      toHaveLength: (expected) =>
        check(
          `toHaveLength(${expected})`,
          (v) => {
            if (typeof v === "string" || Array.isArray(v)) return v.length === expected;
            if (typeof v === "object" && v !== null && "length" in v) {
              return typeof v.length === "number" && v.length === expected;
            }
            return false;
          },
          (v) =>
            negate
              ? `Expected polled value NOT to have length ${expected}`
              : `Expected polled value to have length ${expected}, received ${JSON.stringify(v)}`,
        ),
    };
  };

  const buildSelectorExpectation = (
    selector: ExtendedSelector<T>,
    runStep: typeof runSelectorStep,
  ): PromiseExpectation<T> => ({
    toBeVisible: (opts) =>
      runStep("expect.toBeVisible", selector, () =>
        runEffectPromise(coord.assertVisible(selector, opts)).then(() => undefined),
      ),
    toBeHidden: (opts) =>
      runStep("expect.toBeHidden", selector, () =>
        runEffectPromise(coord.assertHidden(selector, opts)),
      ),
    toBeAttached: (opts) =>
      runStep("expect.toBeAttached", selector, () =>
        runEffectPromise(coord.assertAttached(selector, opts)),
      ),
    toBeInViewport: (opts) =>
      runStep("expect.toBeInViewport", selector, () =>
        runEffectPromise(coord.assertInViewport(selector, opts)),
      ),
    toHaveText: (expected, opts) =>
      runStep(`expect.toHaveText(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertText(selector, expected, opts)),
      ),
    toMatchText: (pattern, opts) =>
      runStep(`expect.toMatchText(${pattern})`, selector, () =>
        runEffectPromise(coord.assertMatchesText(selector, pattern, opts)),
      ),
    toHaveValue: (expected, opts) =>
      runStep(`expect.toHaveValue(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertValue(selector, expected, opts)),
      ),
    toHaveAttribute: (name, value, opts) =>
      runStep(`expect.toHaveAttribute(${JSON.stringify(name)})`, selector, () =>
        runEffectPromise(coord.assertAttribute(selector, name, value, opts)),
      ),
    toHaveJSProperty: (name, value, opts) =>
      runStep(`expect.toHaveJSProperty(${JSON.stringify(name)})`, selector, () =>
        runEffectPromise(coord.assertJSProperty(selector, name, value, opts)),
      ),
    toBeEnabled: (opts) =>
      runStep("expect.toBeEnabled", selector, () =>
        runEffectPromise(coord.assertEnabled(selector, opts)),
      ),
    toBeDisabled: (opts) =>
      runStep("expect.toBeDisabled", selector, () =>
        runEffectPromise(coord.assertDisabled(selector, opts)),
      ),
    toContainText: (expected, opts) =>
      runStep(`expect.toContainText(${JSON.stringify(expected)})`, selector, () =>
        runEffectPromise(coord.assertContainsText(selector, expected, opts)),
      ),
    toHaveCount: (expected, opts) =>
      runStep(`expect.toHaveCount(${expected})`, selector, () =>
        runEffectPromise(coord.assertCount(selector, expected, opts)),
      ),
    toHaveVisibleCount: (expected, opts) =>
      runStep(`expect.toHaveVisibleCount(${expected})`, selector, () =>
        runEffectPromise(coord.assertCount(selector, expected, { ...opts, visible: true })),
      ),
    toBeFocused: (opts) =>
      runStep("expect.toBeFocused", selector, () =>
        runEffectPromise(coord.assertFocused(selector, opts)),
      ),
    toBeChecked: (opts) =>
      runStep("expect.toBeChecked", selector, () =>
        runEffectPromise(coord.assertChecked(selector, opts)),
      ),
    toBeEditable: (opts) =>
      runStep("expect.toBeEditable", selector, () =>
        runEffectPromise(coord.assertEditable(selector, opts)),
      ),
    toBeEmpty: (opts) =>
      runStep("expect.toBeEmpty", selector, () =>
        runEffectPromise(coord.assertEmpty(selector, opts)),
      ),
    toHaveClass: (expected, opts) =>
      runStep(`expect.toHaveClass(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertClass(selector, expected, opts)),
      ),
    toHaveCSS: (property, expected, opts) =>
      runStep(
        `expect.toHaveCSS(${JSON.stringify(property)}, ${formatExpectedLabel(expected)})`,
        selector,
        () => runEffectPromise(coord.assertCss(selector, property, expected, opts)),
      ),
    toHaveAccessibleName: (expected, opts) =>
      runStep(`expect.toHaveAccessibleName(${formatExpectedLabel(expected)})`, selector, () =>
        runEffectPromise(coord.assertAccessibleName(selector, expected, opts)),
      ),
    toHaveAccessibleDescription: (expected, opts) =>
      runStep(
        `expect.toHaveAccessibleDescription(${formatExpectedLabel(expected)})`,
        selector,
        () => runEffectPromise(coord.assertAccessibleDescription(selector, expected, opts)),
      ),
    not: buildNegatedExpectation(selector, runStep),

    toMatchAriaSnapshot: (expected, opts) =>
      runStep("expect.toMatchAriaSnapshot", selector, async () => {
        if (!driver.getAriaSnapshot) {
          throw new Error(
            ctx.platform === "web"
              ? `toMatchAriaSnapshot() is not supported by this web engine: use engine "cdp" or "playwright"`
              : `toMatchAriaSnapshot() is not supported on ${ctx.platform} with the current driver`,
          );
        }
        if (isRelativeSelector(selector))
          throw new Error("ARIA snapshots require a locator, not a relative selector");
        const timeout = opts?.timeout ?? defaultTimeout;
        let baselineRaw: string;
        if (typeof expected === "string") {
          baselineRaw = expected;
        } else {
          const snapshotPath = resolvePath(dirname(ctx.flowFilePath), expected.path);
          if (ctx.updateBaselines) {
            const actual = await runEffectPromise(driver.getAriaSnapshot(selector, timeout));
            await mkdir(dirname(snapshotPath), { recursive: true });
            await writeFile(snapshotPath, `${normalizeAriaSnapshot(actual)}\n`, "utf8");
            return;
          }
          baselineRaw = await readFile(snapshotPath, "utf8");
        }
        const baseline = normalizeAriaSnapshot(baselineRaw);
        await retryAssertion(
          async () => {
            if (!driver.getAriaSnapshot) {
              throw new Error("getAriaSnapshot() is not supported by the current driver");
            }
            const actual = normalizeAriaSnapshot(
              await runEffectPromise(driver.getAriaSnapshot(selector, timeout)),
            );
            if (actual !== baseline)
              throw new Error(
                `ARIA snapshot did not match.\nExpected:\n${baseline}\nReceived:\n${actual}`,
              );
          },
          timeout,
          opts?.intervals,
        );
      }),

    toMatchScreenshot: (name, options) =>
      runStep(`expect.toMatchScreenshot(${JSON.stringify(name)})`, selector, () =>
        matchScreenshot(selector, name, options),
      ),

    toPassAccessibilityAudit: (options) => {
      const includeCss = options?.include?.map(selectorToCss).filter(Boolean) ?? [];
      const excludeCss = options?.exclude?.map(selectorToCss).filter(Boolean) ?? [];
      const targetCss = selectorToCss(selector);
      return runStep("expect.toPassAccessibilityAudit", selector, () =>
        runEffectPromise(
          coord.assertAccessibilityAudit(ctx.platform, {
            ...ifDefined(options?.severity, (defined) => ({ severity: defined })),
            ...ifDefined(options?.rules, (defined) => ({ rules: defined })),
            ...ifDefined(options?.disableRules, (defined) => ({ disableRules: defined })),
            ...ifDefined(options?.tags, (defined) => ({ tags: defined })),
            ...ifDefined(targetCss || undefined, (defined) => ({ targetSelector: defined })),
            includeSelectors: includeCss,
            excludeSelectors: excludeCss,
          }),
        ),
      );
    },

    toHaveAccessibilityLabel: (expected) =>
      runStep(
        `expect.toHaveAccessibilityLabel(${expected !== undefined ? JSON.stringify(expected) : ""})`,
        selector,
        () => runEffectPromise(coord.assertAccessibilityLabel(selector, expected)),
      ),

    toBeFocusable: () =>
      runStep("expect.toBeFocusable", selector, () =>
        runEffectPromise(coord.assertFocusable(selector, ctx.platform)),
      ),

    toHaveRole: (expected, opts) =>
      runStep(`expect.toHaveRole(${JSON.stringify(expected)})`, selector, () =>
        runEffectPromise(coord.assertRole(selector, expected, ctx.platform, opts)),
      ),

    toHaveMinTouchTarget: (size = 44) =>
      runStep(`expect.toHaveMinTouchTarget(${size})`, selector, () =>
        runEffectPromise(coord.assertMinTouchTarget(selector, size)),
      ),
  });

  function expectFnBase(selector: ExtendedSelector<T>): PromiseExpectation<T>;
  function expectFnBase(fn: () => unknown): ToPassExpectation;
  function expectFnBase(
    selectorOrFn: ExtendedSelector<T> | (() => unknown),
  ): PromiseExpectation<T> | ToPassExpectation {
    if (typeof selectorOrFn !== "function") {
      return buildSelectorExpectation(selectorOrFn, runSelectorStep);
    }
    return {
      toPass: (opts?: RetryAssertionOptions) =>
        recordStep("expect.toPass", () =>
          retryAssertion(
            async () => {
              await runInRetryScope("expect(fn).toPass()", () => selectorOrFn());
            },
            resolveRetryTimeout(opts?.timeout),
            opts?.intervals,
          ),
        ),
    };
  }

  const toHaveURL = (expected: UrlExpectation, opts?: WaitOptions) => {
    const label = `expect.toHaveURL(${formatUrlExpectedLabel(expected)})`;
    return recordStep(label, () => runEffectPromise(coord.waitForURL(expected, opts)));
  };
  const toHaveTitle = (expected: string | RegExp, opts?: WaitOptions) => {
    const label = `expect.toHaveTitle(${formatExpectedLabel(expected)})`;
    return recordStep(label, () => runEffectPromise(coord.waitForTitle(expected, opts)));
  };
  const wasmReplay = (report: unknown, expected: WasmReplayExpectation) =>
    recordStep("expect.wasmReplay()", async () => assertWasmReplay(report, expected));
  const readLogs = async (since?: BrowserLogWatch) => {
    if (since) return since.getConsoleLogs();
    if (!driver.getConsoleLogs) throw new Error("Console capture is unavailable");
    return runEffectPromise(driver.getConsoleLogs());
  };
  const logExpectations: LogExpectations = {
    toHaveConsoleLog: (expected, since) =>
      recordStep("expect.toHaveConsoleLog", async () => {
        const logs = (await readLogs(since)).map(maskLog);
        const matches =
          typeof expected === "string"
            ? (text: string) => text.includes(expected)
            : (text: string) => new RegExp(expected).test(text);
        if (!logs.some((log) => matches(log.text))) {
          throw new Error(
            "Missing console log matching " + browserRedactor.redact(String(expected)),
          );
        }
      }),
    noConsoleErrors: (since) =>
      recordStep("expect.noConsoleErrors", async () => {
        const errors = (await readLogs(since)).filter(
          (log) => log.type === "error" || log.type === "assert",
        );
        if (errors.length)
          throw new Error("Console errors: " + errors.map((log) => maskLog(log).text).join("\n"));
      }),
    noJSErrors: (since) =>
      recordStep("expect.noJSErrors", async () => {
        const errors =
          since?.getJSErrors() ??
          (driver.getJSErrors && (await runEffectPromise(driver.getJSErrors())));
        if (!errors) throw new Error("JS error capture is unavailable");
        if (errors.length)
          throw new Error(
            "JS errors: " + errors.map((error) => maskError(error).message).join("\n"),
          );
      }),
  };
  const noWasmTraps = () =>
    recordStep("expect.noWasmTraps()", async () => {
      let traps: WasmTrap[] = [];
      if (driver.getWasmTraps) {
        traps = await runEffectPromise(driver.getWasmTraps());
      } else if (driver.getJSErrors) {
        const errs = await runEffectPromise(driver.getJSErrors());
        traps = errs.flatMap((e) =>
          isWasmTrapError(e)
            ? [
                {
                  name: e.name ?? "WebAssembly.RuntimeError",
                  message: e.message,
                  source: "main" as const,
                  ...ifDefined(e.stack, (defined) => ({ stack: defined })),
                  timestamp: Date.now(),
                },
              ]
            : [],
        );
      }
      if (traps.length > 0) {
        const summary = browserRedactor.redact(
          traps.map((t) => `[${t.source}] ${t.name}: ${t.message}`).join("\n  - "),
        );
        throw new Error(
          `Expected zero WebAssembly traps, but captured ${traps.length}:\n  - ${summary}`,
        );
      }
    });
  const wasmMemoryBelow = (limit: number | string) =>
    recordStep(`expect.wasmMemoryBelow(${JSON.stringify(limit)})`, async () => {
      const limitBytes = parseByteSize(limit);
      const metrics: WasmMetrics = driver.getWasmMetrics
        ? await runEffectPromise(driver.getWasmMetrics())
        : await runEffectPromise(
            driver.evaluate<WasmMetrics>(
              `(() => globalThis.__spanaWasm ? globalThis.__spanaWasm.getMetrics() : {
              moduleCount: 0,
              pendingCount: 0,
              wasmMemoryBytes: 0,
              wasmMemoryPages: 0,
              peakWasmMemoryBytes: 0,
              crossOriginIsolated: false,
              sharedArrayBufferAvailable: false,
              traps: [],
              modules: []
            })()`,
            ),
          );
      if (metrics.wasmMemoryBytes > limitBytes) {
        throw new Error(
          `Expected WebAssembly linear memory to be below ${formatByteSize(limitBytes)}, but measured ${formatByteSize(metrics.wasmMemoryBytes)} (${metrics.wasmMemoryPages} pages, peak ${formatByteSize(metrics.peakWasmMemoryBytes)})`,
        );
      }
    });
  const minFps = (requiredFps: number, opts?: { durationMs?: number }) =>
    recordStep(`expect.minFps(${requiredFps})`, async () => {
      const durationMs = Math.max(100, Math.round(opts?.durationMs ?? 500));
      const measured = await runEffectPromise(
        driver.evaluate<number>(
          `(() => new Promise((resolve) => {
            if (typeof requestAnimationFrame !== "function") { resolve(0); return; }
            let frames = 0;
            const start = performance.now();
            function tick(now) {
              frames++;
              const elapsed = now - start;
              if (elapsed >= ${durationMs}) {
                resolve(Math.round((frames * 1000) / Math.max(1, elapsed)));
                return;
              }
              requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
          }))()`,
        ),
      );
      if (measured < requiredFps) {
        throw new Error(
          `Expected frame rate >= ${requiredFps} FPS over ${durationMs}ms, but measured ${measured} FPS`,
        );
      }
    });
  const profile = (report: ProfileReport): ProfileExpectation => ({
    toMeetBudget: (budget) =>
      recordStep(`expect.profile().toMeetBudget(${JSON.stringify(budget)})`, async () =>
        assertProfileBudget(report, budget),
      ),
  });
  const expectFn: PromiseExpectFn<T> = Object.assign(expectFnBase, {
    toHaveURL,
    toHaveTitle,
    toMatchScreenshot: (name: string, options?: ScreenshotAssertionOptions<T>) =>
      recordStep(`expect.toMatchScreenshot(${JSON.stringify(name)})`, () =>
        matchScreenshot(undefined, name, options),
      ),
    wasmReplay,
    ...logExpectations,
    noWasmTraps,
    wasmMemoryBelow,
    minFps,
    profile,
    soft: Object.assign(
      (selector: ExtendedSelector<T>) => buildSelectorExpectation(selector, runSoftSelectorStep),
      {
        toHaveURL: (expected: UrlExpectation, opts?: WaitOptions) =>
          recordSoft(() => toHaveURL(expected, opts)),
        toHaveTitle: (expected: string | RegExp, opts?: WaitOptions) =>
          recordSoft(() => toHaveTitle(expected, opts)),
        wasmReplay: (report: unknown, expected: WasmReplayExpectation) =>
          recordSoft(() => wasmReplay(report, expected)),
        toHaveConsoleLog: (expected: string | RegExp, since?: BrowserLogWatch) =>
          recordSoft(() => logExpectations.toHaveConsoleLog(expected, since)),
        noConsoleErrors: (since?: BrowserLogWatch) =>
          recordSoft(() => logExpectations.noConsoleErrors(since)),
        noJSErrors: (since?: BrowserLogWatch) =>
          recordSoft(() => logExpectations.noJSErrors(since)),
        noWasmTraps: () => recordSoft(() => noWasmTraps()),
        wasmMemoryBelow: (limit: number | string) => recordSoft(() => wasmMemoryBelow(limit)),
        minFps: (requiredFps: number, opts?: { durationMs?: number }) =>
          recordSoft(() => minFps(requiredFps, opts)),
        profile: (report: ProfileReport): ProfileExpectation => ({
          toMeetBudget: (budget) => recordSoft(() => profile(report).toMeetBudget(budget)),
        }),
      },
    ),
    // Configurable own property, so the per-flow call timing can wrap it (and count expect.not.* calls).
    not: {
      toHaveURL: (expected: UrlExpectation, opts?: WaitOptions) => {
        const label = `expect.not.toHaveURL(${formatUrlExpectedLabel(expected)})`;
        return recordStep(label, () => runEffectPromise(coord.waitForURL(expected, opts, true)));
      },
      toHaveTitle: (expected: string | RegExp, opts?: WaitOptions) => {
        const label = `expect.not.toHaveTitle(${formatExpectedLabel(expected)})`;
        return recordStep(label, () => runEffectPromise(coord.waitForTitle(expected, opts, true)));
      },
    },
    poll: <V>(fn: () => V | Promise<V>, opts?: RetryAssertionOptions): PollExpectation<V> => ({
      ...buildPollMatchers(fn, opts, false),
      not: buildPollMatchers(fn, opts, true),
    }),
    toMatchSnapshot: (actual: unknown, name: string, opts?: DataSnapshotOptions) =>
      recordStep(`expect.toMatchSnapshot(${JSON.stringify(name)})`, async () => {
        assertDataSnapshot(actual, name, {
          ...opts,
          ...ifDefined(opts?.updateBaselines ?? ctx.updateBaselines, (defined) => ({
            updateBaselines: defined,
          })),
        });
      }),
  });

  return expectFn;
}
