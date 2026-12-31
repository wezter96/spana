import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { uncheckedCast } from "../core/unchecked-generic.js";
import {
  buildAcceptLanguage,
  buildCorsPreflightHeaders,
  buildEmulationMediaFeatures,
  buildFulfillRequestHeaders,
  cdpErrorReason,
  isDirectNavigationUrl,
  isWarmResourceType,
  mapPermissionToCdpDescriptor,
  mapPermissionToCdpGrantName,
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

  test("maps every route abort reason case-insensitively", () => {
    const cases = [
      ["failed", "Failed"],
      ["aborted", "Aborted"],
      ["timedout", "TimedOut"],
      ["accessdenied", "AccessDenied"],
      ["connectionclosed", "ConnectionClosed"],
      ["connectionreset", "ConnectionReset"],
      ["connectionrefused", "ConnectionRefused"],
      ["connectionaborted", "ConnectionAborted"],
      ["connectionfailed", "ConnectionFailed"],
      ["namenotresolved", "NameNotResolved"],
      ["internetdisconnected", "InternetDisconnected"],
      ["addressunreachable", "AddressUnreachable"],
      ["blockedbyclient", "BlockedByClient"],
      ["blockedbyresponse", "BlockedByResponse"],
    ] as const;
    for (const [input, expected] of cases) {
      expect(cdpErrorReason(input)).toBe(expected);
      expect(cdpErrorReason(input.toUpperCase())).toBe(expected);
    }
  });

  test("maps every known permission grant and descriptor exactly", () => {
    const grants = [
      ["camera", "videoCapture"],
      ["microphone", "audioCapture"],
      ["clipboard-read", "clipboardReadWrite"],
      ["clipboard-write", "clipboardSanitizedWrite"],
      ["midi-sysex", "midiSysex"],
      ["background-sync", "backgroundSync"],
      ["ambient-light-sensor", "sensors"],
      ["accelerometer", "sensors"],
      ["gyroscope", "sensors"],
      ["magnetometer", "sensors"],
      ["accessibility-events", "accessibilityEvents"],
      ["payment-handler", "paymentHandler"],
      ["storage-access", "storageAccess"],
      ["top-level-storage-access", "topLevelStorageAccess"],
      ["local-fonts", "localFonts"],
      ["screen-wake-lock", "wakeLockScreen"],
      ["idle-detection", "idleDetection"],
      ["window-management", "windowManagement"],
    ] as const;
    for (const [input, expected] of grants) {
      expect(mapPermissionToCdpGrantNames(input)).toEqual([expected]);
      expect(mapPermissionToCdpGrantName(input)).toBe(expected);
    }
    expect(mapPermissionToCdpDescriptor("midi-sysex")).toEqual({ name: "midi", sysex: true });
    expect(mapPermissionToCdpDescriptor("videoCapture")).toEqual({ name: "camera" });
    expect(mapPermissionToCdpDescriptor("audioCapture")).toEqual({ name: "microphone" });
    expect(mapPermissionToCdpDescriptor("clipboardReadWrite")).toEqual({ name: "clipboard-read" });
    expect(mapPermissionToCdpDescriptor("clipboardSanitizedWrite")).toEqual({
      name: "clipboard-write",
    });
    expect(mapPermissionToCdpDescriptor("backgroundSync")).toEqual({ name: "background-sync" });
    expect(mapPermissionToCdpDescriptor("accessibilityEvents")).toEqual({
      name: "accessibility-events",
    });
    expect(mapPermissionToCdpDescriptor("paymentHandler")).toEqual({ name: "payment-handler" });
    expect(mapPermissionToCdpDescriptor("storageAccess")).toEqual({ name: "storage-access" });
    expect(mapPermissionToCdpDescriptor("localFonts")).toEqual({ name: "local-fonts" });
    expect(mapPermissionToCdpDescriptor("idleDetection")).toEqual({ name: "idle-detection" });
    expect(mapPermissionToCdpDescriptor("windowManagement")).toEqual({ name: "window-management" });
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

  test("matches exact single-star, multi-star, and cache-boundary glob semantics", () => {
    expect(matchUrl("a*b", "xxa/ybxx")).toBe(false);
    expect(matchUrl("a*b", "xxazbxx")).toBe(true);
    expect(matchUrl("a**b", "xxa/x/ybxx")).toBe(true);
    expect(matchUrl("a***b", "xxa/x/ybxx")).toBe(true);
    expect(matchUrl("**.json", "https://x.test/a/b.json")).toBe(true);
    expect(matchUrl("a\b", "xxa\bxx")).toBe(true);
    expect(matchUrl("a\b", "xxaabxx")).toBe(false);

    for (let index = 0; index < 513; index++) {
      expect(matchUrl(`cache-${index}/*`, `https://x.test/cache-${index}/asset`)).toBe(true);
    }
    expect(matchUrl("cache-0/*", "https://x.test/cache-0/asset")).toBe(true);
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

  test("maps the complete special-key and punctuation keyboard contract", () => {
    const specials = [
      ["Backspace", "Backspace", 8],
      ["Tab", "Tab", 9],
      ["Escape", "Escape", 27],
      ["Delete", "Delete", 46],
      ["Insert", "Insert", 45],
      ["CapsLock", "CapsLock", 20],
      ["NumLock", "NumLock", 144],
      ["ScrollLock", "ScrollLock", 145],
      ["PrintScreen", "PrintScreen", 44],
      ["Pause", "Pause", 19],
      ["ArrowLeft", "ArrowLeft", 37],
      ["ArrowUp", "ArrowUp", 38],
      ["ArrowRight", "ArrowRight", 39],
      ["ArrowDown", "ArrowDown", 40],
      ["Home", "Home", 36],
      ["End", "End", 35],
      ["PageUp", "PageUp", 33],
      ["PageDown", "PageDown", 34],
      ["F1", "F1", 112],
      ["F2", "F2", 113],
      ["F3", "F3", 114],
      ["F4", "F4", 115],
      ["F5", "F5", 116],
      ["F6", "F6", 117],
      ["F7", "F7", 118],
      ["F8", "F8", 119],
      ["F9", "F9", 120],
      ["F10", "F10", 121],
      ["F11", "F11", 122],
      ["F12", "F12", 123],
      ["Control", "ControlLeft", 17],
      ["Shift", "ShiftLeft", 16],
      ["Alt", "AltLeft", 18],
      ["Meta", "MetaLeft", 91],
    ] as const;
    for (const [input, code, keyCode] of specials) {
      expect(parseCdpKeyDescriptor(input)).toMatchObject({
        key: input,
        code,
        windowsVirtualKeyCode: keyCode,
        modifiers: 0,
      });
    }
    expect(parseCdpKeyDescriptor("Space")).toMatchObject({
      key: " ",
      code: "Space",
      windowsVirtualKeyCode: 32,
      text: " ",
    });

    const punctuation = [
      ["!", "Digit1", 49],
      ["@", "Digit2", 50],
      ["#", "Digit3", 51],
      ["$", "Digit4", 52],
      ["%", "Digit5", 53],
      ["^", "Digit6", 54],
      ["&", "Digit7", 55],
      ["*", "Digit8", 56],
      ["(", "Digit9", 57],
      [")", "Digit0", 48],
      ["`", "Backquote", 192],
      ["~", "Backquote", 192],
      ["-", "Minus", 189],
      ["_", "Minus", 189],
      ["=", "Equal", 187],
      ["+", "Equal", 187],
      ["[", "BracketLeft", 219],
      ["{", "BracketLeft", 219],
      ["]", "BracketRight", 221],
      ["}", "BracketRight", 221],
      ["\\", "Backslash", 220],
      ["|", "Backslash", 220],
      [";", "Semicolon", 186],
      [":", "Semicolon", 186],
      ["'", "Quote", 222],
      ['"', "Quote", 222],
      [",", "Comma", 188],
      ["<", "Comma", 188],
      [".", "Period", 190],
      [">", "Period", 190],
      ["/", "Slash", 191],
      ["?", "Slash", 191],
    ] as const;
    for (const [input, code, keyCode] of punctuation) {
      expect(parseCdpKeyDescriptor(input)).toMatchObject({
        key: input,
        code,
        windowsVirtualKeyCode: keyCode,
        modifiers: 0,
        text: input,
      });
    }
    const shifted = [
      ["1", "!", "Digit1", 49],
      ["2", "@", "Digit2", 50],
      ["3", "#", "Digit3", 51],
      ["4", "$", "Digit4", 52],
      ["5", "%", "Digit5", 53],
      ["6", "^", "Digit6", 54],
      ["7", "&", "Digit7", 55],
      ["8", "*", "Digit8", 56],
      ["9", "(", "Digit9", 57],
      ["0", ")", "Digit0", 48],
      ["`", "~", "Backquote", 192],
      ["-", "_", "Minus", 189],
      ["=", "+", "Equal", 187],
      ["[", "{", "BracketLeft", 219],
      ["]", "}", "BracketRight", 221],
      ["\\", "|", "Backslash", 220],
      [";", ":", "Semicolon", 186],
      ["'", '"', "Quote", 222],
      [",", "<", "Comma", 188],
      [".", ">", "Period", 190],
      ["/", "?", "Slash", 191],
    ] as const;
    for (const [input, key, code, keyCode] of shifted) {
      expect(parseCdpKeyDescriptor(`Shift+${input}`)).toMatchObject({
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        modifiers: 8,
        text: key,
      });
    }
    for (const [name, bit] of [
      ["alt", 1],
      ["option", 1],
      ["control", 2],
      ["ctrl", 2],
      ["meta", 4],
      ["cmd", 4],
      ["command", 4],
      ["shift", 8],
    ] as const) {
      expect(modifierBitForName(name)).toBe(bit);
      expect(modifierBitForName(name.toUpperCase())).toBe(bit);
    }
    for (const [input, command] of [
      ["a", "selectAll"],
      ["c", "copy"],
      ["v", "paste"],
      ["x", "cut"],
      ["z", "undo"],
    ] as const) {
      expect(parseCdpKeyDescriptor(`Control+${input}`).commands).toEqual([command]);
    }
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

  test("resolves initial config precedence, context, websocket, and script boundaries exactly", () => {
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "wss://browser.test/devtools/browser/abc/",
        viewport: { width: 1, height: 2, mobile: false, isMobile: true, hasTouch: false },
        mobile: false,
        isMobile: true,
        hasTouch: false,
        deviceScaleFactor: 2,
        engineLabel: "lightpanda",
        evaluateTimeout: 11,
        navigationTimeout: 12,
        contextIsolation: "fresh",
        freshCacheWarm: true,
        readyExpression: "window.ready === true",
        useInjectedRuntime: false,
      }),
    ).toMatchObject({
      useContexts: true,
      effectiveFreshContextPerFlow: true,
      httpEndpoint: "https://browser.test",
      initialWsUrl: "wss://browser.test/devtools/browser/abc/",
      evaluateTimeoutMs: 11,
      navigationTimeoutMs: 12,
      initialWidth: 1,
      initialHeight: 2,
      initialDeviceScaleFactor: 2,
      initialMobile: true,
      initialHasTouch: false,
      label: "lightpanda",
      contextIsolation: "fresh",
      useInjectedRuntime: false,
    });
    const warm = resolveInitialDriverConfig({
      cdpUrl: "http://127.0.0.1:9222",
      useBrowserContexts: true,
      freshContextPerFlow: true,
      contextIsolation: "fresh",
      freshCacheWarm: true,
    });
    expect(warm.warmList).toBeDefined();
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "http://127.0.0.1:9222",
        useBrowserContexts: true,
        freshContextPerFlow: true,
        contextIsolation: "hot-cache",
        freshCacheWarm: true,
      }).warmList,
    ).toBeUndefined();
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "http://127.0.0.1:9222////",
        useBrowserContexts: true,
      }).httpEndpoint,
    ).toBe("http://127.0.0.1:9222");
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "http://127.0.0.1:9222",
        emulation: { userAgent: "custom" },
      }).hasExplicitUserAgent,
    ).toBe(true);
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "http://127.0.0.1:9222",
        sanitizeHeadlessUserAgent: false,
      }).hasExplicitUserAgent,
    ).toBe(true);
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "http://127.0.0.1:9222",
        createWebSocket: () => uncheckedCast(null),
      }).useInjectedRuntime,
    ).toBe(false);
    expect(
      resolveInitialDriverConfig({
        cdpUrl: "http://127.0.0.1:9222",
        readyExpression: "window.ready === true",
      }).readyInitScript,
    ).toContain("window.ready === true");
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
        useBrowserContexts: false,
      }).useContexts,
    ).toBe(false);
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
