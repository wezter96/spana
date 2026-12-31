import { describe, expect, test } from "bun:test";
import { request as nodeRequest } from "node:http";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { createAiChatEmulator } from "./ai-chat-mock.js";
import { createApiEmulator, type ApiEmulator } from "./api-emulator.js";

function req(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  return {
    method: init.method ?? "GET",
    url: `http://emulator.test${path}`,
    headers: init.headers ?? {},
    ...(init.body === undefined ? {} : { bodyText: JSON.stringify(init.body) }),
  };
}

function todoEmulator(): ApiEmulator {
  return createApiEmulator({
    resources: {
      todos: {
        seed: [
          { id: "seed-a", title: "Alpha", done: false, owner: "member-id" },
          { id: "seed-b", title: "Beta", done: true, owner: "admin-id" },
        ],
        permissions: {
          list: ["admin", "member"],
          create: ["admin"],
          update: ({ actor, record }) => actor?.role === "admin" || record?.["owner"] === actor?.id,
          delete: ({ actor }) =>
            actor?.role === "admin" ? true : { status: 418, error: "custom delete denial" },
        },
        validate: (body) =>
          typeof body["title"] === "string" && body["title"] ? null : "title required",
      },
    },
  });
}

const admin = { "x-test-role": "admin", "x-test-user": "admin-id" };
const member = { "x-test-role": "member", "x-test-user": "member-id" };

describe("createApiEmulator resources", () => {
  test("enforces array and callback RBAC with exact 401/403/custom errors", async () => {
    const api = todoEmulator();
    try {
      expect(await (await api.handleRequest(req("/api/todos"))).json()).toEqual({
        error: "Authentication required",
      });
      expect((await api.handleRequest(req("/api/todos"))).status).toBe(401);

      const memberCreate = await api.handleRequest(
        req("/api/todos", { method: "POST", headers: member, body: { title: "No" } }),
      );
      expect(memberCreate.status).toBe(403);
      expect(await memberCreate.json()).toEqual({
        error: 'Role "member" is not allowed to create',
      });

      const memberUpdateOwn = await api.handleRequest(
        req("/api/todos/seed-a", {
          method: "PATCH",
          headers: member,
          body: { title: "Owned update" },
        }),
      );
      expect(memberUpdateOwn.status).toBe(200);
      expect(await memberUpdateOwn.json()).toMatchObject({ id: "seed-a", title: "Owned update" });

      const memberDelete = await api.handleRequest(
        req("/api/todos/seed-a", { method: "DELETE", headers: member }),
      );
      expect(memberDelete.status).toBe(418);
      expect(await memberDelete.json()).toEqual({ error: "custom delete denial" });
    } finally {
      await api.close();
    }
  });

  test("supports exact CRUD, validation, filtering, sorting, pagination, and primary-key preservation", async () => {
    const api = todoEmulator();
    try {
      const sorted = await api.handleRequest(
        req("/api/todos?sort=title&order=desc&limit=1", { headers: admin }),
      );
      expect(await sorted.json()).toEqual([
        { id: "seed-b", title: "Beta", done: true, owner: "admin-id" },
      ]);
      const filtered = await api.handleRequest(
        req("/api/todos?done=false&q=alpha", { headers: admin }),
      );
      expect(await filtered.json()).toEqual([
        { id: "seed-a", title: "Alpha", done: false, owner: "member-id" },
      ]);

      const invalid = await api.handleRequest(
        req("/api/todos", { method: "POST", headers: admin, body: { title: "" } }),
      );
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: "title required" });

      const created = await api.handleRequest(
        req("/api/todos", {
          method: "POST",
          headers: admin,
          body: { id: "created-id", title: "Created", extra: true },
        }),
      );
      expect(created.status).toBe(201);
      expect(await created.json()).toEqual({ id: "created-id", title: "Created", extra: true });

      const patched = await api.handleRequest(
        req("/api/todos/created-id", { method: "PATCH", headers: admin, body: { done: true } }),
      );
      expect(await patched.json()).toEqual({
        id: "created-id",
        title: "Created",
        extra: true,
        done: true,
      });

      const replaced = await api.handleRequest(
        req("/api/todos/created-id", {
          method: "PUT",
          headers: admin,
          body: { title: "Replacement" },
        }),
      );
      expect(await replaced.json()).toEqual({ id: "created-id", title: "Replacement" });

      const missing = await api.handleRequest(req("/api/todos/missing", { headers: admin }));
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "Not found" });

      const deleted = await api.handleRequest(
        req("/api/todos/created-id", { method: "DELETE", headers: admin }),
      );
      expect(await deleted.json()).toEqual({ deleted: true, id: "created-id" });
    } finally {
      await api.close();
    }
  });

  test("rejects resource names that collide in SQLite table storage", () => {
    expect(() =>
      createApiEmulator({
        resources: {
          "todo-items": {},
          todo_items: {},
        },
      }),
    ).toThrow('Emulator resources "todo-items" and "todo_items" collide in SQLite table storage');
    expect(() => createApiEmulator({ resources: { Todos: {}, todos: {} } })).toThrow(
      'Emulator resources "Todos" and "todos" collide in SQLite table storage',
    );
    expect(() => createApiEmulator({ resources: { "": {} } })).toThrow(
      "Emulator resource names must not be empty",
    );
    expect(() =>
      createApiEmulator({
        resources: {
          first: { path: "/api/shared" },
          second: { path: "/api/shared/" },
        },
      }),
    ).toThrow('Emulator resources "first" and "second" collide on route path "/api/shared"');
    expect(() =>
      createApiEmulator({
        resources: {
          first: { path: "/api/shared" },
          second: { path: "/api//shared" },
        },
      }),
    ).toThrow('Emulator resources "first" and "second" collide on route path "/api/shared"');
  });

  test("supports a resource mounted at the root path", async () => {
    const api = createApiEmulator({
      resources: {
        health: { path: "/", seed: [{ id: "root-row", ok: true }] },
      },
    });
    try {
      const response = await api.handleRequest(req("/"));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([{ id: "root-row", ok: true }]);
      const row = await api.handleRequest(req("/root-row"));
      expect(row.status).toBe(200);
      expect(await row.json()).toEqual({ id: "root-row", ok: true });
    } finally {
      await api.close();
    }
  });
});

describe("createApiEmulator server lifecycle", () => {
  test("returns a deterministic 500 when a route handler throws", async () => {
    const api = createApiEmulator();
    api.route("GET", "/boom", () => {
      throw new Error("route exploded");
    });
    const started = await api.start();
    try {
      const response = await fetch(`${started.url}/boom`);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "route exploded" });
    } finally {
      await started.close();
      await api.close();
    }
  });

  test("allows restart after a failed bind", async () => {
    const blocker = createApiEmulator();
    const occupied = await blocker.start();
    const api = createApiEmulator();
    try {
      expect(await rejectionOf(api.start({ port: occupied.port }))).toBeTruthy();
      await occupied.close();
      const retry = await api.start({ port: occupied.port });
      expect(retry.port).toBe(occupied.port);
      await retry.close();
    } finally {
      await blocker.close();
      await api.close();
    }
  });

  test("rejects a second start while the first server is active", async () => {
    const api = createApiEmulator();
    const first = await api.start();
    try {
      const secondAttempt = api.start().then(async (started) => {
        await started.close();
        throw new Error("unexpected second server start");
      });
      expect(await rejectionOf(secondAttempt)).toContain("ApiEmulator is already started");
    } finally {
      await first.close();
      await api.close();
    }
  });
});

describe("createApiEmulator routing and control", () => {
  test("isolates slots and applies reset/snapshot/restore control endpoints exactly", async () => {
    const api = todoEmulator();
    try {
      await api.handleRequest(
        req("/api/todos", {
          method: "POST",
          headers: { ...admin, "x-spana-slot": "worker-1" },
          body: { id: "worker-only", title: "Worker" },
        }),
      );
      const defaultRows = await api.handleRequest(req("/api/todos", { headers: admin }));
      expect(
        uncheckedCast<Array<{ id: string }>>(await defaultRows.json()).map((row) => row.id),
      ).toEqual(["seed-a", "seed-b"]);
      const workerRows = await api.handleRequest(
        req("/api/todos", { headers: { ...admin, "x-spana-slot": "worker-1" } }),
      );
      expect(
        uncheckedCast<Array<{ id: string }>>(await workerRows.json()).map((row) => row.id),
      ).toEqual(["seed-a", "seed-b", "worker-only"]);

      expect(
        await (
          await api.handleRequest(
            req("/__spana/snapshot/checkpoint?slot=worker-1", { method: "POST" }),
          )
        ).json(),
      ).toEqual({ ok: true, snapshot: "checkpoint", slot: "worker-1" });
      await api.handleRequest(
        req("/api/todos/worker-only?slot=worker-1", { method: "DELETE", headers: admin }),
      );
      expect(
        await (
          await api.handleRequest(
            req("/__spana/restore/checkpoint?slot=worker-1", { method: "POST" }),
          )
        ).json(),
      ).toEqual({ ok: true, snapshot: "checkpoint", slot: "worker-1" });
      expect(
        (await api.handleRequest(req("/api/todos/worker-only?slot=worker-1", { headers: admin })))
          .status,
      ).toBe(200);

      expect(
        await (
          await api.handleRequest(req("/__spana/reset?slot=worker-1", { method: "POST" }))
        ).json(),
      ).toEqual({ ok: true, slot: "worker-1" });
      expect(
        (await api.handleRequest(req("/api/todos/worker-only?slot=worker-1", { headers: admin })))
          .status,
      ).toBe(404);
    } finally {
      await api.close();
    }
  });

  test("control seed rejects malformed records before inserting anything", async () => {
    const api = todoEmulator();
    try {
      const response = await api.handleRequest(
        req("/__spana/seed", {
          method: "POST",
          body: {
            resource: "todos",
            records: [{ id: "valid-partial", title: "Valid" }, "not-a-record"],
          },
        }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Expected records to be JSON objects" });
      expect(
        (await api.handleRequest(req("/api/todos/valid-partial", { headers: admin }))).status,
      ).toBe(404);
    } finally {
      await api.close();
    }
  });

  test("rejects empty bearer roles and accepts case-insensitive bearer schemes", async () => {
    const api = todoEmulator();
    try {
      const lower = await api.handleRequest(
        req("/api/todos", { headers: { authorization: "bearer member-id:member" } }),
      );
      expect(lower.status).toBe(200);
      const empty = await api.handleRequest(
        req("/api/todos", { headers: { authorization: "Bearer   " } }),
      );
      expect(empty.status).toBe(401);
      const emptyQuery = await api.handleRequest(req("/api/todos?role="));
      expect(emptyQuery.status).toBe(401);
    } finally {
      await api.close();
    }
  });

  test("started servers preserve prototype-named headers", async () => {
    const api = createApiEmulator();
    api.route("GET", "/proto-headers", ({ headers }) => ({
      json: { value: headers["__proto__"], isOwn: Object.hasOwn(headers, "__proto__") },
    }));
    const started = await api.start();
    try {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const headers = Object.fromEntries([["__proto__", "hostile-header"]]);
        const request = nodeRequest(
          { host: started.host, port: started.port, path: "/proto-headers", headers },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          },
        );
        request.on("error", reject);
        request.end();
      });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({ value: "hostile-header", isOwn: true });
    } finally {
      await started.close();
      await api.close();
    }
  });

  test("control and direct seeding reject inherited object properties as resources", async () => {
    const api = todoEmulator();
    try {
      const control = await api.handleRequest(
        req("/__spana/seed", {
          method: "POST",
          body: { resource: "constructor", records: [{ id: "injected", title: "Injected" }] },
        }),
      );
      expect(control.status).toBe(404);
      expect(await control.json()).toEqual({ error: 'Unknown resource "constructor"' });
      expect(() => api.seed("constructor", [{ id: "injected" }])).toThrow(
        'Unknown emulator resource "constructor"',
      );
    } finally {
      await api.close();
    }
  });

  test("preserves prototype-named route params and headers as own values", async () => {
    const api = createApiEmulator();
    try {
      api.route("GET", "/proto/:__proto__", ({ params, headers }) => ({
        json: {
          param: params["__proto__"],
          paramIsOwn: Object.hasOwn(params, "__proto__"),
          header: headers["__proto__"],
          headerIsOwn: Object.hasOwn(headers, "__proto__"),
        },
      }));
      const hostileHeaders = uncheckedCast<Record<string, string>>(
        JSON.parse('{"__proto__":"hostile-header"}'),
      );
      const response = await api.handleRequest(
        req("/proto/hostile-param", { headers: hostileHeaders }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        param: "hostile-param",
        paramIsOwn: true,
        header: "hostile-header",
        headerIsOwn: true,
      });
    } finally {
      await api.close();
    }
  });

  test("request history returns copies isolated from caller mutation", async () => {
    const api = todoEmulator();
    try {
      await api.handleRequest(req("/api/todos", { headers: admin }));
      const entries = uncheckedCast<Array<Record<string, unknown> & { status: number }>>(
        api.requests(),
      );
      entries[0]!.status = 999;
      entries.push({
        timestampMs: 0,
        method: "POST",
        path: "/injected",
        slot: "injected",
        status: 200,
      });

      const fresh = api.requests();
      expect(fresh).toHaveLength(1);
      expect(fresh[0]?.status).toBe(200);
    } finally {
      await api.close();
    }
  });

  test("routes custom params, malformed encoded ids, AI mounts, CORS, and request history exactly", async () => {
    const api = todoEmulator();
    try {
      api.route("GET", "/custom/:name", ({ params, actor }) => ({
        status: 202,
        json: { name: params["name"], role: actor?.role ?? null },
      }));
      const custom = await api.handleRequest(req("/custom/hello%20world", { headers: member }));
      expect(custom.status).toBe(202);
      expect(await custom.json()).toEqual({ name: "hello world", role: "member" });

      const malformed = await api.handleRequest(req("/api/todos/%E0%A4%A", { headers: admin }));
      expect(malformed.status).toBe(404);
      expect(await malformed.json()).toEqual({ error: "No route for GET /api/todos/%E0%A4%A" });

      api.mountAiChat(
        "/api/chat",
        createAiChatEmulator({ format: "ndjson", turns: [{ content: "ok" }] }),
      );
      const ai = await api.handleRequest(
        req("/api/chat", { method: "POST", body: { prompt: "hi" } }),
      );
      expect(ai.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
      expect(await ai.text()).toBe('{"type":"delta","text":"ok"}\n{"type":"done"}\n');

      const preflight = await api.handleRequest(req("/api/todos", { method: "OPTIONS" }));
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-methods")).toBe(
        "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      );

      expect(api.requests().map(({ timestampMs: _timestampMs, ...entry }) => entry)).toEqual([
        {
          method: "GET",
          path: "/custom/hello%20world",
          slot: "default",
          status: 202,
          actorRole: "member",
        },
        {
          method: "GET",
          path: "/api/todos/%E0%A4%A",
          slot: "default",
          status: 404,
          actorRole: "admin",
        },
        { method: "POST", path: "/api/chat", slot: "default", status: 200 },
      ]);
      api.clearRequests();
      expect(api.requests()).toEqual([]);
    } finally {
      await api.close();
    }
  });
});
