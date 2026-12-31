import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { cacheableLifetimeMs, lowerHeaders } from "./cdp-static-cache.js";

const url = "http://app.test/asset.js";
const now = Date.parse("2026-01-01T00:00:00Z");
const lifetimeFor = (headers: Record<string, string>) =>
  cacheableLifetimeMs({ status: 200, headers: lowerHeaders(headers), url }, now);

describe("static-cache freshness laws", () => {
  test("positive max-age freshness is bounded exactly by nonnegative age", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        (maxAge, age) => {
          expect(lifetimeFor({ "cache-control": `max-age=${maxAge}`, age: String(age) })).toBe(
            Math.max(0, maxAge - age) * 1000,
          );
        },
      ),
    );
  });

  test("response revalidation and privacy directives always dominate freshness", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("no-store", "no-cache", "private"),
        fc.integer({ min: 1, max: 100_000 }),
        fc.boolean(),
        (directive, maxAge, uppercase) => {
          const name = uppercase ? directive.toUpperCase() : directive;
          expect(lifetimeFor({ "cache-control": `${name}, max-age=${maxAge}` })).toBe(0);
        },
      ),
    );
  });

  test("duplicate header merging is order-preserving and case-insensitive", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.constantFrom("X-Test", "x-test", "Set-Cookie", "set-cookie"),
            fc.string({ maxLength: 20 }),
          ),
          { minLength: 1, maxLength: 20 },
        ),
        (entries) => {
          const merged = lowerHeaders(entries.map(([name, value]) => ({ name, value })));
          const oracle = new Map<string, string>();
          for (const [rawName, value] of entries) {
            const name = rawName.toLowerCase();
            const prior = oracle.get(name);
            oracle.set(
              name,
              prior === undefined
                ? value
                : `${prior}${name === "set-cookie" ? "\n" : ", "}${value}`,
            );
          }
          expect(merged).toEqual(Object.fromEntries(oracle));
        },
      ),
    );
  });
});
