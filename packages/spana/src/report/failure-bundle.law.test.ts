import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { findNearbySelectors } from "./failure-bundle.js";

function oracleLevenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  let current = Array.from({ length: b.length + 1 }, () => 0);
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      current[j] =
        a[i - 1] === b[j - 1]
          ? (previous[j - 1] ?? 0)
          : 1 + Math.min(previous[j] ?? 0, current[j - 1] ?? 0, previous[j - 1] ?? 0);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length] ?? 0;
}

const identifier = fc.stringMatching(/^[A-Za-z0-9_-]{1,16}$/);

describe("failure bundle nearby selector laws", () => {
  test("a lone candidate appears exactly when substring or edit-distance rules include it", () => {
    fc.assert(
      fc.property(identifier, identifier, (attempted, candidate) => {
        const target = attempted.toLowerCase();
        const lowered = candidate.toLowerCase();
        const hierarchy = JSON.stringify({ id: candidate, children: [] });
        const expected =
          lowered === target
            ? []
            : lowered.includes(target) ||
                target.includes(lowered) ||
                oracleLevenshtein(target, lowered) <= 5
              ? [candidate]
              : [];
        expect(findNearbySelectors({ testID: attempted }, hierarchy)).toEqual(expected);
      }),
    );
  });
});
