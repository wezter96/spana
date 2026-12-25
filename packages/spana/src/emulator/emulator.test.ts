import { afterEach, describe, expect, test } from "bun:test";
import { isRecord } from "../core/type-guards.js";
import { createAiChatEmulator, createApiEmulator, openSqliteDb } from "./index.js";

describe("SQLite-backed ApiEmulator & AiChatEmulator", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  test("opens native bun:sqlite in Bun and supports sub-ms serialize/restore", () => {
    const db = openSqliteDb();
    try {
      expect(db.backend).toBe("bun:sqlite");
      db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)");
      db.run("INSERT INTO items (id, val) VALUES (?, ?)", ["a", "initial"]);
      const snap = db.serialize();
      db.run("UPDATE items SET val = ? WHERE id = ?", ["mutated", "a"]);
      expect(db.get("SELECT val FROM items WHERE id = ?", ["a"])?.["val"]).toBe("mutated");
      db.restore(snap);
      expect(db.get("SELECT val FROM items WHERE id = ?", ["a"])?.["val"]).toBe("initial");
    } finally {
      db.close();
    }
  });

  test("enforces full CRUD, RBAC, slot isolation, and HTTP control endpoints", async () => {
    const emulator = createApiEmulator({
      resources: {
        contexts: {
          seed: [
            { id: "c1", workspaceId: "ws-1", title: "Brand Guidelines", kind: "brand" },
            { id: "c2", workspaceId: "ws-2", title: "Competitors", kind: "competitor" },
          ],
          permissions: {
            list: ["owner", "admin", "member", "viewer"],
            get: ["owner", "admin", "member", "viewer"],
            create: ["owner", "admin", "member"],
            update: ["owner", "admin"],
            delete: ["owner", "admin"],
          },
          validate: (body, op) => {
            if (op === "create" && (typeof body["title"] !== "string" || !body["title"])) {
              return "title is required";
            }
            return null;
          },
        },
      },
    });
    const started = await emulator.start();
    cleanups.push(async () => {
      await started.close();
      await emulator.close();
    });

    // Unauthenticated rejected
    const unauth = await fetch(`${started.url}/api/contexts`);
    expect(unauth.status).toBe(401);

    // Viewer can list/filter but cannot create/delete
    const listWs1 = await fetch(`${started.url}/api/contexts?workspaceId=ws-1`, {
      headers: { "x-test-role": "viewer", "x-spana-slot": "worker-a" },
    });
    expect(listWs1.status).toBe(200);
    const ws1Raw: unknown = await listWs1.json();
    const ws1Rows = Array.isArray(ws1Raw) ? ws1Raw : [];
    expect(ws1Rows).toHaveLength(1);
    const firstRow = ws1Rows[0];
    expect(isRecord(firstRow) ? firstRow["id"] : undefined).toBe("c1");

    const viewerCreate = await fetch(`${started.url}/api/contexts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-role": "viewer",
        "x-spana-slot": "worker-a",
      },
      body: JSON.stringify({ title: "Nope" }),
    });
    expect(viewerCreate.status).toBe(403);

    // Admin creates in worker-a; worker-b stays isolated
    const createdRes = await fetch(`${started.url}/api/contexts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-role": "admin",
        "x-spana-slot": "worker-a",
      },
      body: JSON.stringify({ title: "Execution Plan", workspaceId: "ws-1" }),
    });
    expect(createdRes.status).toBe(201);
    const createdRaw: unknown = await createdRes.json();
    const createdId =
      isRecord(createdRaw) && typeof createdRaw["id"] === "string" ? createdRaw["id"] : "";
    expect(createdId.length).toBeGreaterThan(0);

    const workerB = await fetch(`${started.url}/api/contexts`, {
      headers: { "x-test-role": "admin", "x-spana-slot": "worker-b" },
    });
    const workerBRows: unknown = await workerB.json();
    expect(Array.isArray(workerBRows) ? workerBRows.length : -1).toBe(2);

    // Snapshot & restore on worker-a
    const snapRes = await fetch(`${started.url}/__spana/snapshot/after-create`, {
      method: "POST",
      headers: { "x-spana-slot": "worker-a" },
    });
    expect(snapRes.status).toBe(200);

    const patchRes = await fetch(`${started.url}/api/contexts/${createdId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-test-role": "admin",
        "x-spana-slot": "worker-a",
      },
      body: JSON.stringify({ title: "Updated Plan" }),
    });
    expect(patchRes.status).toBe(200);
    const patchedRaw: unknown = await patchRes.json();
    expect(isRecord(patchedRaw) ? patchedRaw["title"] : undefined).toBe("Updated Plan");

    const restoreRes = await fetch(`${started.url}/__spana/restore/after-create`, {
      method: "POST",
      headers: { "x-spana-slot": "worker-a" },
    });
    expect(restoreRes.status).toBe(200);
    const afterRestore = await fetch(`${started.url}/api/contexts/${createdId}`, {
      headers: { "x-test-role": "admin", "x-spana-slot": "worker-a" },
    });
    const restoredRaw: unknown = await afterRestore.json();
    expect(isRecord(restoredRaw) ? restoredRaw["title"] : undefined).toBe("Execution Plan");

    // Reset worker-a back to seed
    await fetch(`${started.url}/__spana/reset`, {
      method: "POST",
      headers: { "x-spana-slot": "worker-a" },
    });
    const afterReset = await fetch(`${started.url}/api/contexts/${createdId}`, {
      headers: { "x-test-role": "admin", "x-spana-slot": "worker-a" },
    });
    expect(afterReset.status).toBe(404);
  });

  test("streams OpenAI, Anthropic, Vercel AI, raw SSE, and NDJSON chat mocks with tool calls & citations", async () => {
    const formats = ["openai", "anthropic", "vercel-ai", "raw-sse", "ndjson"] as const;
    await Promise.all(
      formats.map(async (format) => {
        const mock = createAiChatEmulator({
          format,
          turns: [
            {
              match: /competitor/i,
              content: "Top rivals analyzed.",
              chunkSize: 8,
              citations: [{ id: "src-1", title: "Market Report", url: "https://example.com/r" }],
              toolCalls: [{ name: "query_context", arguments: { topic: "competitor" } }],
            },
            {
              match: "fail-mid",
              chunks: ["hello ", "world"],
              failAfterChunk: 0,
              error: "stream interrupted",
            },
          ],
        });

        const okRes = mock.handleRequest({
          method: "POST",
          url: "http://127.0.0.1/api/chat",
          headers: { "content-type": "application/json" },
          bodyText: JSON.stringify({
            messages: [{ role: "user", content: "List competitor sources" }],
          }),
        });
        expect(okRes.status).toBe(200);
        const okText = await okRes.text();
        expect(okText).toContain("Top riva");
        expect(okText).toContain("query_context");
        expect(okText).toContain("src-1");

        const errRes = mock.handleRequest({
          method: "POST",
          url: "http://127.0.0.1/api/chat",
          headers: { "content-type": "application/json" },
          bodyText: JSON.stringify({ prompt: "fail-mid" }),
        });
        const errText = await errRes.text();
        expect(errText).toContain("stream interrupted");
        expect(mock.history()).toHaveLength(2);
      }),
    );
  });

  test("mounts AI chat stream inside ApiEmulator HTTP server", async () => {
    const emulator = createApiEmulator();
    const mock = createAiChatEmulator({
      format: "openai",
      turns: [{ match: "hello", content: "Hello from mocked AI!", chunkSize: 10 }],
    });
    emulator.mountAiChat("/api/chat", mock);
    const started = await emulator.start();
    cleanups.push(async () => {
      await started.close();
      await emulator.close();
    });

    const res = await fetch(`${started.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello agent" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    expect(body).toContain("Hello from");
    expect(body).toContain("[DONE]");
  });
});
