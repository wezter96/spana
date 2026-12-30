import { ifDefined } from "../core/compact.js";
import { timedPhase } from "../core/step-timing.js";
import { Duration, Effect, Predicate, Schema } from "effect";
import { DriverError, ElementNotFoundError, WaitTimeoutError } from "../errors.js";
import type { Element } from "../schemas/element.js";
import type { ExtendedSelector, Platform, Selector, TapMode } from "../schemas/selector.js";
import {
  isComposableDomSelector,
  isRelativeSelector,
  isSystemUISelector,
  isTestIDSelector,
} from "../schemas/selector.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { formatSelector } from "./element-matcher.js";
import type { HierarchyCache } from "./hierarchy-cache.js";
import { diagnoseElementNotFound, formatDiagnostic } from "./diagnostics.js";
import {
  isNonRetryableDomError,
  resolveElementAcrossChannels,
  type ResolvedElementResult,
} from "./channel-resolver.js";
import {
  buildDomActionabilityDiagScript,
  defaultActionStableFrames,
  domMatchToElement,
  type DomChannel,
  type DomElementMatch,
  type DomWaitForSelectorOptions,
} from "../channels/dom-channel.js";

export interface WaitOptions {
  timeout?: number | undefined; // default 5000ms
  pollInterval?: number | undefined; // default 200ms
  settleTimeout?: number | undefined; // default 0ms — wait for hierarchy to stabilize before returning
  /** Starting poll interval for adaptive polling. Default: 50ms. Set equal to pollInterval to disable adaptive backoff. */
  initialPollInterval?: number;
  /** Tap dispatch mode when resolved via DOM channel: "native" (default, real touch) or "dom" (fast synthetic click). */
  tapMode?: TapMode;
  /** Platform hint for coordinate scaling (android physical px vs ios logical pt). */
  platform?: Platform | undefined;
  /** Fail early on web when DOM stays idle and document is complete instead of waiting full timeout. */
  failFastWhenIdle?: boolean | undefined;
  /** Quiet window in ms before failFastWhenIdle resolves empty. Default: 250. */
  idleQuietMs?: number | undefined;
  /** How failFastWhenIdle counts an open EventSource/WebSocket. Default: "busy". */
  idleStreams?: "busy" | "quiet-after-message" | undefined;
  /** Consecutive stable animation frames required before pointer actions on web. Default: 2. */
  actionStableFrames?: number | undefined;
  /** Verify center point via `elementFromPoint` and arm the post-tap moving-target guard on web. Default: true (false on non-rendering engines like obscura). */
  checkHitTest?: boolean | undefined;
  /** Post-fill remount verification delay in ms (default: 12). Set 0 for synchronous verify. */
  fillVerifyMs?: number | undefined;
  /** Skip actionability checks (enabled, hit-test, stability) when performing an action (Playwright `{ force: true }`). */
  force?: boolean;
  /** Arm the moving-target tap guard inside `waitForSelector` so Direct CDP taps need 0 extra eval RTTs. */
  armTapGuard?: boolean | undefined;
  /**
   * Capture a full UI hierarchy dump for "did you mean" diagnostics when a wait times out.
   * Default: `true`. Pass `false` for boolean probes like `isVisible()` that discard the error message.
   */
  diagnoseOnTimeout?: boolean;
}

const DEFAULT_TIMEOUT = 5000;
const DEFAULT_POLL_INTERVAL = 200;
const DEFAULT_INITIAL_POLL_INTERVAL = 50;
const DEFAULT_SETTLE_TIMEOUT = 0;

function validateWaitTimingOptions(
  command: string,
  values: ReadonlyArray<readonly [name: string, value: number]>,
): DriverError | undefined {
  for (const [name, value] of values) {
    if (!Number.isFinite(value) || value < 0) {
      return new DriverError({
        message: `${name} must be a non-negative finite number for ${command}, got ${String(value)}`,
        command,
      });
    }
  }
  return undefined;
}

/** Parse a raw hierarchy string (JSON from web, XML from native — caller provides parser) */
type HierarchyParser = (raw: string) => Element;

interface ChannelDiagnostics {
  lastDomError?: string;
}

interface DomActionabilityDiag {
  found?: boolean;
  visible?: boolean;
  enabled?: boolean;
  obstructedBy?: string;
  hiddenReason?: string;
  pointerEventsNone?: boolean;
  lastActionFailure?: string;
  matchCount?: number;
  visibleCount?: number;
  detachedAfterScroll?: boolean;
}

type ReactiveAttemptOutcome =
  | { readonly kind: "matched"; readonly match: DomElementMatch }
  | { readonly kind: "empty" }
  | { readonly kind: "error"; readonly message: string };

/** Get the hierarchy root — uses cache if provided, otherwise dumps fresh. */
function getHierarchy<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  parse: HierarchyParser,
  cache?: HierarchyCache,
): Effect.Effect<Element, DriverError> {
  if (cache) return cache.get(driver, parse);
  return Effect.gen(function* () {
    const raw = yield* driver.dumpHierarchy;
    return parse(raw);
  });
}

/** Calculate next poll interval with linear backoff from initial to max. */
function nextInterval(elapsed: number, timeout: number, initial: number, max: number): number {
  if (initial >= max) return max;
  const rampDuration = timeout / 2;
  const progress = Math.min(elapsed / rampDuration, 1);
  return Math.round(initial + (max - initial) * progress);
}

/** Wait for `bridge.idle()` when a connected DOM channel supports it (non-fatal). */
function maybeWaitForBridgeIdle<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  timeout: number,
): Effect.Effect<void> {
  const domChannel = driver.domChannel;
  if (!domChannel || !domChannel.isConnected() || !domChannel.waitForIdle) {
    return Effect.void;
  }
  return Effect.tryPromise({
    try: () => domChannel.waitForIdle?.({ timeout: Math.min(timeout, 2500) }) ?? Promise.resolve(),
    catch: (error) =>
      new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`auto-wait waitForIdle fallback: ${String(error)}`)),
    Effect.ignore,
  );
}

function isRelativeSelectorLike(selector: ExtendedSelector): boolean {
  if (typeof selector !== "object") return false;
  return (
    "below" in selector ||
    "above" in selector ||
    "leftOf" in selector ||
    "rightOf" in selector ||
    "childOf" in selector
  );
}

function asReactiveDomSelector<T extends string>(
  selector: ExtendedSelector<T>,
  platform?: Platform,
): Selector | null {
  if (
    isSystemUISelector(selector) ||
    isRelativeSelectorLike(selector) ||
    isRelativeSelector(selector)
  ) {
    return null;
  }
  if (platform === "web" || isTestIDSelector(selector) || isComposableDomSelector(selector)) {
    return selector;
  }
  return null;
}

function buildWebFastPathWaitOptions(
  remaining: number,
  forAction: boolean,
  opts: WaitOptions,
): DomWaitForSelectorOptions {
  const waitOpts: DomWaitForSelectorOptions = {
    timeoutMs: remaining,
    forAction,
    checkHitTest: opts.force ? false : opts.checkHitTest,
    failFastWhenIdle: opts.failFastWhenIdle,
    idleQuietMs: opts.idleQuietMs,
    idleStreams: opts.idleStreams,
    stableFrames: opts.force ? 0 : (opts.actionStableFrames ?? defaultActionStableFrames()),
  };
  if (opts.force) {
    waitOpts.force = true;
  }
  if (opts.armTapGuard && !opts.force) {
    waitOpts.armTapGuard = true;
  }
  return waitOpts;
}

function buildPollReactiveWaitOptions(
  remaining: number,
  forAction: boolean,
  opts?: WaitOptions,
): DomWaitForSelectorOptions {
  const waitOpts: DomWaitForSelectorOptions = {
    timeoutMs: Math.min(remaining, opts?.platform === "web" ? remaining : 1000),
    forAction,
    failFastWhenIdle: opts?.failFastWhenIdle,
    idleQuietMs: opts?.idleQuietMs,
    idleStreams: opts?.idleStreams,
    // Always sent: the in-page runtime has no env, so it would otherwise use its own 2.
    stableFrames: opts?.actionStableFrames ?? defaultActionStableFrames(),
  };
  if (opts?.force) {
    waitOpts.checkHitTest = false;
  } else if (opts?.checkHitTest !== undefined) {
    waitOpts.checkHitTest = opts.checkHitTest;
  }
  if (opts?.armTapGuard && !opts.force) {
    waitOpts.armTapGuard = true;
  }
  return waitOpts;
}

function runSingleWebFastPathAttempt(
  domChannel: DomChannel,
  reactiveDomSelector: Selector,
  remaining: number,
  forAction: boolean,
  opts: WaitOptions,
): Effect.Effect<ReactiveAttemptOutcome, DriverError> {
  const waitOpts = buildWebFastPathWaitOptions(remaining, forAction, opts);
  return Effect.tryPromise({
    try: () => domChannel.waitForSelector?.(reactiveDomSelector, waitOpts) ?? Promise.resolve([]),
    catch: (err) => {
      const msg = Predicate.isError(err) ? err.message : String(err);
      if (isNonRetryableDomError(err) || /context closed/i.test(msg)) {
        return new DriverError({ message: msg });
      }
      return msg;
    },
  }).pipe(
    Effect.map((reactiveMatches): ReactiveAttemptOutcome => {
      if (Array.isArray(reactiveMatches) && reactiveMatches.length > 0) {
        const match = reactiveMatches[reactiveMatches.length - 1];
        if (match) {
          return { kind: "matched", match };
        }
      }
      if (Array.isArray(reactiveMatches) && reactiveMatches.length === 0) {
        return { kind: "empty" };
      }
      return { kind: "error", message: "" };
    }),
    Effect.catchIf(
      (err): err is string => !Schema.is(DriverError)(err),
      (message) => Effect.succeed<ReactiveAttemptOutcome>({ kind: "error", message }),
    ),
  );
}

function buildActionabilityFailureMessage<T extends string>(
  actionDiag: DomActionabilityDiag | null,
  forAction: boolean,
  selector: ExtendedSelector<T>,
  timeout: number,
): string | null {
  if (!forAction || !actionDiag?.found) return null;
  if (actionDiag.pointerEventsNone) {
    return `Element has pointer-events: none (not actionable within ${timeout}ms) — selector: ${formatSelector(selector)}`;
  }
  if (actionDiag.obstructedBy) {
    return `Element is covered by ${actionDiag.obstructedBy} (not actionable within ${timeout}ms) — selector: ${formatSelector(selector)}`;
  }
  if (actionDiag.visible && actionDiag.enabled === false) {
    return `Element is disabled (not actionable within ${timeout}ms) — selector: ${formatSelector(selector)}`;
  }
  return null;
}

function formatHiddenMatchHint(actionDiag: DomActionabilityDiag): string | null {
  if (!actionDiag.found || actionDiag.visible || (actionDiag.matchCount ?? 0) <= 0) return null;
  const reason = actionDiag.hiddenReason ? ` (${actionDiag.hiddenReason})` : "";
  return `Matched ${actionDiag.matchCount} element(s) (${actionDiag.visibleCount ?? 0} visible); picked match is hidden${reason}`;
}

function collectActionabilityHints(
  actionDiag: DomActionabilityDiag | null,
  forAction: boolean,
  lastReactiveErrorMsg?: string,
): string[] {
  const extraHints: string[] = [];
  if (actionDiag) {
    const hiddenHint = formatHiddenMatchHint(actionDiag);
    if (hiddenHint) extraHints.push(hiddenHint);
    if (forAction && actionDiag.lastActionFailure) {
      extraHints.push(`Actionability check failed: ${actionDiag.lastActionFailure}`);
    }
    if (actionDiag.detachedAfterScroll) {
      extraHints.push("Element detached from the DOM after scrolling");
    }
  }
  if (lastReactiveErrorMsg) {
    extraHints.push(`Last DOM channel error: ${lastReactiveErrorMsg}`);
  }
  return extraHints;
}

function fetchDomActionabilityDiag(
  domChannel: DomChannel,
  reactiveDomSelector: Selector,
  lastReactiveErrorMsg?: string,
): Effect.Effect<{ diag: DomActionabilityDiag | null; errorMsg?: string | undefined }> {
  let errorMsg = lastReactiveErrorMsg;
  return Effect.tryPromise({
    try: () =>
      domChannel.evaluate<DomActionabilityDiag>(
        buildDomActionabilityDiagScript(reactiveDomSelector),
      ),
    catch: (diagErr) => {
      const msg = Predicate.isError(diagErr) ? diagErr.message : String(diagErr);
      if (!errorMsg) {
        errorMsg = `DOM actionability diagnostic failed: ${msg}`;
      }
      return new DriverError({ message: msg });
    },
  }).pipe(
    Effect.tapError((error) =>
      Effect.logDebug(`auto-wait actionability diagnostic fallback: ${String(error)}`),
    ),
    Effect.orElseSucceed(() => null),
    Effect.map((diag) => ({ diag, errorMsg })),
  );
}

function failWebFastPathTimeout<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  domChannel: DomChannel,
  reactiveDomSelector: Selector,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  forAction: boolean,
  timeout: number,
  lastReactiveErrorMsg: string | undefined,
  opts: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<never, ElementNotFoundError> {
  if (opts.diagnoseOnTimeout === false) {
    return Effect.fail(
      new ElementNotFoundError({
        message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
        selector,
        timeoutMs: timeout,
      }),
    );
  }
  return Effect.gen(function* () {
    const { diag: actionDiag, errorMsg } = yield* fetchDomActionabilityDiag(
      domChannel,
      reactiveDomSelector,
      lastReactiveErrorMsg,
    );
    const directFailure = buildActionabilityFailureMessage(
      actionDiag,
      forAction,
      selector,
      timeout,
    );
    if (directFailure) {
      return yield* new ElementNotFoundError({
        message: directFailure,
        selector,
        timeoutMs: timeout,
      });
    }
    const extraHints = collectActionabilityHints(actionDiag, forAction, errorMsg);
    if (cache) cache.invalidate();
    const diagRoot = yield* getHierarchy(driver, parse, cache).pipe(
      Effect.tapError((error) =>
        Effect.logDebug(`auto-wait diagnostic hierarchy fallback: ${String(error)}`),
      ),
      Effect.orElseSucceed(() => ({
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        children: [],
      })),
    );
    const diagnostic = diagnoseElementNotFound(diagRoot, selector);
    const diagMessage = formatDiagnostic(diagnostic);
    const hintSuffix = extraHints.length > 0 ? `\n${extraHints.join("\n")}` : "";
    return yield* new ElementNotFoundError({
      message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}${hintSuffix}\n${diagMessage}`,
      selector,
      timeoutMs: timeout,
    });
  });
}

interface WebFastPathState {
  lastReactiveErrorMsg?: string;
  sawEmptyArray: boolean;
}

function handleWebFastPathNonMatch<T extends string>(
  outcome: Exclude<ReactiveAttemptOutcome, { readonly kind: "matched" }>,
  state: WebFastPathState,
  selector: ExtendedSelector<T>,
  start: number,
  timeout: number,
  opts: WaitOptions,
): Effect.Effect<"retry" | "stop", ElementNotFoundError> {
  if (outcome.kind === "empty") {
    state.sawEmptyArray = true;
    if (opts.failFastWhenIdle || Date.now() - start >= timeout) return Effect.succeed("stop");
    const waitMs = Math.min(50, Math.max(10, timeout - (Date.now() - start)));
    return Effect.sleep(Duration.millis(waitMs)).pipe(Effect.as("retry" as const));
  }
  if (outcome.message) {
    state.lastReactiveErrorMsg = outcome.message;
  }
  if (
    state.lastReactiveErrorMsg &&
    /Iframe matching .* not found/i.test(state.lastReactiveErrorMsg)
  ) {
    return Effect.fail(
      new ElementNotFoundError({
        message: `${state.lastReactiveErrorMsg} — selector: ${formatSelector(selector)}`,
        selector,
        timeoutMs: timeout,
      }),
    );
  }
  if (Date.now() - start >= timeout) return Effect.succeed("stop");
  const retryWait = Math.min(60, Math.max(10, timeout - (Date.now() - start)));
  return Effect.sleep(Duration.millis(retryWait)).pipe(Effect.as("retry" as const));
}

function tryWebFastPath<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  domChannel: DomChannel,
  reactiveDomSelector: Selector,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  forAction: boolean,
  start: number,
  timeout: number,
  opts: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<ResolvedElementResult | null, ElementNotFoundError | DriverError> {
  return Effect.gen(function* () {
    const state: WebFastPathState = { sawEmptyArray: false };
    let attemptIdx = 0;

    while (attemptIdx === 0 || Date.now() - start < timeout) {
      attemptIdx += 1;
      const remaining = Math.max(10, timeout - (Date.now() - start));
      const outcome = yield* runSingleWebFastPathAttempt(
        domChannel,
        reactiveDomSelector,
        remaining,
        forAction,
        opts,
      );

      if (outcome.kind === "matched") {
        return {
          element: domMatchToElement(outcome.match),
          channel: "dom" as const,
          tapMode: opts.tapMode ?? "native",
          domMatch: outcome.match,
        };
      }
      const next = yield* handleWebFastPathNonMatch(outcome, state, selector, start, timeout, opts);
      if (next === "stop") break;
    }

    if (state.sawEmptyArray || forAction || Date.now() - start >= timeout) {
      return yield* failWebFastPathTimeout(
        driver,
        domChannel,
        reactiveDomSelector,
        selector,
        parse,
        forAction,
        timeout,
        state.lastReactiveErrorMsg,
        opts,
        cache,
      );
    }
    return null;
  });
}

function settleResolvedElement<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  forAction: boolean,
  settleTimeout: number,
  resolved: ResolvedElementResult,
  channelDiag: ChannelDiagnostics,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<ResolvedElementResult | undefined, DriverError> {
  if (settleTimeout <= 0) return Effect.succeed(resolved);
  return Effect.gen(function* () {
    yield* Effect.sleep(Duration.millis(settleTimeout));
    if (cache) cache.invalidate();
    return yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
      forAction,
      ...ifDefined(opts?.tapMode, (defined) => ({ tapMode: defined })),
      ...ifDefined(opts?.platform, (defined) => ({ platform: defined })),
      diagnostics: channelDiag,
    });
  });
}

function canBlockCrossChannelPolling(platform: Platform | undefined): boolean {
  return (
    platform === "web" ||
    platform === "electron" ||
    platform === "electrobun" ||
    platform === "wasm"
  );
}

function tryReactivePollWait<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  reactiveDomSelector: Selector | null,
  forAction: boolean,
  start: number,
  timeout: number,
  channelDiag: ChannelDiagnostics,
  opts?: WaitOptions,
): Effect.Effect<"mounted" | "fail-fast" | "continue"> {
  const domChannel = driver.domChannel;
  if (
    reactiveDomSelector === null ||
    !canBlockCrossChannelPolling(opts?.platform) ||
    !domChannel?.isConnected() ||
    !domChannel.waitForSelector
  ) {
    return Effect.succeed("continue");
  }
  const remaining = Math.max(0, timeout - (Date.now() - start));
  if (remaining <= 0) return Effect.succeed("continue");
  const waitOpts = buildPollReactiveWaitOptions(remaining, forAction, opts);
  return Effect.tryPromise({
    try: () => domChannel.waitForSelector?.(reactiveDomSelector, waitOpts) ?? Promise.resolve([]),
    catch: (err) => {
      const msg = Predicate.isError(err) ? err.message : String(err);
      channelDiag.lastDomError = `DOM waitForSelector failed: ${msg}`;
      return new DriverError({ message: msg });
    },
  }).pipe(
    Effect.tapError((error) =>
      Effect.logDebug(`auto-wait DOM waitForSelector fallback: ${String(error)}`),
    ),
    Effect.orElseSucceed(() => null),
    Effect.map((reactiveResult): "mounted" | "fail-fast" | "continue" => {
      if (Array.isArray(reactiveResult) && reactiveResult.length > 0) return "mounted";
      if (
        Array.isArray(reactiveResult) &&
        reactiveResult.length === 0 &&
        opts?.failFastWhenIdle &&
        opts.platform === "web"
      ) {
        return "fail-fast";
      }
      return "continue";
    }),
  );
}

function tryWaitForBridgeIdleOnce<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  start: number,
  timeout: number,
  idleState: { waited: boolean },
): Effect.Effect<boolean> {
  if (idleState.waited || !driver.domChannel?.isConnected() || !driver.domChannel.waitForIdle) {
    return Effect.succeed(false);
  }
  idleState.waited = true;
  const remaining = Math.max(0, timeout - (Date.now() - start));
  if (remaining <= 0) return Effect.succeed(false);
  return maybeWaitForBridgeIdle(driver, Math.min(remaining, 1500)).pipe(Effect.as(true));
}

function failPollTimeout<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  timeout: number,
  channelDiag: ChannelDiagnostics,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<never, ElementNotFoundError | DriverError> {
  if (opts?.diagnoseOnTimeout === false) {
    return Effect.fail(
      new ElementNotFoundError({
        message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
        selector,
        timeoutMs: timeout,
      }),
    );
  }
  return Effect.gen(function* () {
    if (cache) cache.invalidate();
    const diagRoot = yield* getHierarchy(driver, parse, cache);
    const diagnostic = diagnoseElementNotFound(diagRoot, selector);
    const diagMessage = formatDiagnostic(diagnostic);
    const domErrSuffix = channelDiag.lastDomError
      ? `\nLast DOM channel error: ${channelDiag.lastDomError}`
      : "";
    return yield* new ElementNotFoundError({
      message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}${domErrSuffix}\n${diagMessage}`,
      selector,
      timeoutMs: timeout,
    });
  });
}

function resolveOnceWithSettle<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  forAction: boolean,
  settleTimeout: number,
  channelDiag: ChannelDiagnostics,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<ResolvedElementResult | undefined, DriverError> {
  return Effect.gen(function* () {
    const resolved = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
      forAction,
      ...ifDefined(opts?.tapMode, (defined) => ({ tapMode: defined })),
      ...ifDefined(opts?.platform, (defined) => ({ platform: defined })),
      diagnostics: channelDiag,
    });
    if (!resolved) return undefined;
    return yield* settleResolvedElement(
      driver,
      selector,
      parse,
      forAction,
      settleTimeout,
      resolved,
      channelDiag,
      opts,
      cache,
    );
  });
}

function pollForResolvedElement<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  reactiveDomSelector: Selector | null,
  parse: HierarchyParser,
  forAction: boolean,
  start: number,
  timeout: number,
  initialPollInterval: number,
  pollInterval: number,
  settleTimeout: number,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<ResolvedElementResult, ElementNotFoundError | DriverError> {
  return Effect.gen(function* () {
    const channelDiag: ChannelDiagnostics = {};
    const idleState = { waited: false };
    let isFirstPoll = true;

    // Ends at the deadline check before the sleep below.
    for (;;) {
      if (!isFirstPoll && cache) cache.invalidate();
      isFirstPoll = false;

      const settled = yield* resolveOnceWithSettle(
        driver,
        selector,
        parse,
        forAction,
        settleTimeout,
        channelDiag,
        opts,
        cache,
      );
      if (settled) return settled;

      const reactiveState = yield* tryReactivePollWait(
        driver,
        reactiveDomSelector,
        forAction,
        start,
        timeout,
        channelDiag,
        opts,
      );
      if (reactiveState === "mounted") continue;
      if (reactiveState === "fail-fast") break;

      if (yield* tryWaitForBridgeIdleOnce(driver, start, timeout, idleState)) continue;

      const elapsed = Date.now() - start;
      // Never sleep past the deadline, and stop only after the poll made at it.
      if (elapsed >= timeout) break;
      const interval = nextInterval(elapsed, timeout, initialPollInterval, pollInterval);
      yield* Effect.sleep(Duration.millis(Math.min(interval, timeout - elapsed)));
    }

    return yield* failPollTimeout(driver, selector, parse, timeout, channelDiag, opts, cache);
  });
}

function canUseWebFastPath(
  domChannel: DomChannel | undefined,
  reactiveDomSelector: Selector | null,
  settleTimeout: number,
  opts?: WaitOptions,
): domChannel is DomChannel {
  return Boolean(
    opts?.platform === "web" &&
    reactiveDomSelector !== null &&
    settleTimeout === 0 &&
    domChannel?.isConnected() &&
    typeof domChannel.waitForSelector === "function",
  );
}

/** Poll until an element matching selector is resolved via DOM or native channel. */
function waitForResolvedAcrossChannels<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  forAction: boolean,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<ResolvedElementResult, ElementNotFoundError | WaitTimeoutError | DriverError> {
  const timeout = opts?.timeout ?? DEFAULT_TIMEOUT;
  const pollInterval = opts?.pollInterval ?? DEFAULT_POLL_INTERVAL;
  const initialPollInterval = opts?.initialPollInterval ?? DEFAULT_INITIAL_POLL_INTERVAL;
  const settleTimeout = opts?.settleTimeout ?? DEFAULT_SETTLE_TIMEOUT;
  const invalidTiming = validateWaitTimingOptions("waitForElement", [
    ["timeout", timeout],
    ["pollInterval", pollInterval],
    ["initialPollInterval", initialPollInterval],
    ["settleTimeout", settleTimeout],
  ]);
  if (invalidTiming) return Effect.fail(invalidTiming);

  return Effect.gen(function* () {
    const start = Date.now();
    const reactiveDomSelector = asReactiveDomSelector(selector, opts?.platform);

    // Single-round-trip web fast path: waitForSelector performs visibility, enabled,
    // scrollIntoView, hit-test, and 2-rAF stability checks inside ONE in-page evaluate,
    // returning the final DomElementMatch directly with zero extra query round trips.
    // Never treat an early empty/failed answer (e.g. page reload/navigation mid-wait)
    // as final before `timeout` expires unless `failFastWhenIdle` is enabled (2.28).
    const initialDomChannel = driver.domChannel;
    if (
      opts &&
      reactiveDomSelector !== null &&
      canUseWebFastPath(initialDomChannel, reactiveDomSelector, settleTimeout, opts)
    ) {
      const fastResult = yield* tryWebFastPath(
        driver,
        initialDomChannel,
        reactiveDomSelector,
        selector,
        parse,
        forAction,
        start,
        timeout,
        opts,
        cache,
      );
      if (fastResult) return fastResult;
    }

    return yield* pollForResolvedElement(
      driver,
      selector,
      reactiveDomSelector,
      parse,
      forAction,
      start,
      timeout,
      initialPollInterval,
      pollInterval,
      settleTimeout,
      opts,
      cache,
    );
  });
}

/** Poll until an element matching selector is found (returns resolved metadata). */
export function waitForResolvedElementResult<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  forAction: boolean,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<ResolvedElementResult, ElementNotFoundError | WaitTimeoutError | DriverError> {
  return timedPhase(
    "wait",
    waitForResolvedAcrossChannels(driver, selector, parse, forAction, opts, cache),
  );
}

/** Poll until an element matching selector is found. */
export function waitForElement<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<Element, ElementNotFoundError | WaitTimeoutError | DriverError> {
  return timedPhase(
    "wait",
    waitForResolvedAcrossChannels(driver, selector, parse, false, opts, cache),
  ).pipe(Effect.map((r) => r.element));
}

/** Poll until an actionable element matching selector is found. */
export function waitForActionElement<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<Element, ElementNotFoundError | WaitTimeoutError | DriverError> {
  return timedPhase(
    "wait",
    waitForResolvedAcrossChannels(driver, selector, parse, true, opts, cache),
  ).pipe(Effect.map((r) => r.element));
}

function tryReactiveWaitForHidden<T extends string>(
  domChannel: DomChannel,
  hiddenDomSelector: Selector,
  selector: ExtendedSelector<T>,
  start: number,
  timeout: number,
): Effect.Effect<boolean, WaitTimeoutError | DriverError> {
  return Effect.gen(function* () {
    let hiddenAttempt = 0;
    while (hiddenAttempt === 0 || Date.now() - start < timeout) {
      hiddenAttempt += 1;
      const remaining = Math.max(10, timeout - (Date.now() - start));
      const hidden = yield* Effect.tryPromise({
        try: () =>
          domChannel.waitForHidden?.(hiddenDomSelector, { timeoutMs: remaining }) ??
          Promise.resolve(false),
        catch: (err) => {
          const msg = Predicate.isError(err) ? err.message : String(err);
          return isNonRetryableDomError(err) || /context closed/i.test(msg)
            ? new DriverError({ message: msg })
            : null;
        },
      }).pipe(
        Effect.catchIf(
          (err): err is null => !Schema.is(DriverError)(err),
          () => Effect.succeed(null),
        ),
      );

      if (hidden === true) return true;
      if (hidden === false && Date.now() - start >= timeout) {
        return yield* new WaitTimeoutError({
          message: `Element still visible after ${timeout}ms — selector: ${formatSelector(selector)}`,
          selector,
          timeoutMs: timeout,
        });
      }
      if (Date.now() - start >= timeout) break;
      yield* Effect.sleep(
        Duration.millis(Math.min(50, Math.max(10, timeout - (Date.now() - start)))),
      );
    }
    return false;
  });
}

function pollUntilNotVisible<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  start: number,
  timeout: number,
  initialPollInterval: number,
  pollInterval: number,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<void, WaitTimeoutError | DriverError> {
  return Effect.gen(function* () {
    const idleState = { waited: false };
    let isFirstPoll = true;

    // Ends at the deadline check before the sleep below.
    for (;;) {
      if (!isFirstPoll && cache) cache.invalidate();
      isFirstPoll = false;

      const resolved = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
        forAction: false,
        ...ifDefined(opts?.platform, (defined) => ({ platform: defined })),
      });
      if (!resolved) return undefined;

      if (yield* tryWaitForBridgeIdleOnce(driver, start, timeout, idleState)) continue;

      const elapsed = Date.now() - start;
      // Never sleep past the deadline, and stop only after the poll made at it.
      if (elapsed >= timeout) break;
      const interval = nextInterval(elapsed, timeout, initialPollInterval, pollInterval);
      yield* Effect.sleep(Duration.millis(Math.min(interval, timeout - elapsed)));
    }
    return yield* new WaitTimeoutError({
      message: `Element still visible after ${timeout}ms — selector: ${formatSelector(selector)}`,
      selector,
      timeoutMs: timeout,
    });
  });
}

/** Poll until element matching selector is NOT visible */
export function waitForNotVisible<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector<T>,
  parse: HierarchyParser,
  opts?: WaitOptions,
  cache?: HierarchyCache,
): Effect.Effect<void, WaitTimeoutError | DriverError> {
  const timeout = opts?.timeout ?? DEFAULT_TIMEOUT;
  const pollInterval = opts?.pollInterval ?? DEFAULT_POLL_INTERVAL;
  const initialPollInterval = opts?.initialPollInterval ?? DEFAULT_INITIAL_POLL_INTERVAL;
  const invalidTiming = validateWaitTimingOptions("waitForNotVisible", [
    ["timeout", timeout],
    ["pollInterval", pollInterval],
    ["initialPollInterval", initialPollInterval],
  ]);
  if (invalidTiming) return Effect.fail(invalidTiming);

  return Effect.gen(function* () {
    const start = Date.now();
    // Single-round-trip MutationObserver wait on web/DOM channels (zero runner polling)
    const domChannel = driver.domChannel;
    const hiddenDomSelector = asReactiveDomSelector(selector, opts?.platform);

    if (
      hiddenDomSelector !== null &&
      canBlockCrossChannelPolling(opts?.platform) &&
      domChannel?.isConnected() &&
      domChannel.waitForHidden
    ) {
      const hidden = yield* tryReactiveWaitForHidden(
        domChannel,
        hiddenDomSelector,
        selector,
        start,
        timeout,
      );
      if (hidden) return undefined;
    }

    return yield* pollUntilNotVisible(
      driver,
      selector,
      parse,
      start,
      timeout,
      initialPollInterval,
      pollInterval,
      opts,
      cache,
    );
  });
}
