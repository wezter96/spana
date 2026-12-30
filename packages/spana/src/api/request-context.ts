import { Option, Predicate, Schema } from "effect";
import { ifDefined, ifTruthy } from "../core/compact.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { BrowserCookie } from "../drivers/raw-driver.js";

/** Key/value header entry matching Playwright's `APIResponse.headersArray()`. */
interface ApiResponseHeaderEntry {
  name: string;
  value: string;
}

/** LocalStorage entry inside a Playwright-compatible `storageState` payload. */
interface ApiStorageStateOrigin {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

/** Playwright-compatible cookie + origin storage snapshot. */
interface ApiStorageState {
  cookies: BrowserCookie[];
  origins: ApiStorageStateOrigin[];
}

/** File descriptor accepted by `ApiRequestOptions.multipart`. */
interface ApiMultipartFile {
  name: string;
  mimeType?: string;
  buffer: Buffer | Uint8Array;
}

type ApiMultipartValue = string | number | boolean | Blob | ApiMultipartFile;

type ApiQueryParams = Record<string, string | number | boolean | undefined> | URLSearchParams;

type ApiFormData = Record<string, string | number | boolean> | URLSearchParams;

/** Per-request options for `ApiRequestContext` (Playwright `APIRequestContext` + Spana aliases). */
export interface ApiRequestOptions {
  /** Extra HTTP headers merged on top of context defaults (case-insensitive override). */
  headers?: Record<string, string>;
  /** Query string parameters appended to the URL. */
  params?: ApiQueryParams;
  /** Alias for `params` (backward compatibility with Spana's earlier `app.request`). */
  query?: Record<string, string | number | boolean | undefined>;
  /** Request body: JSON value, string, Uint8Array/Buffer, FormData, Blob, or URLSearchParams. */
  data?: unknown;
  /** Alias for `data` (backward compatibility with Spana's earlier `app.request`). */
  body?: unknown;
  /** URL-encoded form body (`application/x-www-form-urlencoded`). */
  form?: ApiFormData;
  /** Multipart form-data body (`multipart/form-data`). */
  multipart?: Record<string, ApiMultipartValue> | FormData;
  /** Request timeout in milliseconds. */
  timeout?: number;
  /** Throw an Error when the response status is outside 200-299 (default: `false`). */
  failOnStatusCode?: boolean;
  /** Maximum redirect hops to follow while syncing cookies (default: `10`). Set `0` to disable. */
  maxRedirects?: number;
  /** Ignore TLS certificate validation errors (supported on Bun via `tls.rejectUnauthorized`). */
  ignoreHTTPSErrors?: boolean;
  /** Optional AbortSignal to cancel the request. */
  signal?: AbortSignal;
}

/**
 * Dual-mode response headers: callable as `res.headers()` returning a lowercase-keyed plain
 * object (Playwright `APIResponse.headers()` parity) AND implements Fetch `Headers` methods
 * (`res.headers.get(...)`, `res.headers.forEach(...)`, `res.headers.has(...)`, iteration) for
 * full backward compatibility with earlier Spana `app.request` callers.
 */
export interface ApiResponseHeaders extends Headers {
  (): Record<string, string>;
}

/** HTTP response returned by `ApiRequestContext` methods. */
export interface ApiResponse<T = unknown> {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  /**
   * Parsed JSON or text response payload for convenience (backward compatibility with earlier
   * Spana `app.request` callers). `undefined` for binary responses such as images or PDFs.
   */
  readonly data: T;
  /**
   * Response headers: call `res.headers()` for a lowercase-keyed plain object (Playwright parity),
   * or use Fetch `Headers` methods like `res.headers.get("content-type")` and `res.headers.forEach(...)`.
   */
  readonly headers: ApiResponseHeaders;
  /** Raw response header entries preserving order and duplicate header names (Playwright parity). */
  headersArray(): ApiResponseHeaderEntry[];
  /** Response body decoded as UTF-8 text. */
  text(): Promise<string>;
  /** Response body parsed as JSON. */
  json<U = T>(): Promise<U>;
  /** Raw binary response bytes. */
  body(): Promise<Uint8Array>;
  /** Release the buffered response body. */
  dispose(): Promise<void>;
}

/**
 * First-class HTTP API request context (Playwright `APIRequestContext` + Cypress `cy.request()`
 * parity) with RFC 6265 cookie jar and optional live browser auth sharing.
 */
export interface ApiRequestContext {
  fetch<T = unknown>(
    url: string,
    init?: ApiRequestOptions & { method?: string },
  ): Promise<ApiResponse<T>>;
  get<T = unknown>(url: string, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  head<T = unknown>(url: string, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  delete<T = unknown>(url: string, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  post<T = unknown>(url: string, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  post<T = unknown>(url: string, body: unknown, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  put<T = unknown>(url: string, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  put<T = unknown>(url: string, body: unknown, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  patch<T = unknown>(url: string, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  patch<T = unknown>(url: string, body: unknown, opts?: ApiRequestOptions): Promise<ApiResponse<T>>;
  /** Return the current cookies (and any seeded origins) in Playwright `storageState` format. */
  storageState(): Promise<ApiStorageState>;
  /** Dispose this request context and clear its in-memory cookie jar. */
  dispose(): Promise<void>;
}

/** Async adapter connecting `ApiRequestContext` to a live browser context's cookie store. */
export interface RequestContextCookieBridge {
  getCookies(urls?: string[]): Promise<BrowserCookie[]>;
  setCookies(cookies: BrowserCookie[]): Promise<void>;
  getCurrentUrl?(): Promise<string>;
}

/** Options accepted by `createRequestContext()`. */
export interface CreateRequestContextOptions {
  /** Base URL used to resolve relative request paths. */
  baseURL?: string;
  /** Default HTTP headers sent on every request. */
  extraHTTPHeaders?: Record<string, string>;
  /** Initial cookies (and optional origins) to seed the standalone cookie jar. */
  storageState?: Partial<ApiStorageState>;
  /** Default request timeout in milliseconds. */
  timeout?: number;
  /** Default `failOnStatusCode` setting for requests in this context (default: `false`). */
  failOnStatusCode?: boolean;
  /** Default `maxRedirects` setting for requests in this context (default: `10`). */
  maxRedirects?: number;
  /** Default `ignoreHTTPSErrors` setting for requests in this context (default: `false`). */
  ignoreHTTPSErrors?: boolean;
  /** Live browser cookie bridge (when bound to `app` or a browser-backed fixture). */
  cookieBridge?: RequestContextCookieBridge;
  /** Optional `StepRecorder` so each request is recorded in reports/traces. */
  stepRecorder?: StepRecorder;
  /** Custom step wrapper (used by `app.ts` to reuse tracing + active-driver hooks). */
  runStep?: <A>(command: string, action: () => Promise<A>) => Promise<A>;
  /** Optional dynamic base URL resolver (used by `app.ts` to follow page navigation). */
  resolveBaseUrl?: () => Promise<string | undefined>;
  /** Optional custom `fetch` implementation for testing. */
  fetchFn?: typeof fetch;
}

// ── RFC 6265 Set-Cookie Parsing & Matching ──────────────────────────────────

const SAME_SITE_MAP = new Map<string, BrowserCookie["sameSite"]>([
  ["strict", "Strict"],
  ["lax", "Lax"],
  ["none", "None"],
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const COOKIE_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const JsonFromStringSchema = Schema.fromJsonString(Schema.Json);

const BINARY_CONTENT_TYPE_PREFIXES = [
  "image/",
  "audio/",
  "video/",
  "font/",
  "application/octet-stream",
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/wasm",
  "application/protobuf",
];

function applyCookieDomain(cookie: BrowserCookie, value: string): void {
  // RFC 6265: any explicit Domain= attribute creates a domain-matching cookie across subdomains.
  // Chrome CDP Network.setCookie requires a leading dot to match subdomains (without it, CDP treats
  // it as host-only). Preserve subdomain matching by normalizing to a leading dot.
  const bare = value.replace(/^\.+/, "").toLowerCase();
  cookie.domain = bare ? `.${bare}` : value;
  delete cookie.url;
}

interface ParsedCookieState {
  cookie: BrowserCookie;
  hasMaxAge: boolean;
}

const SET_COOKIE_ATTR_HANDLERS = new Map<string, (state: ParsedCookieState, value: string) => void>(
  [
    [
      "path",
      (state, v) => {
        if (v) state.cookie.path = v;
      },
    ],
    [
      "domain",
      (state, v) => {
        if (v) applyCookieDomain(state.cookie, v);
      },
    ],
    [
      "httponly",
      (state) => {
        state.cookie.httpOnly = true;
      },
    ],
    [
      "secure",
      (state) => {
        state.cookie.secure = true;
      },
    ],
    [
      "samesite",
      (state, v) => {
        const sameSite = SAME_SITE_MAP.get(v.toLowerCase());
        if (sameSite) state.cookie.sameSite = sameSite;
      },
    ],
    [
      "max-age",
      (state, v) => {
        if (!/^-?\d+$/.test(v)) return;
        const sec = Number.parseInt(v, 10);
        if (!Number.isFinite(sec)) return;
        // RFC 6265 §5.2.2: Max-Age takes precedence over Expires regardless of attribute order.
        state.hasMaxAge = true;
        state.cookie.expires = sec <= 0 ? 0 : Math.floor(Date.now() / 1000) + sec;
      },
    ],
    [
      "expires",
      (state, v) => {
        if (state.hasMaxAge) return;
        const ts = Date.parse(v);
        if (Number.isFinite(ts)) state.cookie.expires = Math.floor(ts / 1000);
      },
    ],
  ],
);

function applySetCookieAttribute(state: ParsedCookieState, attr: string): void {
  const eqIdx = attr.indexOf("=");
  const rawK = eqIdx >= 0 ? attr.slice(0, eqIdx) : attr;
  const rawV = eqIdx >= 0 ? attr.slice(eqIdx + 1) : "";
  const handler = SET_COOKIE_ATTR_HANDLERS.get(rawK.trim().toLowerCase());
  if (handler) handler(state, rawV.trim());
}

/**
 * Parse a single `Set-Cookie` header value into a `BrowserCookie` relative to `originUrl`.
 * Follows RFC 6265 attribute precedence (`Max-Age` over `Expires`) and normalizes explicit
 * `Domain=` values with a leading dot for CDP subdomain-matching compatibility.
 */
export function parseSetCookieHeader(headerValue: string, originUrl: URL): BrowserCookie | null {
  const parts = headerValue.split(";").map((p) => p.trim());
  const first = parts[0];
  if (!first) return null;
  const eqIdx = first.indexOf("=");
  if (eqIdx <= 0) return null;
  const name = first.slice(0, eqIdx).trim();
  if (!name) return null;
  const state: ParsedCookieState = {
    cookie: {
      name,
      value: first.slice(eqIdx + 1).trim(),
      url: `${originUrl.origin}/`,
      path: "/",
    },
    hasMaxAge: false,
  };
  for (const attr of parts.slice(1)) {
    applySetCookieAttribute(state, attr);
  }
  return state.cookie;
}

/**
 * Split a comma-joined `Set-Cookie` header string into individual cookie headers without
 * breaking commas inside `Expires=Wed, 21 Oct 2015 07:28:00 GMT`.
 */
export function splitSetCookieHeader(header: string): string[] {
  const trimmed = header.trim();
  if (!trimmed) return [];
  const results: string[] = [];
  let start = 0;

  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== ",") continue;
    let next = i + 1;
    while (next < trimmed.length && (trimmed[next] === " " || trimmed[next] === "\t")) {
      next++;
    }
    const candidate = trimmed.slice(next);
    if (COOKIE_TOKEN_RE.test(candidate)) {
      const part = trimmed.slice(start, i).trim();
      if (part) results.push(part);
      start = next;
      i = next - 1;
    }
  }

  const tail = trimmed.slice(start).trim();
  if (tail) results.push(tail);
  return results;
}

/** Extract individual `Set-Cookie` header strings using `getSetCookie()` with fallback splitting. */
export function extractRawSetCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    const list = headers.getSetCookie();
    if (Array.isArray(list)) return list;
  }
  const single = headers.get("set-cookie");
  return single ? splitSetCookieHeader(single) : [];
}

function isIpLiteral(hostname: string): boolean {
  return IPV4_RE.test(hostname) || hostname.includes(":");
}

function cookieDomainMatches(cookie: BrowserCookie, hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (cookie.domain) {
    const rawDomain = cookie.domain.toLowerCase();
    if (rawDomain.startsWith(".")) {
      const bare = rawDomain.slice(1);
      if (!bare) return false;
      if (host === bare) return true;
      if (isIpLiteral(host)) return false;
      return host.endsWith(`.${bare}`);
    }
    return host === rawDomain;
  }
  if (cookie.url) {
    try {
      return host === new URL(cookie.url).hostname.toLowerCase();
    } catch {
      return false;
    }
  }
  return false;
}

function cookiePathMatches(cookiePath: string, requestPath: string): boolean {
  const cPath = cookiePath || "/";
  const rPath = requestPath || "/";
  if (rPath === cPath) return true;
  if (!rPath.startsWith(cPath)) return false;
  return cPath.endsWith("/") || rPath.charAt(cPath.length) === "/";
}

function isCookieExpired(cookie: BrowserCookie, nowSec: number): boolean {
  return cookie.expires !== undefined && cookie.expires !== -1 && cookie.expires <= nowSec;
}

/** Check whether `cookie` matches `url` under RFC 6265 expiry, Secure, domain, and path rules. */
export function cookieMatchesUrl(
  cookie: BrowserCookie,
  url: URL,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (isCookieExpired(cookie, nowSec)) return false;
  if (cookie.secure && url.protocol !== "https:") return false;
  if (!cookieDomainMatches(cookie, url.hostname)) return false;
  return cookiePathMatches(cookie.path ?? "/", url.pathname);
}

function cookieIdentityKey(cookie: BrowserCookie): string {
  let domainKey = "";
  if (cookie.domain) {
    domainKey = `d:${cookie.domain.toLowerCase()}`;
  } else if (cookie.url) {
    try {
      domainKey = `u:${new URL(cookie.url).hostname.toLowerCase()}`;
    } catch {
      domainKey = `u:${cookie.url}`;
    }
  }
  const pathKey = cookie.path ?? "/";
  return `${cookie.name}\0${domainKey}\0${pathKey}`;
}

function sortAndDedupeCookies(cookies: BrowserCookie[]): BrowserCookie[] {
  const ordered = cookies.toSorted((a, b) => (b.path?.length ?? 1) - (a.path?.length ?? 1));
  const seen = new Set<string>();
  const result: BrowserCookie[] = [];
  for (const cookie of ordered) {
    if (seen.has(cookie.name)) continue;
    seen.add(cookie.name);
    result.push(cookie);
  }
  return result;
}

/** Format matched cookies into an outgoing `Cookie` header value. */
function formatCookieHeader(cookies: BrowserCookie[]): string {
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

/** Standalone in-memory RFC 6265 cookie jar. */
export class CookieJar {
  private readonly cookies = new Map<string, BrowserCookie>();

  setCookie(cookie: BrowserCookie, nowSec = Math.floor(Date.now() / 1000)): void {
    const key = cookieIdentityKey(cookie);
    if (isCookieExpired(cookie, nowSec)) {
      this.cookies.delete(key);
      return;
    }
    this.cookies.set(key, { ...cookie });
  }

  setCookies(cookies: readonly BrowserCookie[], nowSec = Math.floor(Date.now() / 1000)): void {
    for (const cookie of cookies) {
      this.setCookie(cookie, nowSec);
    }
  }

  setFromHeaders(
    headers: Headers,
    originUrl: URL,
    nowSec = Math.floor(Date.now() / 1000),
  ): BrowserCookie[] {
    const parsed: BrowserCookie[] = [];
    for (const line of extractRawSetCookies(headers)) {
      const cookie = parseSetCookieHeader(line, originUrl);
      if (!cookie) continue;
      this.setCookie(cookie, nowSec);
      parsed.push(cookie);
    }
    return parsed;
  }

  getMatching(url: URL, nowSec = Math.floor(Date.now() / 1000)): BrowserCookie[] {
    const matched: BrowserCookie[] = [];
    for (const [key, cookie] of this.cookies) {
      if (isCookieExpired(cookie, nowSec)) {
        this.cookies.delete(key);
        continue;
      }
      if (cookieMatchesUrl(cookie, url, nowSec)) {
        matched.push(cookie);
      }
    }
    return sortAndDedupeCookies(matched);
  }

  getAll(nowSec = Math.floor(Date.now() / 1000)): BrowserCookie[] {
    const result: BrowserCookie[] = [];
    for (const [key, cookie] of this.cookies) {
      if (isCookieExpired(cookie, nowSec)) {
        this.cookies.delete(key);
        continue;
      }
      result.push({ ...cookie });
    }
    return result;
  }

  clear(): void {
    this.cookies.clear();
  }
}

// ── Header / Body / Query Helpers ───────────────────────────────────────────

function hasHeaderIgnoreCase(headers: Record<string, string>, lowerName: string): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === lowerName);
}

function setHeaderIgnoreCase(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
  headers[name] = value;
}

function stripHeaderIgnoreCase(headers: Record<string, string>, lowerName: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) {
      delete headers[key];
    }
  }
}

function mergeHeaders(
  defaults: Record<string, string>,
  overrides?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(defaults)) {
    merged[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      setHeaderIgnoreCase(merged, k, v);
    }
  }
  return merged;
}

function appendQueryParams(url: URL, params: ApiQueryParams | undefined): void {
  if (!params) return;
  if (params instanceof URLSearchParams) {
    for (const [k, v] of params.entries()) {
      url.searchParams.append(k, v);
    }
    return;
  }
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) {
      url.searchParams.set(k, String(v));
    }
  }
}

function isBlobValue(val: unknown): val is Blob {
  return Object.prototype.toString.call(val) === "[object Blob]";
}

function isFormDataValue(val: unknown): val is FormData {
  return Object.prototype.toString.call(val) === "[object FormData]";
}

function isMultipartFilePart(val: ApiMultipartValue): val is ApiMultipartFile {
  return typeof val === "object" && "buffer" in val && "name" in val;
}

function buildMultipartFormData(multipart: Record<string, ApiMultipartValue> | FormData): FormData {
  if (isFormDataValue(multipart)) {
    return multipart;
  }
  const form = new FormData();
  for (const [fieldName, fieldVal] of Object.entries(multipart)) {
    if (isBlobValue(fieldVal)) {
      form.append(fieldName, fieldVal);
    } else if (isMultipartFilePart(fieldVal)) {
      const blob = new Blob([new Uint8Array(fieldVal.buffer)], {
        type: fieldVal.mimeType ?? "application/octet-stream",
      });
      form.append(fieldName, blob, fieldVal.name);
    } else {
      form.append(fieldName, String(fieldVal));
    }
  }
  return form;
}

function buildUrlEncodedForm(form: ApiFormData): string {
  if (form instanceof URLSearchParams) {
    return form.toString();
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) {
    params.set(k, String(v));
  }
  return params.toString();
}

function prepareRequestBody(
  method: string,
  init: ApiRequestOptions | undefined,
  headers: Record<string, string>,
): RequestInit["body"] {
  if (method === "GET" || method === "HEAD") {
    return undefined;
  }
  if (init?.multipart) {
    // Strip any explicit content-type so fetch generates the multipart boundary.
    stripHeaderIgnoreCase(headers, "content-type");
    return buildMultipartFormData(init.multipart);
  }
  if (init?.form) {
    if (!hasHeaderIgnoreCase(headers, "content-type")) {
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    return buildUrlEncodedForm(init.form);
  }
  const payload = init?.data !== undefined ? init.data : init?.body;
  if (payload === undefined) return undefined;
  if (
    typeof payload === "string" ||
    isFormDataValue(payload) ||
    isBlobValue(payload) ||
    payload instanceof URLSearchParams
  ) {
    return payload;
  }
  if (Predicate.isUint8Array(payload)) {
    return new Uint8Array(payload);
  }
  if (!hasHeaderIgnoreCase(headers, "content-type")) {
    headers["content-type"] = "application/json";
  }
  return JSON.stringify(payload);
}

function shouldSwitchRedirectToGet(status: number, method: string): boolean {
  return status === 303 || ((status === 301 || status === 302) && method === "POST");
}

function buildRequestSignal(
  timeoutMs: number | undefined,
  externalSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  const timeoutSignal =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  if (timeoutSignal && externalSignal) {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return timeoutSignal ?? externalSignal;
}

interface BunFetchInit extends RequestInit {
  tls?: { rejectUnauthorized?: boolean };
}

function buildResponseHeaders(headers: Headers): {
  map: Record<string, string>;
  entries: ApiResponseHeaderEntry[];
} {
  const map: Record<string, string> = {};
  const entries: ApiResponseHeaderEntry[] = [];
  for (const [name, value] of headers.entries()) {
    entries.push({ name, value });
    const lower = name.toLowerCase();
    if (lower === "set-cookie" && Object.hasOwn(map, lower)) {
      map[lower] = `${map[lower]}\n${value}`;
    } else {
      map[lower] = value;
    }
  }
  const rawSetCookies = extractRawSetCookies(headers);
  if (rawSetCookies.length > 0 && !entries.some((e) => e.name.toLowerCase() === "set-cookie")) {
    for (const value of rawSetCookies) {
      entries.push({ name: "set-cookie", value });
    }
    map["set-cookie"] = rawSetCookies.join("\n");
  }
  return { map, entries };
}

function isBinaryContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return BINARY_CONTENT_TYPE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function parseJsonOrText(rawText: string, contentType: string): Schema.Json {
  if (contentType.includes("application/json") || contentType.includes("+json")) {
    return Option.getOrElse(Schema.decodeOption(JsonFromStringSchema)(rawText), () => rawText);
  }
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return Option.getOrElse(Schema.decodeOption(JsonFromStringSchema)(rawText), () => rawText);
  }
  return rawText;
}

const API_REQUEST_OPTION_KEYS = new Set([
  "headers",
  "params",
  "query",
  "data",
  "body",
  "form",
  "multipart",
  "timeout",
  "failOnStatusCode",
  "maxRedirects",
  "ignoreHTTPSErrors",
  "signal",
]);

function isApiRequestOptionsObject(value: unknown): value is ApiRequestOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  return keys.every((key) => API_REQUEST_OPTION_KEYS.has(key));
}

function resolveBodyMethodArgs(
  arg2: unknown,
  arg3: ApiRequestOptions | undefined,
): ApiRequestOptions | undefined {
  if (arg3 !== undefined) {
    if (arg2 === undefined) return arg3;
    const explicitData = arg3.data !== undefined ? arg3.data : arg3.body;
    return { ...arg3, data: explicitData !== undefined ? explicitData : arg2 };
  }
  if (arg2 === undefined) return undefined;
  if (isApiRequestOptionsObject(arg2)) return arg2;
  return { data: arg2 };
}

function createApiResponseHeaders(
  rawHeaders: Headers,
  headerMap: Record<string, string>,
): ApiResponseHeaders {
  const fn = (): Record<string, string> => ({ ...headerMap });
  const getSetCookie =
    typeof rawHeaders.getSetCookie === "function"
      ? rawHeaders.getSetCookie.bind(rawHeaders)
      : (): string[] => [];
  return uncheckedCast<ApiResponseHeaders>(
    Object.assign(fn, {
      append: rawHeaders.append.bind(rawHeaders),
      delete: rawHeaders.delete.bind(rawHeaders),
      get: rawHeaders.get.bind(rawHeaders),
      getSetCookie,
      has: rawHeaders.has.bind(rawHeaders),
      set: rawHeaders.set.bind(rawHeaders),
      forEach: rawHeaders.forEach.bind(rawHeaders),
      entries: rawHeaders.entries.bind(rawHeaders),
      keys: rawHeaders.keys.bind(rawHeaders),
      values: rawHeaders.values.bind(rawHeaders),
      [Symbol.iterator]: rawHeaders[Symbol.iterator].bind(rawHeaders),
    }),
  );
}

function isAbsoluteHttpUrl(rawUrl: string): boolean {
  return rawUrl.startsWith("http://") || rawUrl.startsWith("https://");
}

function createApiResponse<T>(res: Response, finalUrl: URL, rawBytes: Uint8Array): ApiResponse<T> {
  const contentType = res.headers.get("content-type") ?? "";
  const { map: headerMap, entries: headerEntries } = buildResponseHeaders(res.headers);
  const decoder = new TextDecoder();
  let bytesRef: Uint8Array | null = rawBytes;
  let cachedText: string | undefined;

  const readBytes = (): Uint8Array => {
    if (bytesRef === null) {
      throw new Error("Response has been disposed");
    }
    return bytesRef;
  };

  const readText = (): string => {
    if (cachedText === undefined) {
      cachedText = decoder.decode(readBytes());
    }
    return cachedText;
  };

  const binary = isBinaryContentType(contentType);
  const eagerData: unknown = binary ? undefined : parseJsonOrText(readText(), contentType);

  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    url: res.url || finalUrl.toString(),
    data: uncheckedCast<T>(eagerData),
    headers: createApiResponseHeaders(res.headers, headerMap),
    headersArray: () => headerEntries.map((entry) => ({ name: entry.name, value: entry.value })),
    text: async () => readText(),
    json: async <U = T>() => uncheckedCast<U>(Schema.decodeSync(JsonFromStringSchema)(readText())),
    body: async () => new Uint8Array(readBytes()),
    dispose: async () => {
      bytesRef = null;
      cachedText = undefined;
    },
  };
}

/**
 * Create a standalone or browser-auth-sharing `ApiRequestContext`.
 *
 * When `cookieBridge` is supplied, every request automatically reads matching cookies from the
 * active browser context into the outgoing `Cookie` header (unless explicitly overridden) and
 * writes every `Set-Cookie` header (including across redirects) back into the browser context.
 */
export function createRequestContext(options: CreateRequestContextOptions = {}): ApiRequestContext {
  const defaultHeaders = options.extraHTTPHeaders ?? {};
  const cookieBridge = options.cookieBridge;
  const fetchFn = options.fetchFn ?? fetch;
  const jar = new CookieJar();
  const seededOrigins: ApiStorageStateOrigin[] = (options.storageState?.origins ?? []).map(
    (entry) => ({
      origin: entry.origin,
      localStorage: entry.localStorage.map((item) => ({ name: item.name, value: item.value })),
    }),
  );
  if (options.storageState?.cookies?.length) {
    jar.setCookies(options.storageState.cookies);
  }
  let disposed = false;

  const assertActive = (): void => {
    if (disposed) {
      throw new Error("Request context has been disposed");
    }
  };

  const resolveUrl = async (rawUrl: string): Promise<URL> => {
    if (isAbsoluteHttpUrl(rawUrl)) {
      return new URL(rawUrl);
    }
    const dynamicBase = options.resolveBaseUrl
      ? await options.resolveBaseUrl()
      : cookieBridge?.getCurrentUrl
        ? await cookieBridge.getCurrentUrl()
        : undefined;
    const base =
      dynamicBase && isAbsoluteHttpUrl(dynamicBase)
        ? dynamicBase
        : options.baseURL && isAbsoluteHttpUrl(options.baseURL)
          ? options.baseURL
          : "http://localhost";
    return new URL(rawUrl, base);
  };

  const buildHopHeaders = async (
    baseHeaders: Record<string, string>,
    hasExplicitCookie: boolean,
    currentUrl: URL,
  ): Promise<Record<string, string>> => {
    const hopHeaders = { ...baseHeaders };
    if (hasExplicitCookie) return hopHeaders;
    if (cookieBridge) {
      const cookies = await cookieBridge.getCookies([currentUrl.toString()]).catch(() => []);
      const filtered = cookies.filter((cookie) =>
        cookie.domain !== undefined || cookie.url !== undefined
          ? cookieMatchesUrl(cookie, currentUrl)
          : true,
      );
      const matched = sortAndDedupeCookies(filtered);
      if (matched.length > 0) {
        hopHeaders["cookie"] = formatCookieHeader(matched);
      }
      return hopHeaders;
    }
    const matched = jar.getMatching(currentUrl);
    if (matched.length > 0) {
      hopHeaders["cookie"] = formatCookieHeader(matched);
    }
    return hopHeaders;
  };

  const syncResponseCookies = async (headers: Headers, currentUrl: URL): Promise<void> => {
    const parsed = jar.setFromHeaders(headers, currentUrl);
    if (cookieBridge && parsed.length > 0) {
      await cookieBridge.setCookies(parsed).catch(() => {});
    }
  };

  const executeHops = async (
    startUrl: URL,
    startMethod: string,
    baseHeaders: Record<string, string>,
    initialBody: RequestInit["body"],
    init: ApiRequestOptions | undefined,
  ): Promise<{ res: Response; finalUrl: URL }> => {
    const hasExplicitCookie = hasHeaderIgnoreCase(baseHeaders, "cookie");
    const configuredMaxRedirects = init?.maxRedirects ?? options.maxRedirects ?? 10;
    const maxRedirects = Number.isFinite(configuredMaxRedirects)
      ? Math.max(0, configuredMaxRedirects)
      : 10;
    const timeoutMs = init?.timeout ?? options.timeout;
    const signal = buildRequestSignal(timeoutMs, init?.signal);
    const ignoreHTTPSErrors = init?.ignoreHTTPSErrors ?? options.ignoreHTTPSErrors ?? false;

    const runHop = async (
      hop: number,
      currentUrl: URL,
      currentMethod: string,
      requestBody: RequestInit["body"],
    ): Promise<{ res: Response; finalUrl: URL }> => {
      const hopHeaders = await buildHopHeaders(baseHeaders, hasExplicitCookie, currentUrl);
      const fetchInit: BunFetchInit = {
        method: currentMethod,
        headers: hopHeaders,
        redirect: "manual",
        ...ifDefined(requestBody, (value) => ({ body: value })),
        ...ifTruthy(signal, (sig) => ({ signal: sig })),
      };
      if (ignoreHTTPSErrors) {
        fetchInit.tls = { rejectUnauthorized: false };
      }
      const res = await fetchFn(currentUrl.toString(), fetchInit);
      await syncResponseCookies(res.headers, currentUrl);

      const location = res.headers.get("location");
      if (!REDIRECT_STATUSES.has(res.status) || !location || hop >= maxRedirects) {
        return { res, finalUrl: currentUrl };
      }

      const nextUrl = new URL(location, currentUrl);
      if (shouldSwitchRedirectToGet(res.status, currentMethod)) {
        stripHeaderIgnoreCase(baseHeaders, "content-type");
        return runHop(hop + 1, nextUrl, "GET", undefined);
      }
      return runHop(hop + 1, nextUrl, currentMethod, requestBody);
    };

    return runHop(0, startUrl, startMethod, initialBody);
  };

  const perform = async <T>(
    method: string,
    rawUrl: string,
    init?: ApiRequestOptions,
  ): Promise<ApiResponse<T>> => {
    assertActive();
    const upperMethod = method.toUpperCase();
    const startUrl = await resolveUrl(rawUrl);
    appendQueryParams(startUrl, init?.query);
    appendQueryParams(startUrl, init?.params);

    const baseHeaders = mergeHeaders(defaultHeaders, init?.headers);
    const requestBody = prepareRequestBody(upperMethod, init, baseHeaders);
    const { res, finalUrl } = await executeHops(
      startUrl,
      upperMethod,
      baseHeaders,
      requestBody,
      init,
    );
    const rawBytes = new Uint8Array(await res.arrayBuffer());
    const response = createApiResponse<T>(res, finalUrl, rawBytes);

    const failOnStatusCode = init?.failOnStatusCode ?? options.failOnStatusCode ?? false;
    if (failOnStatusCode && !response.ok) {
      const snippet = (await response.text()).slice(0, 200);
      const suffix = snippet ? `: ${snippet}` : "";
      throw new Error(
        `${upperMethod} ${response.url} failed with status ${response.status} ${response.statusText}${suffix}`,
      );
    }
    return response;
  };

  const runRecorded = <A>(command: string, action: () => Promise<A>): Promise<A> => {
    if (options.runStep) return options.runStep(command, action);
    if (options.stepRecorder) return options.stepRecorder.runStep(command, action);
    return action();
  };

  return {
    fetch: <T = unknown>(url: string, init?: ApiRequestOptions & { method?: string }) => {
      const method = (init?.method ?? "GET").toUpperCase();
      return runRecorded(`request.${method}(${url})`, () => perform<T>(method, url, init));
    },
    get: <T = unknown>(url: string, opts?: ApiRequestOptions) =>
      runRecorded(`request.GET(${url})`, () => perform<T>("GET", url, opts)),
    head: <T = unknown>(url: string, opts?: ApiRequestOptions) =>
      runRecorded(`request.HEAD(${url})`, () => perform<T>("HEAD", url, opts)),
    delete: <T = unknown>(url: string, opts?: ApiRequestOptions) =>
      runRecorded(`request.DELETE(${url})`, () => perform<T>("DELETE", url, opts)),
    post: <T = unknown>(url: string, arg2?: unknown, arg3?: ApiRequestOptions) =>
      runRecorded(`request.POST(${url})`, () =>
        perform<T>("POST", url, resolveBodyMethodArgs(arg2, arg3)),
      ),
    put: <T = unknown>(url: string, arg2?: unknown, arg3?: ApiRequestOptions) =>
      runRecorded(`request.PUT(${url})`, () =>
        perform<T>("PUT", url, resolveBodyMethodArgs(arg2, arg3)),
      ),
    patch: <T = unknown>(url: string, arg2?: unknown, arg3?: ApiRequestOptions) =>
      runRecorded(`request.PATCH(${url})`, () =>
        perform<T>("PATCH", url, resolveBodyMethodArgs(arg2, arg3)),
      ),
    storageState: async (): Promise<ApiStorageState> => {
      assertActive();
      const cookies = cookieBridge ? await cookieBridge.getCookies().catch(() => []) : jar.getAll();
      return {
        cookies: cookies.map((cookie) => Object.assign({}, cookie)),
        origins: seededOrigins.map((entry) => ({
          origin: entry.origin,
          localStorage: entry.localStorage.map((item) => ({ name: item.name, value: item.value })),
        })),
      };
    },
    dispose: async (): Promise<void> => {
      disposed = true;
      jar.clear();
    },
  };
}
