import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { addStepTiming, withStepTimings } from "./step-timing.js";

describe("step timing laws", () => {
  test("nonnegative samples accumulate exactly into own timing properties", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.tuple(
            fc.string({ maxLength: 16 }),
            fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
          ),
          { maxLength: 8 },
        ),
        async (samples) => {
          const timings: Record<string, number> = {};
          await withStepTimings(async () => {
            for (const [phase, ms] of samples) addStepTiming(phase, ms);
          }, timings);

          const expected = new Map<string, number>();
          for (const [phase, ms] of samples) {
            expected.set(phase, Math.round(((expected.get(phase) ?? 0) + ms) * 10) / 10);
          }

          expect(Object.getOwnPropertyNames(timings).toSorted()).toEqual(
            [...expected.keys()].toSorted(),
          );
          for (const [phase, value] of expected) {
            expect(Object.getOwnPropertyDescriptor(timings, phase)?.value).toBe(value);
          }
        },
      ),
    );
  });
});
