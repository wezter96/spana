import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { PNG } from "pngjs";
import { assertFocusRing, measureFocusRing } from "./focus-ring.js";

const WIDTH = 6;
const HEIGHT = 6;
const OPTIONS = { bounds: { x: 2, y: 2, width: 3, height: 3 }, width: 1, minCoverage: 0.9 };

const EDGE_PIXELS: Record<
  "top" | "right" | "bottom" | "left",
  readonly (readonly [number, number])[]
> = {
  top: [2, 3, 4].map((x) => [x, 1] as const),
  right: [2, 3, 4].map((y) => [5, y] as const),
  bottom: [2, 3, 4].map((x) => [x, 5] as const),
  left: [2, 3, 4].map((y) => [1, y] as const),
};

function image(
  changed: readonly (readonly [number, number])[] = [],
  delta = 24,
  width = WIDTH,
  height = HEIGHT,
): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 100;
    png.data[i + 1] = 100;
    png.data[i + 2] = 100;
    png.data[i + 3] = 255;
  }
  for (const [x, y] of changed) {
    const index = (y * width + x) * 4;
    png.data[index] = 100 + delta;
  }
  return PNG.sync.write(png);
}

function ringPixels(
  edges: readonly (keyof typeof EDGE_PIXELS)[],
): readonly (readonly [number, number])[] {
  return edges.flatMap((edge) => EDGE_PIXELS[edge]);
}

const ALL_EDGES = ["top", "right", "bottom", "left"] as const;

describe("measureFocusRing laws", () => {
  test("a pixel difference of exactly the threshold counts on every edge", () => {
    const before = image();
    const after = image(ringPixels(ALL_EDGES), 24);
    expect(measureFocusRing(before, after, OPTIONS)).toEqual({
      edges: { top: 1, right: 1, bottom: 1, left: 1 },
      failed: [],
      pass: true,
    });
    expect(() => assertFocusRing(before, after, OPTIONS)).not.toThrow();
  });

  test("differences below the threshold count on no edge", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 23 }), (delta) => {
        const result = measureFocusRing(image(), image(ringPixels(ALL_EDGES), delta), OPTIONS);
        expect(result.edges).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
        expect(result.failed).toEqual(["top", "right", "bottom", "left"]);
        expect(result.pass).toBe(false);
      }),
    );
  });

  test("at-threshold differences pass for every positive threshold delta", () => {
    fc.assert(
      fc.property(fc.integer({ min: 24, max: 100 }), (delta) => {
        expect(measureFocusRing(image(), image(ringPixels(ALL_EDGES), delta), OPTIONS).pass).toBe(
          true,
        );
      }),
    );
  });

  test("edge coverage is measured independently", () => {
    const result = measureFocusRing(image(), image(EDGE_PIXELS.top, 50), OPTIONS);
    expect(result.edges).toEqual({ top: 1, right: 0, bottom: 0, left: 0 });
    expect(result.failed).toEqual(["right", "bottom", "left"]);
    expect(result.pass).toBe(false);
  });

  test("changes inside the bordered element are not ring coverage", () => {
    const result = measureFocusRing(image(), image([[3, 3]], 100), OPTIONS);
    expect(result.edges).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(result.pass).toBe(false);
  });

  test("measures vertical edges with vertical indexing on non-square images", () => {
    const options = { bounds: { x: 2, y: 1, width: 3, height: 2 }, width: 1, minCoverage: 0.9 };
    const rightPixels = [
      [5, 1],
      [5, 2],
    ] as const;
    const result = measureFocusRing(image([], 24, 8, 6), image(rightPixels, 24, 8, 6), options);
    expect(result.edges.right).toBe(1);
    expect(result.edges.top).toBe(0);

    const leftPixels = [
      [1, 1],
      [1, 2],
    ] as const;
    const leftResult = measureFocusRing(image([], 24, 8, 6), image(leftPixels, 24, 8, 6), options);
    expect(leftResult.edges.left).toBe(1);
    expect(leftResult.edges.bottom).toBe(0);
  });

  test("measures bottom edges horizontally", () => {
    const bottomOnly = measureFocusRing(image(), image(EDGE_PIXELS.bottom, 50), OPTIONS);
    expect(bottomOnly.edges.bottom).toBe(1);
    expect(bottomOnly.edges.top).toBe(0);
    expect(bottomOnly.edges.right).toBe(0);
  });

  test("ignores noise immediately outside half-open scan windows", () => {
    const outsideScanWindows = [
      [1, 1],
      [5, 1],
      [2, 2],
    ] as const;
    const result = measureFocusRing(image(), image(outsideScanWindows, 100), OPTIONS);
    expect(result.edges).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });

  test("coverage exactly equal to the minimum passes", () => {
    const onePixelPerEdge = [
      [2, 1],
      [5, 2],
      [2, 5],
      [1, 2],
    ] as const;
    const result = measureFocusRing(image(), image(onePixelPerEdge, 50), {
      ...OPTIONS,
      minCoverage: 1 / 3,
    });
    expect(result.edges).toEqual({ top: 1 / 3, right: 1 / 3, bottom: 1 / 3, left: 1 / 3 });
    expect(result.failed).toEqual([]);
    expect(result.pass).toBe(true);
  });

  test("assertFocusRing names every failed edge", () => {
    expect(() => assertFocusRing(image(), image(EDGE_PIXELS.top, 50), OPTIONS)).toThrow(
      "Insufficient keyboard focus coverage on right, bottom, left",
    );
  });

  test("offset expands the measured ring outside the border box", () => {
    const options = { bounds: { x: 3, y: 3, width: 2, height: 2 }, offset: 1, width: 1 };
    const expandedRing = [
      [2, 1],
      [3, 1],
      [4, 1],
      [5, 1],
      [6, 2],
      [6, 3],
      [6, 4],
      [6, 5],
      [2, 6],
      [3, 6],
      [4, 6],
      [5, 6],
      [1, 2],
      [1, 3],
      [1, 4],
      [1, 5],
    ] as const;
    const result = measureFocusRing(image([], 24, 8, 8), image(expandedRing, 24, 8, 8), options);
    expect(result.edges).toEqual({ top: 1, right: 1, bottom: 1, left: 1 });
    expect(result.pass).toBe(true);
  });

  test("scale maps css geometry into screenshot pixels", () => {
    const options = {
      bounds: { x: 1, y: 1, width: 2, height: 2 },
      scale: 2,
      width: 1,
      minCoverage: 0.9,
    };
    const scaledRing = [
      [2, 0],
      [3, 0],
      [4, 0],
      [5, 0],
      [6, 2],
      [6, 3],
      [6, 4],
      [6, 5],
      [2, 6],
      [3, 6],
      [4, 6],
      [5, 6],
      [0, 2],
      [0, 3],
      [0, 4],
      [0, 5],
    ] as const;
    const result = measureFocusRing(image([], 24, 7, 7), image(scaledRing, 24, 7, 7), options);
    expect(result.edges).toEqual({ top: 1, right: 1, bottom: 1, left: 1 });
    expect(result.pass).toBe(true);
  });

  test("rejects boundary-invalid timing geometry without rejecting valid limits", () => {
    const before = image();
    const valid = { ...OPTIONS, minCoverage: 1 };
    expect(measureFocusRing(before, image(ringPixels(ALL_EDGES), 24), valid).pass).toBe(true);
    const invalid = [
      { ...OPTIONS, scale: 0 },
      { ...OPTIONS, scale: -1 },
      { ...OPTIONS, bounds: { ...OPTIONS.bounds, height: -1 } },
    ];
    for (const options of invalid) {
      expect(() => measureFocusRing(before, image(), options)).toThrow(
        "Invalid focus ring geometry or coverage",
      );
    }
    for (const options of [
      { ...OPTIONS, bounds: { ...OPTIONS.bounds, x: Number.MAX_SAFE_INTEGER } },
      { ...OPTIONS, width: 0.1, scale: 0.1 },
      { ...OPTIONS, bounds: { ...OPTIONS.bounds, width: 0.1 } },
      { ...OPTIONS, bounds: { ...OPTIONS.bounds, height: 0.1 } },
    ]) {
      expect(() => measureFocusRing(before, image(), options)).toThrow(
        "Empty or invalid focus ring",
      );
    }
  });

  test("rejects mismatched image dimensions", () => {
    const wider = new PNG({ width: WIDTH + 1, height: HEIGHT });
    const taller = new PNG({ width: WIDTH, height: HEIGHT + 1 });
    expect(() => measureFocusRing(image(), PNG.sync.write(wider), OPTIONS)).toThrow(
      "equal dimensions",
    );
    expect(() => measureFocusRing(image(), PNG.sync.write(taller), OPTIONS)).toThrow(
      "equal dimensions",
    );
  });

  test("rejects non-finite or empty geometry", () => {
    const invalid = [
      { ...OPTIONS, bounds: { ...OPTIONS.bounds, x: Number.NaN } },
      { ...OPTIONS, bounds: { ...OPTIONS.bounds, width: 0 } },
      { ...OPTIONS, bounds: { ...OPTIONS.bounds, height: 0 } },
      { ...OPTIONS, width: 0 },
      { ...OPTIONS, minCoverage: 0 },
      { ...OPTIONS, minCoverage: 1.1 },
    ];
    for (const options of invalid) {
      expect(() => measureFocusRing(image(), image(), options)).toThrow("Invalid focus ring");
    }
  });
});
