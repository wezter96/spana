import { isCdpJsonObject, type CdpJsonObject, type CdpJsonValue } from "../channels/cdp-client.js";
import { ifTruthy, whenObj } from "../core/compact.js";
/**
 * HAR 1.2 recording for the Direct CDP engine, built from `Network.*` events, so
 * `artifacts.har` and `app.getHAR()` work without Playwright. Same entry shape as the Playwright
 * driver's HAR (no response bodies).
 */
import { asOptNumber, asOptString } from "../core/type-guards.js";
import type {
  BrowserHAR,
  BrowserHAREntry,
  BrowserHARHeader,
  BrowserHARPage,
} from "./raw-driver.js";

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
  response?: CdpHarResponse;
  responseHeaders?: HeaderMap;
}

interface ComputedHarTimings {
  readonly timings: BrowserHAREntry["timings"];
  readonly totalTime: number;
}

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
    requestTime: asOptNumber(obj["requestTime"]),
    dnsStart: asOptNumber(obj["dnsStart"]),
    dnsEnd: asOptNumber(obj["dnsEnd"]),
    connectStart: asOptNumber(obj["connectStart"]),
    connectEnd: asOptNumber(obj["connectEnd"]),
    sslStart: asOptNumber(obj["sslStart"]),
    sslEnd: asOptNumber(obj["sslEnd"]),
    sendStart: asOptNumber(obj["sendStart"]),
    sendEnd: asOptNumber(obj["sendEnd"]),
    receiveHeadersEnd: asOptNumber(obj["receiveHeadersEnd"]),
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
    postData: asOptString(obj["postData"]),
  };
};

const parseResponse = (value: CdpJsonValue): CdpHarResponse | undefined => {
  const obj = asCdpObject(value);
  if (!obj) return undefined;
  const rawStatus = obj["status"];
  const remoteIp = toOptScalarString(obj["remoteIPAddress"]);
  return {
    status: rawStatus !== undefined && rawStatus !== null ? Number(rawStatus) : 0,
    statusText: toScalarString(obj["statusText"], ""),
    protocol: asOptString(obj["protocol"]),
    mimeType: toOptScalarString(obj["mimeType"]),
    remoteIPAddress: remoteIp !== undefined && remoteIp !== "" ? remoteIp : undefined,
    encodedDataLength: asOptNumber(obj["encodedDataLength"]),
    headers: toHeaders(obj["headers"]),
    timing: parseTiming(obj["timing"]),
  };
};

const harHeaders = (h: HeaderMap): BrowserHARHeader[] =>
  Object.entries(h).map(([name, value]) => ({ name, value }));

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
  const totalTime = [dns, connect, send, wait, receive].reduce((a, b) => a + Math.max(0, b), 0);
  return {
    timings: { blocked: 0, dns, connect, ssl, send, wait, receive },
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

  constructor(private readonly browserName = "Chromium") {}

  reset(): void {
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
    const request = parseRequest(p["request"]);
    if (p["type"] === "Document") page.title = request.url;
    this.pending.set(key, {
      pageref,
      wallTimeMs: typeof p["wallTime"] === "number" ? p["wallTime"] * 1000 : Date.now(),
      request,
      requestHeaders: {
        ...request.headers,
        ...this.extraRequestHeaders.get(key),
      },
      resourceType: typeof p["type"] === "string" ? p["type"].toLowerCase() : undefined,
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

  onLoadingFinished(key: string, rawParams: CdpJsonObject): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    if (entry.response)
      this.finish(key, entry, rawParams["timestamp"], rawParams["encodedDataLength"]);
  }

  onLoadingFailed(key: string, rawParams: CdpJsonObject): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    this.extraResponseHeaders.delete(key);
    const postData = entry.request.postData;
    this.entries.push({
      ...this.requestPart(entry, postData, ""),
      response: {
        status: 0,
        statusText: toScalarString(rawParams["errorText"], "Request failed"),
        httpVersion: "",
        headers: [],
        redirectURL: "",
        headersSize: -1,
        bodySize: 0,
        content: { size: 0, mimeType: "application/octet-stream" },
      },
      cache: {},
      timings: { blocked: 0, dns: -1, connect: -1, ssl: -1, send: 0, wait: -1, receive: -1 },
      time: 0,
      ...ifTruthy(entry.resourceType, (v) => ({ _resourceType: v })),
    });
  }

  toHAR(): BrowserHAR {
    // Requests that have a response but no loadingFinished yet (body still streaming) still count.
    const inFlight = new CdpHarRecorder(this.browserName);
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
        headers: harHeaders(entry.requestHeaders),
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

  protected finish(
    key: string,
    entry: Pending,
    endTimestamp: CdpJsonValue,
    encoded: CdpJsonValue,
  ): void {
    this.pending.delete(key);
    const res = entry.response;
    if (!res) return;
    const headers = entry.responseHeaders ?? {};
    const version = httpVersion(res.protocol);
    const { timings, totalTime } = computeHarTimings(res.timing, endTimestamp);
    const size = typeof encoded === "number" ? encoded : 0;
    this.entries.push({
      ...this.requestPart(entry, entry.request.postData, version),
      time: totalTime,
      response: {
        status: res.status,
        statusText: res.statusText,
        httpVersion: version,
        headers: harHeaders(headers),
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
    });
  }
}
