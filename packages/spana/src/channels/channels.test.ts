import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import type { Schema } from "effect";
import { z } from "zod";
import {
  createCdpDomChannel,
  INJECTED_RUNTIME_PARAMS,
  selectCdpTarget,
  type MinimalWebSocket,
} from "./cdp-client.js";
import { buildEvaluateExpression, SPANA_INJECTED_RUNTIME_SCRIPT } from "./dom-channel.js";
import {
  createAndroidWebViewCdpChannel,
  parseAndroidWebViewSockets,
  resolveAndroidPackagePids,
  selectAndroidWebViewSocket,
} from "./android-cdp.js";
import {
  createWebKitInspectorChannel,
  parseWebKitTargetListing,
  selectWebKitTarget,
} from "./webkit-inspector.js";
import { createCompositeDomChannel, createSpanaBridgeChannel } from "./bridge-server.js";
import { rejectionOf } from "../testing/rejection-of.js";

type WsListener = Parameters<MinimalWebSocket["addEventListener"]>[1];

const RpcParamsSchema = z.object({
  expression: z.string().optional(),
  requestId: z.string().optional(),
  responseCode: z.number().optional(),
  responseHeaders: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  body: z.string().optional(),
});

const RpcRequestSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: RpcParamsSchema.optional(),
});

type RpcRequest = z.infer<typeof RpcRequestSchema>;

interface FetchRequestPausedParams {
  readonly requestId: string;
  readonly request: { readonly url: string };
}

interface RpcReply {
  readonly result: object;
}

const BridgeRequestSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: z
    .object({
      selector: z.object({ testID: z.string().optional() }).optional(),
      script: z.string().optional(),
      args: z.array(z.number()).optional(),
      isFunction: z.boolean().optional(),
      localStorage: z.union([z.record(z.string(), z.string()), z.boolean()]).optional(),
      capacitorPreferences: z.union([z.record(z.string(), z.string()), z.boolean()]).optional(),
    })
    .optional(),
});

function parseRpcRequest(raw: string): RpcRequest {
  const parsed: unknown = JSON.parse(raw);
  return RpcRequestSchema.parse(parsed);
}

function createFakeRpcSocket(responder: (req: RpcRequest) => RpcReply): MinimalWebSocket & {
  sent: string[];
  event(method: string, params: FetchRequestPausedParams): void;
} {
  const listeners = new Map<string, Array<WsListener>>();
  const sent: string[] = [];
  const emit = (type: string, event: { data?: string } = {}) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  return {
    readyState: 1,
    sent,
    event(method, params) {
      emit("message", { data: JSON.stringify({ method, params }) });
    },
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    send(data: string) {
      sent.push(data);
      const parsed = parseRpcRequest(data);
      const reply = responder(parsed);
      queueMicrotask(() => emit("message", { data: JSON.stringify({ id: parsed.id, ...reply }) }));
    },
    close() {
      emit("close");
    },
  };
}

describe("WebKit Remote Inspector channel (iOS direct WDA)", () => {
  test("parses target listings and prefers bundleId / non-blank pages", () => {
    const targets = parseWebKitTargetListing([
      {
        id: "page-0",
        url: "about:blank",
        webSocketDebuggerUrl: "ws://127.0.0.1:9221/devtools/page/0",
      },
      {
        id: "page-1",
        title: "Capacitor App",
        url: "capacitor://localhost/login",
        appId: "com.acme.app",
        webSocketDebuggerUrl: "ws://127.0.0.1:9221/devtools/page/1",
      },
    ]);

    expect(targets).toHaveLength(2);
    expect(selectWebKitTarget(targets, "com.acme.app")?.id).toBe("page-1");
    expect(selectWebKitTarget(targets)?.id).toBe("page-1");
  });

  test("evaluates scripts and queries DOM over WebKit Inspector JSON-RPC without Appium", async () => {
    const fakeSocket = createFakeRpcSocket((req) => {
      if (req.method === "Runtime.evaluate") {
        const expr = req.params?.expression ?? "";
        if (expr.includes("data-testid")) {
          return {
            result: {
              result: {
                type: "object",
                value: [
                  {
                    id: "sign-in",
                    tag: "button",
                    text: "Sign in",
                    rect: { x: 24, y: 300, width: 342, height: 48 },
                    scrollX: 0,
                    scrollY: 0,
                    devicePixelRatio: 3,
                    viewportWidth: 390,
                    viewportHeight: 844,
                    visible: true,
                    enabled: true,
                    clickable: true,
                  },
                ],
              },
            },
          };
        }
        return { result: { result: { type: "number", value: 42 } } };
      }
      return { result: {} };
    });

    const channel = createWebKitInspectorChannel({
      endpointUrl: "http://127.0.0.1:9221",
      bundleId: "com.acme.app",
      fetchFn: Object.assign(
        async () =>
          new Response(
            JSON.stringify([
              {
                id: "wk-1",
                url: "capacitor://localhost/login",
                appId: "com.acme.app",
                webSocketDebuggerUrl: "ws://127.0.0.1:9221/devtools/page/1",
              },
            ]),
            { status: 200 },
          ),
        { preconnect: fetch.preconnect },
      ),
      createWebSocket: () => fakeSocket,
    });

    const value = await channel.evaluate<number>("21 * 2");
    expect(value).toBe(42);

    const matches = await channel.query({ testID: "sign-in" });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe("sign-in");
    expect(matches[0]?.rect.y).toBe(300);

    await channel.disconnect();
  });

  test("surfaces WebKit wasThrown exceptions cleanly", async () => {
    const fakeSocket = createFakeRpcSocket(() => ({
      result: {
        wasThrown: true,
        result: { description: "ReferenceError: missingVar is not defined" },
      },
    }));

    const channel = createWebKitInspectorChannel({
      webSocketUrl: "ws://127.0.0.1:9221/devtools/page/1",
      createWebSocket: () => fakeSocket,
    });

    expect(await rejectionOf(channel.evaluate("missingVar"))).toContain(
      "ReferenceError: missingVar",
    );
    await channel.disconnect();
  });
});

describe("Android WebView CDP channel", () => {
  test("parses /proc/net/unix webview_devtools_remote_<pid> sockets and picks matching PID", () => {
    const procNetUnix = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "00000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4321",
      "00000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_9876",
      "00000000: 00000002 00000000 00010000 0001 01 12347 @chrome_devtools_remote",
    ].join("\n");

    const sockets = parseAndroidWebViewSockets(procNetUnix);
    expect(sockets).toEqual([
      { socketName: "webview_devtools_remote_4321", pid: 4321 },
      { socketName: "webview_devtools_remote_9876", pid: 9876 },
      { socketName: "chrome_devtools_remote" },
    ]);

    expect(selectAndroidWebViewSocket(sockets, [9876])?.socketName).toBe(
      "webview_devtools_remote_9876",
    );
  });

  test("quotes package names before pidof shell evaluation", () => {
    const calls: string[] = [];
    const packageName = "com.acme;touch${IFS}/tmp/pwned";
    resolveAndroidPackagePids("emulator-5554", packageName, (args) => {
      calls.push(args);
      return "";
    });

    expect(calls).toEqual([`-s emulator-5554 shell pidof '${packageName}'`]);
  });

  test("rejects corrupt pidof tokens instead of truncating them", () => {
    expect(resolveAndroidPackagePids("emulator-5554", "com.acme", () => "123abc 456\n")).toEqual([
      456,
    ]);
    expect(resolveAndroidPackagePids("emulator-5554", "com.acme", () => "0 -1\n")).toEqual([]);
  });

  test("rejects invalid Android CDP timing and port options eagerly", () => {
    for (const options of [
      { timeoutMs: Number.NaN },
      { timeoutMs: Number.POSITIVE_INFINITY },
      { timeoutMs: -1 },
      { localPort: 0 },
      { localPort: 65_536 },
      { localPort: 9222.5 },
    ]) {
      expect(() => createAndroidWebViewCdpChannel({ serial: "emulator-5554", ...options })).toThrow(
        RangeError,
      );
    }
  });

  test("rejects mutually exclusive mock response body forms", async () => {
    const channel = createAndroidWebViewCdpChannel({ serial: "emulator-5554" });
    expect(
      await rejectionOf(channel.mockNetwork("**/x", { body: "a", bodyBase64: "Yg==" })),
    ).toContain("cannot include multiple body forms");
    expect(
      await rejectionOf(channel.mockNetwork("**/x", { bodyBase64: "Yg==", json: {} })),
    ).toContain("cannot include multiple body forms");
  });

  test("forwards abstract socket via adb, connects CDP, evaluates JS, and cleans up forward", async () => {
    const adbCalls: string[] = [];
    const fakeSocket = createFakeRpcSocket(() => ({
      result: { result: { type: "string", value: "https://app.example.com/home" } },
    }));

    const channel = createAndroidWebViewCdpChannel({
      serial: "emulator-5554",
      packageName: "com.acme.capacitor",
      localPort: 9444,
      runAdb: (args) => {
        adbCalls.push(args);
        if (args.includes("/proc/net/unix")) {
          return "0000: 0002 0000 0001 0001 01 99 @webview_devtools_remote_7777\n";
        }
        if (args.includes("pidof")) {
          return "7777\n";
        }
        return "";
      },
      fetchFn: Object.assign(
        async () =>
          new Response(
            JSON.stringify([
              {
                id: "android-wv-1",
                type: "page",
                title: "Acme",
                url: "https://localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9444/devtools/page/1",
              },
            ]),
            { status: 200 },
          ),
        { preconnect: fetch.preconnect },
      ),
      createWebSocket: () => fakeSocket,
    });

    const url = await channel.evaluate<string>("window.location.href");
    expect(url).toBe("https://app.example.com/home");
    expect(adbCalls).toContain(
      "-s emulator-5554 forward tcp:9444 localabstract:webview_devtools_remote_7777",
    );

    await channel.mockNetwork("**/api/orders", { status: 201, json: { order: 42 } });
    await channel.mockNetwork("**/binary", { status: 202, bodyBase64: "AAH+" });
    await channel.blockNetwork(/tracking/);
    await channel.blockNetwork(/strictly/y);
    fakeSocket.event("Fetch.requestPaused", {
      requestId: "mock",
      request: { url: "https://app.test/v1/api/orders" },
    });
    fakeSocket.event("Fetch.requestPaused", {
      requestId: "block",
      request: { url: "https://app.test/tracking" },
    });
    fakeSocket.event("Fetch.requestPaused", {
      requestId: "binary",
      request: { url: "https://app.test/binary" },
    });
    fakeSocket.event("Fetch.requestPaused", {
      requestId: "sticky-continue",
      request: { url: "https://app.test/strictly" },
    });
    fakeSocket.event("Fetch.requestPaused", {
      requestId: "continue",
      request: { url: "https://app.test/assets" },
    });
    await channel.clearNetworkMocks();
    const requests = fakeSocket.sent.map(parseRpcRequest);
    expect(
      requests
        .filter((request) => request.method === "Fetch.fulfillRequest")
        .map((request) => [
          request.params?.requestId,
          request.params?.responseCode,
          request.params?.body,
        ]),
    ).toEqual([
      ["mock", 201, Buffer.from('{"order":42}').toString("base64")],
      ["binary", 202, "AAH+"],
    ]);
    expect(
      requests.find(
        (request) =>
          request.method === "Fetch.fulfillRequest" && request.params?.requestId === "mock",
      )?.params?.responseHeaders,
    ).toEqual([{ name: "content-type", value: "application/json" }]);
    expect(
      requests.find((request) => request.method === "Fetch.failRequest")?.params?.requestId,
    ).toBe("block");
    expect(
      requests.find(
        (request) =>
          request.method === "Fetch.failRequest" && request.params?.requestId === "sticky-continue",
      ),
    ).toBeUndefined();
    expect(
      requests
        .filter((request) => request.method === "Fetch.continueRequest")
        .map((request) => request.params?.requestId),
    ).toEqual(["sticky-continue", "continue"]);
    expect(requests.filter((request) => request.method === "Fetch.enable")).toHaveLength(1);
    expect(requests.at(-1)?.method).toBe("Fetch.disable");

    await channel.disconnect();
    expect(adbCalls).toContain("-s emulator-5554 forward --remove tcp:9444");
  });

  test("selectCdpTarget skips devtools:// pages", () => {
    const chosen = selectCdpTarget([
      {
        id: "dt",
        type: "page",
        url: "devtools://devtools/bundled/inspector.html",
        webSocketDebuggerUrl: "ws://a",
      },
      { id: "app", type: "page", url: "http://localhost:5173", webSocketDebuggerUrl: "ws://b" },
    ]);
    expect(chosen?.id).toBe("app");
  });

  test("selectCdpTarget prefers the Android WebView page that reports itself visible", () => {
    const desc = (visible: boolean) =>
      JSON.stringify({ attached: true, empty: false, visible, width: 1080, height: 2000 });
    const chosen = selectCdpTarget([
      {
        id: "hidden",
        type: "page",
        url: "https://app/a",
        description: desc(false),
        webSocketDebuggerUrl: "ws://a",
      },
      {
        id: "shown",
        type: "page",
        url: "https://app/b",
        description: desc(true),
        webSocketDebuggerUrl: "ws://b",
      },
    ]);
    expect(chosen?.id).toBe("shown");
    // A description that is not JSON (desktop Chrome sends "") keeps the old order.
    expect(
      selectCdpTarget([
        { id: "one", type: "page", description: "", webSocketDebuggerUrl: "ws://a" },
        { id: "two", type: "page", description: "{bad", webSocketDebuggerUrl: "ws://b" },
      ])?.id,
    ).toBe("one");
  });
});

describe("SpanaBridgeChannel real RFC 6455 WebSocket server round-trip", () => {
  test("refuses non-loopback listeners", () => {
    expect(() => createSpanaBridgeChannel({ host: "0.0.0.0" })).toThrow("must listen on localhost");
  });

  test.each([
    ["missing", []],
    ["wrong", [{ type: "auth-challenge" }]],
  ] as const)(
    "rejects a %s app credential before becoming active",
    async (credential, expectedMessages) => {
      const server = createSpanaBridgeChannel({ port: 0 });
      const started = await server.start();
      const ws = new WebSocket(started.url);
      try {
        const nonce = randomBytes(32).toString("hex");
        const received: unknown[] = [];
        const closed = new Promise<number>((resolve) => {
          ws.addEventListener("close", (event) => resolve(event.code), { once: true });
        });
        ws.addEventListener("open", () => {
          ws.send(
            JSON.stringify(
              credential === "missing" ? { type: "hello" } : { type: "auth-init", nonce },
            ),
          );
        });
        ws.addEventListener("message", (event) => {
          const message: unknown = JSON.parse(String(event.data));
          received.push(message);
          if (credential === "wrong") {
            ws.send(JSON.stringify({ type: "auth-response", proof: "0".repeat(64) }));
          }
        });
        expect(await closed).toBe(1008);
        expect(received).toMatchObject(expectedMessages);
        expect(await rejectionOf(server.waitForClient(20))).toContain("Timed out");
      } finally {
        ws.close();
        await server.disconnect();
      }
    },
  );

  test("runs query, evaluate, setStorage/clearStorage, idle, and console capture over real WebSocket", async () => {
    const server = createSpanaBridgeChannel({ host: "127.0.0.1", port: 0, connectTimeoutMs: 3000 });
    const started = await server.start();

    const store = new Map<string, string>();
    const prefs = new Map<string, string>();
    let clicked = false;
    const logs = [
      { type: "warn", text: "bridge-warning" },
      { type: "error", text: "password abcdefghijklmno" },
    ];
    const errors = [
      { message: "password abcdefghijklmno", name: "token eyJhbGciOiJIUzI1NiJ9.payload.signature" },
    ];

    // Connect a real WebSocket client speaking the spana-bridge JSON-RPC protocol
    const ws = new WebSocket(started.url);
    const nonce = randomBytes(32).toString("hex");
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "auth-init", nonce }));
    });
    ws.addEventListener("message", (event) => {
      const raw: unknown = JSON.parse(String(event.data));
      const auth = z
        .object({
          type: z.enum(["auth-challenge", "auth-ready"]),
          challenge: z.string().optional(),
        })
        .safeParse(raw);
      if (auth.success) {
        if (auth.data.type === "auth-challenge") {
          const proof = createHmac("sha256", server.token)
            .update(`spana-bridge:v1:app:${nonce}:${auth.data.challenge}`)
            .digest("hex");
          ws.send(
            JSON.stringify({
              type: "auth-response",
              proof,
              meta: { shell: "capacitor", platform: "ios" },
            }),
          );
        }
        return;
      }
      const req = BridgeRequestSchema.parse(raw);
      let result: Schema.Json = null;
      switch (req.method) {
        case "query":
          result =
            req.params?.selector?.testID === "sign-in"
              ? [
                  {
                    id: "sign-in",
                    tag: "button",
                    text: "Sign in",
                    rect: { x: 16, y: 200, width: 358, height: 48 },
                    scrollX: 0,
                    scrollY: 0,
                    devicePixelRatio: 3,
                    viewportWidth: 390,
                    viewportHeight: 844,
                    visible: true,
                    enabled: true,
                    clickable: true,
                  },
                ]
              : [];
          break;
        case "tap":
          clicked = true;
          result = true;
          break;
        case "evaluate": {
          const script = req.params?.script ?? "";
          const args = req.params?.args ?? [];
          if (
            req.params?.isFunction === true &&
            script.includes("=>") &&
            script.includes("a + b") &&
            args.length === 2
          ) {
            result = Number(args[0]) + Number(args[1]);
          } else {
            result = null;
          }
          break;
        }
        case "setStorage": {
          const ls = req.params?.localStorage;
          if (ls && typeof ls === "object") {
            for (const [k, v] of Object.entries(ls)) {
              store.set(k, v);
            }
          }
          const cp = req.params?.capacitorPreferences;
          if (cp && typeof cp === "object") {
            for (const [k, v] of Object.entries(cp)) {
              prefs.set(k, v);
            }
          }
          result = true;
          break;
        }
        case "clearStorage":
          store.clear();
          prefs.clear();
          result = true;
          break;
        case "getConsoleLogs":
          result = logs;
          break;
        case "getJSErrors":
          result = errors;
          break;
        case "idle":
          result = true;
          break;
      }
      ws.send(JSON.stringify({ id: req.id, result }));
    });

    await server.waitForClient(3000);

    const matches = await server.query({ testID: "sign-in" });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe("sign-in");
    expect(matches[0]?.rect).toEqual({ x: 16, y: 200, width: 358, height: 48 });

    const tapped = await server.tapDom({ testID: "sign-in" });
    expect(tapped).toBe(true);
    expect(clicked).toBe(true);

    const sum = await server.evaluate((a: number, b: number) => a + b, 19, 23);
    expect(sum).toBe(42);

    await server.setStorage({
      localStorage: { auth_token: "jwt-123" },
      capacitorPreferences: { user_id: "u-9" },
    });
    expect(store.get("auth_token")).toBe("jwt-123");
    expect(prefs.get("user_id")).toBe("u-9");

    const receivedLogs = await server.getConsoleLogs();
    expect(receivedLogs.some((l) => l.type === "warn" && l.text.includes("bridge-warning"))).toBe(
      true,
    );
    expect(receivedLogs.find((l) => l.type === "error")?.text).toBe("password ***");
    expect(receivedLogs.some((l) => l.text.includes("abcdefghijklmno"))).toBe(false);

    const receivedErrors = await server.getJSErrors();
    expect(receivedErrors[0]?.message).toBe("password ***");
    expect(receivedErrors[0]?.name).toBe("token ***");
    expect(JSON.stringify(receivedErrors)).not.toContain("abcdefghijklmno");
    expect(JSON.stringify(receivedErrors)).not.toContain("eyJhbGciOiJIUzI1NiJ9");

    await server.waitForIdle({ timeout: 500, quietPeriodMs: 10 });

    await server.clearStorage({ localStorage: true, capacitorPreferences: true });
    expect(store.size).toBe(0);
    expect(prefs.size).toBe(0);

    ws.close();
    await server.disconnect();
  });

  test("CdpDomChannel wraps evaluate errors in rejected promises", async () => {
    const fakeSocket = createFakeRpcSocket(() => ({
      result: { exceptionDetails: { text: "Uncaught SyntaxError" } },
    }));
    const cdp = createCdpDomChannel({
      endpointUrl: "http://127.0.0.1:9222",
      webSocketUrl: "ws://127.0.0.1:9222/page/1",
      createWebSocket: () => fakeSocket,
    });
    expect(await rejectionOf(cdp.evaluate("{{bad"))).toContain("Uncaught SyntaxError");
    await cdp.disconnect();
  });

  test("CdpDomChannel ignores malformed and non-object JSON frames without disrupting RPC", async () => {
    const listeners = new Map<string, Array<WsListener>>();
    const emit = (type: string, event: { data?: string } = {}) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    };
    const fakeSocket: MinimalWebSocket = {
      readyState: 1,
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      send(data: string) {
        const parsed = parseRpcRequest(data);
        queueMicrotask(() => {
          emit("message", { data: "{not valid json" });
          emit("message", { data: "null" });
          emit("message", { data: "[1,2,3]" });
          emit("message", { data: '"string-frame"' });
          emit("message", { data: "42" });
          emit("message", {
            data: JSON.stringify({
              id: parsed.id,
              result: { result: { type: "number", value: 7 } },
            }),
          });
        });
      },
      close() {
        emit("close");
      },
    };
    const cdp = createCdpDomChannel({
      endpointUrl: "http://127.0.0.1:9222",
      webSocketUrl: "ws://127.0.0.1:9222/page/1",
      createWebSocket: () => fakeSocket,
    });
    expect(await cdp.evaluate<number>("3 + 4")).toBe(7);
    await cdp.disconnect();
  });

  test("buildEvaluateExpression preserves top-level return wrapping and skips IIFE/async", () => {
    expect(buildEvaluateExpression("return 1 + 2")).toBe("(function(){ return 1 + 2 })()");
    expect(buildEvaluateExpression("(() => { return 42; })()")).toBe("(() => { return 42; })()");
    expect(buildEvaluateExpression("async () => { return 42; }")).toBe(
      "async () => { return 42; }",
    );
    expect(buildEvaluateExpression("document.title")).toBe("document.title");
  });

  test("CdpDomChannel serializes repeated large addScriptToEvaluateOnNewDocument payloads identically", async () => {
    const sent: string[] = [];
    const listeners = new Map<string, Array<WsListener>>();
    const emit = (type: string, event: { data?: string } = {}) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    };
    const fakeSocket: MinimalWebSocket = {
      readyState: 1,
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      send(data: string) {
        sent.push(data);
        const parsed = parseRpcRequest(data);
        queueMicrotask(() =>
          emit("message", { data: JSON.stringify({ id: parsed.id, result: { identifier: "1" } }) }),
        );
      },
      close() {
        emit("close");
      },
    };
    const cdp = createCdpDomChannel({
      endpointUrl: "http://127.0.0.1:9222",
      webSocketUrl: "ws://127.0.0.1:9222/page/1",
      createWebSocket: () => fakeSocket,
    });
    await cdp.sendCommand("Page.addScriptToEvaluateOnNewDocument", INJECTED_RUNTIME_PARAMS);
    await cdp.sendCommand(
      "Page.addScriptToEvaluateOnNewDocument",
      INJECTED_RUNTIME_PARAMS,
      "sess-1",
    );
    // Params that serialize themselves keep every field they return.
    const custom = Object.defineProperty({ source: SPANA_INJECTED_RUNTIME_SCRIPT }, "toJSON", {
      value: () => ({ source: SPANA_INJECTED_RUNTIME_SCRIPT, worldName: "isolated" }),
    });
    await cdp.sendCommand("Page.addScriptToEvaluateOnNewDocument", custom);
    expect(sent).toHaveLength(3);
    expect(JSON.parse(sent[2] ?? "")).toEqual({
      id: 3,
      method: "Page.addScriptToEvaluateOnNewDocument",
      params: { source: SPANA_INJECTED_RUNTIME_SCRIPT, worldName: "isolated" },
    });
    expect(JSON.parse(sent[0] ?? "")).toEqual({
      id: 1,
      method: "Page.addScriptToEvaluateOnNewDocument",
      params: { source: SPANA_INJECTED_RUNTIME_SCRIPT },
    });
    expect(JSON.parse(sent[1] ?? "")).toEqual({
      id: 2,
      method: "Page.addScriptToEvaluateOnNewDocument",
      params: { source: SPANA_INJECTED_RUNTIME_SCRIPT },
      sessionId: "sess-1",
    });
    await cdp.disconnect();
  });

  test("createCompositeDomChannel selects a connected channel supporting reactive waits", async () => {
    const match = {
      id: "ready",
      tag: "div",
      rect: { x: 0, y: 0, width: 10, height: 10 },
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      viewportWidth: 800,
      viewportHeight: 600,
      visible: true,
      enabled: true,
      clickable: true,
    };
    const basic = {
      kind: "bridge" as const,
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      evaluate: async () => {
        throw new Error("not used");
      },
      query: async () => [],
      tapDom: async () => false,
    };
    const reactive = {
      ...basic,
      kind: "cdp" as const,
      waitForSelector: async () => [match],
      waitForHidden: async () => true,
      waitForMatch: async () => ({ matched: true, actual: "ok" }),
    };

    const composite = createCompositeDomChannel([basic, reactive]);
    expect(await composite.waitForSelector?.({ testID: "ready" })).toEqual([match]);
    expect(await composite.waitForHidden?.({ testID: "spinner" })).toBe(true);
    expect(
      await composite.waitForMatch?.({ testID: "ready" }, { kind: "containsText", expected: "ok" }),
    ).toEqual({ matched: true, actual: "ok" });
  });
});
