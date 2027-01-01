import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { createRequestContext } from "./request-context.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";

function ctxReturning(response: Response) {
  const fetchFn = uncheckedCast<typeof fetch>(async () => response.clone());
  return createRequestContext({ fetchFn });
}

function responseWith(body: string, headers: Record<string, string>, status = 200): Response {
  return new Response(body, { status, headers });
}

describe("response header map boundaries", () => {
  test("header names are lowercased in the callable map", async () => {
    const ctx = ctxReturning(responseWith("x", { "X-CUSTOM-Header": "v1" }));
    const res = await ctx.get("https://api.test/x");
    const map = res.headers();
    expect(map["x-custom-header"]).toBe("v1");
  });

  test("headersArray preserves every entry with name and value", async () => {
    const ctx = ctxReturning(responseWith("x", { "x-one": "1", "x-two": "2" }));
    const res = await ctx.get("https://api.test/x");
    const names = res.headersArray().map((e) => e.name);
    expect(names).toContain("x-one");
    expect(names).toContain("x-two");
  });

  test("repeated set-cookie entries join with newline in the map", async () => {
    const headers = new Headers();
    headers.append("set-cookie", "a=1");
    headers.append("set-cookie", "b=2");
    const fetchFn = uncheckedCast<typeof fetch>(
      async () => new Response("x", { status: 200, headers: Array.from(headers.entries()) }),
    );
    const ctx = createRequestContext({ fetchFn });
    const res = await ctx.get("https://api.test/x");
    const map = res.headers();
    expect(map["set-cookie"]).toContain("a=1");
    expect(map["set-cookie"]).toContain("b=2");
    const setCookieEntries = res.headersArray().filter((e) => e.name === "set-cookie");
    expect(setCookieEntries.length).toBeGreaterThanOrEqual(1);
  });
});

describe("content-type body parsing boundaries", () => {
  test("application/json parses valid JSON into data", async () => {
    const ctx = ctxReturning(responseWith('{"k":7}', { "content-type": "application/json" }));
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toEqual({ k: 7 });
  });

  test("malformed JSON under a JSON content type falls back to raw text", async () => {
    const ctx = ctxReturning(responseWith("{broken", { "content-type": "application/json" }));
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toBe("{broken");
  });

  test("+json suffix types parse as JSON", async () => {
    const ctx = ctxReturning(
      responseWith('{"k":1}', { "content-type": "application/problem+json" }),
    );
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toEqual({ k: 1 });
  });

  test("object-shaped bodies are sniffed as JSON even without a JSON content type", async () => {
    const ctx = ctxReturning(responseWith('  {"sniffed":true}', { "content-type": "text/plain" }));
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toEqual({ sniffed: true });
  });

  test("array-shaped bodies are sniffed as JSON too", async () => {
    const ctx = ctxReturning(responseWith("[1,2]", { "content-type": "text/plain" }));
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toEqual([1, 2]);
  });

  test("plain text stays text", async () => {
    const ctx = ctxReturning(responseWith("hello world", { "content-type": "text/plain" }));
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toBe("hello world");
  });

  test("json() rejects on malformed JSON even when data fell back to text", async () => {
    const ctx = ctxReturning(responseWith("{broken", { "content-type": "application/json" }));
    const res = await ctx.get("https://api.test/x");
    const message = await rejectionOf(res.json());
    expect(message.length).toBeGreaterThan(0);
  });

  test("binary prefix matching is case-insensitive and charset tolerant", async () => {
    const ctx = ctxReturning(responseWith("junk", { "content-type": "IMAGE/PNG; charset=binary" }));
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toBeUndefined();
  });

  test("non-binary non-json types never suppress text parsing", async () => {
    const ctx = ctxReturning(responseWith("plain", { "content-type": "text/html" }));
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toBe("plain");
  });
});

describe("multipart body encoding boundaries", () => {
  test("multipart record encodes fields with a boundary content type", async () => {
    const bodies: Array<{ contentType: string | null; text: string }> = [];
    const fetchFn = uncheckedCast<typeof fetch>(async (_input: unknown, init?: RequestInit) => {
      const contentType = new Headers(init?.headers).get("content-type");
      const text = typeof init?.body === "string" ? init.body : "";
      if (init?.body instanceof FormData) {
        const parts: string[] = [];
        init.body.forEach((value, key) => {
          parts.push(`${key}=${typeof value === "string" ? value : "[file]"}`);
        });
        bodies.push({ contentType, text: parts.join("&") });
      } else {
        bodies.push({ contentType, text });
      }
      return responseWith("ok", {});
    });
    const ctx = createRequestContext({ fetchFn });
    await ctx.post("https://api.test/x", {
      multipart: { field: "value", count: 3, flag: true },
    });
    expect(bodies[0]!.text).toContain("field=value");
    expect(bodies[0]!.text).toContain("count=3");
    expect(bodies[0]!.text).toContain("flag=true");
    // The implementation strips explicit content-type so fetch generates the boundary itself.
    expect(bodies[0]!.contentType).toBeNull();
  });

  test("multipart strips even an explicit user content-type", async () => {
    const seen: Array<string | null> = [];
    const fetchFn = uncheckedCast<typeof fetch>(async (_input: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("content-type"));
      return responseWith("ok", {});
    });
    const ctx = createRequestContext({ fetchFn });
    await ctx.post("https://api.test/x", {
      headers: { "content-type": "text/plain" },
      multipart: { f: "v" },
    });
    expect(seen[0]).toBeNull();
  });

  test("302 converts POST to GET like 303 does", async () => {
    const methods: string[] = [];
    const fetchFn = uncheckedCast<typeof fetch>(async (input: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      const url = typeof input === "string" ? input : "";
      if (url.endsWith("/submit")) {
        return new Response(null, { status: 302, headers: { location: "https://api.test/next" } });
      }
      return responseWith("ok", {});
    });
    const ctx = createRequestContext({ fetchFn });
    await ctx.post("https://api.test/submit", { data: { x: 1 } });
    expect(methods).toEqual(["POST", "GET"]);
  });

  test("302 keeps non-POST methods unchanged", async () => {
    const methods: string[] = [];
    const fetchFn = uncheckedCast<typeof fetch>(async (input: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      const url = typeof input === "string" ? input : "";
      if (url.endsWith("/start")) {
        return new Response(null, { status: 302, headers: { location: "https://api.test/next" } });
      }
      return responseWith("ok", {});
    });
    const ctx = createRequestContext({ fetchFn });
    await ctx.get("https://api.test/start");
    expect(methods).toEqual(["GET", "GET"]);
  });
});

describe("request context robustness laws", () => {
  test("storageState round-trips never throw for arbitrary cookie values", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/),
        fc.stringMatching(/^[a-z0-9]{0,12}$/),
        (name, value) => {
          const ctx = createRequestContext({
            storageState: {
              cookies: [{ name, value, url: "https://api.test/", path: "/" }],
            },
            fetchFn: uncheckedCast<typeof fetch>(async () => responseWith("ok", {})),
          });
          return ctx.storageState().then((state) => {
            expect(state.cookies.length).toBeGreaterThanOrEqual(0);
          });
        },
      ),
      { numRuns: 20 },
    );
  });
});
