import { describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { isRecord } from "../../core/type-guards.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import { NativeBridgeClient } from "./client.js";

type BridgeHandler = (message: Record<string, unknown>, socket: Socket) => void;

interface BridgeServerHarness {
  readonly port: number;
  readonly received: Array<Record<string, unknown>>;
  readonly closed: Promise<void>;
  socket(): Socket;
  send(payload: object): void;
  waitForOp(op: string): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function startBridgeServer(handler: BridgeHandler): Promise<BridgeServerHarness> {
  const received: Array<Record<string, unknown>> = [];
  const waiting = new Map<string, Array<(message: Record<string, unknown>) => void>>();
  let activeSocket: Socket | undefined;
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server: Server = createServer((socket) => {
    activeSocket = socket;
    socket.once("close", () => markClosed());
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const message: unknown = JSON.parse(line);
        if (!isRecord(message)) continue;
        const record = message;
        received.push(record);
        const op = typeof record["op"] === "string" ? record["op"] : "";
        for (const resolve of waiting.get(op) ?? []) resolve(record);
        waiting.delete(op);
        handler(record, socket);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const requireSocket = () => {
    if (!activeSocket) throw new Error("native bridge test client is not connected");
    return activeSocket;
  };
  return {
    port,
    received,
    closed,
    socket: requireSocket,
    send(payload) {
      requireSocket().write(`${JSON.stringify(payload)}\n`);
    },
    waitForOp(op) {
      const existing = received.find((message) => message["op"] === op);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => {
        waiting.set(op, [...(waiting.get(op) ?? []), resolve]);
      });
    },
    async close() {
      activeSocket?.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function helloOk(message: Record<string, unknown>, socket: Socket): void {
  if (message["op"] === "hello") {
    socket.write(`${JSON.stringify({ id: message["id"], ok: true })}\n`);
  }
}

describe("NativeBridgeClient", () => {
  test("authenticates with an exact hello frame and correlates out-of-order responses", async () => {
    const server = await startBridgeServer(helloOk);
    const client = new NativeBridgeClient({ port: server.port, token: "secret-token" });
    await client.connect();

    expect(server.received[0]).toEqual({ op: "hello", v: 1, token: "secret-token", id: 1 });

    const slow = client.request({ op: "tap", testID: "slow" });
    const fast = client.request({ op: "fill", testID: "fast", text: "x" });
    const slowMessage = await server.waitForOp("tap");
    const fastMessage = await server.waitForOp("fill");
    expect(slowMessage).toMatchObject({ id: 2, op: "tap" });
    expect(fastMessage).toMatchObject({ id: 3, op: "fill" });

    server.send({ id: 3, ok: true, result: "fast-result" });
    server.send({ id: 2, ok: true, result: "slow-result" });
    expect(await fast).toMatchObject({ result: "fast-result" });
    expect(await slow).toMatchObject({ result: "slow-result" });
    client.close();
    await server.close();
  });

  test("ignores malformed and unknown frames while preserving the matching error", async () => {
    const server = await startBridgeServer(helloOk);
    const client = new NativeBridgeClient({ port: server.port, token: "secret-token" });
    await client.connect();

    const request = client.request({ op: "expectVisible", testID: "missing" });
    const message = await server.waitForOp("expectVisible");
    server.socket().write('not json\n{"id":99,"ok":true}\n');
    server.send({ id: message["id"], ok: false, error: "element missing" });

    expect(await rejectionOf(request)).toBe("element missing");
    client.close();
    await server.close();
  });

  test("rejects pending and later requests when the bridge socket closes", async () => {
    const server = await startBridgeServer(helloOk);
    const client = new NativeBridgeClient({ port: server.port, token: "secret-token" });
    await client.connect();

    const pending = client.request({ op: "batch" });
    await server.waitForOp("batch");
    server.socket().destroy();

    expect(await rejectionOf(pending)).toBe("NativeBridge connection closed");
    expect(await rejectionOf(client.request({ op: "tap" }))).toBe(
      "NativeBridge client is not connected",
    );
    await server.close();
  });

  test("closes the socket when authentication fails instead of leaking the bridge connection", async () => {
    const server = await startBridgeServer((message, socket) => {
      if (message["op"] === "hello") {
        socket.write(`${JSON.stringify({ id: message["id"], ok: false, error: "bad token" })}\n`);
      }
    });
    const client = new NativeBridgeClient({ port: server.port, token: "wrong" });

    expect(await rejectionOf(client.connect())).toBe("bad token");
    await server.closed;
    await server.close();
  });
});
