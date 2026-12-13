import { whenObj } from "../core/compact.js";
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
} from "../channels/dom-channel.js";

export interface WaitOptions {
  timeout?: number; // default 5000ms
  pollInterval?: number; // default 200ms
  settleTimeout?: number; // default 0ms — wait for hierarchy to stabilize before returning
  /** Starting poll interval for adaptive polling. Default: 50ms. Set equal to pollInterval to disable adaptive backoff. */
  initialPollInterval?: number;
  /** Tap dispatch mode when resolved via DOM channel: "native" (default, real touch) or "dom" (fast synthetic click). */
  tapMode?: TapMode;
  /** Platform hint for coordinate scaling (android physical px vs ios logical pt). */
  platform?: Platform;
  /** Fail early on web when DOM stays idle and document is complete instead of waiting full timeout. */
  failFastWhenIdle?: boolean;
  /** Quiet window in ms before failFastWhenIdle resolves empty. Default: 250. */
  idleQuietMs?: number;
  /** How failFastWhenIdle counts an open EventSource/WebSocket. Default: "busy". */
  idleStreams?: "busy" | "quiet-after-message";
  /** Consecutive stable animation frames required before pointer actions on web. Default: 2. */
  actionStableFrames?: number;
  /** Verify center point via `elementFromPoint` and arm the post-tap moving-target guard on web. Default: true (false on non-rendering engines like obscura). */
  checkHitTest?: boolean;
  /** Post-fill remount verification delay in ms (default: 12). Set 0 for synchronous verify. */
  fillVerifyMs?: number;
  /** Skip actionability checks (enabled, hit-test, stability) when performing an action (Playwright `{ force: true }`). */
  force?: boolean;
  /** Arm the moving-target tap guard inside `waitForSelector` so Direct CDP taps need 0 extra eval RTTs. */
  armTapGuard?: boolean;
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

/** Parse a raw hierarchy string (JSON from web, XML from native — caller provides parser) */
type HierarchyParser = (raw: string) => Element;

function asDumpOnlyDriver<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
): RawDriverService {
  const unsupportedEffect = Effect.fail(
    new DriverError({ message: "Hierarchy dump-only driver adapter" }),
  );
  const unsupported = () => unsupportedEffect;
  return {
    dumpHierarchy: driver.dumpHierarchy,
    tapAtCoordinate: unsupported,
    doubleTapAtCoordinate: unsupported,
    longPressAtCoordinate: unsupported,
    swipe: unsupported,
    inputText: unsupported,
    pressKey: unsupported,
    hideKeyboard: unsupportedEffect,
    takeScreenshot: unsupportedEffect,
    getDeviceInfo: driver.getDeviceInfo,
    launchApp: unsupported,
    stopApp: unsupported,
    killApp: unsupported,
    clearAppState: unsupported,
    openLink: unsupported,
    back: unsupportedEffect,
    evaluate: unsupported,
  };
}

/** Get the hierarchy root — uses cache if provided, otherwise dumps fresh. */
function getHierarchy<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  parse: HierarchyParser,
  cache?: HierarchyCache,
): Effect.Effect<Element, DriverError> {
  if (cache) return cache.get(asDumpOnlyDriver(driver), parse);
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
    try: () => domChannel.waitForIdle!({ timeout: Math.min(timeout, 2500) }),
    catch: (error) =>
      new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`auto-wait waitForIdle fallback: ${String(error)}`)),
    Effect.ignore,
  );
}

function isRelativeSelectorLike(selector: ExtendedSelector<any>): boolean {
  if (typeof selector !== "object" || selector === null) return false;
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

  return Effect.gen(function* () {
    const start = Date.now();
    let waitedForIdle = false;
    let isFirstPoll = true;
    const reactiveDomSelector = asReactiveDomSelector(selector, opts?.platform);

    // Single-round-trip web fast path: waitForSelector performs visibility, enabled,
    // scrollIntoView, hit-test, and 2-rAF stability checks inside ONE in-page evaluate,
    // returning the final DomElementMatch directly with zero extra query round trips.
    // Never treat an early empty/failed answer (e.g. page reload/navigation mid-wait)
    // as final before `timeout` expires unless `failFastWhenIdle` is enabled (2.28).
    const initialDomChannel = driver.domChannel;
    if (
      opts?.platform === "web" &&
      reactiveDomSelector !== null &&
      settleTimeout === 0 &&
      initialDomChannel?.isConnected() &&
      initialDomChannel.waitForSelector
    ) {
      let lastReactiveErrorMsg: string | undefined;
      let sawEmptyArray = false;
      let attemptIdx = 0;

      while (attemptIdx === 0 || Date.now() - start < timeout) {
        attemptIdx += 1;
        const remaining = Math.max(10, timeout - (Date.now() - start));
        const reactiveMatches = yield* Effect.tryPromise({
          try: () =>
            initialDomChannel.waitForSelector!(reactiveDomSelector, {
              timeoutMs: remaining,
              forAction,
              ...whenObj(opts?.force, { force: true }),
              checkHitTest: opts?.force ? false : opts?.checkHitTest,
              failFastWhenIdle: opts?.failFastWhenIdle,
              idleQuietMs: opts?.idleQuietMs,
              idleStreams: opts?.idleStreams,
              ...(opts?.force
                ? { stableFrames: 0 }
                : { stableFrames: opts?.actionStableFrames ?? defaultActionStableFrames() }),
              ...whenObj(opts?.armTapGuard && !opts?.force, { armTapGuard: true }),
            }),
          catch: (err) => {
            const msg = Predicate.isError(err) ? err.message : String(err);
            lastReactiveErrorMsg = msg;
            if (isNonRetryableDomError(err) || /context closed/i.test(msg)) {
              return new DriverError({ message: msg });
            }
            return null;
          },
        }).pipe(
          Effect.catchIf(
            (err): err is null => !(Schema.is(DriverError)(err)),
            () => Effect.succeed(null),
          ),
        );

        if (Array.isArray(reactiveMatches) && reactiveMatches.length > 0) {
          const match = reactiveMatches[reactiveMatches.length - 1]!;
          return {
            element: domMatchToElement(match),
            channel: "dom" as const,
            tapMode: opts?.tapMode ?? "native",
            domMatch: match,
          };
        }
        if (Array.isArray(reactiveMatches) && reactiveMatches.length === 0) {
          sawEmptyArray = true;
          if (opts?.failFastWhenIdle || Date.now() - start >= timeout) {
            break;
          }
          // Page likely reloaded or document swapped mid-wait — retry in new document until deadline (2.28)
          const waitMs = Math.min(50, Math.max(10, timeout - (Date.now() - start)));
          yield* Effect.sleep(Duration.millis(waitMs));
          continue;
        }
        if (lastReactiveErrorMsg && /Iframe matching .* not found/i.test(lastReactiveErrorMsg)) {
          return yield* new ElementNotFoundError({
            message: `${lastReactiveErrorMsg} — selector: ${formatSelector(selector)}`,
            selector,
            timeoutMs: timeout,
          });
        }
        if (Date.now() - start >= timeout) {
          break;
        }
        // Transient navigation/execution context error before deadline — retry in new document
        const retryWait = Math.min(60, Math.max(10, timeout - (Date.now() - start)));
        yield* Effect.sleep(Duration.millis(retryWait));
      }

      if (sawEmptyArray || forAction || Date.now() - start >= timeout) {
        if (opts?.diagnoseOnTimeout === false) {
          return yield* new ElementNotFoundError({
            message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
            selector,
            timeoutMs: timeout,
          });
        }
        const actionDiag = yield* Effect.tryPromise({
          try: () =>
            initialDomChannel.evaluate<{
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
            }>(buildDomActionabilityDiagScript(reactiveDomSelector)),
          catch: (diagErr) => {
            if (!lastReactiveErrorMsg) {
              lastReactiveErrorMsg = `DOM actionability diagnostic failed: ${diagErr instanceof Error ? diagErr.message : String(diagErr)}`;
            }
            return new DriverError({
              message: Predicate.isError(diagErr) ? diagErr.message : String(diagErr),
            });
          },
        }).pipe(
          Effect.tapError((error) =>
            Effect.logDebug(`auto-wait actionability diagnostic fallback: ${String(error)}`),
          ),
          Effect.orElseSucceed(() => null),
        );

        if (forAction && actionDiag?.found && actionDiag.pointerEventsNone) {
          return yield* new ElementNotFoundError({
            message: `Element has pointer-events: none (not actionable within ${timeout}ms) — selector: ${formatSelector(selector)}`,
            selector,
            timeoutMs: timeout,
          });
        }
        if (forAction && actionDiag?.found && actionDiag.obstructedBy) {
          return yield* new ElementNotFoundError({
            message: `Element is covered by ${actionDiag.obstructedBy} (not actionable within ${timeout}ms) — selector: ${formatSelector(selector)}`,
            selector,
            timeoutMs: timeout,
          });
        }
        if (forAction && actionDiag?.found && actionDiag.visible && actionDiag.enabled === false) {
          return yield* new ElementNotFoundError({
            message: `Element is disabled (not actionable within ${timeout}ms) — selector: ${formatSelector(selector)}`,
            selector,
            timeoutMs: timeout,
          });
        }
        const extraHints: string[] = [];
        if (actionDiag?.found && !actionDiag.visible && (actionDiag.matchCount ?? 0) > 0) {
          extraHints.push(
            `Matched ${actionDiag.matchCount} element(s) (${actionDiag.visibleCount ?? 0} visible); picked match is hidden${actionDiag.hiddenReason ? ` (${actionDiag.hiddenReason})` : ""}`,
          );
        }
        if (forAction && actionDiag?.found && actionDiag.pointerEventsNone) {
          extraHints.push("Actionability check failed: element has pointer-events: none");
        }
        if (forAction && actionDiag?.lastActionFailure) {
          extraHints.push(`Actionability check failed: ${actionDiag.lastActionFailure}`);
        }
        if (actionDiag?.detachedAfterScroll) {
          extraHints.push("Element detached from the DOM after scrolling");
        }
        if (lastReactiveErrorMsg) {
          extraHints.push(`Last DOM channel error: ${lastReactiveErrorMsg}`);
        }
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
      }
    }

    const channelDiag: { lastDomError?: string } = {};
    while (isFirstPoll || Date.now() - start < timeout) {
      if (!isFirstPoll && cache) cache.invalidate();
      isFirstPoll = false;

      const resolved = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
        forAction,
        tapMode: opts?.tapMode,
        platform: opts?.platform,
        diagnostics: channelDiag,
      });

      if (resolved) {
        if (settleTimeout > 0) {
          yield* Effect.sleep(Duration.millis(settleTimeout));
          if (cache) cache.invalidate();
          const settled = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
            forAction,
            tapMode: opts?.tapMode,
            platform: opts?.platform,
            diagnostics: channelDiag,
          });
          if (settled) return settled;
        } else {
          return resolved;
        }
      }

      // Reactive MutationObserver wait inside the browser/WebView DOM channel:
      // wakes up in ~1-2ms as soon as the element mounts instead of sleeping 50-200ms per poll tick.
      const domChannel = driver.domChannel;
      if (reactiveDomSelector !== null && domChannel?.isConnected() && domChannel.waitForSelector) {
        const remaining = Math.max(0, timeout - (Date.now() - start));
        if (remaining > 0) {
          const reactiveResult = yield* Effect.tryPromise({
            try: () =>
              domChannel.waitForSelector!(reactiveDomSelector, {
                timeoutMs: Math.min(remaining, opts?.platform === "web" ? remaining : 1000),
                forAction,
                ...(opts?.force
                  ? { checkHitTest: false }
                  : opts?.checkHitTest !== undefined
                    ? { checkHitTest: opts.checkHitTest }
                    : {}),
                failFastWhenIdle: opts?.failFastWhenIdle,
                idleQuietMs: opts?.idleQuietMs,
                idleStreams: opts?.idleStreams,
                // Always sent: the in-page runtime has no env, so it would otherwise use its own 2.
                stableFrames: opts?.actionStableFrames ?? defaultActionStableFrames(),
                ...whenObj(opts?.armTapGuard && !opts?.force, { armTapGuard: true }),
              }),
            catch: (err) => {
              channelDiag.lastDomError = `DOM waitForSelector failed: ${err instanceof Error ? err.message : String(err)}`;
              return new DriverError({ message: Predicate.isError(err) ? err.message : String(err) });
            },
          }).pipe(
            Effect.tapError((error) =>
              Effect.logDebug(`auto-wait DOM waitForSelector fallback: ${String(error)}`),
            ),
            Effect.orElseSucceed(() => null),
          );

          if (Array.isArray(reactiveResult) && reactiveResult.length > 0) {
            // Element mounted! Loop immediately to resolve coordinates & return without sleeping.
            continue;
          }
          if (
            Array.isArray(reactiveResult) &&
            reactiveResult.length === 0 &&
            opts?.failFastWhenIdle &&
            opts?.platform === "web"
          ) {
            // Page is idle & document.readyState === "complete" — fail fast instead of burning full timeout.
            break;
          }
        }
      }

      // If the element isn't in the DOM yet and spana-bridge is connected,
      // wait once for in-flight network/animations/renders to settle instead of blind polling.
      if (!waitedForIdle && driver.domChannel?.isConnected() && driver.domChannel.waitForIdle) {
        waitedForIdle = true;
        const remaining = Math.max(0, timeout - (Date.now() - start));
        if (remaining > 0) {
          yield* maybeWaitForBridgeIdle(driver, Math.min(remaining, 1500));
          continue;
        }
      }

      const elapsed = Date.now() - start;
      const interval = nextInterval(elapsed, timeout, initialPollInterval, pollInterval);
      yield* Effect.sleep(Duration.millis(interval));
    }

    if (opts?.diagnoseOnTimeout === false) {
      return yield* new ElementNotFoundError({
        message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
        selector,
        timeoutMs: timeout,
      });
    }

    // Capture diagnostic info from the last hierarchy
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

  return Effect.gen(function* () {
    const start = Date.now();
    let waitedForIdle = false;
    let isFirstPoll = true;

    // Single-round-trip MutationObserver wait on web/DOM channels (zero runner polling)
    const domChannel = driver.domChannel;
    const hiddenDomSelector = asReactiveDomSelector(selector, opts?.platform);

    if (hiddenDomSelector !== null && domChannel?.isConnected() && domChannel.waitForHidden) {
      let hiddenAttempt = 0;
      while (hiddenAttempt === 0 || Date.now() - start < timeout) {
        hiddenAttempt += 1;
        const remaining = Math.max(10, timeout - (Date.now() - start));
        const hidden = yield* Effect.tryPromise({
          try: () => domChannel.waitForHidden!(hiddenDomSelector, { timeoutMs: remaining }),
          catch: (err) => {
            const msg = Predicate.isError(err) ? err.message : String(err);
            return isNonRetryableDomError(err) || /context closed/i.test(msg)
              ? new DriverError({ message: msg })
              : null;
          },
        }).pipe(
          Effect.catchIf(
            (err): err is null => !(Schema.is(DriverError)(err)),
            () => Effect.succeed(null),
          ),
        );

        if (hidden === true) return undefined;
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
    }

    while (isFirstPoll || Date.now() - start < timeout) {
      if (!isFirstPoll && cache) cache.invalidate();
      isFirstPoll = false;

      const resolved = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
        forAction: false,
        platform: opts?.platform,
      });
      if (!resolved) return undefined;

      if (!waitedForIdle && driver.domChannel?.isConnected() && driver.domChannel.waitForIdle) {
        waitedForIdle = true;
        const remaining = Math.max(0, timeout - (Date.now() - start));
        if (remaining > 0) {
          yield* maybeWaitForBridgeIdle(driver, Math.min(remaining, 1500));
          continue;
        }
      }

      const elapsed = Date.now() - start;
      const interval = nextInterval(elapsed, timeout, initialPollInterval, pollInterval);
      yield* Effect.sleep(Duration.millis(interval));
    }
    return yield* new WaitTimeoutError({
      message: `Element still visible after ${timeout}ms — selector: ${formatSelector(selector)}`,
      selector,
      timeoutMs: timeout,
    });
  });
}
