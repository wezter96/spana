import { afterAll, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { createFrameReader, loopbackWebSocket } from "./loopback-websocket.js";

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request, srv) =>
    srv.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 }),
  websocket: {
    maxPayloadLength: 64 * 1024 * 1024,
    message(ws, message) {
      if (message === "ping me") ws.ping("hi");
      else if (message === "close me") ws.close();
      else ws.send(message);
    },
    pong(ws, data) {
      ws.send(`pong ${data.toString()}`);
    },
  },
});
afterAll(() => server.stop(true));

function open(url: string) {
  const ws = loopbackWebSocket(url);
  const seen: string[] = [];
  const waiting: Array<(entry: string) => void> = [];
  const push = (entry: string) => {
    const next = waiting.shift();
    if (next) next(entry);
    else seen.push(entry);
  };
  ws.addEventListener("open", () => push("open"));
  ws.addEventListener("close", () => push("close"));
  ws.addEventListener("error", (event) => push(`error ${String(event.message)}`));
  ws.addEventListener("message", (event) => push(String(event.data)));
  const next = () =>
    new Promise<string>((resolve) => {
      const entry = seen.shift();
      if (entry === undefined) waiting.push(resolve);
      else resolve(entry);
    });
  return { ws, next };
}

describe("loopbackWebSocket", () => {
  test("echoes every payload length form, answers pings and closes", async () => {
    const { ws, next } = open(`ws://127.0.0.1:${server.port}/devtools?x=1`);
    expect(await next()).toBe("open");
    for (const text of ["", "å“🙂", "a".repeat(126), "b".repeat(70_000), "ö".repeat(3_000_000)]) {
      ws.send(text);
      expect((await next()) === text).toBe(true);
    }
    ws.send("ping me");
    expect(await next()).toBe("pong hi");
    ws.close();
    expect(await next()).toBe("close");
    expect(ws.readyState).toBe(3);
  });

  test("reports a close from the server, a refused upgrade and a refused connection", async () => {
    const closed = open(`ws://127.0.0.1:${server.port}/`);
    expect(await closed.next()).toBe("open");
    closed.ws.send("close me");
    expect(await closed.next()).toBe("close");

    const plain = createServer((socket) => {
      socket.resume().end("HTTP/1.1 404 Not Found\r\n\r\n");
    });
    await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
    const address = plain.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const refused = open(`ws://127.0.0.1:${port}/`);
    expect(await refused.next()).toBe("error Unexpected WebSocket reply: HTTP/1.1 404 Not Found");
    expect(await refused.next()).toBe("close");

    await new Promise((resolve) => plain.close(resolve));
    const nobody = open(`ws://127.0.0.1:${port}/`);
    expect(await nobody.next()).toMatch(/^error /);
    expect(await nobody.next()).toBe("close");
  });
});

test("createFrameReader gives the same frames for any chunk sizes", () => {
  const big = Buffer.alloc(300, 120);
  const stream = Buffer.concat([
    Buffer.from([0x01, 2, 104, 101]),
    Buffer.from([0x80, 1, 121]),
    Buffer.from([0x81, 126, 1, 44]),
    big,
    Buffer.from([0x81, 0]),
  ]);
  for (let size = 1; size <= stream.length; size++) {
    const frames: string[] = [];
    const read = createFrameReader((opcode, fin, data) =>
      frames.push(`${opcode} ${fin} ${data.toString()}`),
    );
    for (let at = 0; at < stream.length; at += size) read(stream.subarray(at, at + size));
    expect(frames).toEqual(["1 false he", "0 true y", `1 true ${big.toString()}`, "1 true "]);
  }
});
