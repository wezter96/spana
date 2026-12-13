import { ifDefined, whenObj } from "./compact.js";
/**
 * Per-flow network cassettes (`execution.web.networkCassette`): record the backend calls a flow
 * makes, in order, and replay them in later runs so the flow does not wait on the API.
 *
 * Only fetch/XHR requests whose URL matches `match` are recorded (binary bodies as base64);
 * documents, scripts and images always go to the network. Each request is keyed
 * by method, URL, body and how many times that key came before in the flow, so a list read
 * before and after a "create" replays both answers. A replay that asks a key more often than
 * the recording did (polling) gets the last recorded answer again.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord } from "./type-guards.js";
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
  /** `body` is base64 (a non-text response). */
  base64?: boolean;
}

interface CassetteFile {
  version: 1;
  entries: CassetteEntry[];
}

function parseCassetteEntries(raw: unknown): CassetteEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw["entries"])) return [];
  const out: CassetteEntry[] = [];
  for (const item of raw["entries"]) {
    if (
      !isRecord(item) ||
      typeof item["key"] !== "string" ||
      typeof item["n"] !== "number" ||
      typeof item["status"] !== "number" ||
      typeof item["body"] !== "string"
    ) {
      continue;
    }
    const headers: Record<string, string> = {};
    if (isRecord(item["headers"])) {
      for (const [k, v] of Object.entries(item["headers"])) {
        if (typeof v === "string") headers[k] = v;
      }
    }
    out.push({
      key: item["key"],
      n: item["n"],
      status: item["status"],
      headers,
      body: item["body"],
      ...ifDefined(typeof item["base64"] === "boolean" ? item["base64"] : undefined, (base64) => ({
        base64,
      })),
    });
  }
  return out;
}

const TEXT_TYPE = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;
// Headers that no longer describe a body handed over as decoded bytes.
const HOP_HEADERS = new Set([
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
]);
// Credentials are never written to a cassette (a file that may end up in a repo or a CI cache).
// The page still gets them while recording. Response bodies are saved as they are: keep
// `match` to APIs whose answers hold no secrets.
const CREDENTIAL_HEADERS = new Set([
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
]);
const without = (headers: Record<string, string>, drop: Set<string>) =>
  Object.fromEntries(Object.entries(headers).filter(([h]) => !drop.has(h.toLowerCase())));

function cassettePath(dir: string, flowKey: string): string {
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
      ? parseCassetteEntries(JSON.parse(readFileSync(path, "utf8")))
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
      const response: BrowserMockResponse = hit.base64
        ? { status: hit.status, headers: hit.headers, bodyBase64: hit.body }
        : { status: hit.status, headers: hit.headers, body: hit.body };
      return route.fulfill(response);
    }
    if (config.mode === "replay") {
      stats.missed.push(key);
      return route.abort("failed");
    }
    // Through the browser (on Direct CDP): the request keeps the page's cookies, and the page
    // gets the live response itself, Set-Cookie and bytes included.
    const res = await route.fetch();
    const contentType = res.headers["content-type"] ?? "";
    const isText = TEXT_TYPE.test(contentType) || !res.bodyBytes;
    const resBody =
      !isText && res.bodyBytes
        ? Buffer.from(await res.bodyBytes()).toString("base64")
        : res.body
          ? await res.body()
          : "";
    recorded.push({
      key,
      n,
      status: res.status,
      headers: without(res.headers, new Set([...HOP_HEADERS, ...CREDENTIAL_HEADERS])),
      body: resBody,
      ...whenObj(!isText, { base64: true }),
    });
    stats.recorded++;
    // Direct CDP: continue hands the fetched response to the page unchanged. Without bodyBytes
    // (Playwright engine) continue would send the request again, so answer with what was fetched.
    if (res.bodyBytes) return route.continue();
    return route.fulfill({
      status: res.status,
      headers: without(res.headers, HOP_HEADERS),
      body: resBody,
    });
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
