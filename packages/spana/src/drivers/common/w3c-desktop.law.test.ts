import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { isRecord } from "../../core/type-guards.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import {
  W3CDesktopClient,
  extractErrorMessage,
  extractSessionId,
  extractValue,
  type DesktopFetchFn,
} from "./w3c-desktop.js";

interface FetchCall {
  url: string;
  init?: RequestInit | undefined;
}
function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status });
}
function harness(responses: Response[] = []) {
  const calls: FetchCall[] = [];
  const fetchFn: DesktopFetchFn = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(responses.shift() ?? jsonResponse({ value: null }));
  };
  const client = new W3CDesktopClient({
    baseUrl: "http://driver///",
    capabilities: { app: "x" },
    fetchFn,
  });
  return { client, calls };
}
function body(call: FetchCall | undefined) {
  const raw = call?.init?.body;
  if (typeof raw !== "string") throw new Error("expected a string request body");
  return JSON.parse(raw);
}
function actionSteps(call: FetchCall | undefined) {
  return uncheckedCast<{ actions: Array<{ actions: unknown[] }> }>(body(call)).actions[0]?.actions;
}

describe("W3C payload extraction laws", () => {
  test("extractSessionId accepts nonempty direct or nested ids only", () => {
    expect(extractSessionId({ sessionId: "direct", value: { sessionId: "nested" } })).toBe(
      "direct",
    );
    expect(extractSessionId({ value: { sessionId: "nested" } })).toBe("nested");
    for (const input of [
      undefined,
      null,
      "session",
      {},
      { sessionId: "" },
      { value: { sessionId: "" } },
      { value: "nested" },
    ]) {
      expect(extractSessionId(input)).toBeUndefined();
    }
  });

  test("extractValue follows exact record and own value-key semantics", () => {
    fc.assert(
      fc.property(fc.anything(), (payload) => {
        const expected = isRecord(payload) && "value" in payload ? payload["value"] : payload;
        expect(extractValue(payload)).toBe(expected);
      }),
    );
  });

  test("extractErrorMessage prefers message, then error, then fallback exactly", () => {
    expect(extractErrorMessage({ value: { message: "bad", error: "code" } }, "fallback")).toBe(
      "bad",
    );
    expect(extractErrorMessage({ value: { error: "code" } }, "fallback")).toBe("code");
    expect(extractErrorMessage({ message: "outer" }, "fallback")).toBe("outer");
    expect(extractErrorMessage({ value: { message: "" } }, "fallback")).toBe("");
    expect(extractErrorMessage("raw", "fallback")).toBe("fallback");
    expect(extractErrorMessage({ value: {} }, "fallback")).toBe("fallback");
    const arrayWithError = Object.assign([], { error: "array code" });
    expect(extractErrorMessage({ value: arrayWithError }, "fallback")).toBe("fallback");
  });
});

describe("W3C desktop client laws", () => {
  test("session creation strips slashes, posts exact capabilities, encodes ids, and caches", async () => {
    const { client, calls } = harness([
      jsonResponse({ value: { sessionId: "a/b" } }),
      jsonResponse({ value: 42 }),
      jsonResponse({ value: "second" }),
    ]);
    expect(await client.executeScript("return 1", [1])).toBe(42);
    expect(await client.executeScript("return 2")).toBe("second");
    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe("http://driver/session");
    expect(calls[0]?.init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(body(calls[0])).toEqual({ capabilities: { alwaysMatch: { app: "x" } } });
    expect(calls[1]?.url).toBe("http://driver/session/a%2Fb/execute/sync");
    expect(calls[1]?.init?.method).toBe("POST");
    expect(body(calls[1])).toEqual({ script: "return 1", args: [1] });
    expect(body(calls[2])).toEqual({ script: "return 2", args: [] });
  });

  test("concurrent session creation shares one in-flight POST", async () => {
    const calls: FetchCall[] = [];
    let finishCreate: ((response: Response) => void) | undefined;
    const fetchFn: DesktopFetchFn = (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/session")) {
        return new Promise<Response>((resolve) => {
          finishCreate = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ value: null }));
    };
    const client = new W3CDesktopClient({ baseUrl: "http://driver", capabilities: {}, fetchFn });
    const first = client.ensureSession();
    const second = client.ensureSession();
    await Promise.resolve();
    expect(calls.filter((call) => call.url === "http://driver/session")).toHaveLength(1);
    if (!finishCreate) throw new Error("session creation did not start");
    finishCreate(jsonResponse({ value: { sessionId: "shared" } }));
    expect(await first).toBe("shared");
    expect(await second).toBe("shared");
  });

  test("deleting during session creation invalidates and cleans up without leaking", async () => {
    const calls: FetchCall[] = [];
    let finishCreate: ((response: Response) => void) | undefined;
    let creates = 0;
    const fetchFn: DesktopFetchFn = (url, init) => {
      calls.push({ url, init });
      if (url === "http://driver/session" && init?.method === "POST") {
        creates++;
        if (creates === 1) {
          return new Promise<Response>((resolve) => {
            finishCreate = resolve;
          });
        }
        return Promise.resolve(jsonResponse({ value: { sessionId: "live" } }));
      }
      return Promise.resolve(jsonResponse({ value: null }));
    };
    const client = new W3CDesktopClient({ baseUrl: "http://driver", capabilities: {}, fetchFn });
    const created = rejectionOf(client.ensureSession());
    const joined = rejectionOf(client.ensureSession());
    await Promise.resolve();
    await client.deleteSession();
    if (!finishCreate) throw new Error("session creation did not start");
    finishCreate(jsonResponse({ value: { sessionId: "stale" } }));
    expect(await joined).toBe("W3C session creation was invalidated");
    expect(await created).toBe("W3C session creation was invalidated");
    expect(await client.ensureSession()).toBe("live");
    expect(calls.map((call) => `${call.init?.method} ${call.url}`)).toEqual([
      "POST http://driver/session",
      "DELETE http://driver/session/stale",
      "POST http://driver/session",
    ]);
  });

  test("missing session ids and transport or protocol errors have exact messages", async () => {
    const missing = harness([jsonResponse({ value: {} })]);
    expect(await rejectionOf(missing.client.getSource())).toBe(
      "W3C session creation returned no sessionId",
    );

    const http = harness([
      new Response(JSON.stringify({ value: { message: "bad" } }), { status: 500 }),
    ]);
    expect(await rejectionOf(http.client.getSource())).toBe("W3C POST /session failed (500): bad");

    const raw = harness([new Response("raw failure", { status: 503 })]);
    expect(await rejectionOf(raw.client.getSource())).toBe(
      "W3C POST /session failed (503): raw failure",
    );

    const protocol = harness([
      jsonResponse({ value: { sessionId: "s" } }),
      jsonResponse({ value: { error: "stale element reference" } }),
    ]);
    expect(await rejectionOf(protocol.client.getSource())).toBe(
      "W3C error: stale element reference",
    );
  });

  test("a stale creation failure does not clear its replacement session", async () => {
    const calls: FetchCall[] = [];
    let creates = 0;
    let rejectFirst: ((error: Error) => void) | undefined;
    let resolveSecond: ((response: Response) => void) | undefined;
    const fetchFn: DesktopFetchFn = (url, init) => {
      calls.push({ url, init });
      if (url === "http://driver/session" && init?.method === "POST") {
        creates++;
        if (creates === 1) {
          return new Promise<Response>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        if (creates === 2) {
          return new Promise<Response>((resolve) => {
            resolveSecond = resolve;
          });
        }
      }
      return Promise.resolve(jsonResponse({ value: null }));
    };
    const client = new W3CDesktopClient({ baseUrl: "http://driver", capabilities: {}, fetchFn });
    const first = client.ensureSession();
    await Promise.resolve();
    await client.deleteSession();
    const second = client.ensureSession();
    await Promise.resolve();
    expect(creates).toBe(2);
    if (!rejectFirst || !resolveSecond) throw new Error("session creations did not start");
    rejectFirst(new Error("first failed"));
    expect(await rejectionOf(first)).toBe("first failed");
    const third = client.ensureSession();
    await Promise.resolve();
    expect(creates).toBe(2);
    resolveSecond(jsonResponse({ value: { sessionId: "replacement" } }));
    expect(await second).toBe("replacement");
    expect(await third).toBe("replacement");
  });

  test("failed session creation can be retried", async () => {
    const { client, calls } = harness([
      jsonResponse({ value: {} }),
      jsonResponse({ value: { sessionId: "retry" } }),
    ]);
    expect(await rejectionOf(client.ensureSession())).toBe(
      "W3C session creation returned no sessionId",
    );
    expect(await client.ensureSession()).toBe("retry");
    expect(calls.filter((call) => call.url === "http://driver/session")).toHaveLength(2);
  });

  test("protocol errors prefer diagnostic messages over W3C error codes", async () => {
    const detailed = harness([
      jsonResponse({ value: { sessionId: "s" } }),
      jsonResponse({ value: { error: "stale element reference", message: "element detached" } }),
    ]);
    expect(await rejectionOf(detailed.client.getSource())).toBe("W3C error: element detached");
  });

  test("getSource returns strings and serializes object values", async () => {
    const { client, calls } = harness([
      jsonResponse({ value: { sessionId: "s" } }),
      jsonResponse({ value: "<xml />" }),
      jsonResponse({ value: { nested: [1, true] } }),
    ]);
    expect(await client.getSource()).toBe("<xml />");
    expect(await client.getSource()).toBe('{"nested":[1,true]}');
    expect(calls[1]?.url).toBe("http://driver/session/s/source");
    expect(calls[1]?.init?.method).toBe("GET");
  });

  test("screenshots decode base64 and reject empty payloads", async () => {
    const encoded = Buffer.from([0, 255, 128]).toString("base64");
    const { client, calls } = harness([
      jsonResponse({ value: { sessionId: "s" } }),
      jsonResponse({ value: encoded }),
    ]);
    expect(Array.from(await client.takeScreenshot())).toEqual([0, 255, 128]);
    expect(calls[1]?.url).toBe("http://driver/session/s/screenshot");
    expect(calls[1]?.init?.method).toBe("GET");
    const empty = harness([
      jsonResponse({ value: { sessionId: "s" } }),
      jsonResponse({ value: "" }),
    ]);
    expect(await rejectionOf(empty.client.takeScreenshot())).toBe(
      "W3C screenshot returned empty payload",
    );
    const nonString = harness([
      jsonResponse({ value: { sessionId: "s" } }),
      jsonResponse({ value: 1 }),
    ]);
    expect(await rejectionOf(nonString.client.takeScreenshot())).toBe(
      "W3C screenshot returned empty payload",
    );
  });

  test("pointer actions use exact W3C action ordering, rounding, and duration clamping", async () => {
    const { client, calls } = harness([jsonResponse({ value: { sessionId: "s" } })]);
    await client.tap(1.4, 2.5);
    await client.doubleTap(5, 6);
    await client.longPress(1, 2, -1.6);
    await client.swipe(0.5, 1.5, 2.5, 3.5, 9.5);
    for (const call of calls.slice(1)) {
      expect(call.url).toBe("http://driver/session/s/actions");
      expect(call.init?.method).toBe("POST");
    }
    expect(body(calls[1])).toMatchObject({
      actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" } }],
    });
    expect(actionSteps(calls[1])).toEqual([
      { type: "pointerMove", duration: 0, x: 1, y: 3 },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 10 },
      { type: "pointerUp", button: 0 },
    ]);
    expect(actionSteps(calls[2])).toEqual([
      { type: "pointerMove", duration: 0, x: 5, y: 6 },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 10 },
      { type: "pointerUp", button: 0 },
    ]);
    expect(actionSteps(calls[3])).toEqual(actionSteps(calls[2]));
    for (const call of [calls[4], calls[5]]) {
      expect(body(call)).toMatchObject({
        actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" } }],
      });
    }
    expect(actionSteps(calls[4])).toEqual([
      { type: "pointerMove", duration: 0, x: 1, y: 2 },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 0 },
      { type: "pointerUp", button: 0 },
    ]);
    expect(actionSteps(calls[5])).toEqual([
      { type: "pointerMove", duration: 0, x: 1, y: 2 },
      { type: "pointerDown", button: 0 },
      { type: "pointerMove", duration: 10, x: 3, y: 4 },
      { type: "pointerUp", button: 0 },
    ]);
  });

  test("non-finite pointer coordinates and durations fail before any transport call", async () => {
    const { client, calls } = harness();
    const message = "W3C action coordinates and durations must be finite";
    expect(await rejectionOf(client.tap(Number.NaN, 0))).toBe(message);
    expect(await rejectionOf(client.tap(0, Number.POSITIVE_INFINITY))).toBe(message);
    expect(await rejectionOf(client.longPress(0, 0, Number.NEGATIVE_INFINITY))).toBe(message);
    expect(await rejectionOf(client.swipe(0, 0, Number.NaN, 0, 1))).toBe(message);
    expect(await rejectionOf(client.swipe(0, 0, 1, 1, Number.POSITIVE_INFINITY))).toBe(message);
    expect(calls).toEqual([]);
  });

  test("keyboard actions split graphemes into exact down/up pairs", async () => {
    const { client, calls } = harness([jsonResponse({ value: { sessionId: "s" } })]);
    await client.sendKeys("a👨‍👩‍👧‍👦b");
    expect(body(calls[1])).toMatchObject({ actions: [{ type: "key", id: "keyboard" }] });
    expect(actionSteps(calls[1])).toEqual([
      { type: "keyDown", value: "a" },
      { type: "keyUp", value: "a" },
      { type: "keyDown", value: "👨‍👩‍👧‍👦" },
      { type: "keyUp", value: "👨‍👩‍👧‍👦" },
      { type: "keyDown", value: "b" },
      { type: "keyUp", value: "b" },
    ]);
    await client.pressKey("x");
    expect(actionSteps(calls[2])).toEqual([
      { type: "keyDown", value: "x" },
      { type: "keyUp", value: "x" },
    ]);
    expect(calls[1]?.url).toBe("http://driver/session/s/actions");
    expect(calls[1]?.init?.method).toBe("POST");
  });

  test("malformed successful payloads are raw values and empty successful bodies parse as empty objects", async () => {
    const malformed = harness([
      jsonResponse({ value: { sessionId: "s" } }),
      new Response("not json"),
    ]);
    expect(await malformed.client.getSource()).toBe("not json");
    const empty = harness([jsonResponse({ value: { sessionId: "s" } }), new Response("")]);
    expect(await empty.client.executeScript("return nothing")).toEqual({});
  });

  test("deleteSession is idempotent, clears the cached id, and uses an encoded DELETE", async () => {
    const { client, calls } = harness([
      jsonResponse({ value: { sessionId: "a/b" } }),
      jsonResponse({ value: null }),
      jsonResponse({ value: { sessionId: "next" } }),
      jsonResponse({ value: 7 }),
    ]);
    await client.ensureSession();
    await client.deleteSession();
    await client.deleteSession();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe("http://driver/session/a%2Fb");
    expect(calls[1]?.init?.method).toBe("DELETE");
    expect(calls[1]?.init && "body" in calls[1].init).toBe(false);
    expect(await client.executeScript("x")).toBe(7);
    expect(calls[2]?.url).toBe("http://driver/session");
    expect(calls[3]?.url).toBe("http://driver/session/next/execute/sync");
  });
});
