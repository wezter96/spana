import { ifTruthy, whenObj } from "../core/compact.js";
/**
 * HAR 1.2 recording for the Direct CDP engine, built from `Network.*` events, so
 * `artifacts.har` and `app.getHAR()` work without Playwright. Same entry shape as the Playwright
 * driver's HAR (no response bodies).
 */
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import type {
  BrowserHAR,
  BrowserHAREntry,
  BrowserHARHeader,
  BrowserHARPage,
} from "./raw-driver.js";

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
  headers: Record<string, string>;
  postData?: string;
}

interface CdpHarResponse {
  status: number;
  statusText: string;
  protocol?: string;
  mimeType?: string;
  remoteIPAddress?: string;
  encodedDataLength?: number;
  headers: Record<string, string>;
  timing?: CdpHarTiming;
}

interface Pending {
  pageref: string;
  wallTimeMs: number;
  request: CdpHarRequest;
  requestHeaders: Record<string, string>;
  resourceType?: string;
  response?: CdpHarResponse;
  responseHeaders?: Record<string, string>;
}

const toScalarString = (value: unknown, fallback: string): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
};

const toOptScalarString = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
};

const toHeaders = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  for (const [k, v] of Object.entries(value)) out[k] = toScalarString(v, "");
  return out;
};

const parseTiming = (value: unknown): CdpHarTiming | undefined => {
  if (!isRecord(value)) return undefined;
  return {
    requestTime: asOptNumber(value["requestTime"]),
    dnsStart: asOptNumber(value["dnsStart"]),
    dnsEnd: asOptNumber(value["dnsEnd"]),
    connectStart: asOptNumber(value["connectStart"]),
    connectEnd: asOptNumber(value["connectEnd"]),
    sslStart: asOptNumber(value["sslStart"]),
    sslEnd: asOptNumber(value["sslEnd"]),
    sendStart: asOptNumber(value["sendStart"]),
    sendEnd: asOptNumber(value["sendEnd"]),
    receiveHeadersEnd: asOptNumber(value["receiveHeadersEnd"]),
  };
};

const parseRequest = (value: unknown): CdpHarRequest => {
  if (!isRecord(value)) {
    return { url: "", method: "GET", headers: {} };
  }
  return {
    url: toScalarString(value["url"], ""),
    method: toScalarString(value["method"], "GET"),
    headers: toHeaders(value["headers"]),
    postData: asOptString(value["postData"]),
  };
};

const parseResponse = (value: unknown): CdpHarResponse | undefined => {
  if (!isRecord(value)) return undefined;
  const rawStatus = value["status"];
  const remoteIp = toOptScalarString(value["remoteIPAddress"]);
  return {
    status: rawStatus !== undefined && rawStatus !== null ? Number(rawStatus) : 0,
    statusText: toScalarString(value["statusText"], ""),
    protocol: asOptString(value["protocol"]),
    mimeType: toOptScalarString(value["mimeType"]),
    remoteIPAddress: remoteIp !== undefined && remoteIp !== "" ? remoteIp : undefined,
    encodedDataLength: asOptNumber(value["encodedDataLength"]),
    headers: toHeaders(value["headers"]),
    timing: parseTiming(value["timing"]),
  };
};

const harHeaders = (h: Record<string, string>): BrowserHARHeader[] =>
  Object.entries(h).map(([name, value]) => ({ name, value }));

const queryString = (url: string): BrowserHARHeader[] => {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
};

const header = (h: Record<string, string> | undefined, name: string): string | undefined => {
  if (!h) return undefined;
  const key = Object.keys(h).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : h[key];
};

const span = (a: number | undefined, b: number | undefined): number =>
  a !== undefined && b !== undefined && a >= 0 && b >= a ? b - a : -1;

const httpVersion = (protocol: unknown): string => {
  const p = typeof protocol === "string" ? protocol.toLowerCase() : "";
  if (p === "h2") return "HTTP/2.0";
  if (p === "h3" || p.startsWith("h3-")) return "HTTP/3.0";
  return p ? p.toUpperCase() : "HTTP/1.1";
};

export class CdpHarRecorder {
  private pending = new Map<string, Pending>();
  private entries: BrowserHAREntry[] = [];
  private pages = new Map<string, BrowserHARPage>();
  /** Request extra info can arrive before or after the main event; kept until both are seen. */
  private extraRequestHeaders = new Map<string, Record<string, string>>();
  private extraResponseHeaders = new Map<string, Record<string, string>>();

  constructor(private readonly browserName = "Chromium") {}

  reset(): void {
    this.pending.clear();
    this.entries = [];
    this.pages.clear();
    this.extraRequestHeaders.clear();
    this.extraResponseHeaders.clear();
  }

  /** `key` must be unique per request across sessions (e.g. `${sessionId}:${requestId}`). */
  onRequestWillBeSent(key: string, pageref: string, rawParams: unknown): void {
    const p = isRecord(rawParams) ? rawParams : {};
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

  onRequestExtraInfo(key: string, rawParams: unknown): void {
    const p = isRecord(rawParams) ? rawParams : {};
    const headers = toHeaders(p["headers"]);
    const entry = this.pending.get(key);
    if (entry) Object.assign(entry.requestHeaders, headers);
    else this.extraRequestHeaders.set(key, headers);
  }

  onResponseReceived(key: string, rawParams: unknown): void {
    const p = isRecord(rawParams) ? rawParams : {};
    const entry = this.pending.get(key);
    if (!entry) return;
    const response = parseResponse(p["response"]);
    entry.response = response;
    entry.responseHeaders = {
      ...response?.headers,
      ...this.extraResponseHeaders.get(key),
    };
    this.extraResponseHeaders.delete(key);
  }

  onResponseExtraInfo(key: string, rawParams: unknown): void {
    const p = isRecord(rawParams) ? rawParams : {};
    const headers = toHeaders(p["headers"]);
    const entry = this.pending.get(key);
    if (entry?.response) {
      entry.responseHeaders = { ...entry.responseHeaders, ...headers };
    } else {
      this.extraResponseHeaders.set(key, headers);
    }
  }

  onLoadingFinished(key: string, rawParams: unknown): void {
    const p = isRecord(rawParams) ? rawParams : {};
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    if (entry.response) this.finish(key, entry, p["timestamp"], p["encodedDataLength"]);
  }

  onLoadingFailed(key: string, rawParams: unknown): void {
    const p = isRecord(rawParams) ? rawParams : {};
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    this.extraResponseHeaders.delete(key);
    const req = entry.request;
    const postData = req.postData;
    this.entries.push({
      ...this.requestPart(entry, postData, ""),
      response: {
        status: 0,
        statusText: toScalarString(p["errorText"], "Request failed"),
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

  protected finish(key: string, entry: Pending, endTimestamp: unknown, encoded: unknown): void {
    this.pending.delete(key);
    const res = entry.response;
    if (!res) return;
    const headers = entry.responseHeaders ?? {};
    const version = httpVersion(res.protocol);
    const t = res.timing;
    const requestTime = t?.requestTime;
    const startMs = requestTime !== undefined ? requestTime * 1000 : undefined;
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
    const size = typeof encoded === "number" ? encoded : 0;
    const postData = entry.request.postData;
    this.entries.push({
      ...this.requestPart(entry, postData, version),
      time: [dns, connect, send, wait, receive].reduce((a, b) => a + Math.max(0, b), 0),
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
      timings: { blocked: 0, dns, connect, ssl, send, wait, receive },
      ...whenObj(res.remoteIPAddress, { serverIPAddress: res.remoteIPAddress }),
      ...ifTruthy(entry.resourceType, (v) => ({ _resourceType: v })),
    });
  }
}
