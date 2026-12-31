import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface WsConnection {
  readonly id: string;
  readonly isOpen: boolean;
  send(text: string): void;
  close(code?: number): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
}

interface WsLengthHeader {
  readonly payloadLen: number;
  readonly offset: number;
}

interface DecodedWsFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly payload: Buffer;
  readonly remaining: Buffer;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function computeAcceptKey(secWebSocketKey: string): string {
  return createHash("sha1")
    .update(secWebSocketKey + WS_MAGIC_GUID)
    .digest("base64");
}

function readWsPayloadLength(buffer: Buffer, lenCode: number): WsLengthHeader | null {
  if (lenCode === 126) {
    if (buffer.length < 4) return null;
    return { payloadLen: buffer.readUInt16BE(2), offset: 4 };
  }
  if (lenCode === 127) {
    if (buffer.length < 10) return null;
    return { payloadLen: Number(buffer.readBigUInt64BE(2)), offset: 10 };
  }
  return { payloadLen: lenCode, offset: 2 };
}

function unmaskWsPayload(payload: Buffer, maskKey: Buffer): void {
  for (let i = 0; i < payload.length; i++) {
    payload[i] = (payload[i] ?? 0) ^ (maskKey[i % 4] ?? 0);
  }
}

function decodeNextWsFrame(buffer: Buffer): DecodedWsFrame | null {
  if (buffer.length < 2) return null;

  const firstByte = buffer.readUInt8(0);
  const secondByte = buffer.readUInt8(1);
  const fin = (firstByte & 0x80) !== 0;
  const opcode = firstByte & 0x0f;
  const masked = (secondByte & 0x80) !== 0;
  const reservedBits = (firstByte & 0x70) !== 0;
  const validOpcode = opcode <= 0x2 || (opcode >= 0x8 && opcode <= 0xa);
  if (reservedBits || !validOpcode || !masked) throw new Error("invalid WebSocket frame");

  const lengthHeader = readWsPayloadLength(buffer, secondByte & 0x7f);
  if (!lengthHeader) return null;

  if (
    opcode >= 0x8 &&
    (!fin || lengthHeader.payloadLen > 125 || (opcode === 0x8 && lengthHeader.payloadLen === 1))
  ) {
    throw new Error("invalid WebSocket frame");
  }

  const maskLen = masked ? 4 : 0;
  const payloadStart = lengthHeader.offset + maskLen;
  const frameEnd = payloadStart + lengthHeader.payloadLen;
  if (buffer.length < frameEnd) return null;

  const payload = Buffer.from(buffer.subarray(payloadStart, frameEnd));
  unmaskWsPayload(payload, buffer.subarray(lengthHeader.offset, payloadStart));

  return {
    fin,
    opcode,
    payload,
    remaining: buffer.subarray(frameEnd),
  };
}

function writeFrameBestEffort(socket: Duplex, opcode: number, payload: Buffer): void {
  try {
    socket.write(encodeWsFrame(opcode, payload));
  } catch {
    /* ignore */
  }
}

function createConnection(id: string, socket: Duplex): WsConnection {
  let open = true;
  let buffer: Buffer = Buffer.alloc(0);
  let fragmentedChunks: Buffer[] = [];
  const messageListeners: Array<(text: string) => void> = [];
  const closeListeners: Array<() => void> = [];

  const emitClose = () => {
    if (!open) return;
    open = false;
    for (const listener of closeListeners) {
      listener();
    }
  };

  let fragmentedDataOpcode: number | undefined;
  const handleDataFrame = (opcode: number, fin: boolean, payload: Buffer) => {
    let messageOpcode = opcode;
    if (opcode === 0x0) {
      const activeOpcode = fragmentedDataOpcode;
      if (activeOpcode === undefined) throw new Error("invalid WebSocket frame");
      messageOpcode = activeOpcode;
    } else if (fragmentedDataOpcode !== undefined) {
      throw new Error("invalid WebSocket frame");
    }
    if (messageOpcode === 0x1) fragmentedChunks.push(payload);
    if (!fin) {
      fragmentedDataOpcode = messageOpcode;
      return;
    }
    fragmentedDataOpcode = undefined;
    if (messageOpcode !== 0x1) return;
    const text = Buffer.concat(fragmentedChunks).toString("utf-8");
    fragmentedChunks = [];
    for (const listener of messageListeners) {
      listener(text);
    }
  };

  const closeWithCode = (code: number) => {
    if (!open) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    writeFrameBestEffort(socket, 0x8, body);
    socket.end();
    emitClose();
  };

  const processBuffer = () => {
    let frame = decodeNextWsFrame(buffer);
    while (frame !== null) {
      buffer = frame.remaining;

      if (frame.opcode === 0x8) {
        writeFrameBestEffort(socket, 0x8, Buffer.alloc(0));
        socket.end();
        emitClose();
        return;
      }
      if (frame.opcode === 0x9) {
        writeFrameBestEffort(socket, 0xa, frame.payload);
      } else if (frame.opcode <= 0x2) {
        handleDataFrame(frame.opcode, frame.fin, frame.payload);
      }
      frame = decodeNextWsFrame(buffer);
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      processBuffer();
    } catch {
      closeWithCode(1002);
    }
  });
  socket.on("close", emitClose);
  socket.on("error", emitClose);

  return {
    id,
    get isOpen() {
      return open;
    },
    send(text: string) {
      if (!open) return;
      socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf-8")));
    },
    close(code = 1000) {
      closeWithCode(code);
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
  };
}

export interface MinimalWsServer {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  onConnection(listener: (conn: WsConnection) => void): void;
  close(): Promise<void>;
}

/**
 * Zero-dependency RFC 6455 WebSocket server over `node:http`.
 * Works identically under both Bun and Node.js runtimes.
 */
export async function startMinimalWsServer(host = "127.0.0.1", port = 0): Promise<MinimalWsServer> {
  const connectionListeners: Array<(conn: WsConnection) => void> = [];
  const activeConnections = new Set<WsConnection>();
  let nextConnId = 1;

  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          connections: activeConnections.size,
        }),
      );
      return;
    }
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("Upgrade Required (WebSocket)");
  });

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || typeof key !== "string") {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = computeAcceptKey(key);
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    const conn = createConnection(`ws-${nextConnId++}`, socket);
    activeConnections.add(conn);
    conn.onClose(() => {
      activeConnections.delete(conn);
    });

    for (const listener of connectionListeners) {
      listener(conn);
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    port: actualPort,
    host,
    url: `ws://${host.includes(":") ? `[${host}]` : host}:${actualPort}`,
    onConnection(listener) {
      connectionListeners.push(listener);
    },
    async close() {
      for (const conn of activeConnections) {
        conn.close();
      }
      activeConnections.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}
