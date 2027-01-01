import { ifDefined } from "../core/compact.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { BrowserRouteHandler, BrowserRouteMatcher } from "../drivers/raw-driver.js";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { AiChatEmulator } from "./ai-chat-mock.js";
import { SlotDbManager, type SqliteDb } from "./sqlite-store.js";

export interface EmulatorActor {
  id: string;
  role: string;
  permissions?: readonly string[];
  workspaceId?: string;
}

export type EmulatorPermissionOp = "list" | "get" | "create" | "update" | "delete";

export interface EmulatorRequest {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
  actor: EmulatorActor | null;
  slot: string;
  db: SqliteDb;
}

export interface EmulatorResponse {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  body?: string;
  response?: Response;
}

export type EmulatorPermissionRule =
  | readonly string[]
  | ((ctx: {
      op: EmulatorPermissionOp;
      actor: EmulatorActor | null;
      record?: Record<string, unknown>;
      req: EmulatorRequest;
    }) => boolean | { status: number; error: string });

export interface EmulatorResourceSpec {
  /** Base HTTP path (default: `/api/${resourceName}`). */
  path?: string;
  /** Primary key property stored in JSON objects (default: `"id"`). */
  primaryKey?: string;
  /** Initial rows seeded into every fresh SQLite slot. */
  seed?: Array<Record<string, unknown>>;
  /** Optional RBAC permission checks per CRUD operation. */
  permissions?: Partial<Record<EmulatorPermissionOp, EmulatorPermissionRule>>;
  /** Optional validation hook returning an error string when invalid. */
  validate?: (
    body: Record<string, unknown>,
    op: "create" | "update",
    actor: EmulatorActor | null,
  ) => string | null;
}

export interface EmulatorRouteDef {
  method: string;
  pattern: string;
  handler: (req: EmulatorRequest) => EmulatorResponse | Promise<EmulatorResponse>;
}

export interface ApiEmulatorOptions {
  /** Optional custom SQLite DDL executed when initializing each worker slot. */
  schemaSql?: string;
  /** Declarative CRUD resources persisted in SQLite tables (`_spana_res_<name>`). */
  resources?: Record<string, EmulatorResourceSpec>;
  /** Custom actor resolution for RBAC (default reads `X-Test-Role` / `X-Test-User` / `Authorization: Bearer role:<name>`). */
  auth?: {
    resolveActor?: (req: {
      headers: Record<string, string>;
      query: URLSearchParams;
    }) => EmulatorActor | null;
  };
  /** Custom SQLite-backed routes registered up front. */
  routes?: EmulatorRouteDef[];
  /** Expose `/__spana/{reset,seed,snapshot/:name,restore/:name,requests}` control endpoints (default: true). */
  controlEndpoints?: boolean;
  /** Enable permissive CORS headers for browser origins (default: true). */
  cors?: boolean;
}

export interface RecordedApiRequest {
  timestampMs: number;
  method: string;
  path: string;
  slot: string;
  status: number;
  actorRole?: string;
}

export interface StartedApiEmulator {
  url: string;
  host: string;
  port: number;
  close(): Promise<void>;
}

export interface ApiEmulator {
  readonly dbManager: SlotDbManager;
  route(
    method: string,
    pattern: string,
    handler: (req: EmulatorRequest) => EmulatorResponse | Promise<EmulatorResponse>,
  ): void;
  mountAiChat(path: string, mock: AiChatEmulator): void;
  reset(slot?: string): void;
  seed(resource: string, records: Array<Record<string, unknown>>, slot?: string): void;
  snapshot(name: string, slot?: string): void;
  restore(name: string, slot?: string): boolean;
  requests(): readonly RecordedApiRequest[];
  clearRequests(): void;
  handleRequest(req: {
    method: string;
    url: string;
    headers: Record<string, string>;
    bodyText?: string;
  }): Promise<Response>;
  start(opts?: { port?: number; host?: string }): Promise<StartedApiEmulator>;
  toRouteHandler(): BrowserRouteHandler;
  attachToApp(
    app: { route(matcher: BrowserRouteMatcher, handler: BrowserRouteHandler): Promise<void> },
    matcher?: BrowserRouteMatcher,
  ): Promise<void>;
  close(): Promise<void>;
}

function tableNameFor(resource: string): string {
  const safe = resource.replaceAll(/[^a-zA-Z0-9_]/g, "_");
  return `_spana_res_${safe}`;
}

function sqliteTableKey(table: string): string {
  return table.replaceAll(/[A-Z]/g, (char) => char.toLowerCase());
}

function normalizeRoutePath(path: string): string {
  const trimmed = path.replaceAll(/\/+/g, "/").replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function resourceBasePath(name: string, spec: EmulatorResourceSpec): string {
  return normalizeRoutePath(spec.path ?? `/api/${name}`);
}

function ownedResourceSpec(
  resources: Record<string, EmulatorResourceSpec>,
  name: string,
): EmulatorResourceSpec | undefined {
  return Object.hasOwn(resources, name) ? resources[name] : undefined;
}

function defaultResolveActor(req: {
  headers: Record<string, string>;
  query: URLSearchParams;
}): EmulatorActor | null {
  const roleHeader = req.headers["x-test-role"] ?? req.query.get("role") ?? undefined;
  const userHeader = req.headers["x-test-user"] ?? "test-user";
  const wsHeader = req.headers["x-test-workspace"] ?? req.query.get("workspaceId") ?? undefined;
  if (roleHeader) {
    return {
      id: userHeader,
      role: roleHeader,
      ...ifDefined(wsHeader, (defined) => ({ workspaceId: defined })),
    };
  }
  const auth = req.headers["authorization"];
  if (auth?.slice(0, 7).toLowerCase() === "bearer ") {
    const token = auth.slice(7).trim();
    if (!token) return null;
    if (token.startsWith("role:")) {
      const role = token.slice(5);
      if (!role) return null;
      return {
        id: userHeader,
        role,
        ...ifDefined(wsHeader, (defined) => ({ workspaceId: defined })),
      };
    }
    return {
      id: token,
      role: "member",
      ...ifDefined(wsHeader, (defined) => ({ workspaceId: defined })),
    };
  }
  return null;
}

function matchPathPattern(pattern: string, pathname: string): Record<string, string> | null {
  const pParts = pattern.split("/").filter(Boolean);
  const aParts = pathname.split("/").filter(Boolean);
  if (pParts.length !== aParts.length) return null;
  const params: Array<[string, string]> = [];
  for (let i = 0; i < pParts.length; i++) {
    const pat = pParts[i] ?? "";
    const act = aParts[i] ?? "";
    if (pat.startsWith(":")) {
      try {
        params.push([pat.slice(1), decodeURIComponent(act)]);
      } catch {
        return null;
      }
    } else if (pat !== act) {
      return null;
    }
  }
  return Object.fromEntries(params);
}

function parseJsonBody(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function checkPermission(
  rule: EmulatorPermissionRule | undefined,
  op: EmulatorPermissionOp,
  actor: EmulatorActor | null,
  req: EmulatorRequest,
  record?: Record<string, unknown>,
): { status: number; error: string } | null {
  if (!rule) return null;
  if (Array.isArray(rule)) {
    if (!actor) return { status: 401, error: "Authentication required" };
    if (!rule.includes(actor.role)) {
      return { status: 403, error: `Role "${actor.role}" is not allowed to ${op}` };
    }
    return null;
  }
  const verdict =
    typeof rule === "function"
      ? rule({ op, actor, ...ifDefined(record, (value) => ({ record: value })), req })
      : true;
  if (verdict === true) return null;
  if (verdict === false) {
    return actor
      ? { status: 403, error: `Forbidden for role "${actor.role}"` }
      : { status: 401, error: "Authentication required" };
  }
  return verdict;
}

function valueToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

function filterAndSortRows(
  rows: Array<Record<string, unknown>>,
  query: URLSearchParams,
): Array<Record<string, unknown>> {
  const reserved = new Set(["q", "limit", "offset", "sort", "order", "slot", "role"]);
  const search = query.get("q")?.toLowerCase();
  let filtered = rows.filter((row) => {
    for (const [k, v] of query.entries()) {
      if (reserved.has(k)) continue;
      if (valueToString(row[k]) !== v) return false;
    }
    if (search) {
      return JSON.stringify(row).toLowerCase().includes(search);
    }
    return true;
  });

  const sortKey = query.get("sort");
  if (sortKey) {
    const desc = query.get("order")?.toLowerCase() === "desc";
    filtered = filtered.toSorted((a, b) => {
      const av = valueToString(a[sortKey]);
      const bv = valueToString(b[sortKey]);
      return desc ? bv.localeCompare(av) : av.localeCompare(bv);
    });
  }

  const offset = Math.max(0, Number.parseInt(query.get("offset") ?? "0", 10) || 0);
  const rawLimit = query.get("limit");
  if (rawLimit !== null) {
    const limit = Math.max(0, Number.parseInt(rawLimit, 10) || 0);
    return filtered.slice(offset, offset + limit);
  }
  return offset > 0 ? filtered.slice(offset) : filtered;
}

function readNodeRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function normalizeNodeHeaders(raw: IncomingMessage): Record<string, string> {
  const grouped = new Map<string, string[]>();
  for (let i = 0; i + 1 < raw.rawHeaders.length; i += 2) {
    const key = raw.rawHeaders[i]?.toLowerCase();
    const value = raw.rawHeaders[i + 1];
    if (!key || value === undefined) continue;
    const values = grouped.get(key);
    if (values) values.push(value);
    else grouped.set(key, [value]);
  }
  return Object.fromEntries(Array.from(grouped, ([key, values]) => [key, values.join(", ")]));
}

async function writeWebResponseToNode(res: Response, out: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });
  out.writeHead(res.status, headers);
  if (!res.body) {
    out.end();
    return;
  }
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.write(value);
    }
  } finally {
    reader.releaseLock();
    out.end();
  }
}

/**
 * Create a local SQLite-backed API emulator with declarative CRUD, RBAC enforcement,
 * isolated per-worker slots, sub-millisecond snapshot/restore, and AI chat SSE mounting.
 */
export function createApiEmulator(options: ApiEmulatorOptions = {}): ApiEmulator {
  const resources = options.resources ?? {};
  const tableOwners = new Map<string, string>();
  for (const name of Object.keys(resources)) {
    if (!name) throw new Error("Emulator resource names must not be empty");
    const table = tableNameFor(name);
    const owner = tableOwners.get(sqliteTableKey(table));
    if (owner !== undefined) {
      throw new Error(
        `Emulator resources "${owner}" and "${name}" collide in SQLite table storage`,
      );
    }
    tableOwners.set(sqliteTableKey(table), name);
  }
  const pathOwners = new Map<string, string>();
  for (const [name, spec] of Object.entries(resources)) {
    const path = resourceBasePath(name, spec);
    const owner = pathOwners.get(path);
    if (owner !== undefined) {
      throw new Error(
        `Emulator resources "${owner}" and "${name}" collide on route path "${path}"`,
      );
    }
    pathOwners.set(path, name);
  }
  const resolveActor = options.auth?.resolveActor ?? defaultResolveActor;
  const controlEnabled = options.controlEndpoints !== false;
  const corsEnabled = options.cors !== false;
  const customRoutes: EmulatorRouteDef[] = [...(options.routes ?? [])];
  const aiMounts = new Map<string, AiChatEmulator>();
  const requestLog: RecordedApiRequest[] = [];
  let server: ReturnType<typeof createServer> | null = null;

  const insertRow = (
    db: SqliteDb,
    table: string,
    pk: string,
    record: Record<string, unknown>,
  ): Record<string, unknown> => {
    const id = typeof record[pk] === "string" && record[pk] ? record[pk] : randomUUID();
    const stored = { ...record, [pk]: id };
    const now = Date.now();
    db.run(`INSERT INTO "${table}" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)`, [
      id,
      JSON.stringify(stored),
      now,
      now,
    ]);
    return stored;
  };

  const readRow = (db: SqliteDb, table: string, id: string): Record<string, unknown> | null => {
    const row = db.get(`SELECT data FROM "${table}" WHERE id = ?`, [id]);
    if (!row || typeof row["data"] !== "string") return null;
    const parsed = parseJsonBody(row["data"]);
    return isRecord(parsed) ? parsed : null;
  };

  const readAllRows = (db: SqliteDb, table: string): Array<Record<string, unknown>> => {
    const rows = db.all(`SELECT data FROM "${table}"`);
    const out: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      if (typeof row["data"] !== "string") continue;
      const parsed = parseJsonBody(row["data"]);
      if (isRecord(parsed)) out.push(parsed);
    }
    return out;
  };

  const dbManager = new SlotDbManager((db) => {
    if (options.schemaSql) {
      db.exec(options.schemaSql);
    }
    for (const [name, spec] of Object.entries(resources)) {
      const table = tableNameFor(name);
      const pk = spec.primaryKey ?? "id";
      db.exec(
        `CREATE TABLE IF NOT EXISTS "${table}" (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
      );
      for (const seedRow of spec.seed ?? []) {
        insertRow(db, table, pk, seedRow);
      }
    }
  });

  const corsHeaders = (): Record<string, string> =>
    corsEnabled
      ? {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers":
            "content-type,authorization,x-test-role,x-test-user,x-test-workspace,x-spana-slot",
        }
      : {};

  const jsonResponse = (status: number, body: unknown, extra?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...corsHeaders(), ...extra },
    });

  const toResponse = (result: EmulatorResponse): Response => {
    if (result.response) return result.response;
    if (result.json !== undefined) {
      return jsonResponse(result.status ?? 200, result.json, result.headers);
    }
    return new Response(result.body ?? "", {
      status: result.status ?? 200,
      headers: { ...corsHeaders(), ...result.headers },
    });
  };

  const handleResourceRequest = (
    name: string,
    spec: EmulatorResourceSpec,
    req: EmulatorRequest,
  ): Response | null => {
    const basePath = resourceBasePath(name, spec);
    const table = tableNameFor(name);
    const pk = spec.primaryKey ?? "id";

    if (normalizeRoutePath(req.path) === basePath) {
      if (req.method === "GET") {
        const denied = checkPermission(spec.permissions?.list, "list", req.actor, req);
        if (denied) return jsonResponse(denied.status, { error: denied.error });
        const rows = filterAndSortRows(readAllRows(req.db, table), req.query);
        return jsonResponse(200, rows);
      }
      if (req.method === "POST") {
        const denied = checkPermission(spec.permissions?.create, "create", req.actor, req);
        if (denied) return jsonResponse(denied.status, { error: denied.error });
        if (!isRecord(req.body)) return jsonResponse(400, { error: "Expected JSON object body" });
        const invalid = spec.validate?.(req.body, "create", req.actor);
        if (invalid) return jsonResponse(400, { error: invalid });
        const created = insertRow(req.db, table, pk, req.body);
        return jsonResponse(201, created);
      }
      return null;
    }

    const params = matchPathPattern(basePath === "/" ? "/:id" : `${basePath}/:id`, req.path);
    const id = params?.["id"];
    if (!id) return null;

    const existing = readRow(req.db, table, id);
    if (req.method === "GET") {
      if (!existing) return jsonResponse(404, { error: "Not found" });
      const denied = checkPermission(spec.permissions?.get, "get", req.actor, req, existing);
      if (denied) return jsonResponse(denied.status, { error: denied.error });
      return jsonResponse(200, existing);
    }
    if (req.method === "PATCH" || req.method === "PUT") {
      if (!existing) return jsonResponse(404, { error: "Not found" });
      const denied = checkPermission(spec.permissions?.update, "update", req.actor, req, existing);
      if (denied) return jsonResponse(denied.status, { error: denied.error });
      if (!isRecord(req.body)) return jsonResponse(400, { error: "Expected JSON object body" });
      const merged =
        req.method === "PUT" ? { ...req.body, [pk]: id } : { ...existing, ...req.body, [pk]: id };
      const invalid = spec.validate?.(merged, "update", req.actor);
      if (invalid) return jsonResponse(400, { error: invalid });
      req.db.run(`UPDATE "${table}" SET data = ?, updated_at = ? WHERE id = ?`, [
        JSON.stringify(merged),
        Date.now(),
        id,
      ]);
      return jsonResponse(200, merged);
    }
    if (req.method === "DELETE") {
      if (!existing) return jsonResponse(404, { error: "Not found" });
      const denied = checkPermission(spec.permissions?.delete, "delete", req.actor, req, existing);
      if (denied) return jsonResponse(denied.status, { error: denied.error });
      req.db.run(`DELETE FROM "${table}" WHERE id = ?`, [id]);
      return jsonResponse(200, { deleted: true, id });
    }
    return null;
  };

  const handleControlRequest = (req: EmulatorRequest): Response | null => {
    if (!controlEnabled || !req.path.startsWith("/__spana/")) return null;
    if (req.method === "POST" && req.path === "/__spana/reset") {
      dbManager.resetSlot(req.slot);
      return jsonResponse(200, { ok: true, slot: req.slot });
    }
    if (req.method === "POST" && req.path === "/__spana/seed") {
      if (
        !isRecord(req.body) ||
        typeof req.body["resource"] !== "string" ||
        !Array.isArray(req.body["records"])
      ) {
        return jsonResponse(400, { error: "Expected { resource, records }" });
      }
      const resName = req.body["resource"];
      const spec = ownedResourceSpec(resources, resName);
      if (!spec) return jsonResponse(404, { error: `Unknown resource "${resName}"` });
      const table = tableNameFor(resName);
      const pk = spec.primaryKey ?? "id";
      if (!req.body["records"].every(isRecord)) {
        return jsonResponse(400, { error: "Expected records to be JSON objects" });
      }
      const inserted: Array<Record<string, unknown>> = [];
      for (const item of req.body["records"]) {
        inserted.push(insertRow(req.db, table, pk, uncheckedCast<Record<string, unknown>>(item)));
      }
      return jsonResponse(201, { ok: true, count: inserted.length, records: inserted });
    }
    const snapMatch = matchPathPattern("/__spana/snapshot/:name", req.path);
    if (req.method === "POST" && snapMatch?.["name"]) {
      dbManager.snapshot(snapMatch["name"], req.slot);
      return jsonResponse(200, { ok: true, snapshot: snapMatch["name"], slot: req.slot });
    }
    const restoreMatch = matchPathPattern("/__spana/restore/:name", req.path);
    if (req.method === "POST" && restoreMatch?.["name"]) {
      const ok = dbManager.restore(restoreMatch["name"], req.slot);
      return ok
        ? jsonResponse(200, { ok: true, snapshot: restoreMatch["name"], slot: req.slot })
        : jsonResponse(404, { error: `Unknown snapshot "${restoreMatch["name"]}"` });
    }
    if (req.method === "GET" && req.path === "/__spana/requests") {
      return jsonResponse(200, requestLog);
    }
    return null;
  };

  const handleRequest: ApiEmulator["handleRequest"] = async (rawReq) => {
    const parsedUrl = new URL(rawReq.url, "http://127.0.0.1");
    const method = rawReq.method.toUpperCase();
    const headers = Object.fromEntries(
      Object.entries(rawReq.headers).map(([key, value]) => [key.toLowerCase(), value]),
    );

    if (method === "OPTIONS" && corsEnabled) {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const slot = headers["x-spana-slot"] ?? parsedUrl.searchParams.get("slot") ?? "default";
    const actor = resolveActor({ headers, query: parsedUrl.searchParams });
    const rawBody = rawReq.bodyText ?? "";
    const reqCtx: EmulatorRequest = {
      method,
      path: parsedUrl.pathname,
      params: {},
      query: parsedUrl.searchParams,
      headers,
      body: parseJsonBody(rawBody),
      rawBody,
      actor,
      slot,
      db: dbManager.getSlot(slot),
    };

    const record = (response: Response) => {
      if (!reqCtx.path.startsWith("/__spana/")) {
        requestLog.push({
          timestampMs: Date.now(),
          method,
          path: reqCtx.path,
          slot,
          status: response.status,
          ...ifDefined(actor?.role, (value) => ({ actorRole: value })),
        });
      }
      return response;
    };

    const controlRes = handleControlRequest(reqCtx);
    if (controlRes) return controlRes;

    const aiMock = aiMounts.get(reqCtx.path);
    if (aiMock && method === "POST") {
      return record(
        aiMock.handleRequest({
          method,
          url: rawReq.url,
          headers,
          bodyText: rawBody,
        }),
      );
    }

    for (const custom of customRoutes) {
      if (custom.method !== "*" && custom.method.toUpperCase() !== method) continue;
      const params = matchPathPattern(custom.pattern, reqCtx.path);
      if (!params) continue;
      const res = await custom.handler({ ...reqCtx, params });
      return record(toResponse(res));
    }

    for (const [name, spec] of Object.entries(resources)) {
      const res = handleResourceRequest(name, spec, reqCtx);
      if (res) return record(res);
    }

    return record(jsonResponse(404, { error: `No route for ${method} ${reqCtx.path}` }));
  };

  return {
    dbManager,
    route(method, pattern, handler) {
      customRoutes.push({ method: method.toUpperCase(), pattern, handler });
    },
    mountAiChat(path, mock) {
      aiMounts.set(path, mock);
    },
    reset(slot = "default") {
      dbManager.resetSlot(slot);
    },
    seed(resource, records, slot = "default") {
      const spec = ownedResourceSpec(resources, resource);
      if (!spec) throw new Error(`Unknown emulator resource "${resource}"`);
      const db = dbManager.getSlot(slot);
      const table = tableNameFor(resource);
      const pk = spec.primaryKey ?? "id";
      for (const r of records) {
        insertRow(db, table, pk, uncheckedCast<Record<string, unknown>>(r));
      }
    },
    snapshot(name, slot = "default") {
      dbManager.snapshot(name, slot);
    },
    restore(name, slot = "default") {
      return dbManager.restore(name, slot);
    },
    requests: () => requestLog.map((entry) => ({ ...entry })),
    clearRequests() {
      requestLog.length = 0;
    },
    handleRequest,
    async start(opts = {}) {
      if (server) throw new Error("ApiEmulator is already started");
      const host = opts.host ?? "127.0.0.1";
      const port = opts.port ?? 0;
      const srv = createServer((req, res) => {
        void (async () => {
          try {
            const bodyText = await readNodeRequestBody(req);
            const webRes = await handleRequest({
              method: req.method ?? "GET",
              url: req.url ?? "/",
              headers: normalizeNodeHeaders(req),
              bodyText,
            });
            await writeWebResponseToNode(webRes, res);
          } catch (error) {
            if (!res.headersSent) {
              const message = error instanceof Error ? error.message : String(error);
              res.writeHead(500, {
                "content-type": "application/json",
                ...corsHeaders(),
              });
              res.end(JSON.stringify({ error: message }));
            } else {
              res.end();
            }
          }
        })();
      });
      server = srv;
      try {
        await new Promise<void>((resolve, reject) => {
          srv.once("error", reject);
          srv.listen(port, host, () => resolve());
        });
      } catch (error) {
        if (server === srv) server = null;
        try {
          srv.close();
        } catch {
          // The failed server never started listening.
        }
        throw error;
      }
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        if (server === srv) server = null;
        srv.close();
        throw new Error("ApiEmulator failed to bind TCP port");
      }
      const url = `http://${host}:${addr.port}`;
      return {
        url,
        host,
        port: addr.port,
        close: () =>
          new Promise<void>((resolve) => {
            srv.close(() => {
              if (server === srv) server = null;
              resolve();
            });
          }),
      };
    },
    toRouteHandler(): BrowserRouteHandler {
      return async (route) => {
        const req = route.request();
        const webRes = await handleRequest({
          method: req.method,
          url: req.url,
          headers: req.headers,
          ...ifDefined(req.postData() ?? undefined, (value) => ({ bodyText: value })),
        });
        const body = await webRes.text();
        const headers: Record<string, string> = {};
        webRes.headers.forEach((value, key) => {
          headers[key] = value;
        });
        await route.fulfill({ status: webRes.status, headers, body });
      };
    },
    async attachToApp(app, matcher = "**/api/**") {
      await app.route(matcher, this.toRouteHandler());
    },
    async close() {
      if (server) {
        const srv = server;
        server = null;
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      dbManager.closeAll();
    },
  };
}
