import { test, expect } from "bun:test";
import { PNG } from "pngjs";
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
