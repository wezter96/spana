import { describe, expect, test } from "bun:test";
import {
  WarmAssetList,
  buildWarmDocument,
  cacheableLifetimeMs,
  isCacheableRequest,
  lowerHeaders,
} from "./cdp-static-cache.js";

const url = "http://app.test/assets/index-B0InWj-7.js";
const life = (headers: Record<string, string>, status = 200) =>
  cacheableLifetimeMs({ status, headers: lowerHeaders(headers), url }, Date.parse("2026-01-01"));
const req = (over: Partial<Parameters<typeof isCacheableRequest>[0]> = {}) =>
  isCacheableRequest({ method: "GET", url, resourceType: "Script", headers: {}, ...over });

describe("fresh cache warm: what may be reused", () => {
  test("immutable / max-age / s-maxage / Expires responses are reusable", () => {
    expect(life({ "Cache-Control": "public, max-age=31536000, immutable" })).toBe(31536000_000);
    expect(life({ "cache-control": "max-age=600" })).toBe(600_000);
    expect(life({ "cache-control": "max-age=600", age: "100" })).toBe(500_000);
    expect(life({ "cache-control": "s-maxage=60, max-age=0" })).toBe(60_000);
    expect(
      life({ expires: "Thu, 01 Jan 2026 01:00:00 GMT", date: "Thu, 01 Jan 2026 00:00:00 GMT" }),
    ).toBe(3600_000);
    expect(life({ "cache-control": "max-age=600", vary: "Accept-Encoding" })).toBe(600_000);
  });

  test("never Set-Cookie, no-store, no-cache, private, Vary: Cookie/Origin, or non-200", () => {
    const ok = { "cache-control": "public, max-age=31536000, immutable" };
    expect(life({ ...ok, "set-cookie": "sid=1" })).toBe(0);
    expect(life({ "cache-control": "no-store, max-age=600" })).toBe(0);
    expect(life({ "cache-control": "no-cache, max-age=600" })).toBe(0);
    expect(life({ "cache-control": "private, max-age=600" })).toBe(0);
    expect(life({ ...ok, vary: "Cookie" })).toBe(0);
    expect(life({ ...ok, vary: "Accept-Encoding, Origin" })).toBe(0);
    expect(life({ ...ok, vary: "*" })).toBe(0);
    expect(life({ ...ok, pragma: "no-cache" })).toBe(0);
    expect(life(ok, 206)).toBe(0);
    expect(life(ok, 404)).toBe(0);
    expect(life({ "cache-control": "max-age=0" })).toBe(0);
    expect(life({ "cache-control": "max-age=0, immutable" })).toBe(0);
    // No explicit freshness: never guessed from the file name.
    expect(life({})).toBe(0);
    expect(
      life({ expires: "Wed, 31 Dec 2025 00:00:00 GMT", date: "Thu, 01 Jan 2026 00:00:00 GMT" }),
    ).toBe(0);
  });

  test("only plain GETs of static resource types count", () => {
    expect(req()).toBe(true);
    for (const t of ["Stylesheet", "Font", "Image"]) expect(req({ resourceType: t })).toBe(true);
    expect(req({ method: "POST" })).toBe(false);
    expect(req({ method: "HEAD" })).toBe(false);
    expect(req({ resourceType: "Document" })).toBe(false);
    expect(req({ resourceType: "XHR" })).toBe(false);
    expect(req({ resourceType: "Fetch" })).toBe(false);
    expect(req({ url: "data:text/javascript,1" })).toBe(false);
    expect(req({ headers: { authorization: "Bearer x" } })).toBe(false);
    expect(req({ headers: { range: "bytes=0-1" } })).toBe(false);
    // DevTools "disable cache" / reload send these: the user asked for the network.
    expect(req({ headers: { "cache-control": "no-cache" } })).toBe(false);
    expect(req({ headers: { pragma: "no-cache" } })).toBe(false);
    expect(req({ headers: { "cache-control": "max-age=0" } })).toBe(false);
  });
});

describe("fresh cache warm: which assets a flow gets", () => {
  test("only assets most recent flows on that origin loaded", () => {
    const list = new WarmAssetList(600, 4, 4, 0.5);
    const o = "http://app.test";
    for (let f = 0; f < 4; f++) {
      list.nextFlow();
      list.add(o, `${o}/common.js`, "Script");
      list.add(o, `${o}/route-${f}.js`, "Script");
    }
    const urls = list.get(o).map((a) => a.url);
    expect(urls).toEqual([`${o}/common.js`]);
    expect(list.get("http://other.test")).toEqual([]);
    list.remove(`${o}/common.js`);
    expect(list.get(o)).toEqual([]);
  });

  test("the first flow's assets are warmed for the second", () => {
    const list = new WarmAssetList();
    list.nextFlow();
    list.add("http://a.test", "http://a.test/x.js", "Script");
    expect(list.get("http://a.test").map((a) => a.url)).toEqual(["http://a.test/x.js"]);
  });

  test("warm document omits credentials and escapes the list", () => {
    const { html, identity } = buildWarmDocument([
      { url: "http://a.test/</script><b>.js", type: "Script", varies: false },
    ]);
    expect(html).toContain(`credentials: "omit"`);
    expect(html).not.toContain("</script><b>");
    expect(identity).toBe(true);
    expect(
      buildWarmDocument([{ url: "http://a.test/x.js", type: "Script", varies: true }]).identity,
    ).toBe(false);
  });
});
