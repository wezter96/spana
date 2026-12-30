import { describe, expect, test } from "bun:test";
import { openSqliteDb, SlotDbManager, type SqliteDb } from "./sqlite-store.js";

function createItemsTable(db: SqliteDb): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS "_spana_res_items" (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  );
}

function insertItem(db: SqliteDb, id: string, data: string, createdAt = 1, updatedAt = 1): void {
  db.run('INSERT INTO "_spana_res_items" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)', [
    id,
    data,
    createdAt,
    updatedAt,
  ]);
}

describe("openSqliteDb", () => {
  test("executes exact CRUD, parameter, and missing-row contracts", () => {
    const db = openSqliteDb();
    try {
      expect(db.backend).toBe("bun:sqlite");
      createItemsTable(db);
      expect(
        db.run(
          'INSERT INTO "_spana_res_items" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)',
          ["one", '{"value":1}', 10, 11],
        ),
      ).toEqual({ changes: 1 });
      insertItem(db, "two", '{"value":2}', 20, 21);

      expect(db.get('SELECT * FROM "_spana_res_items" WHERE id = ?', ["one"])).toEqual({
        id: "one",
        data: '{"value":1}',
        created_at: 10,
        updated_at: 11,
      });
      expect(db.get('SELECT * FROM "_spana_res_items" WHERE id = ?', ["missing"])).toBeNull();
      expect(db.all('SELECT id FROM "_spana_res_items" ORDER BY id')).toEqual([
        { id: "one" },
        { id: "two" },
      ]);
      expect(
        db.run('UPDATE "_spana_res_items" SET data = ?, updated_at = ? WHERE id = ?', [
          '{"value":3}',
          12,
          "one",
        ]),
      ).toEqual({ changes: 1 });
      expect(
        db.get('SELECT data, updated_at FROM "_spana_res_items" WHERE id = ?', ["one"]),
      ).toEqual({
        data: '{"value":3}',
        updated_at: 12,
      });
      expect(db.run('DELETE FROM "_spana_res_items" WHERE id = ?', ["one"])).toEqual({
        changes: 1,
      });
      expect(db.run('DELETE FROM "_spana_res_items" WHERE id = ?', ["one"])).toEqual({
        changes: 0,
      });
    } finally {
      db.close();
    }
  });

  test("serializes and restores an isolated binary snapshot", () => {
    const source = openSqliteDb();
    const restored = openSqliteDb();
    try {
      createItemsTable(source);
      insertItem(source, "snap", '{"nested":[1,2]}', 30, 31);
      const bytes = source.serialize();
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.length).toBeGreaterThan(0);

      createItemsTable(restored);
      insertItem(restored, "stale", "{}", 1, 1);
      restored.restore(bytes);
      expect(restored.get('SELECT * FROM "_spana_res_items" WHERE id = ?', ["snap"])).toEqual({
        id: "snap",
        data: '{"nested":[1,2]}',
        created_at: 30,
        updated_at: 31,
      });
      expect(restored.get('SELECT * FROM "_spana_res_items" WHERE id = ?', ["stale"])).toBeNull();

      insertItem(source, "after-snapshot", "{}", 40, 40);
      restored.restore(bytes);
      expect(
        restored.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["after-snapshot"]),
      ).toBeNull();
    } finally {
      source.close();
      restored.close();
    }
  });
});

describe("SlotDbManager", () => {
  test("initializes once from the base snapshot and isolates worker slots", () => {
    let initCount = 0;
    const manager = new SlotDbManager((db) => {
      initCount += 1;
      createItemsTable(db);
      insertItem(db, "seed", '{"seed":true}', 1, 1);
    });
    try {
      const first = manager.getSlot();
      const worker = manager.getSlot("worker-0");
      expect(initCount).toBe(1);
      expect(first).toBe(manager.getSlot());
      expect(worker).toBe(manager.getSlot("worker-0"));
      expect(worker).not.toBe(first);
      expect(manager.listSlots()).toEqual(["default", "worker-0"]);

      insertItem(worker, "worker-only", "{}", 2, 2);
      expect(
        worker.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["worker-only"]),
      ).toMatchObject({
        id: "worker-only",
      });
      expect(
        first.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["worker-only"]),
      ).toBeNull();
    } finally {
      manager.closeAll();
    }
  });

  test("resets slots to the base seed and restores named snapshots exactly", () => {
    const manager = new SlotDbManager((db) => {
      createItemsTable(db);
      insertItem(db, "seed", "{}", 1, 1);
    });
    try {
      const db = manager.getSlot();
      insertItem(db, "before-snapshot", '{"version":1}', 2, 2);
      manager.snapshot("checkpoint");
      insertItem(db, "after-snapshot", "{}", 3, 3);
      expect(manager.hasSnapshot("checkpoint")).toBe(true);
      expect(manager.restore("missing")).toBe(false);

      expect(manager.restore("checkpoint")).toBe(true);
      expect(
        db.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["before-snapshot"]),
      ).toMatchObject({
        id: "before-snapshot",
      });
      expect(
        db.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["after-snapshot"]),
      ).toBeNull();

      insertItem(db, "dirty", "{}", 4, 4);
      manager.resetSlot();
      expect(db.all('SELECT id FROM "_spana_res_items" ORDER BY id')).toEqual([{ id: "seed" }]);

      const worker = manager.getSlot("worker-1");
      expect(manager.restore("checkpoint", "worker-1")).toBe(true);
      expect(
        worker.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["before-snapshot"]),
      ).toMatchObject({
        id: "before-snapshot",
      });
      expect(worker.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["dirty"])).toBeNull();
    } finally {
      manager.closeAll();
    }
  });
});
