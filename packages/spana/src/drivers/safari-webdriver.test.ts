import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import { asOptString, isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runEffectPromise } from "../effect/runtime.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { resolveWebEngine, speculativelyPrelaunchWebBrowser } from "../runtime/web-prelaunch.js";
import { validateConfig } from "../schemas/config.js";
import type { DesktopFetchFn } from "./common/w3c-desktop.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { createSafariWebDriver, type SafariWebDriverService } from "./safari-webdriver.js";

// Valid 1x1 transparent PNG
const SAMPLE_PNG_BYTES = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45,
  180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
const SAMPLE_PNG_BASE64 = SAMPLE_PNG_BYTES.toString("base64");

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

interface MockServerState {
  url: string;
  sessionCounter: number;
  activeSessions: Set<string>;
  handles: string[];
  currentHandle: string;
  cookies: Array<Record<string, unknown>>;
  rect: { x: number; y: number; width: number; height: number };
  alertText: string | null;
  requests: RecordedRequest[];
  sessionError: { status: number; error: string; message: string } | null;
  hydratedHookResult: boolean;
  onSyncScript?: (script: string, args: unknown[]) => unknown;
  onAsyncScript?: (script: string) => unknown;
}

function createMockWebDriverServer() {
  const state: MockServerState = {
    url: "about:blank",
    sessionCounter: 0,
    activeSessions: new Set(),
    handles: ["tab-1"],
    currentHandle: "tab-1",
    cookies: [],
    rect: { x: 0, y: 0, width: 1280, height: 720 },
    alertText: null,
    requests: [],
    sessionError: null,
    hydratedHookResult: true,
  };

  let tabCounter = 1;

  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });

  const handleSessionRoute = (
    method: string,
    sid: string,
    subpath: string,
    body: Record<string, unknown> | undefined,
  ): Response => {
    if (!state.activeSessions.has(sid)) {
      return json(
        { value: { error: "invalid session id", message: `Unknown session ${sid}` } },
        404,
      );
    }

    if (method === "DELETE" && subpath === "") {
      state.activeSessions.delete(sid);
      return json({ value: null });
    }
    if (method === "POST" && subpath === "/timeouts") {
      return json({ value: null });
    }
    if (method === "POST" && subpath === "/url") {
      state.url = asOptString(body?.["url"]) ?? "";
      return json({ value: null });
    }
    if (method === "GET" && subpath === "/url") {
      return json({ value: state.url });
    }
    if (
      method === "POST" &&
      (subpath === "/back" || subpath === "/forward" || subpath === "/refresh")
    ) {
      return json({ value: null });
    }
    if (method === "POST" && subpath === "/execute/sync") {
      const script = asOptString(body?.["script"]) ?? "";
      const args = Array.isArray(body?.["args"]) ? body["args"] : [];
      if (state.onSyncScript) {
        return json({ value: state.onSyncScript(script, args) });
      }
      if (script.includes("findAcrossRoots") && script.includes("toMatch")) {
        return json({
          value: [
            {
              tag: "button",
              text: "Sign In",
              rect: { x: 10, y: 20, width: 100, height: 40 },
              scrollX: 0,
              scrollY: 0,
              devicePixelRatio: 2,
              viewportWidth: state.rect.width,
              viewportHeight: state.rect.height,
              visible: true,
              enabled: true,
              clickable: true,
            },
          ],
        });
      }
      if (script.includes("getBoundingClientRect") && script.includes("JSON.stringify")) {
        return json({
          value: JSON.stringify({
            tag: "body",
            bounds: { x: 0, y: 0, width: state.rect.width, height: state.rect.height },
            visible: true,
            enabled: true,
            clickable: false,
            children: [
              {
                tag: "button",
                id: "submit-btn",
                text: "Go",
                bounds: { x: 10, y: 20, width: 80, height: 32 },
                visible: true,
                enabled: true,
                clickable: true,
                children: [],
              },
            ],
          }),
        });
      }
      if (script.includes("scrollIntoView") && script.includes("toMatch")) {
        return json({
          value: {
            tag: "button",
            rect: { x: 5, y: 15, width: 90, height: 36 },
            scrollX: 0,
            scrollY: 0,
            devicePixelRatio: 1,
            viewportWidth: state.rect.width,
            viewportHeight: state.rect.height,
            visible: true,
            enabled: true,
            clickable: true,
          },
        });
      }
      if (script.includes("ariaSnapshotOf")) {
        return json({ value: { ok: true, yaml: '- button "Go"' } });
      }
      if (
        script.includes("localStorage.setItem") ||
        script.includes("el.click") ||
        script.includes("el.focus")
      ) {
        return json({ value: true });
      }
      return json({ value: { evaluated: true, script } });
    }
    if (method === "POST" && subpath === "/execute/async") {
      const script = asOptString(body?.["script"]) ?? "";
      if (state.onAsyncScript) {
        return json({ value: state.onAsyncScript(script) });
      }
      if (script.includes("ranHook")) {
        const parsedUrl = URL.parse(state.url);
        const origin =
          parsedUrl?.protocol === "http:" || parsedUrl?.protocol === "https:"
            ? parsedUrl.origin
            : null;
        return json({
          value: {
            __spanaAsyncOk: true,
            value: { ranHook: state.hydratedHookResult, origin },
          },
        });
      }
      if (script.includes("localStorage.clear")) {
        return json({ value: { __spanaAsyncOk: true, value: true } });
      }
      if (script.includes("DOM_WAIT_FOR") || script.includes("isHiddenNow")) {
        return json({ value: { __spanaAsyncOk: true, value: true } });
      }
      if (script.includes("writeValue")) {
        return json({ value: { __spanaAsyncOk: true, value: true } });
      }
      if (script.includes("armTapGuard") || script.includes("reqStableFrames")) {
        return json({
          value: {
            __spanaAsyncOk: true,
            value: [
              {
                tag: "input",
                rect: { x: 0, y: 0, width: 200, height: 36 },
                scrollX: 0,
                scrollY: 0,
                devicePixelRatio: 1,
                viewportWidth: state.rect.width,
                viewportHeight: state.rect.height,
                visible: true,
                enabled: true,
                clickable: true,
              },
            ],
          },
        });
      }
      return json({ value: { __spanaAsyncOk: true, value: "async-ok" } });
    }
    if (method === "POST" && subpath === "/actions") {
      return json({ value: null });
    }
    if (method === "GET" && subpath === "/screenshot") {
      return json({ value: SAMPLE_PNG_BASE64 });
    }
    if (method === "GET" && subpath === "/cookie") {
      return json({ value: state.cookies });
    }
    if (method === "POST" && subpath === "/cookie") {
      const cookie = body?.["cookie"];
      if (isRecord(cookie)) {
        state.cookies.push(cookie);
      }
      return json({ value: null });
    }
    if (method === "DELETE" && subpath === "/cookie") {
      state.cookies = [];
      return json({ value: null });
    }
    if (method === "GET" && subpath === "/window/rect") {
      return json({ value: state.rect });
    }
    if (method === "POST" && subpath === "/window/rect") {
      state.rect = {
        ...state.rect,
        width: Number(body?.["width"] ?? state.rect.width),
        height: Number(body?.["height"] ?? state.rect.height),
      };
      return json({ value: state.rect });
    }
    if (method === "GET" && subpath === "/window/handles") {
      return json({ value: [...state.handles] });
    }
    if (method === "POST" && subpath === "/window/new") {
      tabCounter += 1;
      const handle = `tab-${tabCounter}`;
      state.handles.push(handle);
      return json({ value: { handle, type: "tab" } });
    }
    if (method === "POST" && subpath === "/window") {
      const handle = asOptString(body?.["handle"]) ?? "";
      if (!state.handles.includes(handle)) {
        return json({ value: { error: "no such window", message: "missing window" } }, 404);
      }
      state.currentHandle = handle;
      return json({ value: null });
    }
    if (method === "DELETE" && subpath === "/window") {
      state.handles = state.handles.filter((h) => h !== state.currentHandle);
      state.currentHandle = state.handles[0] ?? "";
      return json({ value: [...state.handles] });
    }
    if (method === "GET" && subpath === "/alert/text") {
      if (state.alertText === null) {
        return json({ value: { error: "no such alert", message: "no open alert" } }, 404);
      }
      return json({ value: state.alertText });
    }
    if (method === "POST" && subpath === "/alert/text") {
      if (state.alertText === null) {
        return json({ value: { error: "no such alert", message: "no open alert" } }, 404);
      }
      state.alertText = asOptString(body?.["text"]) ?? "";
      return json({ value: null });
    }
    if (method === "POST" && (subpath === "/alert/accept" || subpath === "/alert/dismiss")) {
      if (state.alertText === null) {
        return json({ value: { error: "no such alert", message: "no open alert" } }, 404);
      }
      state.alertText = null;
      return json({ value: null });
    }
    return json({ value: { error: "unknown command", message: `${method} ${subpath}` } }, 404);
  };

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const text = await req.text();
      let body: Record<string, unknown> | undefined;
      if (text.length > 0) {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) body = parsed;
      }
      state.requests.push({ method: req.method, path, body });

      if (req.method === "GET" && path === "/status") {
        return json({ value: { ready: true, message: "ready" } });
      }
      if (req.method === "POST" && path === "/session") {
        if (state.sessionError) {
          return json(
            { value: { error: state.sessionError.error, message: state.sessionError.message } },
            state.sessionError.status,
          );
        }
        state.sessionCounter += 1;
        const sid = `safari-session-${state.sessionCounter}`;
        state.activeSessions.add(sid);
        return json({ value: { sessionId: sid, capabilities: { browserName: "safari" } } });
      }
      const match = /^\/session\/([^/]+)(.*)$/.exec(path);
      if (match) {
        const sid = decodeURIComponent(match[1] ?? "");
        const subpath = match[2] ?? "";
        return handleSessionRoute(req.method, sid, subpath, body);
      }
      return json({ value: { error: "unknown command", message: `${req.method} ${path}` } }, 404);
    },
  });

  return {
    serverUrl: `http://127.0.0.1:${server.port}`,
    state,
    stop: () => server.stop(true),
  };
}

function createFakeChildProcess(): { proc: ChildProcess; killedSignals: string[] } {
  const emitter = new EventEmitter();
  const stderr = new EventEmitter();
  const killedSignals: string[] = [];
  let exitCode: number | null = null;
  let killed = false;

  const proc = Object.assign(emitter, {
    stderr,
    stdout: new EventEmitter(),
    get exitCode() {
      return exitCode;
    },
    get killed() {
      return killed;
    },
    kill(signal = "SIGTERM") {
      killedSignals.push(signal);
      killed = true;
      exitCode = 0;
      emitter.emit("exit", 0, signal);
      return true;
    },
  });

  return { proc: uncheckedCast<ChildProcess>(proc), killedSignals };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Safari WebDriver standalone driver", () => {
  test("creates session with optional Safari capabilities and handles actionable Remote Automation error", async () => {
    const mock = createMockWebDriverServer();
    cleanups.push(() => mock.stop());

    const driver = await runEffectPromise(
      createSafariWebDriver({
        serverUrl: mock.serverUrl,
        automaticInspection: true,
        automaticProfiling: true,
        viewport: { width: 1440, height: 900 },
      }),
    );
    cleanups.push(() => driver.close());

    const createReq = mock.state.requests.find((r) => r.method === "POST" && r.path === "/session");
    expect(createReq?.body).toEqual({
      capabilities: {
        alwaysMatch: {
          browserName: "safari",
          "safari:automaticInspection": true,
          "safari:automaticProfiling": true,
        },
      },
    });
    expect(mock.state.rect.width).toBe(1440);
    expect(mock.state.rect.height).toBe(900);

    // Remote Automation disabled error includes actionable safaridriver --enable instructions.
    mock.state.sessionError = {
      status: 500,
      error: "session not created",
      message:
        "Could not create a session: You must enable the 'Allow Remote Automation' option in Safari's Develop menu.",
    };
    let caughtMessage = "";
    try {
      await runEffectPromise(createSafariWebDriver({ serverUrl: mock.serverUrl }));
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMessage).toContain("safaridriver --enable");
    expect(caughtMessage).toContain("Allow Remote Automation");
  });

  test("supports navigation, sync/async evaluate, dumpHierarchy, and domChannel operations", async () => {
    const mock = createMockWebDriverServer();
    cleanups.push(() => mock.stop());

    const driver: SafariWebDriverService = await runEffectPromise(
      createSafariWebDriver({
        serverUrl: mock.serverUrl,
        baseUrl: "http://127.0.0.1:3000",
      }),
    );
    cleanups.push(() => driver.close());

    await runEffectPromise(driver.launchApp("/home"));
    expect(await runEffectPromise(driver.getUrl!())).toBe("http://127.0.0.1:3000/home");

    await runEffectPromise(driver.openLink("/settings"));
    expect(await runEffectPromise(driver.getUrl!())).toBe("http://127.0.0.1:3000/settings");

    await runEffectPromise(driver.back);
    await runEffectPromise(driver.forward!());
    await runEffectPromise(driver.reload!());

    mock.state.onSyncScript = (script) => {
      if (script.includes("1 + 1")) return 2;
      if (script.includes("getBoundingClientRect") && script.includes("JSON.stringify")) {
        return JSON.stringify({
          tag: "body",
          bounds: { x: 0, y: 0, width: 1280, height: 720 },
          visible: true,
          enabled: true,
          clickable: false,
          children: [],
        });
      }
      if (script.includes("findAcrossRoots") && script.includes("toMatch")) {
        return [
          {
            tag: "button",
            text: "Sign In",
            rect: { x: 10, y: 20, width: 100, height: 40 },
            scrollX: 0,
            scrollY: 0,
            devicePixelRatio: 2,
            viewportWidth: 1280,
            viewportHeight: 720,
            visible: true,
            enabled: true,
            clickable: true,
          },
        ];
      }
      return true;
    };
    expect(await runEffectPromise(driver.evaluate<number>("1 + 1"))).toBe(2);

    const syncScripts: string[] = [];
    mock.state.onSyncScript = (script) => {
      syncScripts.push(script);
      return script.includes("document.title") ? "the-title" : undefined;
    };
    expect(await runEffectPromise(driver.evaluate<string>("document.title;"))).toBe("the-title");
    expect(syncScripts[0]).toBe("return (document.title);");
    delete mock.state.onSyncScript;

    mock.state.onAsyncScript = () => ({ __spanaAsyncOk: true, value: "resolved-value" });
    expect(await runEffectPromise(driver.evaluate<string>("async () => 'resolved-value'"))).toBe(
      "resolved-value",
    );

    const tree = parseWebHierarchy(await runEffectPromise(driver.dumpHierarchy));
    expect(tree.elementType).toBe("body");
    expect(tree.bounds.width).toBe(1280);

    const dom = driver.domChannel!;
    expect(dom.kind).toBe("safaridriver");
    expect(dom.isConnected()).toBe(true);
    const matches = await dom.query("Sign In");
    expect(matches[0]?.tag).toBe("button");
    expect(await dom.tapDom("Sign In")).toBe(true);
    expect(await dom.focusDom!("Sign In")).toBe(true);

    mock.state.onAsyncScript = (script) => {
      if (script.includes("writeValue")) return { __spanaAsyncOk: true, value: true };
      if (script.includes("isHiddenNow")) return { __spanaAsyncOk: true, value: true };
      if (script.includes("expectedCount") || script.includes("propertyName")) {
        return { __spanaAsyncOk: true, value: { matched: true, actual: "ok" } };
      }
      return {
        __spanaAsyncOk: true,
        value: [
          {
            tag: "input",
            rect: { x: 0, y: 0, width: 200, height: 36 },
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
      };
    };
    expect(await dom.fillDom!("Email", "alice@example.com")).toBe(true);
    const waited = await dom.waitForSelector!("Email", { timeoutMs: 250 });
    expect(waited.length).toBe(1);
    expect(await dom.waitForHidden!("Loading", { timeoutMs: 250 })).toBe(true);
    const matchRes = await dom.waitForMatch!("Status", {
      kind: "text",
      expected: "ok",
      timeoutMs: 250,
    });
    expect(matchRes.matched).toBe(true);
    await dom.setStorage!({ localStorage: { token: "abc" } });
    await dom.clearStorage!({ localStorage: true, sessionStorage: true });
    await dom.reload!();

    const asyncCalls = mock.state.requests.filter((r) => r.path.endsWith("/execute/async"));
    expect(asyncCalls.length).toBeGreaterThanOrEqual(4);
  });

  test("handles W3C /actions pointer and keyboard input, screenshots, cookies, viewport, tabs, and dialogs", async () => {
    const mock = createMockWebDriverServer();
    cleanups.push(() => mock.stop());

    const driver = await runEffectPromise(createSafariWebDriver({ serverUrl: mock.serverUrl }));
    cleanups.push(() => driver.close());

    await runEffectPromise(driver.tapAtCoordinate(100, 200));
    await runEffectPromise(driver.doubleTapAtCoordinate(120, 220));
    await runEffectPromise(driver.longPressAtCoordinate(80, 90, 500));
    await runEffectPromise(driver.swipe(10, 20, 300, 400, 250));
    await runEffectPromise(driver.hoverAtCoordinate!(50, 60));
    await runEffectPromise(driver.mouseWheel!(50, 60, 0, 120));
    await runEffectPromise(driver.inputText("Hi!"));
    await runEffectPromise(driver.pressKey("Enter"));
    await runEffectPromise(driver.pressKey("Meta+a"));

    const actionBodies = mock.state.requests
      .filter((r) => r.path.endsWith("/actions"))
      .map((r) => r.body);
    expect(actionBodies.length).toBe(9);
    // Enter key maps to W3C Unicode \uE007
    expect(JSON.stringify(actionBodies[7])).toContain("\uE007");
    // Meta+a holds Meta down, presses a, releases a, releases Meta
    expect(JSON.stringify(actionBodies[8])).toContain("\uE03D");

    const shot = await runEffectPromise(driver.takeScreenshot);
    expect(Buffer.from(shot).equals(SAMPLE_PNG_BYTES)).toBe(true);

    await runEffectPromise(
      driver.setCookies!([
        {
          name: "sid",
          value: "xyz",
          domain: "127.0.0.1",
          path: "/",
          expires: 1900000000,
          httpOnly: true,
        },
      ]),
    );
    const cookies = await runEffectPromise(driver.getCookies!());
    expect(cookies).toEqual([
      {
        name: "sid",
        value: "xyz",
        domain: "127.0.0.1",
        path: "/",
        expires: 1900000000,
        httpOnly: true,
      },
    ]);
    await runEffectPromise(driver.clearCookies!());
    expect(await runEffectPromise(driver.getCookies!())).toEqual([]);

    await runEffectPromise(driver.setViewport!({ width: 1024, height: 768 }));
    const info = await runEffectPromise(driver.getDeviceInfo);
    expect(info.screenWidth).toBe(1024);
    expect(info.screenHeight).toBe(768);
    expect(info.driverType).toBe("safaridriver");

    const newHandle = await runEffectPromise(driver.newTab!("http://127.0.0.1:3000/tab2"));
    expect(newHandle).toBe("tab-2");
    expect(await runEffectPromise(driver.getTabIds!())).toEqual(["tab-1", "tab-2"]);
    await runEffectPromise(driver.switchToTab!(0));
    await runEffectPromise(driver.switchToTab!(1));
    await runEffectPromise(driver.closeTab!());
    expect(await runEffectPromise(driver.getTabIds!())).toEqual(["tab-1"]);

    expect(await runEffectPromise(driver.getDialogText)).toBeNull();
    expect(await runEffectPromise(driver.acceptDialog())).toBe(false);
    expect(await runEffectPromise(driver.dismissDialog)).toBe(false);

    mock.state.alertText = "Enter name";
    expect(await runEffectPromise(driver.getDialogText)).toBe("Enter name");
    expect(await runEffectPromise(driver.acceptDialog("Anton"))).toBe(true);
    expect(mock.state.alertText).toBeNull();

    mock.state.alertText = "Confirm?";
    expect(await runEffectPromise(driver.dismissSystemAlert!())).toBe(true);
    expect(mock.state.alertText).toBeNull();
  });

  test("rejects malformed key chords and non-finite actions before transport", async () => {
    const mock = createMockWebDriverServer();
    cleanups.push(() => mock.stop());
    const driver = await runEffectPromise(createSafariWebDriver({ serverUrl: mock.serverUrl }));
    cleanups.push(() => driver.close());

    await runEffectPromise(driver.pressKey("Control++"));
    const chord = mock.state.requests.findLast((r) => r.path.endsWith("/actions"))?.body;
    expect(chord).toEqual({
      actions: [
        {
          type: "key",
          id: "keyboard",
          actions: [
            { type: "keyDown", value: "\uE009" },
            { type: "keyDown", value: "+" },
            { type: "keyUp", value: "+" },
            { type: "keyUp", value: "\uE009" },
          ],
        },
      ],
    });

    const before = mock.state.requests.length;
    for (const key of ["", "Control+", "+Control", "Control++a+"]) {
      expect(await rejectionOf(runEffectPromise(driver.pressKey(key)))).toContain(
        "empty key names",
      );
    }
    const finiteMessage = "coordinates and durations must be finite";
    expect(await rejectionOf(runEffectPromise(driver.tapAtCoordinate(Number.NaN, 0)))).toContain(
      finiteMessage,
    );
    expect(
      await rejectionOf(
        runEffectPromise(driver.longPressAtCoordinate(0, 0, Number.POSITIVE_INFINITY)),
      ),
    ).toContain(finiteMessage);
    expect(
      await rejectionOf(runEffectPromise(driver.swipe(0, 0, 1, 1, Number.NEGATIVE_INFINITY))),
    ).toContain(finiteMessage);
    expect(await rejectionOf(runEffectPromise(driver.mouseWheel!(0, 0, Number.NaN, 1)))).toContain(
      finiteMessage,
    );
    expect(mock.state.requests).toHaveLength(before);
  });

  test("isolation modes: fresh recreates session, hot-cache wipes state & navigates blank, hydrated runs reset hook and skips reload", async () => {
    const mock = createMockWebDriverServer();
    cleanups.push(() => mock.stop());

    // 1. fresh
    const freshDriver = await runEffectPromise(
      createSafariWebDriver({
        serverUrl: mock.serverUrl,
        contextIsolation: "fresh",
      }),
    );
    await runEffectPromise(freshDriver.beginFlow!("flow-1"));
    expect(mock.state.sessionCounter).toBe(2);
    expect(mock.state.activeSessions.has("safari-session-1")).toBe(false);
    expect(mock.state.activeSessions.has("safari-session-2")).toBe(true);
    await freshDriver.close();

    // 2. hot-cache (default)
    mock.state.requests.length = 0;
    const hotDriver = await runEffectPromise(
      createSafariWebDriver({
        serverUrl: mock.serverUrl,
        contextIsolation: "hot-cache",
      }),
    );
    await runEffectPromise(hotDriver.launchApp("http://127.0.0.1:3000/app"));
    await runEffectPromise(hotDriver.newTab!("http://127.0.0.1:3000/extra"));
    await runEffectPromise(hotDriver.setCookies!([{ name: "a", value: "1" }]));
    await runEffectPromise(hotDriver.beginFlow!("flow-2"));
    expect(mock.state.sessionCounter).toBe(3); // kept session alive
    expect(mock.state.handles).toEqual(["tab-1"]);
    expect(mock.state.cookies).toEqual([]);
    expect(mock.state.url).toBe("about:blank");
    await hotDriver.close();

    // 3. hydrated
    mock.state.requests.length = 0;
    mock.state.hydratedHookResult = true;
    const hydratedDriver = await runEffectPromise(
      createSafariWebDriver({
        serverUrl: mock.serverUrl,
        contextIsolation: "hydrated",
        hydratedResetScript: "window.__customReset()",
      }),
    );
    await runEffectPromise(hydratedDriver.launchApp("HTTP://127.0.0.1:3000/spa"));
    const urlCallsBefore = mock.state.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/url"),
    ).length;
    await runEffectPromise(hydratedDriver.beginFlow!("flow-3"));
    expect(mock.state.url).toBe("HTTP://127.0.0.1:3000/spa"); // stayed on booted SPA
    const resetReq = mock.state.requests.find(
      (r) =>
        r.path.endsWith("/execute/async") &&
        JSON.stringify(r.body).includes("window.__customReset()"),
    );
    expect(resetReq).toBeDefined();
    // Redundant launchApp reload is skipped because reset hook returned truthy
    await runEffectPromise(hydratedDriver.launchApp("HTTP://127.0.0.1:3000/spa"));
    const urlCallsAfter = mock.state.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/url"),
    ).length;
    expect(urlCallsAfter).toBe(urlCallsBefore);
    await hydratedDriver.close();
  });

  test("spawns safaridriver with -p <port> and idempotently stops child process and session on close()", async () => {
    const mock = createMockWebDriverServer();
    cleanups.push(() => mock.stop());
    const { proc, killedSignals } = createFakeChildProcess();
    let spawnedCmd = "";
    let spawnedArgs: string[] = [];

    const mockFetch: DesktopFetchFn = (url, init) => {
      const target = url.replace(/127\.0\.0\.1:\d+/, new URL(mock.serverUrl).host);
      return fetch(target, init);
    };

    const driver = await runEffectPromise(
      createSafariWebDriver({
        executablePath: "/usr/bin/safaridriver",
        fetchFn: mockFetch,
        spawnFn: (cmd, args) => {
          spawnedCmd = cmd;
          spawnedArgs = args;
          return proc;
        },
      }),
    );

    expect(spawnedCmd).toBe("/usr/bin/safaridriver");
    expect(spawnedArgs[0]).toBe("-p");
    expect(Number(spawnedArgs[1])).toBeGreaterThan(0);

    await driver.close();
    await driver.close(); // idempotent
    expect(killedSignals).toEqual(["SIGTERM"]);
    expect(mock.state.activeSessions.size).toBe(0);
  });

  test("routes Safari config cleanly to safaridriver without playwright-core", () => {
    const parsed = validateConfig({
      platforms: ["web"],
      execution: {
        web: {
          browser: "safari",
          engine: "safaridriver",
          contextIsolation: "hydrated",
        },
      },
      projects: [{ name: "safari-desktop", browser: "safari" }],
    });
    expect(parsed.execution?.web?.browser).toBe("safari");
    expect(parsed.execution?.web?.engine).toBe("safaridriver");
    expect(parsed.projects?.[0]?.browser).toBe("safari");

    expect(resolveWebEngine({ execution: { web: { browser: "safari" } } })).toBe("safaridriver");
    expect(resolveWebEngine({ execution: { web: { browser: "safari", engine: "auto" } } })).toBe(
      "safaridriver",
    );
    expect(resolveWebEngine({ execution: { web: { engine: "safaridriver" } } })).toBe(
      "safaridriver",
    );
    expect(speculativelyPrelaunchWebBrowser({ execution: { web: { browser: "safari" } } })).toBe(
      undefined,
    );
  });
});
