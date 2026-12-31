import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  createAndroidWebViewCdpChannel,
  discoverAndroidWebViewSockets,
  parseAndroidWebViewSockets,
  resolveAndroidPackagePids,
  selectAndroidWebViewSocket,
} from "./android-cdp.js";
import type { MinimalWebSocket } from "./cdp-client.js";

type WsListener = Parameters<MinimalWebSocket["addEventListener"]>[1];

interface RpcRequest {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

function createFakeRpcSocket(): MinimalWebSocket & {
  readonly sent: string[];
  event(method: string, params: unknown): void;
} {
  const listeners = new Map<string, WsListener[]>();
  const sent: string[] = [];
  const emit = (type: string, event: Record<string, unknown> = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return {
    readyState: 1,
    sent,
    event(method, params) {
      emit("message", { data: JSON.stringify({ method, params }) });
    },
    addEventListener(type, listener) {
      const existing = listeners.get(type) ?? [];
      existing.push(listener);
      listeners.set(type, existing);
    },
    send(data) {
      sent.push(data);
      const parsed: unknown = JSON.parse(data);
      const id = isRpcRequest(parsed) ? parsed.id : 0;
      queueMicrotask(() => {
        emit("message", { data: JSON.stringify({ id, result: {} }) });
      });
    },
    close() {
      emit("close");
    },
  };
}

function isRpcRequest(value: unknown): value is RpcRequest {
  return (
    typeof value === "object" && value !== null && "id" in value && typeof value["id"] === "number"
  );
}

function rpcRequests(socket: ReturnType<typeof createFakeRpcSocket>): RpcRequest[] {
  return socket.sent.map((raw) => {
    const parsed: unknown = JSON.parse(raw);
    if (!isRpcRequest(parsed)) throw new Error(`invalid CDP request: ${raw}`);
    return parsed;
  });
}

function targetListFetch() {
  return Object.assign(
    async () =>
      new Response(
        JSON.stringify([
          {
            id: "android-page",
            type: "page",
            title: "Android WebView",
            url: "https://app.test/",
            webSocketDebuggerUrl: "ws://127.0.0.1:9444/devtools/page/android-page",
          },
        ]),
        { status: 200 },
      ),
    { preconnect: fetch.preconnect },
  );
}

function createHarness() {
  const adbCalls: string[] = [];
  const socket = createFakeRpcSocket();
  const channel = createAndroidWebViewCdpChannel({
    serial: "emulator-5554",
    localPort: 9444,
    socketName: "webview_devtools_remote_7777",
    runAdb: (args) => {
      adbCalls.push(args);
      return "";
    },
    fetchFn: targetListFetch(),
    createWebSocket: () => socket,
  });
  return { adbCalls, channel, socket };
}

describe("Android WebView socket and PID parsing", () => {
  test("parses abstract devtools sockets in order, deduplicates, and ignores malformed names", () => {
    const sockets = parseAndroidWebViewSockets(
      [
        "Num       RefCount Protocol Flags    Type St Inode Path",
        "00000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4321",
        "00000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_4321",
        "00000000: 00000002 00000000 00010000 0001 01 12347 @webview_devtools_remote",
        "00000000: 00000002 00000000 00010000 0001 01 12348 @webview_devtools_remote_abc",
        "00000000: 00000002 00000000 00010000 0001 01 12349 webview_devtools_remote_9999",
        "00000000: 00000002 00000000 00010000 0001 01 12350 @chrome_devtools_remote",
      ].join("\n"),
    );
    expect(sockets).toEqual([
      { socketName: "webview_devtools_remote_4321", pid: 4321 },
      { socketName: "webview_devtools_remote" },
      { socketName: "chrome_devtools_remote" },
    ]);
  });

  test("selects exact package PIDs and honors strict package matching", () => {
    const sockets = [
      { socketName: "chrome_devtools_remote" },
      { socketName: "webview_devtools_remote_1111", pid: 1111 },
      { socketName: "webview_devtools_remote_2222", pid: 2222 },
    ];
    expect(selectAndroidWebViewSocket(sockets, [2222])?.socketName).toBe(
      "webview_devtools_remote_2222",
    );
    expect(selectAndroidWebViewSocket(sockets, [], true)).toBeUndefined();
    expect(selectAndroidWebViewSocket(sockets, [9999], true)).toBeUndefined();
    expect(selectAndroidWebViewSocket(sockets, [9999], false)?.socketName).toBe(
      "webview_devtools_remote_1111",
    );
    expect(selectAndroidWebViewSocket([], [])).toBeUndefined();
  });

  test("parses only positive decimal pidof tokens and swallows adb pidof failure", () => {
    const calls: string[] = [];
    const pids = resolveAndroidPackagePids("emulator-5554", "com.acme.app", (args) => {
      calls.push(args);
      return "123abc 1e2 -4 0 999999999999999999999999 42 777\n";
    });
    expect(pids).toEqual([42, 777]);
    expect(calls).toEqual(["-s emulator-5554 shell pidof 'com.acme.app'"]);
    expect(
      resolveAndroidPackagePids("emulator-5554", "com.acme.app", () => {
        throw new Error("adb offline");
      }),
    ).toEqual([]);
    expect(resolveAndroidPackagePids("emulator-5554", "", () => "123")).toEqual([]);
  });
});

describe("Android WebView discovery contracts", () => {
  test("uses the exact proc/net/unix adb command", () => {
    const calls: string[] = [];
    discoverAndroidWebViewSockets("emulator-5554", (args) => {
      calls.push(args);
      return "";
    });
    expect(calls).toEqual(["-s emulator-5554 shell cat /proc/net/unix"]);
  });

  test("quotes apostrophes in package names before passing pidof through the device shell", () => {
    const calls: string[] = [];
    resolveAndroidPackagePids("emulator-5554", "com.acme.a'b", (args) => {
      calls.push(args);
      return "";
    });
    expect(calls).toEqual(["-s emulator-5554 shell pidof 'com.acme.a'\\''b'"]);
  });

  test("non-strict default selection falls back to the first webview socket", () => {
    expect(
      selectAndroidWebViewSocket([
        { socketName: "chrome_devtools_remote" },
        { socketName: "webview_devtools_remote_123", pid: 123 },
      ])?.socketName,
    ).toBe("webview_devtools_remote_123");
  });

  test("constructor rejects non-finite timeouts and invalid explicit ports before adb work", () => {
    for (const timeoutMs of [Number.NaN, Infinity, -Infinity, -1]) {
      expect(() => createAndroidWebViewCdpChannel({ serial: "emulator-5554", timeoutMs })).toThrow(
        "Android WebView CDP timeoutMs must be a finite non-negative number",
      );
    }
    for (const localPort of [0, -1, 1.5, Number.NaN, 65_536]) {
      expect(() => createAndroidWebViewCdpChannel({ serial: "emulator-5554", localPort })).toThrow(
        "Android WebView CDP localPort must be an integer between 1 and 65535",
      );
    }
    for (const localPort of [1, 65_535]) {
      expect(() =>
        createAndroidWebViewCdpChannel({ serial: "emulator-5554", localPort, timeoutMs: 0 }),
      ).not.toThrow();
    }
  });
});

describe("AndroidWebViewCdpChannel error paths and network routing", () => {
  test("reports missing sockets without polling when no package is known", async () => {
    const channel = createAndroidWebViewCdpChannel({
      serial: "emulator-5554",
      localPort: 9444,
      runAdb: () => "",
    });
    expect(await rejectionOf(channel.connect())).toContain(
      "No debuggable Android WebView socket found on emulator-5554",
    );
  });

  test("rejects contradictory mock responses before connecting", async () => {
    const { channel, adbCalls } = createHarness();
    expect(
      await rejectionOf(channel.mockNetwork("**/api", { body: "raw", json: { ok: true } })),
    ).toBe("mockNetwork() response cannot include multiple body forms.");
    expect(adbCalls).toEqual([]);
  });

  test("removes the adb forward when the CDP target listing fails", async () => {
    const adbCalls: string[] = [];
    const failingFetch = Object.assign(
      async () => {
        throw new Error("fetch boom");
      },
      { preconnect: fetch.preconnect },
    );
    const channel = createAndroidWebViewCdpChannel({
      serial: "emulator-5554",
      localPort: 9444,
      socketName: "webview_devtools_remote_7777",
      runAdb: (args) => {
        adbCalls.push(args);
        return "";
      },
      fetchFn: failingFetch,
      createWebSocket: () => createFakeRpcSocket(),
    });

    expect(await rejectionOf(channel.connect())).toBe(
      "CDP: unable to list targets from http://127.0.0.1:9444",
    );
    expect(adbCalls).toEqual([
      "-s emulator-5554 forward tcp:9444 localabstract:webview_devtools_remote_7777",
      "-s emulator-5554 forward --remove tcp:9444",
    ]);
  });

  test("matches wildcard routes without crossing path separators and strips global regex state", async () => {
    const { channel, socket } = createHarness();
    await channel.mockNetwork("https://app.test/img*.png", {
      status: 202,
      body: "image",
      headers: { "Content-Type": "image/png", "x-test": "yes" },
    });

    socket.event("Fetch.requestPaused", {
      requestId: "match",
      request: { url: "https://app.test/img1.png" },
    });
    socket.event("Fetch.requestPaused", {
      requestId: "slash",
      request: { url: "https://app.test/img/a.png" },
    });

    const requests = rpcRequests(socket);
    expect(requests.find((request) => request.method === "Fetch.fulfillRequest")?.params).toEqual({
      requestId: "match",
      responseCode: 202,
      responseHeaders: [
        { name: "Content-Type", value: "image/png" },
        { name: "x-test", value: "yes" },
      ],
      body: Buffer.from("image").toString("base64"),
    });
    expect(
      requests.find((request) => request.method === "Fetch.continueRequest")?.params?.["requestId"],
    ).toBe("slash");

    await channel.mockNetwork(/api\/orders/g, { json: null });
    socket.event("Fetch.requestPaused", {
      requestId: "first",
      request: { url: "https://app.test/api/orders" },
    });
    socket.event("Fetch.requestPaused", {
      requestId: "second",
      request: { url: "https://app.test/api/orders" },
    });
    const fulfilled = rpcRequests(socket)
      .filter((request) => request.method === "Fetch.fulfillRequest")
      .map((request) => request.params?.["requestId"]);
    expect(fulfilled).toEqual(["match", "first", "second"]);

    await channel.clearNetworkMocks();
    expect(rpcRequests(socket).at(-1)?.method).toBe("Fetch.disable");
    await channel.disconnect();
  });

  test("later routes win and blocked routes fail with BlockedByClient", async () => {
    const { channel, socket } = createHarness();
    await channel.mockNetwork("**/api/orders", { status: 200, body: "ok" });
    await channel.blockNetwork("/api/");
    socket.event("Fetch.requestPaused", {
      requestId: "blocked",
      request: { url: "https://app.test/v1/api/orders" },
    });

    const fail = rpcRequests(socket).find((request) => request.method === "Fetch.failRequest");
    expect(fail?.params).toEqual({ requestId: "blocked", errorReason: "BlockedByClient" });
    await channel.disconnect();
  });
});

describe("AndroidWebViewCdpChannel lifecycle and response contracts", () => {
  test("mockNetwork rejects mixed text and base64 body forms before connecting", async () => {
    const { channel, adbCalls } = createHarness();
    expect(
      await rejectionOf(channel.mockNetwork("**/api", { body: "raw", bodyBase64: "cmF3" })),
    ).toBe("mockNetwork() response cannot include multiple body forms.");
    expect(adbCalls).toEqual([]);
  });

  test("json responses default to application/json and serialize even null bodies", async () => {
    const { channel, socket } = createHarness();
    await channel.mockNetwork("**/null", { json: null });
    socket.event("Fetch.requestPaused", {
      requestId: "json-null",
      request: { url: "https://app.test/null" },
    });

    expect(
      rpcRequests(socket).find((request) => request.method === "Fetch.enable")?.params,
    ).toEqual({
      patterns: [{ urlPattern: "*" }],
    });
    const fulfilled = rpcRequests(socket).find(
      (request) => request.method === "Fetch.fulfillRequest",
    );
    expect(fulfilled?.params).toEqual({
      requestId: "json-null",
      responseCode: 200,
      responseHeaders: [{ name: "content-type", value: "application/json" }],
      body: Buffer.from("null").toString("base64"),
    });
    await channel.disconnect();
  });

  test("explicit content types and existing case-insensitive headers are preserved", async () => {
    const { channel, socket } = createHarness();
    await channel.mockNetwork("**/custom", {
      json: { ok: true },
      contentType: "application/vnd.acme+json",
      headers: { "CoNtEnT-TyPe": "already-present" },
    });
    await channel.mockNetwork("**/empty", {});
    socket.event("Fetch.requestPaused", {
      requestId: "custom",
      request: { url: "https://app.test/custom" },
    });
    socket.event("Fetch.requestPaused", {
      requestId: "empty",
      request: { url: "https://app.test/empty" },
    });

    const fulfilled = rpcRequests(socket).filter(
      (request) => request.method === "Fetch.fulfillRequest",
    );
    expect(fulfilled[0]?.params).toEqual({
      requestId: "custom",
      responseCode: 200,
      responseHeaders: [{ name: "CoNtEnT-TyPe", value: "already-present" }],
      body: Buffer.from('{"ok":true}').toString("base64"),
    });
    expect(fulfilled[1]?.params).toEqual({
      requestId: "empty",
      responseCode: 200,
      responseHeaders: [],
      body: "",
    });
    await channel.disconnect();
  });

  test("reload forwards Page.reload and disconnect removes the adb forward exactly once", async () => {
    const { adbCalls, channel, socket } = createHarness();
    await channel.reload();
    expect(
      rpcRequests(socket).some(
        (request) => request.method === "Page.reload" && request.params?.["ignoreCache"] === false,
      ),
    ).toBe(true);

    await channel.disconnect();
    await channel.disconnect();
    expect(adbCalls).toEqual([
      "-s emulator-5554 forward tcp:9444 localabstract:webview_devtools_remote_7777",
      "-s emulator-5554 forward --remove tcp:9444",
    ]);
    expect(channel.isConnected()).toBe(false);
    expect(channel.localPort).toBeNull();
    expect(channel.socketName).toBeNull();
  });

  test("plain string routes match as substrings while double-star routes cross path separators", async () => {
    const { channel, socket } = createHarness();
    await channel.mockNetwork("/api/orders", { body: "plain" });
    await channel.blockNetwork("https://app.test/**/deep");
    socket.event("Fetch.requestPaused", {
      requestId: "plain",
      request: { url: "https://app.test/prefix/api/orders/suffix" },
    });
    socket.event("Fetch.requestPaused", {
      requestId: "deep",
      request: { url: "https://app.test/a/b/deep" },
    });

    const requests = rpcRequests(socket);
    expect(
      requests.find((request) => request.method === "Fetch.fulfillRequest")?.params?.["requestId"],
    ).toBe("plain");
    expect(
      requests.find((request) => request.method === "Fetch.failRequest")?.params?.["requestId"],
    ).toBe("deep");
    await channel.disconnect();
  });

  test("wildcard route literals escape regex metacharacters", async () => {
    const { channel, socket } = createHarness();
    await channel.mockNetwork("https://app.test/a+b?.txt*", { body: "literal" });
    socket.event("Fetch.requestPaused", {
      requestId: "literal",
      request: { url: "https://app.test/a+b?.txt1" },
    });
    socket.event("Fetch.requestPaused", {
      requestId: "metacharacter",
      request: { url: "https://app.test/aaXtxt1" },
    });

    const requests = rpcRequests(socket);
    expect(
      requests.find((request) => request.method === "Fetch.fulfillRequest")?.params?.["requestId"],
    ).toBe("literal");
    expect(
      requests.find((request) => request.method === "Fetch.continueRequest")?.params?.["requestId"],
    ).toBe("metacharacter");
    await channel.disconnect();
  });

  test("clearing mocks without interception does not emit Fetch.disable", async () => {
    const { channel, socket } = createHarness();
    await channel.reload();
    const before = rpcRequests(socket).length;
    await channel.clearNetworkMocks();

    expect(
      rpcRequests(socket)
        .slice(before)
        .map((request) => request.method),
    ).toEqual([]);
    await channel.disconnect();
  });
});
