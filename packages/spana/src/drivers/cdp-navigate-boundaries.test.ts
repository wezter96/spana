import { describe, expect, test } from "bun:test";
import type { CdpJsonObject, CdpJsonValue } from "../channels/cdp-client.js";
import { navigateWithStallRecovery, type NavigateChannel } from "./cdp-navigate.js";

type Listener = Parameters<NavigateChannel["onEvent"]>[1];

interface Harness {
  channel: NavigateChannel;
  emit: (method: string, value: CdpJsonObject, sessionId?: string) => void;
  navigates: string[];
  stops: number;
  listenerCount: () => number;
}

/**
 * A scripted CDP channel: navigations are recorded; `onNavigate` decides each reply (return
 * never-resolving promises to model a stall). Events are emitted synchronously through `emit`.
 */
function harness(
  onNavigate: (call: number, url: string) => Promise<CdpJsonValue> | CdpJsonValue,
): Harness {
  const listeners = new Map<string, Set<Listener>>();
  const navigates: string[] = [];
  let stops = 0;
  let calls = 0;
  const channel: NavigateChannel = {
    onEvent(method, listener) {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    sendCommand(method, params) {
      if (method === "Page.stopLoading") {
        stops++;
        return Promise.resolve({});
      }
      if (method !== "Page.navigate") return Promise.resolve({});
      calls++;
      const url = typeof params?.["url"] === "string" ? params["url"] : "";
      navigates.push(url);
      return Promise.resolve(onNavigate(calls, url)).catch((): CdpJsonValue => ({}));
    },
  };
  return {
    channel,
    navigates,
    get stops() {
      return stops;
    },
    emit(method, value, sessionId) {
      for (const listener of listeners.get(method) ?? []) listener(value, sessionId);
    },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

const url = "https://example.test/next";

describe("stall recovery", () => {
  test("a reply that never comes with no progress retries after the stall window", async () => {
    const h = harness((call) =>
      call === 1 ? new Promise<CdpJsonValue>(() => {}) : { loaderId: "second" },
    );
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 2,
    });
    expect(reply?.loaderId).toBe("second");
    expect(h.navigates).toEqual([url, url]);
    expect(h.stops).toBe(1);
    expect(h.listenerCount()).toBe(0);
  });

  test("retries are bounded by maxRetries and the last attempt's reply is awaited", async () => {
    const h = harness((call) =>
      call < 3 ? new Promise<CdpJsonValue>(() => {}) : { loaderId: "final" },
    );
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 2,
    });
    expect(reply?.loaderId).toBe("final");
    expect(h.navigates.length).toBe(3);
    expect(h.stops).toBe(2);
  });

  test("stallMs 0 disables recovery entirely", async () => {
    const h = harness(() => ({ loaderId: "plain" }));
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 0,
    });
    expect(reply?.loaderId).toBe("plain");
    expect(h.navigates.length).toBe(1);
    expect(h.stops).toBe(0);
  });

  test("progress within the stall window prevents the stall retry", async () => {
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "retry" };
      return new Promise<CdpJsonValue>((resolve) => {
        setTimeout(() => resolve({ loaderId: "slow" }), 60);
      });
    });
    const progress = setInterval(() => h.emit("Page.frameStartedLoading", { frameId: "main" }), 5);
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 20,
      maxRetries: 2,
    });
    clearInterval(progress);
    expect(reply?.loaderId).toBe("slow");
    expect(h.navigates.length).toBe(1);
    expect(h.stops).toBe(0);
  });
});

describe("progress event classification", () => {
  test("events from a different session do not count as progress", async () => {
    let emitForeign: () => void = () => {};
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "second" };
      return new Promise<CdpJsonValue>(() => {
        emitForeign();
      });
    });
    emitForeign = () => {
      h.emit("Page.frameStartedLoading", { frameId: "main" }, "other-session");
    };
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 1,
      sessionId: "ours",
    });
    expect(reply?.loaderId).toBe("second");
    expect(h.navigates.length).toBe(2);
  });

  test("events from the navigation's own session do count", async () => {
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "retry" };
      return new Promise<CdpJsonValue>((resolve) => {
        h.emit("Page.frameStartedLoading", { frameId: "main" }, "ours");
        setTimeout(() => resolve({ loaderId: "slow" }), 40);
      });
    });
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 1,
      sessionId: "ours",
    });
    expect(reply?.loaderId).toBe("slow");
    expect(h.navigates.length).toBe(1);
  });

  test("child-frame navigations do not count as main-frame progress", async () => {
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "second" };
      return new Promise<CdpJsonValue>(() => {
        h.emit("Page.frameNavigated", {
          frame: { id: "child", parentId: "main", loaderId: "x" },
        });
      });
    });
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 1,
    });
    expect(reply?.loaderId).toBe("second");
    expect(h.navigates.length).toBe(2);
  });

  test("network progress only counts for Document type", async () => {
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "second" };
      return new Promise<CdpJsonValue>(() => {
        h.emit("Network.requestWillBeSent", { type: "XHR", frameId: "main" });
      });
    });
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 1,
    });
    expect(reply?.loaderId).toBe("second");
    expect(h.navigates.length).toBe(2);
  });
});

describe("aborted navigations", () => {
  test("ERR_ABORTED before the navigation started retries once the document is in", async () => {
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "second" };
      // Delayed past the microtask chain so the retry loop's own listener is already
      // subscribed; emitting earlier would resolve through the 2 s fallback instead.
      setTimeout(() => h.emit("Page.domContentEventFired", {}), 5);
      return { errorText: "net::ERR_ABORTED" };
    });
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 1,
    });
    expect(reply?.loaderId).toBe("second");
    expect(h.navigates.length).toBe(2);
    expect(h.stops).toBe(1);
  });

  test("ERR_ABORTED after the navigation started is returned as-is", async () => {
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "other" };
      queueMicrotask(() => h.emit("Page.frameStartedNavigating", { url, loaderId: "ours" }));
      return { errorText: "net::ERR_ABORTED" };
    });
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 1,
    });
    expect(reply?.errorText).toBe("net::ERR_ABORTED");
    expect(h.navigates.length).toBe(1);
  });

  test("non-abort errors are returned without retrying", async () => {
    const h = harness(() => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }));
    const reply = await navigateWithStallRecovery(h.channel, url, {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 2,
    });
    expect(reply?.errorText).toBe("net::ERR_NAME_NOT_RESOLVED");
    expect(h.navigates.length).toBe(1);
  });
});

describe("url comparison in the tracker", () => {
  test("a normalized-equivalent url still binds our navigation start", async () => {
    // The browser reports the trailing-slash form; the retry loop must still recognize our own
    // navigation and not treat its commit as a foreign supersede.
    const h = harness((call) => {
      if (call !== 1) return { loaderId: "other" };
      queueMicrotask(() =>
        h.emit("Page.frameStartedNavigating", {
          url: "https://example.test/",
          loaderId: "ours",
        }),
      );
      return { loaderId: "ours" };
    });
    const reply = await navigateWithStallRecovery(h.channel, "https://example.test", {
      timeoutMs: 5_000,
      stallMs: 10,
      maxRetries: 1,
    });
    expect(reply?.loaderId).toBe("ours");
    expect(h.navigates.length).toBe(1);
  });
});
