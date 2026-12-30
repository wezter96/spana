import { describe, expect, it } from "bun:test";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  deserializeBidiRemoteValue,
  WebDriverBidiClient,
  type BidiWebSocketLike,
} from "./bidi-client.js";

type BidiWsListener = Parameters<BidiWebSocketLike["addEventListener"]>[1];

function createSocketHarness(readyState = 1) {
  const listeners = new Map<string, BidiWsListener[]>();
  const sent: string[] = [];
  const ws: BidiWebSocketLike = {
    readyState,
    send(data) {
      sent.push(data);
    },
    close() {},
    addEventListener(type, listener) {
      const existing = listeners.get(type) ?? [];
      existing.push(listener);
      listeners.set(type, existing);
    },
  };
  return {
    ws,
    sent,
    emit(type: string, event: Record<string, unknown> = {}) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
}

type Harness = ReturnType<typeof createSocketHarness>;

function sentMessage(harness: Harness, index: number): Record<string, unknown> {
  const raw = harness.sent[index];
  if (raw === undefined) throw new Error(`missing sent message ${index}`);
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("sent message was not an object");
  return parsed;
}

function emitProtocol(harness: Harness, message: unknown): void {
  harness.emit("message", { data: JSON.stringify(message) });
}

function connectedClient(harness: Harness, contextId = "ctx"): WebDriverBidiClient {
  return new WebDriverBidiClient({
    webSocketUrl: "ws://driver/session/test",
    contextId,
    createWebSocket: () => harness.ws,
  });
}

describe("WebDriverBidiClient deterministic protocol contract", () => {
  it("sends exact JSON-RPC frames and resolves responses out of order", async () => {
    const harness = createSocketHarness();
    const client = connectedClient(harness);
    await client.connect();

    const first = client.send("first.method", { nested: { x: 1 } });
    const second = client.send("second.method");
    expect(sentMessage(harness, 0)).toEqual({
      id: 1,
      method: "first.method",
      params: { nested: { x: 1 } },
    });
    expect(sentMessage(harness, 1)).toEqual({ id: 2, method: "second.method", params: {} });

    harness.emit("message", { data: "not json" });
    emitProtocol(harness, { id: 99, type: "success", result: { ignored: true } });
    emitProtocol(harness, { id: 2, type: "success", result: { two: true } });
    expect(await second).toEqual({ two: true });
    emitProtocol(harness, { id: 1, type: "success", result: { one: 1 } });
    expect(await first).toEqual({ one: 1 });
    await client.disconnect();
  });

  it("discovers the first browsing context exactly once", async () => {
    const harness = createSocketHarness();
    const client = new WebDriverBidiClient({
      webSocketUrl: "ws://driver/session/test",
      createWebSocket: () => harness.ws,
    });
    const connecting = client.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(sentMessage(harness, 0)).toEqual({
      id: 1,
      method: "browsingContext.getTree",
      params: {},
    });
    emitProtocol(harness, {
      id: 1,
      type: "success",
      result: { contexts: [{ context: "ctx-auto", url: "https://example.test/" }] },
    });
    await connecting;
    expect(client.contextId).toBe("ctx-auto");
    expect(harness.sent).toHaveLength(1);
    await client.disconnect();
  });

  it("surfaces command, evaluation, connection, close, and disconnect errors", async () => {
    const closedHarness = createSocketHarness();
    const disconnected = connectedClient(closedHarness);
    expect(await rejectionOf(disconnected.send("script.evaluate"))).toBe(
      "WebDriver BiDi client is not connected (attempted script.evaluate)",
    );

    const noContext = new WebDriverBidiClient({
      webSocketUrl: "ws://driver/session/test",
      skipAutoContext: true,
      createWebSocket: () => closedHarness.ws,
    });
    expect(await rejectionOf(noContext.navigate("https://example.test/"))).toBe(
      "No active WebDriver BiDi browsing context.",
    );

    const failingSocket = createSocketHarness(0);
    const failing = new WebDriverBidiClient({
      webSocketUrl: "ws://driver/session/test",
      createWebSocket: () => failingSocket.ws,
    });
    const connectFailure = rejectionOf(failing.connect());
    failingSocket.emit("error", { message: "handshake failed" });
    expect(await connectFailure).toBe("BiDi WebSocket error: handshake failed");

    const harness = createSocketHarness();
    const client = connectedClient(harness);
    await client.connect();

    const commandFailure = rejectionOf(client.send("bad.method"));
    emitProtocol(harness, {
      id: 1,
      type: "error",
      error: "invalid argument",
      message: "bad params",
    });
    expect(await commandFailure).toBe("WebDriver BiDi error (invalid argument): bad params");

    const evaluationFailure = rejectionOf(client.evaluate("throw new Error('boom')"));
    emitProtocol(harness, {
      id: 2,
      type: "success",
      result: { type: "exception", exceptionDetails: { text: "boom" } },
    });
    expect(await evaluationFailure).toBe("BiDi script exception: boom");

    const closeFailure = rejectionOf(client.send("never.finished"));
    harness.emit("close");
    expect(await closeFailure).toBe("WebDriver BiDi WebSocket closed");
    expect(client.isConnected()).toBe(false);

    const harness2 = createSocketHarness();
    const client2 = connectedClient(harness2);
    await client2.connect();
    const disconnectFailure = rejectionOf(client2.send("never.finished"));
    await client2.disconnect();
    expect(await disconnectFailure).toBe("WebDriver BiDi client disconnected");
    expect(client2.isConnected()).toBe(false);
  });

  it("emits exact navigation and screenshot commands", async () => {
    const harness = createSocketHarness();
    const client = connectedClient(harness, "ctx-nav");
    await client.connect();

    const navigating = client.navigate("https://example.test/docs", "complete");
    expect(sentMessage(harness, 0)).toEqual({
      id: 1,
      method: "browsingContext.navigate",
      params: { context: "ctx-nav", url: "https://example.test/docs", wait: "complete" },
    });
    emitProtocol(harness, { id: 1, type: "success", result: {} });
    await navigating;

    const screenshot = client.captureScreenshot();
    expect(sentMessage(harness, 1)).toEqual({
      id: 2,
      method: "browsingContext.captureScreenshot",
      params: { context: "ctx-nav" },
    });
    emitProtocol(harness, { id: 2, type: "success", result: { data: "aGk=" } });
    expect(Array.from(await screenshot)).toEqual([104, 105]);
    await client.disconnect();
  });

  it("isolates event listener failures, unsubscribes, and keeps special keys as data", async () => {
    const harness = createSocketHarness();
    const client = connectedClient(harness);
    await client.connect();
    const seen: Record<string, unknown>[] = [];

    client.onEvent("log.entryAdded", () => {
      throw new Error("listener boom");
    });
    const unsubscribe = client.onEvent("log.entryAdded", (params) => {
      seen.push(uncheckedCast<Record<string, unknown>>(params));
    });
    harness.emit("message", {
      data: '{"type":"event","method":"log.entryAdded","params":{"level":"info","__proto__":"event-proto"}}',
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.["level"]).toBe("info");
    expect(seen[0]?.["__proto__"]).toBe("event-proto");
    expect(Object.getPrototypeOf(seen[0])).toBe(Object.prototype);

    unsubscribe();
    emitProtocol(harness, { type: "event", method: "log.entryAdded", params: { level: "debug" } });
    expect(seen).toHaveLength(1);
    await client.disconnect();
  });
});

describe("deserializeBidiRemoteValue", () => {
  it("deserializes primitive, array, set, object, and malformed remote values", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        ["text", { type: "string", value: "x" }],
        ["nothing", { type: "undefined" }],
        ["nil", { type: "null" }],
        ["big", { type: "bigint", value: "9007199254740993" }],
        ["array", { type: "array", value: [{ type: "number", value: 2 }, { type: "boolean" }] }],
        ["set", { type: "set", value: [{ type: "string", value: "member" }] }],
        [
          "nested",
          {
            type: "object",
            value: [
              [
                { type: "number", value: 7 },
                { type: "string", value: "seven" },
              ],
            ],
          },
        ],
        ["malformed-pair", { type: "string", value: "kept" }],
        ["skipped"],
      ],
    });

    expect(value).toEqual({
      text: "x",
      nothing: undefined,
      nil: null,
      big: 9007199254740993n,
      array: [2, undefined],
      set: ["member"],
      nested: { 7: "seven" },
      "malformed-pair": "kept",
    });
    expect(deserializeBidiRemoteValue({ type: "bigint", value: "not valid" })).toBe(0n);
    expect(deserializeBidiRemoteValue({ type: "map", value: [] })).toEqual([]);
    expect(deserializeBidiRemoteValue({ type: "map" })).toEqual({ type: "map" });
    expect(deserializeBidiRemoteValue("raw")).toBe("raw");
  });

  it("keeps constructor, prototype, and __proto__ remote object keys as ordinary data", () => {
    const value = deserializeBidiRemoteValue({
      type: "object",
      value: [
        ["constructor", { type: "string", value: "ctor" }],
        ["prototype", { type: "string", value: "proto" }],
        ["__proto__", { type: "string", value: "data" }],
      ],
    });
    if (!isRecord(value)) throw new Error("expected an object");

    expect(value["constructor"]).toBe("ctor");
    expect(value["prototype"]).toBe("proto");
    expect(value["__proto__"]).toBe("data");
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value).toSorted()).toEqual(["__proto__", "constructor", "prototype"]);
  });
});
