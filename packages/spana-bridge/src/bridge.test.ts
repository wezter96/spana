import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { initSpanaBridge, type BridgeDomWindowLike } from "./client.js";
import { initCapacitorSpanaBridge, resolveCapacitorBridgeHost } from "./capacitor.js";
import { initElectronSpanaBridge } from "./electron.js";

interface FakeDomElement {
  readonly tagName: string;
  readonly textContent?: string;
  readonly innerText?: string;
  readonly value?: string;
  readonly type?: string;
  readonly checked?: boolean;
  readonly childNodes?: ReadonlyArray<{ readonly nodeType: number; readonly textContent: string }>;
  readonly attributes?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly shadowRoot?: { querySelectorAll(selector: string): ReadonlyArray<FakeDomElement> };
  readonly contentDocument?: { querySelectorAll(selector: string): ReadonlyArray<FakeDomElement> };
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
  getBoundingClientRect?(): {
    readonly x: number;
    readonly y: number;
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
}

type BridgeEventListener = Parameters<NonNullable<BridgeDomWindowLike["addEventListener"]>>[1];

interface FakeErrorEvent {
  readonly message: string;
  readonly error: { readonly name: string };
}

interface FakeWindow extends BridgeDomWindowLike {
  Capacitor?: { getPlatform(): string };
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  console: Required<NonNullable<BridgeDomWindowLike["console"]>>;
  emit(type: string, event: FakeErrorEvent): void;
}

function expectNotNull<T>(value: T | null, label = "value"): T {
  expect(value).not.toBeNull();
  if (value === null) throw new Error(`Expected ${label} not to be null`);
  return value;
}

function createFakeEnv() {
  const store = new Map<string, string>();
  const listeners = new Map<string, Array<BridgeEventListener>>();
  let resolveFetch: (() => void) | null = null;
  let animating = false;
  let busyPolls = 0;
  const busyPollWaiters: Array<{ count: number; resolve: () => void }> = [];

  const fakeWin: FakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 2,
    scrollX: 0,
    scrollY: 0,
    navigator: { userAgent: "FakeBrowser" },
    location: { href: "http://localhost:3000", reload() {} },
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    localStorage: {
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      clear: () => {
        store.clear();
      },
    },
    sessionStorage: { setItem() {}, clear() {} },
    getComputedStyle: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
      cursor: "auto",
    }),
    fetch: async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : "href" in input ? input.href : input.url;
      if (url.includes("/slow")) {
        await new Promise<void>((resolve) => {
          resolveFetch = resolve;
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    addEventListener: (type: string, fn: BridgeEventListener) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: (type: string, fn: BridgeEventListener) => {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
    emit(type: string, event: FakeErrorEvent) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };

  const fakeDoc = {
    cookie: "",
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    querySelectorAll: (_sel: string): ReadonlyArray<FakeDomElement> => [],
    getAnimations: () => {
      if (!animating) return [];
      busyPolls += 1;
      for (const waiter of busyPollWaiters.filter((w) => busyPolls >= w.count)) {
        busyPollWaiters.splice(busyPollWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
      return [{ playState: "running", effect: { getComputedTiming: () => ({ iterations: 1 }) } }];
    },
  };

  return {
    fakeWin,
    fakeDoc,
    store,
    finishSlowFetch: () => resolveFetch?.(),
    setAnimating: (v: boolean) => {
      animating = v;
    },
    /** Resolves once idle() has observed the running animation `count` times. */
    waitForBusyPolls: (count: number) =>
      new Promise<void>((resolve) => {
        if (busyPolls >= count) resolve();
        else busyPollWaiters.push({ count, resolve });
      }),
  };
}

describe("spana-bridge client", () => {
  test("does not open a socket without a token", () => {
    let opened = false;
    const { fakeWin, fakeDoc } = createFakeEnv();
    const bridge = initSpanaBridge({
      WebSocketImpl: class extends WebSocket {
        constructor(url: string) {
          opened = true;
          super(url);
        }
      },
      env: { window: fakeWin, document: fakeDoc },
    });
    bridge.destroy();
    expect(opened).toBe(false);
  });

  test.each([
    ["early RPC", false, []],
    ["wrong proof", false, []],
    ["authenticated", true, [{ type: "auth-response" }, { id: 1, result: 42 }]],
  ] as const)("handles %s from the runner", async (mode, authenticated, expectedMessages) => {
    const token = randomBytes(32).toString("hex");
    const challenge = randomBytes(32).toString("hex");
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    const marker = `spana-bridge-test-${challenge}`;
    const request = JSON.stringify({
      id: 1,
      method: "evaluate",
      params: { script: `Reflect.set(globalThis, ${JSON.stringify(marker)}, true), 42` },
    });
    const received: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (!srv.upgrade(req)) return new Response(null, { status: 400 });
        return undefined;
      },
      websocket: {
        message(ws, data) {
          const message: unknown = JSON.parse(String(data));
          received.push(message);
          if (typeof message !== "object" || message === null) return;
          if ("nonce" in message && typeof message.nonce === "string") {
            if (mode === "early RPC") {
              ws.send(request);
              return;
            }
            const proof = createHmac("sha256", mode === "wrong proof" ? challenge : token)
              .update(`spana-bridge:v1:runner:${message.nonce}:${challenge}`)
              .digest("hex");
            ws.send(JSON.stringify({ type: "auth-challenge", challenge, proof }));
          } else if ("type" in message && message.type === "auth-response") {
            ws.send(JSON.stringify({ type: "auth-ready" }));
            ws.send(request);
          } else {
            finish();
          }
        },
        close() {
          finish();
        },
      },
    });
    const { fakeWin, fakeDoc } = createFakeEnv();
    const bridge = initSpanaBridge({
      url: `ws://127.0.0.1:${server.port}`,
      token,
      reconnectDelayMs: 0,
      env: { window: fakeWin, document: fakeDoc },
    });
    try {
      await finished;
      expect(received[0]).toMatchObject({ type: "auth-init" });
      expect(bridge.isConnected()).toBe(authenticated);
      expect(Reflect.has(globalThis, marker)).toBe(authenticated);
      expect(received.slice(1)).toMatchObject(expectedMessages);
    } finally {
      Reflect.deleteProperty(globalThis, marker);
      bridge.destroy();
      await server.stop(true);
    }
  });

  test("idle() waits for in-flight fetch requests and finite animations to finish", async () => {
    const env = createFakeEnv();
    const bridge = initSpanaBridge({
      reconnectDelayMs: 0,
      env: { window: env.fakeWin, document: env.fakeDoc },
    });

    env.setAnimating(true);
    const pendingFetch = env.fakeWin.fetch("https://api.example.com/slow");

    let idleResolved = false;
    const idlePromise = bridge.idle({ timeout: 2000, quietPeriodMs: 10 }).then(() => {
      idleResolved = true;
    });

    await env.waitForBusyPolls(3);
    expect(idleResolved).toBe(false);

    env.setAnimating(false);
    env.finishSlowFetch();
    await pendingFetch;
    await idlePromise;
    expect(idleResolved).toBe(true);

    bridge.destroy();
  });

  test("mocks and blocks fetch requests and captures console + JS errors", async () => {
    const env = createFakeEnv();
    const bridge = initSpanaBridge({
      reconnectDelayMs: 0,
      env: { window: env.fakeWin, document: env.fakeDoc },
    });

    bridge.mockNetwork(
      { type: "string", pattern: "/api/profile" },
      { status: 200, json: { id: "u1" } },
    );
    const res = await env.fakeWin.fetch("https://app.example.com/api/profile");
    expect(await res.json()).toEqual({ id: "u1" });

    bridge.blockNetwork({ type: "regexp", source: "analytics\\.example\\.com" });
    // Settled with .then: bun's expect(promise).rejects blocks in a nested event loop.
    const blocked = await env.fakeWin.fetch("https://analytics.example.com/track").then(
      () => "resolved",
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    expect(blocked).toContain("Blocked by spana-bridge");

    env.fakeWin.console.error("boom", 500);
    env.fakeWin.emit("error", { message: "Uncaught TypeError", error: { name: "TypeError" } });
    expect(bridge.getConsoleLogs()).toEqual([
      { type: "error", text: "boom 500", argumentCount: 2 },
    ]);
    expect(bridge.getJSErrors()[0]?.message).toBe("Uncaught TypeError");

    bridge.clearNetworkMocks();
    bridge.destroy();
  });
});

describe("Capacitor & Electron spana-bridge wrappers", () => {
  test("resolves 10.0.2.2 on Android Capacitor and hooks Preferences storage", async () => {
    expect(resolveCapacitorBridgeHost("android")).toBe("10.0.2.2");
    expect(resolveCapacitorBridgeHost("android", "10.0.2.2", true)).toBe("127.0.0.1");
    expect(resolveCapacitorBridgeHost("ios")).toBe("127.0.0.1");
    expect(resolveCapacitorBridgeHost("web")).toBe("127.0.0.1");

    const env = createFakeEnv();
    env.fakeWin.Capacitor = { getPlatform: () => "android" };
    const prefStore = new Map<string, string>();

    const handle = expectNotNull(
      initCapacitorSpanaBridge({
        reconnectDelayMs: 0,
        env: { window: env.fakeWin, document: env.fakeDoc },
        preferences: {
          set: async ({ key, value }) => {
            prefStore.set(key, value);
          },
          clear: async () => {
            prefStore.clear();
          },
        },
      }),
      "capacitor bridge handle",
    );

    expect(handle.url).toBe("ws://10.0.2.2:9333");
    await handle.setStorage({ capacitorPreferences: { token: "cap-jwt" } });
    expect(prefStore.get("token")).toBe("cap-jwt");
    await handle.clearStorage({ capacitorPreferences: true });
    expect(prefStore.size).toBe(0);
    handle.destroy();
  });

  test("Electron preload wrapper exposes read-only bridge metadata via contextBridge", () => {
    const env = createFakeEnv();
    let exposedMeta: unknown;

    const disabled = initElectronSpanaBridge({ enabled: false });
    expect(disabled).toBeNull();

    const handle = expectNotNull(
      initElectronSpanaBridge({
        enabled: true,
        port: 9445,
        reconnectDelayMs: 0,
        env: { window: env.fakeWin, document: env.fakeDoc },
        contextBridge: {
          exposeInMainWorld: (key, api) => {
            if (key === "__spanaBridgeMeta") exposedMeta = api;
          },
        },
      }),
      "electron bridge handle",
    );

    expect(handle.url).toBe("ws://127.0.0.1:9445");
    expect(
      typeof exposedMeta === "object" && exposedMeta !== null && "url" in exposedMeta
        ? exposedMeta.url
        : undefined,
    ).toBe("ws://127.0.0.1:9445");
    handle.destroy();
  });

  test("pierces open Shadow DOM and same-origin iframes with accumulated viewport offsets", () => {
    const env = createFakeEnv();
    const shadowButton: FakeDomElement = {
      tagName: "BUTTON",
      textContent: "Ion Sign In",
      innerText: "Ion Sign In",
      childNodes: [{ nodeType: 3, textContent: "Ion Sign In" }],
      attributes: [{ name: "data-testid", value: "ion-sign-in" }],
      getAttribute: (n: string) => (n === "data-testid" ? "ion-sign-in" : null),
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ x: 16, y: 120, left: 16, top: 120, width: 200, height: 44 }),
    };
    const shadowHost: FakeDomElement = {
      tagName: "ION-BUTTON",
      shadowRoot: {
        querySelectorAll: (sel: string) =>
          sel === "*" || sel.includes("ion-sign-in") ? [shadowButton] : [],
      },
    };

    const iframeInput: FakeDomElement = {
      tagName: "INPUT",
      value: "4242",
      childNodes: [],
      attributes: [{ name: "data-testid", value: "card-number" }],
      getAttribute: (n: string) => (n === "data-testid" ? "card-number" : null),
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ x: 10, y: 15, left: 10, top: 15, width: 180, height: 36 }),
    };
    const iframeHost: FakeDomElement = {
      tagName: "IFRAME",
      getBoundingClientRect: () => ({ x: 20, y: 300, left: 20, top: 300, width: 350, height: 100 }),
      contentDocument: {
        querySelectorAll: (sel: string) =>
          sel === "*" || sel.includes("card-number") ? [iframeInput] : [],
      },
    };

    env.fakeDoc.querySelectorAll = (sel: string) => (sel === "*" ? [shadowHost, iframeHost] : []);

    const bridge = initSpanaBridge({
      reconnectDelayMs: 0,
      env: { window: env.fakeWin, document: env.fakeDoc },
    });

    const shadowMatches = bridge.query({ testID: "ion-sign-in" });
    expect(shadowMatches).toHaveLength(1);
    expect(shadowMatches[0]?.inShadowDom).toBe(true);
    expect(shadowMatches[0]?.rect).toEqual({ x: 16, y: 120, width: 200, height: 44 });

    const iframeMatches = bridge.query({ testID: "card-number" });
    expect(iframeMatches).toHaveLength(1);
    expect(iframeMatches[0]?.inIframe).toBe(true);
    // Accumulated iframe offset: (20+10=30, 300+15=315)
    expect(iframeMatches[0]?.rect).toEqual({ x: 30, y: 315, width: 180, height: 36 });

    bridge.destroy();
  });

  test("text selectors match button-like input values but not ordinary field values", () => {
    const env = createFakeEnv();
    const textInput: FakeDomElement = {
      tagName: "INPUT",
      value: "user@example.com",
      childNodes: [],
      getAttribute: (name: string) => (name === "type" ? "text" : null),
    };
    const submitInput: FakeDomElement = {
      tagName: "INPUT",
      value: "Send form",
      childNodes: [],
      getAttribute: (name: string) => (name === "type" ? "submit" : null),
    };
    env.fakeDoc.querySelectorAll = (sel: string) => (sel === "*" ? [textInput, submitInput] : []);

    const bridge = initSpanaBridge({
      reconnectDelayMs: 0,
      env: { window: env.fakeWin, document: env.fakeDoc },
    });

    expect(bridge.query("user@example.com")).toHaveLength(0);
    expect(bridge.query("Send form")).toHaveLength(1);

    bridge.destroy();
  });

  test("query exposes live checkbox and radio checked state", () => {
    const env = createFakeEnv();
    const checkbox: FakeDomElement = {
      tagName: "INPUT",
      type: "checkbox",
      checked: true,
      childNodes: [],
      attributes: [{ name: "data-testid", value: "terms" }],
      getAttribute: (name: string) => {
        if (name === "data-testid") return "terms";
        if (name === "type") return "checkbox";
        return null;
      },
      getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 20, height: 20 }),
    };
    env.fakeDoc.querySelectorAll = (sel: string) => (sel.includes("terms") ? [checkbox] : []);

    const bridge = initSpanaBridge({
      reconnectDelayMs: 0,
      env: { window: env.fakeWin, document: env.fakeDoc },
    });

    expect(bridge.query({ testID: "terms" })[0]?.checked).toBe(true);

    bridge.destroy();
  });
});
