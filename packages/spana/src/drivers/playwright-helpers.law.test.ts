import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserContext,
  Page,
  Request,
  Response as PlaywrightResponse,
} from "playwright-core";
import { SPANA_RUNTIME_MISSING_SENTINEL } from "../channels/dom-channel.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { BrowserResponseInfo, UploadFileInput } from "./raw-driver.js";
import type { PlaywrightConfig } from "./playwright-launch.js";
import {
  applyContextInitScripts,
  buildFinishedHarEntry,
  buildNavigationOptions,
  buildViewportMetricsOverride,
  hasSelectorModifiers,
  hasViewportMobileOptions,
  invokePwDom,
  matchesPlaywrightUrl,
  matchPlaywrightResponse,
  normalizePlaywrightFiles,
  resolveNavTargetUrl,
  routeMatchersEqual,
} from "./playwright-helpers.js";

function pageAt(url: string): Page {
  return uncheckedCast<Page>({ url: () => url });
}

describe("playwright helper selector boundaries", () => {
  test("descendant filters count as selector modifiers", () => {
    expect(hasSelectorModifiers({ testID: "drop", has: { css: "input" } })).toBe(true);
    expect(hasSelectorModifiers({ testID: "drop", hasNot: { css: "input" } })).toBe(true);
    expect(hasSelectorModifiers({ testID: "drop" })).toBe(false);
  });
});

describe("normalizePlaywrightFiles", () => {
  test("keeps plain string inputs and string arrays exactly", () => {
    expect(normalizePlaywrightFiles("missing.txt")).toBe("missing.txt");
    expect(normalizePlaywrightFiles([])).toEqual([]);
    expect(normalizePlaywrightFiles(["missing-a.txt", "missing-b.txt"])).toEqual([
      "missing-a.txt",
      "missing-b.txt",
    ]);
  });

  test("converts mixed malformed arrays to complete payload objects", () => {
    const root = mkdtempSync(join(tmpdir(), "spana-pw-files-"));
    try {
      const file = join(root, "alpha.txt");
      writeFileSync(file, "alpha");
      const mixed = uncheckedCast<UploadFileInput>([
        file,
        { name: "inline.txt", mimeType: "text/plain", buffer: Buffer.from("inline") },
      ]);
      expect(normalizePlaywrightFiles(mixed)).toEqual([
        { name: "alpha.txt", mimeType: "application/octet-stream", buffer: Buffer.from("alpha") },
        { name: "inline.txt", mimeType: "text/plain", buffer: Buffer.from("inline") },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("generated payload bytes round-trip exactly", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 64 }),
        fc.string(),
        fc.string(),
        (bytes, name, mimeType) => {
          expect(normalizePlaywrightFiles({ name, mimeType, buffer: bytes })).toEqual([
            { name, mimeType, buffer: Buffer.from(bytes) },
          ]);
        },
      ),
    );
  });

  test("copies payload bytes so later caller mutation cannot rewrite the upload", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const result = normalizePlaywrightFiles({
      name: "bytes.bin",
      mimeType: "application/octet-stream",
      buffer: bytes,
    });
    bytes[0] = 99;
    expect(result).toEqual([
      {
        name: "bytes.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.from([1, 2, 3]),
      },
    ]);
  });
});

describe("viewport helper contracts", () => {
  test("detects explicit mobile options even when they are false or zero", () => {
    expect(hasViewportMobileOptions({ width: 100, height: 100 })).toBe(false);
    expect(hasViewportMobileOptions({ width: 100, height: 100, deviceScaleFactor: 0 })).toBe(true);
    expect(hasViewportMobileOptions({ width: 100, height: 100, mobile: false })).toBe(true);
    expect(hasViewportMobileOptions({ width: 100, height: 100, isMobile: false })).toBe(true);
    expect(hasViewportMobileOptions({ width: 100, height: 100, hasTouch: false })).toBe(true);
  });

  test("viewport values take exact precedence over config aliases", () => {
    expect(
      buildViewportMetricsOverride(
        { width: 390, height: 844, deviceScaleFactor: 0, mobile: true, isMobile: false },
        { deviceScaleFactor: 3, mobile: true, isMobile: true },
      ),
    ).toEqual({ width: 390, height: 844, deviceScaleFactor: 0, mobile: false });
    expect(buildViewportMetricsOverride({ width: 1, height: 2 }, {})).toEqual({
      width: 1,
      height: 2,
      deviceScaleFactor: 1,
      mobile: false,
    });
  });
});

describe("navigation helper contracts", () => {
  test("preserves absolute and special targets exactly", () => {
    for (const target of [
      "https://example.test/x",
      "http://example.test/x",
      "about:blank",
      "data:text/html,x",
      "file:///tmp/x",
    ]) {
      expect(resolveNavTargetUrl(target, "https://base.test", pageAt("about:blank"))).toBe(target);
    }
  });

  test("resolves relative targets against base URL or current page origin", () => {
    expect(resolveNavTargetUrl("/root", "https://base.test/app/", pageAt("about:blank"))).toBe(
      "https://base.test/root",
    );
    expect(resolveNavTargetUrl("child", "https://base.test/app/", pageAt("about:blank"))).toBe(
      "https://base.test/app/child",
    );
    expect(resolveNavTargetUrl("//cdn.test/x", undefined, pageAt("https://current.test/a"))).toBe(
      "https://cdn.test/x",
    );
    expect(resolveNavTargetUrl("child", undefined, pageAt("https://current.test/a"))).toBe(
      "https://current.test/child",
    );
    expect(resolveNavTargetUrl("child", undefined, pageAt("about:blank"))).toBe("child");
  });

  test("preserves zero timeout and omits empty navigation options", () => {
    expect(buildNavigationOptions("commit", 0)).toEqual({ waitUntil: "commit", timeout: 0 });
    expect(buildNavigationOptions(undefined, undefined)).toBeUndefined();
  });
});

describe("request and response matcher contracts", () => {
  test("compares regex route matchers by source and flags rather than identity", () => {
    expect(routeMatchersEqual(/x/i, /x/i)).toBe(true);
    expect(routeMatchersEqual(/x/i, /x/gi)).toBe(false);
    expect(routeMatchersEqual(/x/, /y/)).toBe(false);
    expect(routeMatchersEqual("same", "same")).toBe(true);
  });

  test("isolates sticky regex state across URL checks", () => {
    const matcher = /^https:\/\/example\.test\/api$/y;
    expect(matchesPlaywrightUrl(matcher, "https://example.test/api")).toBe(true);
    expect(matchesPlaywrightUrl(matcher, "https://example.test/api")).toBe(true);
    expect(matchesPlaywrightUrl(/api/, "https://example.test/api")).toBe(true);
    expect(matchesPlaywrightUrl("api", "https://example.test/api")).toBe(true);
    expect(matchesPlaywrightUrl("missing", "https://example.test/api")).toBe(false);
  });

  test("matches response info exactly and preserves body and json readers", async () => {
    const response = uncheckedCast<PlaywrightResponse>({
      url: () => "https://example.test/api",
      status: () => 201,
      statusText: () => "Created",
      headers: () => ({ "content-type": "application/json" }),
      request: () => ({ method: () => "POST" }),
      text: async () => '{"ok":true}',
    });
    let seen: BrowserResponseInfo | undefined;
    const matched = matchPlaywrightResponse(response, (info) => {
      seen = info;
      return info.status === 201;
    });
    if (!matched || !seen || !matched.body || !matched.json) {
      throw new Error("expected function matcher to match with body readers");
    }
    expect(matched).toBe(seen);
    expect(matched).toMatchObject({
      url: "https://example.test/api",
      status: 201,
      statusText: "Created",
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(await matched.body()).toBe('{"ok":true}');
    expect(await matched.json()).toEqual({ ok: true });
    expect(matchPlaywrightResponse(response, "missing")).toBeNull();
  });
});

describe("DOM invocation fallback contracts", () => {
  test("returns an existing runtime result without reinjecting", async () => {
    const scripts: string[] = [];
    const result = await invokePwDom(
      {
        evaluate: async (script) => {
          scripts.push(script);
          return { ok: true };
        },
      },
      "query",
      [],
    );
    expect(result).toEqual({ ok: true });
    expect(scripts.length).toBe(1);
  });

  test("injects the runtime once when the sentinel says it is missing", async () => {
    const scripts: string[] = [];
    const result = await invokePwDom(
      {
        evaluate: async (script) => {
          scripts.push(script);
          if (scripts.length === 1) return SPANA_RUNTIME_MISSING_SENTINEL;
          if (scripts.length === 2) return null;
          return ["matched"];
        },
      },
      "query",
      [],
    );
    expect(result).toEqual(["matched"]);
    expect(scripts.length).toBe(3);
    expect(scripts[0]).toBe(scripts[2]);
  });
});

describe("HAR entry contracts", () => {
  test("builds exact finished entries including query, post data, timings and server IP", () => {
    const request = uncheckedCast<Request>({
      method: () => "POST",
      url: () => "https://example.test/api?a=1&a=2&empty=",
      postData: () => "payload",
      resourceType: () => "fetch",
      timing: () => ({
        startTime: 1_700_000_000_000,
        domainLookupStart: 1,
        domainLookupEnd: 4,
        connectStart: 4,
        secureConnectionStart: 5,
        connectEnd: 10,
        requestStart: 11,
        responseStart: 30,
        responseEnd: 42,
      }),
    });
    const response = uncheckedCast<PlaywrightResponse>({
      status: () => 201,
      statusText: () => "Created",
      headers: () => ({ "content-type": "application/json", location: "/next" }),
    });

    expect(
      buildFinishedHarEntry(request, response, {
        pageref: "page-1",
        requestHeaders: { "content-type": "text/plain", "x-test": "yes" },
        responseHeaders: { "content-type": "application/json" },
        sizes: {
          requestBodySize: 7,
          requestHeadersSize: 100,
          responseBodySize: 20,
          responseHeadersSize: 200,
        },
        httpVersion: "http/2",
        serverIp: "127.0.0.1",
      }),
    ).toEqual({
      pageref: "page-1",
      startedDateTime: "2023-11-14T22:13:20.000Z",
      time: 42,
      request: {
        method: "POST",
        url: "https://example.test/api?a=1&a=2&empty=",
        httpVersion: "http/2",
        headers: [
          { name: "content-type", value: "text/plain" },
          { name: "x-test", value: "yes" },
        ],
        queryString: [
          { name: "a", value: "1" },
          { name: "a", value: "2" },
          { name: "empty", value: "" },
        ],
        headersSize: 100,
        bodySize: 7,
        postData: { mimeType: "text/plain", text: "payload" },
      },
      response: {
        status: 201,
        statusText: "Created",
        httpVersion: "http/2",
        headers: [{ name: "content-type", value: "application/json" }],
        redirectURL: "/next",
        headersSize: 200,
        bodySize: 20,
        content: { size: 20, mimeType: "application/json" },
      },
      cache: {},
      timings: { blocked: 0, dns: 3, connect: 6, ssl: 5, send: 0, wait: 19, receive: 12 },
      serverIPAddress: "127.0.0.1",
      _resourceType: "fetch",
    });
  });
});

describe("init script contracts", () => {
  test("injects runtime first and optional scripts in configuration order", async () => {
    const scripts: string[] = [];
    const context = uncheckedCast<BrowserContext>({
      addInitScript: async (script: string) => {
        scripts.push(script);
      },
    });
    await applyContextInitScripts(
      context,
      uncheckedCast<PlaywrightConfig>({
        instantAnimations: true,
        profiling: true,
        readyExpression: "window.ready === true",
      }),
    );
    expect(scripts.length).toBe(4);
    expect(scripts[1]).toContain("__spana_instant_anim");
    expect(scripts[2]).toContain("performance");
    expect(scripts[3]).toContain("window.ready === true");
  });
});
