import { Duration, Effect, Predicate, Schema } from "effect";
import {
  domMatchToElement,
  type DomChannel,
  type DomElementMatch,
  type DomWaitForMatchOptions,
  type DomWaitForMatchResult,
} from "../channels/dom-channel.js";
import { ifDefined, whenObj } from "../core/compact.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError, ElementNotFoundError, TextMismatchError } from "../errors.js";
import type { Element } from "../schemas/element.js";
import {
  isSystemUISelector,
  type ExtendedSelector,
  type Platform,
  type RelativeSelector,
  type Selector,
} from "../schemas/selector.js";
import type { WaitOptions } from "./auto-wait.js";
import { isNonRetryableDomError, resolveElementAcrossChannels } from "./channel-resolver.js";
import { findElementExtended, findElements, formatSelector } from "./element-matcher.js";
import type { HierarchyCache } from "./hierarchy-cache.js";

export type UrlExpectation = string | RegExp | ((url: URL) => boolean);

export type PollMatchResult = { matched: boolean; actual?: string | undefined };

const HIDDEN_DOM_MATCH_KINDS = new Set([
  "text",
  "containsText",
  "matchesText",
  "value",
  "attribute",
  "attached",
]);

export function isRelativeSelectorLike(selector: ExtendedSelector): selector is RelativeSelector {
  if (typeof selector !== "object") return false;
  return (
    "selector" in selector ||
    "below" in selector ||
    "above" in selector ||
    "leftOf" in selector ||
    "rightOf" in selector ||
    "childOf" in selector
  );
}

export function isWebPlatform(platform: Platform | undefined): boolean {
  return platform === "web" || !platform;
}

export function isDomSelector(selector: ExtendedSelector): selector is Selector {
  return !isSystemUISelector(selector) && !isRelativeSelectorLike(selector);
}

export function hasFrameSelector(selector: ExtendedSelector): boolean {
  return typeof selector === "object" && "frame" in selector && Boolean(selector.frame);
}

export function getConnectedDomChannel<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector,
): { domChannel: DomChannel; domSelector: Selector } | undefined {
  if (!isDomSelector(selector)) return undefined;
  const domChannel = driver.domChannel;
  if (!domChannel?.isConnected()) return undefined;
  return { domChannel, domSelector: selector };
}

interface ReactiveDomChannel {
  waitForMatch: NonNullable<DomChannel["waitForMatch"]>;
}

function getWebReactiveDomChannel<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  platform: Platform | undefined,
): ReactiveDomChannel | undefined {
  if (!isWebPlatform(platform)) return undefined;
  const domChannel = driver.domChannel;
  if (!domChannel?.isConnected() || !domChannel.waitForMatch) return undefined;
  return { waitForMatch: domChannel.waitForMatch.bind(domChannel) };
}

export function tryDomQuery(
  domChannel: DomChannel,
  selector: Selector,
): Effect.Effect<DomElementMatch[] | null, DriverError> {
  return Effect.tryPromise({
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
    Effect.withSpan("Spana.tryDomQuery"),
  );
}

function tryDomQueryQuiet(
  domChannel: DomChannel,
  selector: Selector,
): Effect.Effect<DomElementMatch[] | null> {
  return Effect.tryPromise({
    try: () => domChannel.query(selector),
    catch: () => null,
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
    Effect.orElseSucceed(() => null),
  );
}

function tryDomWaitForMatch(
  domChannel: ReactiveDomChannel,
  selector: Selector,
  options: DomWaitForMatchOptions,
  optionsExt?: { failOnContextClosed?: boolean; onError?: (msg: string) => void },
): Effect.Effect<DomWaitForMatchResult | null, DriverError> {
  return Effect.tryPromise({
    try: () => domChannel.waitForMatch(selector, options),
    catch: (err) => {
      const msg = Predicate.isError(err) ? err.message : String(err);
      optionsExt?.onError?.(msg);
      const isFatal =
        isNonRetryableDomError(err) ||
        (Boolean(optionsExt?.failOnContextClosed) && /context closed/i.test(msg));
      return isFatal ? new DriverError({ message: msg }) : null;
    },
  }).pipe(
    Effect.catchIf(
      (err): err is null => !Schema.is(DriverError)(err),
      () => Effect.succeed(null),
    ),
  );
}

function tryDomWaitForMatchQuiet(
  domChannel: ReactiveDomChannel,
  selector: Selector,
  options: DomWaitForMatchOptions,
): Effect.Effect<DomWaitForMatchResult | null> {
  return Effect.tryPromise({
    try: () => domChannel.waitForMatch(selector, options),
    catch: () => null,
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
    Effect.orElseSucceed(() => null),
  );
}

function sleepUntilDeadline(maxMs: number, deadline: number): Effect.Effect<void> {
  return Effect.sleep(Duration.millis(Math.min(maxMs, Math.max(10, deadline - Date.now()))));
}

function resolveTiming(
  opts: WaitOptions | undefined,
  defaults: WaitOptions | undefined,
  defaultPollInterval: number,
) {
  const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
  const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? defaultPollInterval;
  if (
    !Number.isFinite(timeout) ||
    timeout < 0 ||
    !Number.isFinite(pollInterval) ||
    pollInterval <= 0
  ) {
    return {
      error: new DriverError({
        message:
          "assertion waits need a finite nonnegative timeout and a positive finite pollInterval",
        command: "assertion",
      }),
    };
  }
  const start = Date.now();
  return { timeout, pollInterval, start, deadline: start + timeout };
}

export function pickLastPreferVisible(
  matches: DomElementMatch[],
  visibleOnly: boolean,
): DomElementMatch | undefined {
  const visibleMatches = matches.filter((m) => m.visible);
  const lastVisible = visibleMatches[visibleMatches.length - 1];
  return visibleOnly ? lastVisible : (lastVisible ?? matches[matches.length - 1]);
}

export function isCheckedElement(el: {
  checked?: boolean | undefined;
  attributes?: Record<string, string> | undefined;
}): boolean {
  return el.checked === true || el.attributes?.["aria-checked"] === "true";
}

function tryReactiveWaitForSelector(
  domChannel: DomChannel,
  effectiveSelector: Selector,
  timeout: number,
  includeHiddenInWait: boolean,
): Effect.Effect<DomElementMatch[] | null> {
  const waitForSel = domChannel.waitForSelector?.bind(domChannel);
  if (!waitForSel) return Effect.succeed(null);
  return Effect.tryPromise({
    try: () =>
      waitForSel(effectiveSelector, {
        timeoutMs: timeout,
        forAction: false,
        includeHidden: includeHiddenInWait,
        stableFrames: 0,
      }),
    catch: () => null,
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
    Effect.orElseSucceed(() => null),
  );
}

function makeDomNotFoundError(selector: ExtendedSelector, timeout: number): ElementNotFoundError {
  return new ElementNotFoundError({
    message: `Element not found within ${timeout}ms — selector: ${formatSelector(selector)}`,
    selector,
    timeoutMs: timeout,
  });
}

function pollDomMatchFallback(params: {
  domChannel: DomChannel;
  effectiveSelector: Selector;
  originalSelector: ExtendedSelector;
  timeout: number;
  pollInterval: number;
  pickMatch: (matches: DomElementMatch[]) => DomElementMatch | undefined;
}): Effect.Effect<DomElementMatch, ElementNotFoundError> {
  const { domChannel, effectiveSelector, originalSelector, timeout, pollInterval, pickMatch } =
    params;
  const start = Date.now();
  const poll = (): Effect.Effect<DomElementMatch, ElementNotFoundError> =>
    Effect.gen(function* () {
      const matches = yield* tryDomQueryQuiet(domChannel, effectiveSelector);
      const target = matches && matches.length > 0 ? pickMatch(matches) : undefined;
      if (target) return target;
      if (Date.now() - start >= timeout) {
        return yield* makeDomNotFoundError(originalSelector, timeout);
      }
      yield* Effect.sleep(Duration.millis(Math.min(pollInterval, 100)));
      return yield* poll();
    });
  return poll();
}

export const waitForDomMatch = Effect.fn("Spana.waitForDomMatch")(function* (params: {
  domChannel: DomChannel;
  effectiveSelector: Selector;
  originalSelector: ExtendedSelector;
  timeout: number;
  pollInterval: number;
  includeHiddenInWait: boolean;
  pickMatch: (matches: DomElementMatch[]) => DomElementMatch | undefined;
}): Effect.fn.Return<DomElementMatch, ElementNotFoundError> {
  const {
    domChannel,
    effectiveSelector,
    originalSelector,
    timeout,
    includeHiddenInWait,
    pickMatch,
  } = params;
  if (domChannel.waitForSelector) {
    const reactiveMatches = yield* tryReactiveWaitForSelector(
      domChannel,
      effectiveSelector,
      timeout,
      includeHiddenInWait,
    );
    const reactiveTarget =
      reactiveMatches && reactiveMatches.length > 0 ? pickMatch(reactiveMatches) : undefined;
    if (reactiveTarget) return reactiveTarget;
    if (Array.isArray(reactiveMatches)) {
      return yield* makeDomNotFoundError(originalSelector, timeout);
    }
  }
  return yield* pollDomMatchFallback(params);
});

function buildReactiveMismatchError(params: {
  formatError: (
    actual: string | undefined,
    timeout: number,
  ) => { message: string; expected: string };
  lastActual: string | undefined;
  timeout: number;
  detail: string;
  selector: ExtendedSelector;
}): TextMismatchError {
  const err = params.formatError(params.lastActual, params.timeout);
  return new TextMismatchError({
    message: `${err.message}${params.detail}`,
    expected: err.expected,
    actual: params.lastActual,
    selector: params.selector,
  });
}

function isMissingIframeError(msg: string | undefined): boolean {
  return msg !== undefined && /Iframe matching .* not found/i.test(msg);
}

function isDynamicCompilationBlockedError(msg: string | undefined): boolean {
  return (
    msg !== undefined &&
    (/content security policy/i.test(msg) || /unsafe-eval/i.test(msg) || /\bEvalError\b/.test(msg))
  );
}

function formatOptionalReactiveDetail(
  lastActual: string | undefined,
  lastReactiveError: string | undefined,
): string {
  return lastActual === undefined && lastReactiveError ? ` (${lastReactiveError})` : "";
}

function runReactiveDomMatchLoop(params: {
  domChannel: ReactiveDomChannel;
  domSelector: Selector;
  originalSelector: ExtendedSelector;
  domMatchSpec: Omit<DomWaitForMatchOptions, "timeoutMs">;
  timeout: number;
  deadline: number;
  negate: boolean;
  formatError: (
    actual: string | undefined,
    timeout: number,
  ) => { message: string; expected: string };
}): Effect.Effect<"matched" | "fallback", TextMismatchError | DriverError> {
  return Effect.gen(function* () {
    const {
      domChannel,
      domSelector,
      originalSelector,
      domMatchSpec,
      timeout,
      deadline,
      negate,
      formatError,
    } = params;
    let lastActual: string | undefined;
    let lastReactiveError: string | undefined;
    let sawReactiveResult = false;
    let attemptIdx = 0;

    while (attemptIdx === 0 || Date.now() < deadline) {
      attemptIdx += 1;
      const reactive = yield* tryDomWaitForMatch(
        domChannel,
        domSelector,
        {
          ...domMatchSpec,
          ...whenObj(negate, { negate: true }),
          timeoutMs: Math.max(10, deadline - Date.now()),
        },
        {
          failOnContextClosed: true,
          onError: (msg) => {
            lastReactiveError = msg;
          },
        },
      );

      if (reactive?.matched) return "matched";
      if (reactive) {
        sawReactiveResult = true;
        lastActual = reactive.actual ?? lastActual;
      } else if (isMissingIframeError(lastReactiveError)) {
        return yield* buildReactiveMismatchError({
          formatError,
          lastActual,
          timeout,
          detail: ` (${lastReactiveError})`,
          selector: originalSelector,
        });
      } else if (isDynamicCompilationBlockedError(lastReactiveError)) {
        return "fallback";
      }
      if (Date.now() >= deadline) break;
      yield* sleepUntilDeadline(60, deadline);
    }

    if (!sawReactiveResult && Date.now() < deadline) return "fallback";
    return yield* buildReactiveMismatchError({
      formatError,
      lastActual,
      timeout,
      detail: formatOptionalReactiveDetail(lastActual, lastReactiveError),
      selector: originalSelector,
    });
  });
}

function resolveElementForPoll<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  selector: ExtendedSelector;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  platform: Platform | undefined;
  allowHiddenDom: boolean;
}): Effect.Effect<Element | undefined, DriverError> {
  return Effect.gen(function* () {
    const { driver, selector, parse, cache, platform, allowHiddenDom } = params;
    if (allowHiddenDom) {
      const connected = getConnectedDomChannel(driver, selector);
      if (connected) {
        const domMatches = yield* tryDomQuery(connected.domChannel, connected.domSelector);
        const match =
          domMatches && domMatches.length > 0 ? domMatches[domMatches.length - 1] : undefined;
        if (match) return domMatchToElement(match);
      }
    }
    const resolved = yield* resolveElementAcrossChannels(driver, selector, parse, cache, {
      forAction: false,
      ...ifDefined(platform, (defined) => ({ platform: defined })),
    });
    return resolved?.element;
  });
}

function runFallbackPollLoop<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  configPlatform: Platform | undefined;
  selector: ExtendedSelector;
  allowHiddenDom: boolean;
  timeout: number;
  pollInterval: number;
  start: number;
  negate: boolean;
  check: (el: Element) => PollMatchResult;
  formatError: (
    actual: string | undefined,
    timeout: number,
  ) => { message: string; expected: string };
}): Effect.Effect<void, TextMismatchError | DriverError> {
  return Effect.gen(function* () {
    const {
      driver,
      parse,
      cache,
      configPlatform,
      selector,
      allowHiddenDom,
      timeout,
      pollInterval,
      start,
      negate,
      check,
      formatError,
    } = params;
    let lastActual: string | undefined;

    // Ends at the deadline check before the sleep below.
    for (;;) {
      cache.invalidate();
      const element = yield* resolveElementForPoll({
        driver,
        selector,
        parse,
        cache,
        platform: configPlatform,
        allowHiddenDom,
      });
      if (element) {
        const result = check(element);
        if (negate ? !result.matched : result.matched) return undefined;
        lastActual = result.actual;
      }
      // Never sleep past the deadline, and stop only after the poll made at it.
      const elapsed = Date.now() - start;
      if (elapsed >= timeout) break;
      yield* Effect.sleep(Duration.millis(Math.min(pollInterval, timeout - elapsed)));
    }

    const err = formatError(lastActual, timeout);
    return yield* new TextMismatchError({
      message: err.message,
      expected: err.expected,
      actual: lastActual,
      selector,
    });
  });
}

export const pollUntilMatchEffect = Effect.fn("Spana.pollUntilMatchEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  selector: ExtendedSelector;
  opts: WaitOptions | undefined;
  check: (el: Element) => PollMatchResult;
  formatError: (
    actual: string | undefined,
    timeout: number,
  ) => { message: string; expected: string };
  domMatchSpec?: Omit<DomWaitForMatchOptions, "timeoutMs"> | undefined;
  negate?: boolean;
}): Effect.fn.Return<void, TextMismatchError | DriverError> {
  const {
    driver,
    parse,
    cache,
    defaults,
    configPlatform,
    selector,
    opts,
    check,
    formatError,
    domMatchSpec,
    negate = false,
  } = params;
  const timing = resolveTiming(opts, defaults, 200);
  if ("error" in timing) return yield* timing.error;
  const { timeout, pollInterval, start, deadline } = timing;

  // Single-round-trip MutationObserver assertion wait on web/DOM channels (0 runner polling).
  const reactiveDom = domMatchSpec ? getWebReactiveDomChannel(driver, configPlatform) : undefined;
  if (domMatchSpec && reactiveDom && isDomSelector(selector)) {
    const reactiveOutcome = yield* runReactiveDomMatchLoop({
      domChannel: reactiveDom,
      domSelector: selector,
      originalSelector: selector,
      domMatchSpec,
      timeout,
      deadline,
      negate,
      formatError,
    });
    if (reactiveOutcome === "matched") return undefined;
  }

  const allowHiddenDom =
    domMatchSpec?.kind !== undefined && HIDDEN_DOM_MATCH_KINDS.has(domMatchSpec.kind);
  return yield* runFallbackPollLoop({
    driver,
    parse,
    cache,
    configPlatform,
    selector,
    allowHiddenDom,
    timeout,
    pollInterval,
    start,
    negate,
    check,
    formatError,
  });
});

export function formatAttributeMismatchError(
  name: string,
  expectedValue: string | RegExp | undefined,
  actual: string | undefined,
  timeout: number,
  negate: boolean,
) {
  if (expectedValue === undefined) {
    if (negate) {
      return {
        message: `Expected attribute "${name}" NOT to exist but got "${actual ?? ""}" after ${timeout}ms`,
        expected: `not ${name}`,
      };
    }
    return {
      message: `Expected attribute "${name}" to exist but it was not found after ${timeout}ms`,
      expected: name,
    };
  }
  const isRe = Predicate.isRegExp(expectedValue);
  const verb = isRe ? "match" : "be";
  const formatted = isRe ? String(expectedValue) : JSON.stringify(expectedValue);
  if (negate) {
    return {
      message: `Expected attribute "${name}" NOT to ${verb} ${formatted} after ${timeout}ms`,
      expected: `not ${String(expectedValue)}`,
    };
  }
  return {
    message: `Expected attribute "${name}" to ${verb} ${formatted} but got "${actual ?? "(not found)"}" after ${timeout}ms`,
    expected: String(expectedValue),
  };
}

export const countElementsEffect = Effect.fn("Spana.countElementsEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  configPlatform: Platform | undefined;
  selector: ExtendedSelector;
  effectiveSelector: ExtendedSelector;
  opts?: (WaitOptions & { visible?: boolean; includeHidden?: boolean }) | undefined;
}): Effect.fn.Return<number, DriverError> {
  const { driver, parse, cache, configPlatform, effectiveSelector, opts } = params;
  cache.invalidate();
  const visibleOnly = opts?.includeHidden === false || Boolean(opts?.visible);
  const connected = getConnectedDomChannel(driver, effectiveSelector);
  if (connected) {
    const matches = yield* tryDomQuery(connected.domChannel, connected.domSelector);
    if (matches) {
      return visibleOnly ? matches.filter((m) => m.visible).length : matches.length;
    }
  }
  const raw = yield* driver.dumpHierarchy;
  const root = parse(raw);
  if (isRelativeSelectorLike(effectiveSelector)) {
    const resolved = yield* resolveElementAcrossChannels(driver, effectiveSelector, parse, cache, {
      forAction: false,
      ...ifDefined(opts?.platform ?? configPlatform, (defined) => ({ platform: defined })),
    });
    return resolved ? 1 : 0;
  }
  const matched = findElements(root, effectiveSelector);
  return visibleOnly ? matched.filter((el) => el.visible !== false).length : matched.length;
});

type ReactiveStepOutcome = "matched" | "retry" | "deadline" | "fallback";

function runReactiveWaitStep(
  reactiveCall: Effect.Effect<DomWaitForMatchResult | null, DriverError>,
  deadline: number,
  onActual: (actual: string) => void,
): Effect.Effect<ReactiveStepOutcome, DriverError> {
  return Effect.gen(function* () {
    const reactive = yield* reactiveCall;
    if (!reactive) return "fallback";
    if (reactive.matched) return "matched";
    if (reactive.actual !== undefined) onActual(reactive.actual);
    if (Date.now() >= deadline) return "deadline";
    yield* sleepUntilDeadline(30, deadline);
    return "retry";
  });
}

function runReactiveOrPollLoop(params: {
  deadline: number;
  pollInterval: number;
  tryReactive: () => Effect.Effect<ReactiveStepOutcome, DriverError>;
  pollOnce: () => Effect.Effect<boolean, DriverError>;
}): Effect.Effect<boolean, DriverError> {
  const { deadline, pollInterval, tryReactive, pollOnce } = params;
  const step = (): Effect.Effect<boolean, DriverError> =>
    Effect.gen(function* () {
      const outcome = yield* tryReactive();
      switch (outcome) {
        case "matched":
          return true;
        case "deadline":
          return false;
        case "retry":
          return yield* step();
        case "fallback":
          break;
      }

      if (yield* pollOnce()) return true;
      if (Date.now() >= deadline) return false;
      yield* sleepUntilDeadline(pollInterval, deadline);
      return yield* step();
    });
  return step();
}

function probeElementAttached<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector,
  parse: (raw: string) => Element,
): Effect.Effect<boolean, DriverError> {
  return Effect.gen(function* () {
    const connected = getConnectedDomChannel(driver, selector);
    if (connected) {
      const matches = yield* tryDomQuery(connected.domChannel, connected.domSelector);
      return matches ? matches.length > 0 : false;
    }
    const raw = yield* driver.dumpHierarchy;
    const root = parse(raw);
    if (isRelativeSelectorLike(selector)) return findElementExtended(root, selector) !== undefined;
    return findElements(root, selector).length > 0;
  });
}

function formatAttachedMismatchError(
  selector: ExtendedSelector,
  lastActual: string | undefined,
  timeout: number,
  negate: boolean,
): TextMismatchError {
  return new TextMismatchError({
    message: negate
      ? `Expected element NOT to be attached after ${timeout}ms — selector: ${formatSelector(selector)}`
      : `Expected element to be attached after ${timeout}ms — selector: ${formatSelector(selector)}`,
    expected: negate ? "detached" : "attached",
    actual: lastActual ?? (negate ? "attached" : "detached"),
    selector,
  });
}

export const assertAttachedEffect = Effect.fn("Spana.assertAttachedEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  selector: ExtendedSelector;
  opts?: WaitOptions | undefined;
  negate?: boolean;
}): Effect.fn.Return<void, TextMismatchError | DriverError> {
  const { driver, parse, cache, defaults, configPlatform, selector, opts, negate = false } = params;
  const timing = resolveTiming(opts, defaults, 100);
  if ("error" in timing) return yield* timing.error;
  const { timeout, pollInterval, deadline } = timing;
  let lastActual: string | undefined;

  const ok = yield* runReactiveOrPollLoop({
    deadline,
    pollInterval,
    tryReactive: () => {
      const reactiveDom = getWebReactiveDomChannel(driver, configPlatform);
      if (!reactiveDom || !isDomSelector(selector)) return Effect.succeed("fallback" as const);
      return runReactiveWaitStep(
        tryDomWaitForMatch(reactiveDom, selector, {
          kind: "attached",
          ...whenObj(negate, { negate: true }),
          timeoutMs: Math.max(50, deadline - Date.now()),
        }),
        deadline,
        (actual) => {
          lastActual = actual;
        },
      );
    },
    pollOnce: () =>
      Effect.gen(function* () {
        cache.invalidate();
        const attached = yield* probeElementAttached(driver, selector, parse);
        lastActual = attached ? "attached" : "detached";
        return negate ? !attached : attached;
      }),
  });

  if (ok) return undefined;
  return yield* formatAttachedMismatchError(selector, lastActual, timeout, negate);
});

function testRegExp(pattern: RegExp, value: string): boolean {
  return new RegExp(pattern.source, pattern.flags).test(value);
}

function readDocumentTitle<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
): Effect.Effect<string> {
  return driver
    .evaluate<string>("typeof document !== 'undefined' ? String(document.title || '') : ''")
    .pipe(
      Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
      Effect.orElseSucceed(() => ""),
    );
}

function formatTitleMismatchError(
  expected: string | RegExp,
  lastTitle: string,
  timeout: number,
  negate: boolean,
): TextMismatchError {
  const formatted = Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected);
  return new TextMismatchError({
    message: negate
      ? `Expected title NOT to match ${formatted} but got ${JSON.stringify(lastTitle)} after ${timeout}ms`
      : `Expected title ${formatted} but got ${JSON.stringify(lastTitle)} after ${timeout}ms`,
    expected: negate ? `not ${String(expected)}` : String(expected),
    actual: lastTitle,
    selector: "title",
  });
}

export const waitForTitleEffect = Effect.fn("Spana.waitForTitleEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  expected: string | RegExp;
  opts?: WaitOptions | undefined;
  negate?: boolean;
}): Effect.fn.Return<void, TextMismatchError | DriverError> {
  const { driver, defaults, configPlatform, expected, opts, negate = false } = params;
  const timing = resolveTiming(opts, defaults, 100);
  if ("error" in timing) return yield* timing.error;
  const { timeout, pollInterval, deadline } = timing;
  let lastTitle = "";
  const matchesTitle = (t: string): boolean =>
    Predicate.isRegExp(expected) ? testRegExp(expected, t) : t === expected;

  const ok = yield* runReactiveOrPollLoop({
    deadline,
    pollInterval,
    tryReactive: () => {
      const reactiveDom = getWebReactiveDomChannel(driver, configPlatform);
      if (!reactiveDom) return Effect.succeed("fallback" as const);
      return runReactiveWaitStep(
        tryDomWaitForMatchQuiet(
          reactiveDom,
          "",
          buildPatternMatchOptions("title", expected, negate, Math.max(50, deadline - Date.now())),
        ),
        deadline,
        (actual) => {
          lastTitle = actual;
        },
      );
    },
    pollOnce: () =>
      Effect.map(readDocumentTitle(driver), (title) => {
        lastTitle = title;
        return negate ? !matchesTitle(title) : matchesTitle(title);
      }),
  });

  if (ok) return undefined;
  return yield* formatTitleMismatchError(expected, lastTitle, timeout, negate);
});

function readElementCount<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector,
  parse: (raw: string) => Element,
  visibleOnly: boolean,
): Effect.Effect<number, DriverError> {
  return Effect.gen(function* () {
    const connected = getConnectedDomChannel(driver, selector);
    if (connected) {
      const matches = yield* tryDomQuery(connected.domChannel, connected.domSelector);
      if (matches) {
        return visibleOnly ? matches.filter((m) => m.visible).length : matches.length;
      }
    }
    const raw = yield* driver.dumpHierarchy;
    const root = parse(raw);
    if (isRelativeSelectorLike(selector)) {
      return findElementExtended(root, selector) === undefined ? 0 : 1;
    }
    const matched = findElements(root, selector);
    return visibleOnly ? matched.filter((el) => el.visible !== false).length : matched.length;
  });
}

function formatCountMismatchError(
  selector: ExtendedSelector,
  expectedCount: number,
  lastActualStr: string | undefined,
  lastCount: number,
  timeout: number,
  negate: boolean,
): TextMismatchError {
  const finalActual = lastActualStr ?? String(lastCount >= 0 ? lastCount : 0);
  return new TextMismatchError({
    message: negate
      ? `Expected count NOT to be ${expectedCount} after ${timeout}ms — selector: ${formatSelector(selector)}`
      : `Expected count ${expectedCount} but got ${finalActual} after ${timeout}ms — selector: ${formatSelector(selector)}`,
    expected: negate ? `not ${expectedCount}` : String(expectedCount),
    actual: finalActual,
    selector,
  });
}

export const assertCountEffect = Effect.fn("Spana.assertCountEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  selector: ExtendedSelector;
  expectedCount: number;
  opts?: (WaitOptions & { visible?: boolean }) | undefined;
  negate?: boolean;
}): Effect.fn.Return<void, TextMismatchError | DriverError> {
  const {
    driver,
    parse,
    cache,
    defaults,
    configPlatform,
    selector,
    expectedCount,
    opts,
    negate = false,
  } = params;
  if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
    return yield* new DriverError({
      message: "assertCount() needs a nonnegative safe integer expected count",
      command: "assertCount",
    });
  }
  const timing = resolveTiming(opts, defaults, 200);
  if ("error" in timing) return yield* timing.error;
  const { timeout, pollInterval, deadline } = timing;
  const visibleOnly = Boolean(opts?.visible);
  let lastCount = -1;
  let lastActualStr: string | undefined;

  const ok = yield* runReactiveOrPollLoop({
    deadline,
    pollInterval,
    tryReactive: () => {
      const reactiveDom = getWebReactiveDomChannel(driver, configPlatform);
      if (!reactiveDom || !isDomSelector(selector)) return Effect.succeed("fallback" as const);
      return runReactiveWaitStep(
        tryDomWaitForMatch(reactiveDom, selector, {
          kind: "count",
          expectedCount,
          ...whenObj(visibleOnly, { visibleOnly: true }),
          ...whenObj(negate, { negate: true }),
          timeoutMs: Math.max(50, deadline - Date.now()),
        }),
        deadline,
        (actual) => {
          lastActualStr = actual;
        },
      );
    },
    pollOnce: () =>
      Effect.gen(function* () {
        cache.invalidate();
        const count = yield* readElementCount(driver, selector, parse, visibleOnly);
        lastCount = count;
        lastActualStr = String(count);
        return negate ? count !== expectedCount : count === expectedCount;
      }),
  });

  if (ok) return undefined;
  return yield* formatCountMismatchError(
    selector,
    expectedCount,
    lastActualStr,
    lastCount,
    timeout,
    negate,
  );
});

function buildPatternMatchOptions(
  kind: "title" | "url",
  expected: string | RegExp,
  negate: boolean,
  timeoutMs: number,
): DomWaitForMatchOptions {
  const opts: DomWaitForMatchOptions = { kind, timeoutMs };
  if (Predicate.isRegExp(expected)) {
    opts.patternSource = expected.source;
    opts.patternFlags = expected.flags;
  } else {
    opts.expected = expected;
  }
  if (negate) {
    opts.negate = true;
  }
  return opts;
}

function createUrlMatcher(expected: UrlExpectation): (url: string) => boolean {
  if (typeof expected === "function") {
    return (url: string) => {
      // Playwright passes the predicate a URL; an unparsable one (about:blank aside) never matches.
      if (!URL.canParse(url)) return false;
      return expected(new URL(url));
    };
  }
  if (Predicate.isRegExp(expected)) {
    return (url: string) => testRegExp(expected, url);
  }
  return (url: string) => url === expected || url.includes(expected);
}

function describeUrlExpectation(expected: UrlExpectation): string {
  if (typeof expected === "function") return "matching the predicate";
  if (Predicate.isRegExp(expected)) return String(expected);
  return JSON.stringify(expected);
}

function readCurrentUrl<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
): Effect.Effect<string> {
  const source = driver.getUrl
    ? driver.getUrl()
    : driver.evaluate<string>(
        "typeof window !== 'undefined' && window.location ? window.location.href : ''",
      );
  return source.pipe(
    Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
    Effect.orElseSucceed(() => ""),
  );
}

function createRecentNavChecker<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  matchesUrl: (url: string) => boolean,
  negate: boolean,
): () => boolean {
  const initialNavUrls = driver.getNavigationUrls ? driver.getNavigationUrls() : [];
  const navMark = initialNavUrls.length;
  const lastPreMarkUrl = navMark > 0 ? initialNavUrls[navMark - 1] : undefined;
  return () => {
    if (negate || !driver.getNavigationUrls) return false;
    const all = driver.getNavigationUrls();
    const sinceMark = all.slice(Math.min(navMark, all.length));
    if (sinceMark.some((u) => matchesUrl(u))) return true;
    // Also check the latest committed URL right before waitForURL started (redirect right before call)
    return Boolean(lastPreMarkUrl && matchesUrl(lastPreMarkUrl));
  };
}

function tryReactiveUrlStep(
  reactiveDom: ReactiveDomChannel,
  staticExpected: string | RegExp,
  negate: boolean,
  deadline: number,
): Effect.Effect<DomWaitForMatchResult | null> {
  const remaining = Math.max(50, deadline - Date.now());
  return tryDomWaitForMatchQuiet(
    reactiveDom,
    "",
    buildPatternMatchOptions("url", staticExpected, negate, Math.min(remaining, 300)),
  );
}

function isUrlSatisfied(
  url: string,
  matchesUrl: (u: string) => boolean,
  checkRecentNavUrls: () => boolean,
  negate: boolean,
): boolean {
  return negate ? !matchesUrl(url) : matchesUrl(url) || checkRecentNavUrls();
}

function formatUrlMismatchError(
  describeExpected: string,
  lastUrl: string,
  timeout: number,
  negate: boolean,
): TextMismatchError {
  return new TextMismatchError({
    message: negate
      ? `Expected URL NOT to match ${describeExpected} but got ${JSON.stringify(lastUrl)} after ${timeout}ms`
      : `Expected URL ${describeExpected} but got ${JSON.stringify(lastUrl)} after ${timeout}ms`,
    expected: negate ? `not ${describeExpected}` : describeExpected,
    actual: lastUrl,
    selector: "url",
  });
}

function tryReactiveUrlOnce<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  configPlatform: Platform | undefined;
  staticExpected: string | RegExp | null;
  checkRecentNavUrls: () => boolean;
  negate: boolean;
  deadline: number;
}): Effect.Effect<{ matched: boolean; actual?: string | undefined }> {
  const { driver, configPlatform, staticExpected, checkRecentNavUrls, negate, deadline } = params;
  const reactiveDom =
    staticExpected !== null ? getWebReactiveDomChannel(driver, configPlatform) : undefined;
  if (!reactiveDom || staticExpected === null) {
    return Effect.succeed({ matched: false });
  }
  return Effect.map(
    tryReactiveUrlStep(reactiveDom, staticExpected, negate, deadline),
    (reactive) => ({
      matched: Boolean(reactive?.matched) || checkRecentNavUrls(),
      actual: reactive?.actual,
    }),
  );
}

function pollUrlUntilDeadline<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  configPlatform: Platform | undefined;
  staticExpected: string | RegExp | null;
  matchesUrl: (url: string) => boolean;
  checkRecentNavUrls: () => boolean;
  negate: boolean;
  deadline: number;
  pollInterval: number;
  initialUrl: string;
}): Effect.Effect<{ matched: boolean; lastUrl: string }> {
  return Effect.gen(function* () {
    const {
      driver,
      configPlatform,
      staticExpected,
      matchesUrl,
      checkRecentNavUrls,
      negate,
      deadline,
      pollInterval,
    } = params;
    let lastUrl = params.initialUrl;

    while (Date.now() < deadline) {
      if (checkRecentNavUrls()) return { matched: true, lastUrl };
      const reactive = yield* tryReactiveUrlOnce({
        driver,
        configPlatform,
        staticExpected,
        checkRecentNavUrls,
        negate,
        deadline,
      });
      if (reactive.matched) return { matched: true, lastUrl };
      if (reactive.actual) lastUrl = reactive.actual;

      const url = yield* readCurrentUrl(driver);
      if (url) lastUrl = url;
      if (isUrlSatisfied(url, matchesUrl, checkRecentNavUrls, negate)) {
        return { matched: true, lastUrl };
      }
      if (Date.now() >= deadline) break;
      yield* sleepUntilDeadline(pollInterval, deadline);
    }
    return { matched: false, lastUrl };
  });
}

export const waitForUrlEffect = Effect.fn("Spana.waitForUrlEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  expected: UrlExpectation;
  opts?: WaitOptions | undefined;
  negate?: boolean;
}): Effect.fn.Return<void, TextMismatchError | DriverError> {
  const { driver, defaults, configPlatform, expected, opts, negate = false } = params;
  const timing = resolveTiming(opts, defaults, 100);
  if ("error" in timing) return yield* timing.error;
  const { timeout, pollInterval, deadline } = timing;
  const matchesUrl = createUrlMatcher(expected);
  // The in-page reactive wait takes a string or RegExp; a predicate is polled from here.
  const staticExpected = typeof expected === "function" ? null : expected;
  const checkRecentNavUrls = createRecentNavChecker(driver, matchesUrl, negate);

  // Fast path: non-negated waitForURL can resolve in 0 CDP RTTs if a committed navigation URL already matches.
  if (!negate && checkRecentNavUrls()) return undefined;

  // Immediate check before invoking reactive DOM wait (catches rapid redirect & current URL)
  const initialUrl = yield* readCurrentUrl(driver);
  if (isUrlSatisfied(initialUrl, matchesUrl, checkRecentNavUrls, negate)) return undefined;

  const outcome = yield* pollUrlUntilDeadline({
    driver,
    configPlatform,
    staticExpected,
    matchesUrl,
    checkRecentNavUrls,
    negate,
    deadline,
    pollInterval,
    initialUrl,
  });
  if (outcome.matched) return undefined;
  return yield* formatUrlMismatchError(
    describeUrlExpectation(expected),
    outcome.lastUrl,
    timeout,
    negate,
  );
});
