import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { Effect, Result } from "effect";
import type { DomChannel, DomElementMatch } from "../channels/dom-channel.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runEffectPromise } from "../effect/runtime.js";
import { rejectionOf } from "../testing/rejection-of.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError, ElementNotFoundError } from "../errors.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import type { ExtendedSelector, Platform, Selector } from "../schemas/selector.js";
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
    doubleTapAtCoordinate: (x: number, y: number) =>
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
  test("omits fill verification delay when neither call nor defaults define it", async () => {
    const fills: unknown[] = [];
    const domChannel = makeDomChannel({
      fillDom: (_target: unknown, _text: unknown, options: unknown) => {
        fills.push(options);
        return Promise.resolve(true);
      },
    });
    const { driver } = makeDriver({ domChannel });
    await runEffectPromise(fillWith(driver, "hello", { timeout: 321 }));
    expect(fills).toEqual([{ timeoutMs: 321 }]);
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
describe("coordinator fill diagnostic shape laws", () => {
  test("partial fill diagnostics do not claim disabled or covered elements", async () => {
    for (const actionDiag of [
      { found: false, visible: true, enabled: false },
      { found: true, visible: false, enabled: false },
      { found: false, visible: true, enabled: true, obstructedBy: ".modal" },
    ]) {
      const domChannel = makeDomChannel({
        fillDom: () => Promise.resolve(false),
        waitForSelector: () => Promise.resolve([]),
        evaluate: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            return Promise.resolve(calls === 1 ? "not-editable" : actionDiag);
          };
        })(),
      });
      const { driver } = makeDriver({ domChannel });
      const error = await runEffectPromise(
        Effect.flip(fillWith(driver, "hello", { timeout: 20, failFastWhenIdle: true })),
      );
      expect(error.message).toBe('Element not fillable within 20ms — selector: testID: "field"');
    }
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
  test("selectOption retries the exact missing-select lookup error", async () => {
    const results = [
      { ok: false, error: "Select element not found" },
      { ok: true, selected: ["b"] },
    ];
    let evaluations = 0;
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => {
        evaluations += 1;
        return Promise.resolve(results.shift());
      },
    });
    const { driver } = makeDriver({ domChannel });
    const selected = await runEffectPromise(selectWith(driver, selector, { timeout: 100 }));
    expect(selected).toEqual(["b"]);
    expect(evaluations).toBe(2);
  });
  test("selectOption does not retry a retryable error after its deadline", async () => {
    let evaluations = 0;
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => {
        evaluations += 1;
        return Promise.resolve({ ok: false, error: "Select element not found" });
      },
    });
    const { driver } = makeDriver({ domChannel });
    const error = await runEffectPromise(Effect.flip(selectWith(driver, selector, { timeout: 0 })));
    expect(evaluations).toBe(1);
    expect(error.message).toBe(
      'selectOption() failed for testID: "field": Select element not found',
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
describe("coordinator blur deadline laws", () => {
  test("blur polling stops after the first miss at an exhausted deadline", async () => {
    let evaluations = 0;
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([domMatch()]),
      evaluate: () => {
        evaluations += 1;
        return Promise.resolve(false);
      },
    });
    const { driver } = makeDriver({
      domChannel,
      evaluate: () => Effect.succeed(true),
    });
    await runEffectPromise(blurWith(driver, { timeout: 0, pollInterval: 1000 }));
    expect(evaluations).toBe(1);
  });
});

describe("coordinator default action options laws", () => {
  test("undefined per-call options use documented defaults without optional-chain crashes", async () => {
    const noOpts = uncheckedCast<WaitOptions>(undefined);

    const fills: unknown[] = [];
    const fillChannel = makeDomChannel({
      fillDom: (_target: unknown, _text: unknown, options: unknown) => {
        fills.push(options);
        return Promise.resolve(true);
      },
    });
    const fillDriver = makeDriver({ domChannel: fillChannel }).driver;
    await runEffectPromise(
      fillWith(fillDriver, "defaulted", noOpts, () => Effect.void, {
        timeout: 77,
        fillVerifyMs: 9,
      }),
    );
    expect(fills).toEqual([{ timeoutMs: 77, verifyDelayMs: 9 }]);

    const focusDriver = makeDriver({
      domChannel: makeDomChannel({ focusDom: () => Promise.resolve(true) }),
    }).driver;
    await runEffectPromise(focusWith(focusDriver, noOpts));

    const blurDriver = makeDriver({
      domChannel: makeDomChannel({ evaluate: () => Promise.resolve(true) }),
    }).driver;
    await runEffectPromise(blurWith(blurDriver, noOpts));

    const selectDriver = makeDriver({
      domChannel: makeDomChannel({
        waitForSelector: () => Promise.resolve([domMatch()]),
        evaluate: () => Promise.resolve({ ok: true, selected: ["b"] }),
      }),
    }).driver;
    const selected = await runEffectPromise(selectWith(selectDriver, selector, noOpts));
    expect(selected).toEqual(["b"]);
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
    platform?: Platform;
    target?: ExtendedSelector;
    opts?: WaitOptions;
    supportsInlineGuard?: boolean;
    domTapResult?: boolean;
    armGuard?: boolean;
    fallbackMissed?: boolean;
    match?: Partial<DomElementMatch>;
    webViewFrame?: { x: number; y: number };
    evaluateFast?: "function" | "truthy";
    hierarchyJson?: string;
  }) {
    const state = {
      guardChecks: 0,
      domTaps: [] as unknown[],
      scripts: [] as string[],
      fastScripts: [] as string[],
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
      ...(() => {
        if (options.evaluateFast === "function") {
          return {
            evaluateFast: (script: unknown) => {
              state.fastScripts.push(String(script));
              return Promise.resolve(options.fallbackMissed ?? false);
            },
          };
        }
        if (options.evaluateFast === "truthy") return { evaluateFast: true };
        return {};
      })(),
    });
    const hierarchy = options.webViewFrame
      ? element({
          elementType: "XCUIElementTypeWebView",
          bounds: { ...options.webViewFrame, width: 800, height: 600 },
        })
      : undefined;
    const hierarchyJson =
      options.hierarchyJson ?? (hierarchy ? JSON.stringify(hierarchy) : undefined);
    const { driver, taps } = makeDriver({
      domChannel,
      ...(hierarchyJson ? { dumpHierarchy: Effect.succeed(hierarchyJson) } : {}),
    });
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
  test("dom tap mode only uses tapDom for tap actions resolved through the DOM", async () => {
    const doubleTap = tapHarness({ tapMode: "dom", domTapResult: true });
    await runEffectPromise(doubleTap.coordinator.doubleTap(selector, { timeout: 100 }));
    expect(doubleTap.state.domTaps).toEqual([]);
    expect(doubleTap.taps).toEqual([{ x: 25, y: 40 }]);

    const nativeMode = tapHarness({ tapMode: "native", domTapResult: true });
    await nativeMode.run();
    expect(nativeMode.state.domTaps).toEqual([]);
    expect(nativeMode.taps).toEqual([{ x: 25, y: 40 }]);

    const field = element({ id: "field", bounds: { x: 10, y: 20, width: 30, height: 40 } });
    const nativeTarget: ExtendedSelector = { testID: "field", systemUI: true };
    const nativeResolved = tapHarness({
      tapMode: "dom",
      domTapResult: true,
      target: nativeTarget,
      hierarchyJson: JSON.stringify(element({ children: [field] })),
    });
    await nativeResolved.run();
    expect(nativeResolved.state.domTaps).toEqual([]);
    expect(nativeResolved.state.scripts).toEqual([]);
    expect(nativeResolved.taps).toEqual([{ x: 25, y: 40 }]);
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
  test("the fallback guard check uses evaluateFast only when it is callable", async () => {
    const fast = tapHarness({ supportsInlineGuard: false, evaluateFast: "function" });
    await fast.run();
    expect(fast.state.fastScripts).toHaveLength(1);
    expect(fast.state.fastScripts[0]).toContain("delete window.__spanaTapMissed");
    expect(fast.state.scripts).toHaveLength(1);

    const malformed = tapHarness({ supportsInlineGuard: false, evaluateFast: "truthy" });
    await malformed.run();
    expect(malformed.state.fastScripts).toHaveLength(0);
    expect(malformed.state.scripts).toHaveLength(2);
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
  test("a missed tap at an exhausted deadline fails with the exact attempt budget", async () => {
    const harness = tapHarness({
      supportsInlineGuard: false,
      fallbackMissed: true,
      opts: { timeout: 0 },
    });
    const message = await rejectionOf(harness.run());
    expect(message).toBe(
      'Element moved before tap could land (suppressed misdirected click after 1 attempt(s) within 0ms) — selector: testID: "field"',
    );
    expect(harness.taps).toEqual([{ x: 25, y: 40 }]);
  });

  test("tap points use click points only for direct web-frame resolution", async () => {
    for (const [frame, expected] of [
      [
        { x: 30, y: 0 },
        { x: 55, y: 40 },
      ],
      [
        { x: 0, y: 40 },
        { x: 25, y: 80 },
      ],
      [
        { x: 0, y: 0 },
        { x: 25, y: 40 },
      ],
    ] as const) {
      const harness = tapHarness({
        platform: "ios",
        match: { clickPoint: { x: 7, y: 9 } },
        webViewFrame: frame,
      });
      await harness.run();
      expect(harness.taps).toEqual([expected]);
    }
    for (const [frame, expected] of [
      [
        { x: 30, y: 0 },
        { x: 55, y: 40 },
      ],
      [
        { x: 0, y: 40 },
        { x: 25, y: 80 },
      ],
      [
        { x: 0, y: 0 },
        { x: 7, y: 9 },
      ],
    ] as const) {
      const harness = tapHarness({
        platform: "harmonyos",
        match: { clickPoint: { x: 7, y: 9 } },
        webViewFrame: frame,
      });
      await harness.run();
      expect(harness.taps).toEqual([expected]);
    }
    const noFrame = tapHarness({ platform: "ios", match: { clickPoint: { x: 7, y: 9 } } });
    await noFrame.run();
    expect(noFrame.taps).toEqual([{ x: 7, y: 9 }]);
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

type ScrollUntilVisibleParams = Parameters<typeof scrollUntilVisibleEffect>[0];
function scrollParams(
  driver: RawDriverService,
  overrides: Partial<ScrollUntilVisibleParams> = {},
): ScrollUntilVisibleParams {
  return {
    driver,
    defaults: undefined,
    configPlatform: "web",
    selector,
    searchDirection: "down",
    gestureDirection: "up",
    maxScrolls: 0,
    opts: { timeout: 20 },
    probeVisible: () => Effect.succeed(false),
    scrollOnce: () => Effect.void,
    ...overrides,
  };
}
async function scrollResult(
  driver: RawDriverService,
  overrides: Partial<ScrollUntilVisibleParams> = {},
): Promise<boolean> {
  return Result.isSuccess(
    await runEffectPromise(
      Effect.result(scrollUntilVisibleEffect(scrollParams(driver, overrides))),
    ),
  );
}
async function domRectResult(
  rect: { x: number; y: number; width: number; height: number },
  viewportWidth = 800,
  viewportHeight = 600,
): Promise<boolean> {
  const domChannel = makeDomChannel({
    query: () => Promise.resolve([domMatch({ rect, viewportWidth, viewportHeight })]),
  });
  return scrollResult(makeDriver({ domChannel }).driver);
}
describe("scrollUntilVisible control-flow laws", () => {
  test("viewport intersection excludes zero-area and exactly abutting rectangles", async () => {
    const cases: Array<[{ x: number; y: number; width: number; height: number }, boolean]> = [
      [{ x: 0, y: 0, width: 0, height: 10 }, false],
      [{ x: 0, y: 0, width: 10, height: 0 }, false],
      [{ x: -10, y: 0, width: 10, height: 10 }, false],
      [{ x: 800, y: 0, width: 10, height: 10 }, false],
      [{ x: 0, y: -10, width: 10, height: 10 }, false],
      [{ x: 0, y: 600, width: 10, height: 10 }, false],
      [{ x: -9, y: 599, width: 10, height: 10 }, true],
    ];
    for (const [rect, expected] of cases) {
      expect(await domRectResult(rect)).toBe(expected);
    }
  });

  test("missing, rejected, and invisible DOM scroll results are misses without hierarchy fallback", async () => {
    const outside = domMatch({ rect: { x: 900, y: 20, width: 30, height: 40 } });
    const missing = makeDomChannel({ query: () => Promise.resolve([outside]) });
    expect(await scrollResult(makeDriver({ domChannel: missing }).driver)).toBe(false);
    const rejecting = makeDomChannel({
      query: () => Promise.resolve([outside]),
      scrollIntoView: () => Promise.reject(new Error("scroll broken")),
    });
    expect(await scrollResult(makeDriver({ domChannel: rejecting }).driver)).toBe(false);
    const invisible = makeDomChannel({
      query: () => Promise.resolve([outside]),
      scrollIntoView: () => Promise.resolve(domMatch({ visible: false })),
    });
    expect(await scrollResult(makeDriver({ domChannel: invisible }).driver)).toBe(false);
  });

  test("any visible in-viewport DOM match is sufficient", async () => {
    const outside = domMatch({ rect: { x: 900, y: 20, width: 30, height: 40 } });
    const inside = domMatch({ rect: { x: 10, y: 20, width: 30, height: 40 } });
    const domChannel = makeDomChannel({ query: () => Promise.resolve([outside, inside]) });
    expect(await scrollResult(makeDriver({ domChannel }).driver)).toBe(true);
  });

  test("native exact scrolling uses the built-in timeout when no override exists", async () => {
    const timeouts: Array<number | undefined> = [];
    const { driver } = makeDriver({
      scrollToElement: (_target: unknown, timeout: number | undefined) =>
        Effect.sync(() => {
          timeouts.push(timeout);
          return true;
        }),
    });
    expect(await scrollResult(driver, { opts: undefined })).toBe(true);
    expect(timeouts).toEqual([5000]);
  });

  test("native exact scrolling uses the effective timeout and skips fallback probing", async () => {
    const calls: Array<[unknown, number | undefined]> = [];
    let probes = 0;
    const { driver } = makeDriver({
      scrollToElement: (target: unknown, timeout: number | undefined) =>
        Effect.sync(() => {
          calls.push([target, timeout]);
          return true;
        }),
    });
    await runEffectPromise(
      scrollUntilVisibleEffect(
        scrollParams(driver, {
          defaults: { timeout: 600 },
          opts: { timeout: 123 },
          probeVisible: () =>
            Effect.sync(() => {
              probes += 1;
              return false;
            }),
        }),
      ),
    );
    expect(calls).toEqual([[selector, 123]]);
    expect(probes).toBe(0);
  });

  test("native exact scrolling reports the selector, direction, and effective timeout", async () => {
    const { driver } = makeDriver({
      scrollToElement: () => Effect.succeed(false),
    });
    const message = await rejectionOf(
      runEffectPromise(
        scrollUntilVisibleEffect(
          scrollParams(driver, {
            searchDirection: "left",
            opts: { timeout: 87 },
          }),
        ),
      ),
    );
    expect(message).toBe(
      'Element not found via native scrollToElement toward left — selector: testID: "field"',
    );
  });

  test("relative selectors bypass native exact scrolling", async () => {
    let nativeCalls = 0;
    const relative: ExtendedSelector = { testID: "field", below: { testID: "label" } };
    const { driver } = makeDriver({
      scrollToElement: () =>
        Effect.sync(() => {
          nativeCalls += 1;
          return false;
        }),
    });
    await runEffectPromise(
      scrollUntilVisibleEffect(
        scrollParams(driver, {
          selector: relative,
          probeVisible: () => Effect.succeed(true),
        }),
      ),
    );
    expect(nativeCalls).toBe(0);
  });

  test("non-web platforms ignore DOM channels and use the native visibility probe", async () => {
    let queries = 0;
    let probes = 0;
    const domChannel = makeDomChannel({
      query: () => {
        queries += 1;
        return Promise.resolve([domMatch()]);
      },
    });
    const { driver } = makeDriver({ domChannel });
    await runEffectPromise(
      scrollUntilVisibleEffect(
        scrollParams(driver, {
          configPlatform: "android",
          probeVisible: () =>
            Effect.sync(() => {
              probes += 1;
              return true;
            }),
        }),
      ),
    );
    expect(queries).toBe(0);
    expect(probes).toBe(1);
  });

  test("scrolls exactly until the probe succeeds and passes the gesture direction through", async () => {
    const outcomes = [false, false, true];
    const directions: string[] = [];
    let probes = 0;
    const { driver } = makeDriver();
    await runEffectPromise(
      scrollUntilVisibleEffect(
        scrollParams(driver, {
          gestureDirection: "right",
          maxScrolls: 2,
          probeVisible: () =>
            Effect.sync(() => {
              probes += 1;
              return outcomes.shift() ?? true;
            }),
          scrollOnce: (direction) =>
            Effect.sync(() => {
              directions.push(direction);
            }),
        }),
      ),
    );
    expect(probes).toBe(3);
    expect(directions).toEqual(["right", "right"]);
  });

  test("a zero scroll budget still probes visibility once before failing", async () => {
    let probes = 0;
    const { driver } = makeDriver();
    const found = await scrollResult(driver, {
      maxScrolls: 0,
      probeVisible: () =>
        Effect.sync(() => {
          probes += 1;
          return false;
        }),
    });
    expect(found).toBe(false);
    expect(probes).toBe(1);
  });

  test("exhaustion reports the exact scroll count, direction, selector, and timeout", async () => {
    const directions: string[] = [];
    const { driver } = makeDriver();
    const message = await rejectionOf(
      runEffectPromise(
        scrollUntilVisibleEffect(
          scrollParams(driver, {
            searchDirection: "up",
            gestureDirection: "down",
            maxScrolls: 2,
            opts: { timeout: 76 },
            scrollOnce: (direction) =>
              Effect.sync(() => {
                directions.push(direction);
              }),
          }),
        ),
      ),
    );
    expect(directions).toEqual(["down", "down"]);
    expect(message).toBe(
      'Element not found after 2 scroll(s) toward up — selector: testID: "field"',
    );
  });

  test("DOM-invisible matches do not scroll into view or fall back to the hierarchy probe", async () => {
    let scrollsIntoView = 0;
    let probes = 0;
    const domChannel = makeDomChannel({
      query: () => Promise.resolve([domMatch({ visible: false })]),
      scrollIntoView: () => {
        scrollsIntoView += 1;
        return Promise.resolve(domMatch());
      },
    });
    const { driver } = makeDriver({ domChannel });
    const message = await rejectionOf(
      runEffectPromise(
        scrollUntilVisibleEffect(
          scrollParams(driver, {
            probeVisible: () =>
              Effect.sync(() => {
                probes += 1;
                return true;
              }),
          }),
        ),
      ),
    );
    expect(message).toContain("after 0 scroll(s)");
    expect(scrollsIntoView).toBe(0);
    expect(probes).toBe(0);
  });

  test("scrolls an outside DOM match into view with the exact DOM selector", async () => {
    const targets: unknown[] = [];
    let probes = 0;
    const outside = domMatch({ rect: { x: 900, y: 20, width: 30, height: 40 } });
    const inside = domMatch({ rect: { x: 10, y: 20, width: 30, height: 40 } });
    const domChannel = makeDomChannel({
      query: () => Promise.resolve([outside]),
      scrollIntoView: (target: unknown) => {
        targets.push(target);
        return Promise.resolve(inside);
      },
    });
    const { driver } = makeDriver({ domChannel });
    await runEffectPromise(
      scrollUntilVisibleEffect(
        scrollParams(driver, {
          probeVisible: () =>
            Effect.sync(() => {
              probes += 1;
              return false;
            }),
        }),
      ),
    );
    expect(targets).toEqual([selector]);
    expect(probes).toBe(0);
  });

  test("an unsuccessful DOM scroll remains authoritative and counts as a missed attempt", async () => {
    let scrollsIntoView = 0;
    let probes = 0;
    const outside = domMatch({ rect: { x: 900, y: 20, width: 30, height: 40 } });
    const domChannel = makeDomChannel({
      query: () => Promise.resolve([outside]),
      scrollIntoView: () => {
        scrollsIntoView += 1;
        return Promise.resolve(outside);
      },
    });
    const { driver } = makeDriver({ domChannel });
    const message = await rejectionOf(
      runEffectPromise(
        scrollUntilVisibleEffect(
          scrollParams(driver, {
            probeVisible: () =>
              Effect.sync(() => {
                probes += 1;
                return true;
              }),
          }),
        ),
      ),
    );
    expect(message).toContain("after 0 scroll(s)");
    expect(scrollsIntoView).toBe(1);
    expect(probes).toBe(0);
  });

  test("DOM query failure falls back to the hierarchy visibility probe", async () => {
    let probes = 0;
    const domChannel = makeDomChannel({
      query: () => Promise.reject(new Error("query broken")),
    });
    const { driver } = makeDriver({ domChannel });
    await runEffectPromise(
      scrollUntilVisibleEffect(
        scrollParams(driver, {
          probeVisible: () =>
            Effect.sync(() => {
              probes += 1;
              return true;
            }),
        }),
      ),
    );
    expect(probes).toBe(1);
  });
});
