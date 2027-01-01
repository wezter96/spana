import { describe, expect, test } from "bun:test";
import {
  buildAcceptLanguage,
  buildEmulationMediaFeatures,
  buildFulfillRequestHeaders,
  cdpErrorReason,
  isDirectNavigationUrl,
  isWarmResourceType,
  mapPermissionToCdpDescriptor,
  mapPermissionToCdpGrantName,
  mapPermissionToCdpGrantNames,
  matchUrl,
  normalizeMediaFeatureValue,
  parseJsonOrNull,
  resolveActiveMouseButton,
  resolveAgainstBaseUrl,
  stringMatcherToCdpUrlPattern,
} from "./cdp-browser-utils.js";

describe("cdpErrorReason boundary shapes", () => {
  test("canonical names pass through", () => {
    expect(cdpErrorReason("Failed")).toBe("Failed");
    expect(cdpErrorReason("Aborted")).toBe("Aborted");
    expect(cdpErrorReason("TimedOut")).toBe("TimedOut");
  });

  test("mixed-case inputs match case-insensitively", () => {
    expect(cdpErrorReason("aborted")).toBe("Aborted");
    expect(cdpErrorReason("TIMEDOUT")).toBe("TimedOut");
  });

  test("unknown and missing codes degrade to Failed", () => {
    expect(cdpErrorReason("something-else")).toBe("Failed");
    expect(cdpErrorReason("")).toBe("Failed");
    expect(cdpErrorReason(undefined)).toBe("Failed");
  });
});

describe("permission mapping contracts", () => {
  test("known permissions map to CDP grant names", () => {
    expect(mapPermissionToCdpGrantName("camera")).toBe("videoCapture");
    expect(mapPermissionToCdpGrantName("microphone")).toBe("audioCapture");
    expect(mapPermissionToCdpGrantName("clipboard-read")).toBe("clipboardReadWrite");
    expect(mapPermissionToCdpGrantName("accelerometer")).toBe("sensors");
  });

  test("unknown permissions pass through unchanged", () => {
    expect(mapPermissionToCdpGrantName("geolocation")).toBe("geolocation");
    expect(mapPermissionToCdpGrantNames("geolocation")).toEqual(["geolocation"]);
  });

  test("local network access expands to the full triple", () => {
    for (const name of ["local-network-access", "localNetworkAccess"]) {
      expect(mapPermissionToCdpGrantNames(name)).toEqual([
        "localNetworkAccess",
        "localNetwork",
        "loopbackNetwork",
      ]);
    }
  });

  test("descriptors use W3C kebab-case names", () => {
    expect(mapPermissionToCdpDescriptor("videoCapture")).toEqual({ name: "camera" });
    expect(mapPermissionToCdpDescriptor("audioCapture")).toEqual({ name: "microphone" });
    expect(mapPermissionToCdpDescriptor("clipboardReadWrite")).toEqual({ name: "clipboard-read" });
  });

  test("midi sysex descriptors carry the sysex flag", () => {
    for (const key of ["midi-sysex", "midiSysex"]) {
      expect(mapPermissionToCdpDescriptor(key)).toEqual({ name: "midi", sysex: true });
    }
  });

  test("unknown permissions pass through as a bare descriptor without sysex", () => {
    const out = mapPermissionToCdpDescriptor("geolocation");
    expect(out).toEqual({ name: "geolocation" });
    expect("sysex" in out).toBe(false);
  });
});

describe("url glob matching laws", () => {
  test("single star stays within one path segment", () => {
    expect(matchUrl("*/api/*", "https://x.test/api/users")).toBe(true);
    expect(matchUrl("https://x.test/api/*", "https://x.test/api/users/1")).toBe(true);
    expect(matchUrl("https://x.test/*/users", "https://x.test/api/deep/users")).toBe(false);
  });

  test("double star spans path segments", () => {
    expect(matchUrl("https://x.test/**/users", "https://x.test/api/deep/users")).toBe(true);
    expect(matchUrl("**/api/**", "https://x.test/api/a/b/c")).toBe(true);
  });

  test("regex metacharacters in the glob are literal", () => {
    expect(matchUrl("https://x.test/a+b", "https://x.test/a+b")).toBe(true);
    expect(matchUrl("https://x.test/a+b", "https://x.test/aaaab")).toBe(false);
    expect(matchUrl("https://x.test/(x)", "https://x.test/(x)")).toBe(true);
  });

  test("plain strings fall back to substring matching", () => {
    expect(matchUrl("x.test/api", "https://x.test/api/users")).toBe(true);
    expect(matchUrl("x.test/other", "https://x.test/api/users")).toBe(false);
  });

  test("regex matchers test against the url", () => {
    expect(matchUrl(/\/api\/users\/\d+$/, "https://x.test/api/users/42")).toBe(true);
    expect(matchUrl(/\/api\/users\/\d+$/, "https://x.test/api/users/x")).toBe(false);
  });

  test("global regexes do not carry lastIndex state between calls", () => {
    const re = /x\.test/g;
    expect(matchUrl(re, "https://x.test/a")).toBe(true);
    // a stateful .test would fail here because lastIndex moved; a fresh regex must not.
    expect(matchUrl(re, "https://x.test/a")).toBe(true);
  });
});

describe("stringMatcherToCdpUrlPattern boundaries", () => {
  test("urls with a scheme pass through with a trailing star", () => {
    expect(stringMatcherToCdpUrlPattern("https://x.test/api")).toBe("https://x.test/api*");
  });

  test("schemeless matchers gain a leading wildcard", () => {
    expect(stringMatcherToCdpUrlPattern("x.test/api")).toBe("*x.test/api*");
  });

  test("double stars collapse and question marks escape", () => {
    expect(stringMatcherToCdpUrlPattern("https://x.test/**/a?b")).toBe("https://x.test/*/a\\?b*");
  });

  test("already-wildcarded tails are not doubled", () => {
    expect(stringMatcherToCdpUrlPattern("https://x.test/*")).toBe("https://x.test/*");
  });
});

describe("small pure helpers", () => {
  test("parseJsonOrNull degrades invalid and empty input", () => {
    expect(parseJsonOrNull(null)).toBeNull();
    expect(parseJsonOrNull("")).toBeNull();
    expect(parseJsonOrNull("not json")).toBeNull();
    expect(parseJsonOrNull('{"a":1}')).toEqual({ a: 1 });
  });

  test("buildAcceptLanguage adds the base language fallback", () => {
    expect(buildAcceptLanguage(undefined)).toBeUndefined();
    expect(buildAcceptLanguage("sv")).toBe("sv");
    expect(buildAcceptLanguage("sv-SE")).toBe("sv-SE,sv;q=0.9");
  });

  test("normalizeMediaFeatureValue blanks no-preference and missing values", () => {
    expect(normalizeMediaFeatureValue(undefined)).toBe("");
    expect(normalizeMediaFeatureValue("no-preference")).toBe("");
    expect(normalizeMediaFeatureValue("dark")).toBe("dark");
  });

  test("buildEmulationMediaFeatures only emits configured features", () => {
    expect(buildEmulationMediaFeatures({})).toEqual([]);
    expect(buildEmulationMediaFeatures({ colorScheme: "dark" })).toEqual([
      { name: "prefers-color-scheme", value: "dark" },
    ]);
    expect(buildEmulationMediaFeatures({ reducedMotion: "reduce" })).toEqual([
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
  });

  test("buildFulfillRequestHeaders infers json content type only when absent", () => {
    const out = buildFulfillRequestHeaders({ json: { a: 1 } });
    expect(out).toContainEqual({ name: "content-type", value: "application/json" });
    const explicit = buildFulfillRequestHeaders({
      json: { a: 1 },
      headers: { "Content-Type": "text/custom" },
    });
    expect(explicit.filter((h) => h.name.toLowerCase() === "content-type").length).toBe(1);
    expect(explicit).toContainEqual({ name: "Content-Type", value: "text/custom" });
  });

  test("resolveActiveMouseButton prefers left over right over middle", () => {
    expect(resolveActiveMouseButton(0)).toBe("none");
    expect(resolveActiveMouseButton(1)).toBe("left");
    expect(resolveActiveMouseButton(3)).toBe("left");
    expect(resolveActiveMouseButton(2)).toBe("right");
    expect(resolveActiveMouseButton(6)).toBe("right");
    expect(resolveActiveMouseButton(4)).toBe("middle");
  });

  test("isDirectNavigationUrl accepts only loadable schemes", () => {
    expect(isDirectNavigationUrl("about:blank")).toBe(true);
    expect(isDirectNavigationUrl("https://x.test")).toBe(true);
    expect(isDirectNavigationUrl("data:text/html,x")).toBe(true);
    expect(isDirectNavigationUrl("file:///x")).toBe(true);
    expect(isDirectNavigationUrl("/relative/path")).toBe(false);
    expect(isDirectNavigationUrl("javascript:alert(1)")).toBe(false);
    expect(isDirectNavigationUrl("ftp://x")).toBe(false);
  });

  test("resolveAgainstBaseUrl handles relative, absolute and malformed input", () => {
    expect(resolveAgainstBaseUrl("/path", "https://x.test/base")).toBe("https://x.test/path");
    expect(resolveAgainstBaseUrl("https://other.test/", "https://x.test")).toBe(
      "https://other.test/",
    );
    // malformed base falls back to string joining without double slashes
    const joined = resolveAgainstBaseUrl("/p", "not a url");
    expect(joined).toBe("not a url/p");
  });

  test("isWarmResourceType gates the warmable set exactly", () => {
    for (const t of ["Script", "Stylesheet", "Font", "Image"]) {
      expect(isWarmResourceType(t)).toBe(true);
    }
    for (const t of ["Document", "XHR", "Fetch", "script", "", undefined]) {
      expect(isWarmResourceType(t)).toBe(false);
    }
  });
});

describe("special key table exactness", () => {
  const cases: Array<[string, string, number, string?]> = [
    ["Enter", "Enter", 13, "\r"],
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
    ["Space", "Space", 32, " "],
    ["F1", "F1", 112],
    ["F6", "F6", 117],
    ["F12", "F12", 123],
    ["Control", "ControlLeft", 17],
    ["Shift", "ShiftLeft", 16],
    ["Alt", "AltLeft", 18],
    ["Meta", "MetaLeft", 91],
    ["Backquote", "Backquote", 192, "`"],
    ["Minus", "Minus", 189, "-"],
    ["Equal", "Equal", 187, "="],
    ["BracketLeft", "BracketLeft", 219, "["],
    ["BracketRight", "BracketRight", 221, "]"],
    ["Backslash", "Backslash", 220, "\\"],
    ["Semicolon", "Semicolon", 186, ";"],
    ["Quote", "Quote", 222, "'"],
    ["Comma", "Comma", 188, ","],
    ["Period", "Period", 190, "."],
    ["Slash", "Slash", 191, "/"],
  ];
  for (const [name, code, keyCode, text] of cases) {
    test(`${name} resolves to ${code}/${keyCode}`, async () => {
      const { parseCdpKeyDescriptor } = await import("./cdp-browser-utils.js");
      const descriptor = parseCdpKeyDescriptor(name);
      expect(descriptor.code).toBe(code);
      expect(descriptor.windowsVirtualKeyCode).toBe(keyCode);
      expect(descriptor.text).toBe(text);
      expect("text" in descriptor).toBe(text !== undefined);
    });
  }

  test("shifted digit and punctuation pairs use the base key code", async () => {
    const { parseCdpKeyDescriptor } = await import("./cdp-browser-utils.js");
    for (const [char, code, keyCode] of [
      ["!", "Digit1", 49],
      ["@", "Digit2", 50],
      [")", "Digit0", 48],
      ["~", "Backquote", 192],
      ["_", "Minus", 189],
      ["{", "BracketLeft", 219],
      ["|", "Backslash", 220],
      [":", "Semicolon", 186],
      ['"', "Quote", 222],
      ["<", "Comma", 188],
      [">", "Period", 190],
      ["?", "Slash", 191],
    ] as const) {
      const descriptor = parseCdpKeyDescriptor(char);
      expect(descriptor.code).toBe(code);
      expect(descriptor.windowsVirtualKeyCode).toBe(keyCode);
    }
  });

  test("shift combos produce the shifted character as key and text", async () => {
    const { parseCdpKeyDescriptor } = await import("./cdp-browser-utils.js");
    expect(parseCdpKeyDescriptor("Shift+1").key).toBe("!");
    expect(parseCdpKeyDescriptor("Shift+Comma").key).toBe("<");
    expect(parseCdpKeyDescriptor("Shift+a").text).toBe("A");
  });

  test("trailing plus presses the plus key itself", async () => {
    const { parseCdpKeyDescriptor } = await import("./cdp-browser-utils.js");
    const descriptor = parseCdpKeyDescriptor("Control++");
    expect(descriptor.key).toBe("+");
    expect(descriptor.modifiers & 2).toBe(2);
  });

  test("a bare plus is the combo separator, not the key", async () => {
    // Pinned as-is: "+" alone splits as a combo separator and produces an empty descriptor;
    // pressing the plus key requires the trailing-++ escape or "Shift+Equal".
    const { parseCdpKeyDescriptor } = await import("./cdp-browser-utils.js");
    expect(parseCdpKeyDescriptor("+").key).toBe("");
    expect(parseCdpKeyDescriptor("Shift+Equal").key).toBe("+");
  });

  test("digit and key code names normalize to characters", async () => {
    const { parseCdpKeyDescriptor } = await import("./cdp-browser-utils.js");
    expect(parseCdpKeyDescriptor("Digit5").key).toBe("5");
    expect(parseCdpKeyDescriptor("KeyA").key).toBe("a");
    expect(parseCdpKeyDescriptor("Shift+KeyA").key).toBe("A");
  });

  test("modifier aliases compose into the bitfield", async () => {
    const { modifierBitForName } = await import("./cdp-browser-utils.js");
    expect(modifierBitForName("alt")).toBe(1);
    expect(modifierBitForName("option")).toBe(1);
    expect(modifierBitForName("ctrl")).toBe(2);
    expect(modifierBitForName("cmd")).toBe(4);
    expect(modifierBitForName("command")).toBe(4);
    expect(modifierBitForName("shift")).toBe(8);
    expect(modifierBitForName("unknown")).toBe(0);
  });
});
