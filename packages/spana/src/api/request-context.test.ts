import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { createPromiseApp } from "./app.js";
import { createPromiseExpect } from "./expect.js";
import { createApiFixture, createFlowWithFixtures } from "./fixtures.js";
import type { FlowContext } from "./flow.js";
import {
  CookieJar,
  cookieMatchesUrl,
  createRequestContext,
  extractRawSetCookies,
  parseSetCookieHeader,
  splitSetCookieHeader,
} from "./request-context.js";
import type { BrowserCookie, RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import { rejectionOf } from "../testing/rejection-of.js";
import type { StepRecorder } from "../core/step-recorder.js";

function toFetchFn(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => handler(input, init),
    {
      preconnect: fetch.preconnect,
    },
  );
}

function makeStepRecorderStub(): { recorder: StepRecorder; commands: string[] } {
  const commands: string[] = [];
  const recorder: StepRecorder = {
    async runStep<A>(command: string, action: () => Promise<A>) {
      commands.push(command);
      return action();
    },
    async runScreenshotStep<A>(_command: string, action: () => Promise<A>) {
      return action();
    },
    getSteps: () => [],
  };
  return { recorder, commands };
}

function makeCookieFlowContext(initialCookies: BrowserCookie[] = []): {
  ctx: FlowContext;
  cookies: BrowserCookie[];
} {
  const cookies: BrowserCookie[] = [...initialCookies];
  const stubDriver: RawDriverService = {
    dumpHierarchy: Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "stub",
      name: "stub",
      isEmulator: true,
      screenWidth: 1280,
      screenHeight: 720,
      driverType: "cdp",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    getUrl: () => Effect.succeed("http://app.local/dashboard"),
    getCookies: () => Effect.succeed([...cookies]),
    setCookies: (incoming) =>
      Effect.sync(() => {
        for (const c of incoming) {
          const idx = cookies.findIndex((existing) => existing.name === c.name);
          if (idx >= 0) cookies[idx] = c;
          else cookies.push(c);
        }
      }),
    evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
  };
  const coordCfg = {
    parse: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [] }),
  };
  const app = createPromiseApp(stubDriver, "http://app.local", coordCfg, undefined, {
    platform: "web",
  });
  return {
    cookies,
    ctx: {
      app,
      expect: createPromiseExpect(stubDriver, coordCfg),
      platform: "web",
      workerIndex: 0,
      parallelIndex: 0,
      sessions: { open: () => Promise.reject(new Error("unused")) },
      skip: () => {
        throw new Error("skip");
      },
    },
  };
}

describe("request-context: RFC 6265 cookie parsing & matching", () => {
  test("splitSetCookieHeader preserves commas inside Expires attributes", () => {
    const combined =
      "a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/; HttpOnly, b=2; Max-Age=60; SameSite=Lax, c=3; Expires=Thu, 01 Dec 2099 16:00:00 GMT";
    expect(splitSetCookieHeader(combined)).toEqual([
      "a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/; HttpOnly",
      "b=2; Max-Age=60; SameSite=Lax",
      "c=3; Expires=Thu, 01 Dec 2099 16:00:00 GMT",
    ]);
  });

  test("extractRawSetCookies falls back cleanly when getSetCookie is absent", () => {
    const headers = new Headers();
    headers.set(
      "set-cookie",
      "sid=abc; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/, theme=dark; Path=/",
    );
    const fakeHeaders = new Proxy(headers, {
      get(target, prop) {
        if (prop === "getSetCookie") return undefined;
        const val: unknown = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    expect(extractRawSetCookies(fakeHeaders)).toEqual([
      "sid=abc; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/",
      "theme=dark; Path=/",
    ]);
  });

  test("parseSetCookieHeader gives Max-Age precedence over Expires regardless of order", () => {
    const origin = new URL("https://app.example.com/login");
    const expiredByMaxAge = parseSetCookieHeader(
      "sid=dead; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/",
      origin,
    );
    expect(expiredByMaxAge?.expires).toBe(0);

    const expiredFirst = parseSetCookieHeader(
      "sid=live; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=300; Path=/; Secure; HttpOnly; SameSite=Strict",
      origin,
    );
    expect(expiredFirst?.secure).toBe(true);
    expect(expiredFirst?.httpOnly).toBe(true);
    expect(expiredFirst?.sameSite).toBe("Strict");
    expect((expiredFirst?.expires ?? 0) > Math.floor(Date.now() / 1000)).toBe(true);
  });

  test("cookieMatchesUrl enforces domain, subdomain, path, Secure, and expiry rules", () => {
    const nowSec = 1_700_000_000;

    // Host-only cookie
    const hostOnly: BrowserCookie = { name: "h", value: "1", domain: "example.com", path: "/" };
    expect(cookieMatchesUrl(hostOnly, new URL("https://example.com/"), nowSec)).toBe(true);
    expect(cookieMatchesUrl(hostOnly, new URL("https://sub.example.com/"), nowSec)).toBe(false);

    // Explicit Domain cookie (leading dot)
    const domainCookie: BrowserCookie = {
      name: "d",
      value: "2",
      domain: ".example.com",
      path: "/",
    };
    expect(cookieMatchesUrl(domainCookie, new URL("https://example.com/"), nowSec)).toBe(true);
    expect(cookieMatchesUrl(domainCookie, new URL("https://api.example.com/"), nowSec)).toBe(true);
    expect(cookieMatchesUrl(domainCookie, new URL("https://evil-example.com/"), nowSec)).toBe(
      false,
    );

    // IP literal must not subdomain-match (e.g. .0.0.1 must not match 127.0.0.1)
    const ipCookie: BrowserCookie = { name: "ip", value: "1", domain: ".127.0.0.1", path: "/" };
    expect(cookieMatchesUrl(ipCookie, new URL("http://127.0.0.1/"), nowSec)).toBe(true);
    const suffixIpCookie: BrowserCookie = { name: "ip2", value: "1", domain: ".0.0.1", path: "/" };
    expect(cookieMatchesUrl(suffixIpCookie, new URL("http://127.0.0.1/"), nowSec)).toBe(false);

    // Path boundary check
    const pathCookie: BrowserCookie = {
      name: "p",
      value: "1",
      domain: "example.com",
      path: "/admin",
    };
    expect(cookieMatchesUrl(pathCookie, new URL("https://example.com/admin"), nowSec)).toBe(true);
    expect(cookieMatchesUrl(pathCookie, new URL("https://example.com/admin/users"), nowSec)).toBe(
      true,
    );
    expect(cookieMatchesUrl(pathCookie, new URL("https://example.com/administrator"), nowSec)).toBe(
      false,
    );

    // Secure flag check
    const secureCookie: BrowserCookie = {
      name: "s",
      value: "1",
      domain: "example.com",
      path: "/",
      secure: true,
    };
    expect(cookieMatchesUrl(secureCookie, new URL("https://example.com/"), nowSec)).toBe(true);
    expect(cookieMatchesUrl(secureCookie, new URL("http://example.com/"), nowSec)).toBe(false);

    // Expiry check
    const expiredCookie: BrowserCookie = {
      name: "e",
      value: "1",
      domain: "example.com",
      path: "/",
      expires: nowSec - 1,
    };
    expect(cookieMatchesUrl(expiredCookie, new URL("https://example.com/"), nowSec)).toBe(false);
  });

  test("CookieJar prefers longer path matches and deletes cookies on Max-Age=0", () => {
    const jar = new CookieJar();
    const origin = new URL("https://app.example.com/");
    const h1 = new Headers();
    h1.append("set-cookie", "token=root; Path=/");
    h1.append("set-cookie", "token=admin; Path=/admin");
    jar.setFromHeaders(h1, origin);

    expect(jar.getMatching(new URL("https://app.example.com/admin/settings"))[0]?.value).toBe(
      "admin",
    );
    expect(jar.getMatching(new URL("https://app.example.com/home"))[0]?.value).toBe("root");

    const h2 = new Headers();
    h2.append("set-cookie", "token=; Path=/admin; Max-Age=0");
    jar.setFromHeaders(h2, origin);
    expect(jar.getMatching(new URL("https://app.example.com/admin/settings"))[0]?.value).toBe(
      "root",
    );
  });
});

describe("request-context: createRequestContext", () => {
  test("supports params, JSON/string/Uint8Array data, form, multipart, headers(), headersArray(), body(), and dispose()", async () => {
    const seen: Array<{ url: string; method: string; contentType: string; bodyText: string }> = [];
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const ctx = createRequestContext({
      baseURL: "http://service.local",
      extraHTTPHeaders: { "x-default": "yes" },
      fetchFn: toFetchFn(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        let bodyText = "";
        if (typeof init?.body === "string") {
          bodyText = init.body;
        } else if (init?.body instanceof Uint8Array) {
          bodyText = `bytes:${init.body.byteLength}`;
        } else if (init?.body instanceof FormData) {
          const entries: string[] = [];
          for (const [k, v] of init.body.entries()) {
            const val: unknown = v;
            if (typeof val === "string") {
              entries.push(`${k}=${val}`);
            } else if (val instanceof File) {
              entries.push(`${k}=file:${val.name}:${val.size}`);
            } else if (val instanceof Blob) {
              entries.push(`${k}=blob:${val.size}`);
            }
          }
          bodyText = entries.join("&");
        }
        seen.push({
          url,
          method: init?.method ?? "GET",
          contentType: headers.get("content-type") ?? "",
          bodyText,
        });
        if (url.includes("/binary")) {
          return new Response(pngBytes, {
            status: 200,
            headers: { "content-type": "image/png", "x-one": "1" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json", "x-echo": "ok" },
        });
      }),
    });

    await ctx.get("/search", { params: { q: "spana", page: 2, skip: undefined } });
    expect(seen[0]?.url).toBe("http://service.local/search?q=spana&page=2");

    await ctx.post("/json", { data: { hello: "world" } });
    expect(seen[1]?.contentType).toBe("application/json");
    expect(seen[1]?.bodyText).toBe('{"hello":"world"}');

    await ctx.post("/raw-text", { data: "plain body", headers: { "content-type": "text/plain" } });
    expect(seen[2]?.contentType).toBe("text/plain");
    expect(seen[2]?.bodyText).toBe("plain body");

    await ctx.post("/bytes", { data: new Uint8Array([1, 2, 3, 4]) });
    expect(seen[3]?.bodyText).toBe("bytes:4");

    await ctx.post("/form", { form: { user: "alice", remember: true } });
    expect(seen[4]?.contentType).toBe("application/x-www-form-urlencoded");
    expect(seen[4]?.bodyText).toBe("user=alice&remember=true");

    await ctx.post("/upload", {
      multipart: {
        title: "doc",
        file: { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("abc") },
      },
    });
    expect(seen[5]?.bodyText).toBe("title=doc&file=file:a.txt:3");

    const binRes = await ctx.get("/binary");
    expect(binRes.ok).toBe(true);
    expect(binRes.status).toBe(200);
    expect(binRes.headers()["content-type"]).toBe("image/png");
    expect(binRes.headersArray()).toContainEqual({ name: "x-one", value: "1" });
    expect(Array.from(await binRes.body())).toEqual(Array.from(pngBytes));
    await binRes.dispose();
    expect(await rejectionOf(binRes.body())).toContain("disposed");

    const headRes = await ctx.head("/health");
    expect(headRes.ok).toBe(true);
    expect(seen[7]?.method).toBe("HEAD");

    await ctx.dispose();
    expect(await rejectionOf(ctx.get("/after-dispose"))).toContain("disposed");
  });

  test("enforces failOnStatusCode, standalone cookie jar persistence, storageState(), explicit Cookie override, and StepRecorder", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/login") {
          const headers = new Headers({ "content-type": "application/json" });
          headers.append("set-cookie", "sid=standalone-123; HttpOnly; Path=/");
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: [...headers] });
        }
        if (url.pathname === "/redirect") {
          const headers = new Headers({ location: "/whoami" });
          headers.append("set-cookie", "hop=yes; Path=/");
          return new Response(null, { status: 302, headers: [...headers] });
        }
        if (url.pathname === "/whoami") {
          return Response.json({ cookie: req.headers.get("cookie") ?? "" });
        }
        if (url.pathname === "/missing") {
          return new Response("nope", { status: 404, statusText: "Not Found" });
        }
        return new Response("ok", { status: 200 });
      },
    });

    try {
      const { recorder, commands } = makeStepRecorderStub();
      const ctx = createRequestContext({
        baseURL: server.url.toString(),
        storageState: {
          cookies: [],
          origins: [{ origin: server.url.origin, localStorage: [{ name: "k", value: "v" }] }],
        },
        stepRecorder: recorder,
      });

      const login = await ctx.post<{ ok: boolean }>("/login", { data: { user: "alice" } });
      expect(login.ok).toBe(true);
      expect(await login.json()).toEqual({ ok: true });

      const who = await ctx.get<{ cookie: string }>("/whoami");
      expect(await who.json()).toEqual({ cookie: "sid=standalone-123" });

      // Explicit Cookie header overrides automatic jar cookies
      const overridden = await ctx.get<{ cookie: string }>("/whoami", {
        headers: { Cookie: "manual=override" },
      });
      expect(await overridden.json()).toEqual({ cookie: "manual=override" });

      // Follow redirect and capture Set-Cookie across hops
      const redir = await ctx.get<{ cookie: string }>("/redirect");
      expect(redir.data.cookie).toContain("hop=yes");
      expect(redir.data.cookie).toContain("sid=standalone-123");

      // storageState preserves cookies and seeded origins
      const state = await ctx.storageState();
      expect(state.cookies.some((c) => c.name === "sid" && c.value === "standalone-123")).toBe(
        true,
      );
      expect(state.cookies.some((c) => c.name === "hop" && c.value === "yes")).toBe(true);
      expect(state.origins).toEqual([
        { origin: server.url.origin, localStorage: [{ name: "k", value: "v" }] },
      ]);

      // failOnStatusCode throws on 404
      expect(await rejectionOf(ctx.get("/missing", { failOnStatusCode: true }))).toContain("404");

      expect(commands).toEqual([
        "request.POST(/login)",
        "request.GET(/whoami)",
        "request.GET(/whoami)",
        "request.GET(/redirect)",
        "request.GET(/missing)",
      ]);

      await ctx.dispose();
    } finally {
      await server.stop(true);
    }
  });

  test("createApiFixture shares browser auth cookies by default and respects shareBrowserAuth: false", async () => {
    const receivedCookies: string[] = [];
    const fetchFn = toFetchFn(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      receivedCookies.push(new Headers(init?.headers).get("cookie") ?? "");
      if (url.endsWith("/login")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "api_sid=shared-999; Path=/",
          },
        });
      }
      return Response.json({ ok: true });
    });

    const sharedFlow = createFlowWithFixtures({
      fixtures: {
        api: createApiFixture({ baseUrl: "http://app.local/api", fetchFn }),
      },
    });
    const { ctx: sharedCtx, cookies } = makeCookieFlowContext();
    await sharedFlow("shared auth", async ({ api }) => {
      await api.post("/login", { user: "alice" });
      await api.get("/me");
    }).fn(sharedCtx);

    expect(cookies.some((c) => c.name === "api_sid" && c.value === "shared-999")).toBe(true);
    expect(receivedCookies[1]).toBe("api_sid=shared-999");

    const isolatedFlow = createFlowWithFixtures({
      fixtures: {
        api: createApiFixture({
          baseUrl: "http://app.local/api",
          fetchFn,
          shareBrowserAuth: false,
        }),
      },
    });
    const { ctx: isolatedCtx, cookies: isolatedCookies } = makeCookieFlowContext([
      { name: "browser_only", value: "keep-out", url: "http://app.local/", path: "/" },
    ]);
    await isolatedFlow("isolated auth", async ({ api }) => {
      await api.get("/me");
    }).fn(isolatedCtx);

    expect(receivedCookies[2]).toBe("");
    expect(isolatedCookies).toHaveLength(1);
  });

  test("backward compatibility: res.headers supports both res.headers() and Fetch Headers methods, and 2-arg post(url, body) sends JSON body", async () => {
    let seenBody = "";
    const ctx = createRequestContext({
      baseURL: "http://app.local",
      fetchFn: toFetchFn(async (_input, init) => {
        seenBody = typeof init?.body === "string" ? init.body : "";
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-cache",
            "x-custom": "hello",
          },
        });
      }),
    });

    const res = await ctx.post("/api/tts", { text: "Hello, world!" });
    expect(JSON.parse(seenBody)).toEqual({ text: "Hello, world!" });

    // Playwright-style headers() call
    expect(res.headers()["cache-control"]).toBe("no-cache");
    expect(res.headers()["x-custom"]).toBe("hello");

    // Fetch Headers backward-compatible methods (.get, .has, .forEach, iteration)
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.has("x-custom")).toBe(true);
    const seen = new Map<string, string>();
    res.headers.forEach((v, k) => {
      seen.set(k.toLowerCase(), v);
    });
    expect(seen.get("x-custom")).toBe("hello");
    expect(
      Array.from(res.headers).some(([k, v]) => k === "cache-control" && v === "no-cache"),
    ).toBe(true);
  });
  test("non-finite redirect limits fall back to the default cap", async () => {
    for (const maxRedirects of [Number.NaN, Infinity, -Infinity]) {
      let hops = 0;
      const ctx = createRequestContext({
        baseURL: "https://example.test/",
        maxRedirects,
        fetchFn: toFetchFn(() => {
          hops++;
          return new Response(null, { status: 302, headers: { location: "/loop" } });
        }),
      });

      const res = await ctx.get("/loop");
      expect(res.status).toBe(302);
      expect(hops).toBe(11);
      await ctx.dispose();
    }
  });
});
