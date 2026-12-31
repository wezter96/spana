import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { uncheckedCast } from "../core/unchecked-generic.js";
import {
  openMemoryFallbackDb,
  openSqliteDb,
  SlotDbManager,
  type SqliteDb,
} from "./sqlite-store.js";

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

describe("memory sqlite fallback", () => {
  test("executes the emulator CRUD and restore contracts without a native sqlite runtime", () => {
    const db = openMemoryFallbackDb();
    try {
      expect(db.backend).toBe("memory");
      createItemsTable(db);
      insertItem(db, "one", '{"value":1}', 10, 11);
      insertItem(db, "two", '{"value":2}', 20, 21);
      expect(db.get('SELECT data FROM "_spana_res_items" WHERE id = ?', ["one"])).toEqual({
        id: "one",
        data: '{"value":1}',
        created_at: 10,
        updated_at: 11,
      });
      expect(db.get('SELECT data FROM "_spana_res_items" WHERE id = ?', ["missing"])).toBeNull();
      expect(db.all('SELECT data FROM "_spana_res_items"')).toEqual([
        { id: "one", data: '{"value":1}', created_at: 10, updated_at: 11 },
        { id: "two", data: '{"value":2}', created_at: 20, updated_at: 21 },
      ]);
      expect(
        db.run('UPDATE "_spana_res_items" SET data = ?, updated_at = ? WHERE id = ?', [
          '{"value":3}',
          12,
          "one",
        ]),
      ).toEqual({ changes: 1 });
      expect(db.get('SELECT data FROM "_spana_res_items" WHERE id = ?', ["one"])).toMatchObject({
        data: '{"value":3}',
        updated_at: 12,
      });
      expect(db.run('DELETE FROM "_spana_res_items" WHERE id = ?', ["two"])).toEqual({
        changes: 1,
      });
      expect(db.run('DELETE FROM "_spana_res_items" WHERE id = ?', ["two"])).toEqual({
        changes: 0,
      });

      const snapshot = db.serialize();
      insertItem(db, "after", "{}", 30, 31);
      db.exec('DELETE FROM "_spana_res_items"');
      insertItem(db, "dirty", "{}", 40, 41);
      db.restore(snapshot);
      expect(db.all('SELECT data FROM "_spana_res_items"')).toEqual([
        { id: "one", data: '{"value":3}', created_at: 10, updated_at: 12 },
      ]);
    } finally {
      db.close();
    }
  });

  test("returned rows are copies isolated from later caller mutation", () => {
    const db = openMemoryFallbackDb();
    try {
      createItemsTable(db);
      insertItem(db, "one", '{"value":1}', 10, 11);
      const row = db.get('SELECT data FROM "_spana_res_items" WHERE id = ?', ["one"]);
      expect(row).toMatchObject({ data: '{"value":1}' });
      if (!row) throw new Error("expected memory row");
      row["data"] = "corrupt";
      row["created_at"] = 99;

      const allRows = db.all('SELECT data FROM "_spana_res_items"');
      expect(allRows[0]).toMatchObject({ data: '{"value":1}' });
      if (!allRows[0]) throw new Error("expected memory rows");
      allRows[0]["data"] = "corrupt-again";

      expect(db.get('SELECT data FROM "_spana_res_items" WHERE id = ?', ["one"])).toEqual({
        id: "one",
        data: '{"value":1}',
        created_at: 10,
        updated_at: 11,
      });
    } finally {
      db.close();
    }
  });

  test("restore ignores malformed tables and rows deterministically", () => {
    const db = openMemoryFallbackDb();
    try {
      createItemsTable(db);
      insertItem(db, "dirty", "{}", 1, 1);
      db.restore(
        new TextEncoder().encode(
          JSON.stringify({
            _spana_res_items: [
              { id: "valid", data: "{}", created_at: 2, updated_at: 3 },
              { id: 42, data: "ignored" },
              "not-a-row",
            ],
            _spana_res_other: "not-rows",
          }),
        ),
      );
      expect(db.all('SELECT data FROM "_spana_res_items"')).toEqual([
        { id: "valid", data: "{}", created_at: 2, updated_at: 3 },
      ]);
    } finally {
      db.close();
    }
  });

  test("restore ignores corrupt rows and invalid table names", () => {
    const db = openMemoryFallbackDb();
    try {
      db.restore(
        new TextEncoder().encode(
          JSON.stringify({
            _spana_res_items: [
              { id: "valid", data: "{}", created_at: 2, updated_at: 3 },
              { id: "corrupt", data: 42, created_at: "bad", updated_at: null },
            ],
            "not-a-resource": [{ id: "invalid", data: "{}", created_at: 1, updated_at: 1 }],
            "_spana_res_bad-hyphen": [{ id: "invalid", data: "{}", created_at: 1, updated_at: 1 }],
          }),
        ),
      );

      expect(db.get('SELECT data FROM "_spana_res_items" WHERE id = ?', ["corrupt"])).toBeNull();
      expect(db.get('SELECT data FROM "_spana_res_items" WHERE id = ?', ["valid"])).toMatchObject({
        id: "valid",
      });
      const serialized = uncheckedCast<Record<string, unknown>>(
        JSON.parse(new TextDecoder().decode(db.serialize())),
      );
      expect(Object.keys(serialized)).toEqual(["_spana_res_items"]);
    } finally {
      db.close();
    }
  });
});

describe("node sqlite fallback", () => {
  let stdout = "";
  let stderr = "";
  let status = 0;

  beforeAll(() => {
    const buildDir = mkdtempSync(join(tmpdir(), "spana-sqlite-node-build-"));
    const bundlePath = join(buildDir, "sqlite-store.mjs");
    try {
      const build = spawnSync(
        "bun",
        [
          "build",
          join(import.meta.dir, "sqlite-store.ts"),
          "--target",
          "node",
          "--outfile",
          bundlePath,
        ],
        { encoding: "utf8" },
      );
      if (build.status !== 0) {
        throw new Error(`sqlite node bundle build failed:\n${build.stderr}`);
      }
      const script = [
        `const { openSqliteDb } = await import(${JSON.stringify(pathToFileURL(bundlePath).href)});`,
        "const db = openSqliteDb();",
        "try {",
        "  db.exec('CREATE TABLE IF NOT EXISTS \"_spana_res_items\" (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)');",
        '  db.run(\'INSERT INTO "_spana_res_items" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)\', ["seed", "{}", 1, 1]);',
        "  const snapshot = db.serialize();",
        '  db.run(\'INSERT INTO "_spana_res_items" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)\', ["after", "{}", 2, 2]);',
        "  db.exec('CREATE TABLE IF NOT EXISTS \"_spana_res_extra\" (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)');",
        '  db.run(\'INSERT INTO "_spana_res_extra" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)\', ["extra", "{}", 3, 3]);',
        "  db.restore(snapshot);",
        "  const result = {",
        "    backend: db.backend,",
        '    seed: db.get(\'SELECT id FROM "_spana_res_items" WHERE id = ?\', ["seed"]),',
        '    after: db.get(\'SELECT id FROM "_spana_res_items" WHERE id = ?\', ["after"]),',
        "    extraRows: db.all('SELECT data FROM \"_spana_res_extra\"'),",
        "  };",
        "  console.log(JSON.stringify(result));",
        "} finally {",
        "  db.close();",
        "}",
      ].join("\n");
      const result = spawnSync("node", ["--no-warnings", "--input-type=module", "-e", script], {
        encoding: "utf8",
      });
      stdout = result.stdout;
      stderr = result.stderr;
      status = result.status ?? 1;
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
    }
  });

  test("restores snapshots by removing rows created afterward in every resource table", () => {
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    const result = uncheckedCast<{
      backend: string;
      seed: unknown;
      after: unknown;
      extraRows: unknown[];
    }>(JSON.parse(stdout.trim()));
    expect(["node:sqlite", "memory"]).toContain(result.backend);
    expect(result.seed).toMatchObject({ id: "seed" });
    expect({ after: result.after, extraRows: result.extraRows }).toEqual({
      after: null,
      extraRows: [],
    });
  });
});

function closeTrackingMemoryDb(closeError?: Error): {
  readonly db: SqliteDb;
  readonly closeCounts: { count: number };
} {
  const inner = openMemoryFallbackDb();
  const closeCounts = { count: 0 };
  return {
    closeCounts,
    db: {
      ...inner,
      close() {
        closeCounts.count += 1;
        if (closeError) throw closeError;
        inner.close();
      },
    },
  };
}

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

  test("initializes later memory slots before restoring their logical base snapshot", () => {
    const events: string[] = [];
    const manager = new SlotDbManager(
      (db) => {
        events.push("init");
        createItemsTable(db);
        insertItem(db, "seed", "{}", 1, 1);
      },
      () => {
        const inner = openMemoryFallbackDb();
        return {
          ...inner,
          restore(bytes) {
            events.push("restore");
            inner.restore(bytes);
          },
        };
      },
    );
    try {
      manager.getSlot();
      const worker = manager.getSlot("worker-memory");
      expect(events).toEqual(["init", "init", "restore"]);
      expect(worker.get('SELECT id FROM "_spana_res_items" WHERE id = ?', ["seed"])).toMatchObject({
        id: "seed",
      });
    } finally {
      manager.closeAll();
    }
  });

  test("closes a newly opened slot when initialization fails", () => {
    const tracking = closeTrackingMemoryDb();
    const manager = new SlotDbManager(
      () => {
        throw new Error("seed failed");
      },
      () => tracking.db,
    );

    expect(() => manager.getSlot()).toThrow("seed failed");
    expect(tracking.closeCounts.count).toBe(1);
    expect(manager.listSlots()).toEqual([]);
  });

  test("closeAll cleans every slot and clears manager state even when one close fails", () => {
    const closeError = new Error("close failed");
    const first = closeTrackingMemoryDb(closeError);
    const second = closeTrackingMemoryDb();
    const queue = [first.db, second.db];
    const manager = new SlotDbManager(
      (db) => {
        createItemsTable(db);
      },
      () => {
        const next = queue.shift();
        if (!next) throw new Error("unexpected extra slot");
        return next;
      },
    );
    manager.getSlot();
    manager.getSlot("worker-close");
    manager.snapshot("before-close");

    expect(() => manager.closeAll()).toThrow("close failed");
    expect(first.closeCounts.count).toBe(1);
    expect(second.closeCounts.count).toBe(1);
    expect(manager.listSlots()).toEqual([]);
    expect(manager.hasSnapshot("before-close")).toBe(false);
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
