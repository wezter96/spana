import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { createApiEmulator } from "./api-emulator.js";

const filteredText = fc.stringMatching(/^[A-Za-z0-9 _%&=+.-]{0,12}$/);

const rowsArbitrary = fc
  .array(
    fc.record({
      title: filteredText,
      score: fc.integer(),
      done: fc.boolean(),
    }),
    { maxLength: 8 },
  )
  .map((rows) => rows.map((row, index) => ({ id: `row-${index}`, ...row })));

describe("api emulator filtering laws", () => {
  test("field filters and pagination are exact for arbitrary rows and boundaries", async () => {
    await fc.assert(
      fc.asyncProperty(
        rowsArbitrary,
        filteredText,
        fc.boolean(),
        fc.integer({ min: -2, max: 12 }),
        fc.option(fc.integer({ min: -2, max: 12 }), { nil: null }),
        async (rows, arbitraryNeedle, useExistingTitle, offset, limit) => {
          const api = createApiEmulator({
            resources: {
              todos: {
                seed: rows,
                permissions: { list: ["member"] },
              },
            },
          });
          try {
            const first = rows[0];
            const needle = useExistingTitle && first ? first.title : arbitraryNeedle;
            const query = new URLSearchParams({
              title: needle,
              offset: String(offset),
            });
            if (limit !== null) query.set("limit", String(limit));
            const response = await api.handleRequest({
              method: "GET",
              url: `http://emulator.test/api/todos?${query.toString()}`,
              headers: { "x-test-role": "member" },
            });
            expect(response.status).toBe(200);

            const filtered = rows.filter((row) => row.title === needle);
            const start = Math.max(0, offset);
            const expected =
              limit === null
                ? start > 0
                  ? filtered.slice(start)
                  : filtered
                : filtered.slice(start, start + Math.max(0, limit));
            const actual: unknown = await response.json();
            expect(actual).toEqual(expected);
          } finally {
            await api.close();
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});
