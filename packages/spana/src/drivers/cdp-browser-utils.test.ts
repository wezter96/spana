import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  buildAcceptLanguage,
  buildCorsPreflightHeaders,
  buildEmulationMediaFeatures,
  buildFulfillRequestHeaders,
  cdpErrorReason,
  isDirectNavigationUrl,
  isWarmResourceType,
  mapPermissionToCdpDescriptor,
  mapPermissionToCdpGrantNames,
  matchUrl,
  modifierBitForName,
  normalizeCdpHeaders,
  parseCdpKeyDescriptor,
  parseFetchResponseHeaders,
  parseHttpOrigin,
  parseJsonOrNull,
  resolveAgainstBaseUrl,
  resolveInitialDriverConfig,
  resolveMouseInputArgs,
  stringMatcherToCdpUrlPattern,
} from "./cdp-browser-utils.js";

describe("CDP browser utility contracts", () => {
  test("maps route abort reasons and permissions exactly", () => {
    expect(cdpErrorReason()).toBe("Failed");
    expect(cdpErrorReason("timedout")).toBe("TimedOut");
    expect(cdpErrorReason("blockedbyclient")).toBe("BlockedByClient");
    expect(cdpErrorReason("unknown")).toBe("Failed");

    expect(mapPermissionToCdpGrantNames("camera")).toEqual(["videoCapture"]);
    expect(mapPermissionToCdpGrantNames("clipboard-read")).toEqual(["clipboardReadWrite"]);
    expect(mapPermissionToCdpGrantNames("local-network-access")).toEqual([
      "localNetworkAccess",
      "localNetwork",
      "loopbackNetwork",
    ]);
    expect(mapPermissionToCdpGrantNames("custom-permission")).toEqual(["custom-permission"]);
    expect(mapPermissionToCdpDescriptor("midiSysex")).toEqual({ name: "midi", sysex: true });
    expect(mapPermissionToCdpDescriptor("wakeLockScreen")).toEqual({ name: "screen-wake-lock" });
    expect(mapPermissionToCdpDescriptor("custom")).toEqual({ name: "custom" });
  });

  test("matches URL globs without regex metacharacter leakage", () => {
    expect(matchUrl("**/api/*", "https://app.test/v1/api/users")).toBe(true);
    // String matchers are intentionally unanchored: the trailing segment need not be the end.
    expect(matchUrl("**/api/*", "https://app.test/v1/api/users/extra")).toBe(true);
    expect(matchUrl("https://x.test/a+b?c", "https://x.test/a+b?c")).toBe(true);
    expect(matchUrl("https://x.test/a+b?c", "https://x.test/aab?c")).toBe(false);
    expect(matchUrl("plain-text", "https://x.test/plain-text/1")).toBe(true);

    fc.assert(
      fc.property(fc.string(), (literal) => {
        if (literal.includes("*")) return;
        expect(matchUrl(literal, `prefix${literal}suffix`)).toBe(true);
      }),
    );
  });

  test("matches regular expressions deterministically even when global", () => {
    const global = /api/g;
    expect(matchUrl(global, "https://x.test/api/1")).toBe(true);
    expect(matchUrl(global, "https://x.test/api/1")).toBe(true);
    expect(global.lastIndex).toBe(0);

    const frozenGlobal = Object.freeze(/api/g);
    expect(matchUrl(frozenGlobal, "https://x.test/api/1")).toBe(true);
    expect(matchUrl(frozenGlobal, "https://x.test/api/1")).toBe(true);
    expect(matchUrl(Object.freeze(/api/), "https://x.test/api/1")).toBe(true);
  });

  test("converts string matchers into minimal CDP URL patterns", () => {
    expect(stringMatcherToCdpUrlPattern("**/api/**")).toBe("*/api/*");
    expect(stringMatcherToCdpUrlPattern("https://x.test/items?x=1")).toBe(
      "https://x.test/items\\?x=1*",
    );
    expect(stringMatcherToCdpUrlPattern("api/users")).toBe("*api/users*");
  });

  test("parses keyboard modifiers, editing commands, shifted punctuation, and special keys", () => {
    expect(parseCdpKeyDescriptor("a")).toEqual({
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      modifiers: 0,
      text: "a",
    });
    expect(parseCdpKeyDescriptor("Shift+a")).toEqual({
      key: "A",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      modifiers: 8,
      text: "A",
    });
    expect(parseCdpKeyDescriptor("Shift+1")).toEqual({
      key: "!",
      code: "Digit1",
      windowsVirtualKeyCode: 49,
      modifiers: 8,
      text: "!",
    });
    expect(parseCdpKeyDescriptor("Control+a")).toEqual({
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      modifiers: 2,
      commands: ["selectAll"],
    });
    expect(parseCdpKeyDescriptor("Control++")).toEqual({
      key: "+",
      code: "Equal",
      windowsVirtualKeyCode: 187,
      modifiers: 2,
    });
    expect(parseCdpKeyDescriptor("Enter")).toMatchObject({
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      text: "\r",
    });
    expect(parseCdpKeyDescriptor("Shift+Comma")).toMatchObject({
      key: "<",
      code: "Comma",
      windowsVirtualKeyCode: 188,
      modifiers: 8,
      text: "<",
    });
    expect(parseCdpKeyDescriptor("UnboundKey")).toEqual({
      key: "UnboundKey",
      code: "UnboundKey",
      windowsVirtualKeyCode: 0,
      modifiers: 0,
    });
    expect(modifierBitForName("shift")).toBe(8);
    expect(modifierBitForName("unknown")).toBe(0);
  });

  test("normalizes malformed headers and joins repeated headers with correct separators", () => {
    expect(
      normalizeCdpHeaders({
        "X-Number": 3,
        "X-Bool": false,
        "X-Null": null,
        "X-Object": { nested: true },
      }),
    ).toEqual({
      "x-number": "3",
      "x-bool": "false",
      "x-null": "",
      "x-object": '{"nested":true}',
    });
    expect(normalizeCdpHeaders([["x", "y"]])).toEqual({});
    expect(
      parseFetchResponseHeaders([
        { name: "Set-Cookie", value: "a=1" },
        { name: "set-cookie", value: "b=2" },
        { name: "X-One", value: "1" },
        { name: "x-one", value: "2" },
        { name: "incomplete" },
      ]),
    ).toEqual({ "set-cookie": "a=1\nb=2", "x-one": "1, 2" });
  });

  test("parses origins and JSON defensively", () => {
    expect(parseHttpOrigin("https://user:pass@example.test:8443/a")).toBe(
      "https://example.test:8443",
    );
    expect(parseHttpOrigin("http://example.test/a")).toBe("http://example.test");
    expect(parseHttpOrigin("file:///tmp/a")).toBeUndefined();
    expect(parseHttpOrigin("not a url")).toBeUndefined();
    expect(parseHttpOrigin(3)).toBeUndefined();
    expect(parseJsonOrNull('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonOrNull("[1,2]")).toEqual([1, 2]);
    expect(parseJsonOrNull("invalid")).toBeNull();
    expect(parseJsonOrNull(null)).toBeNull();
  });

  test("builds exact emulation, language, CORS, and fulfill headers", () => {
    expect(buildAcceptLanguage("sv-SE")).toBe("sv-SE,sv;q=0.9");
    expect(buildAcceptLanguage("sv")).toBe("sv");
    expect(buildAcceptLanguage(undefined)).toBeUndefined();
    expect(
      buildEmulationMediaFeatures({ colorScheme: "dark", reducedMotion: "no-preference" }),
    ).toEqual([
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "" },
    ]);
    expect(
      buildCorsPreflightHeaders({
        origin: "https://app.test",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "x-token",
      }),
    ).toEqual([
      { name: "Access-Control-Allow-Origin", value: "https://app.test" },
      {
        name: "Access-Control-Allow-Methods",
        value: "PATCH, GET, POST, PUT, PATCH, DELETE, OPTIONS",
      },
      { name: "Access-Control-Allow-Headers", value: "x-token" },
      { name: "Access-Control-Allow-Credentials", value: "true" },
    ]);
    expect(
      buildCorsPreflightHeaders({ origin: "null", "access-control-request-method": "GET" }),
    ).toEqual([
      { name: "Access-Control-Allow-Origin", value: "*" },
      {
        name: "Access-Control-Allow-Methods",
        value: "GET, GET, POST, PUT, PATCH, DELETE, OPTIONS",
      },
      { name: "Access-Control-Allow-Headers", value: "*" },
    ]);
    expect(buildFulfillRequestHeaders({ json: { ok: true } })).toEqual([
      { name: "content-type", value: "application/json" },
    ]);
    expect(
      buildFulfillRequestHeaders({ contentType: "text/plain", headers: { "X-Test": "yes" } }),
    ).toEqual([
      { name: "X-Test", value: "yes" },
      { name: "content-type", value: "text/plain" },
    ]);
  });

  test("resolves mouse input fallbacks and treats non-finite coordinates as absent", () => {
    expect(resolveMouseInputArgs(10, 20, undefined, 1, 2)).toEqual({
      targetX: 10,
      targetY: 20,
      button: "left",
      mask: 1,
      hasExplicitCoords: true,
    });
    expect(resolveMouseInputArgs({ button: "right" }, undefined, undefined, 1, 2)).toEqual({
      targetX: 1,
      targetY: 2,
      button: "right",
      mask: 2,
      hasExplicitCoords: false,
    });
    expect(resolveMouseInputArgs(Number.NaN, Number.POSITIVE_INFINITY, undefined, 1, 2)).toEqual({
      targetX: 1,
      targetY: 2,
      button: "left",
      mask: 1,
      hasExplicitCoords: false,
    });
  });

  test("classifies direct navigation URLs and resolves relative URLs exactly", () => {
    expect(isDirectNavigationUrl("about:blank")).toBe(true);
    expect(isDirectNavigationUrl("https://x.test/a")).toBe(true);
    expect(isDirectNavigationUrl("data:text/html,x")).toBe(true);
    expect(isDirectNavigationUrl("/relative")).toBe(false);
    expect(resolveAgainstBaseUrl("/a?x=1", "https://x.test/base/")).toBe("https://x.test/a?x=1");
    expect(resolveAgainstBaseUrl("next", "https://x.test/base/")).toBe("https://x.test/base/next");
  });

  test("resolves exact initial CDP driver defaults and endpoint modes", () => {
    expect(resolveInitialDriverConfig({ cdpUrl: "http://127.0.0.1:9222/" })).toMatchObject({
      useContexts: false,
      effectiveFreshContextPerFlow: false,
      httpEndpoint: "http://127.0.0.1:9222",
      initialWsUrl: undefined,
      evaluateTimeoutMs: 10_000,
      navigationTimeoutMs: 30_000,
      initialWidth: 1280,
      initialHeight: 720,
      initialDeviceScaleFactor: 1,
      initialMobile: false,
      initialHasTouch: false,
      label: "cdp",
      contextIsolation: "hot-cache",
      useInjectedRuntime: true,
    });
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
        viewport: { width: 390, height: 844, mobile: true, deviceScaleFactor: 3 },
        navigationTimeout: 123,
      }),
    ).toMatchObject({
      useContexts: true,
      httpEndpoint: "http://127.0.0.1:9222",
      initialWsUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
      navigationTimeoutMs: 123,
      initialWidth: 390,
      initialHeight: 844,
      initialDeviceScaleFactor: 3,
      initialMobile: true,
      initialHasTouch: true,
    });
    expect(isWarmResourceType("Script")).toBe(true);
    expect(isWarmResourceType("XHR")).toBe(false);
  });
});
