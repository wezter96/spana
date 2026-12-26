import { Duration, Effect, Result } from "effect";
import {
  buildDomActionabilityDiagScript,
  buildDomArmTapGuardBySelectorScript,
  buildDomFindElementScript,
  buildDomFocusScript,
  buildDomSelectEditableContentsScript,
  buildDomSelectOptionScript,
  type DomChannel,
  type SelectOptionInput,
} from "../channels/dom-channel.js";
import { ifDefined, whenObj } from "../core/compact.js";
import { addStepTimingEffect, timedPhase } from "../core/step-timing.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import {
  DriverError,
  ElementNotFoundError,
  type WaitTimeoutError,
  formatError as formatUnknownError,
} from "../errors.js";
import type { Element } from "../schemas/element.js";
import {
  isSystemUISelector,
  type ExtendedSelector,
  type Platform,
  type Selector,
  type TapMode,
} from "../schemas/selector.js";
import {
  waitForActionElement,
  waitForResolvedElementResult,
  type WaitOptions,
} from "./auto-wait.js";
import type { ResolvedElementResult } from "./channel-resolver.js";
import {
  getConnectedDomChannel,
  hasFrameSelector,
  isDomSelector,
  isRelativeSelectorLike,
  isWebPlatform,
  tryDomQuery,
} from "./coordinator-assertions.js";
import { centerOf, formatSelector } from "./element-matcher.js";
import type { HierarchyCache } from "./hierarchy-cache.js";

function hasEvaluateFast(
  channel: DomChannel,
): channel is DomChannel & { evaluateFast: <U>(script: string) => Promise<U> } {
  return "evaluateFast" in channel && typeof channel.evaluateFast === "function";
}

function resolveTapPoint(
  resolved: ResolvedElementResult,
  platform: Platform | undefined,
): { x: number; y: number } {
  const clickPoint = resolved.domMatch?.clickPoint;
  if (!clickPoint) return centerOf(resolved.element);
  const frame = resolved.webViewFrame;
  const isDirectWebFrame =
    !frame || (frame.x === 0 && frame.y === 0 && platform !== "ios" && platform !== "android");
  return isDirectWebFrame ? clickPoint : centerOf(resolved.element);
}

function tryDomBooleanFallback(fn: () => Promise<boolean>): Effect.Effect<boolean> {
  return Effect.tryPromise({
    try: fn,
    catch: () => false,
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
    Effect.orElseSucceed(() => false),
  );
}

function pollDomBoolean(
  attempt: () => Promise<boolean>,
  timeout: number,
  pollInterval: number,
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeout;
    while (true) {
      const ok = yield* tryDomBooleanFallback(attempt);
      if (ok) return true;
      if (Date.now() >= deadline) return false;
      yield* Effect.sleep(Duration.millis(Math.min(pollInterval, 100)));
    }
  });
}

function canUseInlineTapGuard<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  selector: ExtendedSelector;
  skipHitTestGuard: boolean;
  effectiveTapMode: TapMode;
  allowDomTap: boolean | undefined;
  mergedOpts: WaitOptions;
}): boolean {
  const { driver, selector, skipHitTestGuard, effectiveTapMode, allowDomTap, mergedOpts } = params;
  if (skipHitTestGuard) return false;
  if (allowDomTap && effectiveTapMode === "dom") return false;
  if (!isWebPlatform(mergedOpts.platform)) return false;
  if ((mergedOpts.settleTimeout ?? 0) !== 0) return false;
  if (!isDomSelector(selector) || hasFrameSelector(selector)) return false;
  return Boolean(driver.domChannel?.isConnected() && driver.domChannel.supportsInlineTapGuard?.());
}

function buildRelativeTapGuardArmScript(
  x: number,
  y: number,
  resolved: ResolvedElementResult,
): string {
  const expectedId = JSON.stringify(resolved.domMatch?.id ?? resolved.element.id ?? null);
  const expectedTag = JSON.stringify(resolved.domMatch?.tag ?? null);
  const expectedText = JSON.stringify(resolved.domMatch?.text ?? resolved.element.text ?? null);
  return `((tx, ty, expectedId, expectedTag, expectedText) => {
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
                })(${x}, ${y}, ${expectedId}, ${expectedTag}, ${expectedText})`;
}

const TAP_GUARD_CHECK_SCRIPT = `(() => {
                    const m = Boolean(window.__spanaTapMissed);
                    if (window.__spanaTapGuardCleanup) window.__spanaTapGuardCleanup();
                    delete window.__spanaTapMissed;
                    return m;
                  })()`;

function dispatchWithFallbackTapGuard<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  selector: ExtendedSelector;
  x: number;
  y: number;
  resolved: ResolvedElementResult;
  performPointer: (
    x: number,
    y: number,
    resolved: { channel: string; element: Element },
  ) => Effect.Effect<void, DriverError>;
}): Effect.Effect<boolean, DriverError> {
  return Effect.gen(function* () {
    const { driver, selector, x, y, resolved, performPointer } = params;
    const armScript = !isRelativeSelectorLike(selector)
      ? buildDomArmTapGuardBySelectorScript(selector)
      : buildRelativeTapGuardArmScript(x, y, resolved);
    const armed = yield* tryDomBooleanFallback(
      () => driver.domChannel?.evaluate<boolean>(armScript) ?? Promise.resolve(false),
    );

    yield* timedPhase("dispatch", performPointer(x, y, resolved));
    if (!armed || !driver.domChannel) return false;

    const domCh = driver.domChannel;
    return yield* tryDomBooleanFallback(() =>
      hasEvaluateFast(domCh)
        ? domCh.evaluateFast<boolean>(TAP_GUARD_CHECK_SCRIPT)
        : domCh.evaluate<boolean>(TAP_GUARD_CHECK_SCRIPT),
    );
  });
}

function dispatchPointerWithOptionalGuard<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  selector: ExtendedSelector;
  x: number;
  y: number;
  resolved: ResolvedElementResult;
  guardActive: boolean;
  canInlineTapGuard: boolean;
  performPointer: (
    x: number,
    y: number,
    resolved: { channel: string; element: Element },
  ) => Effect.Effect<void, DriverError>;
}): Effect.Effect<boolean, DriverError> {
  return Effect.gen(function* () {
    const { driver, selector, x, y, resolved, guardActive, canInlineTapGuard, performPointer } =
      params;
    if (!guardActive) {
      yield* timedPhase("dispatch", performPointer(x, y, resolved));
      return false;
    }
    if (canInlineTapGuard) {
      yield* timedPhase("dispatch", performPointer(x, y, resolved));
      return yield* timedPhase(
        "guard",
        tryDomBooleanFallback(() => driver.domChannel?.checkTapGuard?.() ?? Promise.resolve(false)),
      );
    }
    return yield* dispatchWithFallbackTapGuard({
      driver,
      selector,
      x,
      y,
      resolved,
      performPointer,
    });
  });
}

function tryDomTapFastPath<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  selector: ExtendedSelector;
  allowDomTap: boolean | undefined;
  effectiveTapMode: TapMode;
  resolvedChannel: string;
}): Effect.Effect<boolean, DriverError> {
  const { driver, selector, allowDomTap, effectiveTapMode, resolvedChannel } = params;
  if (!allowDomTap || resolvedChannel !== "dom" || effectiveTapMode !== "dom") {
    return Effect.succeed(false);
  }
  if (isRelativeSelectorLike(selector) || !driver.domChannel) {
    return Effect.succeed(false);
  }
  const domChannel = driver.domChannel;
  return Effect.tryPromise({
    try: () => domChannel.tapDom(selector),
    catch: (e) => new DriverError({ message: `DOM tap failed: ${formatUnknownError(e)}` }),
  });
}

function isGuardActiveForResolved<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  selector: ExtendedSelector,
  resolvedChannel: string,
  skipHitTestGuard: boolean,
): boolean {
  if (skipHitTestGuard || resolvedChannel !== "dom" || isSystemUISelector(selector)) return false;
  return Boolean(driver.domChannel?.isConnected());
}

function dismissInlineTapGuardIfArmed<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  inlineGuard: boolean,
): Effect.Effect<void> {
  if (!inlineGuard || !driver.domChannel?.checkTapGuard) return Effect.void;
  return Effect.asVoid(
    tryDomBooleanFallback(() => driver.domChannel?.checkTapGuard?.() ?? Promise.resolve(false)),
  );
}

function runSingleGuardedPointerAttempt<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  configPlatform: Platform | undefined;
  afterMutation: () => Effect.Effect<void>;
  selector: ExtendedSelector;
  mergedOpts: WaitOptions;
  effectiveTapMode: TapMode;
  skipHitTestGuard: boolean;
  inlineGuard: boolean;
  deadline: number;
  performPointer: (
    x: number,
    y: number,
    resolved: { channel: string; element: Element },
  ) => Effect.Effect<void, DriverError>;
  options?:
    | {
        allowDomTap?: boolean;
        shouldSkip?: (element: Element) => boolean;
      }
    | undefined;
}): Effect.Effect<
  "done" | "skipped" | "missed",
  ElementNotFoundError | WaitTimeoutError | DriverError
> {
  return Effect.gen(function* () {
    const {
      driver,
      parse,
      cache,
      configPlatform,
      afterMutation,
      selector,
      mergedOpts,
      effectiveTapMode,
      skipHitTestGuard,
      inlineGuard,
      deadline,
      performPointer,
      options,
    } = params;

    const resolved = yield* waitForResolvedElementResult(
      driver,
      selector,
      parse,
      true,
      {
        ...mergedOpts,
        timeout: Math.max(50, deadline - Date.now()),
        ...whenObj(inlineGuard, { armTapGuard: true }),
      },
      cache,
    );

    if (options?.shouldSkip?.(resolved.element)) {
      yield* dismissInlineTapGuardIfArmed(driver, inlineGuard);
      return "skipped";
    }

    const domTapped = yield* tryDomTapFastPath({
      driver,
      selector,
      allowDomTap: options?.allowDomTap,
      effectiveTapMode,
      resolvedChannel: resolved.channel,
    });
    if (domTapped) {
      yield* timedPhase("settle", afterMutation());
      return "done";
    }

    const { x, y } = resolveTapPoint(resolved, configPlatform);
    const guardActive = isGuardActiveForResolved(
      driver,
      selector,
      resolved.channel,
      skipHitTestGuard,
    );
    const missed = yield* dispatchPointerWithOptionalGuard({
      driver,
      selector,
      x,
      y,
      resolved,
      guardActive,
      canInlineTapGuard: inlineGuard,
      performPointer,
    });
    if (missed) return "missed";

    yield* timedPhase("settle", afterMutation());
    return "done";
  });
}

function resolvePointerActionConfig(
  opts: WaitOptions | undefined,
  defaults: WaitOptions | undefined,
  configTapMode: TapMode | undefined,
  configPlatform: Platform | undefined,
) {
  const effectiveTapMode: TapMode = opts?.tapMode ?? configTapMode ?? "native";
  const totalTimeout = opts?.timeout ?? defaults?.timeout ?? 5000;
  const mergedOpts: WaitOptions = {
    ...defaults,
    ...opts,
    tapMode: effectiveTapMode,
    platform: opts?.platform ?? configPlatform,
  };
  const skipHitTestGuard = opts?.force === true || mergedOpts.checkHitTest === false;
  return {
    effectiveTapMode,
    totalTimeout,
    deadline: Date.now() + totalTimeout,
    mergedOpts,
    skipHitTestGuard,
  };
}

export const runGuardedPointerActionEffect = Effect.fn("Spana.runGuardedPointerActionEffect")(
  function* <T extends string, R extends string>(params: {
    driver: RawDriverService<T, R>;
    parse: (raw: string) => Element;
    cache: HierarchyCache;
    defaults: WaitOptions | undefined;
    configTapMode: TapMode | undefined;
    configPlatform: Platform | undefined;
    afterMutation: () => Effect.Effect<void>;
    selector: ExtendedSelector;
    opts: WaitOptions | undefined;
    actionLabel: string;
    performPointer: (
      x: number,
      y: number,
      resolved: { channel: string; element: Element },
    ) => Effect.Effect<void, DriverError>;
    options?:
      | {
          allowDomTap?: boolean;
          shouldSkip?: (element: Element) => boolean;
        }
      | undefined;
  }): Effect.fn.Return<boolean, ElementNotFoundError | WaitTimeoutError | DriverError> {
    const {
      driver,
      parse,
      cache,
      defaults,
      configTapMode,
      configPlatform,
      afterMutation,
      selector,
      opts,
      actionLabel,
      performPointer,
      options,
    } = params;
    const { effectiveTapMode, totalTimeout, deadline, mergedOpts, skipHitTestGuard } =
      resolvePointerActionConfig(opts, defaults, configTapMode, configPlatform);
    const inlineGuard = canUseInlineTapGuard({
      driver,
      selector,
      skipHitTestGuard,
      effectiveTapMode,
      allowDomTap: options?.allowDomTap,
      mergedOpts,
    });
    let attempts = 0;

    while (true) {
      attempts += 1;
      // A retried tap (moved or replaced target) counts its tries (3.38).
      yield* addStepTimingEffect("attempts", 1);
      const outcome = yield* runSingleGuardedPointerAttempt({
        driver,
        parse,
        cache,
        configPlatform,
        afterMutation,
        selector,
        mergedOpts,
        effectiveTapMode,
        skipHitTestGuard,
        inlineGuard,
        deadline,
        performPointer,
        options,
      });
      if (outcome === "skipped") return false;
      if (outcome === "done") return true;
      if (Date.now() < deadline && attempts < 20) {
        yield* Effect.sleep(Duration.millis(25));
        continue;
      }
      return yield* new DriverError({
        message: `Element moved before ${actionLabel} could land (suppressed misdirected click after ${attempts} attempt(s) within ${totalTimeout}ms) — selector: ${formatSelector(selector)}`,
      });
    }
  },
);

function tryDomFillDirect(
  domChannel: DomChannel,
  selector: Selector,
  text: string,
  timeout: number,
  verifyDelayMs: number | undefined,
): Effect.Effect<boolean> {
  const fillDom = domChannel.fillDom?.bind(domChannel);
  if (!fillDom) return Effect.succeed(false);
  return Effect.result(
    Effect.tryPromise({
      try: () =>
        fillDom(selector, text, {
          timeoutMs: timeout,
          ...ifDefined(verifyDelayMs, (v) => ({ verifyDelayMs: v })),
        }),
      catch: (e) => new DriverError({ message: `DOM fill failed: ${formatUnknownError(e)}` }),
    }),
  ).pipe(Effect.map((r) => Result.isSuccess(r) && r.success));
}

function tryFillContentEditable<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  domChannel: DomChannel,
  selector: Selector,
  text: string,
): Effect.Effect<boolean, DriverError> {
  return Effect.gen(function* () {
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
    if (editable !== "selected") return false;
    if (text.length > 0) yield* driver.inputText(text);
    else yield* driver.pressKey("Delete");
    return true;
  });
}

function tryFillViaActionTapFallback<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  selector: ExtendedSelector;
  text: string;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  opts: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  remaining: number;
}): Effect.Effect<boolean, DriverError> {
  return Effect.gen(function* () {
    const { driver, selector, text, parse, cache, defaults, opts, configPlatform, remaining } =
      params;
    const fallbackEl = yield* Effect.result(
      waitForActionElement(
        driver,
        selector,
        parse,
        {
          ...defaults,
          ...opts,
          timeout: Math.min(remaining, 1500),
          platform: opts?.platform ?? configPlatform,
        },
        cache,
      ),
    );
    if (!Result.isSuccess(fallbackEl)) return false;
    const { x, y } = centerOf(fallbackEl.success);
    yield* driver.tapAtCoordinate(x, y);
    const selectAllKey = process.platform === "darwin" ? "Meta+a" : "Control+a";
    yield* Effect.result(driver.pressKey(selectAllKey));
    yield* Effect.result(driver.pressKey("Backspace"));
    if (text.length > 0) {
      yield* driver.inputText(text);
    }
    return true;
  });
}

function buildUnfillableError(
  domChannel: DomChannel,
  selector: Selector,
  timeout: number,
): Effect.Effect<ElementNotFoundError> {
  return Effect.gen(function* () {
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
      return new ElementNotFoundError({
        message: `Element is disabled (not fillable within ${timeout}ms) — selector: ${formatSelector(selector)}`,
        selector,
        timeoutMs: timeout,
      });
    }
    // Only the tap fallback (a value the DOM write could not keep) needs the target hittable.
    if (actionDiag?.found && actionDiag.obstructedBy) {
      return new ElementNotFoundError({
        message: `Element is covered by ${actionDiag.obstructedBy} (not fillable within ${timeout}ms) — selector: ${formatSelector(selector)}`,
        selector,
        timeoutMs: timeout,
      });
    }
    return new ElementNotFoundError({
      message: `Element not fillable within ${timeout}ms — selector: ${formatSelector(selector)}`,
      selector,
      timeoutMs: timeout,
    });
  });
}

function fillViaDomChannel<T extends string, R extends string>(params: {
  driver: RawDriverService<T, R>;
  domChannel: DomChannel;
  domSelector: Selector;
  text: string;
  timeout: number;
  fillStart: number;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  opts: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  afterMutation: () => Effect.Effect<void>;
}): Effect.Effect<void, ElementNotFoundError | DriverError> {
  return Effect.gen(function* () {
    const {
      driver,
      domChannel,
      domSelector,
      text,
      timeout,
      fillStart,
      parse,
      cache,
      defaults,
      opts,
      configPlatform,
      afterMutation,
    } = params;
    const verifyDelayMs = opts?.fillVerifyMs ?? defaults?.fillVerifyMs;
    if (yield* tryDomFillDirect(domChannel, domSelector, text, timeout, verifyDelayMs)) {
      yield* afterMutation();
      return undefined;
    }

    if (yield* tryFillContentEditable(driver, domChannel, domSelector, text)) {
      yield* afterMutation();
      return undefined;
    }

    // Fallback for stubborn React controlled inputs that rejected/reset synthetic DOM writes
    // (and editors the script above could not reach): check if an actionable element is
    // actually present, then tap + SelectAll + Backspace + inputText.
    const remaining = Math.max(50, timeout - (Date.now() - fillStart));
    const tapped = yield* tryFillViaActionTapFallback({
      driver,
      selector: domSelector,
      text,
      parse,
      cache,
      defaults,
      opts,
      configPlatform,
      remaining,
    });
    if (tapped) {
      yield* afterMutation();
      return undefined;
    }

    return yield* yield* buildUnfillableError(domChannel, domSelector, timeout);
  });
}

export const fillElementEffect = Effect.fn("Spana.fillElementEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  afterMutation: () => Effect.Effect<void>;
  selector: ExtendedSelector;
  text: string;
  opts?: WaitOptions | undefined;
}): Effect.fn.Return<void, ElementNotFoundError | WaitTimeoutError | DriverError> {
  const { driver, parse, cache, defaults, configPlatform, afterMutation, selector, text, opts } =
    params;
  const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
  const fillStart = Date.now();
  const connected = getConnectedDomChannel(driver, selector);

  if (connected && connected.domChannel.fillDom) {
    return yield* fillViaDomChannel({
      driver,
      domChannel: connected.domChannel,
      domSelector: connected.domSelector,
      text,
      timeout,
      fillStart,
      parse,
      cache,
      defaults,
      opts,
      configPlatform,
      afterMutation,
    });
  }

  // Native mobile fallback: tap to focus (skip if already focused), then replace or type text
  const element = yield* waitForActionElement(
    driver,
    selector,
    parse,
    { ...defaults, ...opts, platform: opts?.platform ?? configPlatform },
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
});

export const blurElementEffect = Effect.fn("Spana.blurElementEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  afterMutation: () => Effect.Effect<void>;
  selector: ExtendedSelector;
  opts?: WaitOptions | undefined;
}): Effect.fn.Return<void, ElementNotFoundError | WaitTimeoutError | DriverError> {
  const { driver, parse, cache, defaults, configPlatform, afterMutation, selector, opts } = params;
  const connected = getConnectedDomChannel(driver, selector);
  if (connected) {
    const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
    const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
    const script = `(() => {
            const el = ${buildDomFindElementScript(connected.domSelector)};
            if (el && typeof el.blur === "function") { el.blur(); return true; }
            return false;
          })()`;
    const ok = yield* pollDomBoolean(
      () => connected.domChannel.evaluate<boolean>(script),
      timeout,
      pollInterval,
    );
    if (ok) {
      yield* afterMutation();
      return undefined;
    }
  }

  yield* waitForResolvedElementResult(
    driver,
    selector,
    parse,
    false,
    { ...defaults, ...opts, platform: opts?.platform ?? configPlatform },
    cache,
  );
  if (isDomSelector(selector)) {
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
});

type SelectOptionResult = { ok: boolean; selected?: string[]; error?: string };

function evaluateSelectOptionScript<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  script: string,
): Effect.Effect<SelectOptionResult, DriverError> {
  const selectDomChannel = driver.domChannel?.isConnected() ? driver.domChannel : undefined;
  if (selectDomChannel) {
    return Effect.tryPromise({
      try: () => selectDomChannel.evaluate<SelectOptionResult>(script),
      catch: (e) => new DriverError({ message: `selectOption() failed: ${formatUnknownError(e)}` }),
    });
  }
  return driver.evaluate<SelectOptionResult>(script);
}

function isRetryableSelectOptionError(error: string | undefined): boolean {
  if (error === undefined) return false;
  return error.startsWith("Option not found") || error === "Select element not found";
}

function pollSelectOptionScript<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  script: string,
  deadline: number,
): Effect.Effect<SelectOptionResult | undefined, DriverError> {
  return Effect.gen(function* () {
    while (true) {
      const res = yield* evaluateSelectOptionScript(driver, script);
      if (res?.ok) return res;
      if (!isRetryableSelectOptionError(res?.error) || Date.now() >= deadline) return res;
      yield* Effect.sleep(Duration.millis(50));
    }
  });
}

export const selectOptionEffect = Effect.fn("Spana.selectOptionEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  afterMutation: () => Effect.Effect<void>;
  selector: ExtendedSelector;
  option: SelectOptionInput;
  opts?: WaitOptions | undefined;
}): Effect.fn.Return<string[], ElementNotFoundError | WaitTimeoutError | DriverError> {
  const { driver, parse, cache, defaults, configPlatform, afterMutation, selector, option, opts } =
    params;
  yield* waitForResolvedElementResult(
    driver,
    selector,
    parse,
    true,
    { ...defaults, ...opts, platform: opts?.platform ?? configPlatform },
    cache,
  );
  if (!isDomSelector(selector)) {
    return yield* new DriverError({
      message: "selectOption() requires a DOM selector targeting a <select> element",
    });
  }
  const script = buildDomSelectOptionScript(selector, option);
  const effectiveTimeout = opts?.timeout ?? defaults?.timeout ?? 10_000;
  const res = yield* pollSelectOptionScript(driver, script, Date.now() + effectiveTimeout);

  if (!res?.ok) {
    return yield* new DriverError({
      message: `selectOption() failed for ${formatSelector(selector)}: ${res?.error ?? "unknown error"}`,
    });
  }
  yield* afterMutation();
  return res.selected ?? [];
});

function tryFocusViaDomChannel(
  domChannel: DomChannel,
  selector: Selector,
  timeout: number,
  pollInterval: number,
): Effect.Effect<boolean, DriverError> {
  return Effect.gen(function* () {
    const script = buildDomFocusScript(selector);
    const ok = yield* pollDomBoolean(
      () =>
        domChannel.focusDom ? domChannel.focusDom(selector) : domChannel.evaluate<boolean>(script),
      timeout,
      pollInterval,
    );
    if (ok) return true;
    // Inside a frame the fallback below would tap a point that may be off-screen (1.32).
    if (domChannel.focusDom && hasFrameSelector(selector)) {
      return yield* new DriverError({
        message: `focus() could not focus the element inside the frame within ${timeout}ms — selector: ${formatSelector(selector)}`,
      });
    }
    return false;
  });
}

export const focusElementEffect = Effect.fn("Spana.focusElementEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  cache: HierarchyCache;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  afterMutation: () => Effect.Effect<void>;
  selector: ExtendedSelector;
  opts?: WaitOptions | undefined;
}): Effect.fn.Return<void, ElementNotFoundError | WaitTimeoutError | DriverError> {
  const { driver, parse, cache, defaults, configPlatform, afterMutation, selector, opts } = params;
  // Match Playwright's focus() semantics: on web DOM channels, focus requires the element
  // to be attached (even if opacity:0 or hover-revealed) rather than strictly visible.
  const connected = getConnectedDomChannel(driver, selector);
  if (connected) {
    const timeout = opts?.timeout ?? defaults?.timeout ?? 5000;
    const pollInterval = opts?.pollInterval ?? defaults?.pollInterval ?? 100;
    const focused = yield* tryFocusViaDomChannel(
      connected.domChannel,
      connected.domSelector,
      timeout,
      pollInterval,
    );
    if (focused) {
      yield* afterMutation();
      return undefined;
    }
  }

  const resolved = yield* waitForResolvedElementResult(
    driver,
    selector,
    parse,
    false,
    { ...defaults, ...opts, platform: opts?.platform ?? configPlatform },
    cache,
  );
  if (isDomSelector(selector)) {
    const ok = yield* driver.evaluate<boolean>(buildDomFocusScript(selector)).pipe(
      Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
      Effect.orElseSucceed(() => false),
    );
    if (ok) {
      yield* afterMutation();
      return undefined;
    }
  }
  const { x, y } = resolveTapPoint(resolved, configPlatform);
  yield* driver.tapAtCoordinate(x, y);
  yield* afterMutation();
  return undefined;
});

function isRectInViewport(m: {
  rect: { x: number; y: number; width: number; height: number };
  viewportWidth?: number;
  viewportHeight?: number;
}): boolean {
  const vpW = m.viewportWidth || 0;
  const vpH = m.viewportHeight || 0;
  if (vpW <= 0 || vpH <= 0) return true;
  const r = m.rect;
  const hasArea = r.width > 0 && r.height > 0;
  const inX = r.x + r.width > 0 && r.x < vpW;
  const inY = r.y + r.height > 0 && r.y < vpH;
  return hasArea && inX && inY;
}

function tryScrollDomIntoViewport(
  domChannel: DomChannel,
  webDomSelector: Selector,
): Effect.Effect<boolean> {
  const scrollIntoView = domChannel.scrollIntoView?.bind(domChannel);
  if (!scrollIntoView) return Effect.succeed(false);
  return Effect.tryPromise({
    try: () => scrollIntoView(webDomSelector),
    catch: () => null,
  }).pipe(
    Effect.tapError((error) => Effect.logDebug(`coordinator fallback: ${String(error)}`)),
    Effect.orElseSucceed(() => null),
    Effect.map((scrolled) => Boolean(scrolled && scrolled.visible && isRectInViewport(scrolled))),
  );
}

function probeDomVisibleInViewport(
  domChannel: DomChannel,
  webDomSelector: Selector,
): Effect.Effect<boolean | null, DriverError> {
  return Effect.gen(function* () {
    const matches = yield* tryDomQuery(domChannel, webDomSelector);
    if (!matches) return null;
    const visibleMatches = matches.filter((m) => m.visible);
    if (visibleMatches.length === 0) return false;
    if (visibleMatches.some(isRectInViewport)) return true;
    return yield* tryScrollDomIntoViewport(domChannel, webDomSelector);
  });
}

export const scrollUntilVisibleEffect = Effect.fn("Spana.scrollUntilVisibleEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  selector: ExtendedSelector;
  searchDirection: "up" | "down" | "left" | "right";
  gestureDirection: "up" | "down" | "left" | "right";
  maxScrolls: number;
  opts?: WaitOptions | undefined;
  probeVisible: (
    selector: ExtendedSelector,
    opts?: WaitOptions,
  ) => Effect.Effect<boolean, DriverError>;
  scrollOnce: (direction: "up" | "down" | "left" | "right") => Effect.Effect<void, DriverError>;
}): Effect.fn.Return<void, ElementNotFoundError | DriverError> {
  const {
    driver,
    defaults,
    configPlatform,
    selector,
    searchDirection,
    gestureDirection,
    maxScrolls,
    opts,
    probeVisible,
    scrollOnce,
  } = params;
  const totalTimeout = opts?.timeout ?? defaults?.timeout ?? 5000;
  const deadline = Date.now() + totalTimeout;

  // Native drivers such as O-negative implement exact container reach/scroll in-process.
  if (driver.scrollToElement && !isRelativeSelectorLike(selector)) {
    const reached = yield* driver.scrollToElement(selector, totalTimeout);
    if (reached) return undefined;
    return yield* new ElementNotFoundError({
      message: `Element not found via native scrollToElement toward ${searchDirection} — selector: ${formatSelector(selector)}`,
      selector,
      timeoutMs: totalTimeout,
    });
  }

  const connected = isWebPlatform(configPlatform)
    ? getConnectedDomChannel(driver, selector)
    : undefined;
  let scrollCount = 0;

  while (scrollCount <= maxScrolls && Date.now() <= deadline) {
    const domFound = connected
      ? yield* probeDomVisibleInViewport(connected.domChannel, connected.domSelector)
      : null;
    const found = domFound !== null ? domFound : yield* probeVisible(selector, opts);
    if (found) return undefined;
    if (scrollCount === maxScrolls) break;
    yield* scrollOnce(gestureDirection);
    scrollCount += 1;
  }

  return yield* new ElementNotFoundError({
    message: `Element not found after ${scrollCount} scroll(s) toward ${searchDirection} — selector: ${formatSelector(selector)}`,
    selector,
    timeoutMs: totalTimeout,
  });
});
