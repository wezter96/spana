import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { CdpDomChannel, type MinimalWebSocket, type MinimalWebSocketEvent } from "./cdp-client.js";
import * as cdpClient from "./cdp-client.js";
import { isRecord } from "../core/type-guards.js";
import { rejectionOf } from "../testing/rejection-of.js";

// 0.29.1: a command timeout probes the browser with Browser.getVersion. In 0.29.0 one probe that
// got no answer within 5 s declared the connection lost and failed every flow on the worker. Under
// heavy host load a busy but alive browser (or a stalled Node event loop) can answer later than
// that: lingo saw 8 flows fail at once with "spana lost its CDP connection" while the browser lived.

type Request = { id: number; method: string };
type FakeSocket = MinimalWebSocket & {
  readyState: number;
  reply(id: number, result?: object): void;
  event(method: string, params?: object): void;
};

/** A browser-level CDP socket; `respond` returns a reply, or `null` to send none (yet). */
function fakeBrowserSocket(
  respond: (req: Request, socket: { reply(id: number, result?: object): void }) => object | null,
): FakeSocket {
  const listeners = new Map<string, Array<(e: MinimalWebSocketEvent) => void>>();
  const emit = (type: string, event: MinimalWebSocketEvent = {}) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  const socket: FakeSocket = {
    readyState: 0,
    reply(id: number, result: object = {}) {
      emit("message", { data: JSON.stringify({ id, result }) });
    },
    event(method: string, params: object = {}) {
      emit("message", { data: JSON.stringify({ method, params }) });
    },
    addEventListener(type: string, listener: (e: MinimalWebSocketEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
      if (type === "open") {
        queueMicrotask(() => {
          socket.readyState = 1;
          emit("open");
        });
      }
    },
    send(data: string) {
      const parsed: unknown = JSON.parse(data);
      if (
        !isRecord(parsed) ||
        typeof parsed["id"] !== "number" ||
        typeof parsed["method"] !== "string"
      ) {
        throw new Error(`Invalid CDP request: ${data}`);
      }
      const req: Request = {
        id: parsed["id"],
        method: parsed["method"],
      };
      const result = respond(req, socket);
      if (result) queueMicrotask(() => socket.reply(req.id, result));
    },
    close() {
      emit("close");
    },
  };
  return socket;
}

function channelOn(socket: MinimalWebSocket) {
  return new CdpDomChannel({
    endpointUrl: "http://127.0.0.1:1",
    webSocketUrl: "ws://127.0.0.1:1/devtools/browser/abc",
    createWebSocket: () => socket,
  });
}

/** Let queued promise reactions (replies, probe steps) run; fake timers do not move. */
async function settle(ticks = 20): Promise<void> {
  if (ticks <= 0) return;
  await Promise.resolve();
  return settle(ticks - 1);
}

/** Move the fake clock in small steps so each timer's promise chain runs before the next fires. */
async function advance(ms: number): Promise<void> {
  if (ms <= 0) return;
  const step = Math.min(50, ms);
  jest.advanceTimersByTime(step);
  await settle();
  return advance(ms - step);
}

/** Send a command that gets no reply and let it time out (that starts the liveness probe). */
async function timeOutOneCommand(channel: CdpDomChannel): Promise<void> {
  const message = rejectionOf(channel.sendCommand("Stuck.command", {}, null, 50));
  await settle(); // connects, then arms the 50 ms timer
  await advance(50);
  expect(await message).toContain("timed out");
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  cdpClient.setLivenessProbeTimeoutsForTesting(undefined);
});

describe("0.29.1: the liveness probe does not declare a busy browser lost", () => {
  test("a browser that answers Browser.getVersion after more than 5 s is alive", async () => {
    let probes = 0;
    const socket = fakeBrowserSocket((req, s) => {
      if (req.method === "Stuck.command") return null;
      if (req.method === "Browser.getVersion") {
        probes++;
        // The first probe is answered late (a busy browser on a loaded host).
        if (probes === 1) {
          setTimeout(() => s.reply(req.id, { product: "Chrome" }), 5_500);
          return null;
        }
      }
      return { ok: true };
    });
    const channel = channelOn(socket);
    await settle();

    await timeOutOneCommand(channel);
    await advance(7_000);

    // 0.29.0: lost after the first 5 s probe, every later command failed.
    expect(channel.isConnectionLost()).toBe(false);
    const next = channel.sendCommand<{ ok: boolean }>("Target.getTargets", {}, null);
    await settle();
    expect(await next).toEqual({ ok: true });
  });

  test("CDP traffic while a probe waits proves the browser is alive", async () => {
    let probes = 0;
    const socket = fakeBrowserSocket((req) => {
      if (req.method === "Browser.getVersion") probes++;
      return req.method === "Stuck.command" || req.method === "Browser.getVersion"
        ? null
        : { ok: true };
    });
    const channel = channelOn(socket);
    await settle();

    await timeOutOneCommand(channel);
    // The browser keeps sending events (a page loading) but answers no probe in time.
    await Array.from({ length: 40 }).reduce<Promise<void>>(
      (chain) =>
        chain.then(() => {
          socket.event("Network.dataReceived");
          return advance(1_000);
        }),
      Promise.resolve(),
    );

    expect(probes).toBe(1);
    expect(channel.isConnectionLost()).toBe(false);
  });

  test("a browser that answers nothing is declared lost after every probe attempt failed", async () => {
    cdpClient.setLivenessProbeTimeoutsForTesting([100, 150, 200]);
    let probes = 0;
    const socket = fakeBrowserSocket((req) => {
      if (req.method === "Browser.getVersion") probes++;
      return req.method === "Target.getTargets" ? { ok: true } : null;
    });
    const channel = channelOn(socket);
    const first = channel.sendCommand("Target.getTargets", {}, null);
    await settle();
    await first;

    await timeOutOneCommand(channel);
    await advance(200);
    expect(channel.isConnectionLost()).toBe(false);
    await advance(300);

    expect(probes).toBe(3);
    expect(channel.isConnectionLost()).toBe(true);
    expect(await rejectionOf(channel.sendCommand("Target.getTargets", {}, null))).toContain(
      "Browser connection lost: the browser stopped answering CDP commands",
    );
  });

  test("a closed browser socket is still lost at once", async () => {
    const socket = fakeBrowserSocket(() => ({ ok: true }));
    const channel = channelOn(socket);
    const first = channel.sendCommand("Target.getTargets", {}, null);
    await settle();
    await first;
    socket.close();
    expect(channel.isConnectionLost()).toBe(true);
  });
});
