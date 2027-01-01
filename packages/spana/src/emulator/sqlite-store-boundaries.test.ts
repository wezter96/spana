import { describe, expect, test } from "bun:test";
import { openMemoryFallbackDb, openSqliteDb, SlotDbManager } from "./sqlite-store.js";

const CREATE =
  'CREATE TABLE IF NOT EXISTS "_spana_res_items" (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)';
const INSERT =
  'INSERT INTO "_spana_res_items" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)';
const UPDATE = 'UPDATE "_spana_res_items" SET data = ?, updated_at = ? WHERE id = ?';
const DELETE_ONE = 'DELETE FROM "_spana_res_items" WHERE id = ?';
const GET = 'SELECT * FROM "_spana_res_items" WHERE id = ?';
const ALL = 'SELECT * FROM "_spana_res_items"';

function insertRow(db: ReturnType<typeof openMemoryFallbackDb>, id: string, data: string): void {
  db.run(INSERT, [id, data, 1, 2]);
}

describe("openMemoryFallbackDb CRUD boundaries", () => {
  test("insert then get returns the row with exact fields", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", '{"x":1}');
    expect(db.get(GET, ["a"])).toEqual({ id: "a", data: '{"x":1}', created_at: 1, updated_at: 2 });
  });

  test("missing rows yield null and empty arrays", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    expect(db.get(GET, ["nope"])).toBeNull();
    expect(db.all(ALL)).toEqual([]);
  });

  test("update of a missing id changes nothing and reports zero", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    expect(db.run(UPDATE, ["{}", 9, "ghost"])).toEqual({ changes: 0 });
  });

  test("update preserves created_at and rewrites data and updated_at only", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "v1");
    expect(db.run(UPDATE, ["v2", 99, "a"])).toEqual({ changes: 1 });
    expect(db.get(GET, ["a"])).toEqual({ id: "a", data: "v2", created_at: 1, updated_at: 99 });
  });

  test("delete reports exact change counts", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "v");
    expect(db.run(DELETE_ONE, ["a"])).toEqual({ changes: 1 });
    expect(db.run(DELETE_ONE, ["a"])).toEqual({ changes: 0 });
    expect(db.get(GET, ["a"])).toBeNull();
  });

  test("insert overwrites an existing id", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "v1");
    insertRow(db, "a", "v2");
    expect(db.get(GET, ["a"])?.data).toBe("v2");
    expect(db.all(ALL).length).toBe(1);
  });

  test("statements about unknown or absent tables change nothing", () => {
    const db = openMemoryFallbackDb();
    expect(db.run("INSERT INTO nowhere VALUES (1)", [])).toEqual({ changes: 0 });
    expect(db.run(INSERT, ["x", "{}", 1, 2])).toEqual({ changes: 1 });
    expect(db.get(GET, ["x"])).not.toBeNull();
  });

  test("non-string data params fall back to empty object json", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    db.run(INSERT, ["a", null, 1, 2]);
    expect(db.get(GET, ["a"])?.data).toBe("{}");
  });

  test("DELETE FROM without WHERE clears the whole table", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "1");
    insertRow(db, "b", "2");
    db.exec('DELETE FROM "_spana_res_items"');
    expect(db.all(ALL)).toEqual([]);
  });

  test("sql with leading whitespace still dispatches", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    db.run(
      '  INSERT INTO "_spana_res_items" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ["w", "v", 1, 2],
    );
    expect(db.get(GET, ["w"])?.data).toBe("v");
  });

  test("unrelated tables stay isolated", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    db.exec(
      'CREATE TABLE IF NOT EXISTS "_spana_res_other" (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
    );
    insertRow(db, "a", "items");
    db.run(
      'INSERT INTO "_spana_res_other" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)',
      ["a", "other", 1, 2],
    );
    expect(db.all(ALL).length).toBe(1);
    expect(db.all(ALL)[0]?.data).toBe("items");
  });
});

describe("openMemoryFallbackDb snapshot boundaries", () => {
  test("serialize/restore round-trips every row", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "1");
    insertRow(db, "b", "2");
    const snap = db.serialize();
    db.run(DELETE_ONE, ["a"]);
    insertRow(db, "c", "3");
    db.restore(snap);
    expect(
      db
        .all(ALL)
        .map((r) => r.id)
        .toSorted((x, y) => String(x).localeCompare(String(y))),
    ).toEqual(["a", "b"]);
  });

  test("restore clears rows that did not exist at snapshot time", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    const snap = db.serialize();
    insertRow(db, "late", "x");
    db.restore(snap);
    expect(db.get(GET, ["late"])).toBeNull();
  });

  test("malformed snapshot bytes throw and leave data intact", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "1");
    expect(() => db.restore(new TextEncoder().encode("{broken"))).toThrow();
    expect(db.get(GET, ["a"])).not.toBeNull();
  });

  test("non-object json snapshots are ignored without clearing", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "1");
    db.restore(new TextEncoder().encode("[1,2]"));
    expect(db.get(GET, ["a"])).not.toBeNull();
  });

  test("close wipes all tables", () => {
    const db = openMemoryFallbackDb();
    db.exec(CREATE);
    insertRow(db, "a", "1");
    db.close();
    expect(db.all(ALL)).toEqual([]);
  });
});

describe("SlotDbManager isolation contracts", () => {
  function seed(db: {
    exec(sql: string): void;
    run(sql: string, params?: readonly (string | number | null)[]): unknown;
  }): void {
    db.exec(CREATE);
    db.run(INSERT, ["seeded", "base", 1, 1]);
  }

  test("the first slot seeds and later slots inherit the base snapshot", () => {
    const mgr = new SlotDbManager(seed);
    const dflt = mgr.getSlot("default");
    expect(dflt.get(GET, ["seeded"])).not.toBeNull();
    const worker = mgr.getSlot("worker-0");
    expect(worker.get(GET, ["seeded"])).not.toBeNull();
    mgr.closeAll();
  });

  test("mutations in one slot never leak into another", () => {
    const mgr = new SlotDbManager(seed);
    const a = mgr.getSlot("worker-0");
    const b = mgr.getSlot("worker-1");
    a.run(INSERT, ["only-a", "x", 1, 1]);
    expect(a.get(GET, ["only-a"])).not.toBeNull();
    expect(b.get(GET, ["only-a"])).toBeNull();
    mgr.closeAll();
  });

  test("resetSlot restores the base seed state", () => {
    const mgr = new SlotDbManager(seed);
    const db = mgr.getSlot("default");
    db.run(INSERT, ["extra", "x", 1, 1]);
    db.run(DELETE_ONE, ["seeded"]);
    mgr.resetSlot("default");
    expect(db.get(GET, ["extra"])).toBeNull();
    expect(db.get(GET, ["seeded"])).not.toBeNull();
    mgr.closeAll();
  });

  test("named snapshots round-trip and unknown names return false", () => {
    const mgr = new SlotDbManager(seed);
    const db = mgr.getSlot("default");
    db.run(INSERT, ["v1", "x", 1, 1]);
    mgr.snapshot("s1");
    db.run(DELETE_ONE, ["v1"]);
    expect(mgr.hasSnapshot("s1")).toBe(true);
    expect(mgr.restore("missing")).toBe(false);
    expect(mgr.restore("s1")).toBe(true);
    expect(db.get(GET, ["v1"])).not.toBeNull();
    mgr.closeAll();
  });

  test("getSlot is idempotent per id and listSlots reflects creation order", () => {
    const mgr = new SlotDbManager(seed);
    expect(mgr.getSlot("default")).toBe(mgr.getSlot("default"));
    mgr.getSlot("worker-0");
    expect(mgr.listSlots()).toEqual(["default", "worker-0"]);
    mgr.closeAll();
  });

  test("closeAll drops every slot and snapshot", () => {
    const mgr = new SlotDbManager(seed);
    mgr.getSlot("default");
    mgr.snapshot("s1");
    mgr.closeAll();
    expect(mgr.listSlots()).toEqual([]);
    expect(mgr.hasSnapshot("s1")).toBe(false);
  });
});

describe("openSqliteDb backend behavior", () => {
  test("whichever backend opens supports the full CRUD surface", () => {
    const db = openSqliteDb();
    db.exec(CREATE);
    db.run(INSERT, ["a", '{"x":1}', 1, 2]);
    expect(db.get(GET, ["a"])?.data).toBe('{"x":1}');
    expect(db.run(UPDATE, ["v2", 9, "a"]).changes).toBe(1);
    expect(db.get(GET, ["a"])?.data).toBe("v2");
    expect(db.run(DELETE_ONE, ["a"]).changes).toBe(1);
    expect(db.get(GET, ["a"])).toBeNull();
    db.close();
  });

  test("serialize/restore round-trips across the real backend", () => {
    const db = openSqliteDb();
    db.exec(CREATE);
    db.run(INSERT, ["snap", "data", 1, 2]);
    const snap = db.serialize();
    db.run(DELETE_ONE, ["snap"]);
    expect(db.get(GET, ["snap"])).toBeNull();
    db.restore(snap);
    expect(db.get(GET, ["snap"])?.data).toBe("data");
    db.close();
  });
});
