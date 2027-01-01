import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserMockResponse, BrowserRouteMatcher } from "../drivers/raw-driver.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { uncheckedCast } from "./unchecked-generic.js";
import {
  NetworkReplayCache,
  attachNetworkReplayCache,
  buildNetworkCacheKey,
} from "./network-cache.js";

const tempDirs: string[] = [];

function tempCacheDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-network-cache-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeFetch(body: string, status = 200, contentType?: string): typeof fetch {
  return Object.assign(
    async () =>
      new Response(body, {
        status,
        ...(contentType === undefined ? {} : { headers: { "content-type": contentType } }),
      }),
    { preconnect: fetch.preconnect },
  );
}

function legacyBuildNetworkCacheKey(method: string, url: string): string {
  const normalizedMethod = method.toUpperCase();
  const hash = createHash("sha256").update(`${normalizedMethod} ${url}`).digest("hex").slice(0, 16);
  const slug = url
    .replace(/^https?:\/\//, "")
    .replaceAll(/[^a-zA-Z0-9-_]/g, "_")
    .replaceAll(/_+/g, "_")
    .slice(0, 48);
  return `${normalizedMethod.toLowerCase()}-${slug}-${hash}`;
}

describe("buildNetworkCacheKey", () => {
  test("uses only the method and URL hash so query, fragment, and credential secrets never reach filenames", () => {
    const url = "https://user:pass@api.test/users?token=secret-token#fragment-secret";
    const key = buildNetworkCacheKey("get", url);
    expect(key).toMatch(/^get-[a-f0-9]{16}$/);
    for (const secret of ["secret-token", "fragment-secret", "user", "pass", "api.test"]) {
      expect(key).not.toContain(secret);
    }
  });

  test("normalizes method case while remaining sensitive to method and URL bytes", () => {
    const lower = buildNetworkCacheKey("get", "https://api.test/users");
    const upper = buildNetworkCacheKey("GET", "https://api.test/users");
    expect(lower).toBe(upper);
    expect(upper).toBe("get-b7a9f65daaa73c1d");
    expect(buildNetworkCacheKey("POST", "https://api.test/users")).toBe("post-638b733c9285223f");
    expect(buildNetworkCacheKey("POST", "https://api.test/users")).not.toBe(lower);
    expect(buildNetworkCacheKey("GET", "https://api.test/users?x=1")).not.toBe(lower);
  });
});

describe("NetworkReplayCache", () => {
  test("round-trips entries and returns null for missing or malformed cache files", () => {
    const cacheDir = tempCacheDir();
    const cache = new NetworkReplayCache({ cacheDir });
    const written = cache.set({
      method: "post",
      url: "https://api.test/items",
      status: 201,
      contentType: "application/json",
      headers: { etag: "abc" },
      body: '{"ok":true}',
    });

    expect(written.method).toBe("POST");
    expect(Date.parse(written.recordedAt)).not.toBeNaN();
    expect(cache.get("POST", "https://api.test/items")).toEqual(written);
    expect(cache.get("POST", "https://api.test/missing")).toBeNull();
    writeFileSync(
      join(cacheDir, `${buildNetworkCacheKey("GET", "https://api.test/bad")}.json`),
      "not json",
    );
    expect(cache.get("GET", "https://api.test/bad")).toBeNull();
  });

  test("reads recordings written before hash-only cache keys", () => {
    const cacheDir = tempCacheDir();
    const cache = new NetworkReplayCache({ cacheDir });
    const url = "https://api.test/users?token=existing-recording";
    const legacyKey = legacyBuildNetworkCacheKey("GET", url);
    writeFileSync(
      join(cacheDir, `${legacyKey}.json`),
      JSON.stringify({
        version: 1,
        key: legacyKey,
        method: "GET",
        url,
        status: 200,
        contentType: "application/json",
        body: '{"from":"legacy"}',
        recordedAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    expect(cache.get("GET", url)).toMatchObject({ key: legacyKey, body: '{"from":"legacy"}' });
  });

  test("keeps __proto__ response headers as data and drops non-string header values", () => {
    const cacheDir = tempCacheDir();
    const cache = new NetworkReplayCache({ cacheDir });
    const key = buildNetworkCacheKey("GET", "https://api.test/proto");
    writeFileSync(
      join(cacheDir, `${key}.json`),
      `{"version":1,"key":"${key}","method":"GET","url":"https://api.test/proto","status":200,"contentType":"application/json","headers":{"__proto__":"header-value","good":"yes","bad":7},"body":"{}","recordedAt":"2026-01-01T00:00:00.000Z"}`,
    );

    const entry = cache.get("GET", "https://api.test/proto");
    expect(entry?.headers?.["good"]).toBe("yes");
    expect(entry?.headers?.["bad"]).toBeUndefined();
    expect(Object.hasOwn(entry?.headers ?? {}, "__proto__")).toBe(true);
    expect(entry?.headers?.["__proto__"]).toBe("header-value");
  });

  test("rejects corrupt cached entries with impossible or fractional statuses", () => {
    const cacheDir = tempCacheDir();
    const cache = new NetworkReplayCache({ cacheDir });
    for (const [index, status] of [99, 1000, 200.5].entries()) {
      const url = `https://api.test/status-${index}`;
      const key = buildNetworkCacheKey("GET", url);
      writeFileSync(
        join(cacheDir, `${key}.json`),
        JSON.stringify({
          version: 1,
          key,
          method: "GET",
          url,
          status,
          contentType: "application/json",
          body: "{}",
          recordedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(cache.get("GET", url)).toBeNull();
    }
    for (const [index, status] of [100, 999].entries()) {
      const url = `https://api.test/boundary-${index}`;
      const key = buildNetworkCacheKey("GET", url);
      writeFileSync(
        join(cacheDir, `${key}.json`),
        JSON.stringify({
          version: 1,
          key,
          method: "GET",
          url,
          status,
          contentType: "application/json",
          body: "{}",
          recordedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(cache.get("GET", url)?.status).toBe(status);
    }
  });

  test("strict replay misses reject and auto mode fetches through the injected fetch function", async () => {
    const cache = new NetworkReplayCache({ cacheDir: tempCacheDir() });
    expect(await rejectionOf(cache.resolve("https://api.test/miss", { mode: "replay" }))).toContain(
      "NetworkReplayCache miss in strict replay mode",
    );

    const result = await cache.resolve("https://api.test/live", {
      fetchFn: fakeFetch("live-body", 202, "text/plain"),
    });
    expect(result.source).toBe("network");
    expect(result.entry).toMatchObject({
      status: 202,
      contentType: "text/plain",
      body: "live-body",
    });
    expect((await cache.resolve("https://api.test/live")).source).toBe("cache");
  });

  test("forwards exact method and request headers to the live fetch function", async () => {
    const seen: Array<{ method?: string; headers?: Record<string, string> }> = [];
    const fetchFn = Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(
          uncheckedCast<{ method?: string; headers?: Record<string, string> }>({
            method: init?.method,
            headers: init?.headers,
          }),
        );
        return new Response("body");
      },
      { preconnect: fetch.preconnect },
    );
    const cache = new NetworkReplayCache({ cacheDir: tempCacheDir() });
    await cache.resolve("https://api.test/headers", {
      method: "post",
      headers: { "x-tenant": "one" },
      fetchFn,
    });
    expect(seen).toEqual([{ method: "POST", headers: { "x-tenant": "one" } }]);
  });
});

describe("attachNetworkReplayCache", () => {
  test("resolves every route and attaches exact mock responses", async () => {
    const calls: Array<{ matcher: BrowserRouteMatcher; response: BrowserMockResponse }> = [];
    const cacheDir = tempCacheDir();
    const result = await attachNetworkReplayCache(
      {
        mockNetwork: async (matcher, response) => {
          calls.push({ matcher, response });
        },
      },
      {
        cacheDir,
        routes: [
          { url: "https://api.test/users", matcher: "**/users" },
          { url: "https://api.test/health", method: "POST" },
        ],
        fetchFn: fakeFetch('{"ok":true}'),
      },
    );

    expect(result).toEqual({ cacheHits: 0, networkFetches: 2, totalRoutes: 2 });
    expect(calls).toEqual([
      {
        matcher: "**/users",
        response: { status: 200, contentType: "application/json", body: '{"ok":true}' },
      },
      {
        matcher: "https://api.test/health",
        response: { status: 200, contentType: "application/json", body: '{"ok":true}' },
      },
    ]);

    const second = await attachNetworkReplayCache(
      { mockNetwork: async () => {} },
      {
        cacheDir,
        routes: [
          { url: "https://api.test/users" },
          { url: "https://api.test/health", method: "POST" },
        ],
        fetchFn: fakeFetch("unused"),
      },
    );
    expect(second).toEqual({ cacheHits: 2, networkFetches: 0, totalRoutes: 2 });
  });
});
