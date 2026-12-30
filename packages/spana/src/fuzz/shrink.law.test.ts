import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { shrinkFailingTrace } from "./shrink.js";

function isSubsequence(sub: readonly number[], full: readonly number[]): boolean {
  let i = 0;
  for (const item of full) {
    if (item === sub[i]) {
      i++;
      if (i === sub.length) return true;
    }
  }
  return sub.length === 0;
}

describe("shrinkFailingTrace laws", () => {
  test("shrunk trace is a 1-minimal reproducing subsequence for monotone failure sets", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 12 }), { minLength: 1, maxLength: 24 }),
        fc.array(fc.integer({ min: 0, max: 12 }), { minLength: 1, maxLength: 3 }),
        async (trace, needle) => {
          const uniqueNeedle = [...new Set(needle)];
          const fails = (candidate: readonly number[]) =>
            uniqueNeedle.every((token) => candidate.includes(token));
          if (!fails(trace)) return;

          const res = await shrinkFailingTrace(trace, fails, { maxAttempts: 500 });
          expect(res.reason).toBe("minimal");
          expect(isSubsequence(res.shrunk, trace)).toBe(true);
          expect(fails(res.shrunk)).toBe(true);
          for (let i = 0; i < res.shrunk.length; i++) {
            const without = [...res.shrunk.slice(0, i), ...res.shrunk.slice(i + 1)];
            expect(fails(without)).toBe(false);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
