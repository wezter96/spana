/**
 * Per-flow network cassettes (`execution.web.networkCassette`): record the backend calls a flow
 * makes, in order, and replay them in later runs so the flow does not wait on the API.
 *
 * Only fetch/XHR requests whose URL matches `match`, with a text-like response, are recorded;
 * documents, scripts, images and binary bodies always go to the network. Each request is keyed
 * by method, URL, body and how many times that key came before in the flow, so a list read
 * before and after a "create" replays both answers. A replay that asks a key more often than
 * the recording did (polling) gets the last recorded answer again.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  BrowserMockResponse,
  BrowserRouteHandler,
  BrowserRouteMatcher,
} from "../drivers/raw-driver.js";

export interface NetworkCassetteConfig {
  /**
   * `"record"`: call the backend and (re)write the cassette. `"replay"`: answer only from the
   * cassette; a call it lacks fails. `"auto"`: replay what is recorded, record the rest.
   */
  mode: "record" | "replay" | "auto";
  /** Requests to record, e.g. `"**\/api/**"` or a RegExp. */
  match: BrowserRouteMatcher;
  /** Cassette directory. Default: `.spana/network-cassettes`. */
  dir?: string;
}

interface CassetteEntry {
  key: string;
  n: number;
  status: number;
  headers: Record<string, string>;
  body: string;
}

interface CassetteFile {
  version: 1;
  entries: CassetteEntry[];
}

const TEXT_TYPE = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;
// Not saved: hop-by-hop / body-encoding headers that no longer describe the decoded text body,
// and credentials (a cassette is a file that may end up in a repo or a CI cache). Response
// bodies are saved as they are: keep `match` to APIs whose answers hold no secrets.
const DROP_HEADERS = new Set([
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
]);

export function cassettePath(dir: string, flowKey: string): string {
  const hash = createHash("sha256").update(flowKey).digest("hex").slice(0, 12);
  const slug = flowKey.replaceAll(/[^a-zA-Z0-9-_]+/g, "_").slice(-60);
  return join(dir, `${slug}-${hash}.json`);
}

export interface AttachedCassette {
  /** Write what was recorded (call only for a passed flow). */
  save(): void;
  /** Remove the route (the driver, and its routes, outlive the flow). */
  detach(): Promise<void>;
  stats: { replayed: number; recorded: number; missed: string[] };
}

export async function attachNetworkCassette(
  app: {
    route(matcher: BrowserRouteMatcher, handler: BrowserRouteHandler): Promise<void>;
    unroute(matcher: BrowserRouteMatcher, handler?: BrowserRouteHandler): Promise<void>;
  },
  config: NetworkCassetteConfig,
  flowKey: string,
  cwd = process.cwd(),
): Promise<AttachedCassette> {
  const dir = resolve(cwd, config.dir ?? ".spana/network-cassettes");
  const path = cassettePath(dir, flowKey);
  const existing: CassetteEntry[] =
    config.mode !== "record" && existsSync(path)
      ? ((JSON.parse(readFileSync(path, "utf8")) as CassetteFile).entries ?? [])
      : [];
  const byKey = new Map<string, CassetteEntry[]>();
  for (const e of existing) {
    const list = byKey.get(e.key) ?? [];
    list[e.n] = e;
    byKey.set(e.key, list);
  }
  const seen = new Map<string, number>();
  const recorded: CassetteEntry[] = [];
  const stats = { replayed: 0, recorded: 0, missed: [] as string[] };

  const handler: BrowserRouteHandler = async (route) => {
    const req = route.request();
    const type = (req.resourceType ?? "").toLowerCase();
    if (type && type !== "fetch" && type !== "xhr") return route.fallback();
    const body = req.postData() ?? "";
    const bodyHash = body ? createHash("sha256").update(body).digest("hex").slice(0, 12) : "";
    const key = `${req.method.toUpperCase()} ${req.url} ${bodyHash}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);

    const list = byKey.get(key);
    const hit = list?.[n] ?? list?.findLast(Boolean);
    if (hit && config.mode !== "record") {
      stats.replayed++;
      const response: BrowserMockResponse = {
        status: hit.status,
        headers: hit.headers,
        body: hit.body,
      };
      return route.fulfill(response);
    }
    if (config.mode === "replay") {
      stats.missed.push(key);
      return route.abort("failed");
    }
    const res = await route.fetch();
    const contentType = res.headers["content-type"] ?? res.headers["Content-Type"] ?? "";
    const text = res.body && TEXT_TYPE.test(contentType) ? await res.body() : undefined;
    const headers = Object.fromEntries(
      Object.entries(res.headers).filter(([h]) => !DROP_HEADERS.has(h.toLowerCase())),
    );
    if (text === undefined) {
      // Not text, so not recorded. A GET/HEAD is sent again untouched (binary-safe); any other
      // method is answered with the response already fetched, so it never runs twice.
      const method = req.method.toUpperCase();
      if (method === "GET" || method === "HEAD") return route.continue();
      return route.fulfill({ status: res.status, headers, body: res.body ? await res.body() : "" });
    }
    recorded.push({ key, n, status: res.status, headers, body: text });
    stats.recorded++;
    return route.fulfill({ status: res.status, headers, body: text });
  };
  await app.route(config.match, handler);

  return {
    stats,
    detach: () => app.unroute(config.match, handler).catch(() => undefined),
    save() {
      if (config.mode === "replay" || stats.recorded === 0) return;
      const merged = config.mode === "record" ? recorded : [...existing, ...recorded];
      mkdirSync(dir, { recursive: true });
      const file: CassetteFile = { version: 1, entries: merged };
      writeFileSync(path, `${JSON.stringify(file, null, 1)}\n`, "utf8");
    },
  };
}
