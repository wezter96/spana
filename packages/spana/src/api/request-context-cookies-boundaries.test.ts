import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  parseSetCookieHeader,
  splitSetCookieHeader,
  cookieMatchesUrl,
  CookieJar,
} from "./request-context.js";
import type { BrowserCookie } from "../drivers/raw-driver.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

const ORIGIN = new URL("https://example.com/app/page");

function cookie(overrides: Record<string, unknown> = {}): BrowserCookie {
  const base: Record<string, unknown> = { name: "sid", value: "v", path: "/" };
  if (!overrides["domain"]) base["url"] = "https://example.com/";
  return uncheckedCast<BrowserCookie>({ ...base, ...overrides });
}

describe("parseSetCookieHeader rejection boundaries", () => {
  test("empty, equals-less, and empty-name headers parse to null", () => {
    expect(parseSetCookieHeader("", ORIGIN)).toBeNull();
    expect(parseSetCookieHeader("noequals", ORIGIN)).toBeNull();
    expect(parseSetCookieHeader("=value", ORIGIN)).toBeNull();
  });

  test("value may be empty and may itself contain equals signs", () => {
    const empty = parseSetCookieHeader("a=", ORIGIN);
    expect(empty?.value).toBe("");
    const jwtish = parseSetCookieHeader("a=x=y=z", ORIGIN);
    expect(jwtish?.value).toBe("x=y=z");
  });

  test("never throws on arbitrary input", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        parseSetCookieHeader(input, ORIGIN);
      }),
    );
  });
});

describe("parseSetCookieHeader attribute semantics", () => {
  test("explicit Domain is normalized lowercase with a leading dot and drops url", () => {
    const parsed = parseSetCookieHeader("a=1; Domain=Example.COM", ORIGIN);
    expect(parsed?.domain).toBe(".example.com");
    expect("url" in (parsed ?? {})).toBe(false);
  });

  test("leading dots in Domain collapse to exactly one", () => {
    const parsed = parseSetCookieHeader("a=1; Domain=..example.com", ORIGIN);
    expect(parsed?.domain).toBe(".example.com");
  });

  test("Path attribute overrides the default root path", () => {
    const parsed = parseSetCookieHeader("a=1; Path=/api", ORIGIN);
    expect(parsed?.path).toBe("/api");
  });

  test("empty Path attribute is ignored", () => {
    const parsed = parseSetCookieHeader("a=1; Path=", ORIGIN);
    expect(parsed?.path).toBe("/");
  });

  test("Secure and HttpOnly flags are set case-insensitively", () => {
    const parsed = parseSetCookieHeader("a=1; secure; HTTPONLY", ORIGIN);
    expect(parsed?.secure).toBe(true);
    expect(parsed?.httpOnly).toBe(true);
  });

  test("known SameSite values map case-insensitively; unknown values are ignored", () => {
    expect(parseSetCookieHeader("a=1; SameSite=LAX", ORIGIN)?.sameSite).toBe("Lax");
    expect(parseSetCookieHeader("a=1; SameSite=strict", ORIGIN)?.sameSite).toBe("Strict");
    expect(parseSetCookieHeader("a=1; SameSite=bogus", ORIGIN)?.sameSite).toBeUndefined();
  });

  test("Max-Age takes precedence over Expires regardless of attribute order", () => {
    const expiresFirst = parseSetCookieHeader(
      "a=1; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Max-Age=10",
      ORIGIN,
    );
    const maxAgeFirst = parseSetCookieHeader(
      "a=1; Max-Age=10; Expires=Wed, 21 Oct 2099 07:28:00 GMT",
      ORIGIN,
    );
    const nowSec = Math.floor(Date.now() / 1000);
    for (const parsed of [expiresFirst, maxAgeFirst]) {
      expect(parsed?.expires).toBeGreaterThanOrEqual(nowSec + 9);
      expect(parsed?.expires).toBeLessThanOrEqual(nowSec + 11);
    }
  });

  test("zero or negative Max-Age produces an already-expired cookie", () => {
    for (const header of ["a=1; Max-Age=0", "a=1; Max-Age=-5"]) {
      expect(parseSetCookieHeader(header, ORIGIN)?.expires).toBe(0);
    }
  });

  test("non-numeric Max-Age is ignored entirely", () => {
    const parsed = parseSetCookieHeader("a=1; Max-Age=abc", ORIGIN);
    expect(parsed?.expires).toBeUndefined();
  });
});

describe("splitSetCookieHeader comma boundaries", () => {
  test("empty and whitespace-only input produce no entries", () => {
    expect(splitSetCookieHeader("")).toEqual([]);
    expect(splitSetCookieHeader("   ")).toEqual([]);
  });

  test("comma inside an Expires date does not split", () => {
    const parts = splitSetCookieHeader("a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT");
    expect(parts).toEqual(["a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT"]);
  });

  test("two cookies split at the real boundary even with an Expires comma", () => {
    const parts = splitSetCookieHeader("a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT, b=2; Path=/");
    expect(parts).toEqual(["a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT", "b=2; Path=/"]);
  });

  test("never throws on arbitrary input and never returns empty strings", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const violations: string[] = [];
        try {
          for (const part of splitSetCookieHeader(input)) {
            if (part.length === 0) violations.push("empty part");
          }
        } catch {
          violations.push("threw");
        }
        expect(violations).toEqual([]);
      }),
    );
  });
});

describe("cookieMatchesUrl RFC 6265 boundaries", () => {
  test("expiry is inclusive of now; -1 means a session cookie that never expires", () => {
    const now = 1_000_000;
    expect(cookieMatchesUrl(cookie({ expires: now }), new URL("https://example.com/"), now)).toBe(
      false,
    );
    expect(
      cookieMatchesUrl(cookie({ expires: now + 1 }), new URL("https://example.com/"), now),
    ).toBe(true);
    expect(cookieMatchesUrl(cookie({ expires: -1 }), new URL("https://example.com/"), now)).toBe(
      true,
    );
  });

  test("secure cookies only match https", () => {
    expect(cookieMatchesUrl(cookie({ secure: true }), new URL("https://example.com/"))).toBe(true);
    expect(cookieMatchesUrl(cookie({ secure: true }), new URL("http://example.com/"))).toBe(false);
  });

  test("dotted domain matches the bare host and subdomains but not lookalikes", () => {
    const c = cookie({ domain: ".example.com" });
    expect(cookieMatchesUrl(c, new URL("https://example.com/"))).toBe(true);
    expect(cookieMatchesUrl(c, new URL("https://sub.example.com/"))).toBe(true);
    expect(cookieMatchesUrl(c, new URL("https://notexample.com/"))).toBe(false);
    expect(cookieMatchesUrl(c, new URL("https://evil-example.com/"))).toBe(false);
    expect(cookieMatchesUrl(c, new URL("https://example.com.evil.org/"))).toBe(false);
  });

  test("dotted domain does not subdomain-match IP literals", () => {
    const c = cookie({ domain: ".0.0.1" });
    expect(cookieMatchesUrl(c, new URL("http://10.0.0.1/"))).toBe(false);
  });

  test("host-only cookies match exactly one host", () => {
    const c = cookie();
    expect(cookieMatchesUrl(c, new URL("https://example.com/"))).toBe(true);
    expect(cookieMatchesUrl(c, new URL("https://sub.example.com/"))).toBe(false);
  });

  test("path matching follows RFC 6265 prefix rules", () => {
    const c = cookie({ path: "/foo" });
    expect(cookieMatchesUrl(c, new URL("https://example.com/foo"))).toBe(true);
    expect(cookieMatchesUrl(c, new URL("https://example.com/foo/bar"))).toBe(true);
    expect(cookieMatchesUrl(c, new URL("https://example.com/foobar"))).toBe(false);
    expect(cookieMatchesUrl(c, new URL("https://example.com/"))).toBe(false);
    const slash = cookie({ path: "/foo/" });
    expect(cookieMatchesUrl(slash, new URL("https://example.com/foo"))).toBe(false);
    expect(cookieMatchesUrl(slash, new URL("https://example.com/foo/x"))).toBe(true);
  });
});

describe("CookieJar lifecycle boundaries", () => {
  test("round-trips cookies set from headers", () => {
    const jar = new CookieJar();
    const headers = new Headers();
    headers.append("set-cookie", "sid=abc; Path=/");
    jar.setFromHeaders(headers, ORIGIN);
    const matched = jar.getMatching(new URL("https://example.com/"));
    expect(matched.map((c) => `${c.name}=${c.value}`)).toEqual(["sid=abc"]);
  });

  test("setting an already-expired cookie evicts the existing one", () => {
    const jar = new CookieJar();
    jar.setCookie(cookie({ name: "sid", value: "fresh" }));
    jar.setCookie(cookie({ name: "sid", value: "dead", expires: 0 }));
    expect(jar.getMatching(new URL("https://example.com/"))).toEqual([]);
  });

  test("same name on different paths coexists; longer paths sort first", () => {
    const jar = new CookieJar();
    jar.setCookie(cookie({ name: "x", value: "root", path: "/" }));
    jar.setCookie(cookie({ name: "x", value: "deep", path: "/app" }));
    const matched = jar.getMatching(new URL("https://example.com/app/page"));
    expect(matched[0]?.value).toBe("deep");
  });

  test("same name and path overwrites instead of duplicating", () => {
    const jar = new CookieJar();
    jar.setCookie(cookie({ name: "x", value: "old" }));
    jar.setCookie(cookie({ name: "x", value: "new" }));
    expect(jar.getMatching(new URL("https://example.com/"))).toHaveLength(1);
    expect(jar.getMatching(new URL("https://example.com/"))[0]?.value).toBe("new");
  });

  test("expired cookies are lazily evicted on read", () => {
    const jar = new CookieJar();
    jar.setCookie(cookie({ expires: 100 }), 50);
    expect(jar.getAll(50)).toHaveLength(1);
    expect(jar.getAll(100)).toHaveLength(0);
  });

  test("clear empties the jar", () => {
    const jar = new CookieJar();
    jar.setCookie(cookie());
    jar.clear();
    expect(jar.getAll()).toEqual([]);
  });
});
