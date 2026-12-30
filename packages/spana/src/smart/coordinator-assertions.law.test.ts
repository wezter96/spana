import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { Effect, Result } from "effect";
import type { DomChannel, DomElementMatch } from "../channels/dom-channel.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { Element } from "../schemas/element.js";
import type { ExtendedSelector } from "../schemas/selector.js";
import {
  countElementsEffect,
  formatAttributeMismatchError,
  hasFrameSelector,
  isCheckedElement,
  isDomSelector,
  isRelativeSelectorLike,
  isWebPlatform,
  pickLastPreferVisible,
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
