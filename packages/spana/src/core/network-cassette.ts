import { Option, Schema } from "effect";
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
import type {
  BrowserMockResponse,
  BrowserRoute,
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

const RawCassetteFileSchema = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
);

const RawCassetteEntrySchema = Schema.Struct({
  key: Schema.String,
  n: Schema.Finite,
  status: Schema.Finite,
  body: Schema.String,
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  base64: Schema.optional(Schema.Boolean),
});

interface ParsedCassetteEntries {
  /** Valid entries worth preserving when auto mode saves unrelated recordings. */
  entries: CassetteEntry[];
  /** Entries safe to serve; a corrupt entry poisons every response for its request key. */
  replayEntries: CassetteEntry[];
  corruptKeys: ReadonlySet<string>;
}

function parseCassetteEntriesFromJson(jsonText: string): ParsedCassetteEntries {
  const decoded = Schema.decodeSync(RawCassetteFileSchema)(jsonText);
  if (!decoded.entries) return { entries: [], replayEntries: [], corruptKeys: new Set() };

  const entries: CassetteEntry[] = [];
  const corruptKeys = new Set<string>();
  for (const item of decoded.entries) {
    const parsed = Schema.decodeUnknownOption(RawCassetteEntrySchema)(item);
    if (Option.isNone(parsed)) continue;
    const entry = parsed.value;
    const key = normalizePersistedCassetteKey(entry.key);
    const validOccurrence = Number.isSafeInteger(entry.n) && entry.n >= 0;
    const validStatus =
      Number.isSafeInteger(entry.status) && entry.status >= 100 && entry.status <= 999;
    if (!validOccurrence || !validStatus) {
      corruptKeys.add(key);
      continue;
    }
    entries.push({
      key,
      n: entry.n,
      status: entry.status,
      headers: { ...entry.headers },
      body: entry.body,
      ...ifDefined(entry.base64, (base64) => ({ base64 })),
    });
  }
  return {
    entries,
    replayEntries: entries.filter((entry) => !corruptKeys.has(entry.key)),
    corruptKeys,
  };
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
const RECORD_DROP_HEADERS = new Set([...HOP_HEADERS, ...CREDENTIAL_HEADERS]);

const without = (headers: Record<string, string>, drop: Set<string>) =>
  Object.fromEntries(Object.entries(headers).filter(([h]) => !drop.has(h.toLowerCase())));

function cassettePath(dir: string, flowKey: string): string {
  const hash = createHash("sha256").update(flowKey).digest("hex").slice(0, 12);
  const slug = flowKey.replaceAll(/[^a-zA-Z0-9-_]+/g, "_").slice(-60);
  return join(dir, `${slug}-${hash}.json`);
}

function isCassetteResourceType(resourceType: string | undefined): boolean {
  const type = (resourceType ?? "").toLowerCase();
  return !type || type === "fetch" || type === "xhr";
}

function buildRequestKey(method: string, url: string, postData: string | undefined): string {
  const body = postData ?? "";
  const bodyHash = body ? createHash("sha256").update(body).digest("hex").slice(0, 12) : "";
  return `${method.toUpperCase()} ${url} ${bodyHash}`;
}

/** Persisted keys are opaque because request URLs can carry credentials or query tokens. */
function persistCassetteKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function normalizePersistedCassetteKey(key: string): string {
  return /^[0-9a-f]{64}$/.test(key) ? key : persistCassetteKey(key);
}

function toMockResponse(hit: CassetteEntry): BrowserMockResponse {
  return hit.base64
    ? { status: hit.status, headers: hit.headers, bodyBase64: hit.body }
    : { status: hit.status, headers: hit.headers, body: hit.body };
}

function indexEntriesByKey(entries: CassetteEntry[]): Map<string, CassetteEntry[]> {
  const byKey = new Map<string, CassetteEntry[]>();
  for (const e of entries) {
    const list = byKey.get(e.key) ?? [];
    list[e.n] = e;
    byKey.set(e.key, list);
  }
  return byKey;
}

async function readFetchedResponseBody(
  res: Awaited<ReturnType<BrowserRoute["fetch"]>>,
): Promise<{ isText: boolean; body: string }> {
  const contentType = res.headers["content-type"] ?? "";
  const isText = TEXT_TYPE.test(contentType) || !res.bodyBytes;
  if (!isText && res.bodyBytes) {
    return { isText, body: Buffer.from(await res.bodyBytes()).toString("base64") };
  }
  const body = res.body ? await res.body() : "";
  return { isText, body };
}

async function recordAndFulfillRoute(
  route: BrowserRoute,
  key: string,
  n: number,
  recorded: CassetteEntry[],
  stats: AttachedCassette["stats"],
): Promise<void> {
  // Through the browser (on Direct CDP): the request keeps the page's cookies, and the page
  // gets the live response itself, Set-Cookie and bytes included.
  const res = await route.fetch();
  const { isText, body: resBody } = await readFetchedResponseBody(res);
  recorded.push({
    key,
    n,
    status: res.status,
    headers: without(res.headers, RECORD_DROP_HEADERS),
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
  const parsedCassette =
    config.mode !== "record" && existsSync(path)
      ? parseCassetteEntriesFromJson(readFileSync(path, "utf8"))
      : { entries: [], replayEntries: [], corruptKeys: new Set<string>() };
  const existing = parsedCassette.entries;
  const byKey = indexEntriesByKey(parsedCassette.replayEntries);
  const seen = new Map<string, number>();
  const recorded: CassetteEntry[] = [];
  const replacedCorruptKeys = new Set<string>();
  const stats: AttachedCassette["stats"] = { replayed: 0, recorded: 0, missed: [] };

  const handler: BrowserRouteHandler = async (route) => {
    const req = route.request();
    if (!isCassetteResourceType(req.resourceType)) return route.fallback();
    const logicalKey = buildRequestKey(req.method, req.url, req.postData() ?? undefined);
    const key = persistCassetteKey(logicalKey);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);

    const list = byKey.get(key);
    const hit = list?.[n] ?? list?.findLast(Boolean);
    if (hit && config.mode !== "record") {
      stats.replayed++;
      return route.fulfill(toMockResponse(hit));
    }
    if (config.mode === "replay") {
      stats.missed.push(logicalKey);
      return route.abort("failed");
    }
    await recordAndFulfillRoute(route, key, n, recorded, stats);
    if (parsedCassette.corruptKeys.has(key)) replacedCorruptKeys.add(key);
    return;
  };
  await app.route(config.match, handler);

  return {
    stats,
    detach: () => app.unroute(config.match, handler).catch(() => undefined),
    save() {
      if (config.mode === "replay" || stats.recorded === 0) return;
      const preservedExisting = existing.filter((entry) => !replacedCorruptKeys.has(entry.key));
      const merged = config.mode === "record" ? recorded : [...preservedExisting, ...recorded];
      mkdirSync(dir, { recursive: true });
      const file: CassetteFile = { version: 1, entries: merged };
      writeFileSync(path, `${JSON.stringify(file, null, 1)}\n`, "utf8");
    },
  };
}
