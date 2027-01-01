/**
 * HTTP-cache warming for `contextIsolation: "fresh"` (experimental, opt-in: `freshCacheWarm`).
 *
 * Every fresh flow gets a new `Target.createBrowserContext`, whose HTTP cache starts empty, so
 * each flow downloads the app's whole bundle again. Spana already creates the next context in
 * the background while the current flow runs; it now also fills that context's own HTTP cache
 * with the static assets recent flows kept loading, from a throwaway background tab on the same
 * site. Chromium's own cache then decides what it may reuse.
 *
 * Only assets that cannot carry per-user state are warmed:
 *  - GET requests for scripts, stylesheets, fonts and images, without Authorization, Range,
 *    or a request that bypasses caches (`Cache-Control: no-cache`/`no-store`, `Pragma: no-cache`,
 *    which is what DevTools' "disable cache" sends);
 *  - 200 responses with explicit freshness of at least a minute (`max-age` or a future
 *    `Expires`; `immutable` never creates freshness by itself);
 *  - never a response with `Set-Cookie`, `no-store`, `no-cache`, `private`, or a `Vary` on
 *    anything but `Accept-Encoding` (so never `Vary: Cookie` / `Origin`).
 *
 * The warm-up fetches omit credentials, so they neither send nor store cookies; the warm-up page
 * is answered by Spana (the server never sees it) and runs no app code, so it writes no storage.
 * Cookies, storage, IndexedDB, service workers and CacheStorage stay as strict as before: each
 * flow still gets a brand-new browser context.
 */

const STATIC_CACHE_RESOURCE_TYPES = ["Script", "Stylesheet", "Font", "Image"] as const;

const CACHEABLE_TYPES = new Set<string>(STATIC_CACHE_RESOURCE_TYPES);

type HeaderBag = Record<string, string>;

interface HeaderEntry {
  readonly name: string;
  readonly value: string;
}

function isHeaderEntryList(
  value: object | ReadonlyArray<HeaderEntry>,
): value is ReadonlyArray<HeaderEntry> {
  return Array.isArray(value);
}

export function lowerHeaders(headers: object | ReadonlyArray<HeaderEntry> | undefined): HeaderBag {
  const out = new Map<string, string>();
  if (!headers) return {};
  const pairs = isHeaderEntryList(headers)
    ? headers.map((h) => [h.name, h.value] as const)
    : Object.entries(headers).map(([k, v]) => [k, String(v)] as const);
  for (const [k, v] of pairs) {
    const key = k.toLowerCase();
    const prior = out.get(key);
    out.set(key, prior === undefined ? v : `${prior}${key === "set-cookie" ? "\n" : ", "}${v}`);
  }
  return Object.fromEntries(out);
}

function parseCacheControl(value: string | undefined): Map<string, string | true> {
  const out = new Map<string, string | true>();
  if (!value) return out;
  for (const part of value.split(",")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (!rawKey) continue;
    const key = rawKey.trim().toLowerCase();
    const rawValue = rest.join("=").trim();
    const val =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1)
        : rawValue;
    out.set(key, val === "" ? true : val);
  }
  return out;
}

function hasBypassRequestHeaders(h: HeaderBag): boolean {
  if (h["authorization"] !== undefined || h["range"] !== undefined) return true;
  const cc = parseCacheControl(h["cache-control"]);
  if (cc.has("no-cache") || cc.has("no-store") || cc.has("max-age")) return true;
  return /no-cache/i.test(h["pragma"] ?? "");
}

/** Can a cached response answer this request (and may its response be stored)? */
export function isCacheableRequest(req: {
  method: string;
  url: string;
  resourceType?: string;
  headers: HeaderBag;
}): boolean {
  if (req.method.toUpperCase() !== "GET") return false;
  if (!req.resourceType || !CACHEABLE_TYPES.has(req.resourceType)) return false;
  if (!/^https?:\/\//i.test(req.url)) return false;
  return !hasBypassRequestHeaders(req.headers);
}

function hasDisallowedVary(vary: string | undefined): boolean {
  if (vary === undefined) return false;
  return vary
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
    .some((v) => v !== "accept-encoding");
}

function hasUncacheableResponseHeaders(h: HeaderBag, cc: Map<string, string | true>): boolean {
  if (h["set-cookie"] !== undefined || h["content-range"] !== undefined) return true;
  if (hasDisallowedVary(h["vary"])) return true;
  if (cc.has("no-store") || cc.has("no-cache") || cc.has("private")) return true;
  return /no-cache/i.test(h["pragma"] ?? "");
}

function numericCacheDirective(value: string | true | undefined): number {
  if (typeof value !== "string" || value.length === 0) return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) && Math.abs(parsed) <= Number.MAX_SAFE_INTEGER
    ? parsed
    : Number.NaN;
}

function cacheControlLifetimeMs(cc: Map<string, string | true>, age: number): number | undefined {
  const maxAge = numericCacheDirective(cc.get("max-age"));
  if (cc.has("max-age")) {
    if (!(maxAge > 0)) return 0;
    const lifetimeMs = (maxAge - age) * 1000;
    return Number.isFinite(lifetimeMs) ? Math.max(0, lifetimeMs) : 0;
  }
  return undefined;
}

function expiresLifetimeMs(h: HeaderBag, now: number, ageSeconds: number): number {
  if (h["expires"] === undefined) return 0;
  const exp = Date.parse(h["expires"]);
  const rawDate = h["date"];
  const date = rawDate !== undefined ? Date.parse(rawDate) : now;
  if (!Number.isFinite(exp) || !Number.isFinite(date)) return 0;
  const freshnessStart = date + ageSeconds * 1000;
  const lifetime = exp - freshnessStart;
  return Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 0;
}

/**
 * Freshness lifetime in ms for a response we may share across fresh contexts, or 0 when it must
 * never be reused.
 */
export function cacheableLifetimeMs(
  res: { status: number; headers: HeaderBag; url: string },
  now = Date.now(),
): number {
  if (res.status !== 200) return 0;
  const h = res.headers;
  const cc = parseCacheControl(h["cache-control"]);
  if (hasUncacheableResponseHeaders(h, cc)) return 0;
  const rawAge = Number(h["age"]);
  const age = Number.isFinite(rawAge) && rawAge > 0 ? rawAge : 0;
  const ccLifetime = cacheControlLifetimeMs(cc, age);
  if (ccLifetime !== undefined) return ccLifetime;
  return expiresLifetimeMs(h, now, age);
}

export type WarmResourceType = (typeof STATIC_CACHE_RESOURCE_TYPES)[number];

export interface WarmAsset {
  url: string;
  type: WarmResourceType;
  /** The response had `Vary: Accept-Encoding`. */
  varies: boolean;
}

/**
 * Assets worth warming, per top-level origin. A flow only gets the assets that recent flows on
 * that origin kept loading (at least `minShare` of the last `window` flows), so a suite with
 * many routes does not warm every route's lazy chunks into every context.
 */
export class WarmAssetList {
  private readonly byOrigin = new Map<
    string,
    {
      assets: Map<string, { type: WarmResourceType; seen: number[]; varies: boolean }>;
    }
  >();
  private readonly activeFlowsByOrigin = new Map<string, number[]>();
  private flowSeq = 0;

  constructor(
    readonly maxPerOrigin = 600,
    readonly maxOrigins = 4,
    readonly window = 8,
    readonly minShare = 0.5,
    readonly maxWarm = 200,
  ) {}

  /** Call once per flow, before its requests are recorded. */
  nextFlow(): void {
    this.flowSeq++;
  }

  private rememberActiveFlow(topOrigin: string): void {
    let flows = this.activeFlowsByOrigin.get(topOrigin);
    if (!flows) {
      flows = [];
      this.activeFlowsByOrigin.set(topOrigin, flows);
      while (this.activeFlowsByOrigin.size > this.maxOrigins) {
        let victim: string | undefined;
        for (const candidate of this.activeFlowsByOrigin.keys()) {
          if (!this.byOrigin.has(candidate)) {
            victim = candidate;
            break;
          }
        }
        victim ??= this.activeFlowsByOrigin.keys().next().value;
        if (victim === undefined) break;
        this.activeFlowsByOrigin.delete(victim);
      }
    }
    if (flows[flows.length - 1] !== this.flowSeq) flows.push(this.flowSeq);
    while (flows.length > this.window) flows.shift();
  }

  /** Mark a top-level origin as active in the current flow, even when it loads no assets. */
  observeFlowOrigin(topOrigin: string): void {
    this.rememberActiveFlow(topOrigin);
  }

  add(topOrigin: string, url: string, type: WarmResourceType, varies = false): void {
    let o = this.byOrigin.get(topOrigin);
    if (!o) {
      o = { assets: new Map() };
      this.byOrigin.set(topOrigin, o);
      while (this.byOrigin.size > this.maxOrigins) {
        const oldest = this.byOrigin.keys().next().value;
        if (oldest === undefined) break;
        this.byOrigin.delete(oldest);
      }
    }
    this.rememberActiveFlow(topOrigin);
    const prev = o.assets.get(url);
    const seen = prev?.seen ?? [];
    if (seen[seen.length - 1] !== this.flowSeq) seen.push(this.flowSeq);
    while (seen.length > this.window) seen.shift();
    o.assets.delete(url);
    o.assets.set(url, { type, seen, varies });
    while (o.assets.size > this.maxPerOrigin) {
      const oldest = o.assets.keys().next().value;
      if (oldest === undefined) break;
      o.assets.delete(oldest);
    }
  }

  remove(url: string): void {
    for (const o of this.byOrigin.values()) o.assets.delete(url);
  }

  get(topOrigin: string): WarmAsset[] {
    const o = this.byOrigin.get(topOrigin);
    if (!o) return [];
    const activeFlows = new Set(this.activeFlowsByOrigin.get(topOrigin) ?? []);
    for (const asset of o.assets.values()) {
      for (const flow of asset.seen) activeFlows.add(flow);
    }
    const recentFlows = [...activeFlows].toSorted((a, b) => b - a).slice(0, this.window);
    const recentFlowSet = new Set(recentFlows);
    const need = Math.max(1, Math.ceil(recentFlows.length * this.minShare));
    const scored: Array<WarmAsset & { n: number }> = [];
    for (const [url, a] of o.assets) {
      const n = a.seen.filter((flow) => recentFlowSet.has(flow)).length;
      if (n >= need) scored.push({ url, type: a.type, varies: a.varies, n });
    }
    scored.sort((a, b) => b.n - a.n);
    return scored.slice(0, this.maxWarm).map(({ url, type, varies }) => ({ url, type, varies }));
  }
}

/** Path the warm-up tab opens on the app's origin; Spana answers it, the server never sees it. */
export const WARM_DOCUMENT_PATH = "/__spana_cache_warm__";

/**
 * The warm-up document: fetch each asset with `credentials: "omit"` (no cookies sent, none
 * stored; Chromium's HTTP cache still answers the page's own script, style, font and image loads
 * from those entries), read each body to the end so the entry completes, and resolve
 * `window.__spanaWarmDone` with the count. `identity` tells the caller it may ask for
 * uncompressed bodies: no asset varies on `Accept-Encoding`.
 */
export function buildWarmDocument(assets: WarmAsset[]) {
  const list = JSON.stringify(assets.map((a) => a.url)).replaceAll("<", "\\u003c");
  const html = `<!doctype html><meta charset="utf-8"><script>
window.__spanaWarmDone = (async () => {
  const list = ${list};
  const one = (u) => {
    let mode = "cors";
    try { if (new URL(u).origin !== location.origin) mode = "no-cors"; } catch {}
    return fetch(u, { credentials: "omit", mode }).then((r) => r.arrayBuffer()).catch(() => {});
  };
  let next = 0;
  const lane = async () => { while (next < list.length) await one(list[next++]); };
  await Promise.all(Array.from({ length: 8 }, lane));
  return list.length;
})();
</script>`;
  return { html, identity: !assets.some((a) => a.varies) };
}
