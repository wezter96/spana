import { whenObj } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
/**
 * contextIsolation: "fresh" pre-loads the next context's HTTP cache with the static assets recent
 * flows kept loading (cdp-static-cache.ts). It must stay as isolated as before: nothing a flow
 * stored (cookies, localStorage, sessionStorage, IndexedDB, service workers, CacheStorage)
 * reaches the next one, uncacheable responses are never reused, and route() still sees and
 * answers requests for warmed assets.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "./raw-driver.js";

const IMMUTABLE = "public, max-age=31536000, immutable";
// path → response headers (each sets window[name] so the page can tell what loaded)
const ASSETS = new Map<string, Record<string, string>>([
  ["/assets/app-3f9a1c2e.js", { "cache-control": IMMUTABLE }],
  ["/assets/style-3f9a1c2e.css", { "cache-control": IMMUTABLE }],
  ["/assets/no-store.js", { "cache-control": "no-store" }],
  ["/assets/private.js", { "cache-control": "private, max-age=600" }],
  ["/assets/cookie.js", { "cache-control": IMMUTABLE, "set-cookie": "asset_cookie=1; Path=/" }],
  ["/assets/vary-cookie.js", { "cache-control": IMMUTABLE, vary: "Cookie" }],
  ["/assets/no-cache.js", { "cache-control": "no-cache, max-age=600" }],
]);

interface SeenIsolationState {
  cookie: string;
  ls: string | null;
  ss: string | null;
  idb: string[];
  caches: string[];
  sw: number;
}
const UNCACHEABLE = [
  "/assets/no-store.js",
  "/assets/private.js",
  "/assets/cookie.js",
  "/assets/vary-cookie.js",
  "/assets/no-cache.js",
];

const PAGE = `<!doctype html><html><head><link rel="stylesheet" href="/assets/style-3f9a1c2e.css">
${Object.keys(ASSETS)
  .filter((p) => p.endsWith(".js"))
  .map((p) => `<script src="${p}"></script>`)
  .join("\n")}
</head><body><h1>ok</h1><script>
window.__store = async () => {
  document.cookie = "flow_cookie=1; path=/";
  localStorage.setItem("ls", "1");
  sessionStorage.setItem("ss", "1");
  await new Promise((r) => { const q = indexedDB.open("flowdb", 1); q.onupgradeneeded = () => q.result.createObjectStore("s"); q.onsuccess = () => { q.result.close(); r(); }; q.onerror = r; });
  const c = await caches.open("flowcache"); await c.put("/cached-entry", new Response("x"));
  await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  return true;
};
window.__seen = async () => ({
  cookie: document.cookie,
  ls: localStorage.getItem("ls"),
  ss: sessionStorage.getItem("ss"),
  idb: (await indexedDB.databases()).map((d) => d.name),
  caches: await caches.keys(),
  sw: (await navigator.serviceWorker.getRegistrations()).length,
});
window.__fromCache = (p) => {
  const e = performance.getEntriesByName(new URL(p, location.href).href)[0];
  return e ? e.transferSize === 0 && e.decodedBodySize > 0 : null;
};
</script></body></html>`;

let server: http.Server;
let baseUrl = "";
let browser: DirectCdpBrowserHandle;
let cleanupServer: (() => void) | undefined;
let cleanupBrowser: (() => Promise<void>) | undefined;
const hits = new Map<string, number>();
let warmUpRequests = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    hits.set(path, (hits.get(path) ?? 0) + 1);
    const assetHeaders = ASSETS.get(path);
    if (assetHeaders) {
      const name = path.replaceAll(/\W/g, "_");
      // A fetch() (the warm-up) rather than a <script>/<link> load: answer with a cookie, which
      // must never reach the flow.
      const fromFetch = req.headers["sec-fetch-dest"] === "empty";
      if (fromFetch) warmUpRequests++;
      res.writeHead(200, {
        "content-type": path.endsWith(".css") ? "text/css" : "text/javascript",
        ...assetHeaders,
        ...whenObj(fromFetch, { "set-cookie": "warm_cookie=1; Path=/" }),
      });
      res.end(path.endsWith(".css") ? "h1{color:red}" : `window.${name}=(window.${name}||0)+1;`);
      return;
    }
    if (path === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
      res.end("self.addEventListener('fetch', () => {});");
      return;
    }
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end(PAGE);
  });
  cleanupServer = () => {
    server.close();
  };
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
  baseUrl = `http://localhost:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true });
  cleanupBrowser = () => browser.close();
});

afterAll(async () => {
  await cleanupBrowser?.();
  cleanupServer?.();
});

const stats = (d: RawDriverService): { warmed: number } | null => {
  const raw = d.getRawPage?.();
  if (!isRecord(raw)) return null;
  const warm = raw["freshCacheWarm"];
  return isRecord(warm) && typeof warm["warmed"] === "number" ? { warmed: warm["warmed"] } : null;
};

async function makeFresh(extra: Partial<Parameters<typeof makeLightweightCdpDriver>[0]> = {}) {
  return runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl,
      useBrowserContexts: true,
      freshContextPerFlow: true,
      contextIsolation: "fresh",
      waitUntil: "load",
      freshCacheWarm: true,
      ...extra,
    }),
  );
}

interface WarmSettledResult {
  warmed?: number;
}

/** The next context's background warm-up has finished, and it was the `n`th. */
async function warmed(d: RawDriverService, n: number) {
  const raw = d.getRawPage?.();
  if (!isRecord(raw) || typeof raw["freshCacheWarmSettled"] !== "function") {
    throw new Error("Expected freshCacheWarmSettled on raw page");
  }
  const waitSettled = uncheckedCast<() => Promise<WarmSettledResult>>(raw["freshCacheWarmSettled"]);
  const settled = await waitSettled();
  expect(settled.warmed).toBe(n);
}

describe("0.27.1 fresh contexts start with a warm HTTP cache, and nothing else", () => {
  test("the second fresh flow gets cacheable assets from cache, never the uncacheable ones", async () => {
    const d = await makeFresh();
    try {
      if (!d.beginFlow) throw new Error("expected d.beginFlow");
      hits.clear();
      await runEffectPromise(d.beginFlow("f1"));
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      await warmed(d, 1);
      await runEffectPromise(d.beginFlow("f2"));
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      expect(
        await runEffectPromise(d.evaluate<boolean>(`__fromCache("/assets/app-3f9a1c2e.js")`)),
      ).toBe(true);
      expect(
        await runEffectPromise(d.evaluate<boolean>(`__fromCache("/assets/style-3f9a1c2e.css")`)),
      ).toBe(true);
      for (const p of UNCACHEABLE) {
        // Loaded by each flow itself (the server saw both), never by the warm-up. Not checked
        // through transferSize: Chrome reported 0 for the Set-Cookie asset in 29 of 80 runs under
        // load although the server answered the request.
        expect([p, hits.get(p)]).toEqual([p, 2]);
      }
      // The warmed asset: once per context (flow 1 itself, then the warm-up for flow 2).
      expect(hits.get("/assets/app-3f9a1c2e.js")).toBe(2);
    } finally {
      await runEffectPromise(d.killApp(""));
    }
  });

  test("isolation is unchanged: no cookies, storage, IndexedDB, SW or CacheStorage cross flows", async () => {
    const d = await makeFresh();
    try {
      if (!d.beginFlow) throw new Error("expected d.beginFlow");
      warmUpRequests = 0;
      await runEffectPromise(d.beginFlow("writer"));
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      expect(await runEffectPromise(d.evaluate<boolean>(`__store()`))).toBe(true);
      const own = await runEffectPromise(d.evaluate<SeenIsolationState>(`__seen()`));
      expect(own.ls).toBe("1");
      expect(own.sw).toBe(1);
      await warmed(d, 1);
      await runEffectPromise(d.beginFlow("reader"));
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      const seen = await runEffectPromise(d.evaluate<SeenIsolationState>(`__seen()`));
      // asset_cookie comes from this flow's own load of /assets/cookie.js, which is never warmed.
      expect(seen.cookie).not.toContain("flow_cookie");
      expect(seen.cookie).not.toContain("warm_cookie");
      expect(warmUpRequests).toBeGreaterThan(0);
      expect(seen).toMatchObject({ ls: null, ss: null, idb: [], caches: [], sw: 0 });
      expect(
        await runEffectPromise(d.evaluate<boolean>(`__fromCache("/assets/app-3f9a1c2e.js")`)),
      ).toBe(true);
    } finally {
      await runEffectPromise(d.killApp(""));
    }
  });

  test("route() still sees and answers a request for a warmed asset", async () => {
    const d = await makeFresh();
    try {
      if (!d.beginFlow || !d.route) throw new Error("expected d.beginFlow and d.route");
      await runEffectPromise(d.beginFlow("f1"));
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      await warmed(d, 1);
      await runEffectPromise(d.beginFlow("f2"));
      const routedBody = "window.__routed = true;";
      let sawRequest = false;
      await runEffectPromise(
        d.route("**/assets/app-3f9a1c2e.js", async (route) => {
          sawRequest = true;
          await route.fulfill({ body: routedBody, contentType: "text/javascript" });
        }),
      );
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      expect(sawRequest).toBe(true);
      expect(await runEffectPromise(d.evaluate<boolean>(`window.__routed === true`))).toBe(true);
      expect(await runEffectPromise(d.evaluate(`window._assets_app_3f9a1c2e_js ?? null`))).toBe(
        null,
      );
    } finally {
      await runEffectPromise(d.killApp(""));
    }
  });

  test("off by default: without freshCacheWarm fresh keeps the old cold-cache behaviour", async () => {
    const d = await makeFresh({ freshCacheWarm: undefined });
    try {
      if (!d.beginFlow) throw new Error("expected d.beginFlow");
      await runEffectPromise(d.beginFlow("f1"));
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      await runEffectPromise(d.beginFlow("f2"));
      await runEffectPromise(d.launchApp(`${baseUrl}/page`));
      expect(stats(d)).toBe(null);
      expect(
        await runEffectPromise(d.evaluate<boolean>(`__fromCache("/assets/app-3f9a1c2e.js")`)),
      ).toBe(false);
    } finally {
      await runEffectPromise(d.killApp(""));
    }
  });
});
