import { expect, test } from "bun:test";
import fc from "fast-check";
import { bootstrap, pairOrders } from "../../../scripts/bench-ab.ts";

test("each seeded pair runs both sides once, including the warm-up", () => {
  fc.assert(
    fc.property(fc.nat(), (seed) => {
      const orders = pairOrders(seed);
      expect(orders).toEqual(pairOrders(seed));
      expect(orders).toHaveLength(21);
      for (const order of orders) expect(order.toSorted()).toEqual(["base", "current"]);
    }),
  );
});

test("paired resampling keeps constant savings despite round-to-round drift", () => {
  const pairs = [100, 200, 120, 300, 150, 250, 180, 220, 290, 310, 320].map((base) => ({
    base,
    current: base - 20,
  }));
  const result = bootstrap(pairs, 42);
  expect(result.savedMsCI).toEqual({ low: 20, high: 20 });
  expect(result.verdict).toBe("faster");
  expect(result).toEqual(bootstrap(pairs, 42));
});

test("both confidence bounds must clear the relative and absolute floors", () => {
  const compare = (base: number, current: number) =>
    bootstrap(
      Array.from({ length: 11 }, () => ({ base, current })),
      7,
    ).verdict;
  expect(compare(50, 40)).toBe("inconclusive");
  expect(compare(400, 380)).toBe("inconclusive");
  expect(compare(100, 120)).toBe("slower");
  expect(
    bootstrap(
      [80, 125, 70, 130, 95, 120, 80, 125, 70, 130, 95, 120].map((current) => ({
        base: 100,
        current,
      })),
      1,
    ).verdict,
  ).toBe("inconclusive");
});

test("the six-pair bootstrap cannot certify a win or loss on one-sided samples", () => {
  for (const current of [80, 120]) {
    const pairs = Array.from({ length: 6 }, () => ({ base: 100, current }));
    expect(bootstrap(pairs, 42).verdict).toBe("inconclusive");
  }
});

test("a single counterexample still exceeds the tail budget at eleven pairs", () => {
  const pairs = Array.from({ length: 11 }, () => ({ base: 100, current: 80 }));
  pairs[0] = { base: 100, current: 100 };
  expect(bootstrap(pairs, 42).verdict).toBe("inconclusive");
});
