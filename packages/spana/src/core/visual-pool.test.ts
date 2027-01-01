import { test, expect } from "bun:test";
import { PNG } from "pngjs";
import { uncheckedCast } from "./unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { compareVisual } from "./visual-pool.js";

function png(color: number) {
  const image = new PNG({ width: 8, height: 8 });
  for (let i = 0; i < image.data.length; i += 4) {
    image.data[i] = color;
    image.data[i + 3] = 255;
  }
  return PNG.sync.write(image);
}

test("parallel comparisons preserve order and cache only equivalent passes", async () => {
  const base = png(0),
    red = png(255);
  const comparisons = await Promise.all(
    [255, 0, 180, 210, 0, 220].map((c) => compareVisual(base, png(c), {}, 2)),
  );
  expect(comparisons.map((r) => r.match)).toEqual([false, true, false, false, true, false]);
  expect(Buffer.isBuffer(comparisons[0]?.diffImage)).toBe(true);
  expect((await compareVisual(base, red, { maxDiffPixelRatio: 1 }, 2)).match).toBe(true);
  expect((await compareVisual(base, red, { maxDiffPixelRatio: 0 }, 2)).match).toBe(false);
});
test("cached passes respect changed input bytes and tolerances", async () => {
  const a = png(0);
  const b = png(200);
  const options = { threshold: 1, maxDiffPixelRatio: 0 };
  const result = await compareVisual(a, b, options);
  expect(result.match).toBe(true);
  result.match = false;
  expect((await compareVisual(a, b, options)).match).toBe(true);
  expect((await compareVisual(a, b, { ...options, threshold: 0 })).match).toBe(false);
  expect(await compareVisual(a, b, options, 9).catch(String)).toContain("comparisonWorkers");
});

test("moving a mask invalidates a pass and both failure images are masked", async () => {
  const base = png(0);
  const red = png(255);
  const mask = [{ x: 0, y: 0, width: 8, height: 8 }];
  for (const workers of [0, 2]) {
    const maskColor = workers ? "#112233" : "#445566";
    const options = { mask, maskColor };
    expect((await compareVisual(base, red, options, workers)).match).toBe(true);
    expect((await compareVisual(base, red, options, workers)).match).toBe(true);
    const failed = await compareVisual(
      base,
      red,
      { mask: [{ x: 0, y: 0, width: 4, height: 8 }], maskColor },
      workers,
    );
    expect(failed.match).toBe(false);
    for (const bytes of [failed.maskedExpected, failed.maskedActual]) {
      if (!bytes) throw new Error("Missing masked failure artifact");
      expect(PNG.sync.read(bytes).data[0]).toBe(workers ? 17 : 68);
    }
  }
});

test("rejects invalid worker counts with the exact boundary error", async () => {
  const base = png(31);
  const other = png(32);
  for (const workers of [-1, 1.5, Number.NaN, Infinity, 9]) {
    expect(await rejectionOf(compareVisual(base, other, {}, workers))).toBe(
      "comparisonWorkers must be between 0 and 8",
    );
  }
  expect((await compareVisual(base, base, {}, 8)).match).toBe(true);
});

test("worker computation errors reject and do not poison later comparisons", async () => {
  const valid = png(41);
  const malformed = Buffer.from("not a png");
  const message = await rejectionOf(compareVisual(valid, malformed, {}, 1));
  expect(message.length).toBeGreaterThan(0);
  expect((await compareVisual(valid, png(42), { maxDiffPixelRatio: 1 }, 1)).match).toBe(true);
});

test("uncloneable worker payloads reject and do not strand later comparisons", async () => {
  const base = png(51);
  const red = png(52);
  const mask = uncheckedCast<[{ x: number; y: number; width: number; height: number }]>([
    { x: 0, y: 0, width: 1, height: 1, uncloneable: () => undefined },
  ]);
  const message = await rejectionOf(compareVisual(base, red, { mask }, 1));
  expect(message.length).toBeGreaterThan(0);
  expect((await compareVisual(base, red, { maxDiffPixelRatio: 1 }, 1)).match).toBe(true);
});

test("non-finite mask coordinates reject before caching or worker dispatch", async () => {
  const base = png(61);
  const red = png(62);
  for (const x of [Number.NaN, Infinity, -Infinity]) {
    expect(
      await rejectionOf(compareVisual(base, red, { mask: [{ x, y: 0, width: 8, height: 8 }] })),
    ).toBe("mask region must contain finite numbers");
  }
});

test("non-finite or out-of-range comparison ratios reject exactly", async () => {
  const base = png(71);
  const red = png(72);
  const cases = [
    [{ threshold: Number.NaN }, "threshold must be between 0 and 1, got NaN"],
    [{ threshold: -0.1 }, "threshold must be between 0 and 1, got -0.1"],
    [{ threshold: 1.1 }, "threshold must be between 0 and 1, got 1.1"],
    [{ maxDiffPixelRatio: Number.NaN }, "maxDiffPixelRatio must be between 0 and 1, got NaN"],
    [{ maxDiffPixelRatio: -0.1 }, "maxDiffPixelRatio must be between 0 and 1, got -0.1"],
    [{ maxDiffPixelRatio: 1.1 }, "maxDiffPixelRatio must be between 0 and 1, got 1.1"],
  ] as const;
  for (const [options, message] of cases) {
    expect(await rejectionOf(compareVisual(base, red, options))).toBe(message);
  }
});

test("malformed comparison modes reject exactly", async () => {
  const base = png(81);
  const red = png(82);
  const options = uncheckedCast<import("./screenshot-compare.js").VisualOptions>({
    mode: "stretch",
  });
  expect(await rejectionOf(compareVisual(base, red, options))).toBe(
    'mode must be "pixel" or "layout-tolerant", got stretch',
  );
});

test("failed comparisons are recomputed instead of sharing mutable failure artifacts", async () => {
  const base = png(20);
  const red = png(250);
  const options = { maxDiffPixelRatio: 0 };
  const first = await compareVisual(base, red, options);
  expect(first.match).toBe(false);
  if (!first.diffImage) throw new Error("expected diff artifact");
  first.diffImage.fill(0);
  const second = await compareVisual(base, red, options);
  expect(second.match).toBe(false);
  expect(second.diffImage?.[0]).toBe(0x89);
  expect(second.diffImage?.[1]).toBe(0x50);
});

test("cached passes distinguish comparison modes", async () => {
  const base = png(100);
  const red = png(200);
  const layout = await compareVisual(base, red, { mode: "layout-tolerant", maxDiffPixelRatio: 0 });
  expect(layout.match).toBe(true);
  const pixel = await compareVisual(base, red, { mode: "pixel", maxDiffPixelRatio: 0 });
  expect(pixel.match).toBe(false);
  expect(
    (await compareVisual(base, red, { mode: "layout-tolerant", maxDiffPixelRatio: 0 })).match,
  ).toBe(true);
});
