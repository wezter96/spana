import { afterEach, expect, jest, test } from "bun:test";
import type { CdpJsonObject, CdpJsonValue } from "../channels/cdp-client.js";
import { navigateWithStallRecovery, type NavigateChannel } from "./cdp-navigate.js";
import { rejectionOf } from "../testing/rejection-of.js";

type NavigateListener = Parameters<NavigateChannel["onEvent"]>[1];
type ControlledNavigate = {
  readonly params: { url?: string } | undefined;
  readonly sessionId: string | null | undefined;
  readonly timeoutMs: number | undefined;
  resolve(value: CdpJsonValue): void;
  reject(error: unknown): void;
};

function createControlledNavigateChannel() {
  const listeners = new Map<string, Set<NavigateListener>>();
  const navigations: ControlledNavigate[] = [];
  const commands: Array<{
    method: string;
    sessionId: string | null | undefined;
    timeoutMs: number | undefined;
  }> = [];
  let stopLoadingRejection: Error | undefined;
  const channel: NavigateChannel = {
    onEvent(method, listener) {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    sendCommand(method, params, sessionId, timeoutMs) {
      commands.push({ method, sessionId, timeoutMs });
      if (method === "Page.stopLoading") {
        return stopLoadingRejection ? Promise.reject(stopLoadingRejection) : Promise.resolve({});
      }
      if (method !== "Page.navigate") return Promise.resolve({});
      let resolve!: (value: CdpJsonValue) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<CdpJsonValue>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      navigations.push({ params, sessionId, timeoutMs, resolve, reject });
      return promise;
    },
  };
  return {
    channel,
    navigations,
    commands,
    emit(method: string, params: CdpJsonObject = {}, sessionId?: string) {
      for (const listener of listeners.get(method) ?? []) listener(params, sessionId);
    },
    listenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
    rejectStopLoading(error: Error) {
      stopLoadingRejection = error;
    },
  };
}

async function settle(ticks = 20): Promise<void> {
  if (ticks <= 0) return;
  await Promise.resolve();
  return settle(ticks - 1);
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await settle();
}

function requireNavigation(navigations: ControlledNavigate[], index: number): ControlledNavigate {
  const navigation = navigations[index];
  if (!navigation) throw new Error(`missing Page.navigate command ${index}`);
  return navigation;
}

afterEach(() => {
  jest.useRealTimers();
});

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

test("scopes stall progress to the target session, document type, and main frame", async () => {
  jest.useFakeTimers();
  const h = createControlledNavigateChannel();
  const pending = navigateWithStallRecovery(h.channel, "https://example.test/next", {
    timeoutMs: 1000,
    stallMs: 100,
    maxRetries: 1,
    eventSessionId: "target-session",
    mainFrameId: "main-frame",
  });
  await settle();

  h.emit("Network.requestWillBeSent", { type: "Document", frameId: "main-frame" }, "other-session");
  h.emit(
    "Network.requestWillBeSent",
    { type: "Document", frameId: "child-frame" },
    "target-session",
  );
  h.emit("Network.requestWillBeSent", { type: "Script", frameId: "main-frame" }, "target-session");
  await advance(100);
  await settle();

  expect(h.navigations).toHaveLength(2);
  expect(h.commands.map((command) => command.method)).toEqual([
    "Page.navigate",
    "Page.stopLoading",
    "Page.navigate",
  ]);
  const retry = requireNavigation(h.navigations, 1);
  retry.resolve({ loaderId: "retry-loader" });
  expect(await pending).toEqual({ loaderId: "retry-loader" });
  expect(h.listenerCount()).toBe(0);
});

test("a matching main-frame document request is enough progress to avoid a stall retry", async () => {
  jest.useFakeTimers();
  const h = createControlledNavigateChannel();
  const pending = navigateWithStallRecovery(h.channel, "https://example.test/next", {
    timeoutMs: 1000,
    stallMs: 100,
    maxRetries: 2,
    eventSessionId: "target-session",
    mainFrameId: "main-frame",
  });
  await settle();
  h.emit(
    "Network.requestWillBeSent",
    { type: "Document", frameId: "main-frame" },
    "target-session",
  );
  await advance(150);
  expect(h.navigations).toHaveLength(1);

  requireNavigation(h.navigations, 0).resolve({ loaderId: "first-loader" });
  expect(await pending).toEqual({ loaderId: "first-loader" });
});

test("canonical equivalent start URLs count as our navigation and prevent abort retries", async () => {
  const h = createControlledNavigateChannel();
  const pending = navigateWithStallRecovery(h.channel, "https://example.test", {
    timeoutMs: 1000,
    stallMs: 100,
    maxRetries: 2,
    mainFrameId: "main-frame",
  });
  await settle();
  h.emit("Page.frameStartedNavigating", {
    url: "https://example.test/",
    loaderId: "our-loader",
    frameId: "main-frame",
  });
  requireNavigation(h.navigations, 0).resolve({ errorText: "net::ERR_ABORTED" });

  expect(await pending).toEqual({ errorText: "net::ERR_ABORTED" });
  expect(h.navigations).toHaveLength(1);
});

test("error-document and child-frame commits do not count as superseding navigations", async () => {
  const h = createControlledNavigateChannel();
  const pending = navigateWithStallRecovery(h.channel, "https://example.test/next", {
    timeoutMs: 1000,
    stallMs: 100,
    maxRetries: 2,
    mainFrameId: "main-frame",
  });
  await settle();
  h.emit("Page.frameStartedNavigating", {
    url: "https://example.test/next",
    loaderId: "our-loader",
    frameId: "main-frame",
  });
  h.emit("Page.frameNavigated", {
    frame: {
      id: "child-frame",
      parentId: "main-frame",
      loaderId: "other-loader",
      url: "https://other.test/",
    },
  });
  h.emit("Page.frameNavigated", {
    frame: {
      id: "main-frame",
      loaderId: "error-loader",
      url: "chrome-error://chromewebdata/",
      unreachableUrl: "https://unreachable.test/",
    },
  });
  requireNavigation(h.navigations, 0).resolve({ loaderId: "our-loader" });

  expect(await pending).toEqual({ loaderId: "our-loader" });
  expect(h.navigations).toHaveLength(1);
});

test("retry budget is bounded and stopLoading failure does not break recovery", async () => {
  jest.useFakeTimers();
  const h = createControlledNavigateChannel();
  h.rejectStopLoading(new Error("stop failed"));
  const pending = navigateWithStallRecovery(h.channel, "https://example.test/next", {
    timeoutMs: 1000,
    stallMs: 100,
    maxRetries: 1,
  });
  await settle();
  await advance(100);
  await settle();

  expect(h.navigations).toHaveLength(2);
  expect(h.commands.filter((command) => command.method === "Page.stopLoading")).toHaveLength(1);
  requireNavigation(h.navigations, 1).resolve({ errorText: "net::ERR_ABORTED" });
  expect(await pending).toEqual({ errorText: "net::ERR_ABORTED" });
  expect(h.navigations).toHaveLength(2);
});

test("retries receive the remaining navigation budget", async () => {
  jest.useFakeTimers();
  const h = createControlledNavigateChannel();
  const pending = navigateWithStallRecovery(h.channel, "https://example.test/next", {
    timeoutMs: 1000,
    stallMs: 100,
    maxRetries: 1,
  });
  await settle();
  expect(requireNavigation(h.navigations, 0).timeoutMs).toBe(1000);
  await advance(100);
  await settle();

  const retryBudget = requireNavigation(h.navigations, 1).timeoutMs;
  expect(retryBudget).toBeGreaterThan(0);
  expect(retryBudget).toBeLessThan(1000);
  requireNavigation(h.navigations, 1).resolve({ loaderId: "retry-loader" });
  expect(await pending).toEqual({ loaderId: "retry-loader" });
});

test("malformed navigation replies parse to null or omit malformed fields", async () => {
  const malformed = createControlledNavigateChannel();
  const malformedPending = navigateWithStallRecovery(malformed.channel, "https://example.test", {
    timeoutMs: 1000,
  });
  await settle();
  requireNavigation(malformed.navigations, 0).resolve("not an object");
  expect(await malformedPending).toBeNull();

  const wrongTypes = createControlledNavigateChannel();
  const wrongTypesPending = navigateWithStallRecovery(wrongTypes.channel, "https://example.test", {
    timeoutMs: 1000,
  });
  await settle();
  requireNavigation(wrongTypes.navigations, 0).resolve({
    frameId: 42,
    loaderId: null,
    errorText: true,
  });
  expect(await wrongTypesPending).toEqual({});
});

test("command rejection propagates and disposes every progress listener", async () => {
  const h = createControlledNavigateChannel();
  const pending = navigateWithStallRecovery(h.channel, "https://example.test", {
    timeoutMs: 1000,
    stallMs: 100,
    maxRetries: 2,
  });
  await settle();
  requireNavigation(h.navigations, 0).reject(new Error("transport exploded"));

  expect(await rejectionOf(pending)).toContain("transport exploded");
  expect(h.listenerCount()).toBe(0);
});

test("SPANA_NAVIGATE_STALL_MS overrides the default only when valid", async () => {
  jest.useFakeTimers();
  const prior = process.env["SPANA_NAVIGATE_STALL_MS"];
  process.env["SPANA_NAVIGATE_STALL_MS"] = "25";
  try {
    const h = createControlledNavigateChannel();
    const pending = navigateWithStallRecovery(h.channel, "https://example.test/next", {
      timeoutMs: 1000,
      maxRetries: 1,
    });
    await settle();
    await advance(24);
    expect(h.navigations).toHaveLength(1);
    await advance(1);
    await settle();
    expect(h.navigations).toHaveLength(2);
    requireNavigation(h.navigations, 1).resolve({ loaderId: "env-retry" });
    expect(await pending).toEqual({ loaderId: "env-retry" });
  } finally {
    if (prior === undefined) delete process.env["SPANA_NAVIGATE_STALL_MS"];
    else process.env["SPANA_NAVIGATE_STALL_MS"] = prior;
  }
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
