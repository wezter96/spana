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
) {
  return focusElementEffect({ ...actionBase(driver), afterMutation, selector, opts });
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
