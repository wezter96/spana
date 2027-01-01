import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";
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
    for (const text of [
      "",
      "å“🙂",
      "a".repeat(126),
      "c".repeat(65_535),
      "d".repeat(65_536),
      "b".repeat(70_000),
      "ö".repeat(3_000_000),
    ]) {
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

function serverFrame(opcode: number, text: string, fin: boolean): Buffer {
  const payload = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]), payload]);
}

async function serveRawFrames(
  frames: readonly Buffer[],
): Promise<{ server: Server; port: number }> {
  const rawServer = createServer((socket) => {
    socket.on("end", () => socket.end());
    socket.once("data", (request) => {
      const key = /\r\nsec-websocket-key:[ \t]*(\S+)/i.exec(request.toString("latin1"))?.[1];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      for (const frame of frames) socket.write(frame);
    });
  });
  await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
  const address = rawServer.address();
  if (typeof address !== "object" || !address) throw new Error("missing raw server port");
  return { server: rawServer, port: address.port };
}

async function closeServer(netServer: Server): Promise<void> {
  await new Promise<void>((resolve) => netServer.close(() => resolve()));
}

describe("loopback websocket protocol boundaries", () => {
  test("assembles fragmented messages and rejects a continuation without a message", async () => {
    const valid = await serveRawFrames([serverFrame(1, "he", false), serverFrame(0, "y", true)]);
    const fragmented = open(`ws://127.0.0.1:${valid.port}/`);
    expect(await fragmented.next()).toBe("open");
    expect(await fragmented.next()).toBe("hey");
    fragmented.ws.close();
    expect(await fragmented.next()).toBe("close");
    await closeServer(valid.server);

    const invalid = await serveRawFrames([serverFrame(0, "bad", true)]);
    const continuation = open(`ws://127.0.0.1:${invalid.port}/`);
    expect(await continuation.next()).toBe("open");
    expect(await continuation.next()).toBe("error invalid WebSocket frame");
    expect(await continuation.next()).toBe("close");
    await closeServer(invalid.server);

    const nested = await serveRawFrames([serverFrame(1, "he", false), serverFrame(1, "bad", true)]);
    const nestedData = open(`ws://127.0.0.1:${nested.port}/`);
    expect(await nestedData.next()).toBe("open");
    expect(await nestedData.next()).toBe("error invalid WebSocket frame");
    expect(await nestedData.next()).toBe("close");
    await closeServer(nested.server);
  });

  test("enforces send lifecycle and unregisters listeners exactly", async () => {
    const conn = open(`ws://127.0.0.1:${server.port}/`);
    expect(conn.ws.readyState).toBe(0);
    expect(() => conn.ws.send("early")).toThrow("WebSocket is still connecting");
    expect(await conn.next()).toBe("open");

    let extraMessages = 0;
    const extraListener = () => {
      extraMessages += 1;
    };
    conn.ws.addEventListener("message", extraListener);
    if (!conn.ws.removeEventListener) throw new Error("missing removeEventListener");
    conn.ws.removeEventListener("message", extraListener);
    conn.ws.send("echo");
    expect(await conn.next()).toBe("echo");
    expect(extraMessages).toBe(0);

    conn.ws.close();
    expect(conn.ws.readyState).toBe(2);
    conn.ws.send("ignored");
    expect(await conn.next()).toBe("close");
  });

  test("close while connecting destroys the socket without opening", async () => {
    const conn = open(`ws://127.0.0.1:${server.port}/`);
    conn.ws.close();
    expect(conn.ws.readyState).toBe(2);
    expect(await conn.next()).toBe("close");
    expect(conn.ws.readyState).toBe(3);
  });

  test("rejects fragmented and oversized control frames", () => {
    const fragmentedPing = serverFrame(9, "hi", false);
    const oversizedClose = Buffer.concat([Buffer.from([0x88, 126, 0, 126]), Buffer.alloc(126)]);
    for (const frame of [fragmentedPing, oversizedClose]) {
      const read = createFrameReader(() => {});
      expect(() => read(frame)).toThrow("invalid WebSocket frame");
    }
  });

  test("rejects masked server frames and reserved bits without emitting partial frames", () => {
    for (const frame of [Buffer.from([0x81, 0x80]), Buffer.from([0xc1, 0])]) {
      const frames: string[] = [];
      const read = createFrameReader(() => frames.push("unexpected"));
      expect(() => read(frame)).toThrow("invalid WebSocket frame");
      expect(frames).toEqual([]);
    }

    const frames: string[] = [];
    const read = createFrameReader(() => frames.push("unexpected"));
    read(Buffer.from([0x81, 126, 0]));
    expect(frames).toEqual([]);
  });
});
