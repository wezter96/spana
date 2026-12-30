import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { assertWasmReplay, type WasmReplayExpectation } from "./wasm-replay.js";

const i32 = fc.integer({ min: -2147483648, max: 2147483647 });
const sha256 = "a".repeat(64);

function expectation(
  states: readonly number[] = [1],
  engines: readonly string[] = ["engine"],
): WasmReplayExpectation {
  return { states, engines, sha256 };
}

function report(
  states: readonly unknown[],
  engine = "engine",
  overrides: Record<string, unknown> = {},
) {
  return {
    results: [{ engine, states: [...states] }],
    sha256,
    rounds: 1,
    ...overrides,
  };
}

function expectInvalid(fn: () => void, message: string): void {
  expect(fn).toThrow(message);
}

describe("WASM replay laws", () => {
  test("valid reports satisfy all arbitrary i32 state sequences and unique engines", () => {
    fc.assert(
      fc.property(
        fc.array(i32, { minLength: 1, maxLength: 24 }),
        fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 8 }),
        (states, engines) => {
          const rows = engines.map((engine) => ({ engine, states: [...states] }));
          expect(() =>
            assertWasmReplay({ results: rows, sha256, rounds: 1 }, { states, engines, sha256 }),
          ).not.toThrow();
        },
      ),
    );
  });

  test("expected states must be nonempty exact signed i32 values", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: Number.MIN_SAFE_INTEGER, max: -2147483649 }),
          fc.integer({ min: 2147483648, max: Number.MAX_SAFE_INTEGER }),
          fc.double({ noNaN: true, noDefaultInfinity: true }).filter((n) => !Number.isInteger(n)),
        ),
        (state) => {
          expectInvalid(
            () => assertWasmReplay(report([state]), expectation([state])),
            "Expected unique engines and a nonempty i32 state sequence",
          );
        },
      ),
    );
    for (const states of [
      [],
      [1.5],
      [2147483648],
      [-2147483649],
      [Number.NaN],
      [0, 2147483648],
      [1.5, 0],
    ]) {
      expectInvalid(
        () => assertWasmReplay(report(states), expectation(states)),
        "Expected unique engines and a nonempty i32 state sequence",
      );
    }
    expect(() =>
      assertWasmReplay(report([2147483647, -2147483648]), expectation([2147483647, -2147483648])),
    ).not.toThrow();
  });

  test("expected engines must be nonempty and unique", () => {
    for (const engines of [[], ["a", "a"], ["a", "b", "a"]]) {
      expectInvalid(
        () => assertWasmReplay(report([1]), expectation([1], engines)),
        "Expected unique engines and a nonempty i32 state sequence",
      );
    }
  });

  test("report envelope requires one round, result rows, and lowercase sha256 hex", () => {
    const good = report([1]);
    for (const bad of [
      null,
      undefined,
      1,
      {},
      { results: [] },
      { ...good, results: {} },
      { ...good, sha256: undefined },
      { ...good, sha256: "A" + "a".repeat(63) },
      { ...good, sha256: "g".repeat(64) },
      { ...good, sha256: 1 },
      { ...good, sha256: { toString: () => sha256 } },
      { ...good, sha256: "a".repeat(63) },
      { ...good, sha256: "a".repeat(64) + "f" },
      { ...good, sha256: "f" + "a".repeat(64) },
      { ...good, rounds: 0 },
      { ...good, rounds: 2 },
    ]) {
      expectInvalid(
        () => assertWasmReplay(bad, expectation([1])),
        "Expected a single-round Panorama replay report",
      );
    }
  });

  test("expected bundle digest is enforced only when provided", () => {
    expectInvalid(
      () => assertWasmReplay(report([1], "engine", { sha256: "b".repeat(64) }), expectation()),
      "WASM bundle digest mismatch",
    );
    expect(() =>
      assertWasmReplay(report([1], "engine", { sha256: "b".repeat(64) }), {
        states: [1],
        engines: ["engine"],
      }),
    ).not.toThrow();
  });

  test("engine rows must be nonblank, unique objects with state arrays", () => {
    const goodRows = [{ engine: "engine", states: [1] }];
    for (const rows of [
      [null],
      [1],
      [{}],
      [{ engine: "", states: [1] }],
      [{ engine: 1, states: [1] }],
      [{ engine: "engine" }],
      [{ engine: "engine", states: {} }],
      [...goodRows, { engine: "engine", states: [1] }],
    ]) {
      expectInvalid(
        () => assertWasmReplay(report([1], "engine", { results: rows }), expectation([1])),
        "Invalid or duplicate WASM engine result",
      );
    }
  });

  test("state length mismatches reject before state comparison", () => {
    for (const states of [[], [1, 2]]) {
      expectInvalid(
        () => assertWasmReplay(report(states), expectation([1])),
        "engine replay length mismatch",
      );
    }
  });

  test("state mismatches report the one-based first differing step", () => {
    expectInvalid(
      () => assertWasmReplay(report([1, 9, 3]), expectation([1, 2, 3])),
      "engine state mismatch at step 2, expected 2",
    );
    expectInvalid(
      () => assertWasmReplay(report([1, 2, 9]), expectation([1, 2, 3])),
      "engine state mismatch at step 3, expected 3",
    );
  });

  test("every expected engine must appear, while extra engines are tolerated", () => {
    expectInvalid(
      () => assertWasmReplay(report([1], "other"), expectation([1], ["missing"])),
      "Missing WASM replay engine missing",
    );
    expect(() =>
      assertWasmReplay(
        {
          results: [
            { engine: "engine", states: [1] },
            { engine: "extra", states: [1] },
          ],
          sha256,
          rounds: 1,
        },
        expectation(),
      ),
    ).not.toThrow();
  });

  test("distinct engine names are not conflated by object prototypes or coercion", () => {
    expect(() =>
      assertWasmReplay(
        {
          results: [
            { engine: "__proto__", states: [1] },
            { engine: "constructor", states: [1] },
          ],
          sha256,
          rounds: 1,
        },
        expectation([1], ["__proto__", "constructor"]),
      ),
    ).not.toThrow();
  });
});
