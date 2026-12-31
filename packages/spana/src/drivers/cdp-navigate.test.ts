import { expect, test } from "bun:test";
import type { CdpJsonObject } from "../channels/cdp-client.js";
import { navigateWithStallRecovery, type NavigateChannel } from "./cdp-navigate.js";
import { rejectionOf } from "../testing/rejection-of.js";

for (const errorDocument of [true, false]) {
  test(
    errorDocument
      ? "late error document does not repeat the next navigation"
      : "another page commit still recovers a superseded navigation",
    async () => {
      const url = "https://example.test/next";
      let starts = 0;
      const listeners = new Map<string, Set<Parameters<NavigateChannel["onEvent"]>[1]>>();
      const emit = (method: string, value: CdpJsonObject) => {
        for (const listener of listeners.get(method) ?? []) listener(value);
      };
      const channel: NavigateChannel = {
        onEvent(method, listener) {
          const set = listeners.get(method) ?? new Set();
          listeners.set(method, set);
          set.add(listener);
          return () => set.delete(listener);
        },
        async sendCommand(method) {
          if (method !== "Page.navigate" || ++starts > 1) return { loaderId: "retry" };
          emit("Page.frameStartedNavigating", { url, loaderId: "next" });
          await Promise.resolve();
          emit("Page.frameNavigated", {
            frame: {
              loaderId: "old",
              ...(errorDocument
                ? { url: "chrome-error://chromewebdata/", unreachableUrl: "http://127.0.0.1:1/" }
                : { url: "https://example.test/redirect" }),
            },
          });
          await Bun.sleep(5);
          emit("Page.domContentEventFired", {});
          return { loaderId: "next" };
        },
      };
      const reply = await navigateWithStallRecovery(channel, url, { timeoutMs: 5000 });
      expect(starts).toBe(errorDocument ? 1 : 2);
      expect(reply?.loaderId).toBe(errorDocument ? "next" : "retry");
      for (const set of listeners.values()) expect(set.size).toBe(0);
    },
  );
}

test("a child frame loader does not count as the main navigation start", async () => {
  const url = "https://example.test/next";
  let starts = 0;
  const listeners = new Map<string, Set<Parameters<NavigateChannel["onEvent"]>[1]>>();
  const emit = (method: string, value: CdpJsonObject) => {
    for (const listener of listeners.get(method) ?? []) listener(value);
  };
  const channel: NavigateChannel = {
    onEvent(method, listener) {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      set.add(listener);
      if (method === "Page.domContentEventFired") queueMicrotask(() => listener({}));
      return () => set.delete(listener);
    },
    async sendCommand(method) {
      if (method !== "Page.navigate" || ++starts > 1) return { loaderId: "main-retry" };
      emit("Page.frameStartedNavigating", {
        url,
        loaderId: "child-loader",
        frameId: "child-frame",
      });
      return { errorText: "net::ERR_ABORTED" };
    },
  };

  const reply = await navigateWithStallRecovery(channel, url, {
    timeoutMs: 5000,
    mainFrameId: "main-frame",
  });
  expect(starts).toBe(2);
  expect(reply?.loaderId).toBe("main-retry");
  for (const set of listeners.values()) expect(set.size).toBe(0);
});

test("rejects malformed navigation timing options before sending commands", async () => {
  const channel: NavigateChannel = {
    sendCommand: async () => {
      throw new Error("must not navigate");
    },
    onEvent: () => () => {},
  };

  for (const timeoutMs of [Number.NaN, Infinity, -Infinity, -1]) {
    expect(
      await rejectionOf(navigateWithStallRecovery(channel, "https://example.test", { timeoutMs })),
    ).toContain("timeoutMs");
  }
  for (const stallMs of [Number.NaN, Infinity, -Infinity, -1]) {
    expect(
      await rejectionOf(
        navigateWithStallRecovery(channel, "https://example.test", { timeoutMs: 1, stallMs }),
      ),
    ).toContain("stallMs");
  }
  for (const maxRetries of [Number.NaN, Infinity, -Infinity, -1, 1.5]) {
    expect(
      await rejectionOf(
        navigateWithStallRecovery(channel, "https://example.test", { timeoutMs: 1, maxRetries }),
      ),
    ).toContain("maxRetries");
  }
});
