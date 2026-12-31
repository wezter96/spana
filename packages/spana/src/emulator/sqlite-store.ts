import { createRequire } from "node:module";
import { Option, Schema } from "effect";
import { isRecord } from "../core/type-guards.js";

export type SqlPrimitive = string | number | bigint | Uint8Array | null;
export type SqlRow = Record<string, unknown>;

export interface SqliteDb {
  readonly backend: "bun:sqlite" | "node:sqlite" | "memory";
  exec(sql: string): void;
  run(sql: string, params?: readonly SqlPrimitive[]): { changes: number };
  get(sql: string, params?: readonly SqlPrimitive[]): SqlRow | null;
  all(sql: string, params?: readonly SqlPrimitive[]): SqlRow[];
  serialize(): Uint8Array;
  restore(bytes: Uint8Array): void;
  close(): void;
}

interface RawBunStatement {
  run(...params: readonly SqlPrimitive[]): { changes?: number };
  get(...params: readonly SqlPrimitive[]): unknown;
  all(...params: readonly SqlPrimitive[]): unknown[];
}

interface RawBunDatabase {
  exec(sql: string): void;
  query(sql: string): RawBunStatement;
  serialize(): Uint8Array;
  close(): void;
}

interface RawBunSqliteModule {
  Database: {
    new (filename: string): RawBunDatabase;
    deserialize(bytes: Uint8Array): RawBunDatabase;
  };
}

interface RawNodeStatement {
  run(...params: readonly SqlPrimitive[]): { changes?: number };
  get(...params: readonly SqlPrimitive[]): unknown;
  all(...params: readonly SqlPrimitive[]): unknown[];
}

interface RawNodeDatabase {
  exec(sql: string): void;
  prepare(sql: string): RawNodeStatement;
  close(): void;
}

interface RawNodeSqliteModule {
  DatabaseSync: new (filename: string) => RawNodeDatabase;
}

const resourceTableNamePattern = /^_spana_res_[a-zA-Z0-9_]+$/;

interface ResourceSnapshotRow {
  readonly id: string;
  readonly data: string;
  readonly created_at: number;
  readonly updated_at: number;
}

function normalizeResourceSnapshotRow(raw: unknown): ResourceSnapshotRow | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const data = raw["data"];
  const createdAt = raw["created_at"];
  const updatedAt = raw["updated_at"];
  if (
    typeof id !== "string" ||
    typeof data !== "string" ||
    typeof createdAt !== "number" ||
    typeof updatedAt !== "number"
  ) {
    return null;
  }
  return { id, data, created_at: createdAt, updated_at: updatedAt };
}

const BunSqliteModuleSchema = Schema.declare((input): input is RawBunSqliteModule => {
  return isRecord(input) && typeof input["Database"] === "function";
});

const NodeSqliteModuleSchema = Schema.declare((input): input is RawNodeSqliteModule => {
  return isRecord(input) && typeof input["DatabaseSync"] === "function";
});

function loadBunSqlite(): RawBunSqliteModule | null {
  try {
    const req = createRequire(import.meta.url);
    const modName = ["bun", "sqlite"].join(":");
    const raw: unknown = req(modName);
    return Option.getOrNull(Schema.decodeUnknownOption(BunSqliteModuleSchema)(raw));
  } catch {
    return null;
  }
}

function loadNodeSqlite(): RawNodeSqliteModule | null {
  try {
    const req = createRequire(import.meta.url);
    const modName = ["node", "sqlite"].join(":");
    const raw: unknown = req(modName);
    return Option.getOrNull(Schema.decodeUnknownOption(NodeSqliteModuleSchema)(raw));
  } catch {
    return null;
  }
}

function normalizeRow(raw: unknown): SqlRow | null {
  if (!isRecord(raw)) return null;
  return { ...raw };
}

function openBunSqliteDb(): SqliteDb | null {
  const mod = loadBunSqlite();
  if (!mod) return null;
  let db = new mod.Database(":memory:");
  let stmtCache = new Map<string, RawBunStatement>();
  const applyPragmas = (target: typeof db) => {
    target.exec(
      "PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY;",
    );
  };
  applyPragmas(db);
  const getStmt = (sql: string) => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.query(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  };
  return {
    backend: "bun:sqlite",
    exec(sql) {
      db.exec(sql);
    },
    run(sql, params = []) {
      const res = getStmt(sql).run(...params);
      return { changes: res?.changes ?? 0 };
    },
    get(sql, params = []) {
      return normalizeRow(getStmt(sql).get(...params));
    },
    all(sql, params = []) {
      const rows = getStmt(sql).all(...params);
      const out: SqlRow[] = [];
      for (const r of rows) {
        const norm = normalizeRow(r);
        if (norm) out.push(norm);
      }
      return out;
    },
    serialize() {
      return new Uint8Array(db.serialize()).slice();
    },
    restore(bytes) {
      const next = mod.Database.deserialize(bytes);
      applyPragmas(next);
      stmtCache = new Map();
      db.close();
      db = next;
    },
    close() {
      stmtCache.clear();
      db.close();
    },
  };
}

/**
 * Fallback wrapper for Node 22.5+ `node:sqlite`. Because `DatabaseSync` has no in-memory
 * `serialize`/`deserialize`, callers snapshot/restore logical resource tables in `ApiEmulator`
 * when `backend !== "bun:sqlite"`.
 */
function openNodeSqliteDb(): SqliteDb | null {
  const mod = loadNodeSqlite();
  if (!mod) return null;
  const db = new mod.DatabaseSync(":memory:");
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; PRAGMA temp_store = MEMORY;");
  return {
    backend: "node:sqlite",
    exec(sql) {
      db.exec(sql);
    },
    run(sql, params = []) {
      const res = db.prepare(sql).run(...params);
      return { changes: res?.changes ?? 0 };
    },
    get(sql, params = []) {
      return normalizeRow(db.prepare(sql).get(...params));
    },
    all(sql, params = []) {
      const rows = db.prepare(sql).all(...params);
      const out: SqlRow[] = [];
      for (const r of rows) {
        const norm = normalizeRow(r);
        if (norm) out.push(norm);
      }
      return out;
    },
    serialize() {
      // Snapshot logical JSON dump of all `_spana_res_*` tables for portable restore.
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '_spana_res_%'")
        .all();
      const dump: Record<
        string,
        Array<{ id: string; data: string; created_at: number; updated_at: number }>
      > = {};
      for (const rawTable of tables) {
        if (!isRecord(rawTable) || typeof rawTable["name"] !== "string") continue;
        const name = rawTable["name"];
        const rows = db.prepare(`SELECT id, data, created_at, updated_at FROM "${name}"`).all();
        dump[name] = rows.flatMap((r) => {
          const row = normalizeResourceSnapshotRow(r);
          return row ? [row] : [];
        });
      }
      return new TextEncoder().encode(JSON.stringify(dump));
    },
    restore(bytes) {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!isRecord(parsed)) return;
      db.exec("BEGIN IMMEDIATE");
      try {
        const existingTables = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '_spana_res_%'")
          .all();
        for (const rawTable of existingTables) {
          if (!isRecord(rawTable) || typeof rawTable["name"] !== "string") continue;
          const name = rawTable["name"];
          if (resourceTableNamePattern.test(name)) {
            db.exec(`DELETE FROM "${name}"`);
          }
        }
        for (const [tableName, rawRows] of Object.entries(parsed)) {
          if (!resourceTableNamePattern.test(tableName) || !Array.isArray(rawRows)) continue;
          db.exec(
            `CREATE TABLE IF NOT EXISTS "${tableName}" (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
          );
          db.exec(`DELETE FROM "${tableName}"`);
          const stmt = db.prepare(
            `INSERT INTO "${tableName}" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)`,
          );
          for (const rawRow of rawRows) {
            const row = normalizeResourceSnapshotRow(rawRow);
            if (!row) continue;
            stmt.run(row.id, row.data, row.created_at, row.updated_at);
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve the original restore failure when rollback itself is impossible.
        }
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}

/**
 * Minimal in-memory table engine fallback for runtimes lacking both `bun:sqlite` and `node:sqlite`.
 * Supports the SQL patterns generated by `ApiEmulator` (`_spana_res_*` CRUD tables).
 */
export function openMemoryFallbackDb(): SqliteDb {
  const tables = new Map<string, Map<string, SqlRow>>();
  const ensureTable = (name: string) => {
    let t = tables.get(name);
    if (!t) {
      t = new Map();
      tables.set(name, t);
    }
    return t;
  };
  const extractTableName = (sql: string): string | null => {
    const m = /"(_spana_res_[a-zA-Z0-9_]+)"/.exec(sql);
    return m?.[1] ?? null;
  };
  return {
    backend: "memory",
    exec(sql) {
      for (const match of sql.matchAll(
        /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"(_spana_res_[a-zA-Z0-9_]+)"/gi,
      )) {
        if (match[1]) ensureTable(match[1]);
      }
      if (/DELETE\s+FROM/i.test(sql)) {
        const name = extractTableName(sql);
        if (name) ensureTable(name).clear();
      }
    },
    run(sql, params = []) {
      const name = extractTableName(sql);
      if (!name) return { changes: 0 };
      const table = ensureTable(name);
      if (/^INSERT/i.test(sql.trim())) {
        const id = String(params[0] ?? "");
        table.set(id, {
          id,
          data: typeof params[1] === "string" ? params[1] : "{}",
          created_at: Number(params[2] ?? 0),
          updated_at: Number(params[3] ?? 0),
        });
        return { changes: 1 };
      }
      if (/^UPDATE/i.test(sql.trim())) {
        const id = String(params[2] ?? "");
        const existing = table.get(id);
        if (!existing) return { changes: 0 };
        table.set(id, {
          ...existing,
          data: typeof params[0] === "string" ? params[0] : "{}",
          updated_at: Number(params[1] ?? 0),
        });
        return { changes: 1 };
      }
      if (/^DELETE/i.test(sql.trim())) {
        const id = String(params[0] ?? "");
        return { changes: table.delete(id) ? 1 : 0 };
      }
      return { changes: 0 };
    },
    get(sql, params = []) {
      const name = extractTableName(sql);
      if (!name) return null;
      const id = String(params[0] ?? "");
      const row = tables.get(name)?.get(id);
      return row ? { ...row } : null;
    },
    all(sql) {
      const name = extractTableName(sql);
      if (!name) return [];
      return Array.from(tables.get(name)?.values() ?? [], (row) => ({ ...row }));
    },
    serialize() {
      const dump: Record<string, SqlRow[]> = {};
      for (const [k, t] of tables) dump[k] = Array.from(t.values());
      return new TextEncoder().encode(JSON.stringify(dump));
    },
    restore(bytes) {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!isRecord(parsed)) return;
      tables.clear();
      for (const [tableName, rows] of Object.entries(parsed)) {
        if (!resourceTableNamePattern.test(tableName) || !Array.isArray(rows)) continue;
        const table = ensureTable(tableName);
        for (const rawRow of rows) {
          const row = normalizeResourceSnapshotRow(rawRow);
          if (row) table.set(row.id, { ...row });
        }
      }
    },
    close() {
      tables.clear();
    },
  };
}

/** Open an isolated in-memory SQLite database using Bun/Node native SQLite when available. */
export function openSqliteDb(): SqliteDb {
  return openBunSqliteDb() ?? openNodeSqliteDb() ?? openMemoryFallbackDb();
}

/**
 * Manages isolated per-worker SQLite databases (`default`, `worker-0`, `worker-1`, ...)
 * with instant named snapshots and base-seed reset.
 */
export class SlotDbManager {
  private readonly slots = new Map<string, SqliteDb>();
  private readonly snapshots = new Map<string, Uint8Array>();
  private readonly initDb: (db: SqliteDb) => void;
  private readonly openDb: () => SqliteDb;
  private baseSnapshot: Uint8Array | null = null;

  constructor(initDb: (db: SqliteDb) => void, openDb: () => SqliteDb = openSqliteDb) {
    this.initDb = initDb;
    this.openDb = openDb;
  }

  getSlot(slotId = "default"): SqliteDb {
    const existing = this.slots.get(slotId);
    if (existing) return existing;
    const db = this.openDb();
    try {
      if (this.baseSnapshot && db.backend === "bun:sqlite") {
        db.restore(this.baseSnapshot);
      } else {
        this.initDb(db);
        if (this.baseSnapshot && db.backend !== "bun:sqlite") {
          db.restore(this.baseSnapshot);
        } else if (!this.baseSnapshot) {
          this.baseSnapshot = db.serialize();
        }
      }
    } catch (error) {
      try {
        db.close();
      } catch {
        // Preserve the initialization failure when cleanup itself is impossible.
      }
      throw error;
    }
    this.slots.set(slotId, db);
    return db;
  }

  resetSlot(slotId = "default"): void {
    const db = this.getSlot(slotId);
    if (this.baseSnapshot) {
      db.restore(this.baseSnapshot);
    } else {
      this.initDb(db);
      this.baseSnapshot = db.serialize();
    }
  }

  snapshot(name: string, slotId = "default"): void {
    const db = this.getSlot(slotId);
    this.snapshots.set(name, db.serialize());
  }

  restore(name: string, slotId = "default"): boolean {
    const snap = this.snapshots.get(name);
    if (!snap) return false;
    const db = this.getSlot(slotId);
    db.restore(snap);
    return true;
  }

  hasSnapshot(name: string): boolean {
    return this.snapshots.has(name);
  }

  listSlots(): string[] {
    return Array.from(this.slots.keys());
  }

  closeAll(): void {
    let hasCloseFailure = false;
    let closeFailure: unknown;
    for (const db of this.slots.values()) {
      try {
        db.close();
      } catch (error) {
        if (!hasCloseFailure) {
          hasCloseFailure = true;
          closeFailure = error;
        }
      }
    }
    this.slots.clear();
    this.snapshots.clear();
    if (hasCloseFailure) throw closeFailure;
  }
}
