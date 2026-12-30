import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../testing/rejection-of.js";
import { shrinkFailingTrace } from "./shrink.js";

function containsOrdered(candidate: readonly string[], required: readonly string[]): boolean {
  let idx = 0;
  for (const item of candidate) {
    if (item === required[idx]) {
      idx++;
      if (idx === required.length) return true;
    }
  }
  return false;
}

describe("shrinkFailingTrace (ddmin)", () => {
  test("shrinks a noisy 50-step trace to the exact 3-step failure sequence", async () => {
    const trace = Array.from({ length: 50 }, (_, i) => `noop-${i}`);
    trace[7] = "add-item";
    trace[23] = "apply-coupon";
    trace[41] = "decrement";

    const res = await shrinkFailingTrace(
      trace,
      (candidate) => containsOrdered(candidate, ["add-item", "apply-coupon", "decrement"]),
      { maxAttempts: 120 },
    );

    expect(res.reason).toBe("minimal");
    expect(res.shrunk).toEqual(["add-item", "apply-coupon", "decrement"]);
    expect(res.originalLength).toBe(50);
  });

  test("shrinks to empty trace when the bug reproduces with zero actions", async () => {
    const res = await shrinkFailingTrace(["a", "b", "c"], () => true);
    expect(res.reason).toBe("minimal");
    expect(res.shrunk).toEqual([]);
  });

  test("reports unreproducible when the original trace does not fail", async () => {
    const res = await shrinkFailingTrace(["a", "b"], () => false);
    expect(res.reason).toBe("unreproducible");
    expect(res.shrunk).toEqual(["a", "b"]);
  });

  test("respects attempt budget and keeps the best reproducing trace", async () => {
    const trace = Array.from({ length: 40 }, (_, i) => (i === 35 ? "boom" : `step-${i}`));
    const res = await shrinkFailingTrace(trace, (c) => c.includes("boom"), { maxAttempts: 4 });
    expect(res.reason).toBe("budget");
    expect(res.shrunk.includes("boom")).toBe(true);
    expect(res.attempts).toBeLessThanOrEqual(4);
  });

  test("requires confirmations consecutive hits when configured", async () => {
    let calls = 0;
    const res = await shrinkFailingTrace(
      ["ok", "flaky"],
      (c) => {
        calls++;
        // Fails only on odd calls for candidates containing "flaky"
        return c.includes("flaky") && calls % 2 === 1;
      },
      { confirmations: 2 },
    );
    expect(res.reason).toBe("unreproducible");
  });
  test("rejects non-finite or fractional shrink budgets instead of skipping reproduction", async () => {
    for (const [options, message] of [
      [{ maxAttempts: Number.NaN }, "non-negative integer"],
      [{ maxAttempts: 1.5 }, "non-negative integer"],
      [{ timeoutMs: Number.NaN }, "non-negative finite"],
      [{ timeoutMs: -1 }, "non-negative finite"],
      [{ confirmations: Number.NaN }, "positive integer"],
      [{ confirmations: 0.5 }, "positive integer"],
    ] as const) {
      expect(await rejectionOf(shrinkFailingTrace(["x"], () => true, options))).toContain(message);
    }
  });
});
