import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { Effect, Result } from "effect";
import type { DomChannel, DomElementMatch } from "../channels/dom-channel.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError, ElementNotFoundError } from "../errors.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import type { ExtendedSelector, Selector } from "../schemas/selector.js";
import type { WaitOptions } from "./auto-wait.js";
import {
  blurElementEffect,
  fillElementEffect,
  focusElementEffect,
  scrollUntilVisibleEffect,
  selectOptionEffect,
} from "./coordinator-actions.js";
import { createCoordinator } from "./coordinator.js";
import { createHierarchyCache } from "./hierarchy-cache.js";
const deviceInfo: DeviceInfo = {
  platform: "web",
  deviceId: "test",
  name: "test",
  isEmulator: false,
  screenWidth: 800,
  screenHeight: 600,
  driverType: "cdp",
};
function element(overrides: Partial<Element> = {}): Element {
  return {
    bounds: { x: 0, y: 0, width: 100, height: 40 },
    children: [],
    visible: true,
    clickable: true,
    ...overrides,
  };
}
function domMatch(overrides: Partial<DomElementMatch> = {}): DomElementMatch {
  return {
    rect: { x: 10, y: 20, width: 30, height: 40 },
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    viewportWidth: 800,
    viewportHeight: 600,
    visible: true,
    enabled: true,
    clickable: true,
    ...overrides,
  };
}
function makeDriver(overrides: Record<string, unknown> = {}) {
  const taps: Array<{ x: number; y: number }> = [];
  const keys: string[] = [];
  const input: string[] = [];
  const base = {
    dumpHierarchy: Effect.succeed(JSON.stringify(element())),
    tapAtCoordinate: (x: number, y: number) =>
      Effect.sync(() => {
        taps.push({ x, y });
      }),
    inputText: (text: string) =>
      Effect.sync(() => {
        input.push(text);
      }),
    pressKey: (key: string) =>
      Effect.sync(() => {
        keys.push(key);
      }),
    getDeviceInfo: Effect.succeed(deviceInfo),
    evaluate: () => Effect.fail(new DriverError({ message: "evaluate unavailable" })),
  };
  return { driver: uncheckedCast<RawDriverService>({ ...base, ...overrides }), taps, keys, input };
}
function makeDomChannel(overrides: Record<string, unknown> = {}): DomChannel {
  return uncheckedCast<DomChannel>({
    kind: "cdp",
    isConnected: () => true,
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    evaluate: () => Promise.resolve(false),
    query: () => Promise.resolve([]),
    tapDom: () => Promise.resolve(false),
    ...overrides,
  });
}
const parse = (raw: string): Element => uncheckedCast<Element>(JSON.parse(raw));
const selector: Selector = { testID: "field" };
function mutationCounter() {
  let count = 0;
  return {
    count: () => count,
    effect: () =>
      Effect.sync(() => {
        count += 1;
      }),
  };
}
function actionBase(driver: RawDriverService) {
  return {
    driver,
    parse,
    cache: createHierarchyCache(),
    defaults: undefined,
    configPlatform: "web" as const,
  };
}
function fillWith(
  driver: RawDriverService,
  text: string,
  opts: WaitOptions,
  afterMutation: () => Effect.Effect<void> = () => Effect.void,
  defaults?: WaitOptions,
) {
  return fillElementEffect({
    ...actionBase(driver),
    defaults,
    afterMutation,
    selector,
    text,
    opts,
  });
}
function selectWith(
  driver: RawDriverService,
  target: ExtendedSelector,
  opts: WaitOptions,
  afterMutation: () => Effect.Effect<void> = () => Effect.void,
) {
  return selectOptionEffect({
    ...actionBase(driver),
    afterMutation,
    selector: target,
    option: { value: "b" },
    opts,
  });
}
function focusWith(
  driver: RawDriverService,
  opts: WaitOptions,
  afterMutation: () => Effect.Effect<void> = () => Effect.void,
  target: ExtendedSelector = selector,
) {
  return focusElementEffect({ ...actionBase(driver), afterMutation, selector: target, opts });
}
function blurWith(
  driver: RawDriverService,
  opts: WaitOptions,
  afterMutation: () => Effect.Effect<void> = () => Effect.void,
  target: ExtendedSelector = selector,
) {
  return blurElementEffect({ ...actionBase(driver), afterMutation, selector: target, opts });
}
describe("coordinator fill action laws", () => {
  test("uses the atomic DOM fill with the effective timeout and verification delay", async () => {
    const fills: unknown[] = [];
    const domChannel = makeDomChannel({
      fillDom: (target: unknown, text: unknown, options: unknown) => {
        fills.push({ target, text, options });
        return Promise.resolve(true);
      },
    });
    const { driver } = makeDriver({ domChannel });
    const mutation = mutationCounter();
    await runEffectPromise(
      fillWith(driver, "hello", { timeout: 321 }, mutation.effect, {
        timeout: 600,
        fillVerifyMs: 9,
      }),
    );
    expect(fills).toEqual([
      { target: selector, text: "hello", options: { timeoutMs: 321, verifyDelayMs: 9 } },
    ]);
    expect(mutation.count()).toBe(1);
  });
  test("fills a selected contenteditable through keyboard input", async () => {
    const domChannel = makeDomChannel({
      fillDom: () => Promise.resolve(false),
      evaluate: () => Promise.resolve("selected"),
    });
    const { driver, input } = makeDriver({ domChannel });
    const mutation = mutationCounter();
    await runEffectPromise(fillWith(driver, "editor text", { timeout: 50 }, mutation.effect));
    expect(input).toEqual(["editor text"]);
    expect(mutation.count()).toBe(1);
  });
  test("uses Delete rather than inputText when clearing a selected contenteditable", async () => {
    const domChannel = makeDomChannel({
      fillDom: () => Promise.resolve(false),
      evaluate: () => Promise.resolve("selected"),
    });
    const { driver, keys, input } = makeDriver({ domChannel });
    await runEffectPromise(fillWith(driver, "", { timeout: 50 }));
    expect(keys).toEqual(["Delete"]);
    expect(input).toEqual([]);
  });
  test("native fill replaces focused text without a coordinate tap", async () => {
    const replaced: string[] = [];
    const target = element({ id: "field", focused: true });
    const { driver, taps, input } = makeDriver({
      dumpHierarchy: Effect.succeed(JSON.stringify(element({ children: [target] }))),
      replaceFocusedText: (text: string) =>
        Effect.sync(() => {
          replaced.push(text);
        }),
    });
    await runEffectPromise(fillWith(driver, "native text", { timeout: 50 }));
    expect(taps).toEqual([]);
    expect(replaced).toEqual(["native text"]);
    expect(input).toEqual([]);
  });
  test("reports the exact disabled-element fill failure after DOM and tap fallbacks miss", async () => {
    const domChannel = makeDomChannel({
      fillDom: () => Promise.resolve(false),
      waitForSelector: () => Promise.resolve([]),
      evaluate: (() => {
        let calls = 0;
        return () => {
          calls += 1;
          return Promise.resolve(
            calls === 1 ? "not-editable" : { found: true, visible: true, enabled: false },
          );
        };
      })(),
    });
    const { driver } = makeDriver({ domChannel });
    const error = await runEffectPromise(
      Effect.flip(fillWith(driver, "hello", { timeout: 50, failFastWhenIdle: true })),
    );
    expect(error).toBeInstanceOf(ElementNotFoundError);
    expect(error.message).toBe(
      'Element is disabled (not fillable within 50ms) — selector: testID: "field"',
    );
  });
  test("uses tap, select-all, clear, and keyboard input when DOM writes cannot stick", async () => {
    const domChannel = makeDomChannel({
      fillDom: () => Promise.resolve(false),
      query: () => Promise.resolve([domMatch()]),
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => Promise.resolve("not-editable"),
    });
    const { driver, taps, keys, input } = makeDriver({ domChannel });
    const mutation = mutationCounter();
    await runEffectPromise(fillWith(driver, "hello", { timeout: 200 }, mutation.effect));
    const selectAllKey = process.platform === "darwin" ? "Meta+a" : "Control+a";
    expect(taps).toEqual([{ x: 25, y: 40 }]);
    expect(keys).toEqual([selectAllKey, "Backspace"]);
    expect(input).toEqual(["hello"]);
    expect(mutation.count()).toBe(1);
  });
  test("treats a rejected atomic DOM fill as a miss and still uses the tap fallback", async () => {
    const domChannel = makeDomChannel({
      fillDom: () => Promise.reject(new Error("controlled input reset")),
      query: () => Promise.resolve([domMatch()]),
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => Promise.resolve("not-editable"),
    });
    const { driver, taps, input } = makeDriver({ domChannel });
    await runEffectPromise(fillWith(driver, "recovered", { timeout: 200 }));
    expect(taps).toEqual([{ x: 25, y: 40 }]);
    expect(input).toEqual(["recovered"]);
  });
  test("does not type an empty value after clearing through the tap fallback", async () => {
    const domChannel = makeDomChannel({
      fillDom: () => Promise.resolve(false),
      query: () => Promise.resolve([domMatch()]),
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => Promise.resolve("not-editable"),
    });
    const { driver, keys, input } = makeDriver({ domChannel });
    await runEffectPromise(fillWith(driver, "", { timeout: 200 }));
    expect(keys).toHaveLength(2);
    expect(input).toEqual([]);
  });
  test("reports the covering element when every fill fallback misses", async () => {
    const domChannel = makeDomChannel({
      fillDom: () => Promise.resolve(false),
      waitForSelector: () => Promise.resolve([]),
      evaluate: (() => {
        let calls = 0;
        return () => {
          calls += 1;
          return Promise.resolve(
            calls === 1
              ? "not-editable"
              : { found: true, visible: true, enabled: true, obstructedBy: ".modal" },
          );
        };
      })(),
    });
    const { driver } = makeDriver({ domChannel });
    const error = await runEffectPromise(
      Effect.flip(fillWith(driver, "hello", { timeout: 50, failFastWhenIdle: true })),
    );
    expect(error.message).toBe(
      'Element is covered by .modal (not fillable within 50ms) — selector: testID: "field"',
    );
  });
});
describe("coordinator select and focus action laws", () => {
  test("selectOption retries only retryable lookup errors and returns selected values", async () => {
    const results = [
      { ok: false, error: "Option not found: b" },
      { ok: true, selected: ["b"] },
    ];
    const evaluations: string[] = [];
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: (script: unknown) => {
        evaluations.push(String(script));
        return Promise.resolve(results.shift());
      },
    });
    const { driver } = makeDriver({ domChannel });
    const mutation = mutationCounter();
    const selected = await runEffectPromise(
      selectWith(driver, selector, { timeout: 100 }, mutation.effect),
    );
    expect(selected).toEqual(["b"]);
    expect(evaluations).toHaveLength(2);
    expect(mutation.count()).toBe(1);
  });
  test("selectOption does not retry a non-retryable DOM error", async () => {
    let evaluations = 0;
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => {
        evaluations += 1;
        return Promise.resolve({ ok: false, error: "Element is not a <select>" });
      },
    });
    const { driver } = makeDriver({ domChannel });
    const error = await runEffectPromise(
      Effect.flip(selectWith(driver, selector, { timeout: 100 })),
    );
    expect(evaluations).toBe(1);
    expect(error.message).toBe(
      'selectOption() failed for testID: "field": Element is not a <select>',
    );
  });
  test("focus uses focusDom without falling back to a coordinate tap", async () => {
    const domChannel = makeDomChannel({ focusDom: () => Promise.resolve(true) });
    const { driver, taps } = makeDriver({ domChannel });
    const mutation = mutationCounter();
    await runEffectPromise(focusWith(driver, { timeout: 20 }, mutation.effect));
    expect(taps).toEqual([]);
    expect(mutation.count()).toBe(1);
  });
  test("focus falls back to the resolved DOM click point after script focus misses", async () => {
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch({ clickPoint: { x: 17, y: 29 } })]),
    });
    const { driver, taps } = makeDriver({
      domChannel,
      evaluate: () => Effect.succeed(false),
    });
    await runEffectPromise(focusWith(driver, { timeout: 20, pollInterval: 10 }));
    expect(taps).toEqual([{ x: 17, y: 29 }]);
  });
  test("selectOption rejects native selectors before evaluating page code", async () => {
    let evaluations = 0;
    const nativeTarget: ExtendedSelector = { text: "Allow", systemUI: true };
    const target = element({ text: "Allow" });
    const { driver } = makeDriver({
      dumpHierarchy: Effect.succeed(JSON.stringify(element({ children: [target] }))),
      evaluate: () => {
        evaluations += 1;
        return Effect.succeed({ ok: true, selected: ["b"] });
      },
    });
    const error = await runEffectPromise(
      Effect.flip(selectWith(driver, nativeTarget, { timeout: 20 })),
    );
    expect(evaluations).toBe(0);
    expect(error.message).toBe(
      "selectOption() requires a DOM selector targeting a <select> element",
    );
  });
  test("selectOption returns an empty selection when the page omits selected values", async () => {
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => Promise.resolve({ ok: true }),
    });
    const { driver } = makeDriver({ domChannel });
    const selected = await runEffectPromise(selectWith(driver, selector, { timeout: 50 }));
    expect(selected).toEqual([]);
  });
  test("selectOption reports unknown failure for a missing page result", async () => {
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => Promise.resolve(undefined),
    });
    const { driver } = makeDriver({ domChannel });
    const error = await runEffectPromise(
      Effect.flip(selectWith(driver, selector, { timeout: 50 })),
    );
    expect(error.message).toBe('selectOption() failed for testID: "field": unknown error');
  });
  test("focus succeeds through the driver evaluate fallback without a coordinate tap", async () => {
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
    });
    const { driver, taps } = makeDriver({
      domChannel,
      evaluate: () => Effect.succeed(true),
    });
    const mutation = mutationCounter();
    await runEffectPromise(focusWith(driver, { timeout: 20, pollInterval: 5 }, mutation.effect));
    expect(taps).toEqual([]);
    expect(mutation.count()).toBe(1);
  });
  test("focus inside a frame fails instead of tapping the wrong screen point", async () => {
    const framed: ExtendedSelector = { css: "input", frame: { css: "iframe" } };
    const domChannel = makeDomChannel({ focusDom: () => Promise.resolve(false) });
    const { driver, taps } = makeDriver({ domChannel });
    const error = await runEffectPromise(
      Effect.flip(focusWith(driver, { timeout: 5, pollInterval: 1 }, undefined, framed)),
    );
    expect(taps).toEqual([]);
    expect(error.message).toBe(
      'focus() could not focus the element inside the frame within 5ms — selector: css: "input" [inFrame(css: "iframe")]',
    );
  });
  test("focus on a system element skips page evaluation and taps the native center", async () => {
    const nativeTarget: ExtendedSelector = { text: "Allow", systemUI: true };
    const target = element({ text: "Allow", bounds: { x: 10, y: 20, width: 30, height: 40 } });
    let evaluations = 0;
    const { driver, taps } = makeDriver({
      dumpHierarchy: Effect.succeed(JSON.stringify(element({ children: [target] }))),
      evaluate: () => {
        evaluations += 1;
        return Effect.succeed(true);
      },
    });
    await runEffectPromise(focusWith(driver, { timeout: 20 }, undefined, nativeTarget));
    expect(evaluations).toBe(0);
    expect(taps).toEqual([{ x: 25, y: 40 }]);
  });
});
describe("coordinator blur action laws", () => {
  test("uses the connected DOM channel and skips the page fallback when blur succeeds", async () => {
    let driverEvaluations = 0;
    const domChannel = makeDomChannel({ evaluate: () => Promise.resolve(true) });
    const { driver } = makeDriver({
      domChannel,
      evaluate: () => {
        driverEvaluations += 1;
        return Effect.succeed(true);
      },
    });
    const mutation = mutationCounter();
    await runEffectPromise(blurWith(driver, { timeout: 20 }, mutation.effect));
    expect(driverEvaluations).toBe(0);
    expect(mutation.count()).toBe(1);
  });
  test("falls back to document active-element blur after DOM channel polling misses", async () => {
    const scripts: string[] = [];
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => Promise.resolve(false),
    });
    const { driver } = makeDriver({
      domChannel,
      evaluate: (script: string) => {
        scripts.push(script);
        return Effect.succeed(true);
      },
    });
    const mutation = mutationCounter();
    await runEffectPromise(blurWith(driver, { timeout: 5, pollInterval: 1 }, mutation.effect));
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("document.activeElement");
    expect(mutation.count()).toBe(1);
  });
  test("swallows a failed page fallback because native blur is best-effort", async () => {
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => Promise.resolve(false),
    });
    const { driver } = makeDriver({ domChannel });
    const mutation = mutationCounter();
    await runEffectPromise(blurWith(driver, { timeout: 5, pollInterval: 1 }, mutation.effect));
    expect(mutation.count()).toBe(1);
  });
  test("blur on a system element resolves natively without evaluating page code", async () => {
    const nativeTarget: ExtendedSelector = { text: "Allow", systemUI: true };
    const target = element({ text: "Allow" });
    let evaluations = 0;
    const { driver } = makeDriver({
      dumpHierarchy: Effect.succeed(JSON.stringify(element({ children: [target] }))),
      evaluate: () => {
        evaluations += 1;
        return Effect.succeed(true);
      },
    });
    const mutation = mutationCounter();
    await runEffectPromise(blurWith(driver, { timeout: 20 }, mutation.effect, nativeTarget));
    expect(evaluations).toBe(0);
    expect(mutation.count()).toBe(1);
  });
});
describe("guarded pointer action laws", () => {
  test("retries a missed inline-guarded tap and lands the retry", async () => {
    let checks = 0;
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      supportsInlineTapGuard: () => true,
      checkTapGuard: () => Promise.resolve(checks++ === 0),
    });
    const { driver, taps } = makeDriver({ domChannel });
    const coordinator = createCoordinator(driver, { parse, platform: "web" });
    await runEffectPromise(coordinator.tap(selector, { timeout: 200 }));
    expect(taps).toEqual(Array.from({ length: 2 }, () => ({ x: 25, y: 40 })));
  });

  function tapHarness(options: {
    tapMode?: "native" | "dom";
    platform?: "web" | "ios";
    target?: ExtendedSelector;
    opts?: WaitOptions;
    supportsInlineGuard?: boolean;
    domTapResult?: boolean;
    armGuard?: boolean;
    fallbackMissed?: boolean;
    match?: Partial<DomElementMatch>;
  }) {
    const state = {
      guardChecks: 0,
      domTaps: [] as unknown[],
      scripts: [] as string[],
    };
    const match = domMatch(options.match);
    const domChannel = makeDomChannel({
      query: () => Promise.resolve([match]),
      waitForSelector: () => Promise.resolve([match]),
      supportsInlineTapGuard: () => options.supportsInlineGuard ?? true,
      checkTapGuard: () => {
        state.guardChecks += 1;
        return Promise.resolve(false);
      },
      tapDom: (target: unknown) => {
        state.domTaps.push(target);
        return Promise.resolve(options.domTapResult ?? false);
      },
      evaluate: (script: unknown) => {
        const source = String(script);
        state.scripts.push(source);
        if (source.includes("delete window.__spanaTapMissed")) {
          return Promise.resolve(options.fallbackMissed ?? false);
        }
        return Promise.resolve(options.armGuard ?? true);
      },
    });
    const { driver, taps } = makeDriver({ domChannel });
    const coordinator = createCoordinator(driver, {
      parse,
      platform: options.platform ?? "web",
      ...ifTapMode(options.tapMode),
    });
    return {
      state,
      taps,
      coordinator,
      run: () =>
        runEffectPromise(
          coordinator.tap(options.target ?? selector, { timeout: 100, ...options.opts }),
        ),
    };
  }
  function ifTapMode(tapMode: "native" | "dom" | undefined) {
    return tapMode === undefined ? {} : { tapMode };
  }

  test("dom tap mode uses tapDom and never falls through to native coordinates", async () => {
    const harness = tapHarness({ tapMode: "dom", domTapResult: true });
    await harness.run();
    expect(harness.state.domTaps).toEqual([selector]);
    expect(harness.taps).toEqual([]);
    expect(harness.state.guardChecks).toBe(0);
  });
  test("a failed tapDom falls back to coordinates without arming the inline guard", async () => {
    const harness = tapHarness({ tapMode: "dom", domTapResult: false });
    await harness.run();
    expect(harness.state.domTaps).toEqual([selector]);
    expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
    expect(harness.state.guardChecks).toBe(0);
  });
  test("relative selectors cannot use the direct tapDom fast path", async () => {
    const relative: ExtendedSelector = { testID: "field", below: { testID: "label" } };
    const harness = tapHarness({ tapMode: "dom", domTapResult: true, target: relative });
    await harness.run();
    expect(harness.state.domTaps).toEqual([]);
    expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
  });
  test("force and disabled hit-test checks both bypass inline tap guards", async () => {
    for (const opts of [{ force: true }, { checkHitTest: false }]) {
      const harness = tapHarness({ opts });
      await harness.run();
      expect(harness.state.guardChecks).toBe(0);
      expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
    }
  });
  test("frame selectors, non-web platforms, and settling waits bypass inline tap guards", async () => {
    const framed: ExtendedSelector = { css: "input", frame: { css: "iframe" } };
    for (const options of [
      { target: framed },
      { platform: "ios" as const },
      { opts: { settleTimeout: 1 } },
    ]) {
      const harness = tapHarness(options);
      await harness.run();
      expect(harness.state.guardChecks).toBe(0);
      expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
    }
  });
  test("the fallback guard arms before the tap and checks the page afterwards", async () => {
    const harness = tapHarness({ supportsInlineGuard: false });
    await harness.run();
    expect(harness.state.scripts).toHaveLength(2);
    expect(harness.state.scripts[0]).toContain('"testID"');
    expect(harness.state.scripts[1]).toContain("delete window.__spanaTapMissed");
    expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
  });
  test("the fallback guard does not re-check the page when arming failed", async () => {
    const harness = tapHarness({ supportsInlineGuard: false, armGuard: false });
    await harness.run();
    expect(harness.state.scripts).toHaveLength(1);
    expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
  });
  test("the fallback guard uses resolved element identity for spatial selectors", async () => {
    const relative: ExtendedSelector = { testID: "field", below: { testID: "label" } };
    const harness = tapHarness({
      supportsInlineGuard: false,
      target: relative,
      match: { id: "field", tag: "button", text: "Save" },
    });
    await harness.run();
    expect(harness.state.scripts[0]).toContain("expectedId");
    expect(harness.state.scripts[0]).toContain('"field"');
    expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
  });
  test("check dismisses an armed inline guard when the target is already checked", async () => {
    const harness = tapHarness({ match: { checked: true } });
    await runEffectPromise(harness.coordinator.check(selector, { timeout: 100 }));
    expect(harness.state.guardChecks).toBe(1);
    expect(harness.taps).toEqual([]);
  });
});
describe("scrollUntilVisible viewport laws", () => {
  test("DOM rectangles are visible exactly when positive-area rectangles intersect the viewport", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          x: fc.integer({ min: -30, max: 130 }),
          y: fc.integer({ min: -30, max: 130 }),
          width: fc.integer({ min: 0, max: 60 }),
          height: fc.integer({ min: 0, max: 60 }),
          viewportWidth: fc.integer({ min: 0, max: 100 }),
          viewportHeight: fc.integer({ min: 0, max: 100 }),
        }),
        async (rect) => {
          const domChannel = makeDomChannel({
            query: () => Promise.resolve([domMatch({ rect, ...rect })]),
          });
          const { driver } = makeDriver({ domChannel });
          const result = await runEffectPromise(
            Effect.result(
              scrollUntilVisibleEffect({
                driver,
                defaults: undefined,
                configPlatform: "web",
                selector,
                searchDirection: "down",
                gestureDirection: "up",
                maxScrolls: 0,
                opts: { timeout: 20 },
                probeVisible: () => Effect.fail(new DriverError({ message: "unused" })),
                scrollOnce: () => Effect.void,
              }),
            ),
          );
          const expected =
            rect.viewportWidth <= 0 || rect.viewportHeight <= 0
              ? true
              : rect.width > 0 &&
                rect.height > 0 &&
                rect.x + rect.width > 0 &&
                rect.x < rect.viewportWidth &&
                rect.y + rect.height > 0 &&
                rect.y < rect.viewportHeight;
          expect(Result.isSuccess(result)).toBe(expected);
        },
      ),
    );
  });
});
