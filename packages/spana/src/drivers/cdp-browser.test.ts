import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { buildDirectChromiumLaunchArgs, makeLightweightCdpDriver } from "./cdp-browser.js";
import type { MinimalWebSocket } from "../channels/cdp-client.js";
import { isRecord } from "../core/type-guards.js";

function createFakeCdpSocket() {
  const sent: Array<{
    id: number;
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }> = [];
  const commandWaiters: Array<{ method: string; sessionId: string; resolve: () => void }> = [];
  const listeners = new Map<string, Set<(event: any) => void>>();
  let readyState = 1;

  const emit = (type: string, event: any) => {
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
      if (
        !isRecord(parsed) ||
        typeof parsed["id"] !== "number" ||
        typeof parsed["method"] !== "string"
      ) {
        throw new Error(`Invalid CDP payload: ${data}`);
      }
      const msg: {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      } = {
        id: parsed["id"],
        method: parsed["method"],
        ...(typeof parsed["sessionId"] === "string" ? { sessionId: parsed["sessionId"] } : {}),
        ...(isRecord(parsed["params"]) ? { params: parsed["params"] } : {}),
      };
      sent.push(msg);
      for (const waiter of commandWaiters) {
        if (waiter.method === msg.method && waiter.sessionId === msg.sessionId) waiter.resolve();
      }

      let result: Record<string, unknown> = {};
      if (msg.method === "Runtime.evaluate") {
        const expr = typeof msg.params?.expression === "string" ? msg.params.expression : "";
        if (expr.includes("findAcrossRoots")) {
          result = {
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
        } else {
          result = {
            result: {
              value: JSON.stringify({
                bounds: { x: 0, y: 0, width: 1280, height: 720 },
                children: [],
              }),
            },
          };
        }
      } else if (msg.method === "Target.createBrowserContext") {
        result = { browserContextId: "context-1" };
      } else if (msg.method === "Target.createTarget") {
        result = { targetId: "main-target" };
      } else if (msg.method === "Target.attachToTarget") {
        result = { sessionId: "main-session" };
      } else if (msg.method === "Page.captureScreenshot") {
        result = { data: Buffer.from("png-bytes").toString("base64") };
      }

      queueMicrotask(() => {
        emit("message", {
          data: JSON.stringify({
            id: msg.id,
            result,
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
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
    event: (method: string, params: Record<string, unknown>) =>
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
    const driver = await Effect.runPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
        baseUrl: "http://localhost:3000",
        engineLabel: "lightpanda",
        createWebSocket: () => ws,
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo());
    expect(info.platform).toBe("web");
    expect(info.deviceId).toBe("lightpanda:ws://127.0.0.1:9222/devtools/page/1");

    await Effect.runPromise(driver.launchApp("/checkout"));
    await Effect.runPromise(driver.tapAtCoordinate(70, 40));
    await Effect.runPromise(driver.inputText("hello"));
    const png = await Effect.runPromise(driver.takeScreenshot());
    expect(Buffer.from(png).toString("utf-8")).toBe("png-bytes");

    const matches = await driver.domChannel!.query({ testID: "buy-now" });
    expect(matches).toHaveLength(1);
    expect(matches[0]!.id).toBe("buy-now");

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

    await Effect.runPromise(driver.killApp(""));
  });

  test("partial unroute refreshes narrowed Fetch patterns, preserves handler identity and skips no-ops", async () => {
    const { ws, sent } = createFakeCdpSocket();
    const driver = await Effect.runPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
        createWebSocket: () => ws,
      }),
    );
    const first = async () => {};
    const second = async () => {};
    try {
      await Effect.runPromise(driver.route!("**/api/keep", first));
      await Effect.runPromise(driver.route!("**/api/keep", second));
      await Effect.runPromise(driver.route!(/remove/, first));
      expect(sent.findLast((m) => m.method === "Fetch.enable")?.params).toEqual({
        patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }],
      });
      await Effect.runPromise(driver.unroute!(/remove/, second));
      expect(sent.filter((m) => m.method === "Fetch.enable")).toHaveLength(3);
      await Effect.runPromise(driver.unroute!(/remove/, first));
      expect(sent.findLast((m) => m.method === "Fetch.enable")?.params).toEqual({
        patterns: [{ urlPattern: "*/api/keep*" }],
      });
      await Effect.runPromise(driver.unroute!("**/api/keep", first));
      expect(sent.filter((m) => m.method === "Fetch.enable")).toHaveLength(5);
      expect(sent.filter((m) => m.method === "Fetch.disable")).toHaveLength(0);
      await Effect.runPromise(driver.unroute!("**/api/keep", second));
      expect(sent.filter((m) => m.method === "Fetch.disable")).toHaveLength(1);
    } finally {
      await Effect.runPromise(driver.killApp(""));
    }
  });

  test("partial unroute refreshes already-attached popup sessions as well as the main page", async () => {
    const fake = createFakeCdpSocket();
    const driver = await Effect.runPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/browser/1",
        useBrowserContexts: true,
        createWebSocket: () => fake.ws,
      }),
    );
    try {
      await Effect.runPromise(driver.launchApp("about:blank"));
      await Effect.runPromise(driver.route!("**/api/keep", async () => {}));
      await Effect.runPromise(driver.route!(/remove/, async () => {}));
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
      await Effect.runPromise(driver.unroute!(/remove/));
      const enables = fake.sent.filter((m) => m.method === "Fetch.enable");
      expect(enables.filter((m) => m.sessionId === "popup-session")).toHaveLength(2);
      expect(enables.findLast((m) => m.sessionId === "popup-session")?.params).toEqual({
        patterns: [{ urlPattern: "*/api/keep*" }],
      });
      expect(enables.findLast((m) => m.sessionId === "main-session")?.params).toEqual({
        patterns: [{ urlPattern: "*/api/keep*" }],
      });
    } finally {
      await Effect.runPromise(driver.killApp(""));
    }
  });

  test("unroute keeps HTTP authentication interception enabled", async () => {
    const { ws, sent } = createFakeCdpSocket();
    const driver = await Effect.runPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
        createWebSocket: () => ws,
        httpCredentials: { username: "user", password: "secret" },
      }),
    );
    try {
      await Effect.runPromise(driver.route!("**/api/keep", async () => {}));
      await Effect.runPromise(driver.route!("**/api/remove", async () => {}));
      await Effect.runPromise(driver.unroute!("**/api/remove"));
      expect(sent.findLast((m) => m.method === "Fetch.enable")?.params).toEqual({
        patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }],
        handleAuthRequests: true,
      });
      await Effect.runPromise(driver.unroute!("**/api/keep"));
      expect(sent.filter((m) => m.method === "Fetch.disable")).toHaveLength(0);
    } finally {
      await Effect.runPromise(driver.killApp(""));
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
