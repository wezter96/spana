import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import type { MinimalWebSocket, MinimalWebSocketEvent } from "./cdp-client.js";
import type { DomElementMatch } from "./dom-channel-types.js";
import {
  createWebKitInspectorChannel,
  parseWebKitTargetListing,
  selectWebKitTarget,
  type WebKitInspectorTarget,
} from "./webkit-inspector.js";

class FakeInspectorSocket implements MinimalWebSocket {
  readyState = 0;
  closed = false;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: MinimalWebSocketEvent) => void>>();

  constructor(autoOpen = true) {
    if (autoOpen) {
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit("open");
      });
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }

  addEventListener(type: string, listener: (event: MinimalWebSocketEvent) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, event: MinimalWebSocketEvent = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function target(overrides: Partial<WebKitInspectorTarget>): WebKitInspectorTarget {
  return { id: "1", ...overrides };
}

interface InspectorFrame {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

function frame(data: string | undefined): InspectorFrame {
  const parsed: InspectorFrame = JSON.parse(data ?? "null");
  return parsed;
}

function respond(socket: FakeInspectorSocket, id: number, result: object): void {
  socket.emit("message", { data: JSON.stringify({ id, result }) });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

describe("WebKit Inspector target parsing", () => {
  test("drops malformed payloads while preserving numeric ids and alias fields", () => {
    expect(parseWebKitTargetListing("not an array")).toEqual([]);
    expect(
      parseWebKitTargetListing([
        null,
        {},
        { id: 7, title: "Page", url: "https://x.test/", wsUrl: "ws://one" },
        {
          pageId: 9,
          type: "webview",
          webSocketDebuggerUrl: "ws://two",
          appId: "com.example.app",
        },
      ]),
    ).toEqual([
      {
        id: "7",
        title: "Page",
        url: "https://x.test/",
        type: "page",
        webSocketDebuggerUrl: "ws://one",
      },
      {
        id: "9",
        type: "webview",
        webSocketDebuggerUrl: "ws://two",
        appId: "com.example.app",
      },
    ]);
  });

  test("prefers a bundle match and otherwise chooses the first real attachable page", () => {
    const targets = [
      target({ id: "blank", url: "about:blank", webSocketDebuggerUrl: "ws://blank" }),
      target({ id: "app", url: "capacitor://localhost", webSocketDebuggerUrl: "ws://app" }),
      target({ id: "other", url: "https://other.test/", webSocketDebuggerUrl: "ws://other" }),
    ];
    expect(selectWebKitTarget(targets, "com.example.app")?.id).toBe("app");
    expect(selectWebKitTarget(targets)?.id).toBe("app");
    expect(selectWebKitTarget([target({ id: "detached" })], "com.example.app")).toBeUndefined();
  });

  test("an exact app id beats an earlier substring lookalike", () => {
    const targets = [
      target({
        id: "lookalike",
        url: "https://com.example.app.evil.test/",
        webSocketDebuggerUrl: "ws://lookalike",
      }),
      target({
        id: "exact",
        url: "capacitor://localhost",
        webSocketDebuggerUrl: "ws://exact",
        appId: "com.example.app",
      }),
    ];
    expect(selectWebKitTarget(targets, "com.example.app")?.id).toBe("exact");
  });
});

describe("WebKit Inspector channel protocol", () => {
  function channelWithSocket(options: {
    endpointUrl?: string;
    webSocketUrl?: string;
    fetchFn?: typeof fetch;
  }) {
    const sockets: FakeInspectorSocket[] = [];
    const channel = createWebKitInspectorChannel({
      ...options,
      timeoutMs: 1_000,
      createWebSocket: () => {
        const socket = new FakeInspectorSocket();
        sockets.push(socket);
        return socket;
      },
    });
    return { channel, sockets };
  }

  test("falls back to /json/list, selects an inspectable target, and lists it", async () => {
    const urls: string[] = [];
    const fetchFn = uncheckedCast<typeof fetch>(async (url: unknown) => {
      const text = String(url);
      urls.push(text);
      if (text.endsWith("/json")) return new Response("missing", { status: 404 });
      return new Response(
        JSON.stringify([
          { id: "blank", url: "about:blank", webSocketDebuggerUrl: "ws://blank" },
          { id: "page", title: "App", url: "https://app.test/", webSocketDebuggerUrl: "ws://page" },
        ]),
      );
    });
    const { channel, sockets } = channelWithSocket({
      endpointUrl: "http://127.0.0.1:9221/",
      fetchFn,
    });

    await channel.connect();

    expect(urls).toEqual(["http://127.0.0.1:9221/json", "http://127.0.0.1:9221/json/list"]);
    expect(channel.targetId).toBe("page");
    expect(sockets).toHaveLength(1);
    expect(await channel.listTargets()).toEqual([
      { id: "blank", url: "about:blank", type: "page", title: undefined },
      { id: "page", title: "App", url: "https://app.test/", type: "page" },
    ]);
    await channel.disconnect();
  });

  test("sends exact RPC frames and resolves matching results only", async () => {
    const { channel, sockets } = channelWithSocket({ webSocketUrl: "ws://direct" });
    await channel.connect();
    const socket = sockets[0];
    if (!socket) throw new Error("socket was not created");

    socket.emit("message", { data: "not json" });
    socket.emit("message", { data: JSON.stringify({ id: 99, result: "ignored" }) });
    const resultPromise = channel.sendCommand("Runtime.evaluate", { expression: "1 + 1" });
    expect(socket.sent).toEqual([
      JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1 + 1" } }),
    ]);
    socket.emit("message", { data: JSON.stringify({ id: 1, result: { value: 2 } }) });
    expect(await resultPromise).toEqual({ value: 2 });
    await channel.disconnect();
  });

  test("surfaces inspector errors and rejects pending commands when the socket closes", async () => {
    const { channel, sockets } = channelWithSocket({ webSocketUrl: "ws://direct" });
    await channel.connect();
    const socket = sockets[0];
    if (!socket) throw new Error("socket was not created");

    const failed = channel.sendCommand("Page.reload");
    socket.emit("message", { data: JSON.stringify({ id: 1, error: { message: "boom" } }) });
    expect(await rejectionOf(failed)).toBe("WebKit Inspector error: boom");

    const pending = channel.sendCommand("Runtime.evaluate");
    socket.close();
    expect(await rejectionOf(pending)).toBe("WebKit Inspector WebSocket closed");
    expect(channel.isConnected()).toBe(false);
    await channel.disconnect();
  });

  test("evaluates synchronous values through the wrapper envelope", async () => {
    const { channel, sockets } = channelWithSocket({ webSocketUrl: "ws://direct" });
    await channel.connect();
    const socket = sockets[0];
    if (!socket) throw new Error("socket was not created");

    const evaluation = channel.evaluate("1 + 1");
    const first = frame(socket.sent[0]);
    expect(first.method).toBe("Runtime.evaluate");
    expect(first.params["returnByValue"]).toBe(true);
    expect(String(first.params["expression"])).toContain("1 + 1");
    respond(socket, first.id, {
      result: { type: "object", value: { __spanaAsync: false, value: 2 } },
    });
    expect(await evaluation).toBe(2);
    await channel.disconnect();
  });

  test("falls back to direct evaluation only for string-script syntax errors", async () => {
    const { channel, sockets } = channelWithSocket({ webSocketUrl: "ws://direct" });
    await channel.connect();
    const socket = sockets[0];
    if (!socket) throw new Error("socket was not created");

    const evaluation = channel.evaluate("let x = 1; x");
    const first = frame(socket.sent[0]);
    respond(socket, first.id, {
      wasThrown: true,
      result: { type: "error", description: "SyntaxError: unexpected token" },
    });
    await flushMicrotasks();
    const direct = frame(socket.sent[1]);
    expect(direct.method).toBe("Runtime.evaluate");
    expect(direct.params["expression"]).toBe("let x = 1; x");
    respond(socket, direct.id, { result: { type: "number", value: 1 } });
    expect(await evaluation).toBe(1);

    const failure = channel.evaluate("throw new Error('boom')");
    const failedFrame = frame(socket.sent[2]);
    respond(socket, failedFrame.id, {
      wasThrown: true,
      result: { type: "error", description: "Error: boom" },
    });
    expect(await rejectionOf(failure)).toBe("WebKit Inspector evaluate failed: Error: boom");
    expect(socket.sent).toHaveLength(3);
    await channel.disconnect();
  });

  test("parks, awaits, and releases promise evaluations in order", async () => {
    const { channel, sockets } = channelWithSocket({ webSocketUrl: "ws://direct" });
    await channel.connect();
    const socket = sockets[0];
    if (!socket) throw new Error("socket was not created");

    const evaluation = channel.evaluate("Promise.resolve(42)");
    respond(socket, 1, { result: { type: "object", value: { __spanaAsync: true } } });
    await flushMicrotasks();
    respond(socket, 2, { result: { type: "object", objectId: "promise-1" } });
    await flushMicrotasks();
    respond(socket, 3, { result: { type: "number", value: 42 } });
    await flushMicrotasks();
    respond(socket, 4, {});
    expect(await evaluation).toBe(42);

    const methods = socket.sent.map((data) => frame(data).method);
    expect(methods).toEqual([
      "Runtime.evaluate",
      "Runtime.evaluate",
      "Runtime.awaitPromise",
      "Runtime.releaseObject",
    ]);
    expect(frame(socket.sent[2]).params).toEqual({
      promiseObjectId: "promise-1",
      returnByValue: true,
    });
    expect(frame(socket.sent[3]).params).toEqual({ objectId: "promise-1" });
    await channel.disconnect();
  });

  test("rejects promise evaluation when the object reference is missing", async () => {
    const { channel, sockets } = channelWithSocket({ webSocketUrl: "ws://direct" });
    await channel.connect();
    const socket = sockets[0];
    if (!socket) throw new Error("socket was not created");

    const evaluation = channel.evaluate("Promise.resolve(1)");
    respond(socket, 1, { result: { type: "object", value: { __spanaAsync: true } } });
    await flushMicrotasks();
    respond(socket, 2, { result: { type: "undefined" } });
    expect(await rejectionOf(evaluation)).toBe(
      "WebKit Inspector evaluate failed: could not obtain Promise objectId",
    );
    expect(socket.sent).toHaveLength(2);
    await channel.disconnect();
  });

  test("dom helpers unwrap results and reload falls back to location reload", async () => {
    const { channel, sockets } = channelWithSocket({ webSocketUrl: "ws://direct" });
    await channel.connect();
    const socket = sockets[0];
    if (!socket) throw new Error("socket was not created");

    const match: DomElementMatch = {
      text: "Ready",
      rect: { x: 1, y: 2, width: 3, height: 4 },
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      viewportWidth: 100,
      viewportHeight: 100,
      visible: true,
      enabled: true,
      clickable: true,
    };
    const query = channel.query({ testID: "ready" });
    respond(socket, 1, {
      result: { type: "object", value: { __spanaAsync: false, value: [match] } },
    });
    expect(await query).toEqual([match]);

    const malformedQuery = channel.query({ testID: "missing" });
    respond(socket, 2, { result: { type: "object", value: { __spanaAsync: false, value: null } } });
    expect(await malformedQuery).toEqual([]);

    const tap = channel.tapDom({ testID: "ready" });
    respond(socket, 3, { result: { type: "object", value: { __spanaAsync: false, value: true } } });
    expect(await tap).toBe(true);

    const scroll = channel.scrollIntoView({ testID: "ready" });
    respond(socket, 4, {
      result: { type: "object", value: { __spanaAsync: false, value: match } },
    });
    expect(await scroll).toEqual(match);

    const reload = channel.reload();
    socket.emit("message", { data: JSON.stringify({ id: 5, error: { message: "unsupported" } }) });
    await flushMicrotasks();
    respond(socket, 6, {
      result: { type: "object", value: { __spanaAsync: false, value: undefined } },
    });
    await reload;
    expect(socket.sent.map((data) => frame(data).method).slice(4)).toEqual([
      "Page.reload",
      "Runtime.evaluate",
    ]);
    await channel.disconnect();
  });

  test("a connection timeout closes the unfinished socket", async () => {
    const sockets: FakeInspectorSocket[] = [];
    const channel = createWebKitInspectorChannel({
      webSocketUrl: "ws://stalled",
      timeoutMs: 5,
      createWebSocket: () => {
        const socket = new FakeInspectorSocket(false);
        sockets.push(socket);
        return socket;
      },
    });

    expect(await rejectionOf(channel.connect())).toBe(
      "WebKit Inspector connection to ws://stalled timed out after 5ms",
    );
    expect(sockets[0]?.closed).toBe(true);
    expect(channel.isConnected()).toBe(false);
    await channel.disconnect();
  });

  test("a synchronous send failure rejects immediately", async () => {
    class ThrowingSocket extends FakeInspectorSocket {
      override send(): void {
        throw new Error("socket is closed");
      }
    }
    const channel = createWebKitInspectorChannel({
      webSocketUrl: "ws://direct",
      createWebSocket: () => new ThrowingSocket(),
    });
    await channel.connect();
    expect(await rejectionOf(channel.sendCommand("Runtime.evaluate"))).toBe("socket is closed");
    await channel.disconnect();
  });
});
