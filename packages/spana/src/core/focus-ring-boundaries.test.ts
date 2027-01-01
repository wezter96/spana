import { describe, expect, test } from "bun:test";
import { measureFocusRing, assertFocusRing, type FocusRingOptions } from "./focus-ring.js";
import { pngjs } from "./png.js";

function encodeSolid(
  width: number,
  height: number,
  rgba: [number, number, number, number],
): Buffer {
  const PNG = pngjs().PNG;
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height * 4; i += 4) {
    png.data[i] = rgba[0];
    png.data[i + 1] = rgba[1];
    png.data[i + 2] = rgba[2];
    png.data[i + 3] = rgba[3];
  }
  return pngjs().PNG.sync.write(png);
}

function decode(bytes: Buffer): InstanceType<ReturnType<typeof pngjs>["PNG"]> {
  return pngjs().PNG.sync.read(bytes);
}

function encodeWithBlackRing(): Buffer {
  // 40x40 white image; blacken a full ring around the 10,10..20,20 box with offset 0, width 2.
  const png = decode(encodeSolid(40, 40, [255, 255, 255, 255]));
  const set = (x: number, y: number) => {
    const index = 4 * (y * 40 + x);
    png.data[index] = 0;
    png.data[index + 1] = 0;
    png.data[index + 2] = 0;
    png.data[index + 3] = 255;
  };
  for (let x = 10; x < 20; x++) for (let y = 8; y < 10; y++) set(x, y); // top
  for (let x = 10; x < 20; x++) for (let y = 20; y < 22; y++) set(x, y); // bottom
  for (let x = 8; x < 10; x++) for (let y = 10; y < 20; y++) set(x, y); // left
  for (let x = 20; x < 22; x++) for (let y = 10; y < 20; y++) set(x, y); // right
  return pngjs().PNG.sync.write(png);
}

function options(overrides: Partial<FocusRingOptions> = {}): FocusRingOptions {
  return { bounds: { x: 10, y: 10, width: 10, height: 10 }, ...overrides };
}

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

const WHITE = encodeSolid(40, 40, [255, 255, 255, 255]);

describe("measureFocusRing validation boundaries", () => {
  test("non-finite geometry rejected", () => {
    for (const bad of [
      { bounds: { x: Number.NaN, y: 10, width: 10, height: 10 } },
      { bounds: { x: 10, y: 10, width: Number.POSITIVE_INFINITY, height: 10 } },
    ]) {
      expect(failure(() => measureFocusRing(WHITE, WHITE, uncheckedOptions(bad)))).toBe(
        "Invalid focus ring geometry or coverage",
      );
    }
  });

  test("zero or negative width/height/scale/stroke rejected", () => {
    expect(failure(() => measureFocusRing(WHITE, WHITE, options({ width: 0, scale: 0 })))).toBe(
      "Invalid focus ring geometry or coverage",
    );
    expect(failure(() => measureFocusRing(WHITE, WHITE, options({ width: -1 })))).toBe(
      "Invalid focus ring geometry or coverage",
    );
    expect(
      failure(() =>
        measureFocusRing(WHITE, WHITE, { bounds: { x: 10, y: 10, width: 0, height: 10 } }),
      ),
    ).toBe("Invalid focus ring geometry or coverage");
  });

  test("minCoverage above 1 or at/below 0 rejected; boundaries accepted", () => {
    expect(failure(() => measureFocusRing(WHITE, WHITE, options({ minCoverage: 1.01 })))).toBe(
      "Invalid focus ring geometry or coverage",
    );
    expect(failure(() => measureFocusRing(WHITE, WHITE, options({ minCoverage: 0 })))).toBe(
      "Invalid focus ring geometry or coverage",
    );
    measureFocusRing(WHITE, WHITE, options({ minCoverage: 1 }));
    measureFocusRing(WHITE, WHITE, options({ minCoverage: 0.01 }));
  });

  test("dimension mismatch between screenshots rejected", () => {
    const other = encodeSolid(20, 20, [255, 255, 255, 255]);
    expect(failure(() => measureFocusRing(WHITE, other, options()))).toBe(
      "Focus screenshots must have equal dimensions",
    );
  });

  test("degenerate ring geometry after scaling rejected", () => {
    expect(
      failure(() => measureFocusRing(WHITE, WHITE, options({ scale: 0.0001, width: 0.0001 }))),
    ).toBe("Empty or invalid focus ring");
  });
});

function uncheckedOptions(input: { bounds: FocusRingOptions["bounds"] }): FocusRingOptions {
  return { ...input };
}

describe("measureFocusRing coverage boundaries", () => {
  test("identical images have zero coverage and fail every edge", () => {
    const result = measureFocusRing(WHITE, WHITE, options());
    expect(result.pass).toBe(false);
    expect(result.failed.toSorted((a, b) => (a < b ? -1 : 1))).toEqual([
      "bottom",
      "left",
      "right",
      "top",
    ]);
    expect(result.edges.top).toBe(0);
  });

  test("a fully painted ring passes", () => {
    const result = measureFocusRing(WHITE, encodeWithBlackRing(), options());
    expect(result.failed).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result.edges.top).toBe(1);
    expect(result.edges.bottom).toBe(1);
    expect(result.edges.left).toBe(1);
    expect(result.edges.right).toBe(1);
  });

  test("pixel differences below the 24 threshold do not count", () => {
    const png = decode(WHITE);
    // Paint the whole ring with a delta of exactly 23 per channel: below threshold.
    for (let x = 10; x < 20; x++) {
      for (let y = 8; y < 10; y++) {
        const index = 4 * (y * 40 + x);
        png.data[index] = 255 - 23;
      }
    }
    const result = measureFocusRing(WHITE, pngjs().PNG.sync.write(png), options());
    expect(result.edges.top).toBe(0);
  });

  test("pixel differences at exactly the 24 threshold count", () => {
    const png = decode(WHITE);
    for (let x = 10; x < 20; x++) {
      for (let y = 8; y < 10; y++) {
        const index = 4 * (y * 40 + x);
        png.data[index] = 255 - 24;
      }
    }
    const result = measureFocusRing(WHITE, pngjs().PNG.sync.write(png), options());
    expect(result.edges.top).toBe(1);
  });
});

describe("assertFocusRing boundaries", () => {
  test("passes silently on full coverage", () => {
    assertFocusRing(WHITE, encodeWithBlackRing(), options());
  });

  test("failure names every failed edge in order", () => {
    const message = failure(() => assertFocusRing(WHITE, WHITE, options()));
    expect(message).toContain("Insufficient keyboard focus coverage on");
    expect(message).toContain("top");
    expect(message).toContain("right");
    expect(message).toContain("bottom");
    expect(message).toContain("left");
  });
});

function paintRegions(
  png: ReturnType<typeof decode>,
  regions: Array<[number, number, number, number]>,
): Buffer {
  for (const [x0, x1, y0, y1] of regions) {
    for (let x = x0; x < x1; x++) {
      for (let y = y0; y < y1; y++) {
        const index = 4 * (y * 40 + x);
        png.data[index] = 0;
        png.data[index + 1] = 0;
        png.data[index + 2] = 0;
        png.data[index + 3] = 255;
      }
    }
  }
  return pngjs().PNG.sync.write(png);
}

describe("measureFocusRing edge isolation and scaling", () => {
  test("painting only the top edge fails exactly the other three", () => {
    const painted = paintRegions(decode(WHITE), [[10, 20, 8, 10]]);
    const result = measureFocusRing(WHITE, painted, options());
    expect(result.edges.top).toBe(1);
    expect(result.edges.bottom).toBe(0);
    expect(result.edges.left).toBe(0);
    expect(result.edges.right).toBe(0);
    expect(result.failed.toSorted((a, b) => (a < b ? -1 : 1))).toEqual(["bottom", "left", "right"]);
  });

  test("painting only the left edge fails exactly the other three", () => {
    const painted = paintRegions(decode(WHITE), [[8, 10, 10, 20]]);
    const result = measureFocusRing(WHITE, painted, options());
    expect(result.edges.left).toBe(1);
    expect(result.edges.top).toBe(0);
    expect(result.failed.toSorted((a, b) => (a < b ? -1 : 1))).toEqual(["bottom", "right", "top"]);
  });

  test("offset pushes the measured ring outward", () => {
    // With offset 1 the ring band sits one pixel further out: top rows become 7-9 for a box at 10..20.
    const painted = paintRegions(decode(WHITE), [
      [9, 21, 7, 9],
      [9, 21, 21, 23],
      [7, 9, 9, 21],
      [21, 23, 9, 21],
    ]);
    const result = measureFocusRing(WHITE, painted, options({ offset: 1 }));
    expect(result.pass).toBe(true);
  });

  test("scale multiplies geometry into device pixels", () => {
    // scale 2 doubles every coordinate: box 10,10..20,20 becomes device 20,20..40,40 — out of a 40px image.
    // Use scale 1.5 with a small box so the scaled ring still fits.
    const small: FocusRingOptions = { bounds: { x: 4, y: 4, width: 4, height: 4 }, scale: 2 };
    // scaled: left=8, top=8, right=16, bottom=16, depth=4 (stroke 2 * 2)
    const painted = paintRegions(decode(WHITE), [
      [8, 16, 4, 8],
      [8, 16, 16, 20],
      [4, 8, 8, 16],
      [16, 20, 8, 16],
    ]);
    const result = measureFocusRing(WHITE, painted, small);
    expect(result.pass).toBe(true);
    expect(result.edges.top).toBe(1);
  });

  test("ring partially outside the image clamps instead of crashing", () => {
    // Box at the image corner: negative outer edges clamp to zero.
    const corner: FocusRingOptions = { bounds: { x: 2, y: 2, width: 4, height: 4 } };
    const painted = paintRegions(decode(WHITE), [
      [2, 6, 0, 2],
      [2, 6, 6, 8],
      [0, 2, 2, 6],
      [6, 8, 2, 6],
    ]);
    const result = measureFocusRing(WHITE, painted, corner);
    expect(result.edges.bottom).toBe(1);
    expect(result.edges.right).toBe(1);
  });
});
