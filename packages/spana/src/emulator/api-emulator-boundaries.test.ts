import { describe, expect, test } from "bun:test";
import { createApiEmulator, type ApiEmulator } from "./api-emulator.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function req(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
) {
  return {
    method: init.method ?? "GET",
    url: `http://emulator.test${path}`,
    headers: init.headers ?? {},
    ...(init.rawBody !== undefined
      ? { bodyText: init.rawBody }
      : init.body === undefined
        ? {}
        : { bodyText: JSON.stringify(init.body) }),
  };
}

const admin = { "x-test-role": "admin", "x-test-user": "admin-id" };

function crudEmulator(): ApiEmulator {
  return createApiEmulator({
    resources: {
      items: {
        seed: [
          { id: "a", title: "Alpha", count: 2, done: true },
          { id: "b", title: "Beta", count: 10, done: false },
          { id: "c", title: "Gamma", count: 1, done: false },
        ],
      },
    },
  });
}

async function listItems(api: ApiEmulator, query: string): Promise<Array<Record<string, unknown>>> {
  const res = await api.handleRequest(req(`/api/items${query}`, { headers: admin }));
  return uncheckedCast<Array<Record<string, unknown>>>(await res.json());
}

describe("query filter coercion boundaries", () => {
  test("boolean and number fields filter by string coercion", async () => {
    const api = crudEmulator();
    expect((await listItems(api, "?done=true")).map((r) => r["id"])).toEqual(["a"]);
    expect((await listItems(api, "?count=10")).map((r) => r["id"])).toEqual(["b"]);
    expect(await listItems(api, "?count=010")).toEqual([]);
    expect(await listItems(api, "?missing=x")).toEqual([]);
  });

  test("reserved keys never act as filters", async () => {
    const api = crudEmulator();
    const all = await listItems(api, "?slot=worker-9&sort=title&order=asc&limit=99&offset=0&q=");
    expect(all.length).toBe(3);
  });

  test("full-text search matches keys as well as values", async () => {
    const api = crudEmulator();
    expect((await listItems(api, "?q=alpha")).map((r) => r["id"])).toEqual(["a"]);
    expect((await listItems(api, "?q=title")).length).toBe(3);
    expect(await listItems(api, "?q=nothingmatches")).toEqual([]);
    expect((await listItems(api, "?q=ALPHA")).map((r) => r["id"])).toEqual(["a"]);
  });

  test("numeric fields sort lexicographically as strings", async () => {
    const api = crudEmulator();
    const rows = await listItems(api, "?sort=count&order=asc");
    expect(rows.map((r) => r["count"])).toEqual([1, 10, 2]);
    const desc = await listItems(api, "?sort=count&order=desc");
    expect(desc.map((r) => r["count"])).toEqual([2, 10, 1]);
  });

  test("limit and offset parse hostile values deterministically", async () => {
    const api = crudEmulator();
    expect(await listItems(api, "?limit=0")).toEqual([]);
    expect((await listItems(api, "?limit=2")).length).toBe(2);
    expect(await listItems(api, "?limit=-5")).toEqual([]);
    expect((await listItems(api, "?limit=abc")).length).toBe(0);
    expect((await listItems(api, "?offset=1")).length).toBe(2);
    expect((await listItems(api, "?offset=-3")).length).toBe(3);
    expect((await listItems(api, "?offset=abc")).length).toBe(3);
    expect((await listItems(api, "?offset=1&limit=1")).length).toBe(1);
  });
});

describe("path and id decoding boundaries", () => {
  test("percent-encoded ids decode before lookup", async () => {
    const api = createApiEmulator({ resources: { items: { seed: [{ id: "a b", v: 1 }] } } });
    const res = await api.handleRequest(req("/api/items/a%20b", { headers: admin }));
    expect(res.status).toBe(200);
  });

  test("malformed percent-encoding misses the route entirely", async () => {
    const api = createApiEmulator({ resources: { items: { seed: [{ id: "x", v: 1 }] } } });
    const res = await api.handleRequest(req("/api/items/%E0%A4%A", { headers: admin }));
    expect(res.status).toBe(404);
  });

  test("nested or shallow paths never match the resource route", async () => {
    const api = crudEmulator();
    expect((await api.handleRequest(req("/api/items/a/extra", { headers: admin }))).status).toBe(
      404,
    );
    expect((await api.handleRequest(req("/api", { headers: admin }))).status).toBe(404);
  });
});

describe("body parsing boundaries", () => {
  test("malformed json bodies are 400 not 500", async () => {
    const api = crudEmulator();
    const res = await api.handleRequest(
      req("/api/items", { method: "POST", headers: admin, rawBody: "{broken" }),
    );
    expect(res.status).toBe(400);
  });

  test("json arrays and primitives are rejected as non-object bodies", async () => {
    const api = crudEmulator();
    for (const body of ["[1,2]", '"str"', "42", "null"]) {
      const res = await api.handleRequest(
        req("/api/items", { method: "POST", headers: admin, rawBody: body }),
      );
      expect(res.status).toBe(400);
    }
  });

  test("created records echo in the 201 response and become readable", async () => {
    const api = crudEmulator();
    const created = await api.handleRequest(
      req("/api/items", { method: "POST", headers: admin, body: { title: "New" } }),
    );
    expect(created.status).toBe(201);
    const record = uncheckedCast<Record<string, unknown>>(await created.json());
    expect(record["title"]).toBe("New");
    expect(typeof record["id"]).toBe("string");
    const id = uncheckedCast<string>(record["id"]);
    expect((await api.handleRequest(req(`/api/items/${id}`, { headers: admin }))).status).toBe(200);
  });
});

describe("actor resolution boundaries", () => {
  function guarded(): ApiEmulator {
    return createApiEmulator({
      resources: { items: { seed: [], permissions: { list: ["admin"] } } },
    });
  }

  test("bearer role tokens resolve roles; plain tokens become members", async () => {
    const api = guarded();
    const roleToken = await api.handleRequest(
      req("/api/items", { headers: { authorization: "Bearer role:admin" } }),
    );
    expect(roleToken.status).toBe(200);
    const plain = await api.handleRequest(
      req("/api/items", { headers: { authorization: "Bearer abc123" } }),
    );
    expect(plain.status).toBe(403);
  });

  test("whitespace-padded bearer tokens still parse", async () => {
    const api = guarded();
    const res = await api.handleRequest(
      req("/api/items", { headers: { authorization: "Bearer   role:admin  " } }),
    );
    expect(res.status).toBe(200);
  });

  test("query-string role acts as fallback identity", async () => {
    const api = guarded();
    expect((await api.handleRequest(req("/api/items?role=admin"))).status).toBe(200);
    expect((await api.handleRequest(req("/api/items?role=member"))).status).toBe(403);
  });

  test("no identity at all yields 401 before role checks", async () => {
    const api = guarded();
    const res = await api.handleRequest(req("/api/items"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Authentication required" });
  });
});

describe("resource name sanitization boundaries", () => {
  test("hostile characters in resource names cannot corrupt table names", async () => {
    const api = createApiEmulator({
      resources: { "weird-name.v2": { seed: [{ id: "x", v: 1 }] } },
    });
    const res = await api.handleRequest(req("/api/weird-name.v2", { headers: admin }));
    expect(res.status).toBe(200);
    const rows = uncheckedCast<Array<Record<string, unknown>>>(await res.json());
    expect(rows.length).toBe(1);
  });

  test("custom base paths strip trailing slashes", async () => {
    const api = createApiEmulator({
      resources: { items: { path: "/custom/items/", seed: [{ id: "x", v: 1 }] } },
    });
    expect((await api.handleRequest(req("/custom/items", { headers: admin }))).status).toBe(200);
    expect((await api.handleRequest(req("/custom/items/x", { headers: admin }))).status).toBe(200);
  });
});

describe("update and delete method boundaries", () => {
  test("put replaces while patch merges; missing records 404", async () => {
    const api = crudEmulator();
    const replaced = await api.handleRequest(
      req("/api/items/a", { method: "PUT", headers: admin, body: { title: "Renamed" } }),
    );
    expect(replaced.status).toBe(200);
    const rec = uncheckedCast<Record<string, unknown>>(await replaced.json());
    expect(rec["title"]).toBe("Renamed");
    expect(rec["count"]).toBeUndefined();
    expect(rec["id"]).toBe("a");
    const merged = await api.handleRequest(
      req("/api/items/b", { method: "PATCH", headers: admin, body: { title: "Renamed" } }),
    );
    const mergeRec = uncheckedCast<Record<string, unknown>>(await merged.json());
    expect(mergeRec["title"]).toBe("Renamed");
    expect(mergeRec["count"]).toBe(10);
    expect(
      (
        await api.handleRequest(
          req("/api/items/ghost", { method: "PUT", headers: admin, body: {} }),
        )
      ).status,
    ).toBe(404);
  });

  test("delete removes exactly the target row", async () => {
    const api = crudEmulator();
    expect(
      (await api.handleRequest(req("/api/items/a", { method: "DELETE", headers: admin }))).status,
    ).toBe(200);
    expect((await api.handleRequest(req("/api/items/a", { headers: admin }))).status).toBe(404);
    expect((await listItems(api, "")).length).toBe(2);
    expect(
      (await api.handleRequest(req("/api/items/a", { method: "DELETE", headers: admin }))).status,
    ).toBe(404);
  });

  test("unsupported methods on collection and item routes fall through", async () => {
    const api = crudEmulator();
    expect(
      (await api.handleRequest(req("/api/items", { method: "PATCH", headers: admin, body: {} })))
        .status,
    ).toBe(404);
  });
});
