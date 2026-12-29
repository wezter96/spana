import { pngjs } from "./png.js";

export interface FocusRingOptions {
  /** Border box in CSS pixels relative to the screenshot origin. */
  bounds: { x: number; y: number; width: number; height: number };
  scale?: number;
  /** CSS pixels from the border box to the inner edge of the outline. */
  offset?: number;
  /** CSS outline width. */
  width?: number;
  /** Minimum fraction of each edge with changed pixels. Defaults to 90%. */
  minCoverage?: number;
}

/** Compare two still PNGs of the same view. No driver or host capture access required. */
export function measureFocusRing(before: Uint8Array, after: Uint8Array, options: FocusRingOptions) {
  const {
    bounds: { x, y, width, height },
    scale = 1,
    offset = 0,
    width: stroke = 2,
    minCoverage = 0.9,
  } = options;
  if (
    ![x, y, width, height, scale, offset, stroke, minCoverage].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    scale <= 0 ||
    stroke <= 0 ||
    minCoverage <= 0 ||
    minCoverage > 1
  )
    throw new Error("Invalid focus ring geometry or coverage");
  const a = pngjs().PNG.sync.read(Buffer.from(before));
  const b = pngjs().PNG.sync.read(Buffer.from(after));
  if (a.width !== b.width || a.height !== b.height)
    throw new Error("Focus screenshots must have equal dimensions");
  const px = (v: number) => Math.round(v * scale);
  const left = px(x - offset),
    top = px(y - offset),
    right = px(x + width + offset),
    bottom = px(y + height + offset);
  const depth = px(stroke);
  if (
    ![left, top, right, bottom, depth].every(Number.isSafeInteger) ||
    depth < 1 ||
    right <= left ||
    bottom <= top
  )
    throw new Error("Empty or invalid focus ring");
  function coverage(horizontal: boolean, start: number, end: number, outer: number) {
    const limit = horizontal ? a.width : a.height;
    const cross = horizontal ? a.height : a.width;
    let changed = 0;
    for (let i = Math.max(0, start); i < Math.min(limit, end); i++) {
      for (let j = Math.max(0, outer); j < Math.min(cross, outer + depth); j++) {
        const index = 4 * (horizontal ? j * a.width + i : i * a.width + j);
        if (
          [0, 1, 2, 3].some(
            (c) => Math.abs((a.data[index + c] ?? 0) - (b.data[index + c] ?? 0)) >= 24,
          )
        ) {
          changed++;
          break;
        }
      }
    }
    return changed / (end - start);
  }
  const edges = {
    top: coverage(true, left, right, top - depth),
    right: coverage(false, top, bottom, right),
    bottom: coverage(true, left, right, bottom),
    left: coverage(false, top, bottom, left - depth),
  };
  const failed = Object.entries(edges)
    .filter(([, ratio]) => ratio < minCoverage)
    .map(([edge]) => edge);
  return { edges, failed, pass: failed.length === 0 };
}

export function assertFocusRing(
  before: Uint8Array,
  after: Uint8Array,
  options: FocusRingOptions,
): void {
  const { failed } = measureFocusRing(before, after, options);
  if (failed.length)
    throw new Error("Insufficient keyboard focus coverage on " + failed.join(", "));
}
