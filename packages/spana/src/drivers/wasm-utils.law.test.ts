import { createContext, runInNewContext } from "node:vm";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  formatByteSize,
  isWasmTrapError,
  parseByteSize,
  resolveChromiumGpuArgs,
  SPANA_WASM_HOOK_SCRIPT,
  type WasmMetrics,
} from "./wasm-utils.js";

describe("WASM utility laws", () => {
  interface InstrumentedHarness {
    readonly compile: (source: unknown) => Promise<unknown>;
    readonly compileStreaming: (source: unknown) => Promise<unknown>;
    readonly metrics: () => WasmMetrics;
    readonly isReady: (minModules?: number) => boolean;
  }

  function installInstrumentationHarness(
    options: { failCompile?: boolean } = {},
  ): InstrumentedHarness {
    const sandbox = {
      WebAssembly: {
        compile: async (source: unknown) => {
          if (options.failCompile) {
            throw Object.assign(new Error("bad magic"), { name: "CompileError" });
          }
          return { compiled: source };
        },
        compileStreaming: async (source: unknown) => ({ compiled: await source }),
        instantiate: async () => ({ instance: { exports: {} } }),
        instantiateStreaming: async () => ({ instance: { exports: {} } }),
      },
      performance: { now: () => 0 },
      addEventListener: () => {},
    };
    runInNewContext(SPANA_WASM_HOOK_SCRIPT, createContext(sandbox));
    const api = uncheckedCast<{
      __spanaWasm?: { getMetrics: () => WasmMetrics; isReady: (minModules?: number) => boolean };
    }>(sandbox).__spanaWasm;
    if (!api) throw new Error("WASM instrumentation hook did not install");
    return {
      compile: sandbox.WebAssembly.compile,
      compileStreaming: sandbox.WebAssembly.compileStreaming,
      metrics: () => api.getMetrics(),
      isReady: (minModules?: number) => api.isReady(minModules),
    };
  }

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
    expect(parseByteSize("512")).toBe(512);
    expect(parseByteSize("64MB")).toBe(64_000_000);
    expect(parseByteSize(" 128MiB ")).toBe(134_217_728);
    expect(parseByteSize("1KB")).toBe(1_000);
    expect(parseByteSize("1KiB")).toBe(1_024);
    expect(parseByteSize("1.25MB")).toBe(1_250_000);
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

  test("instruments compile and compileStreaming through completion and failure", async () => {
    const harness = installInstrumentationHarness();
    const compiled = await harness.compile(new Uint8Array([1, 2, 3]));
    const streamed = await harness.compileStreaming(Promise.resolve({ body: true }));
    expect(compiled).toEqual({ compiled: new Uint8Array([1, 2, 3]) });
    expect(streamed).toEqual({ compiled: { body: true } });

    const metrics = harness.metrics();
    expect(metrics.moduleCount).toBe(0);
    expect(metrics.pendingCount).toBe(0);
    expect(harness.isReady(1)).toBe(false);
    expect(metrics.modules).toHaveLength(2);
    expect(metrics.modules[0]?.compileMs).toBe(0);
    expect(metrics.modules[0]?.sizeBytes).toBe(3);
    expect(metrics.modules[1]?.compileMs).toBe(0);
  });

  test("compile failures clear pending work and record WASM traps", async () => {
    const harness = installInstrumentationHarness({ failCompile: true });
    expect(await rejectionOf(harness.compile(new Uint8Array([1])))).toContain("bad magic");

    const metrics = harness.metrics();
    expect(metrics.pendingCount).toBe(0);
    expect(metrics.moduleCount).toBe(0);
    expect(metrics.traps).toHaveLength(1);
    expect(metrics.traps[0]?.name).toBe("CompileError");
  });

  test("ships the WASM instrumentation hooks needed for memory metrics and traps", () => {
    for (const marker of [
      "__spanaWasm",
      "WebAssembly.instantiate",
      "WebAssembly.instantiateStreaming",
      "WeakRef",
      "recordTrap",
      "unhandledrejection",
    ]) {
      expect(SPANA_WASM_HOOK_SCRIPT).toContain(marker);
    }
  });

  test("classifies WebAssembly traps without matching ordinary errors", () => {
    for (const err of [
      { name: "WebAssembly.RuntimeError", message: "unreachable executed" },
      { name: "Error", message: "memory access out of bounds" },
      { name: "Error", message: "ordinary", stack: "wasm-function[12]:0x123" },
      { name: "WebAssembly.CompileError", message: "bad magic" },
      { name: "CompileError", message: "bad magic" },
      { name: "Error", message: "integer divide by zero" },
    ]) {
      expect(isWasmTrapError(err)).toBe(true);
    }
    for (const err of [
      {},
      { name: "TypeError", message: "not a function" },
      { name: "Error", message: "IntentionalChaosRuntimeError" },
      { name: "Error", message: "timeout", stack: "at test.ts:1" },
    ]) {
      expect(isWasmTrapError(err)).toBe(false);
    }
  });
});
