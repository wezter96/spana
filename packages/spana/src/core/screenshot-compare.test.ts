import { describe, expect, it } from "bun:test";
import { PNG } from "pngjs";
import {
  applyMask,
  compareScreenshots,
  compareVisualBytes,
  cropToElement,
  parseMaskColor,
} from "./screenshot-compare.js";
import { rejectionOf } from "../testing/rejection-of.js";

// Helpers

function makePng(
  width: number,
  height: number,
  fillColor: { r: number; g: number; b: number; a?: number },
): Buffer {
  const png = new PNG({ width, height });
  const { r, g, b, a = 255 } = fillColor;
  for (let i = 0; i < width * height; i++) {
    png.data[i * 4] = r;
    png.data[i * 4 + 1] = g;
    png.data[i * 4 + 2] = b;
    png.data[i * 4 + 3] = a;
  }
  return PNG.sync.write(png);
}

function solid4(r: number, g: number, b: number): Buffer {
  return makePng(4, 4, { r, g, b });
}

function pngPixels(
  width: number,
  height: number,
  valueAt: (x: number, y: number) => number,
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const value = valueAt(x, y);
      png.data[idx] = value;
      png.data[idx + 1] = value;
      png.data[idx + 2] = value;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function isValidPng(buf: Buffer): boolean {
  // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

// compareScreenshots

describe("compareScreenshots", () => {
  it("identical images → match", () => {
    const img = makePng(10, 10, { r: 100, g: 150, b: 200 });
    const result = compareScreenshots(img, img);
    expect(result.mode).toBe("pixel");
    expect(result.match).toBe(true);
    expect(result.diffPixelCount).toBe(0);
    expect(result.diffPixelRatio).toBe(0);
    expect(result.diffImage).toBeUndefined();
    expect(result.sizeMismatch).toBeUndefined();
  });

  it("completely different images → mismatch with diff image", () => {
    const red = makePng(10, 10, { r: 255, g: 0, b: 0 });
    const blue = makePng(10, 10, { r: 0, g: 0, b: 255 });
    const result = compareScreenshots(red, blue);
    expect(result.match).toBe(false);
    expect(result.diffPixelCount).toBeGreaterThan(0);
    expect(result.diffPixelRatio).toBeGreaterThan(0);
    expect(result.diffImage).toBeDefined();
    if (!result.diffImage) throw new Error("expected diffImage");
    expect(isValidPng(result.diffImage)).toBe(true);
  });

  it("size mismatch → sizeMismatch flag, no diff image", () => {
    const small = makePng(10, 10, { r: 255, g: 0, b: 0 });
    const large = makePng(20, 20, { r: 255, g: 0, b: 0 });
    const result = compareScreenshots(small, large);
    expect(result.match).toBe(false);
    expect(result.sizeMismatch).toBe(true);
    expect(result.diffImage).toBeUndefined();
  });

  it("threshold controls sensitivity: strict detects difference, loose ignores it", () => {
    // Build two images that differ by one clearly-different pixel but only 1% of total.
    // Use a 10x10 (100px) image so 1 diff pixel = 1% ratio.
    const width = 10;
    const height = 10;
    const base = makePng(width, height, { r: 0, g: 0, b: 0 });

    // Create a version with one fully-red pixel in a uniform black image.
    // At strict threshold (0.0) this is caught; to suppress it we raise
    // maxDiffPixelRatio high enough that even detected pixels pass.
    const modified = PNG.sync.read(Buffer.from(base));
    modified.data[0] = 255; // R
    modified.data[1] = 0; // G
    modified.data[2] = 0; // B
    const tweaked = PNG.sync.write(modified);

    // With a zero threshold every difference is reported, so we get a diff
    const strictResult = compareScreenshots(base, tweaked, {
      threshold: 0.0,
      maxDiffPixelRatio: 0.0, // 0% tolerance → must fail
    });
    expect(strictResult.match).toBe(false);

    // With a very high pixel-ratio tolerance the single differing pixel passes
    const looseResult = compareScreenshots(base, tweaked, {
      threshold: 0.0,
      maxDiffPixelRatio: 0.5, // 50% tolerance → must pass
    });
    expect(looseResult.match).toBe(true);
  });

  it("maxDiffPixelRatio controls pass/fail at a given diff level", () => {
    // 5×5 image, 1 pixel fully red vs black (the rest match)
    const base = makePng(10, 10, { r: 0, g: 0, b: 0 });
    const one = PNG.sync.read(base);
    one.data[0] = 255; // change one pixel's R
    one.data[1] = 0;
    one.data[2] = 0;
    const withOneDiff = PNG.sync.write(one);

    // 1 pixel out of 100 = 1 % ratio
    const strict = compareScreenshots(base, withOneDiff, {
      maxDiffPixelRatio: 0.005, // 0.5% → fail
    });
    expect(strict.match).toBe(false);

    const lenient = compareScreenshots(base, withOneDiff, {
      maxDiffPixelRatio: 0.02, // 2% → pass
    });
    expect(lenient.match).toBe(true);
  });

  it("diff image is a valid PNG on mismatch", () => {
    const a = makePng(8, 8, { r: 255, g: 0, b: 0 });
    const b = makePng(8, 8, { r: 0, g: 255, b: 0 });
    const result = compareScreenshots(a, b);
    expect(result.diffImage).toBeDefined();
    if (!result.diffImage) throw new Error("expected diffImage");
    expect(isValidPng(result.diffImage)).toBe(true);
    // Decode to confirm it has the right dimensions
    const diffPng = PNG.sync.read(result.diffImage);
    expect(diffPng.width).toBe(8);
    expect(diffPng.height).toBe(8);
  });
});

// cropToElement

describe("cropToElement", () => {
  it("produces correct dimensions after crop", async () => {
    const base = makePng(100, 80, { r: 50, g: 100, b: 150 });
    const cropped = await cropToElement(base, {
      x: 10,
      y: 20,
      width: 40,
      height: 30,
    });
    const meta = PNG.sync.read(cropped);
    expect(meta.width).toBe(40);
    expect(meta.height).toBe(30);
  });

  it("full image crop preserves dimensions", async () => {
    const base = makePng(50, 50, { r: 200, g: 200, b: 200 });
    const cropped = await cropToElement(base, {
      x: 0,
      y: 0,
      width: 50,
      height: 50,
    });
    const meta = PNG.sync.read(cropped);
    expect(meta.width).toBe(50);
    expect(meta.height).toBe(50);
  });
});

// applyMask

describe("applyMask", () => {
  it("empty regions returns original image unchanged (same dimensions)", async () => {
    const base = makePng(20, 20, { r: 255, g: 0, b: 0 });
    const result = await applyMask(base, []);
    const meta = PNG.sync.read(result);
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(20);
  });

  it("empty regions pixel data is unchanged", async () => {
    const base = makePng(20, 20, { r: 255, g: 0, b: 0 });
    const result = await applyMask(base, []);
    const cmpResult = compareScreenshots(base, result);
    expect(cmpResult.match).toBe(true);
  });

  it("mask region is painted gray", async () => {
    const base = makePng(20, 20, { r: 255, g: 0, b: 0 });
    const result = await applyMask(base, [{ x: 0, y: 0, width: 10, height: 10 }]);
    // The result should differ from the original (gray patch applied)
    const cmpResult = compareScreenshots(base, result);
    expect(cmpResult.match).toBe(false);
    // Dimensions should be preserved
    const meta = PNG.sync.read(result);
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(20);
  });

  it("multiple mask regions all painted", async () => {
    const base = makePng(40, 40, { r: 0, g: 200, b: 50 });
    const result = await applyMask(base, [
      { x: 0, y: 0, width: 5, height: 5 },
      { x: 30, y: 30, width: 5, height: 5 },
    ]);
    const cmpResult = compareScreenshots(base, result);
    expect(cmpResult.match).toBe(false);
    expect(cmpResult.diffPixelCount).toBeGreaterThanOrEqual(2); // at least 2 regions changed
  });
});

describe("screenshot comparison hardening", () => {
  it("compareVisualBytes returns masked artifacts only for mismatches", async () => {
    const base = makePng(8, 8, { r: 255, g: 0, b: 0 });
    const changed = PNG.sync.read(base);
    changed.data[0] = 0;
    changed.data[1] = 0;
    changed.data[2] = 255;
    const actual = PNG.sync.write(changed);
    const mask = [{ x: 4, y: 4, width: 2, height: 2 }];

    const mismatch = await compareVisualBytes(base, actual, { mask });
    expect(mismatch.match).toBe(false);
    expect(mismatch.maskedActual).toBeDefined();
    expect(mismatch.maskedExpected).toBeDefined();

    const matched = await compareVisualBytes(base, base, { mask });
    expect(matched.match).toBe(true);
    expect(matched.maskedActual).toBeUndefined();
    expect(matched.maskedExpected).toBeUndefined();
  });
});

describe("visual comparison exact contracts", () => {
  it("cropToElement copies the exact rounded source rectangle", async () => {
    const width = 4;
    const height = 3;
    const png = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        png.data[idx] = x * 40;
        png.data[idx + 1] = y * 70;
        png.data[idx + 2] = 10;
        png.data[idx + 3] = 255;
      }
    }
    const cropped = PNG.sync.read(
      await cropToElement(PNG.sync.write(png), { x: 1.4, y: 0.6, width: 2, height: 2 }),
    );
    expect([cropped.width, cropped.height]).toEqual([2, 2]);
    expect(Array.from(cropped.data.slice(0, 4))).toEqual([40, 70, 10, 255]);
    expect(Array.from(cropped.data.slice(12, 16))).toEqual([80, 140, 10, 255]);
  });

  it("applyMask paints exactly the requested rectangle and clips oversized regions", async () => {
    const base = makePng(4, 4, { r: 1, g: 2, b: 3 });
    const masked = PNG.sync.read(
      await applyMask(base, [
        { x: 1, y: 1, width: 2, height: 2 },
        { x: -2, y: -2, width: 3, height: 3 },
      ]),
    );
    const pixel = (x: number, y: number) =>
      Array.from(masked.data.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
    expect(pixel(0, 0)).toEqual([128, 128, 128, 255]);
    expect(pixel(1, 1)).toEqual([128, 128, 128, 255]);
    expect(pixel(2, 2)).toEqual([128, 128, 128, 255]);
    expect(pixel(3, 3)).toEqual([1, 2, 3, 255]);
  });

  it("applyMask uses the parsed custom color including alpha", async () => {
    const base = makePng(2, 2, { r: 1, g: 2, b: 3 });
    const masked = PNG.sync.read(
      await applyMask(base, [{ x: 0, y: 0, width: 1, height: 1 }], "rgba(4, 5, 6, 0.5)"),
    );
    expect(Array.from(masked.data.slice(0, 4))).toEqual([4, 5, 6, 128]);
    expect(Array.from(masked.data.slice(4, 8))).toEqual([1, 2, 3, 255]);
  });

  it("compareVisualBytes masks differing pixels and preserves unmasked mismatches", async () => {
    const expectedPng = new PNG({ width: 4, height: 4 });
    const actualPng = new PNG({ width: 4, height: 4 });
    for (const png of [expectedPng, actualPng]) {
      png.data.fill(255);
    }
    actualPng.data[0] = 0;
    actualPng.data[1] = 0;
    actualPng.data[2] = 0;
    const expected = PNG.sync.write(expectedPng);
    const actual = PNG.sync.write(actualPng);

    const masked = await compareVisualBytes(expected, actual, {
      mask: [{ x: 0, y: 0, width: 1, height: 1 }],
    });
    expect(masked.match).toBe(true);

    const unmasked = await compareVisualBytes(expected, actual, {
      mask: [{ x: 1, y: 1, width: 1, height: 1 }],
      maxDiffPixelRatio: 0,
    });
    expect(unmasked.match).toBe(false);
    expect(unmasked.maskedActual).toBeDefined();

    const noMask = await compareVisualBytes(expected, actual, { maxDiffPixelRatio: 0 });
    expect(noMask.match).toBe(false);
    expect(noMask.maskedActual).toBeUndefined();
  });
});

describe("visual comparison boundary contracts", () => {
  it("weights full interior blocks exactly when partial blocks are absent", () => {
    const expected = pngPixels(8, 8, () => 0);
    const actual = pngPixels(8, 8, (x, y) => (x < 4 && y < 4 ? 255 : 0));
    const result = compareScreenshots(expected, actual, {
      mode: "layout-tolerant",
      threshold: 0,
      maxDiffPixelRatio: 0,
    });
    expect(result.diffPixelCount).toBe(16);
    expect(result.diffPixelRatio).toBe(0.25);
    expect(result.match).toBe(false);
  });

  it("uses strict luminance threshold boundaries for each color channel", () => {
    const black = solid4(0, 0, 0);
    const opts = { mode: "layout-tolerant" as const, maxDiffPixelRatio: 0, threshold: 0 };
    expect(compareScreenshots(black, solid4(60, 0, 0), opts).match).toBe(true);
    expect(compareScreenshots(black, solid4(61, 0, 0), opts).match).toBe(false);
    expect(compareScreenshots(black, solid4(0, 30, 0), opts).match).toBe(true);
    expect(compareScreenshots(black, solid4(0, 31, 0), opts).match).toBe(false);
    expect(compareScreenshots(black, solid4(0, 0, 157), opts).match).toBe(true);
    expect(compareScreenshots(black, solid4(0, 0, 158), opts).match).toBe(false);
    expect(compareScreenshots(black, solid4(48, 0, 32), opts).match).toBe(true);
  });

  it("reports fractional block coverage independently of pixel coverage", () => {
    const expected = pngPixels(8, 4, () => 0);
    const actual = pngPixels(8, 4, (x) => (x < 4 ? 100 : 1));
    const result = compareScreenshots(expected, actual, {
      mode: "layout-tolerant",
      threshold: 0,
      maxDiffPixelRatio: 0,
    });
    expect(result.diffPixelCount).toBe(32);
    expect(result.diffPixelRatio).toBe(0.5);
    expect(result.match).toBe(false);
  });

  it("weights partial edge blocks by area instead of diluting interior regressions", () => {
    const make = (changed: (x: number) => boolean) =>
      pngPixels(5, 4, (x) => (changed(x) ? 255 : 0));
    const black = make(() => false);
    const interior = compareScreenshots(
      black,
      make((x) => x < 4),
      {
        mode: "layout-tolerant",
        threshold: 0,
        maxDiffPixelRatio: 0.5,
      },
    );
    expect(interior.match).toBe(false);
    expect(interior.diffPixelRatio).toBe(0.8);
    const edge = compareScreenshots(
      black,
      make((x) => x === 4),
      {
        mode: "layout-tolerant",
        threshold: 0,
        maxDiffPixelRatio: 0.01,
      },
    );
    expect(edge.match).toBe(false);
    expect(edge.mode).toBe("layout-tolerant");
    expect(edge.diffPixelRatio).toBe(0.2);
  });

  it("layout-tolerant comparison inspects partial bottom edge blocks", () => {
    const expected = pngPixels(4, 10, () => 0);
    const actual = pngPixels(4, 10, (_x, y) => (y >= 8 ? 255 : 0));
    const result = compareScreenshots(expected, actual, {
      mode: "layout-tolerant",
      threshold: 0,
      maxDiffPixelRatio: 0.01,
    });
    expect(result.match).toBe(false);
    expect(result.diffPixelRatio).toBe(0.2);
  });

  it("adds signed color-channel luminance instead of magnifying cancellation", () => {
    const expected = solid4(200, 100, 200);
    const actual = solid4(200, 131, 42);
    const result = compareScreenshots(expected, actual, {
      mode: "layout-tolerant",
      threshold: 0,
      maxDiffPixelRatio: 0,
    });
    expect(result.match).toBe(true);
    expect(result.diffPixelRatio).toBeLessThan(0.01);
  });

  it("uses the documented mode-specific default thresholds", () => {
    const expected = makePng(1, 1, { r: 100, g: 100, b: 100 });
    const pixelActual = makePng(1, 1, { r: 180, g: 100, b: 100 });
    expect(compareScreenshots(expected, pixelActual, { maxDiffPixelRatio: 0 }).match).toBe(true);

    const layoutActual = makePng(1, 1, { r: 200, g: 100, b: 100 });
    expect(compareScreenshots(expected, layoutActual, { maxDiffPixelRatio: 0 }).match).toBe(false);
    expect(
      compareScreenshots(expected, layoutActual, {
        mode: "layout-tolerant",
        maxDiffPixelRatio: 0,
      }).match,
    ).toBe(true);
  });

  it("keeps the byte-identical fast path before PNG decoding", () => {
    const malformed = Buffer.from("not a png");
    const sameBytes = Buffer.from("not a png");
    expect(compareScreenshots(malformed, sameBytes)).toEqual({
      match: true,
      diffPixelCount: 0,
      diffPixelRatio: 0,
      mode: "pixel",
    });
  });

  it("preserves the comparison mode on size mismatches", () => {
    const small = makePng(2, 2, { r: 1, g: 2, b: 3 });
    const large = makePng(3, 2, { r: 1, g: 2, b: 3 });
    expect(compareScreenshots(small, large).mode).toBe("pixel");
    expect(compareScreenshots(small, large, { mode: "layout-tolerant" }).mode).toBe(
      "layout-tolerant",
    );
  });

  it("treats width-only and height-only dimension differences as size mismatches", () => {
    const base = makePng(4, 4, { r: 1, g: 2, b: 3 });
    const wider = makePng(5, 4, { r: 1, g: 2, b: 3 });
    const taller = makePng(4, 5, { r: 1, g: 2, b: 3 });
    expect(compareScreenshots(base, wider).sizeMismatch).toBe(true);
    expect(compareScreenshots(base, taller).sizeMismatch).toBe(true);
  });

  it("clamps crop origins and widths to the source rectangle", async () => {
    const base = makePng(4, 4, { r: 1, g: 2, b: 3 });
    const overflow = PNG.sync.read(
      await cropToElement(base, { x: 2, y: 2, width: 99, height: 99 }),
    );
    expect([overflow.width, overflow.height]).toEqual([2, 2]);
    const far = PNG.sync.read(await cropToElement(base, { x: 99, y: 99, width: 2, height: 2 }));
    expect([far.width, far.height]).toEqual([1, 1]);
  });

  it("parses mask color formats and rejects malformed input exactly", () => {
    expect(parseMaskColor("#ABCDEF")).toEqual([171, 205, 239, 255]);
    expect(parseMaskColor("#abcd")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("#1122334455")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("#112233xx")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("x#112233")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("rgba(12, 34, 256, 0.75)")).toEqual([12, 34, 255, 191]);
    expect(parseMaskColor("rgba(12, 34, 56, 0)")).toEqual([12, 34, 56, 0]);
    expect(parseMaskColor("rgba(12, 34, 56, 1)")).toEqual([12, 34, 56, 255]);
    expect(parseMaskColor("rgb(1,2,3,)")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("xrgb(1,2,3)")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("rgb(1,2,3)x")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("rgb(1 , 2 , 3 )")).toEqual([1, 2, 3, 255]);
    expect(parseMaskColor("rgba(1, 2, 3, 1.2.3)")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("rgba(1, 2, 3, 2)")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("rgba(1, 2, 3, 0.5)")).toEqual([1, 2, 3, 128]);
    expect(parseMaskColor("rgba(1, 2, 3, 01)")).toEqual([1, 2, 3, 255]);
    expect(parseMaskColor("rgba(1, 2, 3x, 0.5)")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("#abc")).toEqual([170, 187, 204, 255]);
    expect(parseMaskColor("x#abc")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("#11223380")).toEqual([17, 34, 51, 128]);
    expect(parseMaskColor("rgb(1, 20, 300)")).toEqual([1, 20, 255, 255]);
    expect(parseMaskColor(" rgba(4,5,6,.25) ")).toEqual([4, 5, 6, 64]);
    expect(parseMaskColor("not-a-color")).toEqual([128, 128, 128, 255]);
    expect(parseMaskColor("")).toEqual([128, 128, 128, 255]);
  });

  it("empty masks return the original buffer identity", async () => {
    const base = makePng(2, 2, { r: 1, g: 2, b: 3 });
    expect(await applyMask(base, [])).toBe(base);
  });

  it("mask rectangles keep pixels outside their exact bounds unchanged", async () => {
    const base = makePng(4, 4, { r: 1, g: 2, b: 3 });
    const masked = PNG.sync.read(await applyMask(base, [{ x: 1, y: 1, width: 2, height: 2 }]));
    const pixel = (x: number, y: number) =>
      Array.from(masked.data.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
    expect(pixel(0, 1)).toEqual([1, 2, 3, 255]);
    expect(pixel(1, 0)).toEqual([1, 2, 3, 255]);
    expect(pixel(3, 1)).toEqual([1, 2, 3, 255]);
    expect(pixel(1, 3)).toEqual([1, 2, 3, 255]);
  });

  it("uses precise finite-region validation messages", async () => {
    const base = makePng(2, 2, { r: 1, g: 2, b: 3 });
    expect(
      await rejectionOf(cropToElement(base, { x: Number.NaN, y: 0, width: 1, height: 1 })),
    ).toBe("crop bounds must contain finite numbers");
    expect(await rejectionOf(cropToElement(base, { x: 0, y: 0, width: Infinity, height: 1 }))).toBe(
      "crop bounds must contain finite numbers",
    );
    expect(await rejectionOf(applyMask(base, [{ x: 0, y: 0, width: Number.NaN, height: 1 }]))).toBe(
      "mask region must contain finite numbers",
    );
  });
});
