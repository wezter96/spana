/**
 * A WebSocket client for DevTools endpoints on this machine, used on Node. Node's own `WebSocket`
 * loads all of undici, which costs ~30 ms of every run; this needs only `node:net`.
 */
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { connect } from "node:net";
import type { MinimalWebSocket, MinimalWebSocketEvent } from "./cdp-client-types.js";

const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const TEXT = 1;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

/** A final client frame, masked as RFC 6455 asks of every client. */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const size = payload.length;
  const head = Buffer.alloc(14);
  head[0] = 0x80 | opcode;
  let end = 2;
  if (size < 126) {
    head[1] = 0x80 | size;
  } else if (size < 65_536) {
    head[1] = 0x80 | 126;
    end = head.writeUInt16BE(size, 2);
  } else {
    head[1] = 0x80 | 127;
    end = head.writeBigUInt64BE(BigInt(size), 2);
  }
  const mask = randomBytes(4);
  mask.copy(head, end);
  const frame = Buffer.concat([head.subarray(0, end + 4), payload]);
  for (let i = end + 4; i < frame.length; i++) {
    frame[i] = (frame[i] ?? 0) ^ (mask[(i - end) & 3] ?? 0);
  }
  return frame;
}

interface FrameHeader {
  readonly fin: boolean;
  readonly opcode: number;
  readonly start: number;
  readonly end: number;
}

function readHeader(bytes: Buffer): FrameHeader | undefined {
  const [first, second] = bytes;
  if (first === undefined || second === undefined) return undefined;
  if (second & 0x80 || first & 0x70) throw new Error("invalid WebSocket frame");
  const short = second & 0x7f;
  let start = 2;
  let size = short;
  if (short === 126) {
    if (bytes.length < 4) return undefined;
    start = 4;
    size = bytes.readUInt16BE(2);
  } else if (short === 127) {
    if (bytes.length < 10) return undefined;
    start = 10;
    size = Number(bytes.readBigUInt64BE(2));
  }
  return { fin: (first & 0x80) !== 0, opcode: first & 0x0f, start, end: start + size };
}

/** Cuts a byte stream into frames; a large frame's chunks are joined once, when all are here. */
export function createFrameReader(onFrame: (opcode: number, fin: boolean, data: Buffer) => void) {
  let chunks: Buffer[] = [];
  let have = 0;
  let need = 2;
  return (chunk: Buffer): void => {
    chunks.push(chunk);
    have += chunk.length;
    if (have < need) return;
    let bytes = chunks.length === 1 ? chunk : Buffer.concat(chunks);
    let header = readHeader(bytes);
    while (header && bytes.length >= header.end) {
      const data = bytes.subarray(header.start, header.end);
      bytes = bytes.subarray(header.end);
      if (header.opcode >= CLOSE && (!header.fin || data.length > 125)) {
        throw new Error("invalid WebSocket frame");
      }
      onFrame(header.opcode, header.fin, data);
      header = readHeader(bytes);
    }
    chunks = [bytes];
    have = bytes.length;
    need = header?.end ?? have + 1;
  };
}

/** The bytes after a good handshake reply, `undefined` while it is incomplete. */
function afterHandshake(reply: Buffer, key: string): Buffer | undefined {
  const end = reply.indexOf("\r\n\r\n");
  if (end === -1) return undefined;
  const head = reply.toString("latin1", 0, end);
  const accept = createHash("sha1")
    .update(key + ACCEPT_GUID)
    .digest("base64");
  const got = /\r\nsec-websocket-accept:[ \t]*(\S+)/i.exec(head)?.[1];
  if (!/^HTTP\/1\.1 101\b/.test(head) || got !== accept) {
    throw new Error(`Unexpected WebSocket reply: ${head.split("\r\n")[0]}`);
  }
  return reply.subarray(end + 4);
}

export function loopbackWebSocket(rawUrl: string): MinimalWebSocket {
  const url = new URL(rawUrl);
  const events = new EventEmitter();
  // `emit("error")` without a listener throws; a WebSocket stays silent.
  events.on("error", () => {});
  const key = randomBytes(16).toString("base64");
  let readyState = 0;
  let reply = Buffer.alloc(0);
  let parts: Buffer[] = [];
  let fragmentedMessage = false;

  const socket = connect({
    host: url.hostname.replaceAll(/^\[|\]$/g, ""),
    port: Number(url.port || 80),
    noDelay: true,
  });
  const close = () => {
    if (readyState >= 2) return;
    if (readyState === 1) socket.end(encodeFrame(CLOSE, Buffer.alloc(0)));
    else socket.destroy();
    readyState = 2;
    socket.unref();
  };
  const readFrames = createFrameReader((opcode, fin, data) => {
    if (opcode === PING) socket.write(encodeFrame(PONG, data));
    else if (opcode === CLOSE) close();
    else if (opcode < CLOSE) {
      const continuation = opcode === 0;
      if (continuation !== fragmentedMessage) {
        throw new Error("invalid WebSocket frame");
      }
      parts.push(data);
      if (!fin) {
        fragmentedMessage = true;
        return;
      }
      fragmentedMessage = false;
      const text = (parts.length === 1 ? data : Buffer.concat(parts)).toString("utf8");
      parts = [];
      if (readyState === 1) events.emit("message", { data: text });
    }
  });
  socket.on("connect", () => {
    socket.write(
      `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
  });
  socket.on("data", (chunk: Buffer) => {
    try {
      if (readyState !== 0) {
        readFrames(chunk);
        return;
      }
      reply = Buffer.concat([reply, chunk]);
      const rest = afterHandshake(reply, key);
      if (!rest) return;
      readyState = 1;
      events.emit("open", {});
      if (rest.length > 0) readFrames(rest);
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.on("error", (error) => events.emit("error", { message: error.message }));
  socket.on("close", () => {
    readyState = 3;
    events.emit("close", {});
  });

  return {
    get readyState() {
      return readyState;
    },
    send(data) {
      if (readyState === 0) throw new Error("WebSocket is still connecting");
      if (readyState === 1) socket.write(encodeFrame(TEXT, Buffer.from(data, "utf8")));
    },
    close,
    addEventListener(type, listener: (event: MinimalWebSocketEvent) => void) {
      events.on(type, listener);
    },
    removeEventListener(type, listener) {
      events.off(type, listener);
    },
  };
}
