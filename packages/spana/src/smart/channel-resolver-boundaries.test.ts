import { describe, expect, test } from "bun:test";
import type { DomElementMatch } from "../channels/dom-channel.js";
import { domRectToScreenBounds, isOffscreenInViewport } from "./channel-resolver.js";

function match(overrides: Partial<DomElementMatch> = {}): DomElementMatch {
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

describe("domRectToScreenBounds scale resolution boundaries", () => {
  test("frame width over viewport width derives the scale", () => {
    const out = domRectToScreenBounds(match(), { x: 5, y: 7, width: 800, height: 600 });
    expect(out).toEqual({ x: 25, y: 47, width: 60, height: 80 });
  });

  test("scale override wins even when a frame is present", () => {
    const out = domRectToScreenBounds(
      match(),
      { x: 0, y: 0, width: 800, height: 600 },
      { scaleOverride: 1 },
    );
    expect(out).toEqual({ x: 10, y: 20, width: 30, height: 40 });
  });

  test("an explicit zero scale override is honored, producing zero sizes", () => {
    const out = domRectToScreenBounds(match(), undefined, { scaleOverride: 0 });
    expect(out).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  test("without a frame android falls back to device pixel ratio", () => {
    const out = domRectToScreenBounds(match(), undefined, { platform: "android" });
    expect(out).toEqual({ x: 20, y: 40, width: 60, height: 80 });
  });

  test("non-android without a frame is identity scale", () => {
    const out = domRectToScreenBounds(match(), undefined, { platform: "ios" });
    expect(out).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    expect(domRectToScreenBounds(match(), undefined, {})).toEqual({
      x: 10,
      y: 20,
      width: 30,
      height: 40,
    });
  });

  test("corrupt device pixel ratios fall back to scale one on android", () => {
    for (const dpr of [Number.NaN, Infinity, -1, 0]) {
      const out = domRectToScreenBounds(match({ devicePixelRatio: dpr }), undefined, {
        platform: "android",
      });
      expect(out).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    }
  });

  test("zero-width frames and viewports do not derive a scale", () => {
    const zeroFrame = domRectToScreenBounds(match(), { x: 0, y: 0, width: 0, height: 100 });
    expect(zeroFrame).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    const zeroViewport = domRectToScreenBounds(match({ viewportWidth: 0 }), {
      x: 0,
      y: 0,
      width: 800,
      height: 600,
    });
    expect(zeroViewport).toEqual({ x: 10, y: 20, width: 30, height: 40 });
  });

  test("scroll subtraction only applies when requested", () => {
    const scrolled = match({ scrollX: 4, scrollY: 6 });
    const plain = domRectToScreenBounds(scrolled, undefined, {});
    expect(plain).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    const subtracted = domRectToScreenBounds(scrolled, undefined, { subtractScrollOffset: true });
    expect(subtracted).toEqual({ x: 6, y: 14, width: 30, height: 40 });
  });

  test("frame offsets add after scaling and results round", () => {
    const out = domRectToScreenBounds(
      match({ rect: { x: 0.4, y: 0.6, width: 1.2, height: 1.8 } }),
      { x: 100, y: 200, width: 400, height: 300 },
    );
    expect(out).toEqual({ x: 100, y: 201, width: 1, height: 2 });
  });

  test("negative rect coordinates map through unchanged in sign", () => {
    const out = domRectToScreenBounds(
      match({ rect: { x: -10, y: -20, width: 5, height: 5 } }),
      undefined,
      {},
    );
    expect(out.x).toBe(-10);
    expect(out.y).toBe(-20);
  });
});

describe("isOffscreenInViewport exact edge boundaries", () => {
  test("zero or negative viewports never report offscreen", () => {
    expect(isOffscreenInViewport(match({ viewportWidth: 0, viewportHeight: 0 }))).toBe(false);
    expect(isOffscreenInViewport(match({ viewportWidth: -5, viewportHeight: -5 }))).toBe(false);
  });

  test("the center exactly on the viewport edge is not offscreen", () => {
    expect(isOffscreenInViewport(match({ rect: { x: 380, y: 20, width: 40, height: 40 } }))).toBe(
      false,
    );
    expect(isOffscreenInViewport(match({ rect: { x: 10, y: 280, width: 40, height: 40 } }))).toBe(
      false,
    );
  });

  test("a center one pixel beyond the viewport is offscreen", () => {
    expect(isOffscreenInViewport(match({ rect: { x: 382, y: 20, width: 40, height: 40 } }))).toBe(
      true,
    );
    expect(isOffscreenInViewport(match({ rect: { x: 10, y: 282, width: 40, height: 40 } }))).toBe(
      true,
    );
  });

  test("negative centers are offscreen even when partly visible", () => {
    expect(isOffscreenInViewport(match({ rect: { x: -30, y: 20, width: 40, height: 40 } }))).toBe(
      true,
    );
    expect(isOffscreenInViewport(match({ rect: { x: 10, y: -30, width: 40, height: 40 } }))).toBe(
      true,
    );
    expect(isOffscreenInViewport(match({ rect: { x: -10, y: 20, width: 40, height: 40 } }))).toBe(
      false,
    );
  });

  test("zero-size elements use their position as the center", () => {
    expect(isOffscreenInViewport(match({ rect: { x: 500, y: 20, width: 0, height: 0 } }))).toBe(
      true,
    );
    expect(isOffscreenInViewport(match({ rect: { x: 100, y: 100, width: 0, height: 0 } }))).toBe(
      false,
    );
  });
});
