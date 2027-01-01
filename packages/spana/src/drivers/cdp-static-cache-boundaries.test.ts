import { describe, expect, test } from "bun:test";
import {
  WarmAssetList,
  buildWarmDocument,
  cacheableLifetimeMs,
  lowerHeaders,
} from "./cdp-static-cache.js";

const url = "http://app.test/x.js";
const NOW = Date.parse("2026-01-01T00:00:00Z");
const life = (headers: Record<string, string>, status = 200) =>
  cacheableLifetimeMs({ status, headers: lowerHeaders(headers), url }, NOW);

describe("lowerHeaders boundary shapes", () => {
  test("undefined and empty inputs produce an empty bag", () => {
    expect(lowerHeaders(undefined)).toEqual({});
    expect(lowerHeaders({})).toEqual({});
    expect(lowerHeaders([])).toEqual({});
  });

  test("accepts the CDP entry-list form and folds case", () => {
    const bag = lowerHeaders([{ name: "Cache-Control", value: "max-age=60" }]);
    expect(bag).toEqual({ "cache-control": "max-age=60" });
  });

  test("object values are stringified", () => {
    const bag = lowerHeaders({ age: 100 });
    expect(bag["age"]).toBe("100");
  });

  test("duplicate set-cookie headers merge with newlines, others with comma-space", () => {
    const bag = lowerHeaders([
      { name: "Set-Cookie", value: "a=1" },
      { name: "set-cookie", value: "b=2" },
      { name: "Vary", value: "Accept-Encoding" },
      { name: "vary", value: "Accept-Language" },
    ]);
    expect(bag["set-cookie"]).toBe("a=1\nb=2");
    expect(bag["vary"]).toBe("Accept-Encoding, Accept-Language");
  });

  test("duplicate merging makes combined vary headers fail closed", () => {
    // Two Vary headers that each look harmless alone merge into one carrying a disallowed
    // dimension: the asset must not be shared.
    const bag = lowerHeaders([
      { name: "Vary", value: "Accept-Encoding" },
      { name: "Vary", value: "Origin" },
    ]);
    expect(life({ "cache-control": "max-age=600", vary: bag["vary"]! })).toBe(0);
  });
});

describe("cache-control parsing boundaries", () => {
  test("whitespace, case and empty segments are tolerated", () => {
    expect(life({ "cache-control": "  MAX-AGE=600  " })).toBe(600_000);
    expect(life({ "cache-control": ",,,max-age=600,," })).toBe(600_000);
  });

  test("quoted values parse as their content", () => {
    expect(life({ "cache-control": 'max-age="600"' })).toBe(600_000);
  });

  test("values containing = survive the split", () => {
    expect(life({ "cache-control": "max-age=600" })).toBe(600_000);
  });

  test("malformed numbers fail closed", () => {
    expect(life({ "cache-control": "max-age=abc" })).toBe(0);
    expect(life({ "cache-control": "max-age=" })).toBe(0);
    expect(life({ "cache-control": "s-maxage=abc, max-age=600" })).toBe(600_000);
  });

  test("non-finite and overflowing max-age values fail closed", () => {
    expect(life({ "cache-control": "max-age=Infinity" })).toBe(0);
    expect(life({ "cache-control": "max-age=-Infinity" })).toBe(0);
    expect(life({ "cache-control": "max-age=NaN" })).toBe(0);
    expect(life({ "cache-control": "max-age=1e309" })).toBe(0);
    expect(life({ "cache-control": "max-age=1e306" })).toBe(0);
    expect(life({ "cache-control": "max-age=9007199254740992" })).toBe(0);
    expect(life({ "cache-control": "max-age=600", age: "100" })).toBe(500_000);
  });

  test("a bare max-age flag invents no freshness", () => {
    expect(life({ "cache-control": "max-age" })).toBe(0);
    expect(life({ "cache-control": "s-maxage, max-age=600" })).toBe(600_000);
  });

  test("negative age is clamped instead of extending freshness", () => {
    expect(life({ "cache-control": "max-age=600", age: "-100" })).toBe(600_000);
    expect(life({ "cache-control": "max-age=600", age: "100" })).toBe(500_000);
    expect(life({ "cache-control": "max-age=600", age: "99999" })).toBe(0);
  });

  test("s-maxage is ignored; max-age is the shared freshness bound", () => {
    expect(life({ "cache-control": "s-maxage=60, max-age=600" })).toBe(600_000);
  });

  test("immutable alone never invents freshness", () => {
    expect(life({ "cache-control": "immutable" })).toBe(0);
  });

  test("immutable with max-age=0 stays uncacheable", () => {
    expect(life({ "cache-control": "immutable, max-age=0" })).toBe(0);
    expect(life({ "cache-control": "immutable, max-age=10" })).toBe(10_000);
  });
});

describe("expires fallback boundaries", () => {
  test("malformed expires or date headers fail closed", () => {
    expect(life({ expires: "not a date" })).toBe(0);
    expect(life({ expires: "Thu, 01 Jan 2026 01:00:00 GMT", date: "garbage" })).toBe(0);
  });

  test("expires before or at date is never fresh", () => {
    expect(
      life({ expires: "Thu, 01 Jan 2026 00:00:00 GMT", date: "Thu, 01 Jan 2026 00:00:00 GMT" }),
    ).toBe(0);
  });

  test("missing date header falls back to now", () => {
    expect(life({ expires: "Thu, 01 Jan 2026 01:00:00 GMT" })).toBe(3600_000);
  });

  test("reported age is still deducted when date falls back to now", () => {
    const expires = "Thu, 01 Jan 2026 01:00:00 GMT";
    expect(life({ expires, age: "1800" })).toBe(1800_000);
    expect(life({ expires, age: "3600" })).toBe(0);
    expect(life({ expires, age: "99999" })).toBe(0);
  });

  test("reported age is deducted from the expires window", () => {
    const exp = {
      expires: "Thu, 01 Jan 2026 01:00:00 GMT",
      date: "Thu, 01 Jan 2026 00:00:00 GMT",
    };
    expect(life({ ...exp, age: "1800" })).toBe(1800_000);
    expect(life({ ...exp, age: "3600" })).toBe(0);
    expect(life({ ...exp, age: "99999" })).toBe(0);
  });

  test("bare s-maxage falls through to a valid expires window", () => {
    expect(
      life({
        "cache-control": "s-maxage",
        expires: "Thu, 01 Jan 2026 01:00:00 GMT",
        date: "Thu, 01 Jan 2026 00:00:00 GMT",
      }),
    ).toBe(3600_000);
  });
});

describe("warm asset list window math", () => {
  test("the same asset counted twice in one flow only counts once", () => {
    const list = new WarmAssetList(600, 4, 4, 1);
    const o = "http://a.test";
    list.nextFlow();
    list.add(o, `${o}/x.js`, "Script");
    list.add(o, `${o}/x.js`, "Script");
    list.add(o, `${o}/z.js`, "Script");
    list.nextFlow();
    list.add(o, `${o}/z.js`, "Script");
    // minShare 1 of the 2 flows: z.js qualifies (seen once per flow); x.js only does when the
    // per-flow dedupe is broken and its double-add counts twice.
    expect(list.get(o).map((a) => a.url)).toEqual([`${o}/z.js`]);
  });

  test("sightings older than the window stop counting", () => {
    const list = new WarmAssetList(600, 4, 2, 1);
    const o = "http://a.test";
    list.nextFlow();
    list.add(o, `${o}/old.js`, "Script");
    list.add(o, `${o}/keep.js`, "Script");
    for (let f = 0; f < 2; f++) {
      list.nextFlow();
      list.add(o, `${o}/keep.js`, "Script");
    }
    // window 2 over the 3 flows that touched this origin: the flow-1-only sighting of old.js
    // has slid out, while keep.js's two most-recent sightings still qualify.
    expect(list.get(o).map((a) => a.url)).toEqual([`${o}/keep.js`]);
  });

  test("evicts the oldest origin beyond maxOrigins", () => {
    const list = new WarmAssetList(600, 2, 4, 0.5);
    list.nextFlow();
    list.add("http://one.test", "http://one.test/x.js", "Script");
    list.add("http://two.test", "http://two.test/x.js", "Script");
    list.add("http://three.test", "http://three.test/x.js", "Script");
    expect(list.get("http://one.test")).toEqual([]);
    expect(list.get("http://two.test").map((a) => a.url)).toEqual(["http://two.test/x.js"]);
    expect(list.get("http://three.test").map((a) => a.url)).toEqual(["http://three.test/x.js"]);
  });

  test("evicts the oldest asset beyond maxPerOrigin", () => {
    const list = new WarmAssetList(2, 4, 4, 0.5);
    const o = "http://a.test";
    list.nextFlow();
    for (const n of ["1", "2", "3"]) list.add(o, `${o}/${n}.js`, "Script");
    expect(list.get(o).map((a) => a.url)).toEqual([`${o}/2.js`, `${o}/3.js`]);
  });

  test("caps output at maxWarm and orders by sightings", () => {
    const list = new WarmAssetList(600, 4, 4, 0.5, 2);
    const o = "http://a.test";
    for (let f = 0; f < 4; f++) {
      list.nextFlow();
      list.add(o, `${o}/hot.js`, "Script");
      if (f < 3) list.add(o, `${o}/warm.js`, "Script");
      if (f < 2) list.add(o, `${o}/cold.js`, "Script");
    }
    expect(list.get(o).map((a) => a.url)).toEqual([`${o}/hot.js`, `${o}/warm.js`]);
  });

  test("varies flag propagates to the output", () => {
    const list = new WarmAssetList();
    list.nextFlow();
    list.add("http://a.test", "http://a.test/x.js", "Script", true);
    expect(list.get("http://a.test")[0]?.varies).toBe(true);
  });
});

describe("warm document embedding boundaries", () => {
  test("urls cannot break out of the script element", () => {
    const { html } = buildWarmDocument([
      {
        url: "http://a.test/x</script><script>alert(1)</script>.js",
        type: "Script",
        varies: false,
      },
    ]);
    expect(html).not.toContain("</script><script>");
    expect(html.match(/<script/g)?.length).toBe(1);
  });

  test("empty asset list still resolves", () => {
    const { html, identity } = buildWarmDocument([]);
    expect(html).toContain("const list = [];");
    expect(identity).toBe(true);
  });
});
