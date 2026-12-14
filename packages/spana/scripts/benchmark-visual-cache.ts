// bun packages/spana/scripts/benchmark-visual-cache.ts
import { PNG } from "pngjs";
import { compareScreenshots } from "../src/core/screenshot-compare.js";
import { compareVisual } from "../src/core/visual-pool.js";
import { isNativeAcceleratorActive } from "../src/core/native-accel.js";

const width = 1920;
const png = new PNG({ width, height: 1080 });
png.data.fill(Buffer.from([40, 120, 200, 255]));
const expected = PNG.sync.write(png);
for (let y = 100; y < 200; y++) {
  for (let x = 100; x < 200; x++) png.data[4 * (width * y + x)] = 240;
}
const actual = PNG.sync.write(png);
const options = { threshold: 0.1, maxDiffPixelRatio: 0.01 };
const direct: number[] = [];
const cached: number[] = [];
for (let i = 0; i < 10; i++) {
  const start = performance.now();
  const a = compareScreenshots(expected, actual, options);
  const mid = performance.now();
  const b = await compareVisual(expected, actual, options);
  const end = performance.now();
  if (!a.match || !b.match || a.diffPixelCount !== 10000 || b.diffPixelCount !== a.diffPixelCount)
    throw new Error("comparison changed");
  if (i) {
    direct.push(mid - start);
    cached.push(end - mid);
  }
}
const strict = await compareVisual(expected, actual, { ...options, maxDiffPixelRatio: 0 }, 2);
if (strict.match || !strict.diffImage || strict.diffPixelCount !== 10000)
  throw new Error("strict comparison missed the regression");
const median = (n: number[]) => n.toSorted((a, b) => a - b)[4];
console.log({
  native: isNativeAcceleratorActive(),
  directMs: median(direct),
  cachedMs: median(cached),
});
