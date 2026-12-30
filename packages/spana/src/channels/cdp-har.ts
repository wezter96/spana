/**
 * HAR 1.2 recording for the Direct CDP engine, built from `Network.*` events, so
 * `artifacts.har` and `app.getHAR()` work without Playwright. Same entry shape as the Playwright
 * driver's HAR, plus cookies and (with `content: "embed"`) response bodies.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ifDefined, ifTruthy, whenObj } from "../core/compact.js";
import { ignoreBestEffortFailure } from "../core/rejections.js";
import { asOptNumber, asOptString } from "../core/type-guards.js";
import { matchUrl } from "../drivers/cdp-browser-utils.js";
import type {
  BrowserHAR,
  BrowserHARCookie,
  BrowserHAREntry,
  BrowserHARHeader,
  BrowserHARPage,
} from "../drivers/raw-driver.js";
import { isCdpJsonObject, type CdpJsonObject, type CdpJsonValue } from "./cdp-client.js";

export type HarFile = BrowserHAR;
export type HarLog = BrowserHAR["log"];
export type HarEntry = BrowserHAREntry;
export type HarRequest = BrowserHAREntry["request"];
export type HarResponse = BrowserHAREntry["response"];
export type HarTimings = BrowserHAREntry["timings"];
export type HarCookie = BrowserHARCookie;

export interface CdpHarOptions {
  /** `"embed"` (default) stores response bodies via `Network.getResponseBody`; `"omit"` skips them. */
  content?: "embed" | "omit";
  /** Record only matching request URLs: RegExp, glob (`*`, `**`) or substring. */
  urlFilter?: string | RegExp;
  /** Header names (any case) whose values become `[REDACTED]`; `cookie`/`set-cookie` also redact the cookie lists. */
  redactHeaders?: readonly string[];
  /** Embedded bodies are cut to this many decoded bytes. Default: 256 KB. */
  maxBodyBytes?: number;
}

/** Fetches the body of a finished response, i.e. `Network.getResponseBody`'s result. */
export type CdpHarBodyFetcher = () => Promise<CdpJsonObject>;

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const REDACTED = "[REDACTED]";

interface HeaderMap {
  [name: string]: string;
}

interface CdpHarTiming {
  requestTime?: number;
  dnsStart?: number;
  dnsEnd?: number;
  connectStart?: number;
  connectEnd?: number;
  sslStart?: number;
  sslEnd?: number;
  sendStart?: number;
  sendEnd?: number;
  receiveHeadersEnd?: number;
}

interface CdpHarRequest {
  url: string;
  method: string;
  headers: HeaderMap;
  postData?: string;
}

interface CdpHarResponse {
  status: number;
  statusText: string;
  protocol?: string;
  mimeType?: string;
  remoteIPAddress?: string;
  encodedDataLength?: number;
  headers: HeaderMap;
  timing?: CdpHarTiming;
}

interface Pending {
  pageref: string;
  wallTimeMs: number;
  request: CdpHarRequest;
  requestHeaders: HeaderMap;
  resourceType?: string;
  response?: CdpHarResponse | undefined;
  responseHeaders?: HeaderMap;
}

interface ComputedHarTimings {
  readonly timings: BrowserHAREntry["timings"];
  readonly totalTime: number;
}

const MAX_JS_DATE_MS = 8.64e15;

const validWallTimeMs = (value: number): number =>
  Number.isFinite(value) && Math.abs(value) <= MAX_JS_DATE_MS ? value : Date.now();

const validNonnegativeInt = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;

function asCdpObject(value: CdpJsonValue): CdpJsonObject | undefined {
  return isCdpJsonObject(value) ? value : undefined;
}

const toScalarString = (value: CdpJsonValue, fallback: string): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
};

const toOptScalarString = (value: CdpJsonValue): string | undefined => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
};

const toHeaders = (value: CdpJsonValue): HeaderMap => {
  const out: HeaderMap = {};
  const obj = asCdpObject(value);
  if (!obj) return out;
  for (const [k, v] of Object.entries(obj)) out[k] = toScalarString(v, "");
  return out;
};

const parseTiming = (value: CdpJsonValue): CdpHarTiming | undefined => {
  const obj = asCdpObject(value);
  if (!obj) return undefined;
  return {
    ...ifDefined(asOptNumber(obj["requestTime"]), (defined) => ({ requestTime: defined })),
    ...ifDefined(asOptNumber(obj["dnsStart"]), (defined) => ({ dnsStart: defined })),
    ...ifDefined(asOptNumber(obj["dnsEnd"]), (defined) => ({ dnsEnd: defined })),
    ...ifDefined(asOptNumber(obj["connectStart"]), (defined) => ({ connectStart: defined })),
    ...ifDefined(asOptNumber(obj["connectEnd"]), (defined) => ({ connectEnd: defined })),
    ...ifDefined(asOptNumber(obj["sslStart"]), (defined) => ({ sslStart: defined })),
    ...ifDefined(asOptNumber(obj["sslEnd"]), (defined) => ({ sslEnd: defined })),
    ...ifDefined(asOptNumber(obj["sendStart"]), (defined) => ({ sendStart: defined })),
    ...ifDefined(asOptNumber(obj["sendEnd"]), (defined) => ({ sendEnd: defined })),
    ...ifDefined(asOptNumber(obj["receiveHeadersEnd"]), (defined) => ({
      receiveHeadersEnd: defined,
    })),
  };
};

const parseRequest = (value: CdpJsonValue): CdpHarRequest => {
  const obj = asCdpObject(value);
  if (!obj) {
    return { url: "", method: "GET", headers: {} };
  }
  return {
    url: toScalarString(obj["url"], ""),
    method: toScalarString(obj["method"], "GET"),
    headers: toHeaders(obj["headers"]),
    ...ifDefined(asOptString(obj["postData"]), (defined) => ({ postData: defined })),
  };
};

const parseResponse = (value: CdpJsonValue): CdpHarResponse | undefined => {
  const obj = asCdpObject(value);
  if (!obj) return undefined;
  const rawStatus = obj["status"];
  const remoteIp = toOptScalarString(obj["remoteIPAddress"]);
  return {
    status:
      rawStatus !== undefined && rawStatus !== null
        ? (validNonnegativeInt(Number(rawStatus)) ?? 0)
        : 0,
    statusText: toScalarString(obj["statusText"], ""),
    ...ifDefined(asOptString(obj["protocol"]), (defined) => ({ protocol: defined })),
    ...ifDefined(toOptScalarString(obj["mimeType"]), (defined) => ({ mimeType: defined })),
    ...ifDefined(remoteIp !== undefined && remoteIp !== "" ? remoteIp : undefined, (defined) => ({
      remoteIPAddress: defined,
    })),
    ...ifDefined(validNonnegativeInt(asOptNumber(obj["encodedDataLength"])), (defined) => ({
      encodedDataLength: defined,
    })),
    headers: toHeaders(obj["headers"]),
    ...ifDefined(parseTiming(obj["timing"]), (defined) => ({ timing: defined })),
  };
};

const splitPair = (part: string): { name: string; value: string } => {
  const s = part.trim();
  const i = s.indexOf("=");
  // A cookie without "=" is a value with an empty name (RFC 6265bis).
  return i < 0 ? { name: "", value: s } : { name: s.slice(0, i), value: s.slice(i + 1) };
};

const requestCookies = (cookieHeader: string | undefined): BrowserHARCookie[] =>
  (cookieHeader ?? "")
    .split(";")
    .filter((part) => part.trim() !== "")
    .map(splitPair);

const COOKIE_ATTRIBUTES = new Map<string, (c: BrowserHARCookie, v: string) => void>([
  ["path", (c, v) => (c.path = v)],
  ["domain", (c, v) => (c.domain = v)],
  [
    "expires",
    (c, v) => {
      const date = new Date(v);
      c.expires = Number.isNaN(date.getTime()) ? v : date.toISOString();
    },
  ],
  ["httponly", (c) => (c.httpOnly = true)],
  ["secure", (c) => (c.secure = true)],
  ["samesite", (c, v) => (c.sameSite = v)],
]);

const parseSetCookie = (line: string): BrowserHARCookie => {
  const [pair = "", ...attributes] = line.split(";");
  const cookie: BrowserHARCookie = splitPair(pair);
  for (const attribute of attributes) {
    // Unlike the name=value pair, a bare attribute (`Secure`) is a name.
    const [name = "", ...value] = attribute.split("=");
    COOKIE_ATTRIBUTES.get(name.trim().toLowerCase())?.(cookie, value.join("=").trim());
  }
  return cookie;
};

/** CDP joins repeated `Set-Cookie` headers with newlines. */
const responseCookies = (setCookie: string | undefined): BrowserHARCookie[] =>
  (setCookie ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(parseSetCookie);

const queryString = (url: string): BrowserHARHeader[] => {
  const parsed = URL.parse(url);
  if (!parsed) return [];
  return [...parsed.searchParams].map(([name, value]) => ({ name, value }));
};

const header = (h: HeaderMap | undefined, name: string): string | undefined => {
  if (!h) return undefined;
  const key = Object.keys(h).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : h[key];
};

const span = (a: number | undefined, b: number | undefined): number =>
  a !== undefined && b !== undefined && a >= 0 && b >= a ? b - a : -1;

const httpVersion = (protocol: string | undefined): string => {
  const p = protocol ? protocol.toLowerCase() : "";
  if (p === "h2") return "HTTP/2.0";
  if (p === "h3" || p.startsWith("h3-")) return "HTTP/3.0";
  return p ? p.toUpperCase() : "HTTP/1.1";
};

function computeHarTimings(
  t: CdpHarTiming | undefined,
  endTimestamp: CdpJsonValue,
): ComputedHarTimings {
  const startMs = t?.requestTime !== undefined ? t.requestTime * 1000 : undefined;
  const endMs = typeof endTimestamp === "number" ? endTimestamp * 1000 : undefined;
  const dns = span(t?.dnsStart, t?.dnsEnd);
  const connect = span(t?.connectStart, t?.connectEnd);
  const ssl = span(t?.sslStart, t?.sslEnd);
  const send = Math.max(0, span(t?.sendStart, t?.sendEnd));
  const receiveHeadersEnd = t?.receiveHeadersEnd;
  const wait = span(t?.sendEnd, receiveHeadersEnd);
  const receive =
    startMs !== undefined && endMs !== undefined && receiveHeadersEnd !== undefined
      ? Math.max(0, endMs - (startMs + receiveHeadersEnd))
      : -1;
  // Queueing before the first network phase; ssl is inside connect, so it is not summed.
  const blocked =
    [t?.dnsStart, t?.connectStart, t?.sendStart].find((v) => v !== undefined && v >= 0) ?? -1;
  const totalTime = [blocked, dns, connect, send, wait, receive].reduce(
    (a, b) => a + Math.max(0, b),
    0,
  );
  return {
    timings: { blocked, dns, connect, ssl, send, wait, receive },
    totalTime,
  };
}

export class CdpHarRecorder {
  private pending = new Map<string, Pending>();
  private entries: BrowserHAREntry[] = [];
  private pages = new Map<string, BrowserHARPage>();
  /** Request extra info can arrive before or after the main event; kept until both are seen. */
  private extraRequestHeaders = new Map<string, HeaderMap>();
  private extraResponseHeaders = new Map<string, HeaderMap>();
  /** Body fetches still in flight; `flush()` waits for them. */
  private bodyJobs = new Set<Promise<void>>();
  private readonly redact: ReadonlySet<string>;

  constructor(
    private readonly options: CdpHarOptions = {},
    private readonly browserName = "Chromium",
  ) {
    this.redact = new Set(options.redactHeaders?.map((name) => name.toLowerCase()));
  }

  reset(): void {
    // Bodies still loading land on the discarded entries.
    this.bodyJobs.clear();
    this.pending.clear();
    this.entries = [];
    this.pages.clear();
    this.extraRequestHeaders.clear();
    this.extraResponseHeaders.clear();
  }

  /** `key` must be unique per request across sessions (e.g. `${sessionId}:${requestId}`). */
  onRequestWillBeSent(key: string, pageref: string, rawParams: CdpJsonObject): void {
    const p = rawParams;
    const prior = this.pending.get(key);
    const redirectResponse = parseResponse(p["redirectResponse"]);
    if (prior && redirectResponse) {
      // A redirect reuses the request id: close the previous hop with its 3xx response.
      prior.response = redirectResponse;
      prior.responseHeaders = redirectResponse.headers;
      this.finish(key, prior, p["timestamp"], redirectResponse.encodedDataLength);
    }
    const request = parseRequest(p["request"]);
    const { urlFilter } = this.options;
    if (urlFilter !== undefined && !matchUrl(urlFilter, request.url)) {
      this.extraRequestHeaders.delete(key);
      return;
    }
    let page = this.pages.get(pageref);
    if (!page) {
      page = {
        id: pageref,
        title: "",
        startedDateTime: new Date().toISOString(),
        pageTimings: { onContentLoad: -1, onLoad: -1 },
      };
      this.pages.set(pageref, page);
    }
    if (p["type"] === "Document") page.title = request.url;
    this.pending.set(key, {
      pageref,
      wallTimeMs:
        typeof p["wallTime"] === "number" ? validWallTimeMs(p["wallTime"] * 1000) : Date.now(),
      request,
      requestHeaders: {
        ...request.headers,
        ...this.extraRequestHeaders.get(key),
      },
      ...ifDefined(
        typeof p["type"] === "string" ? p["type"].toLowerCase() : undefined,
        (defined) => ({ resourceType: defined }),
      ),
    });
    this.extraRequestHeaders.delete(key);
  }

  onRequestExtraInfo(key: string, rawParams: CdpJsonObject): void {
    const headers = toHeaders(rawParams["headers"]);
    const entry = this.pending.get(key);
    if (entry) Object.assign(entry.requestHeaders, headers);
    else this.extraRequestHeaders.set(key, headers);
  }

  onResponseReceived(key: string, rawParams: CdpJsonObject): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    const response = parseResponse(rawParams["response"]);
    entry.response = response;
    entry.responseHeaders = {
      ...response?.headers,
      ...this.extraResponseHeaders.get(key),
    };
    this.extraResponseHeaders.delete(key);
  }

  onResponseExtraInfo(key: string, rawParams: CdpJsonObject): void {
    const headers = toHeaders(rawParams["headers"]);
    const entry = this.pending.get(key);
    if (entry?.response) {
      entry.responseHeaders = { ...entry.responseHeaders, ...headers };
    } else {
      this.extraResponseHeaders.set(key, headers);
    }
  }

  /** `fetchBody` is called when bodies are embedded; `flush()` waits for it. */
  onLoadingFinished(key: string, rawParams: CdpJsonObject, fetchBody?: CdpHarBodyFetcher): void {
    const entry = this.pending.get(key);
    if (!entry) {
      this.dropExtraInfo(key);
      return;
    }
    this.pending.delete(key);
    const done = this.finish(key, entry, rawParams["timestamp"], rawParams["encodedDataLength"]);
    if (!done || !fetchBody || this.options.content === "omit") return;
    const content = done.response.content;
    const job: Promise<void> = fetchBody()
      .then((result) => this.embedBody(content, result))
      // A body Chromium already evicted (or a closed tab) just stays out of the HAR.
      .catch(ignoreBestEffortFailure)
      .finally(() => this.bodyJobs.delete(job));
    this.bodyJobs.add(job);
  }

  /** Resolves once every started body fetch has landed in its entry. */
  async flush(): Promise<void> {
    await Promise.all(this.bodyJobs);
  }

  async writeHar(filePath: string): Promise<void> {
    await this.flush();
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify(this.toHAR(), null, 2));
  }

  onLoadingFailed(key: string, rawParams: CdpJsonObject): void {
    const entry = this.pending.get(key);
    if (!entry) {
      this.dropExtraInfo(key);
      return;
    }
    this.pending.delete(key);
    this.extraResponseHeaders.delete(key);
    const postData = entry.request.postData;
    const errorText = toScalarString(rawParams["errorText"], "Request failed");
    this.entries.push({
      ...this.requestPart(entry, postData, ""),
      response: {
        status: 0,
        statusText: errorText,
        httpVersion: "",
        headers: [],
        cookies: [],
        redirectURL: "",
        headersSize: -1,
        bodySize: 0,
        content: { size: 0, mimeType: "application/octet-stream" },
      },
      cache: {},
      timings: { blocked: 0, dns: -1, connect: -1, ssl: -1, send: 0, wait: -1, receive: -1 },
      time: 0,
      ...ifTruthy(entry.resourceType, (v) => ({ _resourceType: v })),
      _failureText: errorText,
    });
  }

  toHAR(): BrowserHAR {
    // Requests that have a response but no loadingFinished yet (body still streaming) still count.
    const inFlight = new CdpHarRecorder(this.options, this.browserName);
    for (const [key, entry] of this.pending) {
      if (entry.response) {
        inFlight.finish(key, { ...entry }, undefined, entry.response.encodedDataLength);
      }
    }
    return {
      log: {
        version: "1.2",
        creator: { name: "spana", version: "dev" },
        browser: { name: this.browserName },
        pages: Array.from(this.pages.values(), (page) => Object.assign({}, page)),
        entries: [...this.entries, ...inFlight.entries],
      },
    };
  }

  private requestPart(entry: Pending, postData: string | undefined, version: string) {
    const req = entry.request;
    const url = req.url;
    return {
      pageref: entry.pageref,
      startedDateTime: new Date(entry.wallTimeMs).toISOString(),
      request: {
        method: req.method,
        url,
        httpVersion: version,
        headers: this.harHeaders(entry.requestHeaders),
        cookies: this.cookies(requestCookies(header(entry.requestHeaders, "cookie")), "cookie"),
        queryString: queryString(url),
        headersSize: -1,
        bodySize: postData ? Buffer.byteLength(postData) : 0,
        ...ifTruthy(postData, (val) => ({
          postData: {
            mimeType: header(entry.requestHeaders, "content-type") || "application/octet-stream",
            text: val,
          },
        })),
      },
    };
  }

  /** Extra info of a request that is not recorded (urlFilter) must not pile up until reset(). */
  private dropExtraInfo(key: string): void {
    this.extraRequestHeaders.delete(key);
    this.extraResponseHeaders.delete(key);
  }

  private harHeaders(h: HeaderMap): BrowserHARHeader[] {
    return Object.entries(h).map(([name, value]) => ({
      name,
      value: this.redact.has(name.toLowerCase()) ? REDACTED : value,
    }));
  }

  private cookies(list: BrowserHARCookie[], headerName: string): BrowserHARCookie[] {
    return this.redact.has(headerName) ? list.map((c) => ({ ...c, value: REDACTED })) : list;
  }

  private embedBody(content: BrowserHAREntry["response"]["content"], result: CdpJsonObject): void {
    const body = asOptString(result["body"]);
    if (body === undefined) return;
    const base64 = result["base64Encoded"] === true;
    const bytes = Buffer.from(body, base64 ? "base64" : "utf8");
    const max = this.options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    content.size = bytes.length;
    if (base64) content.encoding = "base64";
    if (bytes.length <= max) {
      content.text = body;
      return;
    }
    const kept = bytes.subarray(0, max);
    content.text = kept.toString(base64 ? "base64" : "utf8");
    content.comment = `truncated to ${max} of ${bytes.length} bytes`;
  }

  protected finish(
    key: string,
    entry: Pending,
    endTimestamp: CdpJsonValue,
    encoded: CdpJsonValue,
  ): BrowserHAREntry | undefined {
    this.pending.delete(key);
    const res = entry.response;
    if (!res) return undefined;
    const headers = entry.responseHeaders ?? {};
    const version = httpVersion(res.protocol);
    const { timings, totalTime } = computeHarTimings(res.timing, endTimestamp);
    const size = validNonnegativeInt(asOptNumber(encoded)) ?? 0;
    const done: BrowserHAREntry = {
      ...this.requestPart(entry, entry.request.postData, version),
      time: totalTime,
      response: {
        status: res.status,
        statusText: res.statusText,
        httpVersion: version,
        headers: this.harHeaders(headers),
        cookies: this.cookies(responseCookies(header(headers, "set-cookie")), "set-cookie"),
        redirectURL: header(headers, "location") ?? "",
        headersSize: -1,
        bodySize: size,
        content: {
          size,
          mimeType: header(headers, "content-type") ?? res.mimeType ?? "application/octet-stream",
        },
      },
      cache: {},
      timings,
      ...whenObj(res.remoteIPAddress, { serverIPAddress: res.remoteIPAddress }),
      ...ifTruthy(entry.resourceType, (v) => ({ _resourceType: v })),
    };
    this.entries.push(done);
    return done;
  }
}

export const createCdpHarRecorder = (options?: CdpHarOptions): CdpHarRecorder =>
  new CdpHarRecorder(options);
