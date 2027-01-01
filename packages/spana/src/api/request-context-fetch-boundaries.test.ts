import { describe, expect, test } from "bun:test";
import { createRequestContext, type ApiResponse } from "./request-context.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function harness(handler: (req: CapturedRequest) => Response) {
  const requests: CapturedRequest[] = [];
  const fetchFn = uncheckedCast<typeof fetch>(
    async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : uncheckedCast<Request>(input).url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const body = typeof init?.body === "string" ? init.body : undefined;
      const captured: CapturedRequest = {
        url,
        method: init?.method ?? "GET",
        headers,
        body,
      };
      requests.push(captured);
      return handler(captured);
    },
  );
  return { requests, ctx: createRequestContext({ fetchFn }) };
}

function jsonResponse(
  payload: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
) {
  return new Response(JSON.stringify(payload), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

describe("query param encoding boundaries", () => {
  test("params object serializes strings, numbers and booleans; undefined keys dropped", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    await ctx.get("https://api.test/x", {
      params: { s: "a b", n: 3, b: true, skip: undefined },
    });
    const url = new URL(requests[0]!.url);
    expect(url.searchParams.get("s")).toBe("a b");
    expect(url.searchParams.get("n")).toBe("3");
    expect(url.searchParams.get("b")).toBe("true");
    expect(url.searchParams.has("skip")).toBe(false);
  });

  test("query alias encodes identically to params", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    await ctx.get("https://api.test/x", { query: { q: "z" } });
    expect(new URL(requests[0]!.url).searchParams.get("q")).toBe("z");
  });

  test("URLSearchParams params pass through including repeated keys", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    const params = new URLSearchParams();
    params.append("tag", "a");
    params.append("tag", "b");
    await ctx.get("https://api.test/x", { params });
    expect(new URL(requests[0]!.url).searchParams.getAll("tag")).toEqual(["a", "b"]);
  });
});

describe("body serialization boundaries", () => {
  test("object data serializes as JSON with the right content type", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    await ctx.post("https://api.test/x", { data: { a: 1 } });
    expect(requests[0]!.body).toBe('{"a":1}');
    expect(requests[0]!.headers["content-type"]).toContain("application/json");
  });

  test("positional body argument serializes identically", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    await ctx.post("https://api.test/x", { a: 2 });
    expect(requests[0]!.body).toBe('{"a":2}');
  });

  test("an options-shaped positional object is treated as options, not body", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    await ctx.post("https://api.test/x", uncheckedCast<never>({ timeout: 5000 }));
    expect(requests[0]!.body).toBeUndefined();
  });

  test("explicit data in third argument wins over positional body", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    await ctx.post("https://api.test/x", { positional: true }, { data: { explicit: true } });
    expect(requests[0]!.body).toBe('{"explicit":true}');
  });

  test("form encodes as url-encoded with the form content type", async () => {
    const { requests, ctx } = harness(() => jsonResponse({}));
    await ctx.post("https://api.test/x", { form: { user: "a b", n: 5 } });
    expect(requests[0]!.headers["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(requests[0]!.body).toContain("user=a+b");
    expect(requests[0]!.body).toContain("n=5");
  });
});

describe("header merging boundaries", () => {
  test("per-request headers override defaults case-insensitively", async () => {
    const requestsSeen: string[] = [];
    const fetchFn = uncheckedCast<typeof fetch>(async (_input: unknown, init?: RequestInit) => {
      requestsSeen.push(new Headers(init?.headers).get("x-token") ?? "missing");
      return jsonResponse({});
    });
    const ctx2 = createRequestContext({ fetchFn, extraHTTPHeaders: { "X-Token": "default" } });
    await ctx2.get("https://api.test/x");
    await ctx2.get("https://api.test/x", { headers: { "x-TOKEN": "override" } });
    expect(requestsSeen).toEqual(["default", "override"]);
  });
});

describe("response semantics boundaries", () => {
  test("json responses parse eagerly into data", async () => {
    const { ctx } = harness(() => jsonResponse({ hello: "world" }));
    const res = await ctx.get<{ hello: string }>("https://api.test/x");
    expect(res.data).toEqual({ hello: "world" });
    expect(res.ok).toBe(true);
  });

  test("binary content types never parse into data", async () => {
    const { ctx } = harness(
      () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
    );
    const res = await ctx.get("https://api.test/x");
    expect(res.data).toBeUndefined();
    expect(Array.from(await res.body())).toEqual([1, 2, 3]);
  });

  test("dispose invalidates every further read", async () => {
    const { ctx } = harness(() => jsonResponse({ a: 1 }));
    const res: ApiResponse = await ctx.get("https://api.test/x");
    await res.dispose();
    expect(await rejectionOf(res.text())).toBe("Response has been disposed");
    expect(await rejectionOf(res.body())).toBe("Response has been disposed");
  });

  test("failOnStatusCode rejects on error statuses with the status in the message", async () => {
    const { ctx } = harness(() => jsonResponse({ err: 1 }, { status: 404 }));
    const plain = await ctx.get("https://api.test/x");
    expect(plain.status).toBe(404);
    const message = await rejectionOf(ctx.get("https://api.test/x", { failOnStatusCode: true }));
    expect(message).toContain("404");
  });
});

describe("redirect handling boundaries", () => {
  test("follows redirects manually and reports the final response", async () => {
    const { requests, ctx } = harness((req) => {
      if (req.url === "https://api.test/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://api.test/end" },
        });
      }
      return jsonResponse({ arrived: true });
    });
    const res = await ctx.get<{ arrived: boolean }>("https://api.test/start");
    expect(res.data).toEqual({ arrived: true });
    expect(requests.map((r) => r.url)).toEqual(["https://api.test/start", "https://api.test/end"]);
  });

  test("maxRedirects 0 disables following entirely", async () => {
    const { requests, ctx } = harness(
      () => new Response(null, { status: 302, headers: { location: "https://api.test/end" } }),
    );
    const res = await ctx.get("https://api.test/start", { maxRedirects: 0 });
    expect(res.status).toBe(302);
    expect(requests).toHaveLength(1);
  });

  test("303 converts POST to GET and drops the body", async () => {
    const { requests, ctx } = harness((req) => {
      if (req.url.endsWith("/submit")) {
        return new Response(null, { status: 303, headers: { location: "https://api.test/done" } });
      }
      return jsonResponse({});
    });
    await ctx.post("https://api.test/submit", { data: { x: 1 } });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.method).toBe("GET");
    expect(requests[1]!.body).toBeUndefined();
  });

  test("307 preserves the method", async () => {
    const { requests, ctx } = harness((req) => {
      if (req.url.endsWith("/submit")) {
        return new Response(null, { status: 307, headers: { location: "https://api.test/next" } });
      }
      return jsonResponse({});
    });
    await ctx.post("https://api.test/submit", { data: { x: 1 } });
    expect(requests[1]!.method).toBe("POST");
  });
});

describe("storageState round-trip boundaries", () => {
  test("seeded cookies are sent on matching requests and reported in storageState", async () => {
    const { requests } = harness(() => jsonResponse({}));
    const seeded = createRequestContext({
      fetchFn: uncheckedCast<typeof fetch>(async (input: unknown, init?: RequestInit) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          headers[k] = v;
        });
        requests.push({
          url: typeof input === "string" ? input : String(input),
          method: init?.method ?? "GET",
          headers,
          body: undefined,
        });
        return jsonResponse({});
      }),
      storageState: {
        cookies: [{ name: "seed", value: "s1", url: "https://api.test/", path: "/" }],
      },
    });
    await seeded.get("https://api.test/x");
    expect(requests[0]!.headers["cookie"]).toBe("seed=s1");
    const state = await seeded.storageState();
    expect(state.cookies.some((c) => c.name === "seed" && c.value === "s1")).toBe(true);
  });

  test("Set-Cookie responses populate the jar for later requests", async () => {
    const calls: Array<string | null> = [];
    const fetchFn = uncheckedCast<typeof fetch>(async (_input: unknown, init?: RequestInit) => {
      calls.push(new Headers(init?.headers).get("cookie"));
      if (calls.length === 1) {
        return new Response("ok", {
          status: 200,
          headers: { "set-cookie": "fresh=newval; Path=/" },
        });
      }
      return jsonResponse({});
    });
    const ctx = createRequestContext({ fetchFn });
    await ctx.get("https://api.test/x");
    await ctx.get("https://api.test/y");
    expect(calls[0]).toBeNull();
    expect(calls[1]).toContain("fresh=newval");
  });

  test("dispose clears the jar", async () => {
    const ctx = createRequestContext({
      fetchFn: uncheckedCast<typeof fetch>(
        async () => new Response("ok", { status: 200, headers: { "set-cookie": "x=1; Path=/" } }),
      ),
    });
    await ctx.get("https://api.test/x");
    await ctx.dispose();
    expect(await rejectionOf(ctx.storageState())).toBe("Request context has been disposed");
    expect(await rejectionOf(ctx.get("https://api.test/x"))).toBe(
      "Request context has been disposed",
    );
  });
});
