import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  formatByteSize,
  isWasmTrapError,
  parseByteSize,
  resolveChromiumGpuArgs,
} from "./wasm-utils.js";

describe("WASM utility laws", () => {
  test("resolves the exact Chromium GPU flag matrix", () => {
    expect(resolveChromiumGpuArgs({})).toEqual([
      "--use-gl=angle",
      "--use-angle=swiftshader-webgl",
      "--enable-unsafe-swiftshader",
      "--disable-gpu-compositing",
      "--disable-gpu-rasterization",
    ]);
    expect(resolveChromiumGpuArgs({ headless: false })).toEqual(["--enable-unsafe-swiftshader"]);
    expect(resolveChromiumGpuArgs({ gpu: "disabled" })).toEqual(["--disable-gpu"]);
    expect(resolveChromiumGpuArgs({ gpu: "disabled", headless: false })).toEqual([]);
    expect(resolveChromiumGpuArgs({ gpu: "swiftshader" })).toEqual([
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--disable-gpu-compositing",
      "--disable-gpu-rasterization",
    ]);
    expect(resolveChromiumGpuArgs({ gpu: "swiftshader", webgpu: true })).toEqual([
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--disable-gpu-compositing",
      "--disable-gpu-rasterization",
      "--enable-unsafe-webgpu",
      "--enable-features=Vulkan,UseSkiaRenderer",
    ]);
    expect(resolveChromiumGpuArgs({ gpu: "hardware", webgpu: true })).toEqual([
      "--enable-unsafe-swiftshader",
      "--enable-unsafe-webgpu",
    ]);
  });

  test("parses decimal and binary byte units exactly at representable boundaries", () => {
    expect(parseByteSize(0)).toBe(0);
    expect(parseByteSize(1.4)).toBe(1);
    expect(parseByteSize("1KB")).toBe(1_000);
    expect(parseByteSize("1KiB")).toBe(1_024);
    expect(parseByteSize("1.5 MB")).toBe(1_500_000);
    expect(parseByteSize("1.5MiB")).toBe(1_572_864);
    expect(parseByteSize("2gb")).toBe(2_000_000_000);
    expect(parseByteSize("2 GiB")).toBe(2_147_483_648);
  });

  test("rejects non-finite, negative, malformed, and unitless-text byte sizes", async () => {
    for (const input of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(await rejectionOf(Promise.resolve().then(() => parseByteSize(input)))).toMatch(
        /Invalid byte size/,
      );
    }
    for (const input of ["", "abc", "-1KB", "1TB", "1..2MB", "NaN", "Infinity", "1e3MB"]) {
      expect(await rejectionOf(Promise.resolve().then(() => parseByteSize(input)))).toMatch(
        /Invalid byte size/,
      );
    }
  });

  test("accepted byte sizes always produce nonnegative integers", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: Number.MAX_SAFE_INTEGER, noNaN: true }), (input) => {
        const parsed = parseByteSize(input);
        expect(Number.isInteger(parsed)).toBe(true);
        expect(parsed).toBeGreaterThanOrEqual(0);
      }),
    );
  });

  test("unit parsing is proportional within exactly representable ranges", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1000 }),
        fc.constantFrom("KB", "KiB", "MB", "MiB", "GB", "GiB"),
        (amount, unit) => {
          const parsed = parseByteSize(`${amount}${unit}`);
          expect(Number.isSafeInteger(parsed)).toBe(true);
          expect(parsed).toBeGreaterThanOrEqual(amount);
        },
      ),
    );
  });

  test("formats byte sizes across exact binary thresholds", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(1023)).toBe("1023 B");
    expect(formatByteSize(1024)).toBe("1.0 KiB (1,024 B)");
    expect(formatByteSize(1024 * 1024)).toBe("1.00 MiB (1,048,576 B)");
  });

  test("classifies WebAssembly traps without matching ordinary errors", () => {
    for (const err of [
      { name: "WebAssembly.RuntimeError", message: "unreachable executed" },
      { name: "Error", message: "memory access out of bounds" },
      { name: "Error", message: "ordinary", stack: "wasm-function[12]:0x123" },
      { name: "WebAssembly.CompileError", message: "bad magic" },
      { name: "Error", message: "integer divide by zero" },
    ]) {
      expect(isWasmTrapError(err)).toBe(true);
    }
    for (const err of [
      {},
      { name: "TypeError", message: "not a function" },
      { name: "Error", message: "timeout", stack: "at test.ts:1" },
    ]) {
      expect(isWasmTrapError(err)).toBe(false);
    }
  });
});
