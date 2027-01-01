import { describe, expect, test } from "bun:test";
import {
  CdpWebSocketMultiplexer,
  type MinimalWebSocket,
  type MinimalWebSocketEvent,
} from "./cdp-client.js";

class BackendSocket implements MinimalWebSocket {
  readyState = 0;
  readonly sent: string[] = [];
  closeCalls = 0;
  private readonly listeners = new Map<string, Array<(event: MinimalWebSocketEvent) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls++;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: MinimalWebSocketEvent) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, event: MinimalWebSocketEvent = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  message(payload: object): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

function collectMessages(socket: MinimalWebSocket): object[] {
  const messages: object[] = [];
  socket.addEventListener("message", (event) => {
    if (event.parsed) messages.push(event.parsed);
  });
  return messages;
}

describe("CdpWebSocketMultiplexer", () => {
  test("queues while connecting, rewrites ids, routes responses, and closes with the last client", () => {
    const backend = new BackendSocket();
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const first = mux.createVirtualSocket();
    const second = mux.createVirtualSocket();
    const firstMessages = collectMessages(first);
    const secondMessages = collectMessages(second);

    first.send(JSON.stringify({ id: 1, method: "Target.createBrowserContext", params: {} }));
    second.send(
      JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: "page-2" } }),
    );
    expect(backend.sent).toEqual([]);

    backend.open();

    expect(backend.sent).toEqual([
      JSON.stringify({ id: 1, method: "Target.createBrowserContext", params: {} }),
      JSON.stringify({ id: 2, method: "Target.attachToTarget", params: { targetId: "page-2" } }),
    ]);

    backend.message({ id: 2, result: { sessionId: "session-2" } });
    backend.message({ id: 1, result: { browserContextId: "context-1" } });

    expect(firstMessages).toEqual([{ id: 1, result: { browserContextId: "context-1" } }]);
    expect(secondMessages).toEqual([{ id: 1, result: { sessionId: "session-2" } }]);

    first.close();
    expect(backend.closeCalls).toBe(0);
    expect(mux.underlyingSocketOpen).toBe(true);
    second.close();
    expect(backend.closeCalls).toBe(1);
    expect(mux.underlyingSocketOpen).toBe(false);
  });

  test("routes session events only to their owner and broadcasts unscoped events", () => {
    const backend = new BackendSocket();
    backend.readyState = 1;
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const owner = mux.createVirtualSocket();
    const other = mux.createVirtualSocket();
    const ownerMessages = collectMessages(owner);
    const otherMessages = collectMessages(other);

    owner.send(
      JSON.stringify({ id: 8, method: "Runtime.evaluate", sessionId: "session-owned", params: {} }),
    );
    backend.message({
      method: "Runtime.consoleAPICalled",
      sessionId: "session-owned",
      params: { type: "log" },
    });
    backend.message({ method: "Target.targetCreated", params: { targetInfo: {} } });

    expect(ownerMessages).toEqual([
      { method: "Runtime.consoleAPICalled", sessionId: "session-owned", params: { type: "log" } },
      { method: "Target.targetCreated", params: { targetInfo: {} } },
    ]);
    expect(otherMessages).toEqual([{ method: "Target.targetCreated", params: { targetInfo: {} } }]);
  });

  test("drops malformed traffic and forgets in-flight commands when a client closes", () => {
    const backend = new BackendSocket();
    backend.readyState = 1;
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const client = mux.createVirtualSocket();
    const messages = collectMessages(client);

    client.send("not json");
    client.send(JSON.stringify({ method: "Runtime.evaluate", params: {} }));
    expect(backend.sent).toEqual([]);

    client.send(JSON.stringify({ id: 3, method: "Runtime.evaluate", params: {} }));
    expect(backend.sent).toHaveLength(1);
    client.close();

    const replacement = mux.createVirtualSocket();
    const replacementMessages = collectMessages(replacement);
    backend.message({ id: 1, result: { value: "late" } });
    backend.message({ id: 999, result: { value: "unknown" } });
    backend.emit("message", { data: "not json" });

    expect(messages).toEqual([]);
    expect(replacementMessages).toEqual([]);
  });

  test("records attach and browser-context ownership only after successful responses", () => {
    const backend = new BackendSocket();
    backend.readyState = 1;
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const owner = mux.createVirtualSocket();
    const other = mux.createVirtualSocket();
    const ownerMessages = collectMessages(owner);
    const otherMessages = collectMessages(other);

    owner.send(JSON.stringify({ id: 10, method: "Target.createBrowserContext", params: {} }));
    owner.send(
      JSON.stringify({ id: 11, method: "Target.attachToTarget", params: { targetId: "page" } }),
    );
    backend.message({ id: 1, result: { browserContextId: "context-owned" } });
    backend.message({ id: 2, result: { sessionId: "session-owned" } });

    backend.message({
      method: "Runtime.consoleAPICalled",
      sessionId: "session-owned",
      params: { type: "log" },
    });
    backend.message({
      method: "Target.targetCreated",
      params: { targetInfo: { browserContextId: "context-owned" } },
    });
    expect(ownerMessages).toEqual([
      { id: 10, result: { browserContextId: "context-owned" } },
      { id: 11, result: { sessionId: "session-owned" } },
      {
        method: "Runtime.consoleAPICalled",
        sessionId: "session-owned",
        params: { type: "log" },
      },
      {
        method: "Target.targetCreated",
        params: { targetInfo: { browserContextId: "context-owned" } },
      },
    ]);
    expect(otherMessages).toEqual([]);

    owner.send(
      JSON.stringify({
        id: 12,
        method: "Target.disposeBrowserContext",
        params: { browserContextId: "context-owned" },
      }),
    );
    backend.message({ id: 3, result: {} });
    backend.message({
      method: "Target.targetCreated",
      params: { targetInfo: { browserContextId: "context-owned" } },
    });
    expect(otherMessages).toEqual([
      {
        method: "Target.targetCreated",
        params: { targetInfo: { browserContextId: "context-owned" } },
      },
    ]);
  });

  test("forgets session ownership when its owner closes", () => {
    const backend = new BackendSocket();
    backend.readyState = 1;
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const owner = mux.createVirtualSocket();
    const replacement = mux.createVirtualSocket();
    const replacementMessages = collectMessages(replacement);

    owner.send(
      JSON.stringify({ id: 1, method: "Runtime.evaluate", sessionId: "session-owned", params: {} }),
    );
    owner.close();
    backend.message({
      method: "Runtime.consoleAPICalled",
      sessionId: "session-owned",
      params: { type: "log" },
    });

    expect(replacementMessages).toEqual([
      {
        method: "Runtime.consoleAPICalled",
        sessionId: "session-owned",
        params: { type: "log" },
      },
    ]);
  });

  test("closes every client when the backend closes and reconnects later clients", () => {
    const created: BackendSocket[] = [];
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => {
      const socket = new BackendSocket();
      created.push(socket);
      return socket;
    });
    const firstClient = mux.createVirtualSocket();
    const firstMessages = collectMessages(firstClient);
    const closeEvents: MinimalWebSocketEvent[] = [];
    firstClient.addEventListener("close", (event) => closeEvents.push(event));

    firstClient.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {} }));
    const firstBackend = created[0];
    if (!firstBackend) throw new Error("missing first backend");
    firstBackend.open();
    firstBackend.emit("close");

    expect(firstClient.readyState).toBe(3);
    expect(closeEvents).toEqual([{}]);
    firstBackend.message({ id: 1, result: { value: "late" } });
    expect(firstMessages).toEqual([]);

    const replacement = mux.createVirtualSocket();
    replacement.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: {} }));
    const secondBackend = created[1];
    if (!secondBackend) throw new Error("missing second backend");
    expect(secondBackend.sent).toEqual([]);
    secondBackend.open();
    expect(secondBackend.sent).toEqual([
      JSON.stringify({ id: 2, method: "Runtime.evaluate", params: {} }),
    ]);
  });

  test("inherits nested session ownership and releases it on detach", () => {
    const backend = new BackendSocket();
    backend.readyState = 1;
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const owner = mux.createVirtualSocket();
    const other = mux.createVirtualSocket();
    const ownerMessages = collectMessages(owner);
    const otherMessages = collectMessages(other);

    owner.send(
      JSON.stringify({ id: 1, method: "Runtime.evaluate", sessionId: "parent", params: {} }),
    );
    backend.message({
      method: "Target.attachedToTarget",
      sessionId: "parent",
      params: { sessionId: "child" },
    });
    backend.message({ method: "Runtime.consoleAPICalled", sessionId: "child", params: {} });
    expect(ownerMessages).toEqual([
      { method: "Target.attachedToTarget", sessionId: "parent", params: { sessionId: "child" } },
      { method: "Runtime.consoleAPICalled", sessionId: "child", params: {} },
    ]);
    expect(otherMessages).toEqual([]);

    backend.message({ method: "Target.detachedFromTarget", params: { sessionId: "child" } });
    backend.message({ method: "Runtime.consoleAPICalled", sessionId: "child", params: {} });
    expect(otherMessages).toEqual([
      { method: "Runtime.consoleAPICalled", sessionId: "child", params: {} },
    ]);
  });

  test("does not infer ownership from unrelated methods or failed responses", () => {
    const backend = new BackendSocket();
    backend.readyState = 1;
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const owner = mux.createVirtualSocket();
    const other = mux.createVirtualSocket();
    const otherMessages = collectMessages(other);

    owner.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {} }));
    backend.message({
      id: 1,
      result: { browserContextId: "spoofed-context", sessionId: "spoofed-session" },
    });
    backend.message({
      method: "Runtime.consoleAPICalled",
      sessionId: "spoofed-session",
      params: {},
    });
    backend.message({
      method: "Target.targetCreated",
      params: { targetInfo: { browserContextId: "spoofed-context" } },
    });
    expect(otherMessages).toEqual([
      { method: "Runtime.consoleAPICalled", sessionId: "spoofed-session", params: {} },
      {
        method: "Target.targetCreated",
        params: { targetInfo: { browserContextId: "spoofed-context" } },
      },
    ]);

    otherMessages.length = 0;
    owner.send(JSON.stringify({ id: 2, method: "Target.createBrowserContext", params: {} }));
    backend.message({
      id: 2,
      error: { message: "failed" },
      result: { browserContextId: "failed" },
    });
    backend.message({
      method: "Target.targetCreated",
      params: { targetInfo: { browserContextId: "failed" } },
    });
    expect(otherMessages).toEqual([
      { method: "Target.targetCreated", params: { targetInfo: { browserContextId: "failed" } } },
    ]);
  });

  test("drops sends from closed clients instead of leaking them into a reconnection", () => {
    const created: BackendSocket[] = [];
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => {
      const socket = new BackendSocket();
      created.push(socket);
      return socket;
    });
    const closed = mux.createVirtualSocket();
    const firstBackend = created[0];
    if (!firstBackend) throw new Error("missing first backend");
    firstBackend.open();
    closed.close();

    closed.send(JSON.stringify({ id: 9, method: "Runtime.evaluate", params: {} }));
    if (!closed.sendParsed) throw new Error("missing sendParsed");
    closed.sendParsed({ id: 10, method: "Runtime.evaluate", params: {} });

    const replacement = mux.createVirtualSocket();
    const secondBackend = created[1];
    if (!secondBackend) throw new Error("missing second backend");
    replacement.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {} }));
    secondBackend.open();

    expect(secondBackend.sent).toEqual([
      JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {} }),
    ]);
  });

  test("forgets browser-context ownership when its owner closes", () => {
    const backend = new BackendSocket();
    backend.readyState = 1;
    const mux = new CdpWebSocketMultiplexer("ws://browser", () => backend);
    const owner = mux.createVirtualSocket();
    const replacement = mux.createVirtualSocket();
    const replacementMessages = collectMessages(replacement);

    owner.send(JSON.stringify({ id: 1, method: "Target.createBrowserContext", params: {} }));
    backend.message({ id: 1, result: { browserContextId: "context-owned" } });
    owner.close();
    backend.message({
      method: "Target.targetCreated",
      params: { targetInfo: { browserContextId: "context-owned" } },
    });

    expect(replacementMessages).toEqual([
      {
        method: "Target.targetCreated",
        params: { targetInfo: { browserContextId: "context-owned" } },
      },
    ]);
  });
});
