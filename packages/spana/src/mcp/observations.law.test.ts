import { test, expect } from "bun:test";
import fc from "fast-check";
import { ObservationHistory } from "./observations.js";

test("applying each delta recovers exactly the displayed rows, including duplicates", () => {
  fc.assert(
    fc.property(
      fc.array(fc.array(fc.constantFrom("a", "b", "c", "δ", "__proto__"), { maxLength: 20 }), {
        minLength: 2,
      }),
      (screens) => {
        const history = new ObservationHistory();
        const rows = new Map<number, string>();
        let order: number[] = [];
        for (const lines of screens) {
          const update = history.observe({ lines, head: [], tail: [] }, "delta");
          if ("elements" in update) {
            rows.clear();
            for (const row of update.elements) rows.set(row.ref, row.line);
            order = update.elements.map((row) => row.ref);
          } else {
            for (const ref of update.removed ?? []) rows.delete(ref);
            for (const row of update.upsert ?? []) rows.set(row.ref, row.line);
            order = update.order ?? order.filter((ref) => rows.has(ref));
          }
          expect(rows.size).toBe(lines.length);
          expect(order.map((ref) => rows.get(ref))).toEqual(lines);
        }
      },
    ),
  );
});
