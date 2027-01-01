import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { planProcessPool } from "./process-plan.js";

describe("planProcessPool laws", () => {
  test("automatic plans partition every worker evenly within the process limit", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 128 }),
        fc.integer({ min: 1, max: 16 }),
        (workers, maxWorkersPerProcess) => {
          const plan = planProcessPool(workers, maxWorkersPerProcess);
          expect(plan.workersPerProcess).toHaveLength(plan.processCount);
          expect(plan.workersPerProcess.reduce((sum, count) => sum + count, 0)).toBe(workers);
          expect(Math.min(...plan.workersPerProcess)).toBeGreaterThanOrEqual(1);
          expect(Math.max(...plan.workersPerProcess)).toBeLessThanOrEqual(maxWorkersPerProcess);
          expect(
            Math.max(...plan.workersPerProcess) - Math.min(...plan.workersPerProcess),
          ).toBeLessThanOrEqual(1);
        },
      ),
    );
  });

  test("explicit process counts never create empty processes and remain evenly partitioned", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 128 }),
        fc.integer({ min: 1, max: 128 }),
        (workers, explicitProcesses) => {
          const plan = planProcessPool(workers, 1, explicitProcesses);
          expect(plan.processCount).toBe(Math.min(workers, explicitProcesses));
          expect(plan.workersPerProcess).toHaveLength(plan.processCount);
          expect(plan.workersPerProcess.reduce((sum, count) => sum + count, 0)).toBe(workers);
          expect(Math.min(...plan.workersPerProcess)).toBeGreaterThanOrEqual(1);
          expect(
            Math.max(...plan.workersPerProcess) - Math.min(...plan.workersPerProcess),
          ).toBeLessThanOrEqual(1);
        },
      ),
    );
  });
});
