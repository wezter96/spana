import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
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
    expect(life({ "cache-control": "s-maxage=60, max-age=0" })).toBe(0);
    expect(life({ "cache-control": "s-maxage=120, max-age=30, immutable" })).toBe(30_000);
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

  test("malformed cache metadata cannot extend freshness beyond the response lifetime", () => {
    expect(life({ "cache-control": "max-age=60", age: "-30" })).toBe(60_000);
    expect(
      life({
        expires: "Thu, 01 Jan 2026 01:00:00 GMT",
        date: "Thu, 01 Jan 2026 00:00:00 GMT",
        age: "1800",
      }),
    ).toBe(1800_000);
    expect(
      life({
        expires: "Thu, 01 Jan 2026 01:00:00 GMT",
        date: "Thu, 01 Jan 2026 00:00:00 GMT",
        age: "3600",
      }),
    ).toBe(0);
    expect(life({ "cache-control": "immutable" })).toBe(0);
    expect(
      life({
        "cache-control": "immutable",
        expires: "Thu, 01 Jan 2026 01:00:00 GMT",
        date: "Thu, 01 Jan 2026 00:00:00 GMT",
      }),
    ).toBe(3600_000);
  });

  test("duplicate and hostile header names remain exact own properties", () => {
    expect(
      lowerHeaders([
        { name: "Set-Cookie", value: "a=1" },
        { name: "set-cookie", value: "b=2" },
        { name: "X-Test", value: "first" },
        { name: "x-test", value: "second" },
      ]),
    ).toEqual({ "set-cookie": "a=1\nb=2", "x-test": "first, second" });

    const hostile = lowerHeaders(
      uncheckedCast<Record<string, string>>(
        JSON.parse('{"__proto__":"polluted","constructor":"x"}'),
      ),
    );
    expect(Object.prototype.hasOwnProperty.call(hostile, "__proto__")).toBe(true);
    expect(hostile["__proto__"]).toBe("polluted");
    expect(Object.getPrototypeOf(hostile)).toBe(Object.prototype);
    expect(hostile["constructor"]).toBe("x");
  });

  test("quoted and case-insensitive cache directives use exact freshness semantics", () => {
    expect(life({ "cache-control": 'MAX-AGE="600"' })).toBe(600_000);
    expect(life({ "cache-control": "max-age=invalid" })).toBe(0);
    expect(life({ "cache-control": "max-age=" })).toBe(0);
    expect(life({ "cache-control": "s-maxage=" })).toBe(0);
    expect(life({ "cache-control": "max-age=600", age: "0" })).toBe(600_000);
    expect(life({ "cache-control": "s-maxage=60", age: "30" })).toBe(0);
    expect(life({ "cache-control": " max-age = 600 " })).toBe(600_000);
    expect(life({ "cache-control": 'max-age="600' })).toBe(0);
    expect(life({ "cache-control": 'max-age=600"' })).toBe(0);
    expect(
      life({ expires: "Thu, 01 Jan 2026 00:00:00 GMT", date: "Thu, 01 Jan 2026 00:00:00 GMT" }),
    ).toBe(0);
    expect(life({ expires: "not-a-date" })).toBe(0);
    expect(life({ "cache-control": "max-age=600", pragma: "NO-CACHE" })).toBe(0);
    expect(life({ "cache-control": "max-age=600", vary: " accept-encoding ," })).toBe(600_000);
  });

  test("only plain GETs of static resource types count", () => {
    expect(req()).toBe(true);
    for (const t of ["Stylesheet", "Font", "Image"]) expect(req({ resourceType: t })).toBe(true);
    expect(req({ method: "POST" })).toBe(false);
    expect(req({ method: "HEAD" })).toBe(false);
    expect(req({ resourceType: "Document" })).toBe(false);
    expect(req({ resourceType: "XHR" })).toBe(false);
    expect(req({ resourceType: "Fetch" })).toBe(false);
    expect(req({ url: "HTTP://app.test/asset.js" })).toBe(true);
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

  test("origin, asset, window, frequency, and maxWarm bounds are exact", () => {
    const origins = new WarmAssetList(10, 2, 4, 0.5);
    for (const origin of ["http://a.test", "http://b.test", "http://c.test"]) {
      origins.nextFlow();
      origins.add(origin, `${origin}/x.js`, "Script");
    }
    expect(origins.get("http://a.test")).toEqual([]);
    expect(origins.get("http://b.test")).toHaveLength(1);
    expect(origins.get("http://c.test")).toHaveLength(1);

    const assets = new WarmAssetList(2, 4, 4, 0.5);
    assets.nextFlow();
    assets.add("http://a.test", "http://a.test/a.js", "Script");
    assets.add("http://a.test", "http://a.test/b.js", "Script");
    assets.add("http://a.test", "http://a.test/a.js", "Script");
    assets.add("http://a.test", "http://a.test/c.js", "Script");
    expect(assets.get("http://a.test").map((asset) => asset.url)).toEqual([
      "http://a.test/a.js",
      "http://a.test/c.js",
    ]);

    const frequency = new WarmAssetList(10, 4, 4, 0.5);
    for (let flow = 0; flow < 4; flow++) {
      frequency.nextFlow();
      if (flow < 2) frequency.add("http://a.test", "http://a.test/twice.js", "Script");
      if (flow === 0) frequency.add("http://a.test", "http://a.test/once.js", "Script");
      frequency.add("http://a.test", "http://a.test/twice.js", "Script");
    }
    expect(frequency.get("http://a.test").map((asset) => asset.url)).toEqual([
      "http://a.test/twice.js",
    ]);

    const expired = new WarmAssetList(10, 4, 2, 0.5);
    expired.nextFlow();
    expired.add("http://a.test", "http://a.test/old.js", "Script");
    expired.nextFlow();
    expired.observeFlowOrigin("http://a.test");
    expired.nextFlow();
    expired.observeFlowOrigin("http://a.test");
    expect(expired.get("http://a.test")).toEqual([]);

    const alternating = new WarmAssetList(10, 4, 4, 0.75);
    alternating.nextFlow();
    alternating.add("http://a.test", "http://a.test/common.js", "Script");
    alternating.nextFlow();
    alternating.observeFlowOrigin("http://b.test");
    alternating.nextFlow();
    alternating.add("http://a.test", "http://a.test/common.js", "Script");
    expect(alternating.get("http://a.test").map((asset) => asset.url)).toEqual([
      "http://a.test/common.js",
    ]);

    const assetless = new WarmAssetList(10, 2, 4, 0.5);
    assetless.nextFlow();
    assetless.add("http://a.test", "http://a.test/common.js", "Script");
    assetless.nextFlow();
    assetless.observeFlowOrigin("http://document-only-b.test");
    assetless.nextFlow();
    assetless.observeFlowOrigin("http://document-only-c.test");
    expect(assetless.get("http://a.test").map((asset) => asset.url)).toEqual([
      "http://a.test/common.js",
    ]);

    const obsolete = new WarmAssetList(10, 2, 4, 0.5);
    obsolete.nextFlow();
    obsolete.add("http://a.test", "http://a.test/old.js", "Script");
    obsolete.nextFlow();
    obsolete.observeFlowOrigin("http://a.test");
    obsolete.nextFlow();
    obsolete.observeFlowOrigin("http://document-only-b.test");
    obsolete.nextFlow();
    obsolete.observeFlowOrigin("http://document-only-c.test");
    obsolete.nextFlow();
    obsolete.observeFlowOrigin("http://a.test");
    expect(obsolete.get("http://a.test")).toEqual([]);

    const ordered = new WarmAssetList(10, 4, 4, 0.5);
    for (let flow = 0; flow < 4; flow++) {
      ordered.nextFlow();
      ordered.add("http://a.test", "http://a.test/often.js", "Script");
      if (flow < 2) ordered.add("http://a.test", "http://a.test/rare.js", "Script");
    }
    expect(ordered.get("http://a.test").map((asset) => asset.url)).toEqual([
      "http://a.test/often.js",
      "http://a.test/rare.js",
    ]);
    expect(ordered.get("http://a.test")[0]?.varies).toBe(false);

    const rolling = new WarmAssetList(10, 4, 2, 1);
    for (let flow = 0; flow < 3; flow++) {
      rolling.nextFlow();
      rolling.add("http://a.test", "http://a.test/common.js", "Script");
    }
    expect(rolling.get("http://a.test").map((asset) => asset.url)).toEqual([
      "http://a.test/common.js",
    ]);

    const capped = new WarmAssetList(10, 4, 4, 0.5, 2);
    capped.nextFlow();
    for (let i = 0; i < 4; i++) capped.add("http://a.test", `http://a.test/${i}.js`, "Script");
    expect(capped.get("http://a.test")).toHaveLength(2);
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
    expect(
      buildWarmDocument([
        { url: "http://a.test/plain.js", type: "Script", varies: false },
        { url: "http://a.test/varies.js", type: "Script", varies: true },
      ]).identity,
    ).toBe(false);
  });
});
