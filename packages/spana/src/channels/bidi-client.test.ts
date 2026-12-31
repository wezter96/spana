import { describe, expect, it } from "bun:test";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  BidiDomChannel,
  deserializeBidiRemoteValue,
  WebDriverBidiClient,
  type BidiWebSocketLike,
} from "./bidi-client.js";
import { SPANA_RUNTIME_MISSING_SENTINEL } from "./dom-channel.js";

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
  it("rejects invalid command timeouts eagerly", () => {
    for (const commandTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(
        () =>
          new WebDriverBidiClient({
            webSocketUrl: "ws://driver/session/test",
            commandTimeoutMs,
          }),
      ).toThrow(RangeError);
    }
  });

  it("shares one websocket between concurrent connect calls", async () => {
    const harness = createSocketHarness(0);
    let created = 0;
    const client = new WebDriverBidiClient({
      webSocketUrl: "ws://driver/session/test",
      contextId: "ctx",
      createWebSocket: () => {
        created += 1;
        return harness.ws;
      },
    });

    const first = client.connect();
    const second = client.connect();
    expect(created).toBe(1);
    harness.emit("open");
    await first;
    await second;
    await client.disconnect();
  });

  it("settles connect when the websocket closes before opening", async () => {
    const harness = createSocketHarness(0);
    const client = new WebDriverBidiClient({
      webSocketUrl: "ws://driver/session/test",
      createWebSocket: () => harness.ws,
    });
    let outcome: string | undefined;
    void client.connect().then(
      () => {
        outcome = "resolved";
      },
      (error: unknown) => {
        outcome = error instanceof Error ? error.message : String(error);
      },
    );

    harness.emit("close");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(outcome).toBe("WebDriver BiDi WebSocket closed before connect");
  });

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

function recordingChannel(results: readonly unknown[]) {
  const queue = [...results];
  const evaluations: Array<{ expression: string; awaitPromise: boolean; context?: string }> = [];
  const client = uncheckedCast<WebDriverBidiClient>({
    contextId: "ctx",
    evaluate: async (expression: string, awaitPromise: boolean) => {
      evaluations.push({ expression, awaitPromise });
      return queue.shift();
    },
    evaluateInContext: async (context: string, expression: string, awaitPromise: boolean) => {
      evaluations.push({ expression, awaitPromise, context });
      return queue.shift();
    },
  });
  return {
    evaluations,
    channel: new BidiDomChannel({ client, webSocketUrl: "ws://driver/session/test" }),
  };
}

function domMatch() {
  return {
    id: "ready",
    rect: { x: 1, y: 2, width: 3, height: 4 },
    clickPoint: { x: 2, y: 3 },
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    viewportWidth: 800,
    viewportHeight: 600,
    visible: true,
    enabled: true,
    clickable: true,
  };
}

describe("BidiDomChannel direct evaluation contract", () => {
  it("uses the documented awaitPromise mode for every DOM operation", async () => {
    const match = domMatch();
    const { channel, evaluations } = recordingChannel([
      { url: "https://example.test/", title: "Example" },
      [match],
      match,
      true,
      true,
      true,
      [match],
      true,
      { matched: true },
      undefined,
      undefined,
      undefined,
    ]);

    expect(await channel.getTargetInfo()).toEqual({
      id: "ctx",
      url: "https://example.test/",
      title: "Example",
      type: "page",
    });
    expect(await channel.query("button")).toEqual([match]);
    expect(await channel.scrollIntoView("button")).toEqual(match);
    expect(await channel.tapDom("button")).toBe(true);
    expect(await channel.focusDom("button")).toBe(true);
    expect(await channel.fillDom("input", "value")).toBe(true);
    expect(await channel.waitForSelector("button")).toEqual([match]);
    expect(await channel.waitForHidden("button")).toBe(true);
    expect(await channel.waitForMatch("button", { kind: "attached" })).toEqual({ matched: true });
    await channel.waitForIdle();
    await channel.setStorage({ localStorage: { token: 'a"b' } });
    await channel.clearStorage({ localStorage: false });

    expect(evaluations.map((entry) => entry.awaitPromise)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(evaluations[10]?.expression).toContain(String.raw`a\"b`);
    expect(evaluations[11]?.expression).toContain(String.raw`{"localStorage":false}`);
  });

  it("injects the runtime once and retries a missing batch runtime", async () => {
    const response = { ok: true, steps: [] };
    const { channel, evaluations } = recordingChannel([
      SPANA_RUNTIME_MISSING_SENTINEL,
      undefined,
      response,
    ]);

    expect(await channel.runBatch([], 123)).toEqual(response);
    expect(evaluations.map((entry) => entry.awaitPromise)).toEqual([true, false, true]);
    expect(evaluations[0]?.expression).toBe(evaluations[2]?.expression);
  });
});

describe("BidiDomChannel evaluation arguments", () => {
  it("serializes undefined and non-finite function arguments without corrupting arity", async () => {
    const harness = createSocketHarness();
    const client = connectedClient(harness);
    await client.connect();
    const channel = new BidiDomChannel({ client, webSocketUrl: "ws://driver/session/test" });

    const evaluating = channel
      .evaluate((a, b, c) => [a, b, c], undefined, Number.NaN, 1)
      .catch(() => undefined);
    const message = sentMessage(harness, 0);
    const params = message["params"];
    if (!isRecord(params) || typeof params["expression"] !== "string") {
      throw new Error("missing evaluate expression");
    }
    expect(params["expression"]).toContain("(undefined, NaN, 1)");
    await client.disconnect();
    await evaluating;
  });
});

describe("BidiDomChannel timing boundaries", () => {
  it("rejects non-finite and negative wait options before evaluating", async () => {
    const harness = createSocketHarness();
    const client = connectedClient(harness);
    await client.connect();
    const channel = new BidiDomChannel({ client, webSocketUrl: "ws://driver/session/test" });

    const calls: Array<[string, Promise<unknown>]> = [
      ["waitForIdle", channel.waitForIdle({ timeout: Number.NaN })],
      ["fillDom", channel.fillDom("button", "x", { timeoutMs: -1 })],
      ["waitForSelector", channel.waitForSelector("button", { timeoutMs: Number.NaN })],
      ["waitForHidden", channel.waitForHidden("button", { timeoutMs: Number.POSITIVE_INFINITY })],
      [
        "waitForMatch",
        channel.waitForMatch("button", {
          kind: "containsText",
          expected: "ready",
          timeoutMs: Number.NaN,
        }),
      ],
    ];
    const outcomes: string[] = [];
    for (const [name, promise] of calls) {
      promise.then(
        () => outcomes.push(`${name}:resolved`),
        (error: unknown) =>
          outcomes.push(`${name}:${error instanceof Error ? error.message : String(error)}`),
      );
    }
    for (let i = 0; i < 8; i++) await Promise.resolve();

    expect(outcomes).toHaveLength(5);
    expect(outcomes.every((outcome) => outcome.includes("finite non-negative number"))).toBe(true);
    expect(harness.sent).toEqual([]);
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
    expect(deserializeBidiRemoteValue({ type: "number", value: "NaN" })).toBeNaN();
    expect(deserializeBidiRemoteValue({ type: "number", value: "Infinity" })).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(deserializeBidiRemoteValue({ type: "number", value: "-Infinity" })).toBe(
      Number.NEGATIVE_INFINITY,
    );
    expect(Object.is(deserializeBidiRemoteValue({ type: "number", value: "-0" }), -0)).toBe(true);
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
