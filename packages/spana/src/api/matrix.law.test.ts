import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { expandMatrixCases, type MatrixCase, type MatrixAxes } from "./matrix.js";

const axisValues = fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 3 });
const axesArb = fc
  .array(fc.tuple(fc.stringMatching(/^axis[a-z]$/), axisValues), { minLength: 1, maxLength: 4 })
  .map((entries) => Object.fromEntries(entries))
  .filter((axes) => Object.keys(axes).length > 0);

function pairsCovered(cases: Array<MatrixCase<MatrixAxes>>, keys: string[]): Set<string> {
  const covered = new Set<string>();
  for (const c of cases) {
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        covered.add(
          `${keys[i]}=${String(c[keys[i] ?? ""])}|${keys[j]}=${String(c[keys[j] ?? ""])}`,
        );
      }
    }
  }
  return covered;
}

describe("matrix expansion laws", () => {
  test("law: pairwise covers every valid value pair present in the cartesian candidates", () => {
    fc.assert(
      fc.property(axesArb, (axes) => {
        const keys = Object.keys(axes);
        if (keys.length < 3) return;
        const cartesian = expandMatrixCases(axes, {});
        const pairwise = expandMatrixCases(axes, { strategy: "pairwise" });
        const required = pairsCovered(cartesian, keys);
        const covered = pairsCovered(pairwise, keys);
        for (const pair of required) {
          expect(covered.has(pair)).toBe(true);
        }
      }),
      { numRuns: 60 },
    );
  });

  test("law: pairwise output is a duplicate-free subset of the filtered cartesian cases", () => {
    fc.assert(
      fc.property(axesArb, (axes) => {
        const cartesian = expandMatrixCases(axes, {});
        const pairwise = expandMatrixCases(axes, { strategy: "pairwise" });
        const cartesianKeys = new Set(cartesian.map((c) => JSON.stringify(c)));
        const seen = new Set<string>();
        for (const c of pairwise) {
          const key = JSON.stringify(c);
          expect(cartesianKeys.has(key)).toBe(true);
          expect(seen.has(key)).toBe(false);
          seen.add(key);
        }
      }),
      { numRuns: 60 },
    );
  });

  test("law: cartesian count is the exact product of axis lengths and cases are unique", () => {
    fc.assert(
      fc.property(axesArb, (axes) => {
        const deduped: MatrixAxes = Object.fromEntries(
          Object.entries(axes).map(([k, values]) => [k, Array.from(new Set(values))]),
        );
        const expected = Object.values(deduped).reduce((n, values) => n * values.length, 1);
        const cases = expandMatrixCases(deduped, {});
        expect(cases.length).toBe(expected);
        expect(new Set(cases.map((c) => JSON.stringify(c))).size).toBe(cases.length);
      }),
      { numRuns: 60 },
    );
  });

  test("law: where and exclude predicates are applied to every emitted case", () => {
    fc.assert(
      fc.property(axesArb, fc.integer({ min: 0, max: 4 }), (axes, threshold) => {
        const keys = Object.keys(axes);
        const first = keys[0];
        if (!first) return;
        const cases = expandMatrixCases(axes, {
          where: (c) => typeof c[first] === "number" && c[first] >= 0,
          exclude: (c) => c[first] === threshold,
        });
        for (const c of cases) {
          expect(c[first] === threshold).toBe(false);
        }
      }),
      { numRuns: 40 },
    );
  });

  test("law: pairwise never emits more cases than cartesian", () => {
    fc.assert(
      fc.property(axesArb, (axes) => {
        const cartesian = expandMatrixCases(axes, {});
        const pairwise = expandMatrixCases(axes, { strategy: "pairwise" });
        expect(pairwise.length).toBeLessThanOrEqual(cartesian.length);
      }),
      { numRuns: 40 },
    );
  });
});
