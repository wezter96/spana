import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { missingResults } from "./result-invariant.js";

const platform = fc.constantFrom("web" as const, "android" as const);
const name = fc
  .array(fc.constantFrom("a", "b", "\0", "é"), { maxLength: 6 })
  .map((chars) => chars.join(""));
const row = fc.record({ name, platform });

function keyOf(nameValue: string, platformValue: string): string {
  return `${platformValue}\0${nameValue}`;
}

test("missingResults is exactly the expected-minus-result multiset", () => {
  fc.assert(
    fc.property(
      fc.array(row, { maxLength: 20 }),
      fc.array(row, { maxLength: 20 }),
      (expectedRows, resultRows) => {
        const expected = expectedRows.map((rowValue) => ({
          flow: { name: rowValue.name, config: {} },
          platform: rowValue.platform,
        }));
        const missing = missingResults(expected, resultRows, () => "worker vanished");

        const expectedCounts = new Map<string, number>();
        for (const rowValue of expectedRows) {
          const key = keyOf(rowValue.name, rowValue.platform);
          expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
        }
        const resultCounts = new Map<string, number>();
        for (const rowValue of resultRows) {
          const key = keyOf(rowValue.name, rowValue.platform);
          resultCounts.set(key, (resultCounts.get(key) ?? 0) + 1);
        }

        const actualCounts = new Map<string, number>();
        for (const result of missing) {
          const key = keyOf(result.name, result.platform);
          actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1);
          expect(result.status).toBe("failed");
          expect(result.error?.message).toContain("worker vanished");
        }
        for (const [key, expectedCount] of expectedCounts) {
          const resultCount = resultCounts.get(key) ?? 0;
          expect(actualCounts.get(key) ?? 0).toBe(Math.max(0, expectedCount - resultCount));
        }
        expect(missing).toHaveLength(
          [...expectedCounts].reduce(
            (sum, [key, count]) => sum + Math.max(0, count - (resultCounts.get(key) ?? 0)),
            0,
          ),
        );
      },
    ),
  );
});
