import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { isDevServerReloadChannel, NetworkIdleTracker } from "./network-idle-tracker.js";

describe("NetworkIdleTracker", () => {
  test("ignores document loads but keeps ordinary requests busy until they end", () => {
    const tracker = new NetworkIdleTracker();
    tracker.start("document", "document", "https://app.test/");
    expect(tracker.busyForMs(0)).toBe(0);

    tracker.start("request", "fetch", "https://app.test/api");
    expect(tracker.busyForMs(0)).toBe(50);
    tracker.end("request");
    expect(tracker.busyForMs(0)).toBe(0);
  });

  test("keeps quiet streams busy by default but lets messaged streams go quiet", () => {
    const tracker = new NetworkIdleTracker();
    tracker.start("stream", "eventsource", "https://app.test/events");
    expect(tracker.busyForMs(0, "busy")).toBe(50);
    expect(tracker.busyForMs(0, "quiet-after-message")).toBe(50);

    tracker.message("stream");
    expect(tracker.busyForMs(0, "busy")).toBe(50);
    expect(tracker.busyForMs(0, "quiet-after-message")).toBe(0);

    const quiet = tracker.busyForMs(60_000, "quiet-after-message");
    expect(quiet).toBeGreaterThan(0);
    expect(quiet).toBeLessThanOrEqual(60_000);
  });

  test("does not treat hot-reload channels as application activity", () => {
    const tracker = new NetworkIdleTracker();
    tracker.start("vite", "websocket", "ws://localhost:5173/__vite_hmr");
    tracker.start("webpack", "websocket", "ws://localhost:3000/sockjs-node/websocket");
    expect(tracker.busyForMs(0)).toBe(0);

    tracker.start("app", "websocket", "wss://app.test/live");
    expect(tracker.busyForMs(0)).toBe(50);
  });

  test("only stream types may go quiet after messages", () => {
    const tracker = new NetworkIdleTracker();
    tracker.start("request", "fetch", "https://app.test/api");
    tracker.message("request");
    expect(tracker.busyForMs(0, "quiet-after-message")).toBe(50);
  });

  test("ending a stream clears its messaged state before key reuse", () => {
    const tracker = new NetworkIdleTracker();
    tracker.start("reused", "websocket", "wss://app.test/live");
    tracker.message("reused");
    tracker.end("reused");

    tracker.start("reused", "fetch", "https://app.test/api");
    tracker.message("reused");
    expect(tracker.busyForMs(0, "quiet-after-message")).toBe(50);
  });

  test("ending one key does not hide another in-flight request", () => {
    const tracker = new NetworkIdleTracker();
    tracker.start("one", "fetch", "https://app.test/one");
    tracker.start("two", "xhr", "https://app.test/two");
    tracker.end("one");
    expect(tracker.busyForMs(0)).toBe(50);
    tracker.end("two");
    expect(tracker.busyForMs(0)).toBe(0);
  });
});

describe("isDevServerReloadChannel", () => {
  test("matches common development-server reload endpoints exactly enough", () => {
    for (const url of [
      "ws://localhost:5173/__vite",
      "ws://localhost:5173/hmr",
      "http://localhost:8080/webpack-dev-server",
      "http://localhost:35729/livereload",
      "http://localhost:3000/esbuild",
      "http://localhost:3000/esbuild?token=1",
      "http://localhost:3000/_next/webpack-hmr",
      "ws://localhost:8080/sockjs-node/123/websocket",
    ]) {
      expect(isDevServerReloadChannel(url)).toBe(true);
    }
  });

  test("never classifies non-string values as reload channels", () => {
    fc.assert(
      fc.property(
        fc.anything().filter((value) => typeof value !== "string"),
        (value) => {
          expect(isDevServerReloadChannel(value)).toBe(false);
        },
      ),
    );
  });

  test("does not classify application streams or non-strings as reload channels", () => {
    for (const url of [
      "wss://app.test/live",
      "https://app.test/esbuild-output.js",
      "https://app.test/status",
      undefined,
      null,
      42,
    ]) {
      expect(isDevServerReloadChannel(url)).toBe(false);
    }
  });
});
