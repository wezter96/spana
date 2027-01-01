import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { startMinimalWsServer, type MinimalWsServer, type WsConnection } from "./ws-server.js";

interface CapturedConnection {
  readonly connection: WsConnection;
  readonly messages: string[];
  closes: number;
}

let server: MinimalWsServer;
const queuedConnections: CapturedConnection[] = [];
const waitingConnections: Array<(connection: CapturedConnection) => void> = [];

function nextConnection(): Promise<CapturedConnection> {
  const queued = queuedConnections.shift();
  if (queued) return Promise.resolve(queued);
  return new Promise((resolve) => waitingConnections.push(resolve));
}

beforeAll(async () => {
  server = await startMinimalWsServer("127.0.0.1", 0);
  server.onConnection((connection) => {
    const captured: CapturedConnection = { connection, messages: [], closes: 0 };
    connection.onMessage((text) => {
      captured.messages.push(text);
      connection.send(text);
    });
    connection.onClose(() => {
      captured.closes++;
    });
    const waiting = waitingConnections.shift();
    if (waiting) waiting(captured);
    else queuedConnections.push(captured);
  });
});

afterAll(async () => {
  await server.close();
});

function openClient(url: string) {
  const ws = new WebSocket(url);
  const seen: string[] = [];
  const waiting: Array<(entry: string) => void> = [];
  const push = (entry: string) => {
    const resolve = waiting.shift();
    if (resolve) resolve(entry);
    else seen.push(entry);
  };
  ws.addEventListener("open", () => push("open"));
  ws.addEventListener("close", () => push("close"));
  ws.addEventListener("message", (event) => push(String(event.data)));
  const next = () =>
    new Promise<string>((resolve) => {
      const entry = seen.shift();
      if (entry === undefined) waiting.push(resolve);
      else resolve(entry);
    });
  return { ws, next };
}

function maskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const header = Buffer.alloc(2 + 4);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = 0x80 | payload.length;
  mask.copy(header, 2);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] = (masked[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, masked]);
}

function unmaskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]), payload]);
}

class RawReader {
  private buffer = Buffer.alloc(0);
  private pending: { count: number; resolve: (chunk: Buffer) => void } | undefined;

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.flush();
    });
  }

  read(count: number): Promise<Buffer> {
    if (this.buffer.length >= count) {
      const out = this.buffer.subarray(0, count);
      this.buffer = this.buffer.subarray(count);
      return Promise.resolve(Buffer.from(out));
    }
    return new Promise((resolve) => {
      this.pending = { count, resolve };
    });
  }

  private flush(): void {
    const pending = this.pending;
    if (!pending || this.buffer.length < pending.count) return;
    this.pending = undefined;
    const out = this.buffer.subarray(0, pending.count);
    this.buffer = this.buffer.subarray(pending.count);
    pending.resolve(Buffer.from(out));
  }
}

async function connectRaw(port: number): Promise<{ socket: Socket; reader: RawReader }> {
  const socket = connect({ host: "127.0.0.1", port });
  await once(socket, "connect");
  const reader = new RawReader(socket);
  socket.write(
    "GET / HTTP/1.1\r\n" +
      `Host: 127.0.0.1:${port}\r\n` +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n" +
      "Sec-WebSocket-Version: 13\r\n\r\n",
  );
  let response = Buffer.alloc(0);
  while (!response.subarray(-4).equals(Buffer.from("\r\n\r\n"))) {
    response = Buffer.concat([response, await reader.read(1)]);
  }
  expect(response.toString("utf8")).toContain("101 Switching Protocols");
  return { socket, reader };
}

async function readServerFrame(reader: RawReader): Promise<{ opcode: number; payload: Buffer }> {
  const header = await reader.read(2);
  const first = header[0] ?? 0;
  const second = header[1] ?? 0;
  let length = second & 0x7f;
  if (length === 126) length = (await reader.read(2)).readUInt16BE(0);
  if (length === 127) length = Number((await reader.read(8)).readBigUInt64BE(0));
  return { opcode: first & 0x0f, payload: await reader.read(length) };
}

describe("startMinimalWsServer", () => {
  test("serves health and requires an upgrade for ordinary HTTP", async () => {
    const health = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, connections: 0 });

    const plain = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(plain.status).toBe(426);
    expect(await plain.text()).toBe("Upgrade Required (WebSocket)");
  });

  test("round-trips text in every payload length form", async () => {
    const connectionPromise = nextConnection();
    const client = openClient(server.url);
    expect(await client.next()).toBe("open");
    await connectionPromise;

    for (const text of ["", "hello å🙂", "a".repeat(125), "b".repeat(126), "c".repeat(70_000)]) {
      client.ws.send(text);
      expect(await client.next()).toBe(text);
    }
    client.ws.close();
    expect(await client.next()).toBe("close");
  });

  test("server close propagates its code and close listeners run once", async () => {
    const connectionPromise = nextConnection();
    const client = openClient(server.url);
    expect(await client.next()).toBe("open");
    const captured = await connectionPromise;
    const closeCode = new Promise<number>((resolve) => {
      client.ws.addEventListener("close", (event) => resolve(event.code));
    });

    captured.connection.close(4000);
    captured.connection.close(4001);

    expect(await closeCode).toBe(4000);
    expect(captured.connection.isOpen).toBe(false);
    expect(captured.closes).toBe(1);
  });

  test("reassembles fragmented masked text and answers masked ping frames", async () => {
    const connectionPromise = nextConnection();
    const raw = await connectRaw(server.port);
    const captured = await connectionPromise;

    raw.socket.write(maskedFrame(0x2, Buffer.from("bin"), false));
    raw.socket.write(maskedFrame(0x0, Buffer.from("ary"), true));
    raw.socket.write(maskedFrame(0x1, Buffer.from("hel"), false));
    raw.socket.write(maskedFrame(0x0, Buffer.from("lo"), true));
    const echo = await readServerFrame(raw.reader);
    expect(echo.opcode).toBe(0x1);
    expect(echo.payload.toString("utf8")).toBe("hello");
    expect(captured.messages).toEqual(["hello"]);

    raw.socket.write(maskedFrame(0x9, Buffer.from("ping")));
    const pong = await readServerFrame(raw.reader);
    expect(pong.opcode).toBe(0xa);
    expect(pong.payload.toString("utf8")).toBe("ping");
    raw.socket.destroy();
  });

  test("rejects malformed client frames with a 1002 protocol close", async () => {
    const expectProtocolClose = async (frame: Buffer) => {
      const connectionPromise = nextConnection();
      const raw = await connectRaw(server.port);
      const captured = await connectionPromise;
      raw.socket.write(frame);
      const close = await readServerFrame(raw.reader);
      expect(close.opcode).toBe(0x8);
      expect(close.payload.readUInt16BE(0)).toBe(1002);
      expect(captured.messages).toEqual([]);
      expect(captured.connection.isOpen).toBe(false);
      raw.socket.destroy();
    };

    await expectProtocolClose(unmaskedFrame(0x1, Buffer.from("plain")));

    const reservedBits = maskedFrame(0x1, Buffer.from("reserved"));
    reservedBits[0] = (reservedBits[0] ?? 0) | 0x40;
    await expectProtocolClose(reservedBits);

    await expectProtocolClose(maskedFrame(0x0, Buffer.from("orphan")));
    await expectProtocolClose(
      Buffer.concat([
        maskedFrame(0x1, Buffer.from("hel"), false),
        maskedFrame(0x1, Buffer.from("nested"), true),
      ]),
    );
    await expectProtocolClose(maskedFrame(0x9, Buffer.from("x"), false));
    await expectProtocolClose(Buffer.from([0x09, 0x81, 1, 2, 3, 4]));
    await expectProtocolClose(Buffer.from([0x88, 0xfe, 0, 126, 1, 2, 3, 4]));
    await expectProtocolClose(maskedFrame(0x8, Buffer.from([0])));
    await expectProtocolClose(maskedFrame(0xb, Buffer.from("reserved")));
  });
});
