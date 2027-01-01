import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { openMemoryFallbackDb } from "./sqlite-store.js";

const snapshotRow = fc.record({
  id: fc.string(),
  data: fc.string().map((value) => JSON.stringify(value)),
  created_at: fc.integer(),
  updated_at: fc.integer(),
});

describe("sqlite snapshot laws", () => {
  test("memory snapshot restore preserves the last row for every exact id", () => {
    fc.assert(
      fc.property(fc.array(snapshotRow, { maxLength: 30 }), (rows) => {
        const db = openMemoryFallbackDb();
        try {
          db.restore(new TextEncoder().encode(JSON.stringify({ _spana_res_items: rows })));
          const expected = new Map(rows.map((row) => [row.id, row]));
          expect(db.all('SELECT data FROM "_spana_res_items"')).toEqual([...expected.values()]);

          const snapshot = db.serialize();
          const roundTripped = openMemoryFallbackDb();
          try {
            roundTripped.restore(snapshot);
            expect(roundTripped.all('SELECT data FROM "_spana_res_items"')).toEqual([
              ...expected.values(),
            ]);
          } finally {
            roundTripped.close();
          }
        } finally {
          db.close();
        }
      }),
    );
  });
});
