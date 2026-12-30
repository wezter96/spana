import { ifTruthy } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  buildDirectChromiumLaunchArgs,
  formatConsoleArg,
  makeLightweightCdpDriver,
} from "./cdp-browser.js";
import type { MinimalWebSocket } from "../channels/cdp-client.js";
import type { RawDriverService } from "./raw-driver.js";

type WsListener = Parameters<MinimalWebSocket["addEventListener"]>[1];

const CdpCommandParamsSchema = z.object({
  expression: z.string().optional(),
  url: z.string().optional(),
  type: z.string().optional(),
  text: z.string().optional(),
  patterns: z.array(z.object({ urlPattern: z.string() })).optional(),
  handleAuthRequests: z.boolean().optional(),
});

const CdpCommandSchema = z.object({
  id: z.number(),
  method: z.string(),
  sessionId: z.string().optional(),
  params: CdpCommandParamsSchema.optional(),
});

type SentCdpCommand = z.infer<typeof CdpCommandSchema>;

interface TargetAttachedEventParams {
  readonly sessionId: string;
  readonly targetInfo: {
    readonly type: string;
    readonly targetId: string;
    readonly openerId: string;
    readonly browserContextId: string;
    readonly url: string;
  };
}

function buildCdpResult(msg: SentCdpCommand) {
  switch (msg.method) {
    case "Runtime.evaluate": {
      const expr = msg.params?.expression ?? "";
      if (expr.includes("findAcrossRoots")) {
        return {
          result: {
            value: [
              {
                id: "buy-now",
                tag: "button",
                text: "Buy Now",
                rect: { x: 10, y: 20, width: 120, height: 40 },
                scrollX: 0,
                scrollY: 0,
                devicePixelRatio: 1,
                viewportWidth: 1280,
                viewportHeight: 720,
                visible: true,
                enabled: true,
                clickable: true,
              },
            ],
          },
        };
      }
      return {
        result: {
          value: JSON.stringify({
            bounds: { x: 0, y: 0, width: 1280, height: 720 },
            children: [],
          }),
        },
      };
    }
    case "Target.createBrowserContext":
      return { browserContextId: "context-1" };
    case "Target.createTarget":
      return { targetId: "main-target" };
    case "Target.attachToTarget":
      return { sessionId: "main-session" };
    case "Page.captureScreenshot":
      return { data: Buffer.from("png-bytes").toString("base64") };
    default:
      return {};
  }
}

function expectDefined<T>(value: T | undefined, label = "value"): T {
  expect(value).toBeDefined();
  if (value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function runRoute(
  driver: RawDriverService,
  ...args: Parameters<NonNullable<RawDriverService["route"]>>
) {
  if (!driver.route) throw new Error("Expected driver.route to be defined");
  return runEffectPromise(driver.route(...args));
}

function runUnroute(
  driver: RawDriverService,
  ...args: Parameters<NonNullable<RawDriverService["unroute"]>>
) {
  if (!driver.unroute) throw new Error("Expected driver.unroute to be defined");
  return runEffectPromise(driver.unroute(...args));
}

function createFakeCdpSocket() {
  const sent: SentCdpCommand[] = [];
  const commandWaiters: Array<{ method: string; sessionId: string; resolve: () => void }> = [];
  const listeners = new Map<string, Set<WsListener>>();
  let readyState = 1;

  const emit = (type: string, event: { data?: string }) => {
    for (const fn of listeners.get(type) ?? []) {
      fn(event);
    }
  };

  const ws: MinimalWebSocket = {
    get readyState() {
      return readyState;
    },
    send(data: string) {
      const parsed: unknown = JSON.parse(data);
      const msg = CdpCommandSchema.parse(parsed);
      sent.push(msg);
      for (const waiter of commandWaiters) {
        if (waiter.method === msg.method && waiter.sessionId === msg.sessionId) waiter.resolve();
      }

      const result = buildCdpResult(msg);

      queueMicrotask(() => {
        emit("message", {
          data: JSON.stringify({
            id: msg.id,
            result,
            ...ifTruthy(msg.sessionId, (v) => ({ sessionId: v })),
          }),
        });
      });
    },
    close() {
      readyState = 3;
      emit("close", {});
    },
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
      if (type === "open") {
        queueMicrotask(() => listener({}));
      }
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };

  return {
    ws,
    sent,
    event: (method: string, params: TargetAttachedEventParams) =>
      emit("message", { data: JSON.stringify({ method, params }) }),
    waitForCommand: (method: string, sessionId: string) =>
      sent.some((m) => m.method === method && m.sessionId === sessionId)
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            commandWaiters.push({ method, sessionId, resolve });
          }),
  };
}

describe("makeLightweightCdpDriver", () => {
  test("drives Lightpanda/CDP browser directly without Playwright client overhead", async () => {
    const { ws, sent } = createFakeCdpSocket();
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
        baseUrl: "http://localhost:3000",
        engineLabel: "lightpanda",
        createWebSocket: () => ws,
      }),
    );

    const info = await runEffectPromise(driver.getDeviceInfo);
    expect(info.platform).toBe("web");
    expect(info.deviceId).toBe("lightpanda:ws://127.0.0.1:9222/devtools/page/1");

    await runEffectPromise(driver.launchApp("/checkout"));
    await runEffectPromise(driver.tapAtCoordinate(70, 40));
    await runEffectPromise(driver.inputText("hello"));
    const png = await runEffectPromise(driver.takeScreenshot);
    expect(Buffer.from(png).toString("utf-8")).toBe("png-bytes");

    const domChannel = expectDefined(driver.domChannel, "domChannel");
    const matches = await domChannel.query({ testID: "buy-now" });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe("buy-now");

    expect(
      sent.some(
        (m) => m.method === "Page.navigate" && m.params?.url === "http://localhost:3000/checkout",
      ),
    ).toBe(true);
    expect(
      sent.some(
        (m) => m.method === "Input.dispatchMouseEvent" && m.params?.type === "mousePressed",
      ),
    ).toBe(true);
    expect(sent.some((m) => m.method === "Input.insertText" && m.params?.text === "hello")).toBe(
      true,
    );

    await runEffectPromise(driver.killApp(""));
  });

  test("rejects non-finite gesture input before dispatching mouse events", async () => {
    const { ws, sent } = createFakeCdpSocket();
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
        createWebSocket: () => ws,
      }),
    );
    try {
      sent.length = 0;

      expect(await rejectionOf(runEffectPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
        "finite",
      );
      expect(
        await rejectionOf(runEffectPromise(driver.doubleTapAtCoordinate(10, Infinity))),
      ).toContain("finite");
      expect(
        await rejectionOf(runEffectPromise(driver.longPressAtCoordinate(10, 20, Number.NaN))),
      ).toContain("finite");
      expect(
        await rejectionOf(runEffectPromise(driver.swipe(10, 20, Infinity, 40, 100))),
      ).toContain("finite");
      expect(await rejectionOf(runEffectPromise(driver.swipe(10, 20, 30, 40, Infinity)))).toContain(
        "finite",
      );
      expect(sent.filter((m) => m.method === "Input.dispatchMouseEvent")).toEqual([]);
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });

  test("partial unroute refreshes narrowed Fetch patterns, preserves handler identity and skips no-ops", async () => {
    const { ws, sent } = createFakeCdpSocket();
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
        createWebSocket: () => ws,
      }),
    );
    const first = async () => {};
    const second = async () => {};
    try {
      await runRoute(driver, "**/api/keep", first);
      await runRoute(driver, "**/api/keep", second);
      await runRoute(driver, /remove/, first);
      expect(sent.findLast((m) => m.method === "Fetch.enable")?.params).toEqual({
        patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }],
      });
      await runUnroute(driver, /remove/, second);
      expect(sent.filter((m) => m.method === "Fetch.enable")).toHaveLength(3);
      await runUnroute(driver, /remove/, first);
      expect(sent.findLast((m) => m.method === "Fetch.enable")?.params).toEqual({
        patterns: [{ urlPattern: "*/api/keep*" }],
      });
      await runUnroute(driver, "**/api/keep", first);
      expect(sent.filter((m) => m.method === "Fetch.enable")).toHaveLength(5);
      expect(sent.filter((m) => m.method === "Fetch.disable")).toHaveLength(0);
      await runUnroute(driver, "**/api/keep", second);
      expect(sent.filter((m) => m.method === "Fetch.disable")).toHaveLength(1);
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });

  test("partial unroute refreshes already-attached popup sessions as well as the main page", async () => {
    const fake = createFakeCdpSocket();
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/browser/1",
        useBrowserContexts: true,
        createWebSocket: () => fake.ws,
      }),
    );
    try {
      await runEffectPromise(driver.launchApp("about:blank"));
      await runRoute(driver, "**/api/keep", async () => {});
      await runRoute(driver, /remove/, async () => {});
      fake.event("Target.attachedToTarget", {
        sessionId: "popup-session",
        targetInfo: {
          type: "page",
          targetId: "popup-target",
          openerId: "main-target",
          browserContextId: "context-1",
          url: "https://frame.test/",
        },
      });
      await fake.waitForCommand("Fetch.enable", "popup-session");
      await runUnroute(driver, /remove/);
      const enables = fake.sent.filter((m) => m.method === "Fetch.enable");
      expect(enables.filter((m) => m.sessionId === "popup-session")).toHaveLength(2);
      expect(enables.findLast((m) => m.sessionId === "popup-session")?.params).toEqual({
        patterns: [{ urlPattern: "*/api/keep*" }],
      });
      expect(enables.findLast((m) => m.sessionId === "main-session")?.params).toEqual({
        patterns: [{ urlPattern: "*/api/keep*" }],
      });
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });

  test("unroute keeps HTTP authentication interception enabled", async () => {
    const { ws, sent } = createFakeCdpSocket();
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
        createWebSocket: () => ws,
        httpCredentials: { username: "user", password: "secret" },
      }),
    );
    try {
      await runRoute(driver, "**/api/keep", async () => {});
      await runRoute(driver, "**/api/remove", async () => {});
      await runUnroute(driver, "**/api/remove");
      expect(sent.findLast((m) => m.method === "Fetch.enable")?.params).toEqual({
        patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }],
        handleAuthRequests: true,
      });
      await runUnroute(driver, "**/api/keep");
      expect(sent.filter((m) => m.method === "Fetch.disable")).toHaveLength(0);
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });
});

describe("buildDirectChromiumLaunchArgs", () => {
  test("disables OS keychain and background services for throwaway profiles", () => {
    const headlessArgs = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/spana-test-profile",
      headless: true,
    });
    expect(headlessArgs).toContain("--headless=new");
    expect(headlessArgs).toContain("--remote-debugging-port=0");
    expect(headlessArgs).toContain("--user-data-dir=/tmp/spana-test-profile");
    expect(headlessArgs).toContain("--use-mock-keychain");
    expect(headlessArgs).toContain("--password-store=basic");
    expect(headlessArgs).toContain("--no-service-autorun");
    expect(headlessArgs).toContain("--disable-component-update");
    expect(headlessArgs).toContain("--disable-breakpad");
    // Default headless GPU mode: WebGL via SwiftShader, software compositing (no GPU-composited frames).
    expect(headlessArgs).toContain("--enable-unsafe-swiftshader");
    expect(headlessArgs).toContain("--disable-gpu-compositing");
    expect(headlessArgs).not.toContain("--disable-gpu");
    expect(headlessArgs.at(-1)).toBe("about:blank");

    const headedArgs = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/spana-test-headed",
      remoteDebuggingPort: 9322,
      headless: false,
      args: ["--window-size=1280,720"],
    });
    expect(headedArgs).not.toContain("--headless=new");
    expect(headedArgs).not.toContain("--disable-gpu");
    expect(headedArgs).toContain("--remote-debugging-port=9322");
    expect(headedArgs).toContain("--use-mock-keychain");
    expect(headedArgs).toContain("--password-store=basic");
    expect(headedArgs).toContain("--window-size=1280,720");
    expect(headedArgs.at(-1)).toBe("about:blank");

    const noWindowArgs = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/spana-test-nowindow",
      startupWindow: false,
    });
    expect(noWindowArgs.at(-1)).toBe("--no-startup-window");
    expect(noWindowArgs).not.toContain("about:blank");
  });
});

describe("formatConsoleArg", () => {
  test("prints object and array previews instead of their description", () => {
    expect(
      formatConsoleArg({
        type: "object",
        description: "Object",
        preview: {
          type: "object",
          properties: [
            { name: "user", type: "string", value: "ann" },
            { name: "n", type: "number", value: "2" },
          ],
        },
      }),
    ).toBe('{user: "ann", n: 2}');
    expect(
      formatConsoleArg({
        type: "object",
        subtype: "array",
        description: "Array(3)",
        preview: {
          subtype: "array",
          overflow: true,
          properties: [{ name: "0", type: "number", value: "1" }],
        },
      }),
    ).toBe("[1, …]");
  });
  test("keeps primitives, strings and descriptions", () => {
    expect(formatConsoleArg({ type: "string", value: "hi" })).toBe("hi");
    expect(formatConsoleArg({ type: "number", value: 42 })).toBe("42");
    expect(formatConsoleArg({ type: "object", subtype: "null", value: null })).toBe("null");
    expect(formatConsoleArg({ type: "number", unserializableValue: "NaN" })).toBe("NaN");
    expect(formatConsoleArg({ type: "function", description: "function f() {}" })).toBe(
      "function f() {}",
    );
  });
});
