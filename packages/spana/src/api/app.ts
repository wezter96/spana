import { ifDefined } from "../core/compact.js";
import { verifyPendingReplays } from "./agent-fixture.js";
import { resolveBatchOps } from "./batch.js";
import {
  createRequestContext,
  parseSetCookieHeader,
  type ApiRequestContext,
} from "./request-context.js";
import { runEffectPromise } from "../effect/runtime.js";
import { Effect, Result, Predicate, Schema } from "effect";
import { warnIfInRetryScope } from "./retry-scope.js";
import {
  AppCrashedError,
  AppNotInstalledError,
  ConfigError,
  DeviceDisconnectedError,
  DriverError,
  ElementNotFoundError,
  TextMismatchError,
  WaitTimeoutError,
} from "../errors.js";
import type { RawDriverService, CdpSessionHandle } from "../drivers/raw-driver.js";
import {
  advanceFrames,
  advanceRunningClock,
  advanceIdleCall,
  callClock,
  DEFAULT_IDLE_ADVANCE_MS,
  FLUSH_ADVANCE_MS,
  idleAdvanceMs,
  PAGE_NATIVE,
  parseClockTime,
  resumeClock,
  setClock,
  type ClockMode,
} from "../drivers/virtual-clock.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { createAppProfiler } from "../profiler/app-profiler.js";
import type { AppProfiler } from "../profiler/types.js";
import { mergeLaunchOptions } from "../drivers/launch-options.js";
import {
  isWasmTrapError,
  type CrossOriginIsolationReport,
  type WasmMetrics,
} from "../drivers/wasm-utils.js";
import { inFrame, type ExtendedSelector, type Selector } from "../schemas/selector.js";
import { createCoordinator, type CoordinatorConfig } from "../smart/coordinator.js";
import { waitForTruthy } from "../smart/wait-for-function.js";
import { waitForElement } from "../smart/auto-wait.js";
import { resolveElementAcrossChannels } from "../smart/channel-resolver.js";
import { formatSelector } from "../smart/element-matcher.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { buildStorybookUrl } from "./storybook.js";
import { acquireSnapshot, deleteSharedSnapshot, stateSnapshots } from "./state-snapshot.js";
import { createPromiseExpect } from "./expect.js";
import {
  buildDomEvalOnSelectorScript,
  buildDomFrameEvaluateScript,
} from "../channels/dom-channel.js";

export type {
  BackUntilVisibleOptions,
  DismissKeyboardOptions,
  ScrollUntilVisibleOptions,
} from "../smart/coordinator.js";
export type { BrowserConsoleLog, BrowserJSError } from "../drivers/raw-driver.js";
export type { StorybookOpenOptions } from "./storybook.js";
export { parseSetCookieHeader };

import type {
  AccessibilityAuditOptions,
  BrowserCallbackReturn,
  BrowserClock,
  BrowserKeyboard,
  BrowserMouse,
  BrowserRequestClient,
  BrowserRequestOptions,
  BrowserRequestResponse,
  BrowserSerializableArg,
  FrameScope,
  IsolatedBrowserContext,
  PromiseApp,
  PromiseAppOptions,
} from "./app-types.js";
import {
  captureCanvasFrame,
  captureStateSnapshot,
  clearInvalidatedSnapshot,
  CLOSED_PROXY_SUBOBJECTS,
  CLOSED_PROXY_SYNC_METHODS,
  decodeImagesScript,
  describeMatcher,
  formatEvaluateCommand,
  isCallableMethod,
  pendingImagesScript,
  pollCanvasUntilStable,
  resolveCanvasStableConfig,
  resolveFlowUrl,
  restoreStateSnapshot,
  TAP_LIKE_STEP,
  wrapRawPageWithStepRecording,
} from "./app-helpers.js";

export { formatEvaluateCommand, resolveFlowUrl };
export type {
  AccessibilityAuditOptions,
  BrowserClock,
  BrowserKeyboard,
  BrowserMouse,
  BrowserRequestClient,
  BrowserRequestOptions,
  BrowserRequestResponse,
  FrameScope,
  IsolatedBrowserContext,
  PromiseApp,
  PromiseAppOptions,
};

function unsupportedWebFeature(feature: string) {
  return Effect.fail(
    new DriverError({ message: `${feature}() is only supported on the web platform` }),
  );
}

function optionalMethod<A extends unknown[], Ret>(
  name: string,
  method: ((...args: A) => Effect.Effect<Ret, DriverError>) | undefined,
): (...args: A) => Effect.Effect<Ret, DriverError> {
  return method ?? ((..._args: A) => unsupportedWebFeature(name));
}

function makeClosedContextError(): DriverError {
  return new DriverError({ message: "Browser context closed" });
}

export function createPromiseApp<T extends string = string, R extends string = string>(
  driver: RawDriverService<T, R>,
  appId: string,
  config: CoordinatorConfig,
  recorder?: StepRecorder,
  options: PromiseAppOptions<R> = {},
): PromiseApp<T, R> {
  const coord = createCoordinator<T, R>(driver, config);
  const platform =
    options.platform ??
    (appId.startsWith("http://") || appId.startsWith("https://") ? "web" : undefined);

  const unsupportedNetworkFeature = async (name: string): Promise<never> => {
    const target = platform ?? (await runEffectPromise(driver.getDeviceInfo)).platform;
    throw new DriverError({
      message: `${name}() is not supported on ${target} with the current driver`,
    });
  };

  const runStep = <A>(
    command: string,
    action: () => Promise<A>,
    opts?: { selector?: unknown; captureScreenshot?: boolean },
  ) => {
    options.onActiveDriver?.(driver);
    const tapMethod = TAP_LIKE_STEP.exec(command)?.[1];
    if (tapMethod) warnIfInRetryScope(tapMethod);
    const runAction = () =>
      action().catch((error: unknown): never => {
        if (
          Schema.is(ElementNotFoundError)(error) ||
          Schema.is(TextMismatchError)(error) ||
          Schema.is(WaitTimeoutError)(error) ||
          Schema.is(DriverError)(error) ||
          Schema.is(DeviceDisconnectedError)(error) ||
          Schema.is(AppCrashedError)(error) ||
          Schema.is(AppNotInstalledError)(error) ||
          Schema.is(ConfigError)(error)
        ) {
          throw error;
        }
        throw new DriverError({
          message: Predicate.isError(error) ? error.message : String(error),
          cause: error,
        });
      });
    const result = recorder ? recorder.runStep(command, runAction, opts) : runAction();
    if (!command.startsWith("waitFor")) return result;
    return result.then(async (value) => {
      await verifyPendingReplays(command.split("(")[0] ?? "waitFor");
      return value;
    });
  };

  const runDeviceStep = <A extends unknown[]>(
    name: string,
    method: ((...args: A) => Effect.Effect<void, DriverError>) | undefined,
    ...args: A
  ) =>
    runStep(name, async () => {
      if (!method) {
        const target = platform ?? (await runEffectPromise(driver.getDeviceInfo)).platform;
        throw new DriverError({ message: `${name}() is not supported on ${target}` });
      }
      await runEffectPromise(method(...args));
    });

  const runScreenshotStep = (
    command: string,
    action: () => Promise<Uint8Array>,
    opts?: { selector?: unknown; name?: string },
  ) => (recorder ? recorder.runScreenshotStep(command, action, opts) : action());

  const getCurrentUrl = async (): Promise<string> => {
    if (driver.getUrl) {
      return runEffectPromise(driver.getUrl());
    }
    return runEffectPromise(
      driver
        .evaluate<string>(
          "typeof window !== 'undefined' && window.location ? String(window.location.href || '') : ''",
        )
        .pipe(
          Effect.tapError((error) => Effect.logDebug(`app.getUrl fallback: ${String(error)}`)),
          Effect.orElseSucceed(() => ""),
        ),
    );
  };

  const defaultHttpBaseUrl =
    options.flowBaseUrl &&
    (options.flowBaseUrl.startsWith("http://") || options.flowBaseUrl.startsWith("https://"))
      ? options.flowBaseUrl
      : appId.startsWith("http://") || appId.startsWith("https://")
        ? appId
        : undefined;

  const requestClient: ApiRequestContext = createRequestContext({
    ...(defaultHttpBaseUrl ? { baseURL: defaultHttpBaseUrl } : {}),
    resolveBaseUrl: async () => {
      const pageUrl = await getCurrentUrl();
      if (pageUrl && (pageUrl.startsWith("http://") || pageUrl.startsWith("https://"))) {
        return pageUrl;
      }
      return defaultHttpBaseUrl;
    },
    cookieBridge: {
      getCookies: (urls) =>
        driver.getCookies ? runEffectPromise(driver.getCookies(urls)) : Promise.resolve([]),
      setCookies: (cookies) =>
        driver.setCookies ? runEffectPromise(driver.setCookies(cookies)) : Promise.resolve(),
      getCurrentUrl,
    },
    runStep: (command, action) => runStep(command, action),
  });

  const profiler = createAppProfiler({
    appId,
    device: async () => {
      const info = await runEffectPromise(driver.getDeviceInfo);
      return { platform: platform ?? info.platform, deviceId: info.deviceId };
    },
    evaluate: (expression) => runEffectPromise(driver.evaluate(expression)),
    cdp: () => driver.getCdpSession?.(),
    ...ifDefined(options.onRegisterCleanup, (value) => ({ registerCleanup: value })),
  });
  const profilerClient: AppProfiler = {
    start: (opts) => runStep("profiler.start", () => profiler.start(opts)),
    stop: () => runStep("profiler.stop", () => profiler.stop()),
    waitForIdle: (opts) => runStep("profiler.waitForIdle", () => profiler.waitForIdle(opts)),
  };

  const setClockStep = (
    method: string,
    time: Date | number | string | undefined,
    mode: ClockMode,
  ) => runStep(`clock.${method}`, () => setClock(driver, parseClockTime(time), mode));
  const clockClient: BrowserClock = {
    install: (opts) => setClockStep("install", opts?.time, "running"),
    setFixedTime: (time) => setClockStep("setFixedTime", time, "fixed"),
    pauseAt: (time) => setClockStep("pauseAt", time, "paused"),
    fastForward: (ticks) =>
      runStep(`clock.fastForward(${ticks})`, () =>
        callClock(driver, "fastForward", `fastForward(${ticks || 0})`),
      ),
    runFor: (ticks) =>
      runStep(`clock.runFor(${ticks})`, () => callClock(driver, "runFor", `runFor(${ticks || 0})`)),
    nextFrame: (count = 1) =>
      runStep(`clock.nextFrame(${count})`, () =>
        advanceFrames(driver, Math.max(1, Math.round(count))),
      ),
    pendingTimers: () =>
      runStep("clock.pendingTimers", () => callClock(driver, "pendingTimers", "pendingTimers()")),
    fastForwardIdle: (opts) =>
      runStep("clock.fastForwardIdle", async () =>
        callClock(driver, "fastForwardIdle", advanceIdleCall(opts, DEFAULT_IDLE_ADVANCE_MS)),
      ),
    flushTimers: (opts) =>
      runStep("clock.flushTimers", async () =>
        callClock(driver, "flushTimers", advanceIdleCall(opts, FLUSH_ADVANCE_MS)),
      ),
    resume: () => runStep("clock.resume", () => resumeClock(driver)),
  };

  const keyboardClient: BrowserKeyboard = {
    down: (key) =>
      runStep(`keyboard.down(${key})`, () =>
        runEffectPromise(optionalMethod("keyboard.down", driver.keyDown)(key)),
      ),
    up: (key) =>
      runStep(`keyboard.up(${key})`, () =>
        runEffectPromise(optionalMethod("keyboard.up", driver.keyUp)(key)),
      ),
    press: (key) => runStep(`keyboard.press(${key})`, () => runEffectPromise(coord.pressKey(key))),
    type: (text, opts) =>
      runStep("keyboard.type", async () => {
        if (driver.typeText) {
          await runEffectPromise(driver.typeText(text, opts));
          return;
        }
        const chars = Array.from(text);
        const typeAt = async (index: number): Promise<void> => {
          const ch = chars[index];
          if (ch === undefined) return;
          await runEffectPromise(driver.pressKey(ch));
          if (opts?.delay && opts.delay > 0) {
            await new Promise((r) => setTimeout(r, opts.delay));
          }
          return typeAt(index + 1);
        };
        await typeAt(0);
      }),
    insertText: (text) =>
      runStep("keyboard.insertText", () => runEffectPromise(coord.inputText(text))),
  };

  const mouseClient: BrowserMouse = {
    move: (x, y, opts) =>
      runStep(`mouse.move(${x},${y})`, () =>
        runEffectPromise(optionalMethod("mouse.move", driver.hoverAtCoordinate)(x, y, opts)),
      ),
    down: (
      x?: number | { button?: "left" | "right" | "middle" },
      y?: number,
      opts?: { button?: "left" | "right" | "middle" },
    ) =>
      runStep(typeof x === "number" ? `mouse.down(${x},${y})` : "mouse.down()", () =>
        runEffectPromise(optionalMethod("mouse.down", driver.mouseDown)(x, y, opts)),
      ),
    up: (
      x?: number | { button?: "left" | "right" | "middle" },
      y?: number,
      opts?: { button?: "left" | "right" | "middle" },
    ) =>
      runStep(typeof x === "number" ? `mouse.up(${x},${y})` : "mouse.up()", () =>
        runEffectPromise(optionalMethod("mouse.up", driver.mouseUp)(x, y, opts)),
      ),
    click: (x, y) => runStep(`mouse.click(${x},${y})`, () => runEffectPromise(coord.tapXY(x, y))),
    wheel: (deltaX, deltaY, opts) =>
      runStep(`mouse.wheel(${deltaX},${deltaY})`, async () => {
        const x = opts?.x ?? 0;
        const y = opts?.y ?? 0;
        if (driver.mouseWheel) {
          await runEffectPromise(driver.mouseWheel(x, y, deltaX, deltaY));
          return;
        }
        await runEffectPromise(
          driver.evaluate(
            `(() => {
              const target = (typeof document !== "undefined" && document.elementFromPoint(${x}, ${y})) || document.body || window;
              if (target && typeof target.dispatchEvent === "function") {
                target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: ${x}, clientY: ${y}, deltaX: ${deltaX}, deltaY: ${deltaY} }));
              }
            })()`,
          ),
        );
      }),
  };

  const appExpect = createPromiseExpect<T, R>(
    driver,
    config,
    recorder,
    options.flowContext,
    options.visualRegression,
  );

  const openResolvedLink = (url: string): Promise<void> =>
    runStep(
      "openLink",
      () => {
        const resolved = resolveFlowUrl(url, options.flowBaseUrl);
        return driver.fastPromise?.openLink
          ? driver.fastPromise.openLink(resolved)
          : runEffectPromise(driver.openLink(resolved));
      },
      {
        selector: { url },
        captureScreenshot: true,
      },
    );

  // The existing unchecked generic Promise API has one type boundary. Keep it at the raw
  // evaluation edge; the native API returns unknown / decodes a Schema instead.
  const evalEffect = <V>(
    script: ((...args: never[]) => V | Promise<V>) | string,
    ...args: unknown[]
  ): Effect.Effect<Awaited<V>, DriverError> =>
    driver
      .evaluate(
        typeof script === "string"
          ? script
          : uncheckedCast<Parameters<typeof driver.evaluate>[0]>(script),
        ...args,
      )
      .pipe(Effect.map((value) => uncheckedCast<Awaited<V>>(value)));
  const evalDriver = <V>(
    script: ((...args: never[]) => V | Promise<V>) | string,
    ...args: unknown[]
  ): Promise<Awaited<V>> => {
    if (driver.fastPromise?.evaluate) {
      return driver.fastPromise
        .evaluate(
          typeof script === "string"
            ? script
            : uncheckedCast<Parameters<typeof driver.evaluate>[0]>(script),
          ...args,
        )
        .then((value) => uncheckedCast<Awaited<V>>(value));
    }
    return runEffectPromise(evalEffect<V>(script, ...args));
  };

  const appObj: PromiseApp<T, R> = {
    setGeolocation: (point) => runDeviceStep("setGeolocation", driver.setGeolocation, point),
    // Direct CDP has no driver clock: the fake clock started at `time` moves Date the same way.
    setSystemTime: (time) =>
      driver.setSystemTime || platform !== "web"
        ? runDeviceStep("setSystemTime", driver.setSystemTime, time)
        : clockClient.install({ time }),
    grantPermission: (permission, opts) =>
      runStep("grantPermission", async () => {
        if (!driver.setPermission) {
          const target = platform ?? (await runEffectPromise(driver.getDeviceInfo)).platform;
          throw new DriverError({ message: `grantPermission() is not supported on ${target}` });
        }
        const setPerm = driver.setPermission;
        const perms = Array.isArray(permission) ? permission : [permission];
        await perms.reduce<Promise<void>>(
          (chain, perm) => chain.then(() => runEffectPromise(setPerm(appId, perm, "grant", opts))),
          Promise.resolve(),
        );
      }),
    denyPermission: (permission, opts) =>
      runDeviceStep("denyPermission", driver.setPermission, appId, permission, "deny", opts),
    setOrientation: (orientation) =>
      !driver.setOrientation && platform === "web"
        ? runStep("setOrientation", async () => {
            throw new DriverError({
              message: `setOrientation() needs the Playwright engine on web: set execution.web.engine: "playwright", or use app.setViewport() (the default engine is Direct CDP for Chromium since 0.22)`,
            });
          })
        : runDeviceStep("setOrientation", driver.setOrientation, orientation),
    setBiometricEnrollment: (enabled) =>
      runDeviceStep("setBiometricEnrollment", driver.setBiometricEnrollment, enabled),
    simulateBiometric: (opts) => runDeviceStep("simulateBiometric", driver.simulateBiometric, opts),
    sendPushNotification: (payload) =>
      runDeviceStep("sendPushNotification", driver.sendPushNotification, appId, payload),
    setBattery: (batteryOpts) => runDeviceStep("setBattery", driver.setBattery, batteryOpts),
    setStatusBar: (statusBarOpts) =>
      runDeviceStep("setStatusBar", driver.setStatusBar, statusBarOpts),
    shake: () => runDeviceStep("shake", driver.shake),
    triggerMemoryWarning: () => runDeviceStep("triggerMemoryWarning", driver.triggerMemoryWarning),
    pressHardwareKey: (key) => runDeviceStep("pressHardwareKey", driver.pressHardwareKey, key),
    tap: (selector, opts) =>
      runStep("tap", () => coord.fast.tap(selector, opts), {
        selector,
        captureScreenshot: true,
      }),
    tapXY: (x, y) =>
      runStep("tapXY", () => runEffectPromise(coord.tapXY(x, y)), {
        selector: { point: { x, y } },
        captureScreenshot: true,
      }),
    doubleTapXY: (x, y) =>
      runStep("doubleTapXY", () => runEffectPromise(coord.doubleTapXY(x, y)), {
        selector: { point: { x, y } },
        captureScreenshot: true,
      }),
    doubleTap: (selector, opts) =>
      runStep("doubleTap", () => runEffectPromise(coord.doubleTap(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    longPress: (selector, opts) =>
      runStep(
        "longPress",
        () => runEffectPromise(coord.longPress(selector, opts?.duration, opts)),
        {
          selector,
          captureScreenshot: true,
        },
      ),
    longPressXY: (x, y, opts) =>
      runStep("longPressXY", () => runEffectPromise(coord.longPressXY(x, y, opts?.duration)), {
        selector: { point: { x, y } },
        captureScreenshot: true,
      }),
    hover: (selector, opts) =>
      runStep("hover", () => runEffectPromise(coord.hover(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    inputText: (text) =>
      runStep("inputText", () => runEffectPromise(coord.inputText(text)), {
        captureScreenshot: true,
      }),
    type: (text, opts) => keyboardClient.type(text, opts),
    keyboard: keyboardClient,
    mouse: mouseClient,
    clock: clockClient,
    profiler: profilerClient,
    accessibilityAudit: (auditOpts) =>
      runStep("accessibilityAudit", () =>
        runEffectPromise(
          coord.runAccessibilityAudit(platform ?? "web", {
            ...ifDefined(auditOpts?.rules, (defined) => ({ rules: defined })),
            ...ifDefined(auditOpts?.disableRules, (defined) => ({ disableRules: defined })),
            ...ifDefined(auditOpts?.tags, (defined) => ({ tags: defined })),
            ...ifDefined(auditOpts?.targetSelector, (defined) => ({ targetSelector: defined })),
            ...ifDefined(auditOpts?.include, (defined) => ({ includeSelectors: defined })),
            ...ifDefined(auditOpts?.exclude, (defined) => ({ excludeSelectors: defined })),
          }),
        ),
      ),
    fill: (selector, value, opts) =>
      runStep("fill", () => coord.fast.fill(selector, value, opts), {
        selector,
        captureScreenshot: true,
      }),
    clear: (selector, opts) =>
      runStep("clear", () => coord.fast.fill(selector, "", opts), {
        selector,
        captureScreenshot: true,
      }),
    check: (selector, opts) =>
      runStep("check", () => coord.fast.check(selector, opts), {
        selector,
        captureScreenshot: true,
      }),
    uncheck: (selector, opts) =>
      runStep("uncheck", () => coord.fast.uncheck(selector, opts), {
        selector,
        captureScreenshot: true,
      }),
    selectOption: (selector, option, opts) =>
      runStep("selectOption", () => runEffectPromise(coord.selectOption(selector, option, opts)), {
        selector: { target: selector, option },
        captureScreenshot: true,
      }),
    focus: (selector, opts) =>
      runStep("focus", () => runEffectPromise(coord.focus(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    blur: (selector, opts) =>
      runStep("blur", () => runEffectPromise(coord.blur(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    dragTo: (source, target, opts) =>
      runStep("dragTo", () => runEffectPromise(coord.dragTo(source, target, opts)), {
        selector: { source, target },
        captureScreenshot: true,
      }),
    setViewport: (viewport) =>
      runStep(`setViewport(${viewport.width}x${viewport.height})`, () =>
        runEffectPromise(optionalMethod("setViewport", driver.setViewport)(viewport)),
      ),
    setEmulation: (emulationOpts) =>
      runStep(
        "setEmulation",
        () => runEffectPromise(optionalMethod("setEmulation", driver.setEmulation)(emulationOpts)),
        { selector: emulationOpts },
      ),
    onDialog: (handler) =>
      runStep("onDialog", () =>
        runEffectPromise(optionalMethod("onDialog", driver.setDialogHandler)(handler)),
      ),
    acceptNextDialog: (promptText) =>
      runStep("acceptNextDialog", () =>
        runEffectPromise(
          optionalMethod(
            "acceptNextDialog",
            driver.setDialogHandler,
          )(async (dialog) => {
            await dialog.accept(promptText);
            if (driver.setDialogHandler) {
              await runEffectPromise(driver.setDialogHandler(null)).catch(() => {});
            }
          }),
        ),
      ),
    dismissNextDialog: () =>
      runStep("dismissNextDialog", () =>
        runEffectPromise(
          optionalMethod(
            "dismissNextDialog",
            driver.setDialogHandler,
          )(async (dialog) => {
            await dialog.dismiss();
            if (driver.setDialogHandler) {
              await runEffectPromise(driver.setDialogHandler(null)).catch(() => {});
            }
          }),
        ),
      ),
    getClipboard: () =>
      runStep("getClipboard", () =>
        runEffectPromise(optionalMethod("getClipboard", driver.getClipboard)()),
      ),
    setClipboard: (text) =>
      runStep("setClipboard", () =>
        runEffectPromise(optionalMethod("setClipboard", driver.setClipboard)(text)),
      ),
    waitForDownload: (triggerFn, opts) =>
      runStep("waitForDownload", () =>
        runEffectPromise(
          optionalMethod("waitForDownload", driver.waitForDownload)(triggerFn, opts),
        ),
      ),
    pressKey: (key) =>
      runStep(`pressKey(${key})`, () => coord.fast.pressKey(key), {
        captureScreenshot: true,
      }),
    hideKeyboard: () =>
      runStep("hideKeyboard", () => runEffectPromise(coord.hideKeyboard()), {
        captureScreenshot: true,
      }),
    dismissKeyboard: (opts) =>
      runStep(
        `dismissKeyboard(${opts?.strategy ?? "auto"})`,
        () => runEffectPromise(coord.dismissKeyboard(opts)),
        {
          selector: { strategy: opts?.strategy ?? "auto" },
          captureScreenshot: true,
        },
      ),
    swipe: (direction, opts) =>
      runStep(`swipe(${direction})`, () => runEffectPromise(coord.swipe(direction, opts)), {
        captureScreenshot: true,
      }),
    scroll: (direction) =>
      runStep(`scroll(${direction})`, () => runEffectPromise(coord.scroll(direction)), {
        captureScreenshot: true,
      }),
    scrollUntilVisible: (selector, opts) =>
      runStep(
        `scrollUntilVisible(${opts?.direction ?? "down"})`,
        () => runEffectPromise(coord.scrollUntilVisible(selector, opts)),
        {
          selector: {
            target: selector,
            ...opts,
            direction: opts?.direction ?? "down",
            maxScrolls: opts?.maxScrolls ?? 5,
          },
          captureScreenshot: true,
        },
      ),
    backUntilVisible: (selector, opts) =>
      runStep(
        `backUntilVisible(${opts?.maxBacks ?? 3})`,
        () => runEffectPromise(coord.backUntilVisible(selector, opts)),
        {
          selector: {
            target: selector,
            ...opts,
            maxBacks: opts?.maxBacks ?? 3,
          },
          captureScreenshot: true,
        },
      ),
    launch: (opts) => {
      const mergedLaunchOptions = mergeLaunchOptions(options.launchOptions, opts);
      return runStep(
        "launch",
        () => runEffectPromise(driver.launchApp(appId, mergedLaunchOptions)),
        {
          selector: mergedLaunchOptions,
          captureScreenshot: true,
        },
      );
    },
    stop: () =>
      runStep("stop", () => runEffectPromise(driver.stopApp(appId)), { captureScreenshot: true }),
    kill: () =>
      runStep("kill", () => runEffectPromise(driver.killApp(appId)), { captureScreenshot: true }),
    clearState: () =>
      runStep("clearState", () => runEffectPromise(driver.clearAppState(appId)), {
        captureScreenshot: true,
      }),
    background: (durationSec) =>
      runStep(
        "background",
        () =>
          driver.backgroundApp
            ? runEffectPromise(driver.backgroundApp(durationSec))
            : unsupportedNetworkFeature("backgroundApp"),
        { captureScreenshot: false },
      ),
    activate: (bundleId) =>
      runStep(
        "activate",
        () =>
          driver.activateApp
            ? runEffectPromise(driver.activateApp(bundleId ?? appId))
            : unsupportedNetworkFeature("activateApp"),
        { captureScreenshot: true },
      ),
    state: (bundleId) =>
      runStep(
        "state",
        () =>
          driver.getAppState
            ? runEffectPromise(driver.getAppState(bundleId ?? appId))
            : unsupportedNetworkFeature("getAppState"),
        { captureScreenshot: false },
      ),
    acceptSystemAlert: () =>
      runStep(
        "acceptSystemAlert",
        () =>
          driver.acceptSystemAlert
            ? runEffectPromise(driver.acceptSystemAlert())
            : Promise.resolve(false),
        { captureScreenshot: true },
      ),
    dismissSystemAlert: () =>
      runStep(
        "dismissSystemAlert",
        () =>
          driver.dismissSystemAlert
            ? runEffectPromise(driver.dismissSystemAlert())
            : Promise.resolve(false),
        { captureScreenshot: true },
      ),
    openLink: (url) => openResolvedLink(url),
    lastNavigationStatus: () => driver.getLastNavigationStatus?.() ?? null,
    openStory: (storyId, opts) =>
      runStep(
        `openStory(${storyId})`,
        async () => {
          if (platform !== "web") {
            await runEffectPromise(unsupportedWebFeature("openStory"));
            return;
          }

          const url = buildStorybookUrl(storyId, opts, {
            appBaseUrl: appId,
            storybook: options.storybook,
          });
          await runEffectPromise(driver.openLink(url));
        },
        {
          selector: {
            storyId,
            viewMode: opts?.viewMode ?? "story",
            args: opts?.args,
            globals: opts?.globals,
            baseUrl: opts?.baseUrl,
          },
          captureScreenshot: true,
        },
      ),
    back: () => runStep("back", () => runEffectPromise(driver.back), { captureScreenshot: true }),
    forward: () =>
      runStep(
        "forward",
        async () => {
          if (driver.forward) {
            await runEffectPromise(driver.forward());
            return;
          }
          await runEffectPromise(driver.evaluate("window.history.forward()"));
        },
        { captureScreenshot: true },
      ),
    reload: (opts) =>
      runStep(
        "reload",
        async () => {
          if (driver.reload) {
            await runEffectPromise(driver.reload(opts));
            return;
          }
          if (driver.domChannel?.reload) {
            await driver.domChannel.reload();
            return;
          }
          await runEffectPromise(driver.evaluate("window.location.reload()"));
        },
        { captureScreenshot: true },
      ),
    url: () => runStep("url", () => getCurrentUrl()),
    waitForURL: (expected, opts) =>
      runStep(
        `waitForURL(${typeof expected === "function" ? "<predicate>" : Predicate.isRegExp(expected) ? String(expected) : JSON.stringify(expected)})`,
        () => runEffectPromise(coord.waitForURL(expected, opts)),
      ),
    waitForLoadState: (state = "load", opts) =>
      runStep(`waitForLoadState(${state})`, () =>
        runEffectPromise(optionalMethod("waitForLoadState", driver.waitForLoadState)(state, opts)),
      ),
    onRequest: (listener) => {
      if (!driver.onRequest) {
        throw new DriverError({ message: "onRequest() is only supported on the web platform" });
      }
      return driver.onRequest(listener);
    },
    waitForRequest: (matcher, opts) =>
      runStep(
        `waitForRequest(${typeof matcher === "function" ? "<predicate>" : describeMatcher(matcher)})`,
        () =>
          runEffectPromise(optionalMethod("waitForRequest", driver.waitForRequest)(matcher, opts)),
      ),
    waitForResponse: (matcher, opts) =>
      runStep(
        `waitForResponse(${typeof matcher === "function" ? "<predicate>" : describeMatcher(matcher)})`,
        () =>
          runEffectPromise(
            optionalMethod("waitForResponse", driver.waitForResponse)(matcher, opts),
          ),
      ),
    waitForFunction: <Result = unknown>(
      fn: ((...args: never[]) => Result | Promise<Result>) | string,
      arg?: BrowserSerializableArg,
      opts?: { timeout?: number; pollInterval?: number },
    ): Promise<Awaited<Result>> =>
      runStep(
        "waitForFunction",
        async (): Promise<Awaited<Result>> =>
          await runEffectPromise(
            waitForTruthy(
              () => (arg === undefined ? evalEffect<Result>(fn) : evalEffect<Result>(fn, arg)),
              {
                timeout: opts?.timeout ?? config.defaults?.timeout ?? 5000,
                ...ifDefined(opts?.pollInterval, (defined) => ({ pollInterval: defined })),
              },
            ),
          ),
      ),
    waitForPopup: (triggerFn, opts) =>
      runStep("waitForPopup", () =>
        runEffectPromise(optionalMethod("waitForPopup", driver.waitForPopup)(triggerFn, opts)),
      ),
    addInitScript: (script, ...args) =>
      runStep("addInitScript", () =>
        runEffectPromise(
          driver.addInitScript
            ? driver.addInitScript(
                typeof script === "string"
                  ? script
                  : uncheckedCast<Parameters<NonNullable<typeof driver.addInitScript>>[0]>(script),
                ...args,
              )
            : unsupportedWebFeature("addInitScript"),
        ),
      ),
    exposeFunction: (name, fn) =>
      runStep(`exposeFunction(${name})`, () =>
        runEffectPromise(
          driver.exposeFunction
            ? driver.exposeFunction(
                name,
                uncheckedCast<Parameters<NonNullable<typeof driver.exposeFunction>>[1]>(fn),
              )
            : unsupportedWebFeature("exposeFunction"),
        ),
      ),
    takeScreenshot: (name, opts) =>
      runScreenshotStep(
        name ? `takeScreenshot(${name})` : "takeScreenshot",
        () =>
          runEffectPromise(
            opts?.fullPage && driver.takeFullPageScreenshot
              ? driver.takeFullPageScreenshot()
              : driver.takeScreenshot,
          ),
        { ...ifDefined(name, (defined) => ({ name: defined })) },
      ),
    boundingBox: (selector, opts) =>
      runStep(
        "boundingBox",
        () =>
          runEffectPromise(
            coord
              .assertVisible(selector, {
                timeout: opts?.timeout ?? 5_000,
                platform: config.platform,
              })
              .pipe(
                Effect.map((el) => ({
                  x: el.bounds.x,
                  y: el.bounds.y,
                  width: el.bounds.width,
                  height: el.bounds.height,
                })),
                Effect.tapError((error) => Effect.logDebug(`boundingBox miss: ${String(error)}`)),
                Effect.orElseSucceed(() => null),
              ),
          ),
        { selector },
      ),
    evaluate: <Result = unknown>(
      fn: ((...args: never[]) => Result | Promise<Result>) | string,
      ...args: unknown[]
    ): Promise<Awaited<Result>> =>
      runStep(formatEvaluateCommand(fn), () => evalDriver<Result>(fn, ...args)),
    route: (matcher, handler) =>
      runStep(
        "route",
        () =>
          driver.route
            ? runEffectPromise(driver.route(matcher, handler))
            : unsupportedNetworkFeature("route"),
        { selector: { matcher: describeMatcher(matcher) } },
      ),
    unroute: (matcher, handler) =>
      runStep(
        "unroute",
        () =>
          driver.unroute
            ? runEffectPromise(driver.unroute(matcher, handler))
            : unsupportedNetworkFeature("unroute"),
        { selector: { matcher: describeMatcher(matcher) } },
      ),
    mockNetwork: (matcher, response) =>
      runStep(
        "mockNetwork",
        () =>
          driver.mockNetwork
            ? runEffectPromise(driver.mockNetwork(matcher, response))
            : unsupportedNetworkFeature("mockNetwork"),
        {
          selector: { matcher: describeMatcher(matcher), response },
        },
      ),
    blockNetwork: (matcher) =>
      runStep(
        "blockNetwork",
        () =>
          driver.blockNetwork
            ? runEffectPromise(driver.blockNetwork(matcher))
            : unsupportedNetworkFeature("blockNetwork"),
        {
          selector: { matcher: describeMatcher(matcher) },
        },
      ),
    clearNetworkMocks: () =>
      runStep("clearNetworkMocks", () =>
        driver.clearNetworkMocks
          ? runEffectPromise(driver.clearNetworkMocks())
          : unsupportedNetworkFeature("clearNetworkMocks"),
      ),
    setNetworkConditions: (conditions) =>
      runStep(
        "setNetworkConditions",
        () =>
          runEffectPromise(
            optionalMethod("setNetworkConditions", driver.setNetworkConditions)(conditions),
          ),
        { selector: conditions },
      ),
    setOffline: (offline) =>
      runStep(
        `setOffline(${offline})`,
        () =>
          runEffectPromise(optionalMethod("setOffline", driver.setNetworkConditions)({ offline })),
        { selector: { offline } },
      ),
    saveCookies: (path) =>
      runStep(
        "saveCookies",
        () => runEffectPromise(optionalMethod("saveCookies", driver.saveCookies)(path)),
        {
          selector: { path },
        },
      ),
    loadCookies: (path) =>
      runStep(
        "loadCookies",
        () => runEffectPromise(optionalMethod("loadCookies", driver.loadCookies)(path)),
        {
          selector: { path },
        },
      ),
    getCookies: (urls) =>
      runStep("getCookies", () =>
        runEffectPromise(optionalMethod("getCookies", driver.getCookies)(urls)),
      ),
    setCookies: (cookies) =>
      runStep(
        "setCookies",
        () => runEffectPromise(optionalMethod("setCookies", driver.setCookies)(cookies)),
        {
          selector: { count: cookies.length },
        },
      ),
    clearCookies: () =>
      runStep("clearCookies", () =>
        runEffectPromise(optionalMethod("clearCookies", driver.clearCookies)()),
      ),
    snapshot: (name, setup, opts) =>
      runStep(`snapshot(${name})`, async () => {
        // Per name and base URL unless asked to share: two workers on their own origins must not
        // restore each other's session (2.42).
        const baseOrigin = /^https?:\/\//.test(appId) ? new URL(appId).origin : "";
        const key = opts?.scope === "global" ? name : `${name}\u0000${baseOrigin}`;
        const capture = () => captureStateSnapshot(driver, setup);
        const saved = await acquireSnapshot(key, capture);
        if (saved === "created") return saved;
        await restoreStateSnapshot(driver, openResolvedLink, saved);
        if (!opts?.validate) return "restored" as const;
        try {
          await opts.validate();
          return "restored" as const;
        } catch {
          const current = stateSnapshots.get(key);
          if (current && (await current) === saved && stateSnapshots.get(key) === current) {
            stateSnapshots.delete(key);
          }
          await deleteSharedSnapshot(key);
          await clearInvalidatedSnapshot(driver, openResolvedLink, saved.origin);
          const replacement = await acquireSnapshot(key, capture);
          if (replacement === "created") return replacement;
          await restoreStateSnapshot(driver, openResolvedLink, replacement);
          await opts.validate();
          return "restored" as const;
        }
      }),
    saveAuthState: (path) =>
      runStep(
        "saveAuthState",
        () => runEffectPromise(optionalMethod("saveAuthState", driver.saveAuthState)(path)),
        { selector: { path } },
      ),
    loadAuthState: (path) =>
      runStep(
        "loadAuthState",
        () => runEffectPromise(optionalMethod("loadAuthState", driver.loadAuthState)(path)),
        { selector: { path } },
      ),
    downloadFile: (path) =>
      runStep(
        "downloadFile",
        () => runEffectPromise(optionalMethod("downloadFile", driver.downloadFile)(path)),
        { selector: { path } },
      ),
    uploadFile: (selector, path) =>
      runStep(
        "uploadFile",
        () => runEffectPromise(optionalMethod("uploadFile", driver.uploadFile)(selector, path)),
        {
          selector: { target: selector, path },
          captureScreenshot: true,
        },
      ),
    newTab: (url) =>
      runStep("newTab", () => runEffectPromise(optionalMethod("newTab", driver.newTab)(url)), {
        selector: url ? { url } : undefined,
        captureScreenshot: true,
      }),
    switchToTab: (index) =>
      runStep(
        `switchToTab(${index})`,
        () => runEffectPromise(optionalMethod("switchToTab", driver.switchToTab)(index)),
        {
          selector: { index },
          captureScreenshot: true,
        },
      ),
    closeTab: () =>
      runStep("closeTab", () => runEffectPromise(optionalMethod("closeTab", driver.closeTab)()), {
        captureScreenshot: true,
      }),
    getTabIds: () =>
      runStep("getTabIds", () => runEffectPromise(optionalMethod("getTabIds", driver.getTabIds)())),
    watch: () => {
      if (!driver.watch) throw new Error("This driver does not support log checkpoints");
      return driver.watch();
    },
    getConsoleLogs: () =>
      runStep("getConsoleLogs", () =>
        runEffectPromise(optionalMethod("getConsoleLogs", driver.getConsoleLogs)()),
      ),
    getJSErrors: () =>
      runStep("getJSErrors", () =>
        runEffectPromise(optionalMethod("getJSErrors", driver.getJSErrors)()),
      ),
    getHAR: () =>
      runStep("getHAR", () => runEffectPromise(optionalMethod("getHAR", driver.getHAR)())),
    request: requestClient,
    newContext: (ctxOpts) =>
      runStep(
        "newContext",
        async (): Promise<IsolatedBrowserContext<T, R>> => {
          const created = await runEffectPromise(
            optionalMethod("newContext", driver.createIsolatedContext)(ctxOpts),
          );
          let closed = false;
          const safeClose = async () => {
            if (closed) return;
            closed = true;
            await created.close();
          };
          options.onRegisterCleanup?.(safeClose);
          const rawChildDriver = uncheckedCast<RawDriverService<T, R>>(created.driver);
          // Guard every driver & DOM channel call so a closed context rejects immediately (2.27)
          const guardedDomChannel = rawChildDriver.domChannel
            ? new Proxy(rawChildDriver.domChannel, {
                get(target, prop, receiver) {
                  if (prop === "isConnected") return () => !closed && target.isConnected();
                  const val: unknown = Reflect.get(target, prop, receiver);
                  if (!isCallableMethod(val)) return val;
                  return (...args: unknown[]) => {
                    if (closed) return Promise.reject(makeClosedContextError());
                    return val.apply(target, args);
                  };
                },
              })
            : undefined;
          const childDriver = new Proxy(rawChildDriver, {
            get(target, prop, receiver) {
              if (prop === "domChannel") return guardedDomChannel;
              const val: unknown = Reflect.get(target, prop, receiver);
              if (!isCallableMethod(val)) return val;
              return (...args: unknown[]) => {
                if (closed) {
                  if (prop === "getRawPage" || prop === "getCdpSession" || prop === "onRequest") {
                    throw makeClosedContextError();
                  }
                  if (prop === "getNavigationUrls") return [];
                  return Effect.fail(makeClosedContextError());
                }
                return val.apply(target, args);
              };
            },
          });
          const rawChildApp = createPromiseApp<T, R>(childDriver, appId, config, recorder, options);
          const wrapClosedProxy = <Obj extends object>(obj: Obj): Obj =>
            new Proxy(obj, {
              get(target, prop, receiver) {
                if (prop === "then") return undefined;
                const val: unknown = Reflect.get(target, prop, receiver);
                if (val && typeof val === "object" && CLOSED_PROXY_SUBOBJECTS.has(prop)) {
                  return wrapClosedProxy(val);
                }
                if (!isCallableMethod(val)) return val;
                return (...args: unknown[]) => {
                  if (closed) {
                    if (CLOSED_PROXY_SYNC_METHODS.has(prop)) {
                      throw makeClosedContextError();
                    }
                    return Promise.reject(makeClosedContextError());
                  }
                  return val.apply(target, args);
                };
              },
            });
          const childApp = wrapClosedProxy(rawChildApp);
          const rawChildExpect = createPromiseExpect<T, R>(
            childDriver,
            config,
            recorder,
            options.flowContext,
            options.visualRegression,
          );
          const childExpect = new Proxy(rawChildExpect, {
            apply(target, _thisArg, argArray) {
              if (closed) throw makeClosedContextError();
              const arg: unknown = argArray[0];
              return typeof arg === "function"
                ? target(uncheckedCast<() => BrowserCallbackReturn>(arg))
                : target(uncheckedCast<ExtendedSelector<T>>(arg));
            },
          });
          return { app: childApp, expect: childExpect, close: safeClose };
        },
        { selector: ctxOpts },
      ),
    frame: (frameSelector: Selector<T>): FrameScope<T> => {
      const scoped = (sel: Selector<T>): Selector<T> => inFrame<T>(frameSelector, sel);
      return {
        tap: (sel, opts) => appObj.tap(scoped(sel), opts),
        doubleTap: (sel, opts) => appObj.doubleTap(scoped(sel), opts),
        longPress: (sel, opts) => appObj.longPress(scoped(sel), opts),
        hover: (sel, opts) => appObj.hover(scoped(sel), opts),
        fill: (sel, value, opts) => appObj.fill(scoped(sel), value, opts),
        clear: (sel, opts) => appObj.clear(scoped(sel), opts),
        check: (sel, opts) => appObj.check(scoped(sel), opts),
        uncheck: (sel, opts) => appObj.uncheck(scoped(sel), opts),
        selectOption: (sel, option, opts) => appObj.selectOption(scoped(sel), option, opts),
        focus: (sel, opts) => appObj.focus(scoped(sel), opts),
        blur: (sel, opts) => appObj.blur(scoped(sel), opts),
        dragTo: (source, target, opts) => appObj.dragTo(scoped(source), scoped(target), opts),
        uploadFile: (sel, path) => appObj.uploadFile(scoped(sel), path),
        getText: (sel, opts) => appObj.getText(scoped(sel), opts),
        $eval: (sel, fn, arg, opts) => appObj.$eval(scoped(sel), fn, arg, opts),
        $$eval: (sel, fn, arg) => appObj.$$eval(scoped(sel), fn, arg),
        getAttribute: (sel, name, opts) => appObj.getAttribute(scoped(sel), name, opts),
        isVisible: (sel, opts) => appObj.isVisible(scoped(sel), opts),
        isEnabled: (sel, opts) => appObj.isEnabled(scoped(sel), opts),
        isChecked: (sel, opts) => appObj.isChecked(scoped(sel), opts),
        count: (sel, opts) => appObj.count(scoped(sel), opts),
        evaluate: <Res = unknown>(
          fn: string | ((doc: never, win: never, ...args: never[]) => Res),
          ...args: unknown[]
        ): Promise<Res> =>
          runStep(
            "frame.evaluate",
            async () => {
              const ch = driver.domChannel;
              const rawFn =
                typeof fn === "string"
                  ? fn
                  : uncheckedCast<Parameters<typeof buildDomFrameEvaluateScript>[1]>(fn);
              if (ch?.isConnected() && ch.evaluateInFrame) {
                const rawResult = await ch.evaluateInFrame(
                  frameSelector,
                  typeof fn === "string"
                    ? fn
                    : uncheckedCast<Parameters<NonNullable<typeof ch.evaluateInFrame>>[1]>(fn),
                  ...args,
                );
                return uncheckedCast<Res>(rawResult);
              }
              const expr = buildDomFrameEvaluateScript(frameSelector, rawFn, args);
              const res = await appObj.evaluate<
                | { __spanaFrameEvalOk: true; value: Res }
                | { __spanaFrameEvalOk?: false }
                | null
                | undefined
              >(expr);
              if (res?.["__spanaFrameEvalOk"]) {
                return res.value;
              }
              throw new DriverError({
                message: `Iframe matching ${JSON.stringify(frameSelector)} not found`,
              });
            },
            { selector: frameSelector },
          ),
        expect: (sel) => appExpect(scoped(sel)),
      };
    },
    getPage: <PageType = unknown>(guard?: (value: unknown) => value is PageType): PageType => {
      if (!driver.getRawPage) {
        throw new DriverError({
          message:
            "getPage() is only available when running with a browser driver that exposes a raw page.",
        });
      }
      const rawPage: unknown = driver.getRawPage();
      if (guard && !guard(rawPage)) {
        throw new DriverError({
          message: "getPage(): raw page did not match the provided type guard.",
        });
      }
      return wrapRawPageWithStepRecording(uncheckedCast<PageType>(rawPage), recorder);
    },
    cdp: (): CdpSessionHandle => {
      const raw = driver.getCdpSession?.();
      if (!raw) {
        throw new DriverError({
          message:
            "app.cdp() is only available on Chromium web drivers (Direct CDP or Playwright Chromium).",
        });
      }
      const send: CdpSessionHandle["send"] = (method, params) =>
        runStep(`cdp.${method}`, () => raw.send(method, params), {
          selector: params,
        });
      return {
        send,
        on: (event, listener) => raw.on(event, listener),
        get sessionId() {
          return raw.sessionId;
        },
        get browserContextId() {
          return raw.browserContextId;
        },
      };
    },
    enableVirtualAuthenticator: (opts) =>
      runStep(
        "enableVirtualAuthenticator",
        () =>
          runEffectPromise(
            optionalMethod("enableVirtualAuthenticator", driver.enableVirtualAuthenticator)(opts),
          ),
        { selector: opts },
      ),
    removeVirtualAuthenticator: (authenticatorId) =>
      runStep("removeVirtualAuthenticator", () =>
        runEffectPromise(
          optionalMethod(
            "removeVirtualAuthenticator",
            driver.removeVirtualAuthenticator,
          )(authenticatorId),
        ),
      ),
    getVirtualCredentials: (authenticatorId) =>
      runStep("getVirtualCredentials", () =>
        runEffectPromise(
          optionalMethod("getVirtualCredentials", driver.getVirtualCredentials)(authenticatorId),
        ),
      ),
    addVirtualCredential: (credential, authenticatorId) =>
      runStep(
        "addVirtualCredential",
        () =>
          runEffectPromise(
            optionalMethod("addVirtualCredential", driver.addVirtualCredential)(
              credential,
              authenticatorId,
            ),
          ),
        { selector: { credentialId: credential.credentialId, rpId: credential.rpId } },
      ),
    clearVirtualCredentials: (authenticatorId) =>
      runStep("clearVirtualCredentials", () =>
        runEffectPromise(
          optionalMethod(
            "clearVirtualCredentials",
            driver.clearVirtualCredentials,
          )(authenticatorId),
        ),
      ),

    pinch: (selector, opts) =>
      runStep("pinch", () => runEffectPromise(coord.pinch(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    zoom: (selector, opts) =>
      runStep("zoom", () => runEffectPromise(coord.zoom(selector, opts)), {
        selector,
        captureScreenshot: true,
      }),
    multiTouch: (sequences) =>
      runStep("multiTouch", () => runEffectPromise(coord.multiTouch(sequences)), {
        captureScreenshot: true,
      }),

    getText: (selector, opts) =>
      runStep("getText", () => runEffectPromise(coord.getText(selector, opts)), { selector }),
    $eval: <Result = unknown, Arg = unknown>(
      selector: Selector<T>,
      fn: (element: never, arg: Arg) => Result | Promise<Result>,
      arg?: Arg,
      opts?: { timeout?: number },
    ) =>
      runStep(
        "$eval",
        async (): Promise<Awaited<Result>> => {
          const timeout = opts?.timeout ?? config.defaults?.timeout ?? 5_000;
          const deadline = Date.now() + timeout;
          const script = buildDomEvalOnSelectorScript(selector, String(fn), arg, false);
          const pollEval = async (): Promise<Awaited<Result>> => {
            const res = await runEffectPromise(
              driver.evaluate<
                { missing: false; value: Awaited<Result> } | { missing: true } | null | undefined
              >(script),
            );
            if (res && !res.missing) return res.value;
            if (Date.now() >= deadline) {
              throw new ElementNotFoundError({
                message: `$eval(): no element matches ${formatSelector(selector)} after ${timeout}ms`,
                selector,
                timeoutMs: timeout,
              });
            }
            await new Promise((r) => setTimeout(r, 50));
            return pollEval();
          };
          return pollEval();
        },
        { selector },
      ),
    $$eval: <Result = unknown, Arg = unknown>(
      selector: Selector<T>,
      fn: (elements: never[], arg: Arg) => Result | Promise<Result>,
      arg?: Arg,
    ) =>
      runStep(
        "$$eval",
        async (): Promise<Awaited<Result>> => {
          const res = await runEffectPromise(
            driver.evaluate<{ value: Awaited<Result> }>(
              buildDomEvalOnSelectorScript(selector, String(fn), arg, true),
            ),
          );
          return res.value;
        },
        { selector },
      ),
    getAttribute: (selector, name, opts) =>
      runStep(
        `getAttribute(${name})`,
        () => runEffectPromise(coord.getAttribute(selector, name, opts)),
        {
          selector,
        },
      ),
    isVisible: (selector, opts) => {
      const timeout = opts?.timeout ?? 0;
      return runEffectPromise(
        Effect.gen(function* () {
          if (timeout <= 0) {
            const resolved = yield* Effect.result(
              resolveElementAcrossChannels(driver, selector, config.parse, undefined, {
                forAction: false,
                ...ifDefined(config.platform, (defined) => ({ platform: defined })),
              }),
            );
            return Result.isSuccess(resolved) && resolved.success !== undefined;
          }
          const result = yield* Effect.result(
            waitForElement(
              driver,
              selector,
              config.parse,
              {
                timeout,
                pollInterval: Math.min(100, timeout),
                platform: config.platform,
                diagnoseOnTimeout: false,
              },
              undefined,
            ),
          );
          return Result.isSuccess(result);
        }),
      );
    },
    isEnabled: (selector, opts) =>
      runStep("isEnabled", () => runEffectPromise(coord.isElementEnabled(selector, opts)), {
        selector,
      }),
    isChecked: (selector, opts) =>
      runStep("isChecked", () => runEffectPromise(coord.isChecked(selector, opts)), { selector }),
    count: (selector, opts) =>
      runStep("count", () => runEffectPromise(coord.count(selector, opts)), { selector }),

    // Web-first bridge & fast state helpers
    waitForIdle: (opts) =>
      runStep("waitForIdle", async () => {
        const domIdle = async () => driver.domChannel?.waitForIdle?.(opts);
        await domIdle();
        const maxAdvanceMs = idleAdvanceMs(config.virtualClock);
        if (maxAdvanceMs !== undefined && (await advanceRunningClock(driver, maxAdvanceMs))) {
          await domIdle();
        }
      }),

    setStorage: (entries) =>
      runStep("setStorage", async () => {
        if (driver.domChannel?.setStorage) {
          await driver.domChannel.setStorage(entries);
          return;
        }
        const serialized = JSON.stringify(entries);
        await runEffectPromise(
          driver.evaluate(
            `((payload) => {
              if (payload.localStorage) {
                for (const [k, v] of Object.entries(payload.localStorage)) {
                  window.localStorage.setItem(k, v);
                }
              }
              if (payload.sessionStorage) {
                for (const [k, v] of Object.entries(payload.sessionStorage)) {
                  window.sessionStorage.setItem(k, v);
                }
              }
              if (payload.cookies) {
                for (const c of payload.cookies) {
                  const path = c.path ? '; path=' + c.path : '; path=/';
                  const domain = c.domain ? '; domain=' + c.domain : '';
                  document.cookie = encodeURIComponent(c.name) + '=' + encodeURIComponent(c.value) + path + domain;
                }
              }
            })(${serialized})`,
          ),
        );
      }),

    clearStorage: (opts) =>
      runStep("clearStorage", async () => {
        if (driver.domChannel?.clearStorage) {
          await driver.domChannel.clearStorage(opts);
          return;
        }
        const clearOpts = opts ?? {};
        let cookiesClearedByDriver = false;
        if (clearOpts.cookies !== false && driver.getCookies && driver.setCookies) {
          const pageUrl = await runEffectPromise(
            driver.evaluate<string>("window.location.href"),
          ).catch(() => "");
          const urls =
            pageUrl.startsWith("http://") || pageUrl.startsWith("https://") ? [pageUrl] : [];
          const cookies = urls.length > 0 ? await runEffectPromise(driver.getCookies(urls)) : [];
          if (cookies.length > 0) {
            await runEffectPromise(
              driver.setCookies(
                cookies.map((cookie) => Object.assign({}, cookie, { value: "", expires: 1 })),
              ),
            );
          }
          cookiesClearedByDriver = true;
        }
        const serialized = JSON.stringify({
          ...clearOpts,
          cookies: cookiesClearedByDriver ? false : clearOpts.cookies,
        });
        await runEffectPromise(
          driver.evaluate(
            `((clearOpts) => {
              if (clearOpts.localStorage !== false) {
                try { window.localStorage.clear(); } catch {}
              }
              if (clearOpts.sessionStorage !== false) {
                try { window.sessionStorage.clear(); } catch {}
              }
              if (clearOpts.cookies !== false) {
                try {
                  const pathname = window.location.pathname || '/';
                  const paths = new Set(['/', pathname]);
                  for (let i = 1; i < pathname.length; i++) {
                    if (pathname[i] === '/') {
                      paths.add(pathname.slice(0, i));
                      paths.add(pathname.slice(0, i + 1));
                    }
                  }
                  for (const pair of document.cookie.split(';')) {
                    const eqIdx = pair.indexOf('=');
                    const name = (eqIdx >= 0 ? pair.slice(0, eqIdx) : pair).trim();
                    if (name) {
                      for (const path of paths) {
                        document.cookie = name + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=' + path;
                      }
                    }
                  }
                } catch {}
              }
            })(${serialized})`,
          ),
        );
      }),

    resetFast: () =>
      runStep("resetFast", async () => {
        if (driver.resetFast) {
          await runEffectPromise(driver.resetFast());
          return;
        }
        if (driver.domChannel?.clearStorage) {
          await driver.domChannel.clearStorage({
            localStorage: true,
            sessionStorage: true,
            cookies: true,
            indexedDB: true,
            capacitorPreferences: true,
          });
          if (driver.domChannel.reload) {
            await driver.domChannel.reload();
          }
          return;
        }
        await runEffectPromise(driver.clearAppState(appId));
      }),

    dragXY: (fromX, fromY, toX, toY, opts) =>
      runStep(`dragXY(${fromX},${fromY}->${toX},${toY})`, async () => {
        const steps = opts?.steps ?? 10;
        if (driver.dragAndDrop) {
          await runEffectPromise(driver.dragAndDrop(fromX, fromY, toX, toY, steps));
          return;
        }
        await runEffectPromise(driver.swipe(fromX, fromY, toX, toY, Math.max(100, steps * 16)));
      }),

    tapOffset: (selector, dx, dy, opts) =>
      runStep(
        `tapOffset(${dx},${dy})`,
        async () => {
          const el = await runEffectPromise(coord.assertVisible(selector, opts));
          const x = Math.round(el.bounds.x + dx);
          const y = Math.round(el.bounds.y + dy);
          await runEffectPromise(driver.tapAtCoordinate(x, y));
        },
        { selector, captureScreenshot: true },
      ),

    waitForCanvasStable: (selector, opts) =>
      runStep("waitForCanvasStable", async () => {
        const cfg = resolveCanvasStableConfig(opts);
        const bounds = selector
          ? (await runEffectPromise(coord.assertVisible(selector, { timeout: cfg.timeout }))).bounds
          : undefined;
        await pollCanvasUntilStable(() => captureCanvasFrame(driver, bounds), cfg);
      }),

    waitForImages: (opts) =>
      runStep("waitForImages", async () => {
        const timeout = opts?.timeout ?? config.defaults?.timeout ?? 5000;
        const deadline = Date.now() + timeout;
        const script = pendingImagesScript(opts?.includeLazy ?? false);
        const pollImages = async (): Promise<void> => {
          const pending =
            (await runEffectPromise(driver.evaluate<string[] | null | undefined>(script)).catch(
              () => [],
            )) ?? [];
          if (pending.length === 0) return;
          if (Date.now() >= deadline) {
            throw new Error(
              `waitForImages timed out after ${timeout}ms: ${pending.length} image(s) still loading: ${pending.slice(0, 5).join(", ")}`,
            );
          }
          await new Promise((r) => setTimeout(r, 40));
          return pollImages();
        };
        await pollImages();
        // Loaded images in the viewport: decode them so the next screenshot or audit sees pixels.
        const left = Math.max(0, deadline - Date.now());
        await runEffectPromise(driver.evaluate(decodeImagesScript(left))).catch(() => {});
      }),

    waitForWasmReady: (opts) =>
      runStep("waitForWasmReady", async () => {
        const minModules = opts?.minModules ?? 1;
        const timeout = opts?.timeout ?? 15_000;
        const deadline = Date.now() + timeout;
        const pollWasm = async (): Promise<void> => {
          if (Date.now() >= deadline) {
            throw new Error(
              `Timed out waiting for WebAssembly readiness after ${timeout}ms (expected at least ${minModules} instantiated module(s))`,
            );
          }
          if (driver.getWasmMetrics) {
            const m = await runEffectPromise(driver.getWasmMetrics());
            if (m.pendingCount === 0 && m.moduleCount >= minModules) {
              return;
            }
          }
          const ready = await runEffectPromise(
            driver.evaluate<boolean>(
              `(() => {
                if (globalThis.__spanaWasm) return globalThis.__spanaWasm.isReady(${minModules});
                if (typeof globalThis.__SPANA_WASM_READY__ === "function") return Boolean(globalThis.__SPANA_WASM_READY__());
                return globalThis.__SPANA_WASM_READY__ === true;
              })()`,
            ),
          ).catch(() => false);
          if (ready) return;
          await new Promise((r) => setTimeout(r, 40));
          return pollWasm();
        };
        await pollWasm();
      }),

    getWasmMetrics: (opts) =>
      runStep("getWasmMetrics", async () => {
        let metrics: WasmMetrics;
        if (driver.getWasmMetrics) {
          metrics = await runEffectPromise(driver.getWasmMetrics());
        } else {
          metrics = await runEffectPromise(
            driver.evaluate<WasmMetrics>(
              `(() => globalThis.__spanaWasm ? globalThis.__spanaWasm.getMetrics() : {
                moduleCount: 0,
                pendingCount: 0,
                wasmMemoryBytes: 0,
                wasmMemoryPages: 0,
                peakWasmMemoryBytes: 0,
                crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
                sharedArrayBufferAvailable: typeof SharedArrayBuffer !== "undefined",
                traps: [],
                modules: []
              })()`,
            ),
          );
        }
        if (opts?.sampleFpsMs && opts.sampleFpsMs > 0) {
          const sampleMs = Math.max(50, Math.round(opts.sampleFpsMs));
          const fps = await runEffectPromise(
            driver.evaluate<number>(
              `(() => new Promise((resolve) => {
                const native = ${PAGE_NATIVE};
                if (typeof native.requestAnimationFrame !== "function") { resolve(0); return; }
                let frames = 0;
                const start = native.performance.now();
                function tick(now) {
                  frames++;
                  const elapsed = now - start;
                  if (elapsed >= ${sampleMs}) {
                    resolve(Math.round((frames * 1000) / Math.max(1, elapsed)));
                    return;
                  }
                  native.requestAnimationFrame(tick);
                }
                native.requestAnimationFrame(tick);
              }))()`,
            ),
          ).catch(() => undefined);
          if (typeof fps === "number") {
            metrics = { ...metrics, fps };
          }
        }
        return metrics;
      }),

    getWasmTraps: () =>
      runStep("getWasmTraps", async () => {
        if (driver.getWasmTraps) {
          return await runEffectPromise(driver.getWasmTraps());
        }
        const jsErrors = driver.getJSErrors ? await runEffectPromise(driver.getJSErrors()) : [];
        return jsErrors
          .filter((e) => isWasmTrapError(e))
          .map((e) => ({
            name: e.name ?? "WebAssembly.RuntimeError",
            message: e.message,
            source: "main" as const,
            stack: e.stack,
            timestamp: Date.now(),
          }));
      }),

    checkCrossOriginIsolation: () =>
      runStep("checkCrossOriginIsolation", async () => {
        const res = await runEffectPromise(
          driver.evaluate<CrossOriginIsolationReport>(
            `(() => {
              const isolated = Boolean(globalThis.crossOriginIsolated);
              const sab = typeof SharedArrayBuffer !== "undefined";
              return {
                crossOriginIsolated: isolated,
                sharedArrayBufferAvailable: sab,
                hint: isolated
                  ? undefined
                  : "Serve responses with 'Cross-Origin-Opener-Policy: same-origin' and 'Cross-Origin-Embedder-Policy: require-corp' to enable SharedArrayBuffer / multi-threaded WASM."
              };
            })()`,
          ),
        );
        return res;
      }),

    enableFlutterSemantics: () =>
      runStep("enableFlutterSemantics", async () => {
        return await runEffectPromise(
          driver.evaluate<boolean>(
            `(() => {
              if (typeof document === "undefined") return false;
              const el = document.querySelector("flt-semantics-placeholder")
                || (document.querySelector("flt-glass-pane") && document.querySelector("flt-glass-pane").shadowRoot && document.querySelector("flt-glass-pane").shadowRoot.querySelector("flt-semantics-placeholder"));
              if (!el) return false;
              if (typeof el.click === "function") { el.click(); return true; }
              el.dispatchEvent(new Event("click", { bubbles: true }));
              return true;
            })()`,
          ),
        );
      }),

    // WebView / hybrid context switching (low-level escape hatches)
    getContexts: () =>
      runStep("getContexts", () =>
        runEffectPromise(
          (driver.getContexts ?? (() => Effect.succeed<string[]>(["NATIVE_APP"])))(),
        ),
      ),

    getCurrentContext: () =>
      runStep("getCurrentContext", () =>
        runEffectPromise((driver.getCurrentContext ?? (() => Effect.succeed("NATIVE_APP")))()),
      ),

    switchToContext: (contextId) =>
      runStep(`switchToContext(${contextId})`, () =>
        runEffectPromise((driver.setContext ?? ((_id) => Effect.void))(contextId)),
      ),

    switchToWebView: () =>
      runStep("switchToWebView", async () => {
        const contexts = await runEffectPromise(
          (driver.getContexts ?? (() => Effect.succeed<string[]>(["NATIVE_APP"])))(),
        );
        const webview = contexts.find((c) => c.startsWith("WEBVIEW_"));
        if (!webview) {
          throw new DriverError({
            message: `No WebView context found. Available contexts: ${contexts.join(", ")}`,
          });
        }
        await runEffectPromise((driver.setContext ?? ((_id) => Effect.void))(webview));
      }),

    switchToNativeApp: () =>
      runStep("switchToNativeApp", () =>
        runEffectPromise((driver.setContext ?? ((_id) => Effect.void))("NATIVE_APP")),
      ),

    batch: async (input, opts) => {
      const ops = resolveBatchOps<T>(input);
      if (ops.length === 0) return;
      const timeout = opts?.timeout ?? config.defaults?.timeout ?? 5_000;
      const domCh = driver.domChannel;
      const batchStartedAt = Date.now();
      const batchRes =
        domCh?.isConnected() && domCh.runBatch
          ? await domCh.runBatch(ops, timeout)
          : driver.runBatch
            ? await runEffectPromise(driver.runBatch(ops, timeout))
            : undefined;
      if (batchRes) {
        recorder?.recordBatchSteps?.(
          batchRes.steps.map((s) => ({
            command: s.command,
            selector: s.selector,
            status: s.status,
            durationMs: s.durationMs,
            ...ifDefined(s.error, (defined) => ({ error: defined })),
          })),
          batchStartedAt,
        );
        if (!batchRes.ok) {
          const failed =
            batchRes.failedIndex !== undefined ? batchRes.steps[batchRes.failedIndex] : undefined;
          const cmd = failed?.command ?? "batch";
          const idxLabel = batchRes.failedIndex !== undefined ? `#${batchRes.failedIndex} ` : "";
          throw new Error(
            `batch step ${idxLabel}(${cmd}) failed: ${batchRes.error ?? "unknown error"}`,
          );
        }
        return;
      }

      const expectApi = createPromiseExpect<T, R>(
        driver,
        config,
        recorder,
        {
          flowFilePath: "",
          flowName: appId,
          platform: platform ?? "web",
          updateBaselines: false,
        },
        options.visualRegression,
      );
      for (const item of ops) {
        const stepTimeout =
          "timeoutMs" in item && item.timeoutMs !== undefined ? item.timeoutMs : timeout;
        switch (item.op) {
          case "evaluate":
            await appObj.evaluate(item.expr);
            break;
          case "tap":
            await appObj.tap(uncheckedCast<ExtendedSelector<T>>(item.selector), {
              timeout: stepTimeout,
            });
            break;
          case "fill":
            await appObj.fill(uncheckedCast<ExtendedSelector<T>>(item.selector), item.text, {
              timeout: stepTimeout,
            });
            break;
          case "pressKey":
            if (item.selector) {
              await appObj.focus(uncheckedCast<ExtendedSelector<T>>(item.selector), {
                timeout: stepTimeout,
              });
            }
            await appObj.pressKey(item.key);
            break;
          case "expectVisible":
            await expectApi(uncheckedCast<Selector<T>>(item.selector)).toBeVisible({
              timeout: stepTimeout,
            });
            break;
          case "expectHidden":
            await expectApi(uncheckedCast<Selector<T>>(item.selector)).toBeHidden({
              timeout: stepTimeout,
            });
            break;
          case "expectText":
            if (item.exact) {
              await expectApi(uncheckedCast<Selector<T>>(item.selector)).toHaveText(item.text, {
                timeout: stepTimeout,
              });
            } else {
              await expectApi(uncheckedCast<Selector<T>>(item.selector)).toContainText(item.text, {
                timeout: stepTimeout,
              });
            }
            break;
          case "expectEnabled":
            await expectApi(uncheckedCast<Selector<T>>(item.selector)).toBeEnabled({
              timeout: stepTimeout,
            });
            break;
          case "expectDisabled":
            await expectApi(uncheckedCast<Selector<T>>(item.selector)).toBeDisabled({
              timeout: stepTimeout,
            });
            break;
          case "expectValue":
            await expectApi(uncheckedCast<Selector<T>>(item.selector)).toHaveValue(item.value, {
              timeout: stepTimeout,
            });
            break;
          case "expectCount":
            await expectApi(uncheckedCast<Selector<T>>(item.selector)).toHaveCount(item.count, {
              timeout: stepTimeout,
            });
            break;
        }
      }
    },
  };

  return appObj;
}
