import { describe, expect, test } from "bun:test";
import {
  buildAcceptLanguage,
  buildCorsPreflightHeaders,
  buildEmulationMediaFeatures,
  buildFulfillRequestHeaders,
  isDirectNavigationUrl,
  isWarmResourceType,
  normalizeCdpHeaders,
  normalizeMediaFeatureValue,
  parseCdpKeyDescriptor,
  parseFetchResponseHeaders,
  parseHttpOrigin,
  parseJsonOrNull,
  resolveActiveMouseButton,
  resolveAgainstBaseUrl,
  resolveMouseInputArgs,
} from "./cdp-browser-utils.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function hv(headers: Array<{ name: string; value: string }>, name: string): string | undefined {
  return headers.find((h) => h.name === name)?.value;
}

describe("parseCdpKeyDescriptor boundary contracts", () => {
  test("Enter emits its text even under ctrl, unlike other special keys", () => {
    expect(parseCdpKeyDescriptor("Enter").text).toBe("\r");
    expect(parseCdpKeyDescriptor("Control+Enter").text).toBe("\r");
    expect(parseCdpKeyDescriptor("Shift+Enter").text).toBe("\r");
  });

  test("special keys without text payloads emit none even bare", () => {
    const tab = parseCdpKeyDescriptor("Tab");
    expect("text" in tab).toBe(false);
    expect(tab.modifiers).toBe(0);
    expect(tab.windowsVirtualKeyCode).toBe(9);
  });

  test("a bare shift-only single character keeps its text", () => {
    const desc = parseCdpKeyDescriptor("Shift+a");
    expect(desc.text).toBe("A");
    expect(desc.modifiers).toBe(8);
  });

  test("ctrl/meta modified characters produce editing commands and no text", () => {
    const desc = parseCdpKeyDescriptor("Control+a");
    expect("text" in desc).toBe(false);
    expect(desc.commands).toEqual(["selectAll"]);
    expect(desc.modifiers).toBe(2);
  });

  test("modifier bits compose: alt=1 ctrl=2 meta=4 shift=8", () => {
    expect(parseCdpKeyDescriptor("Alt+Control+Meta+Shift+x").modifiers).toBe(15);
    expect(parseCdpKeyDescriptor("x").modifiers).toBe(0);
  });

  test("unknown multi-character keys pass through with zero keycode", () => {
    const desc = parseCdpKeyDescriptor("Hyper");
    expect(desc.key).toBe("Hyper");
    expect(desc.code).toBe("Hyper");
    expect(desc.windowsVirtualKeyCode).toBe(0);
    expect("text" in desc).toBe(false);
  });

  test("single characters resolve real key codes and mac editing only for ctrl/meta", () => {
    const shiftOnly = parseCdpKeyDescriptor("Shift+b");
    expect("commands" in shiftOnly).toBe(false);
    const ctrl = parseCdpKeyDescriptor("Control+z");
    expect(ctrl.commands).toEqual(["undo"]);
    expect(ctrl.windowsVirtualKeyCode).toBe(90);
    expect(ctrl.code).toBe("KeyZ");
  });

  test("extra modifiers are merged into the bitfield", () => {
    expect(parseCdpKeyDescriptor("a", 8).modifiers).toBe(8);
    expect(parseCdpKeyDescriptor("Control+a", 8).modifiers).toBe(10);
  });
});

describe("normalizeCdpHeaders malformed-shape boundaries", () => {
  test("non-object and array inputs become empty header maps", () => {
    expect(normalizeCdpHeaders(null)).toEqual({});
    expect(normalizeCdpHeaders(uncheckedCast<never>(["a"]))).toEqual({});
    expect(normalizeCdpHeaders(uncheckedCast<never>("str"))).toEqual({});
    expect(normalizeCdpHeaders(uncheckedCast<never>(42))).toEqual({});
  });

  test("keys are lowercased and values coerced", () => {
    expect(normalizeCdpHeaders({ "X-Foo": 1, BAR: true, baz: null })).toEqual({
      "x-foo": "1",
      bar: "true",
      baz: "",
    });
  });

  test("object values are JSON-stringified, not [object Object]", () => {
    expect(normalizeCdpHeaders({ x: { a: 1 } })).toEqual({ x: '{"a":1}' });
  });
});

describe("parseHttpOrigin protocol boundaries", () => {
  test("non-http(s) schemes and malformed urls yield undefined", () => {
    expect(parseHttpOrigin("javascript:alert(1)")).toBeUndefined();
    expect(parseHttpOrigin("ftp://x.com")).toBeUndefined();
    expect(parseHttpOrigin("")).toBeUndefined();
    expect(parseHttpOrigin("not a url")).toBeUndefined();
    expect(parseHttpOrigin(uncheckedCast<never>(42))).toBeUndefined();
  });

  test("http and https origins include explicit ports, drop paths", () => {
    expect(parseHttpOrigin("https://a.com:8443/deep/path?q=1")).toBe("https://a.com:8443");
    expect(parseHttpOrigin("http://a.com/x")).toBe("http://a.com");
  });
});

describe("parseJsonOrNull boundaries", () => {
  test("null, empty and invalid input all yield null", () => {
    expect(parseJsonOrNull(null)).toBeNull();
    expect(parseJsonOrNull("")).toBeNull();
    expect(parseJsonOrNull("{broken")).toBeNull();
  });

  test("valid json including falsy values survives", () => {
    expect(parseJsonOrNull("0")).toBe(0);
    expect(parseJsonOrNull("false")).toBe(false);
    expect(parseJsonOrNull('{"a":1}')).toEqual({ a: 1 });
  });
});

describe("buildAcceptLanguage / media feature boundaries", () => {
  test("locale without region stays bare; region gets fallback", () => {
    expect(buildAcceptLanguage("en")).toBe("en");
    expect(buildAcceptLanguage("en-US")).toBe("en-US,en;q=0.9");
    expect(buildAcceptLanguage(undefined)).toBeUndefined();
    expect(buildAcceptLanguage("")).toBeUndefined();
  });

  test("multi-hyphen locale falls back to only the first segment", () => {
    expect(buildAcceptLanguage("zh-Hant-TW")).toBe("zh-Hant-TW,zh;q=0.9");
  });

  test("no-preference and undefined normalize to empty emulation values", () => {
    expect(normalizeMediaFeatureValue("no-preference")).toBe("");
    expect(normalizeMediaFeatureValue(undefined)).toBe("");
    expect(normalizeMediaFeatureValue("dark")).toBe("dark");
  });

  test("undefined emulation options produce no features at all", () => {
    expect(buildEmulationMediaFeatures(uncheckedCast<never>({}))).toEqual([]);
    const feats = buildEmulationMediaFeatures(uncheckedCast<never>({ colorScheme: "dark" }));
    expect(feats).toEqual([{ name: "prefers-color-scheme", value: "dark" }]);
    expect(buildEmulationMediaFeatures(uncheckedCast<never>({ reducedMotion: "reduce" }))).toEqual([
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
  });
});

describe("buildCorsPreflightHeaders boundaries", () => {
  test("echoes the request origin unless missing or the string null", () => {
    expect(
      hv(buildCorsPreflightHeaders({ origin: "https://a.com" }), "Access-Control-Allow-Origin"),
    ).toBe("https://a.com");
    expect(hv(buildCorsPreflightHeaders({ origin: "null" }), "Access-Control-Allow-Origin")).toBe(
      "*",
    );
    expect(hv(buildCorsPreflightHeaders({}), "Access-Control-Allow-Origin")).toBe("*");
  });

  test("credentials are only allowed when the origin is echoed", () => {
    const echoed = buildCorsPreflightHeaders({ origin: "https://a.com" });
    expect(hv(echoed, "Access-Control-Allow-Credentials")).toBe("true");
    const star = buildCorsPreflightHeaders({});
    expect(hv(star, "Access-Control-Allow-Credentials")).toBeUndefined();
  });

  test("allowed methods always append the standard set even when it duplicates", () => {
    const v = hv(
      buildCorsPreflightHeaders({ "access-control-request-method": "PATCH" }),
      "Access-Control-Allow-Methods",
    );
    expect(v).toBe("PATCH, GET, POST, PUT, PATCH, DELETE, OPTIONS");
    const dflt = hv(buildCorsPreflightHeaders({}), "Access-Control-Allow-Methods");
    expect(dflt).toBe(
      "GET, POST, PUT, PATCH, DELETE, OPTIONS, GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
  });

  test("allow-headers echoes the request or star", () => {
    expect(
      hv(
        buildCorsPreflightHeaders({ "access-control-request-headers": "x-a" }),
        "Access-Control-Allow-Headers",
      ),
    ).toBe("x-a");
    expect(hv(buildCorsPreflightHeaders({}), "Access-Control-Allow-Headers")).toBe("*");
  });
});

describe("buildFulfillRequestHeaders precedence boundaries", () => {
  function resp(input: unknown): Parameters<typeof buildFulfillRequestHeaders>[0] {
    return uncheckedCast<Parameters<typeof buildFulfillRequestHeaders>[0]>(input);
  }

  test("explicit content-type wins over json inference case-insensitively", () => {
    const out = buildFulfillRequestHeaders(
      resp({ headers: { "Content-Type": "text/x" }, json: {} }),
    );
    expect(hv(out, "Content-Type")).toBe("text/x");
    expect(hv(out, "content-type")).toBeUndefined();
  });

  test("contentType field beats json inference but loses to explicit header", () => {
    const out = buildFulfillRequestHeaders(resp({ contentType: "text/html", json: {} }));
    expect(hv(out, "content-type")).toBe("text/html");
  });

  test("json without any content type infers application/json", () => {
    const out = buildFulfillRequestHeaders(resp({ json: { a: 1 } }));
    expect(hv(out, "content-type")).toBe("application/json");
  });

  test("no body hints produce no content-type entry", () => {
    const out = buildFulfillRequestHeaders(resp({}));
    expect(out.find((h) => h.name.toLowerCase() === "content-type")).toBeUndefined();
  });
});

describe("parseFetchResponseHeaders merge boundaries", () => {
  test("set-cookie duplicates merge with newlines, everything else with comma-space", () => {
    const out = parseFetchResponseHeaders([
      { name: "Set-Cookie", value: "a=1" },
      { name: "set-cookie", value: "b=2" },
      { name: "X-Multi", value: "one" },
      { name: "x-multi", value: "two" },
    ]);
    expect(out["set-cookie"]).toBe("a=1\nb=2");
    expect(out["x-multi"]).toBe("one, two");
  });

  test("entries missing name or value are skipped", () => {
    expect(parseFetchResponseHeaders([{ name: "a" }, { value: "b" }, {}])).toEqual({});
    expect(parseFetchResponseHeaders(undefined)).toEqual({});
    expect(parseFetchResponseHeaders([])).toEqual({});
  });
});

describe("mouse input resolution boundaries", () => {
  test("active button resolves in left-right-middle priority for combined masks", () => {
    expect(resolveActiveMouseButton(7)).toBe("left");
    expect(resolveActiveMouseButton(6)).toBe("right");
    expect(resolveActiveMouseButton(4)).toBe("middle");
    expect(resolveActiveMouseButton(0)).toBe("none");
  });

  test("non-finite coordinates fall back to the last known position", () => {
    const out = resolveMouseInputArgs(Number.NaN, 5, undefined, 10, 20);
    expect(out.targetX).toBe(10);
    expect(out.targetY).toBe(5);
    expect(out.hasExplicitCoords).toBe(false);
  });

  test("both coordinates finite marks explicit; either non-finite does not", () => {
    expect(resolveMouseInputArgs(1, 2, undefined, 0, 0).hasExplicitCoords).toBe(true);
    expect(resolveMouseInputArgs(1, Number.NaN, undefined, 0, 0).hasExplicitCoords).toBe(false);
    expect(resolveMouseInputArgs(undefined, undefined, undefined, 0, 0).hasExplicitCoords).toBe(
      false,
    );
  });

  test("object first argument overrides opts and defaults button to left", () => {
    const obj = resolveMouseInputArgs({ button: "right" }, undefined, { button: "middle" }, 3, 4);
    expect(obj.button).toBe("right");
    expect(obj.mask).toBe(2);
    const dflt = resolveMouseInputArgs(undefined, undefined, undefined, 3, 4);
    expect(dflt.button).toBe("left");
    expect(dflt.mask).toBe(1);
  });
});

describe("navigation url classification boundaries", () => {
  test("about:blank and the four schemes are direct; others are not", () => {
    expect(isDirectNavigationUrl("about:blank")).toBe(true);
    expect(isDirectNavigationUrl("http://a.com")).toBe(true);
    expect(isDirectNavigationUrl("https://a.com")).toBe(true);
    expect(isDirectNavigationUrl("data:text/html,x")).toBe(true);
    expect(isDirectNavigationUrl("file:///x")).toBe(true);
    expect(isDirectNavigationUrl("/relative")).toBe(false);
    expect(isDirectNavigationUrl("javascript:void(0)")).toBe(false);
    expect(isDirectNavigationUrl("")).toBe(false);
  });

  test("malformed base urls fall back to slash-normalized concatenation", () => {
    expect(resolveAgainstBaseUrl("a/b", "not a url/")).toBe("not a url/a/b");
    expect(resolveAgainstBaseUrl("/a", "not a url")).toBe("not a url/a");
    expect(resolveAgainstBaseUrl("/deep", "https://x.com/base")).toBe("https://x.com/deep");
  });
});

describe("isWarmResourceType membership boundaries", () => {
  test("only the four warm types match", () => {
    for (const t of ["Script", "Stylesheet", "Font", "Image"]) {
      expect(isWarmResourceType(t)).toBe(true);
    }
    for (const t of ["Document", "XHR", "script", "SCRIPT", "", 0, null]) {
      expect(isWarmResourceType(t)).toBe(false);
    }
  });
});
