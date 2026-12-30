import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import type { MinimalWebSocket, MinimalWebSocketEvent } from "./cdp-client.js";
import {
  createWebKitInspectorChannel,
  parseWebKitTargetListing,
  selectWebKitTarget,
  type WebKitInspectorTarget,
} from "./webkit-inspector.js";

class FakeInspectorSocket implements MinimalWebSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: MinimalWebSocketEvent) => void>>();

  constructor() {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open");
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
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
});
