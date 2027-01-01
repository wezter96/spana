import { pngjs } from "./png.js";
import pixelmatch from "pixelmatch";
import { ifTruthy, whenObj } from "./compact.js";
import { comparePngNative } from "./native-accel.js";

export type ScreenshotCompareMode = "pixel" | "layout-tolerant";

export interface CompareOptions {
  /** Per-pixel sensitivity 0-1, default 0.2 */
  threshold?: number | undefined;
  /** Max fraction of differing pixels allowed, default 0.01 */
  maxDiffPixelRatio?: number | undefined;
  /**
   * Comparison mode:
   * - `"pixel"` (default): standard pixel-by-pixel diff.
   * - `"layout-tolerant"`: ignores anti-aliased edge/font subpixel noise (`includeAA: false`)
   *   and downsamples into 4×4 structural luminance blocks so minor cross-OS font rendering
   *   shifts don't flake while real layout/content changes fail deterministically.
   */
  mode?: ScreenshotCompareMode | undefined;
}

export interface CompareResult {
  match: boolean;
  diffPixelCount: number;
  diffPixelRatio: number;
  /** PNG buffer of diff visualization (only on mismatch) */
  diffImage?: Buffer;
  sizeMismatch?: boolean;
  mode?: ScreenshotCompareMode | undefined;
}

type RgbaTuple = [number, number, number, number];

const DEFAULT_MASK_COLOR: RgbaTuple = [128, 128, 128, 255];

function pixelLuminance(data: Buffer, idx: number): number {
  const r = data[idx] ?? 0;
  const g = data[idx + 1] ?? 0;
  const b = data[idx + 2] ?? 0;
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

interface BlockBounds {
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
}

function isBlockLuminanceDifferent(
  expectedData: Buffer,
  actualData: Buffer,
  width: number,
  bounds: BlockBounds,
  luminanceDeltaThreshold: number,
): boolean {
  let sumExp = 0;
  let sumAct = 0;
  let count = 0;
  for (let y = bounds.startY; y < bounds.endY; y++) {
    for (let x = bounds.startX; x < bounds.endX; x++) {
      const idx = (y * width + x) * 4;
      sumExp += pixelLuminance(expectedData, idx);
      sumAct += pixelLuminance(actualData, idx);
      count++;
    }
  }
  return count > 0 && Math.abs(sumExp / count - sumAct / count) > luminanceDeltaThreshold;
}

function computeBlockLuminanceDiffRatio(
  expectedData: Buffer,
  actualData: Buffer,
  width: number,
  height: number,
  blockSize = 4,
  luminanceDeltaThreshold = 18,
): number {
  const blocksX = Math.max(1, Math.ceil(width / blockSize));
  const blocksY = Math.max(1, Math.ceil(height / blockSize));
  let diffWeight = 0;
  let totalWeight = 0;
  const fullBlockArea = blockSize * blockSize;

  for (let by = 0; by < blocksY; by++) {
    const startY = by * blockSize;
    const endY = Math.min(height, startY + blockSize);
    for (let bx = 0; bx < blocksX; bx++) {
      const startX = bx * blockSize;
      const endX = Math.min(width, startX + blockSize);
      const weight = ((endY - startY) * (endX - startX)) / fullBlockArea;
      totalWeight += weight;
      if (
        isBlockLuminanceDifferent(
          expectedData,
          actualData,
          width,
          { startX, startY, endX, endY },
          luminanceDeltaThreshold,
        )
      ) {
        diffWeight += weight;
      }
    }
  }
  return totalWeight === 0 ? 0 : diffWeight / totalWeight;
}

function compareWithPngJs(
  expectedBuf: Buffer,
  actualBuf: Buffer,
  mode: ScreenshotCompareMode,
  threshold: number,
  maxDiffPixelRatio: number,
): CompareResult {
  const expectedPng = pngjs().PNG.sync.read(expectedBuf);
  const actualPng = pngjs().PNG.sync.read(actualBuf);

  if (expectedPng.width !== actualPng.width || expectedPng.height !== actualPng.height) {
    return {
      match: false,
      diffPixelCount: 0,
      diffPixelRatio: 1,
      sizeMismatch: true,
      mode,
    };
  }

  const { width, height } = expectedPng;
  const totalPixels = width * height;

  const diffPng = new (pngjs().PNG)({ width, height });
  const diffPixelCount = pixelmatch(expectedPng.data, actualPng.data, diffPng.data, width, height, {
    threshold,
    ...whenObj(mode === "layout-tolerant", { includeAA: false }),
  });

  const pixelRatio = totalPixels === 0 ? 0 : diffPixelCount / totalPixels;
  const diffPixelRatio =
    mode === "layout-tolerant"
      ? Math.min(
          pixelRatio,
          computeBlockLuminanceDiffRatio(expectedPng.data, actualPng.data, width, height),
        )
      : pixelRatio;
  const match = diffPixelRatio <= maxDiffPixelRatio;

  if (match) {
    return { match: true, diffPixelCount, diffPixelRatio, mode };
  }

  const diffImage = pngjs().PNG.sync.write(diffPng);
  return { match: false, diffPixelCount, diffPixelRatio, diffImage, mode };
}

/**
 * Compare two PNG buffers pixel-by-pixel (or with font/anti-aliasing tolerance
 * when `mode: "layout-tolerant"` is enabled).
 * Returns sizeMismatch if dimensions differ.
 */
function validateUnitInterval(value: number | undefined, label: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) {
    throw new RangeError(`${label} must be between 0 and 1, got ${String(value)}`);
  }
}

export function compareScreenshots(
  expected: Buffer | Uint8Array,
  actual: Buffer | Uint8Array,
  options?: CompareOptions,
): CompareResult {
  validateUnitInterval(options?.threshold, "threshold");
  validateUnitInterval(options?.maxDiffPixelRatio, "maxDiffPixelRatio");
  if (
    options?.mode !== undefined &&
    options.mode !== "pixel" &&
    options.mode !== "layout-tolerant"
  ) {
    throw new RangeError(`mode must be "pixel" or "layout-tolerant", got ${String(options.mode)}`);
  }
  const mode: ScreenshotCompareMode = options?.mode ?? "pixel";
  const threshold = options?.threshold ?? (mode === "layout-tolerant" ? 0.28 : 0.2);
  const maxDiffPixelRatio = options?.maxDiffPixelRatio ?? 0.01;

  const expectedBuf = Buffer.isBuffer(expected) ? expected : Buffer.from(expected);
  const actualBuf = Buffer.isBuffer(actual) ? actual : Buffer.from(actual);

  // Instant byte-identical fast path — avoids PNG decoding & pixelmatch altogether
  if (Buffer.compare(expectedBuf, actualBuf) === 0) {
    return { match: true, diffPixelCount: 0, diffPixelRatio: 0, mode };
  }

  // Native Rust SIMD/LLVM PNG decode + YIQ diff + 4x4 block luminance (10–25x faster than pngjs + pixelmatch)
  const native = comparePngNative(
    expectedBuf,
    actualBuf,
    threshold,
    maxDiffPixelRatio,
    mode === "layout-tolerant",
  );
  if (native) {
    return {
      match: native.match,
      diffPixelCount: native.diffPixelCount,
      diffPixelRatio: native.diffPixelRatio,
      ...whenObj(native.sizeMismatch, { sizeMismatch: true }),
      ...ifTruthy(native.diffImage, (v) => ({ diffImage: v })),
      mode,
    };
  }

  return compareWithPngJs(expectedBuf, actualBuf, mode, threshold, maxDiffPixelRatio);
}

/**
 * Crop a screenshot PNG to element bounds using pure-JS pngjs (zero native addon dependency).
 */
function requireFiniteRegion(
  region: { x: number; y: number; width: number; height: number },
  label: string,
): void {
  if (
    !Number.isFinite(region.x) ||
    !Number.isFinite(region.y) ||
    !Number.isFinite(region.width) ||
    !Number.isFinite(region.height)
  ) {
    throw new Error(`${label} must contain finite numbers`);
  }
}

export async function cropToElement(
  screenshot: Buffer | Uint8Array,
  bounds: { x: number; y: number; width: number; height: number },
): Promise<Buffer> {
  requireFiniteRegion(bounds, "crop bounds");
  const src = pngjs().PNG.sync.read(
    Buffer.isBuffer(screenshot) ? screenshot : Buffer.from(screenshot),
  );
  const left = Math.max(0, Math.min(src.width - 1, Math.round(bounds.x)));
  const top = Math.max(0, Math.min(src.height - 1, Math.round(bounds.y)));
  const width = Math.max(1, Math.min(src.width - left, Math.round(bounds.width)));
  const height = Math.max(1, Math.min(src.height - top, Math.round(bounds.height)));

  const out = new (pngjs().PNG)({ width, height });
  for (let row = 0; row < height; row++) {
    const srcStart = ((top + row) * src.width + left) * 4;
    const dstStart = row * width * 4;
    src.data.copy(out.data, dstStart, srcStart, srcStart + width * 4);
  }
  return pngjs().PNG.sync.write(out);
}

function clampChannel(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseHex3Color(trimmed: string): RgbaTuple | undefined {
  const hex3 = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  const h = hex3?.[1];
  if (h === undefined || h.length !== 3) return undefined;
  const c0 = h.charAt(0);
  const c1 = h.charAt(1);
  const c2 = h.charAt(2);
  return [
    Number.parseInt(c0 + c0, 16),
    Number.parseInt(c1 + c1, 16),
    Number.parseInt(c2 + c2, 16),
    255,
  ];
}

function parseHex6Color(trimmed: string): RgbaTuple | undefined {
  const hex6 = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(trimmed);
  const rgb = hex6?.[1];
  if (!hex6 || rgb === undefined) return undefined;
  const alpha = hex6[2] ? Number.parseInt(hex6[2], 16) : 255;
  return [
    Number.parseInt(rgb.slice(0, 2), 16),
    Number.parseInt(rgb.slice(2, 4), 16),
    Number.parseInt(rgb.slice(4, 6), 16),
    alpha,
  ];
}

function parseRgbColor(trimmed: string): RgbaTuple | undefined {
  const rgbMatch =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(\d+(?:\.\d+)?|\.\d+))?\s*\)$/i.exec(
      trimmed,
    );
  if (!rgbMatch) return undefined;
  const rStr = rgbMatch[1] ?? "";
  const gStr = rgbMatch[2] ?? "";
  const bStr = rgbMatch[3] ?? "";
  const alphaValue = rgbMatch[4] === undefined ? undefined : Number(rgbMatch[4]);
  if (alphaValue !== undefined && (alphaValue < 0 || alphaValue > 1)) return undefined;
  const a = alphaValue !== undefined ? clampChannel(alphaValue * 255) : 255;
  return [
    clampChannel(Number.parseInt(rStr, 10)),
    clampChannel(Number.parseInt(gStr, 10)),
    clampChannel(Number.parseInt(bStr, 10)),
    a,
  ];
}

/**
 * Parse a CSS color string (`#RGB`, `#RRGGBB`, `#RRGGBBAA`, `rgb(r, g, b)`, `rgba(r, g, b, a)`)
 * into an `[r, g, b, a]` tuple. Falls back to solid neutral gray (`[128, 128, 128, 255]`).
 */
export function parseMaskColor(color?: string): RgbaTuple {
  if (!color || typeof color !== "string") return DEFAULT_MASK_COLOR;
  const trimmed = color.trim();
  return (
    parseHex3Color(trimmed) ??
    parseHex6Color(trimmed) ??
    parseRgbColor(trimmed) ??
    DEFAULT_MASK_COLOR
  );
}

/**
 * Paint solid colored rectangles over regions to mask dynamic content (default: gray `#808080`).
 * Returns the original image (as PNG buffer) if regions is empty.
 */
export async function applyMask(
  screenshot: Buffer | Uint8Array,
  regions: Array<{ x: number; y: number; width: number; height: number }>,
  maskColor?: string,
): Promise<Buffer> {
  const buf = Buffer.isBuffer(screenshot) ? screenshot : Buffer.from(screenshot);
  if (regions.length === 0) {
    return buf;
  }

  const [r, g, b, a] = parseMaskColor(maskColor);
  const png = pngjs().PNG.sync.read(buf);
  for (const region of regions) {
    requireFiniteRegion(region, "mask region");
    const startX = Math.max(0, Math.round(region.x));
    const startY = Math.max(0, Math.round(region.y));
    const endX = Math.min(png.width, Math.round(region.x + region.width));
    const endY = Math.min(png.height, Math.round(region.y + region.height));
    for (let y = startY; y < endY; y++) {
      for (let x = startX; x < endX; x++) {
        const idx = (y * png.width + x) * 4;
        png.data[idx] = r;
        png.data[idx + 1] = g;
        png.data[idx + 2] = b;
        png.data[idx + 3] = a;
      }
    }
  }
  return pngjs().PNG.sync.write(png);
}

export interface VisualOptions extends CompareOptions {
  mask?: Array<{ x: number; y: number; width: number; height: number }> | undefined;
  maskColor?: string | undefined;
}

export interface VisualResult extends CompareResult {
  maskedActual?: Buffer;
  maskedExpected?: Buffer;
}

/** Mask on the comparison worker when enabled. Only failures need artifact bytes. */
export async function compareVisualBytes(
  expected: Uint8Array,
  actual: Uint8Array,
  options: VisualOptions,
): Promise<VisualResult> {
  if (!options.mask?.length) return compareScreenshots(expected, actual, options);
  const maskedActual = await applyMask(actual, options.mask, options.maskColor);
  const maskedExpected = await applyMask(expected, options.mask, options.maskColor);
  const result = compareScreenshots(maskedExpected, maskedActual, options);
  return result.match ? result : { ...result, maskedActual, maskedExpected };
}
