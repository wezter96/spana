import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { Page, Request } from "playwright-core";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import type { PlaywrightConfig } from "./playwright-launch.js";
import {
  buildHydratedResetScript,
  CLEAR_STORAGE_SCRIPT,
  buildMockResponse,
  currentPageUrl,
  extractHttpOrigin,
  isDisposable,
  isHttpOriginUrl,
  parseHydratedResetResult,
  resolvePlaywrightContextIsolation,
  timingDuration,
  toBytesPerSecond,
  toHarHeaders,
  toHarQueryString,
  totalHarTime,
} from "./playwright-scripts.js";

describe("mock response contracts", () => {
  test("rejects mutually exclusive mock response body forms", async () => {
    for (const response of [
      { body: "raw", bodyBase64: "Yg==" },
      { body: "raw", json: { ok: true } },
      { bodyBase64: "Yg==", json: { ok: true } },
      { body: "raw", bodyBase64: "Yg==", json: { ok: true } },
    ]) {
      expect(await rejectionOf(Promise.resolve().then(() => buildMockResponse(response)))).toBe(
        "mockNetwork() response cannot include multiple body forms.",
      );
    }
  });

  test("preserves json, status, and exact headers", () => {
    expect(
      buildMockResponse({
        status: 201,
        json: { ok: true },
        headers: { "X-Test": "yes" },
        contentType: "application/vnd.test+json",
      }),
    ).toEqual({
      status: 201,
      json: { ok: true },
      headers: { "X-Test": "yes", "content-type": "application/vnd.test+json" },
    });
  });

  test("does not override an existing case-insensitive content type", () => {
    expect(
      buildMockResponse({ contentType: "text/plain", headers: { "Content-Type": "x/y" } }),
    ).toEqual({
      status: 200,
      body: "",
      headers: { "Content-Type": "x/y" },
    });
  });

  test("adds content type when headers are empty", () => {
    expect(buildMockResponse({ contentType: "text/plain", headers: {} }).headers).toEqual({
      "content-type": "text/plain",
    });
  });

  test("decodes base64 bodies exactly", () => {
    expect(buildMockResponse({ bodyBase64: "AAH+" }).body).toEqual(Buffer.from([0, 1, 254]));
  });
});

describe("URL and reset parsing laws", () => {
  test("parses uppercase HTTP URL schemes with URL semantics", () => {
    expect(extractHttpOrigin("HTTPS://example.test/path")).toBe("https://example.test");
    expect(extractHttpOrigin("HTTP://example.test:8080/path")).toBe("http://example.test:8080");
  });

  test("rejects non-HTTP and malformed origins exactly", () => {
    for (const url of ["file:///tmp/x", "data:text/html,x", "ws://example.test", "http://"]) {
      expect(extractHttpOrigin(url)).toBeNull();
      expect(isHttpOriginUrl(url)).toBe(false);
    }
    expect(isHttpOriginUrl("https://example.test")).toBe(true);
  });

  test("parses only exact hydrated reset result shapes", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.string(), (ranHook, origin) => {
        expect(parseHydratedResetResult({ ranHook, origin })).toEqual({ ranHook, origin });
      }),
    );
    expect(parseHydratedResetResult({ ranHook: 1, origin: 2 })).toEqual({
      ranHook: false,
      origin: null,
    });
    expect(parseHydratedResetResult(null)).toEqual({ ranHook: false, origin: null });
  });

  test("builds distinct default and custom reset hooks", () => {
    expect(buildHydratedResetScript()).toContain("window.__spanaReset");
    expect(buildHydratedResetScript("window.customReset()")).toContain(
      "await (window.customReset())",
    );
    expect(buildHydratedResetScript("window.customReset()")).not.toContain("window.__spanaReset");
    expect(CLEAR_STORAGE_SCRIPT).toContain("localStorage.clear()");
    expect(CLEAR_STORAGE_SCRIPT).toContain("sessionStorage.clear()");
  });
});

describe("context isolation contracts", () => {
  test("resolves enabled, mode, and recording-forced fresh isolation exactly", () => {
    expect(resolvePlaywrightContextIsolation({})).toEqual({ enabled: false, mode: "hot-cache" });
    expect(resolvePlaywrightContextIsolation({ freshContextPerFlow: true })).toEqual({
      enabled: true,
      mode: "hot-cache",
    });
    expect(resolvePlaywrightContextIsolation({ contextIsolation: "hydrated" })).toEqual({
      enabled: true,
      mode: "hydrated",
    });
    expect(
      resolvePlaywrightContextIsolation(
        uncheckedCast<PlaywrightConfig>({ contextIsolation: "hydrated", recordVideo: true }),
      ),
    ).toEqual({ enabled: true, mode: "fresh" });
  });

  test("detects only callable dispose methods", () => {
    expect(isDisposable({ dispose: async () => {} })).toBe(true);
    expect(isDisposable({ dispose: true })).toBe(false);
    expect(isDisposable(null)).toBe(false);
  });
});

describe("HAR serialization laws", () => {
  test("serializes duplicate and empty query parameters exactly", () => {
    expect(toHarQueryString("https://example.test/?a=1&a=2&empty=")).toEqual([
      { name: "a", value: "1" },
      { name: "a", value: "2" },
      { name: "empty", value: "" },
    ]);
    expect(toHarQueryString("not a url")).toEqual([]);
    expect(toHarHeaders({ "x-a": "1" })).toEqual([{ name: "x-a", value: "1" }]);
  });

  test("computes monotonic timing durations and rejects inverted or missing ranges", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (a, b) => {
          const start = Math.min(a, b);
          const end = Math.max(a, b);
          expect(timingDuration(start, end)).toBe(Math.round(end - start));
        },
      ),
    );
    expect(timingDuration(-1, 10)).toBe(-1);
    expect(timingDuration(10, -1)).toBe(-1);
    expect(timingDuration(10, 9)).toBe(-1);
    expect(timingDuration(0, 0)).toBe(0);
  });

  test("uses the furthest completed HAR timing boundary", () => {
    const timing = uncheckedCast<ReturnType<Request["timing"]>>({
      requestStart: 3,
      responseStart: 8,
      responseEnd: 13,
    });
    expect(totalHarTime(timing)).toBe(13);
    expect(totalHarTime({ ...timing, responseEnd: -1 })).toBe(8);
    expect(totalHarTime({ ...timing, responseEnd: -1, responseStart: -1 })).toBe(3);
    expect(totalHarTime({ ...timing, responseEnd: -1, responseStart: -1, requestStart: -1 })).toBe(
      0,
    );
    expect(totalHarTime({ ...timing, responseEnd: 0, responseStart: 8 })).toBe(0);
    expect(totalHarTime({ ...timing, responseEnd: -1, responseStart: 0, requestStart: 3 })).toBe(0);
  });
});

describe("driver utility boundaries", () => {
  test("converts network throughput and preserves unlimited negative values", () => {
    expect(toBytesPerSecond(-1)).toBe(-1);
    expect(toBytesPerSecond(0)).toBe(0);
    expect(toBytesPerSecond(1)).toBe(128);
    expect(toBytesPerSecond(1.5)).toBe(192);
  });

  test("falls back to about:blank when a closed page cannot report its URL", () => {
    expect(currentPageUrl(uncheckedCast<Page>({ url: () => "https://example.test" }))).toBe(
      "https://example.test",
    );
    expect(
      currentPageUrl(
        uncheckedCast<Page>({
          url: () => {
            throw new Error("closed");
          },
        }),
      ),
    ).toBe("about:blank");
  });
});
