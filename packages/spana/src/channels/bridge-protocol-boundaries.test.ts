import { describe, expect, it } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { isRecord } from "../core/type-guards.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { createSpanaBridgeChannel } from "./bridge-server.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { Selector } from "../schemas/selector.js";

type Server = ReturnType<typeof createSpanaBridgeChannel>;

interface ClientHarness {
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
  respond: (fn: (frame: Record<string, unknown>) => unknown) => void;
}

async function connectClient(server: Server): Promise<ClientHarness> {
  const url = server.url;
  if (!url) throw new Error("bridge server is not listening");
  const frames: Array<Record<string, unknown>> = [];
  let responder: (frame: Record<string, unknown>) => unknown = () => null;
  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url);
    const nonce = randomBytes(32).toString("hex");
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ type: "auth-init", nonce }));
    });
    socket.addEventListener("close", () => reject(new Error("closed before auth-ready")));
    socket.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (!isRecord(message)) return;
      if (message["type"] === "auth-challenge" && typeof message["challenge"] === "string") {
        const proof = createHmac("sha256", server.token)
          .update(`spana-bridge:v1:app:${nonce}:${message["challenge"]}`)
          .digest("hex");
        socket.send(JSON.stringify({ type: "auth-response", proof, meta: {} }));
      }
      if (message["type"] === "auth-ready") resolve(socket);
    });
  });
  ws.addEventListener("message", (event) => {
    const message: unknown = JSON.parse(String(event.data));
    if (!isRecord(message) || typeof message["id"] !== "number") return;
    frames.push(message);
    const result = responder(message);
    ws.send(JSON.stringify({ id: message["id"], result }));
  });
  return {
    ws,
    frames,
    respond(fn) {
      responder = fn;
    },
  };
}

async function withBridge(
  run: (server: Server, client: ClientHarness) => Promise<void>,
  options: Parameters<typeof createSpanaBridgeChannel>[0] = {},
): Promise<void> {
  const server = createSpanaBridgeChannel({ port: 0, ...options });
  await server.start();
  const client = await connectClient(server);
  try {
    await run(server, client);
  } finally {
    client.ws.close();
    await server.disconnect();
  }
}

describe("bridge protocol frame contracts", () => {
  it("sends ascending-id frames with method and params, defaulting params to an empty object", async () => {
    await withBridge(async (server, client) => {
      client.respond(() => true);
      await server.call("one");
      await server.call("two", { a: 1 });
      expect(client.frames.length).toBe(2);
      expect(client.frames[0]?.["method"]).toBe("one");
      expect(client.frames[0]?.["params"]).toEqual({});
      expect(client.frames[1]?.["method"]).toBe("two");
      expect(client.frames[1]?.["params"]).toEqual({ a: 1 });
      const firstId = client.frames[0]?.["id"];
      const secondId = client.frames[1]?.["id"];
      expect(typeof firstId).toBe("number");
      expect(
        typeof secondId === "number" && typeof firstId === "number" && secondId > firstId,
      ).toBe(true);
    });
  });

  it("error responses reject with the remote message in string, object, and json forms", async () => {
    const server = createSpanaBridgeChannel({ port: 0 });
    await server.start();
    const url = server.url;
    if (!url) throw new Error("not listening");
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(url);
      const nonce = randomBytes(32).toString("hex");
      socket.addEventListener("open", () =>
        socket.send(JSON.stringify({ type: "auth-init", nonce })),
      );
      socket.addEventListener("close", () => reject(new Error("closed")));
      socket.addEventListener("message", (event) => {
        const message: unknown = JSON.parse(String(event.data));
        if (!isRecord(message)) return;
        if (message["type"] === "auth-challenge" && typeof message["challenge"] === "string") {
          const proof = createHmac("sha256", server.token)
            .update(`spana-bridge:v1:app:${nonce}:${message["challenge"]}`)
            .digest("hex");
          socket.send(JSON.stringify({ type: "auth-response", proof, meta: {} }));
        }
        if (message["type"] === "auth-ready") resolve(socket);
      });
    });
    const errors = ["plain failure", { message: "object failure" }, 42];
    let index = 0;
    ws.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (!isRecord(message) || typeof message["id"] !== "number") return;
      const error = errors[index++] ?? "plain failure";
      ws.send(JSON.stringify({ id: message["id"], error }));
    });
    try {
      expect(await rejectionOf(server.call("m1"))).toContain("plain failure");
      expect(await rejectionOf(server.call("m2"))).toContain("object failure");
      expect(await rejectionOf(server.call("m3"))).toContain("42");
    } finally {
      ws.close();
      await server.disconnect();
    }
  });

  it("ignores malformed and unknown-id messages without disturbing pending calls", async () => {
    await withBridge(async (server, client) => {
      client.respond(() => "fine");
      const pending = server.call("method");
      client.ws.send("not json at all");
      client.ws.send(JSON.stringify({ id: 99999, result: "alien" }));
      client.ws.send(JSON.stringify({ noId: true }));
      expect(await pending).toBe("fine");
    });
  });

  it("native-capable selectors use the query method, complex ones evaluate a script", async () => {
    await withBridge(async (server, client) => {
      client.respond(() => []);
      await server.query({ testID: "submit" });
      await server.query("css-like-string");
      await server.query({ testID: "x", text: "extra-key-makes-it-complex" });
      await server.query({ text: /regex/ });
      const methods = client.frames.map((f) => f["method"]);
      expect(methods).toEqual(["query", "query", "evaluate", "evaluate"]);
      const evalFrame = client.frames[2];
      const params = evalFrame?.["params"];
      expect(isRecord(params) && typeof params["script"] === "string").toBe(true);
    });
  });

  it("tap follows the same native lattice", async () => {
    await withBridge(async (server, client) => {
      client.respond(() => true);
      await server.tapDom({ accessibilityLabel: "OK" });
      await server.tapDom({ role: "button", name: "OK" });
      await server.tapDom(uncheckedCast<Selector>({ role: "button", name: "OK", extra: 1 }));
      const methods = client.frames.map((f) => f["method"]);
      expect(methods).toEqual(["tap", "tap", "evaluate"]);
    });
  });

  it("degenerate query and waitForMatch results degrade instead of throwing", async () => {
    await withBridge(async (server, client) => {
      client.respond(() => "not-an-array");
      expect(await server.query({ testID: "x" })).toEqual([]);
      expect(await server.waitForSelector({ testID: "x" })).toEqual([]);
      expect(
        await server.waitForMatch({ testID: "x" }, { kind: "containsText", expected: "y" }),
      ).toEqual({ matched: false });
    });
  });

  it("mockNetwork serializes regex and string matchers exactly", async () => {
    await withBridge(async (server, client) => {
      client.respond(() => null);
      await server.mockNetwork(/api\/users\/\d+/i, { json: {} });
      await server.blockNetwork("*/tracking/*");
      const first = client.frames[0]?.["params"];
      const second = client.frames[1]?.["params"];
      expect(isRecord(first) && isRecord(first["matcher"]) && first["matcher"]).toEqual({
        type: "regexp",
        source: "api\\/users\\/\\d+",
        flags: "i",
      });
      expect(isRecord(second) && isRecord(second["matcher"]) && second["matcher"]).toEqual({
        type: "string",
        pattern: "*/tracking/*",
      });
    });
  });

  it("a disconnect rejects in-flight calls", async () => {
    await withBridge(async (server, client) => {
      client.respond(() => new Promise(() => {}));
      // never-responding frame: drop the responder so no reply is sent
      client.respond(() => {
        client.ws.send = () => {};
        return null;
      });
      const pending = server.call("dangling");
      const assertion = rejectionOf(pending);
      client.ws.close();
      expect(await assertion).toContain("spana-bridge");
    });
  });
});
