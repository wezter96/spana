import { describe, expect, test } from "bun:test";
import { assertWasmReplay, type WasmReplayExpectation } from "./wasm-replay.js";

const SHA = "a".repeat(64);

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    results: [{ engine: "panorama", states: [1, 2, 3] }],
    sha256: SHA,
    rounds: 1,
    ...overrides,
  };
}

function expected(overrides: Partial<WasmReplayExpectation> = {}): WasmReplayExpectation {
  return { states: [1, 2, 3], engines: ["panorama"], ...overrides };
}

function failure(reportValue: unknown, expectation: WasmReplayExpectation): string {
  try {
    assertWasmReplay(reportValue, expectation);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

describe("assertWasmReplay expectation validation", () => {
  test("empty states sequence rejected", () => {
    expect(failure(report(), expected({ states: [] }))).toContain("nonempty i32 state sequence");
  });

  test("empty engines rejected", () => {
    expect(failure(report(), expected({ engines: [] }))).toContain("nonempty i32 state sequence");
  });

  test("non-integer states rejected", () => {
    expect(failure(report(), expected({ states: [1, 2.5, 3] }))).toContain(
      "nonempty i32 state sequence",
    );
  });

  test("states outside the i32 range rejected exactly at the boundary", () => {
    expect(failure(report(), expected({ states: [2 ** 31] }))).toContain(
      "nonempty i32 state sequence",
    );
    expect(failure(report(), expected({ states: [-(2 ** 31) - 1] }))).toContain(
      "nonempty i32 state sequence",
    );
  });

  test("i32 extremes are accepted as states", () => {
    const rep = report({ results: [{ engine: "panorama", states: [2 ** 31 - 1, -(2 ** 31)] }] });
    assertWasmReplay(rep, expected({ states: [2 ** 31 - 1, -(2 ** 31)] }));
  });

  test("duplicate expected engines rejected", () => {
    expect(failure(report(), expected({ engines: ["panorama", "panorama"] }))).toContain(
      "Expected unique engines",
    );
  });
});

describe("assertWasmReplay report shape validation", () => {
  test("null and non-object reports rejected", () => {
    expect(failure(null, expected())).toContain("single-round Panorama replay report");
    expect(failure("nope", expected())).toContain("single-round Panorama replay report");
    expect(failure(undefined, expected())).toContain("single-round Panorama replay report");
  });

  test("missing or non-array results rejected", () => {
    expect(failure({ sha256: SHA, rounds: 1 }, expected())).toContain("replay report");
    expect(failure(report({ results: {} }), expected())).toContain("replay report");
  });

  test("missing or non-string sha256 rejected", () => {
    expect(failure(report({ sha256: undefined }), expected())).toContain("replay report");
    expect(failure(report({ sha256: 42 }), expected())).toContain("replay report");
  });

  test("sha256 must be exactly 64 lowercase hex chars", () => {
    expect(failure(report({ sha256: SHA.slice(0, 63) }), expected())).toContain("replay report");
    expect(failure(report({ sha256: SHA + "a" }), expected())).toContain("replay report");
    expect(failure(report({ sha256: "A".repeat(64) }), expected())).toContain("replay report");
    expect(failure(report({ sha256: "g".repeat(64) }), expected())).toContain("replay report");
  });

  test("rounds must be exactly 1", () => {
    expect(failure(report({ rounds: 2 }), expected())).toContain("single-round");
    expect(failure(report({ rounds: undefined }), expected())).toContain("single-round");
    expect(failure(report({ rounds: "1" }), expected())).toContain("single-round");
  });

  test("digest mismatch rejected only when expectation pins one", () => {
    expect(failure(report(), expected({ sha256: "b".repeat(64) }))).toBe(
      "WASM bundle digest mismatch",
    );
    assertWasmReplay(report(), expected({ sha256: SHA }));
  });
});

describe("assertWasmReplay row validation", () => {
  test("non-object rows rejected", () => {
    expect(failure(report({ results: [null] }), expected())).toContain(
      "Invalid or duplicate WASM engine result",
    );
    expect(failure(report({ results: [42] }), expected())).toContain(
      "Invalid or duplicate WASM engine result",
    );
  });

  test("rows with missing, non-string or empty engine rejected", () => {
    expect(failure(report({ results: [{ states: [1, 2, 3] }] }), expected())).toContain(
      "Invalid or duplicate",
    );
    expect(failure(report({ results: [{ engine: 1, states: [] }] }), expected())).toContain(
      "Invalid or duplicate",
    );
    expect(failure(report({ results: [{ engine: "", states: [] }] }), expected())).toContain(
      "Invalid or duplicate",
    );
  });

  test("duplicate engine rows rejected", () => {
    const dup = { engine: "panorama", states: [1, 2, 3] };
    expect(failure(report({ results: [dup, dup] }), expected())).toContain(
      "Invalid or duplicate WASM engine result",
    );
  });

  test("rows with non-array states rejected", () => {
    expect(
      failure(report({ results: [{ engine: "panorama", states: "x" }] }), expected()),
    ).toContain("Invalid or duplicate");
  });

  test("replay length mismatch names the engine", () => {
    expect(failure(report({ results: [{ engine: "panorama", states: [1, 2] }] }), expected())).toBe(
      "panorama replay length mismatch",
    );
  });

  test("state mismatch names engine, 1-based step and expected value", () => {
    expect(
      failure(report({ results: [{ engine: "panorama", states: [1, 99, 3] }] }), expected()),
    ).toBe("panorama state mismatch at step 2, expected 2");
  });

  test("missing expected engine named exactly", () => {
    expect(failure(report(), expected({ engines: ["panorama", "v8"] }))).toBe(
      "Missing WASM replay engine v8",
    );
  });

  test("extra unlisted engines do not fail the replay", () => {
    const rep = report({
      results: [
        { engine: "panorama", states: [1, 2, 3] },
        { engine: "extra", states: [1, 2, 3] },
      ],
    });
    assertWasmReplay(rep, expected());
  });

  test("multi-engine replay validates every row against the sequence", () => {
    const rep = report({
      results: [
        { engine: "panorama", states: [1, 2, 3] },
        { engine: "v8", states: [1, 2, 3] },
      ],
    });
    assertWasmReplay(rep, expected({ engines: ["panorama", "v8"] }));
    expect(
      failure(
        report({
          results: [
            { engine: "panorama", states: [1, 2, 3] },
            { engine: "v8", states: [1, 2, 4] },
          ],
        }),
        expected({ engines: ["panorama", "v8"] }),
      ),
    ).toBe("v8 state mismatch at step 3, expected 3");
  });

  test("empty results array with empty-row loop misses every engine", () => {
    expect(failure(report({ results: [] }), expected())).toBe(
      "Missing WASM replay engine panorama",
    );
  });
});
