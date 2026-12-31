import { describe, expect, it } from "bun:test";
import { DEFAULT_MAX_WORKERS_PER_PROCESS, planProcessPool } from "./process-plan.js";

describe("planProcessPool", () => {
  it("runs up to 8 workers in one process and splits 16 and 32 into full ones", () => {
    expect(planProcessPool(8).workersPerProcess).toEqual([8]);
    expect(planProcessPool(9).workersPerProcess).toEqual([5, 4]);
    expect(planProcessPool(16).workersPerProcess).toEqual([8, 8]);
    expect(planProcessPool(32).workersPerProcess).toEqual([8, 8, 8, 8]);
  });

  it("follows --processes, but never starts a process without a worker", () => {
    expect(planProcessPool(32, undefined, 3).workersPerProcess).toEqual([11, 11, 10]);
    expect(planProcessPool(4, undefined, 2).workersPerProcess).toEqual([2, 2]);
    expect(planProcessPool(2, undefined, 16).workersPerProcess).toEqual([1, 1]);
  });

  it("falls back to safe plans for non-finite worker counts and limits", () => {
    expect(planProcessPool(Number.NaN).workersPerProcess).toEqual([1]);
    expect(planProcessPool(Infinity).workersPerProcess).toEqual([1]);
    expect(planProcessPool(4, Number.NaN).workersPerProcess).toEqual([4]);
    expect(planProcessPool(4, Infinity).workersPerProcess).toEqual([4]);
    expect(planProcessPool(4, Infinity).maxWorkersPerProcess).toBe(DEFAULT_MAX_WORKERS_PER_PROCESS);
    expect(planProcessPool(4, Number.NEGATIVE_INFINITY).maxWorkersPerProcess).toBe(1);
    expect(planProcessPool(4, undefined, 0).workersPerProcess).toEqual([4]);
    expect(planProcessPool(4, undefined, Number.NaN).workersPerProcess).toEqual([4]);
  });

  it("gives out every worker, evenly and within the limit, for 1 to 64 workers", () => {
    for (let workers = 1; workers <= 64; workers++) {
      const { workersPerProcess, processCount } = planProcessPool(workers);
      expect(workersPerProcess).toHaveLength(processCount);
      expect(workersPerProcess.reduce((a, b) => a + b, 0)).toBe(workers);
      expect(Math.max(...workersPerProcess)).toBeLessThanOrEqual(DEFAULT_MAX_WORKERS_PER_PROCESS);
      expect(Math.max(...workersPerProcess) - Math.min(...workersPerProcess)).toBeLessThanOrEqual(
        1,
      );
    }
  });
});
