import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { Effect, Result } from "effect";
import type { DomChannel, DomElementMatch } from "../channels/dom-channel.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { TextMismatchError } from "../errors.js";
import type { Element } from "../schemas/element.js";
import type { ExtendedSelector } from "../schemas/selector.js";
import {
  assertAttachedEffect,
  assertCountEffect,
  countElementsEffect,
  formatAttributeMismatchError,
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
} from "./coordinator-assertions.js";
import { createHierarchyCache } from "./hierarchy-cache.js";
function element(overrides: Partial<Element> = {}): Element {
  return {
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    children: [],
    visible: true,
    ...overrides,
  };
}
function makeDriver(overrides: Record<string, unknown> = {}): RawDriverService {
  return uncheckedCast<RawDriverService>({
    dumpHierarchy: Effect.succeed(JSON.stringify(element())),
    evaluate: () => Effect.succeed(""),
    getUrl: () => Effect.succeed(""),
    ...overrides,
  });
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
function domMatch(overrides: Partial<DomElementMatch> = {}): DomElementMatch {
  return uncheckedCast<DomElementMatch>({
    rect: { x: 0, y: 0, width: 10, height: 10 },
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    viewportWidth: 100,
    viewportHeight: 100,
    visible: true,
    enabled: true,
    clickable: true,
    ...overrides,
  });
}
const parse = (raw: string): Element => uncheckedCast<Element>(JSON.parse(raw));
function countWith(
  driver: RawDriverService,
  opts?: Parameters<typeof countElementsEffect>[0]["opts"],
) {
  return countElementsEffect({
    driver,
    parse,
    cache: createHierarchyCache(),
    configPlatform: "web",
    selector: { testID: "item" },
    effectiveSelector: { testID: "item" },
    opts,
  });
}
function urlWait(
  driver: RawDriverService,
  expected: Parameters<typeof waitForUrlEffect>[0]["expected"],
  negate = false,
) {
  return waitForUrlEffect({
    driver,
    defaults: undefined,
    configPlatform: "web",
    expected,
    opts: { timeout: 0, pollInterval: 10 },
    negate,
  });
}
function titleWait(driver: RawDriverService, expected: string | RegExp, negate = false) {
  return waitForTitleEffect({
    driver,
    defaults: undefined,
    configPlatform: "web",
    expected,
    opts: { timeout: 0, pollInterval: 10 },
    negate,
  });
}
const itemSelector: ExtendedSelector = { testID: "item" };
function assertionBase(driver: RawDriverService, cache = createHierarchyCache()) {
  return {
    driver,
    parse,
    cache,
    defaults: undefined,
    configPlatform: "web" as const,
  };
}
function dynamicHierarchyDriver(emptyRoot: Element, readyRoot: Element): RawDriverService {
  let dumps = 0;
  return makeDriver({
    dumpHierarchy: Effect.suspend(() =>
      Effect.succeed(JSON.stringify(dumps++ === 0 ? emptyRoot : readyRoot)),
    ),
  });
}
function flipRun<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
  return runEffectPromise(Effect.flip(effect));
}
async function expectAssertionTimingError(
  effect: Effect.Effect<void, TextMismatchError | DriverError>,
): Promise<void> {
  const error = await flipRun(effect);
  const driverError = uncheckedCast<DriverError>(error);
  expect(error).toBeInstanceOf(DriverError);
  expect(driverError.message).toBe(
    "assertion waits need a finite nonnegative timeout and a positive finite pollInterval",
  );
  expect(driverError.command).toBe("assertion");
}
function reactiveHarness(
  answer: (options: Record<string, unknown>) => unknown,
  overrides: Record<string, unknown> = {},
) {
  const calls: Array<{ selector: unknown; options: Record<string, unknown> }> = [];
  const domChannel = makeDomChannel({
    waitForMatch: (selector: unknown, options: Record<string, unknown>) => {
      calls.push({ selector, options });
      return Promise.resolve().then(() => answer(options));
    },
    ...overrides,
  });
  return { calls, domChannel };
}
function pollWith(
  driver: RawDriverService,
  domMatchSpec: NonNullable<Parameters<typeof pollUntilMatchEffect>[0]["domMatchSpec"]>,
  negate = false,
  timeoutMs = 0,
) {
  return pollUntilMatchEffect({
    ...assertionBase(driver),
    selector: itemSelector,
    opts: { timeout: timeoutMs, pollInterval: 1 },
    check: (el) => ({ matched: el.text === "Ready", actual: el.text }),
    formatError: (actual, timeout) => ({
      message: `mismatch ${actual ?? "none"} after ${timeout}ms`,
      expected: "Ready",
    }),
    domMatchSpec,
    negate,
  });
}
function attachedWith(
  driver: RawDriverService,
  negate = false,
  selector: ExtendedSelector = itemSelector,
) {
  return assertAttachedEffect({
    ...assertionBase(driver),
    selector,
    opts: { timeout: 0, pollInterval: 1 },
    negate,
  });
}
function assertCountWith(
  driver: RawDriverService,
  expectedCount: number,
  negate = false,
  visible = false,
  selector: ExtendedSelector = itemSelector,
) {
  return assertCountEffect({
    ...assertionBase(driver),
    selector,
    expectedCount,
    opts: { timeout: 0, pollInterval: 1, ...(visible ? { visible: true } : {}) },
    negate,
  });
}
function urlWaitWith(
  driver: RawDriverService,
  expected: Parameters<typeof waitForUrlEffect>[0]["expected"],
  timeout: number,
  negate = false,
) {
  return waitForUrlEffect({
    driver,
    defaults: undefined,
    configPlatform: "web",
    expected,
    opts: { timeout, pollInterval: 1 },
    negate,
  });
}
describe("coordinator assertion selector laws", () => {
  test("relative, DOM, frame, and web-platform classification are exact key membership laws", () => {
    fc.assert(
      fc.property(
        fc.subarray(["selector", "below", "above", "leftOf", "rightOf", "childOf"]),
        fc.oneof(fc.constant(undefined), fc.constant(""), fc.constant("frame")),
        (keys, frame) => {
          const obj = uncheckedCast<ExtendedSelector>(
            Object.fromEntries([...keys.map((key) => [key, "x"]), ["frame", frame]]),
          );
          expect(isRelativeSelectorLike(obj)).toBe(keys.length > 0);
          expect(isDomSelector(obj)).toBe(keys.length === 0);
          expect(hasFrameSelector(obj)).toBe(frame === "frame");
        },
      ),
    );
    expect(isRelativeSelectorLike("text")).toBe(false);
    expect(isDomSelector({ text: "native", systemUI: true })).toBe(false);
    expect(hasFrameSelector("text")).toBe(false);
    expect(isWebPlatform(undefined)).toBe(true);
    expect(isWebPlatform("web")).toBe(true);
    expect(isWebPlatform("ios")).toBe(false);
  });
  test("pickLastPreferVisible chooses the last visible match, then the last match only when allowed", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ visible: fc.boolean() }), { maxLength: 8 }),
        fc.boolean(),
        (rows, visibleOnly) => {
          const matches = uncheckedCast<DomElementMatch[]>(rows);
          const visibleIndex = rows.findLastIndex((row) => row.visible);
          const expected = visibleOnly
            ? visibleIndex >= 0
              ? matches[visibleIndex]
              : undefined
            : visibleIndex >= 0
              ? matches[visibleIndex]
              : matches[matches.length - 1];
          expect(pickLastPreferVisible(matches, visibleOnly)).toBe(expected);
        },
      ),
    );
  });
  test("checked state is true only for boolean true or aria-checked exactly true", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(true), fc.constant(false), fc.constant(undefined)),
        fc.oneof(fc.constant("true"), fc.constant("false"), fc.constant(undefined)),
        (checked, aria) => {
          const attributes = aria === undefined ? undefined : { "aria-checked": aria };
          expect(isCheckedElement({ checked, attributes })).toBe(
            checked === true || aria === "true",
          );
        },
      ),
    );
  });
});
describe("assertion error formatting laws", () => {
  test("attribute mismatch messages preserve exact presence, string, regexp, and negation contracts", () => {
    expect(formatAttributeMismatchError("role", undefined, undefined, 25, false)).toEqual({
      message: 'Expected attribute "role" to exist but it was not found after 25ms',
      expected: "role",
    });
    expect(formatAttributeMismatchError("role", undefined, "button", 25, true)).toEqual({
      message: 'Expected attribute "role" NOT to exist but got "button" after 25ms',
      expected: "not role",
    });
    expect(formatAttributeMismatchError("role", "button", undefined, 25, false)).toEqual({
      message: 'Expected attribute "role" to be "button" but got "(not found)" after 25ms',
      expected: "button",
    });
    expect(formatAttributeMismatchError("role", /btn|link/, "button", 25, true)).toEqual({
      message: 'Expected attribute "role" NOT to match /btn|link/ after 25ms',
      expected: "not /btn|link/",
    });
  });
});
describe("URL and title assertion laws", () => {
  test("string exact/substring, regexp, predicate, and negated URL expectations match immediately", async () => {
    const url = "https://app.test/home";
    for (const expected of [
      url,
      "app.test",
      /\/home$/,
      (u: URL) => u.hostname === "app.test",
    ] as const) {
      await runEffectPromise(urlWait(makeDriver({ getUrl: () => Effect.succeed(url) }), expected));
    }
    await runEffectPromise(
      urlWait(makeDriver({ getUrl: () => Effect.succeed(url) }), "other.test", true),
    );
  });
  test("URL predicates are never called for unparsable URLs", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), async (url) => {
        let calls = 0;
        const driver = makeDriver({ getUrl: () => Effect.succeed(url) });
        const result = await runEffectPromise(
          Effect.result(
            urlWait(driver, () => {
              calls += 1;
              return true;
            }),
          ),
        );
        expect(Result.isSuccess(result)).toBe(URL.canParse(url));
        expect(calls).toBe(URL.canParse(url) ? 1 : 0);
      }),
    );
  });
  test("URL timeout errors use exact expectation, actual URL, timeout, and negation wording", async () => {
    const driver = makeDriver({ getUrl: () => Effect.succeed("https://app.test/home") });
    const error = await runEffectPromise(Effect.flip(urlWait(driver, "app.test", true)));
    expect(error.message).toBe(
      'Expected URL NOT to match "app.test" but got "https://app.test/home" after 0ms',
    );
    expect(error).toMatchObject({
      expected: 'not "app.test"',
      actual: "https://app.test/home",
      selector: "url",
    });
  });
  test("global regexps remain deterministic across repeated URL waits", async () => {
    const driver = makeDriver({ getUrl: () => Effect.succeed("https://app.test/home") });
    const pattern = Object.freeze(/\/home$/g);
    await runEffectPromise(urlWait(driver, pattern));
    await runEffectPromise(urlWait(driver, pattern));
  });
  test("title matching supports strings, regexps, negation, and exact mismatch details", async () => {
    const driver = makeDriver({ evaluate: () => Effect.succeed("Home") });
    await runEffectPromise(titleWait(driver, "Home"));
    await runEffectPromise(titleWait(driver, /^Ho/));
    await runEffectPromise(titleWait(driver, "Other", true));
    const error = await runEffectPromise(Effect.flip(titleWait(driver, /Other/)));
    expect(error.message).toBe('Expected title /Other/ but got "Home" after 0ms');
    expect(error).toMatchObject({ expected: "/Other/", actual: "Home", selector: "title" });
  });
  test("global regexps remain deterministic across repeated title waits", async () => {
    const driver = makeDriver({ evaluate: () => Effect.succeed("Home") });
    const pattern = Object.freeze(/^Home$/g);
    await runEffectPromise(titleWait(driver, pattern));
    await runEffectPromise(titleWait(driver, pattern));
  });
});
describe("count assertion laws", () => {
  test("visible counting treats includeHidden false and visible true as an exact visibility filter", async () => {
    const root = element({
      children: [element({ id: "item", visible: true }), element({ id: "item", visible: false })],
    });
    const driver = makeDriver({ dumpHierarchy: Effect.succeed(JSON.stringify(root)) });
    expect(await runEffectPromise(countWith(driver))).toBe(2);
    expect(await runEffectPromise(countWith(driver, { includeHidden: true }))).toBe(2);
    expect(await runEffectPromise(countWith(driver, { includeHidden: false }))).toBe(1);
    expect(await runEffectPromise(countWith(driver, { visible: true }))).toBe(1);
    expect(await runEffectPromise(countWith(driver, { visible: true, includeHidden: true }))).toBe(
      1,
    );
  });
});
describe("DOM match waiting laws", () => {
  test("reactive wait passes exact actionless hidden-inclusive options and picks a match", async () => {
    const waits: unknown[] = [];
    const match = domMatch({ text: "Ready" });
    const domChannel = makeDomChannel({
      waitForSelector: (_selector: unknown, options: unknown) => {
        waits.push(options);
        return Promise.resolve([match]);
      },
    });
    const result = await runEffectPromise(
      waitForDomMatch({
        domChannel,
        effectiveSelector: { text: "Ready" },
        originalSelector: { text: "Ready" },
        timeout: 25,
        pollInterval: 10,
        includeHiddenInWait: true,
        pickMatch: (matches) => pickLastPreferVisible(matches, false),
      }),
    );
    expect(result).toBe(match);
    expect(waits).toEqual([
      { timeoutMs: 25, forAction: false, includeHidden: true, stableFrames: 0 },
    ]);
  });
  test("an empty reactive answer is a definitive miss instead of repolling", async () => {
    let queries = 0;
    const domChannel = makeDomChannel({
      waitForSelector: () => Promise.resolve([]),
      query: () => {
        queries += 1;
        return Promise.resolve([domMatch()]);
      },
    });
    const error = await runEffectPromise(
      Effect.flip(
        waitForDomMatch({
          domChannel,
          effectiveSelector: { text: "Ready" },
          originalSelector: { text: "Ready" },
          timeout: 25,
          pollInterval: 10,
          includeHiddenInWait: false,
          pickMatch: (matches) => matches[matches.length - 1],
        }),
      ),
    );
    expect(error.message).toBe('Element not found within 25ms — selector: text: "Ready"');
    expect(queries).toBe(0);
  });
  test("fallback polling uses the caller picker when no reactive wait exists", async () => {
    const first = domMatch({ visible: false });
    const second = domMatch({ visible: true });
    const domChannel = makeDomChannel({ query: () => Promise.resolve([first, second]) });
    const result = await runEffectPromise(
      waitForDomMatch({
        domChannel,
        effectiveSelector: { text: "Ready" },
        originalSelector: { text: "Ready" },
        timeout: 0,
        pollInterval: 10,
        includeHiddenInWait: false,
        pickMatch: (matches) => pickLastPreferVisible(matches, true),
      }),
    );
    expect(result).toBe(second);
  });
});
describe("DOM query error laws", () => {
  test("ordinary query failures are retryable nulls while invalid selectors stay fatal", async () => {
    const ordinary = makeDomChannel({ query: () => Promise.reject(new Error("socket reset")) });
    const ordinaryResult = await runEffectPromise(tryDomQuery(ordinary, itemSelector));
    expect(ordinaryResult).toBeNull();
    const fatal = makeDomChannel({
      query: () => Promise.reject(new Error("Invalid CSS selector: broken")),
    });
    const error = await flipRun(tryDomQuery(fatal, itemSelector));
    expect(error.message).toBe("Invalid CSS selector: broken");
  });
});
describe("reactive assertion wait laws", () => {
  test("reactive polling passes exact spec, negation, and clamped first timeout", async () => {
    const harness = reactiveHarness(() => ({ matched: true }));
    const { driver } = { driver: makeDriver({ domChannel: harness.domChannel }) };
    await runEffectPromise(pollWith(driver, { kind: "text", expected: "Ready" }, true));
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]).toMatchObject({
      selector: itemSelector,
      options: { kind: "text", expected: "Ready", negate: true, timeoutMs: 10 },
    });
  });
  test("a reactive mismatch preserves its actual value in the final mismatch error", async () => {
    const harness = reactiveHarness(() => ({ matched: false, actual: "almost" }));
    const driver = makeDriver({ domChannel: harness.domChannel });
    const error = await flipRun(pollWith(driver, { kind: "text", expected: "Ready" }));
    expect(error.message).toBe("mismatch almost after 0ms");
    expect(error).toMatchObject({ expected: "Ready", actual: "almost", selector: itemSelector });
  });
  test("reactive DOM waits are not used for non-web platforms", async () => {
    const harness = reactiveHarness(() => ({ matched: true }));
    const root = element({ children: [element({ id: "item", text: "Ready" })] });
    const driver = makeDriver({
      domChannel: harness.domChannel,
      dumpHierarchy: Effect.succeed(JSON.stringify(root)),
    });
    await runEffectPromise(
      pollUntilMatchEffect({
        driver,
        parse,
        cache: createHierarchyCache(),
        defaults: undefined,
        configPlatform: "ios",
        selector: itemSelector,
        opts: { timeout: 0, pollInterval: 1 },
        check: (el) => ({ matched: el.text === "Ready", actual: el.text }),
        formatError: (actual, timeout) => ({
          message: `mismatch ${actual ?? "none"} after ${timeout}ms`,
          expected: "Ready",
        }),
        domMatchSpec: { kind: "text", expected: "Ready" },
      }),
    );
    expect(harness.calls).toEqual([]);
  });
  test("fatal reactive transport failures stay DriverError instead of becoming mismatches", async () => {
    for (const message of ["target context closed", "Invalid CSS selector: broken"]) {
      const harness = reactiveHarness(() => {
        throw new Error(message);
      });
      const driver = makeDriver({ domChannel: harness.domChannel });
      const error = await flipRun(pollWith(driver, { kind: "text", expected: "Ready" }));
      expect(error).toBeInstanceOf(DriverError);
      expect(uncheckedCast<DriverError>(error).message).toBe(message);
    }
  });
  test("a missing iframe is a definitive reactive failure with the frame detail", async () => {
    const harness = reactiveHarness(() => {
      throw new Error('Iframe matching "frame" not found');
    });
    const driver = makeDriver({ domChannel: harness.domChannel });
    const error = await flipRun(pollWith(driver, { kind: "text", expected: "Ready" }, false, 50));
    expect(error.message).toBe('mismatch none after 50ms (Iframe matching "frame" not found)');
    expect(harness.calls).toHaveLength(1);
  });
  test("other reactive transport errors are included only when no actual value exists", async () => {
    const harness = reactiveHarness(() => {
      throw new Error("transport lost");
    });
    const driver = makeDriver({ domChannel: harness.domChannel });
    const error = await flipRun(pollWith(driver, { kind: "text", expected: "Ready" }));
    expect(error.message).toBe("mismatch none after 0ms (transport lost)");
  });
  test("each blocked dynamic evaluation signature falls back to hidden DOM polling once", async () => {
    for (const message of [
      "EvalError: eval is blocked",
      "unsafe-eval is blocked",
      "Content Security Policy blocks eval",
    ]) {
      let queries = 0;
      const harness = reactiveHarness(
        () => {
          throw new Error(message);
        },
        {
          query: () => {
            queries += 1;
            return Promise.resolve([domMatch({ text: "Ready", visible: false })]);
          },
        },
      );
      const driver = makeDriver({ domChannel: harness.domChannel });
      await runEffectPromise(pollWith(driver, { kind: "text", expected: "Ready" }, false, 50));
      expect(harness.calls).toHaveLength(1);
      expect(queries).toBe(1);
    }
  });
  test("every hidden assertion kind can read invisible DOM matches during fallback polling", async () => {
    for (const kind of [
      "text",
      "containsText",
      "matchesText",
      "value",
      "attribute",
      "attached",
    ] as const) {
      const domChannel = makeDomChannel({
        query: () => Promise.resolve([domMatch({ text: "Ready", visible: false })]),
      });
      const driver = makeDriver({ domChannel });
      await runEffectPromise(pollWith(driver, { kind }));
    }
  });
  test("non-hidden assertion kinds do not read invisible DOM matches during fallback polling", async () => {
    let queries = 0;
    const domChannel = makeDomChannel({
      query: () => {
        queries += 1;
        return Promise.resolve([domMatch({ text: "Ready", visible: false })]);
      },
    });
    const driver = makeDriver({ domChannel });
    const error = await flipRun(
      pollWith(driver, { kind: "css", cssProperty: "display", expected: "block" }),
    );
    expect(error.message).toBe("mismatch none after 0ms");
    expect(queries).toBe(1);
  });
  test("waitForDomMatch fallback repolls until a later query finds the element", async () => {
    const match = domMatch({ text: "Ready" });
    let queries = 0;
    const domChannel = makeDomChannel({
      query: () => {
        queries += 1;
        return Promise.resolve(queries === 1 ? [] : [match]);
      },
    });
    const result = await runEffectPromise(
      waitForDomMatch({
        domChannel,
        effectiveSelector: { text: "Ready" },
        originalSelector: { text: "Ready" },
        timeout: 30,
        pollInterval: 1,
        includeHiddenInWait: false,
        pickMatch: (matches) => matches[matches.length - 1],
      }),
    );
    expect(result).toBe(match);
    expect(queries).toBeGreaterThan(1);
  });
});
describe("attached and count assertion laws", () => {
  test("reactive attached waits pass exact kind, negation, and minimum timeout", async () => {
    const harness = reactiveHarness(() => ({ matched: true }));
    const driver = makeDriver({ domChannel: harness.domChannel });
    await runEffectPromise(attachedWith(driver, true));
    expect(harness.calls).toEqual([
      { selector: itemSelector, options: { kind: "attached", negate: true, timeoutMs: 50 } },
    ]);
  });
  test("attached fallback checks native presence and reports exact attached state", async () => {
    const target = element({ id: "item" });
    const root = element({ children: [target] });
    const presentDriver = makeDriver({ dumpHierarchy: Effect.succeed(JSON.stringify(root)) });
    await runEffectPromise(attachedWith(presentDriver));
    const negated = await flipRun(attachedWith(presentDriver, true));
    expect(negated.message).toBe(
      'Expected element NOT to be attached after 0ms — selector: testID: "item"',
    );
    expect(negated).toMatchObject({ expected: "detached", actual: "attached" });
    const missing = await flipRun(attachedWith(makeDriver()));
    expect(missing.message).toBe(
      'Expected element to be attached after 0ms — selector: testID: "item"',
    );
    expect(missing).toMatchObject({ expected: "attached", actual: "detached" });
  });
  test("attached fallback honors relative anchors instead of matching only the base selector", async () => {
    const target = element({ id: "item" });
    const root = element({ children: [target] });
    const driver = makeDriver({ dumpHierarchy: Effect.succeed(JSON.stringify(root)) });
    const missingAnchor: ExtendedSelector = {
      selector: itemSelector,
      below: { testID: "missing-anchor" },
    };
    await runEffectPromise(attachedWith(driver, true, missingAnchor));
  });
  test("reactive count waits pass count, visibility, negation, and minimum timeout", async () => {
    const harness = reactiveHarness(() => ({ matched: true }));
    const driver = makeDriver({ domChannel: harness.domChannel });
    await runEffectPromise(assertCountWith(driver, 2, true, true));
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]).toMatchObject({
      selector: itemSelector,
      options: {
        kind: "count",
        expectedCount: 2,
        visibleOnly: true,
        negate: true,
        timeoutMs: 50,
      },
    });
  });
  test("count fallback applies visibility filtering and exact mismatch details", async () => {
    const root = element({
      children: [element({ id: "item", visible: true }), element({ id: "item", visible: false })],
    });
    const driver = makeDriver({ dumpHierarchy: Effect.succeed(JSON.stringify(root)) });
    await runEffectPromise(assertCountWith(driver, 2));
    await runEffectPromise(assertCountWith(driver, 1, false, true));
    const error = await flipRun(assertCountWith(driver, 2, false, true));
    expect(error.message).toBe('Expected count 2 but got 1 after 0ms — selector: testID: "item"');
    expect(error).toMatchObject({ expected: "2", actual: "1" });
    const negated = await flipRun(assertCountWith(driver, 1, true, true));
    expect(negated.message).toBe('Expected count NOT to be 1 after 0ms — selector: testID: "item"');
    expect(negated).toMatchObject({ expected: "not 1", actual: "1" });
  });
  test("count fallback honors relative anchors instead of counting only base matches", async () => {
    const root = element({ children: [element({ id: "item" })] });
    const driver = makeDriver({ dumpHierarchy: Effect.succeed(JSON.stringify(root)) });
    const missingAnchor: ExtendedSelector = {
      selector: itemSelector,
      below: { testID: "missing-anchor" },
    };
    await runEffectPromise(assertCountWith(driver, 0, false, false, missingAnchor));
  });
  test("countElements invalidates a cached hierarchy before every independent count", async () => {
    const emptyRoot = element();
    const readyRoot = element({ children: [element({ id: "item" })] });
    const driver = dynamicHierarchyDriver(emptyRoot, readyRoot);
    const cache = createHierarchyCache({ hierarchyCacheTtl: 10_000 });
    const countOnce = () =>
      countElementsEffect({
        driver,
        parse,
        cache,
        configPlatform: "web",
        selector: itemSelector,
        effectiveSelector: itemSelector,
      });
    expect(await runEffectPromise(countOnce())).toBe(0);
    expect(await runEffectPromise(countOnce())).toBe(1);
  });
  test("fallback assertion polls invalidate the hierarchy cache between attempts", async () => {
    const emptyRoot = element();
    const readyRoot = element({ children: [element({ id: "item", text: "Ready" })] });
    const options = { timeout: 50, pollInterval: 1 };

    const pollDriver = dynamicHierarchyDriver(emptyRoot, readyRoot);
    await runEffectPromise(
      pollUntilMatchEffect({
        ...assertionBase(pollDriver, createHierarchyCache({ hierarchyCacheTtl: 10_000 })),
        selector: itemSelector,
        opts: options,
        check: (el) => ({ matched: el.text === "Ready", actual: el.text }),
        formatError: (actual, timeout) => ({
          message: `mismatch ${actual ?? "none"} after ${timeout}ms`,
          expected: "Ready",
        }),
      }),
    );

    const attachedDriver = dynamicHierarchyDriver(emptyRoot, readyRoot);
    await runEffectPromise(
      assertAttachedEffect({
        ...assertionBase(attachedDriver, createHierarchyCache({ hierarchyCacheTtl: 10_000 })),
        selector: itemSelector,
        opts: options,
      }),
    );

    const countDriver = dynamicHierarchyDriver(emptyRoot, readyRoot);
    await runEffectPromise(
      assertCountEffect({
        ...assertionBase(countDriver, createHierarchyCache({ hierarchyCacheTtl: 10_000 })),
        selector: itemSelector,
        expectedCount: 1,
        opts: options,
      }),
    );
  });
  test("expected counts are nonnegative safe integers before any transport work", async () => {
    for (const expectedCount of [-1, 1.5, Number.NaN, Infinity, -Infinity, 2 ** 53]) {
      const error = await flipRun(assertCountWith(makeDriver(), expectedCount));
      const driverError = uncheckedCast<DriverError>(error);
      expect(error).toBeInstanceOf(DriverError);
      expect(driverError.message).toBe(
        "assertCount() needs a nonnegative safe integer expected count",
      );
      expect(driverError.command).toBe("assertCount");
    }
    await runEffectPromise(assertCountWith(makeDriver(), 0));
  });
  test("visibility filtering is asymmetric and keeps undefined native visibility", async () => {
    const root = element({
      children: [
        element({ id: "item", visible: true }),
        element({ id: "item", visible: true }),
        element({ id: "item", visible: false }),
        element({ id: "item", visible: undefined }),
      ],
    });
    const driver = makeDriver({ dumpHierarchy: Effect.succeed(JSON.stringify(root)) });
    expect(await runEffectPromise(countWith(driver))).toBe(4);
    expect(await runEffectPromise(countWith(driver, { visible: true }))).toBe(3);
    await runEffectPromise(assertCountWith(driver, 3, false, true));
  });
  test("count fallback uses connected DOM query results before the native hierarchy", async () => {
    const domChannel = makeDomChannel({
      query: () => Promise.resolve([domMatch({ visible: true }), domMatch({ visible: false })]),
    });
    const driver = makeDriver({ domChannel });
    await runEffectPromise(assertCountWith(driver, 2));
    await runEffectPromise(assertCountWith(driver, 1, false, true));
  });
});

describe("assertion timing validation laws", () => {
  function effectsWith(opts: { timeout: number; pollInterval: number }) {
    const driver = makeDriver();
    const base = assertionBase(driver);
    return [
      pollUntilMatchEffect({
        ...base,
        selector: itemSelector,
        opts,
        check: () => ({ matched: false }),
        formatError: (actual, timeout) => ({
          message: `mismatch ${actual ?? "none"} after ${timeout}ms`,
          expected: "ready",
        }),
      }),
      assertAttachedEffect({ ...base, selector: itemSelector, opts }),
      assertCountEffect({ ...base, selector: itemSelector, expectedCount: 1, opts }),
      waitForTitleEffect({
        driver,
        defaults: undefined,
        configPlatform: "web",
        expected: "ready",
        opts,
      }),
      waitForUrlEffect({
        driver,
        defaults: undefined,
        configPlatform: "web",
        expected: "https://example.test/",
        opts,
      }),
    ] as const;
  }

  test("negative and non-finite timeouts fail before polling", async () => {
    for (const timeout of [-1, Number.NaN, Infinity, -Infinity]) {
      for (const effect of effectsWith({ timeout, pollInterval: 1 })) {
        await expectAssertionTimingError(effect);
      }
    }
  });

  test("zero, negative, and non-finite poll intervals fail before polling", async () => {
    for (const pollInterval of [0, -1, Number.NaN, Infinity, -Infinity]) {
      for (const effect of effectsWith({ timeout: 10, pollInterval })) {
        await expectAssertionTimingError(effect);
      }
    }
  });
});
describe("reactive title and URL assertion laws", () => {
  test("reactive title waits serialize regexps exactly with negation", async () => {
    const harness = reactiveHarness(() => ({ matched: true }));
    const driver = makeDriver({ domChannel: harness.domChannel });
    await runEffectPromise(titleWait(driver, /^Home$/gi, true));
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]).toMatchObject({
      selector: "",
      options: {
        kind: "title",
        patternSource: "^Home$",
        patternFlags: "gi",
        negate: true,
        timeoutMs: 50,
      },
    });
  });
  test("reactive title actual values replace the document title in mismatch errors", async () => {
    const harness = reactiveHarness(() => ({ matched: false, actual: "Reactive title" }));
    const driver = makeDriver({
      domChannel: harness.domChannel,
      evaluate: () => Effect.succeed("Document title"),
    });
    const error = await flipRun(titleWait(driver, "Other"));
    expect(error.message).toBe('Expected title "Other" but got "Reactive title" after 0ms');
    expect(error).toMatchObject({ actual: "Reactive title", selector: "title" });
  });
  test("committed navigation URLs satisfy non-negated waits before reading the current URL", async () => {
    const target = "https://app.test/target";
    const preMark = makeDriver({
      getNavigationUrls: () => [target],
      getUrl: () => Effect.succeed("https://app.test/other"),
    });
    await runEffectPromise(urlWait(preMark, target));
    let navigationCalls = 0;
    const postMark = makeDriver({
      getNavigationUrls: () => {
        navigationCalls += 1;
        return navigationCalls === 1 ? [] : [target];
      },
      getUrl: () => Effect.succeed("https://app.test/other"),
    });
    await runEffectPromise(urlWait(postMark, target));
  });
  test("reactive URL waits serialize regexps and use a bounded in-page timeout", async () => {
    const harness = reactiveHarness(() => ({ matched: true }));
    const driver = makeDriver({
      domChannel: harness.domChannel,
      getUrl: () => Effect.succeed("https://app.test/target"),
    });
    await runEffectPromise(urlWaitWith(driver, /target/g, 20, true));
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]?.selector).toBe("");
    expect(harness.calls[0]?.options).toMatchObject({
      kind: "url",
      patternSource: "target",
      patternFlags: "g",
      negate: true,
    });
    expect(harness.calls[0]?.options["timeoutMs"]).toBeGreaterThan(0);
    expect(harness.calls[0]?.options["timeoutMs"]).toBeLessThanOrEqual(50);
  });
  test("reactive URL actual values replace the last polled URL in timeout errors", async () => {
    const harness = reactiveHarness(() => ({
      matched: false,
      actual: "https://app.test/reactive",
    }));
    const driver = makeDriver({
      domChannel: harness.domChannel,
      getUrl: () => Effect.succeed(""),
    });
    const error = await flipRun(urlWaitWith(driver, "missing", 10));
    expect(error.message).toBe(
      'Expected URL "missing" but got "https://app.test/reactive" after 10ms',
    );
    expect(error).toMatchObject({ actual: "https://app.test/reactive", selector: "url" });
  });
  test("predicate URL expectations never enter the reactive string/regexp channel", async () => {
    const harness = reactiveHarness(() => ({ matched: true }));
    const driver = makeDriver({
      domChannel: harness.domChannel,
      getUrl: () => Effect.succeed("https://app.test/other"),
    });
    const error = await flipRun(urlWaitWith(driver, () => false, 10));
    expect(harness.calls).toEqual([]);
    expect(error.message).toBe(
      'Expected URL matching the predicate but got "https://app.test/other" after 10ms',
    );
    expect(error).toMatchObject({ expected: "matching the predicate" });
  });
  test("URL polling falls back to evaluating window.location when getUrl is unavailable", async () => {
    const driver = makeDriver({
      getUrl: undefined,
      evaluate: () => Effect.succeed("https://app.test/from-location"),
    });
    await runEffectPromise(urlWait(driver, "from-location"));
  });
});
