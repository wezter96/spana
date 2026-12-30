import { Predicate } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { WDAClient } from "./client.js";
import { buildWdaNativePredicate, createWDADriver } from "./driver.js";
import { pollWdaStatusReady } from "./installer.js";
import { runEffectPromise } from "../../effect/runtime.js";
import { systemUI } from "../../schemas/selector.js";
import { rejectionOf } from "../../testing/rejection-of.js";

interface QueuedResponse {
  status?: number;
  stall?: boolean;
  body: unknown;
}

interface RecordedRequest {
  method: string;
  path: string;
  body: string;
}

let server: Server;
let port: number;
let queue: QueuedResponse[] = [];
let calls: RecordedRequest[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      calls.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const next = queue.shift();
      if (!next) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { message: `Unexpected request: ${req.url}` } }));
        return;
      }
      res.writeHead(next.status ?? 200, { "Content-Type": "application/json" });
      if (next.stall) {
        res.write("{");
        return;
      }
      res.end(typeof next.body === "string" ? next.body : JSON.stringify(next.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
  port = addr.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  queue = [];
  calls = [];
});

async function captureError(action: () => Promise<unknown>): Promise<Error> {
  try {
    await action();
    throw new Error("Expected action to fail");
  } catch (error) {
    return Predicate.isError(error) ? error : new Error(String(error));
  }
}

describe("WDA startup", () => {
  test("requires readiness, even when the status endpoint already returns 200", async () => {
    queue.push(
      { status: 503, body: { value: { message: "booting" } } },
      { body: { value: { ready: false, state: "success" } } },
      { body: { value: { ready: true } } },
    );
    expect(await pollWdaStatusReady(port, Date.now() + 2000, 5)).toBe(true);
    expect(calls.map((entry) => entry.path)).toEqual(["/status", "/status", "/status"]);
  });

  test("stops probing immediately when xcodebuild has already failed", async () => {
    const runner = { exitCode: 65, signalCode: null };
    const message = await rejectionOf(pollWdaStatusReady(port, Date.now() + 300_000, 250, runner));
    expect(message).toContain("xcodebuild exited before WebDriverAgent became ready (65)");
    expect(calls).toHaveLength(0);
  });

  test("a stalled status body cannot outlive the startup deadline", async () => {
    queue.push({ body: null, stall: true });
    expect(await pollWdaStatusReady(port, Date.now() + 100, 5)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("a stalled session response aborts and leaves no attached session", async () => {
    queue.push({ body: null, stall: true });
    const client = new WDAClient("127.0.0.1", port, { requestTimeoutMs: 100 });
    const error = await captureError(() => client.createSession("dev.spana.test"));
    expect(error.name).toMatch(/TimeoutError|AbortError/);
    expect(client.hasSession()).toBe(false);
  });

  test("deletes a stale warm session and retries a transient XCTest startup error", async () => {
    queue.push(
      { status: 404, body: { value: { error: "invalid session id" } } },
      { body: { value: null } },
      { status: 500, body: { value: { message: "XCTest is starting" } } },
      { body: { value: { sessionId: "fresh" } } },
      { body: { value: null } },
    );
    const created: string[] = [];
    await runEffectPromise(
      createWDADriver("127.0.0.1", port, "dev.spana.test", undefined, 100, {
        warmSessionId: "stale",
        onSessionCreated: (id) => created.push(id),
      }),
    );
    expect(created).toEqual(["fresh"]);
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /session/stale/window/size",
      "DELETE /session/stale",
      "POST /session",
      "POST /session",
      "POST /session/fresh/appium/settings",
    ]);
  });

  test("failed configuration deletes the new session before it can be published", async () => {
    queue.push(
      { body: { value: { sessionId: "unconfigured" } } },
      { status: 500, body: { value: { message: "settings rejected" } } },
      { body: { value: null } },
    );
    const created: string[] = [];
    const error = await captureError(() =>
      runEffectPromise(
        createWDADriver("127.0.0.1", port, "dev.spana.test", undefined, 100, {
          onSessionCreated: (id) => created.push(id),
        }),
      ),
    );
    expect(error.message).toContain("settings rejected");
    expect(created).toEqual([]);
    expect(calls.at(-1)?.method).toBe("DELETE");
    expect(calls.at(-1)?.path).toBe("/session/unconfigured");
  });
});

describe("WDA client", () => {
  test("rejects non-finite gesture input before sending action requests", async () => {
    queue.push({ body: { sessionId: "session-finite", value: {} } });
    const client = new WDAClient("127.0.0.1", port);
    await client.createSession("com.example.app");
    calls = [];

    expect(await rejectionOf(client.tap(Number.NaN, 2))).toContain("finite");
    expect(await rejectionOf(client.doubleTap(1, Infinity))).toContain("finite");
    expect(await rejectionOf(client.longPress(1, 2, Number.NaN))).toContain("finite");
    expect(await rejectionOf(client.swipe(0, 0, Infinity, 2, 0.1))).toContain("finite");
    expect(await rejectionOf(client.pinch(100, 100, Number.NaN, 0.1))).toContain("finite");
    expect(await rejectionOf(client.zoom(100, 100, 0.5, Infinity))).toContain("finite");
    expect(
      await rejectionOf(
        client.multiTouch([{ id: 1, actions: [{ type: "move", x: Number.NaN, y: 20 }] }]),
      ),
    ).toContain("finite");
    expect(
      await rejectionOf(
        client.multiTouch([{ id: 1, actions: [{ type: "pause", duration: Infinity }] }]),
      ),
    ).toContain("finite");
    expect(calls).toEqual([]);
  });
  test("creates sessions, tracks session state, and decodes screenshots", async () => {
    queue.push(
      { body: { sessionId: "session-1", value: {} } },
      { body: { value: Buffer.from([1, 2, 3]).toString("base64") } },
      { body: { value: null } },
    );
    const client = new WDAClient("127.0.0.1", port);

    const sessionId = await client.createSession("com.example.app", "accept");
    const screenshot = await client.getScreenshot();
    await client.deleteSession();

    expect(sessionId).toBe("session-1");
    expect(client.hasSession()).toBe(false);
    expect(client.sessionID()).toBeNull();
    expect(Array.from(screenshot)).toEqual([1, 2, 3]);

    expect(calls[0]?.path).toBe("/session");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      capabilities: {
        alwaysMatch: {
          shouldWaitForQuiescence: false,
          waitForIdleTimeout: 0,
          shouldUseTestManagerForVisibilityDetection: false,
          bundleId: "com.example.app",
          defaultAlertAction: "accept",
        },
      },
    });
    expect(calls[1]?.path).toBe("/session/session-1/screenshot");
    expect(calls[2]?.path).toBe("/session/session-1");
    expect(calls[2]?.method).toBe("DELETE");
  });

  test("sendKeys preserves grapheme clusters for combined Unicode input", async () => {
    queue.push({ body: { sessionId: "session-3", value: {} } }, { body: { value: null } });
    const client = new WDAClient("127.0.0.1", port);

    await client.createSession("com.example.app");
    await client.sendKeys("Hi👨‍👩‍👧‍👦e\u0301");

    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      value: ["H", "i", "👨‍👩‍👧‍👦", "e\u0301"],
      frequency: 25,
    });
  });

  test("surfaces embedded WDA errors and non-OK request failures", async () => {
    queue.push(
      { body: { value: { sessionId: "session-2" } } },
      { body: { value: { error: "stale element", message: "bad source" } } },
      { status: 500, body: { value: { message: "tap exploded" } } },
    );
    const client = new WDAClient("127.0.0.1", port);

    await client.createSession("com.example.app");

    const embeddedError = await captureError(() => client.getSource());
    const requestError = await captureError(() => client.tap(10, 20));

    expect(embeddedError.message).toBe("WDA error: bad source");
    expect(requestError.message).toBe("WDA POST /session/session-2/actions → 500: tap exploded");
  });

  test("taps via W3C /actions by default and falls back to /wda/tap if unsupported", async () => {
    queue.push(
      { body: { sessionId: "session-4", value: {} } },
      { body: { value: null } },
      { status: 404, body: { value: { error: "unknown command", message: "not found" } } },
      { body: { value: null } },
      { body: { value: null } },
    );
    const client = new WDAClient("127.0.0.1", port);
    await client.createSession("com.example.app");

    await client.tap(12.4, 34.6);
    expect(calls[1]?.path).toBe("/session/session-4/actions");
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: 12, y: 35 },
            { type: "pointerDown", button: 0 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });

    // When /actions returns 404, fall back to /wda/tap and remember it for the session
    await client.tap(50, 60);
    await client.tap(70, 80);
    expect(calls[2]?.path).toBe("/session/session-4/actions");
    expect(calls[3]?.path).toBe("/session/session-4/wda/tap");
    expect(calls[4]?.path).toBe("/session/session-4/wda/tap");
  });

  test("honors explicit tapStrategy: wda", async () => {
    queue.push({ body: { sessionId: "session-5", value: {} } }, { body: { value: null } });
    const client = new WDAClient("127.0.0.1", port, { tapStrategy: "wda" });
    await client.createSession("com.example.app");

    await client.tap(10, 20);
    expect(calls[1]?.path).toBe("/session/session-5/wda/tap");
  });

  test("caches getWindowSize per session and invalidates on setOrientation or forceRefresh", async () => {
    queue.push(
      { body: { sessionId: "session-6", value: {} } },
      { body: { value: { width: 393, height: 852 } } },
      { body: { value: null } },
      { body: { value: { width: 852, height: 393 } } },
      { body: { value: { width: 852, height: 393 } } },
    );
    const client = new WDAClient("127.0.0.1", port);
    await client.createSession("com.example.app");

    const first = await client.getWindowSize();
    const second = await client.getWindowSize();
    expect(first).toEqual({ width: 393, height: 852 });
    expect(second).toEqual({ width: 393, height: 852 });
    // Only one GET /window/size call made so far
    expect(calls.filter((c) => c.path.endsWith("/window/size"))).toHaveLength(1);

    await client.setOrientation("LANDSCAPE");
    const landscape = await client.getWindowSize();
    expect(landscape).toEqual({ width: 852, height: 393 });
    expect(calls.filter((c) => c.path.endsWith("/window/size"))).toHaveLength(2);

    await client.getWindowSize(true);
    expect(calls.filter((c) => c.path.endsWith("/window/size"))).toHaveLength(3);
  });

  test("configures WDA screenshotQuality once per session when screenshotFormat is jpeg", async () => {
    queue.push(
      { body: { sessionId: "session-7", value: {} } },
      { body: { value: {} } },
      { body: { value: Buffer.from([0xff, 0xd8]).toString("base64") } },
      { body: { value: Buffer.from([0xff, 0xd8]).toString("base64") } },
    );
    const client = new WDAClient("127.0.0.1", port, { screenshotFormat: "jpeg" });
    await client.createSession("com.example.app");

    const shot1 = await client.getScreenshot();
    const shot2 = await client.getScreenshot();
    expect(Array.from(shot1)).toEqual([0xff, 0xd8]);
    expect(Array.from(shot2)).toEqual([0xff, 0xd8]);
    expect(calls[1]?.path).toBe("/session/session-7/appium/settings");
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({ settings: { screenshotQuality: 2 } });
    expect(calls.filter((c) => c.path.endsWith("/appium/settings"))).toHaveLength(1);
  });

  test("lossless visual checks switch WDA to PNG then resume JPEG diagnostics", async () => {
    const image = { body: { value: "AQID" } };
    const settings = { body: { value: {} } };
    queue.push(
      { body: { sessionId: "visual", value: {} } },
      settings,
      image,
      settings,
      image,
      image,
      settings,
      image,
    );
    const client = new WDAClient("127.0.0.1", port, { screenshotFormat: "jpeg" });
    await client.createSession("com.example.app");
    await client.getScreenshot();
    await Promise.all([
      client.getScreenshot(true),
      client.getScreenshot(true),
      client.getScreenshot(),
    ]);
    expect(
      calls.filter((c) => c.path.endsWith("/appium/settings")).map((c) => JSON.parse(c.body)),
    ).toEqual([2, 0, 2].map((screenshotQuality) => ({ settings: { screenshotQuality } })));
  });

  test("configureSessionSettings batches quiescence, animationCoolOff, inline attrs, and JPEG into one settings call", async () => {
    queue.push(
      { body: { sessionId: "session-8", value: {} } },
      { body: { value: {} } },
      { body: { value: [] } },
      { body: { value: Buffer.from([0xff, 0xd8]).toString("base64") } },
    );
    const client = new WDAClient("127.0.0.1", port, { screenshotFormat: "jpeg" });
    await client.createSession("com.example.app");

    await client.configureSessionSettings({ snapshotMaxDepth: 80, screenshotFormat: "jpeg" });
    await client.findElementsByPredicate("type == 'XCUIElementTypeButton'");
    await client.getScreenshot();

    // Only ONE /appium/settings call across configure + findElementsByPredicate + getScreenshot
    const settingsCalls = calls.filter((c) => c.path.endsWith("/appium/settings"));
    expect(settingsCalls).toHaveLength(1);
    expect(JSON.parse(settingsCalls[0]?.body ?? "{}")).toEqual({
      settings: {
        shouldWaitForQuiescence: false,
        waitForIdleTimeout: 0,
        animationCoolOffTimeout: 0,
        boundElementsByIndex: true,
        customSnapshotTimeout: 5,
        snapshotMaxDepth: 80,
        shouldUseCompactResponses: false,
        elementResponseAttributes: "type,label,rect,enabled,attribute/value",
        screenshotQuality: 2,
      },
    });
  });

  test("reports parse failures for non-JSON responses", async () => {
    queue.push({ body: "not-json" });
    const client = new WDAClient("127.0.0.1", port);

    const error = await captureError(() => client.getStatus());

    expect(error.message).toBe("WDA: failed to parse response: not-json");
  });

  test("fails fast when a session-scoped request is made before a session exists", async () => {
    const client = new WDAClient("127.0.0.1", port);

    const error = await captureError(() => client.getSource());

    expect(error.message).toBe("WDA: no active session");
  });
});

describe("buildWdaNativePredicate", () => {
  test("builds 1-RTT predicates for plain selectors and falls back on composite ones", () => {
    expect(buildWdaNativePredicate({ testID: "it's" })).toBe("name == 'it\\'s'");
    expect(buildWdaNativePredicate({ accessibilityLabel: "Email" })).toBe("label == 'Email'");
    expect(buildWdaNativePredicate("Go")).toBe("label CONTAINS 'Go' OR value CONTAINS 'Go'");
    expect(buildWdaNativePredicate({ text: "Go", exact: true })).toBe(
      "label == 'Go' OR value == 'Go'",
    );
    expect(buildWdaNativePredicate(systemUI({ accessibilityLabel: "OK" }))).toBe("label == 'OK'");
    expect(buildWdaNativePredicate({ text: /Go/ })).toBeNull();
    expect(buildWdaNativePredicate({ testID: "a", within: { testID: "b" } })).toBeNull();
  });
});
