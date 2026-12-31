import { afterEach, describe, expect, it } from "bun:test";
import type { ServerWebSocket } from "bun";
import { Effect } from "effect";
import { createBidiBrowserDriver, resolveFirefoxExecutable } from "./bidi-browser.js";
import { runEffectPromise } from "../effect/runtime.js";
import { resolveWebEngine } from "../runtime/web-prelaunch.js";
import { isRecord } from "../core/type-guards.js";
import { rejectionOf } from "../testing/rejection-of.js";

interface RecordedCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

interface MockCookie {
  name: string;
  value: { type: "string"; value: string };
  domain: string;
  path: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

interface CommandWaiter {
  predicate: (cmd: RecordedCommand) => boolean;
  resolve: (cmd: RecordedCommand) => void;
}

interface MockBidiServer {
  wsEndpoint: string;
  commands: RecordedCommand[];
  emitEvent: (method: string, params: Record<string, unknown>) => void;
  waitForCommand: (
    predicate: (cmd: RecordedCommand) => boolean,
    timeoutMs?: number,
  ) => Promise<RecordedCommand>;
  close: () => void;
  setEvaluateHandler: (fn: (expression: string, context: string) => unknown) => void;
  cookies: MockCookie[];
}

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function createMockBidiServer(): MockBidiServer {
  const commands: RecordedCommand[] = [];
  const waiters: CommandWaiter[] = [];
  const sockets = new Set<ServerWebSocket>();
  const cookies: MockCookie[] = [];
  let userContextSeq = 1;
  let contextSeq = 2;
  let interceptSeq = 1;
  let evaluateHandler: (expression: string, context: string) => unknown = (expr) => {
    if (expr.includes("window.location.href")) {
      return { type: "string", value: "https://app.test/home" };
    }
    if (expr.includes("dispatchEvent") && expr.includes("a@b.com")) {
      return { type: "boolean", value: true };
    }
    if (expr.includes("querySelectorAll") || expr.includes("findAcrossRoots")) {
      return {
        type: "array",
        value: [
          {
            type: "object",
            value: [
              ["tag", { type: "string", value: "button" }],
              ["text", { type: "string", value: "Sign in" }],
              ["visible", { type: "boolean", value: true }],
              ["enabled", { type: "boolean", value: true }],
              ["clickable", { type: "boolean", value: true }],
              ["scrollX", { type: "number", value: 0 }],
              ["scrollY", { type: "number", value: 0 }],
              ["devicePixelRatio", { type: "number", value: 1 }],
              ["viewportWidth", { type: "number", value: 1280 }],
              ["viewportHeight", { type: "number", value: 720 }],
              [
                "rect",
                {
                  type: "object",
                  value: [
                    ["x", { type: "number", value: 10 }],
                    ["y", { type: "number", value: 20 }],
                    ["width", { type: "number", value: 100 }],
                    ["height", { type: "number", value: 40 }],
                  ],
                },
              ],
            ],
          },
        ],
      };
    }
    return { type: "boolean", value: true };
  };

  const handleCommand = (msg: RecordedCommand): Record<string, unknown> => {
    switch (msg.method) {
      case "session.new":
        return {
          sessionId: "mock-session-1",
          capabilities: { browserName: "firefox", browserVersion: "162.0" },
        };
      case "session.subscribe":
      case "session.end":
      case "browsingContext.navigate":
      case "browsingContext.reload":
      case "browsingContext.activate":
      case "browsingContext.close":
      case "browsingContext.setViewport":
      case "browsingContext.traverseHistory":
      case "input.performActions":
      case "browser.removeUserContext":
      case "network.removeIntercept":
      case "network.provideResponse":
      case "network.failRequest":
      case "network.continueRequest":
        return {};
      case "browsingContext.getTree":
        return { contexts: [{ context: "ctx-1", url: "about:blank" }] };
      case "browser.createUserContext":
        return { userContext: `uc-${++userContextSeq}` };
      case "browsingContext.create":
        return { context: `ctx-${contextSeq++}` };
      case "browsingContext.captureScreenshot":
        return { data: PNG_BASE64 };
      case "script.evaluate": {
        const expr = typeof msg.params["expression"] === "string" ? msg.params["expression"] : "";
        const target = isRecord(msg.params["target"]) ? msg.params["target"] : {};
        const ctx = typeof target["context"] === "string" ? target["context"] : "ctx-1";
        return { type: "success", result: evaluateHandler(expr, ctx) };
      }
      case "script.callFunction":
        return { type: "success", result: { type: "number", value: 42 } };
      case "storage.getCookies":
        return { cookies: [...cookies] };
      case "storage.setCookie": {
        const raw = msg.params["cookie"];
        if (isRecord(raw) && typeof raw["name"] === "string" && isRecord(raw["value"])) {
          const val = raw["value"]["value"];
          cookies.push({
            name: raw["name"],
            value: { type: "string", value: typeof val === "string" ? val : "" },
            domain: typeof raw["domain"] === "string" ? raw["domain"] : "localhost",
            path: typeof raw["path"] === "string" ? raw["path"] : "/",
            ...(typeof raw["httpOnly"] === "boolean" ? { httpOnly: raw["httpOnly"] } : {}),
            ...(typeof raw["secure"] === "boolean" ? { secure: raw["secure"] } : {}),
            ...(typeof raw["sameSite"] === "string" ? { sameSite: raw["sameSite"] } : {}),
          });
        }
        return {};
      }
      case "storage.deleteCookies":
        cookies.length = 0;
        return {};
      case "network.addIntercept":
        return { intercept: `intercept-${interceptSeq++}` };
      default:
        return {};
    }
  };

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("Upgrade required", { status: 426 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
      },
      close(ws) {
        sockets.delete(ws);
      },
      message(ws, raw) {
        const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : raw.toString());
        if (
          !isRecord(parsed) ||
          typeof parsed["id"] !== "number" ||
          typeof parsed["method"] !== "string"
        ) {
          return;
        }
        const params = isRecord(parsed["params"]) ? parsed["params"] : {};
        const cmd: RecordedCommand = { id: parsed["id"], method: parsed["method"], params };
        commands.push(cmd);
        for (let i = waiters.length - 1; i >= 0; i--) {
          const w = waiters[i];
          if (w && w.predicate(cmd)) {
            waiters.splice(i, 1);
            w.resolve(cmd);
          }
        }
        const result = handleCommand(cmd);
        ws.send(JSON.stringify({ id: cmd.id, type: "success", result }));
      },
    },
  });

  return {
    wsEndpoint: `ws://127.0.0.1:${server.port}/session`,
    commands,
    cookies,
    setEvaluateHandler(fn) {
      evaluateHandler = fn;
    },
    emitEvent(method, params) {
      const payload = JSON.stringify({ type: "event", method, params });
      for (const ws of sockets) ws.send(payload);
    },
    waitForCommand(predicate, timeoutMs = 2_000) {
      const existing = commands.find(predicate);
      if (existing) return Promise.resolve(existing);
      const { promise, resolve, reject } = Promise.withResolvers<RecordedCommand>();
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for expected BiDi command"));
      }, timeoutMs);
      const entry: CommandWaiter = {
        predicate,
        resolve: (cmd) => {
          clearTimeout(timer);
          resolve(cmd);
        },
      };
      waiters.push(entry);
      return promise;
    },
    close() {
      void server.stop(true);
    },
  };
}

function getActionsOf(cmd: RecordedCommand | undefined): unknown[] {
  if (!cmd) return [];
  const list = cmd.params["actions"];
  if (!Array.isArray(list)) return [];
  const first: unknown = list[0];
  if (!isRecord(first) || !Array.isArray(first["actions"])) return [];
  return first["actions"];
}

describe("standalone direct WebDriver BiDi Firefox driver", () => {
  const servers: MockBidiServer[] = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.close();
    }
  });

  it("rejects non-finite gesture input before performing actions", async () => {
    const mock = createMockBidiServer();
    const driver = await runEffectPromise(createBidiBrowserDriver({ wsEndpoint: mock.wsEndpoint }));
    mock.commands.length = 0;

    expect(await rejectionOf(runEffectPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
      "finite",
    );
    expect(
      await rejectionOf(runEffectPromise(driver.doubleTapAtCoordinate(10, Infinity))),
    ).toContain("finite");
    expect(
      await rejectionOf(runEffectPromise(driver.longPressAtCoordinate(10, 20, Number.NaN))),
    ).toContain("finite");
    expect(await rejectionOf(runEffectPromise(driver.swipe(10, 20, Infinity, 40, 100)))).toContain(
      "finite",
    );
    expect(await rejectionOf(runEffectPromise(driver.swipe(10, 20, 30, 40, Infinity)))).toContain(
      "finite",
    );
    expect(mock.commands.filter((cmd) => cmd.method === "input.performActions")).toEqual([]);

    await runEffectPromise(driver.killApp(""));
  });

  it("executes session handshake, navigation, evaluate, domChannel, input actions, screenshot, cookies, viewport, and tabs", async () => {
    const mock = createMockBidiServer();
    servers.push(mock);

    const driver = await runEffectPromise(
      createBidiBrowserDriver({
        wsEndpoint: mock.wsEndpoint,
        baseUrl: "https://app.test",
        viewport: { width: 1440, height: 900 },
      }),
    );

    const sessionCmd = mock.commands.find((c) => c.method === "session.new");
    expect(sessionCmd).toBeDefined();
    expect(sessionCmd?.params["capabilities"]).toEqual({
      alwaysMatch: { webSocketUrl: true },
    });

    const info = await runEffectPromise(driver.getDeviceInfo);
    expect(info.driverType).toBe("bidi");
    expect(info.screenWidth).toBe(1440);
    expect(info.screenHeight).toBe(900);

    // Navigation
    await runEffectPromise(driver.launchApp("/login"));
    expect(
      mock.commands.some(
        (c) =>
          c.method === "browsingContext.navigate" &&
          c.params["url"] === "https://app.test/login" &&
          c.params["wait"] === "complete",
      ),
    ).toBe(true);

    // Evaluate (expression + callFunction)
    const evalStr = await runEffectPromise(driver.evaluate<boolean>("true"));
    expect(evalStr).toBe(true);
    const evalFn = await runEffectPromise(driver.evaluate((a: number, b: number) => a + b, 20, 22));
    expect(evalFn).toBe(42);
    expect(mock.commands.some((c) => c.method === "script.callFunction")).toBe(true);

    // DomChannel query & fill
    expect(driver.domChannel?.kind).toBe("bidi");
    const matches = await driver.domChannel?.query({ text: "Sign in" });
    expect(matches?.[0]?.text).toBe("Sign in");
    const filled = await driver.domChannel?.fillDom?.({ testID: "email" }, "a@b.com");
    expect(filled).toBe(true);

    // Input actions (tap, swipe, typing, combo key)
    await runEffectPromise(driver.tapAtCoordinate(120, 240));
    const tapCmd = mock.commands.findLast((c) => c.method === "input.performActions");
    expect(getActionsOf(tapCmd)).toEqual([
      { type: "pointerMove", duration: 0, x: 120, y: 240 },
      { type: "pointerDown", button: 0 },
      { type: "pointerUp", button: 0 },
    ]);

    await runEffectPromise(driver.swipe(10, 20, 100, 200, 150));
    const swipeCmd = mock.commands.findLast((c) => c.method === "input.performActions");
    expect(getActionsOf(swipeCmd)).toEqual([
      { type: "pointerMove", duration: 0, x: 10, y: 20 },
      { type: "pointerDown", button: 0 },
      { type: "pointerMove", duration: 150, x: 100, y: 200 },
      { type: "pointerUp", button: 0 },
    ]);

    await runEffectPromise(driver.inputText("hi"));
    const typeCmd = mock.commands.findLast((c) => c.method === "input.performActions");
    expect(getActionsOf(typeCmd)).toEqual([
      { type: "keyDown", value: "h" },
      { type: "keyUp", value: "h" },
      { type: "keyDown", value: "i" },
      { type: "keyUp", value: "i" },
    ]);

    await runEffectPromise(driver.pressKey("Control+a"));
    const comboCmd = mock.commands.findLast((c) => c.method === "input.performActions");
    expect(getActionsOf(comboCmd)).toEqual([
      { type: "keyDown", value: "\uE009" },
      { type: "keyDown", value: "a" },
      { type: "keyUp", value: "a" },
      { type: "keyUp", value: "\uE009" },
    ]);

    // Screenshot
    const shot = await runEffectPromise(driver.takeScreenshot);
    expect(Buffer.from(shot).toString("base64")).toBe(PNG_BASE64);

    // Cookies
    await runEffectPromise(
      driver.setCookies?.([
        {
          name: "sid",
          value: "abc123",
          url: "https://app.test/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]) ?? Effect.void,
    );
    const gotCookies = await runEffectPromise(
      driver.getCookies?.(["https://app.test"]) ?? Effect.succeed([]),
    );
    expect(gotCookies).toEqual([
      {
        name: "sid",
        value: "abc123",
        domain: "app.test",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ]);
    await runEffectPromise(driver.clearCookies?.() ?? Effect.void);
    expect(mock.cookies).toHaveLength(0);

    // Viewport
    await runEffectPromise(driver.setViewport?.({ width: 800, height: 600 }) ?? Effect.void);
    expect(
      mock.commands.some(
        (c) =>
          c.method === "browsingContext.setViewport" &&
          isRecord(c.params["viewport"]) &&
          c.params["viewport"]["width"] === 800 &&
          c.params["viewport"]["height"] === 600,
      ),
    ).toBe(true);

    // Multi-tab lifecycle
    const tab2 = await runEffectPromise(
      driver.newTab?.("https://app.test/tab2") ?? Effect.succeed(""),
    );
    expect(tab2).toBe("tab-2");
    expect(await runEffectPromise(driver.getTabIds?.() ?? Effect.succeed([]))).toEqual([
      "tab-1",
      "tab-2",
    ]);
    await runEffectPromise(driver.switchToTab?.(0) ?? Effect.void);
    expect(
      mock.commands.some(
        (c) => c.method === "browsingContext.activate" && c.params["context"] === "ctx-1",
      ),
    ).toBe(true);
    await runEffectPromise(driver.switchToTab?.(1) ?? Effect.void);
    await runEffectPromise(driver.closeTab?.() ?? Effect.void);
    expect(
      mock.commands.some(
        (c) => c.method === "browsingContext.close" && c.params["context"] === "ctx-2",
      ),
    ).toBe(true);

    await runEffectPromise(driver.killApp(""));
    expect(mock.commands.some((c) => c.method === "session.end")).toBe(true);
  });

  it("masks credentials from Firefox console and JavaScript error summaries", async () => {
    const mock = createMockBidiServer();
    servers.push(mock);

    const driver = await runEffectPromise(createBidiBrowserDriver({ wsEndpoint: mock.wsEndpoint }));
    mock.emitEvent("log.entryAdded", {
      type: "console",
      level: "error",
      text: "password abcdefghijklmno",
      args: [
        { type: "string", value: "password" },
        { type: "string", value: "abcdefghijklmno" },
      ],
    });
    mock.emitEvent("log.entryAdded", {
      type: "javascript",
      level: "error",
      text: "token=ab12cd34ef56gh78",
    });
    // Await a later command response: BiDi websocket ordering then guarantees the earlier events were processed.
    expect(await runEffectPromise(driver.evaluate<boolean>("true"))).toBe(true);

    expect(await runEffectPromise(driver.getConsoleLogs?.() ?? Effect.succeed([]))).toEqual([
      expect.objectContaining({ text: "password ***", argumentCount: 2 }),
    ]);
    expect(await runEffectPromise(driver.getJSErrors?.() ?? Effect.succeed([]))).toEqual([
      expect.objectContaining({ message: "token=***" }),
    ]);

    await runEffectPromise(driver.killApp(""));
  });

  it("intercepts requests via network.addIntercept for mockNetwork and blockNetwork", async () => {
    const mock = createMockBidiServer();
    servers.push(mock);

    const driver = await runEffectPromise(createBidiBrowserDriver({ wsEndpoint: mock.wsEndpoint }));

    await runEffectPromise(
      driver.mockNetwork?.("**/api/profile", { status: 200, json: { ok: true } }) ?? Effect.void,
    );
    await runEffectPromise(driver.blockNetwork?.("**/ads/**") ?? Effect.void);
    expect(mock.commands.filter((c) => c.method === "network.addIntercept")).toHaveLength(1);

    mock.emitEvent("network.beforeRequestSent", {
      isBlocked: true,
      request: {
        request: "req-1",
        url: "https://app.test/api/profile",
        method: "GET",
        headers: [],
      },
    });
    const provideCmd = await mock.waitForCommand(
      (c) => c.method === "network.provideResponse" && c.params["request"] === "req-1",
    );
    expect(provideCmd.params["statusCode"]).toBe(200);
    expect(provideCmd.params["body"]).toEqual({ type: "string", value: '{"ok":true}' });

    mock.emitEvent("network.beforeRequestSent", {
      isBlocked: true,
      request: {
        request: "req-2",
        url: "https://app.test/ads/banner.js",
        method: "GET",
        headers: [],
      },
    });
    const failCmd = await mock.waitForCommand(
      (c) => c.method === "network.failRequest" && c.params["request"] === "req-2",
    );
    expect(failCmd.params["request"]).toBe("req-2");

    await runEffectPromise(driver.clearNetworkMocks?.() ?? Effect.void);
    expect(mock.commands.some((c) => c.method === "network.removeIntercept")).toBe(true);

    await runEffectPromise(driver.killApp(""));
  });

  it("isolates flows with fresh userContexts", async () => {
    const mock = createMockBidiServer();
    servers.push(mock);

    const driver = await runEffectPromise(
      createBidiBrowserDriver({
        wsEndpoint: mock.wsEndpoint,
        contextIsolation: "fresh",
      }),
    );

    await runEffectPromise(driver.beginFlow?.("flow-1") ?? Effect.void);
    expect(mock.commands.filter((c) => c.method === "browser.createUserContext")).toHaveLength(1);
    expect(
      mock.commands.some(
        (c) => c.method === "browsingContext.create" && c.params["userContext"] === "uc-2",
      ),
    ).toBe(true);

    await runEffectPromise(driver.beginFlow?.("flow-2") ?? Effect.void);
    expect(mock.commands.filter((c) => c.method === "browser.createUserContext")).toHaveLength(2);
    expect(
      mock.commands.some(
        (c) => c.method === "browser.removeUserContext" && c.params["userContext"] === "uc-2",
      ),
    ).toBe(true);

    await runEffectPromise(driver.killApp(""));
  });

  it("isolates flows with hot-cache wipe and skips redundant blank navigation", async () => {
    const mock = createMockBidiServer();
    servers.push(mock);

    const driver = await runEffectPromise(
      createBidiBrowserDriver({
        wsEndpoint: mock.wsEndpoint,
        baseUrl: "https://app.test",
        contextIsolation: "hot-cache",
      }),
    );

    // Already at about:blank -> skips extra blank navigation
    await runEffectPromise(driver.beginFlow?.("flow-blank") ?? Effect.void);
    expect(
      mock.commands.some(
        (c) => c.method === "browsingContext.navigate" && c.params["url"] === "about:blank",
      ),
    ).toBe(false);

    // Open app and extra tab, then run hot-cache reset
    await runEffectPromise(driver.launchApp("/dashboard"));
    await runEffectPromise(driver.newTab?.("https://app.test/extra") ?? Effect.succeed(""));
    await runEffectPromise(driver.beginFlow?.("flow-2") ?? Effect.void);

    expect(
      mock.commands.some(
        (c) => c.method === "browsingContext.close" && c.params["context"] === "ctx-2",
      ),
    ).toBe(true);
    expect(mock.commands.some((c) => c.method === "storage.deleteCookies")).toBe(true);
    expect(
      mock.commands.some(
        (c) =>
          c.method === "script.evaluate" &&
          typeof c.params["expression"] === "string" &&
          c.params["expression"].includes("localStorage.clear()") &&
          c.params["expression"].includes("indexedDB.databases") &&
          c.params["expression"].includes("caches.keys") &&
          c.params["expression"].includes("serviceWorker.getRegistrations"),
      ),
    ).toBe(true);
    expect(
      mock.commands.some(
        (c) => c.method === "browsingContext.navigate" && c.params["url"] === "about:blank",
      ),
    ).toBe(true);

    await runEffectPromise(driver.killApp(""));
  });

  it("supports hydrated isolation reset hook and skips redundant launchApp reload", async () => {
    const mock = createMockBidiServer();
    servers.push(mock);
    mock.setEvaluateHandler((expr) => {
      if (expr.includes("window.__spanaReset")) {
        return {
          type: "object",
          value: [
            ["ranHook", { type: "boolean", value: true }],
            ["origin", { type: "string", value: "https://app.test" }],
          ],
        };
      }
      return { type: "boolean", value: true };
    });

    const driver = await runEffectPromise(
      createBidiBrowserDriver({
        wsEndpoint: mock.wsEndpoint,
        baseUrl: "https://app.test",
        contextIsolation: "hydrated",
        hydratedResetScript: "window.__spanaReset()",
      }),
    );

    await runEffectPromise(driver.launchApp("/"));
    const navCountAfterFirstLaunch = mock.commands.filter(
      (c) => c.method === "browsingContext.navigate",
    ).length;
    expect(navCountAfterFirstLaunch).toBe(1);

    await runEffectPromise(driver.beginFlow?.("flow-2") ?? Effect.void);
    expect(
      mock.commands.some(
        (c) => c.method === "browsingContext.navigate" && c.params["url"] === "about:blank",
      ),
    ).toBe(false);
    expect(
      mock.commands.some(
        (c) =>
          c.method === "script.evaluate" &&
          typeof c.params["expression"] === "string" &&
          c.params["expression"].includes("window.__spanaReset()"),
      ),
    ).toBe(true);

    // Same origin after truthy reset hook -> skips redundant reload!
    await runEffectPromise(driver.launchApp("/"));
    const navCountAfterSecondLaunch = mock.commands.filter(
      (c) => c.method === "browsingContext.navigate",
    ).length;
    expect(navCountAfterSecondLaunch).toBe(1);

    await runEffectPromise(driver.killApp(""));
  });

  it("routes engine: 'bidi' explicitly in resolveWebEngine and throws cleanly for missing explicit Firefox path", () => {
    expect(resolveWebEngine({ execution: { web: { engine: "bidi", browser: "firefox" } } })).toBe(
      "bidi",
    );
    expect(() => resolveFirefoxExecutable("/nonexistent/spana-firefox-binary")).toThrow(
      /not found/,
    );
  });
});

describe("Bidi browser launch configuration", () => {
  it("rejects an invalid evaluate timeout before attempting a Firefox launch", async () => {
    expect(
      await rejectionOf(
        runEffectPromise(
          createBidiBrowserDriver({
            executablePath: "/definitely/missing/firefox",
            evaluateTimeout: Number.NaN,
            launchTimeout: 1,
          }),
        ),
      ),
    ).toContain("evaluateTimeout");
  });
});
