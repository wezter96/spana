import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { DomElementMatch } from "../channels/dom-channel.js";
import type { Element } from "../schemas/element.js";
import {
  domRectToScreenBounds,
  findWebViewFrame,
  isNonRetryableDomError,
} from "./channel-resolver.js";

function createMatch(overrides: Partial<DomElementMatch> = {}): DomElementMatch {
  return {
    rect: { x: 10, y: 20, width: 30, height: 40 },
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 2,
    viewportWidth: 400,
    viewportHeight: 300,
    visible: true,
    enabled: true,
    clickable: true,
    ...overrides,
  };
}

function webViewElement(x: number, y: number, width: number, height: number): Element {
  return {
    bounds: { x, y, width, height },
    children: [],
    visible: true,
    elementType: "android.webkit.WebView",
  };
}

describe("channel resolver error classification laws", () => {
  test("classifies only explicit fatal DOM channel failures as non-retryable", () => {
    const fatal = [
      new Error("Invalid CSS selector: ##"),
      new Error("Unsupported selector engine"),
      new Error("Page crashed: renderer gone"),
      new Error("CDP error: Target crashed"),
      new Error("Browser connection lost: websocket closed"),
    ];
    for (const error of fatal) expect(isNonRetryableDomError(error)).toBe(true);
    for (const message of [
      "invalid css selector casing is not the contract",
      "before Page crashed: prefix",
      "Target crashed without CDP prefix",
      "Browser connection lost without colon",
      "temporary network failure",
      "",
    ]) {
      expect(isNonRetryableDomError(new Error(message))).toBe(false);
    }
    expect(isNonRetryableDomError("Invalid CSS selector: ##")).toBe(true);
    expect(isNonRetryableDomError({ message: "Invalid CSS selector: ##" })).toBe(false);
    expect(isNonRetryableDomError(undefined)).toBe(false);
  });
});

describe("WebView frame laws", () => {
  test("ignores corrupt or invisible WebView geometry", () => {
    const valid = webViewElement(0, 10, 300, 200);
    for (const corrupt of [
      webViewElement(0, 0, Number.NaN, 100),
      webViewElement(0, 0, Infinity, 100),
      webViewElement(0, 0, 100, -Infinity),
      { ...webViewElement(0, 0, 500, 500), visible: false },
      webViewElement(0, 0, 0, 100),
      webViewElement(0, 0, 100, 0),
    ]) {
      const root: Element = {
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        children: [corrupt, valid],
      };
      expect(findWebViewFrame(root)).toEqual(valid.bounds);
    }
  });

  test("equal-area ties resolve in document order", () => {
    const a = webViewElement(0, 0, 2, 6);
    const b = webViewElement(0, 0, 3, 4);
    const rootAB: Element = { bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [a, b] };
    const rootBA: Element = { bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [b, a] };
    expect(findWebViewFrame(rootAB)).toEqual(a.bounds);
    expect(findWebViewFrame(rootBA)).toEqual(b.bounds);
  });

  test("selects the largest positive finite WebView independent of sibling order", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.boolean(),
        (aw, ah, bw, bh, flip) => {
          fc.pre(aw * ah !== bw * bh);
          const a = webViewElement(0, 0, aw, ah);
          const b = webViewElement(0, 0, bw, bh);
          const root: Element = {
            bounds: { x: 0, y: 0, width: 1, height: 1 },
            children: flip ? [a, b] : [b, a],
          };
          const expected = aw * ah > bw * bh ? a.bounds : b.bounds;
          expect(findWebViewFrame(root)).toEqual(expected);
        },
      ),
    );
  });

  test("keeps document order between equal-area WebViews", () => {
    const first = webViewElement(0, 0, 7, 4);
    const second = webViewElement(0, 0, 4, 7);
    const root: Element = {
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      children: [first, second],
    };
    expect(findWebViewFrame(root)).toEqual(first.bounds);
  });
});

describe("coordinate conversion laws", () => {
  test("honors scale overrides, Android DPR fallback, and scroll subtraction exactly", () => {
    const match = createMatch({
      rect: { x: 10.4, y: 20.5, width: 30.4, height: 40.5 },
      scrollX: 3.2,
      scrollY: 4.8,
      devicePixelRatio: 2.5,
      viewportWidth: 0,
    });
    expect(domRectToScreenBounds(match, undefined, { scaleOverride: 2 })).toEqual({
      x: 21,
      y: 41,
      width: 61,
      height: 81,
    });
    expect(domRectToScreenBounds(match, undefined, { platform: "android" })).toEqual({
      x: 26,
      y: 51,
      width: 76,
      height: 101,
    });
    expect(
      domRectToScreenBounds(match, undefined, {
        scaleOverride: 2,
        subtractScrollOffset: true,
      }),
    ).toEqual({ x: 14, y: 31, width: 61, height: 81 });
  });

  test("finite inputs and explicit finite scale always produce finite integer bounds", () => {
    fc.assert(
      fc.property(
        fc.double({ min: -10_000, max: 10_000, noNaN: true }),
        fc.double({ min: -10_000, max: 10_000, noNaN: true }),
        fc.double({ min: 0, max: 10_000, noNaN: true }),
        fc.double({ min: 0, max: 10_000, noNaN: true }),
        fc.double({ min: 0.01, max: 10, noNaN: true }),
        (x, y, width, height, scale) => {
          const bounds = domRectToScreenBounds(
            createMatch({ rect: { x, y, width, height } }),
            { x: 2, y: 3, width: 100, height: 100 },
            { scaleOverride: scale },
          );
          expect(Number.isInteger(bounds.x)).toBe(true);
          expect(Number.isInteger(bounds.y)).toBe(true);
          expect(Number.isInteger(bounds.width)).toBe(true);
          expect(Number.isInteger(bounds.height)).toBe(true);
          expect(bounds.width).toBe(Math.round(width * scale));
          expect(bounds.height).toBe(Math.round(height * scale));
        },
      ),
    );
  });
});
