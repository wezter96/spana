import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createCdpProfiler } from "./cdp-trace.js";

const sampleValue = fc.oneof(
  fc.integer({ min: -100, max: 1000 }),
  fc.double({ min: -100, max: 1000, noNaN: true }),
  fc.string(),
  fc.constant(null),
  fc.constant(undefined),
  fc.constant(Number.POSITIVE_INFINITY),
);

const validNumbers = (values: unknown[]) =>
  values.filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );

describe("CDP trace payload laws", () => {
  test("only genuine non-negative finite numbers count as frame and long-task samples", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(sampleValue, { maxLength: 30 }),
        fc.array(sampleValue, { maxLength: 30 }),
        async (deltas, longTasks) => {
          const evaluations: string[] = [];
          const profiler = createCdpProfiler({
            evaluate: async (expression) => {
              evaluations.push(expression);
              return evaluations.length === 1 ? true : { deltas, span: 0, longTasks, heap: 0 };
            },
          });

          await profiler.start();
          const report = await profiler.stop();

          expect(report.frames?.total).toBe(validNumbers(deltas).length);
          expect(report.cpu?.longTasks).toBe(validNumbers(longTasks).length);
        },
      ),
    );
  });
});
