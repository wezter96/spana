import { expect, test } from "bun:test";
import fc from "fast-check";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { assertProfileBudget } from "./index.js";
import type { ProfileBudget, ProfileReport } from "./types.js";

const budgetKeys = [
  "maxJankPercent",
  "maxP95FrameMs",
  "minFps",
  "maxJsHeapMb",
  "maxRssMb",
  "maxLongTasks",
  "maxLongTaskMs",
] as const;

const report = (): ProfileReport => ({
  source: "cdp",
  platform: "web",
  startedAtMs: 0,
  durationMs: 1,
});

function withinBudget(input: ProfileReport, budget: ProfileBudget): boolean {
  try {
    assertProfileBudget(input, budget);
    return true;
  } catch {
    return false;
  }
}

test("non-finite limits are invalid for every public budget key", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...budgetKeys),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
      (key, limit) => {
        const budget = uncheckedCast<ProfileBudget>({ [key]: limit });
        expect(() => assertProfileBudget(report(), budget)).toThrow(
          `${key} must be a finite number`,
        );
      },
    ),
  );
});

test("maximum budgets pass exactly at their boundary and fail non-finite actuals", () => {
  fc.assert(
    fc.property(
      fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
      fc.oneof(
        fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.constant(Number.NaN),
        fc.constant(Number.POSITIVE_INFINITY),
      ),
      (limit, actual) => {
        const input = {
          ...report(),
          frames: {
            total: 1,
            janky: 0,
            jankPercent: actual,
            fps: 60,
            p50Ms: 1,
            p90Ms: 1,
            p95Ms: 1,
            p99Ms: 1,
          },
        };
        expect(withinBudget(input, { maxJankPercent: limit })).toBe(
          Number.isFinite(actual) && actual <= limit,
        );
      },
    ),
  );
});

test("minimum budgets pass exactly at their boundary and fail non-finite actuals", () => {
  fc.assert(
    fc.property(
      fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
      fc.oneof(
        fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.constant(Number.NaN),
        fc.constant(Number.NEGATIVE_INFINITY),
      ),
      (limit, actual) => {
        const input = {
          ...report(),
          frames: {
            total: 1,
            janky: 0,
            jankPercent: 0,
            fps: actual,
            p50Ms: 1,
            p90Ms: 1,
            p95Ms: 1,
            p99Ms: 1,
          },
        };
        expect(withinBudget(input, { minFps: limit })).toBe(
          Number.isFinite(actual) && actual >= limit,
        );
      },
    ),
  );
});
