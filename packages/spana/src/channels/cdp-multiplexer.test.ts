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
});
