import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { rejectionOf } from "../testing/rejection-of.js";
import { evaluateWasmExpression } from "./wasm-eval.js";

describe("evaluateWasmExpression laws", () => {
  test("binds wasm, exports, and memory exactly for arithmetic expressions", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: -1_000, max: 1_000 }),
        fc.integer({ min: -1_000, max: 1_000 }),
        fc.integer({ min: -1_000, max: 1_000 }),
        async (base, value, offset) => {
          const exports = { value };
          const memory = { offset };
          const wasm = { base, exports, memory };
          const result = await evaluateWasmExpression(
            "wasm.base + exports.value * memory.offset",
            wasm,
          );
          expect(result).toBe(base + value * offset);
        },
      ),
    );
  });

  test("returns the exact exports and memory object identities", async () => {
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.anything(), async (exports, memory) => {
        expect(await evaluateWasmExpression("exports", { exports, memory })).toBe(exports);
        expect(await evaluateWasmExpression("memory", { exports, memory })).toBe(memory);
      }),
    );
  });

  test("awaits promise-valued expressions exactly once", async () => {
    const exports = { value: 41 };
    expect(
      await evaluateWasmExpression("Promise.resolve(exports.value + 1)", { exports, memory: {} }),
    ).toBe(42);
  });

  test("rejects empty and malformed expressions instead of returning a partial result", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("", " ", ")", "wasm.base +", "exports.value *"),
        async (script) => {
          expect(
            await rejectionOf(evaluateWasmExpression(script, { exports: {}, memory: {} })),
          ).toMatch(/SyntaxError|Unexpected token|Unexpected end of input/);
        },
      ),
    );
  });

  test("propagates exceptions thrown by the evaluated expression", async () => {
    const failure = new Error("wasm trap");
    const message = await rejectionOf(
      evaluateWasmExpression("(() => { throw exports.failure })()", {
        exports: { failure },
        memory: {},
      }),
    );
    expect(message).toContain("wasm trap");
  });
});
