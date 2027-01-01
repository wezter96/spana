import { ifDefined, ifTruthy } from "../core/compact.js";
import { INSTANT_ANIMATIONS_INIT_SCRIPT } from "./instant-animations.js";
import { WEB_PERF_INIT_SCRIPT } from "../diagnostics/web-perf.js";
import { resourceBlockPatterns } from "./resource-block.js";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Option, Predicate, Schema } from "effect";
import {
  buildInjectedCallScript,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  SPANA_RUNTIME_MISSING_SENTINEL,
  type DomElementMatch,
  type InjectedRuntimeMethod,
} from "../channels/dom-channel.js";
import { ignoreBestEffortFailure } from "../core/rejections.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type {
  BrowserContext,
  Frame as PlaywrightFrame,
  Page,
  Request,
  Response as PlaywrightResponse,
} from "playwright-core";
import type { WebViewportConfig } from "../schemas/config.js";
import type {
  BrowserRequestInfo,
  BrowserResponseInfo,
  BrowserRouteMatcher,
  BrowserHAREntry,
  UploadFileInput,
} from "./raw-driver.js";

import { PlaywrightJsonSchema, type PlaywrightConfig } from "./playwright-launch.js";
import {
  currentPageUrl,
  timingDuration,
  toHarHeaders,
  toHarQueryString,
  totalHarTime,
} from "./playwright-scripts.js";
import type { NonPointObjectSelector, PlaywrightInputFiles } from "./playwright-locators.js";

export function toBrowserRequestInfo(request: Request): BrowserRequestInfo {
  return {
    url: request.url(),
    method: request.method(),
    headers: request.headers(),
    resourceType: request.resourceType(),
    postData: () => request.postData(),
    postDataJSON: () => {
      const raw = request.postData();
      if (!raw) return null;
      const decoded = Schema.decodeOption(PlaywrightJsonSchema)(raw);
      return Option.isSome(decoded) ? uncheckedCast(decoded.value) : null;
    },
  };
}

export function normalizePlaywrightFiles(input: UploadFileInput): PlaywrightInputFiles {
  if (typeof input === "string") return input;
  const items = Array.isArray(input) ? input : [input];
  if (items.every((item): item is string => typeof item === "string")) {
    return items;
  }
  return items.map((item) =>
    typeof item === "string"
      ? {
          name: basename(item),
          mimeType: "application/octet-stream",
          buffer: readFileSync(item),
        }
      : {
          name: item.name,
          mimeType: item.mimeType,
          buffer: Buffer.from(item.buffer),
        },
  );
}

export function hasViewportMobileOptions(viewport: WebViewportConfig): boolean {
  return (
    viewport.deviceScaleFactor !== undefined ||
    viewport.mobile !== undefined ||
    viewport.isMobile !== undefined ||
    viewport.hasTouch !== undefined
  );
}

export function buildViewportMetricsOverride(
  viewport: WebViewportConfig,
  config: PlaywrightConfig,
) {
  return {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor ?? config.deviceScaleFactor ?? 1,
    mobile: viewport.isMobile ?? viewport.mobile ?? config.isMobile ?? config.mobile ?? false,
  };
}

export function hasSelectorModifiers(selector: NonPointObjectSelector): boolean {
  return Boolean(
    selector.within ||
    selector.frame !== undefined ||
    selector.hasText !== undefined ||
    selector.hasNotText !== undefined ||
    selector.has ||
    selector.hasNot ||
    selector.nth !== undefined ||
    selector.first ||
    selector.last,
  );
}

export type PwDomResult = DomElementMatch[] | object | string | boolean | null | undefined;

export interface PlaywrightDomEvalTarget {
  evaluate(script: string): Promise<PwDomResult>;
}

export async function invokePwDom(
  target: PlaywrightDomEvalTarget,
  method: InjectedRuntimeMethod,
  args: unknown[],
): Promise<PwDomResult> {
  const callExpr = buildInjectedCallScript(method, ...args);
  const res = await target.evaluate(callExpr);
  if (res !== SPANA_RUNTIME_MISSING_SENTINEL) return res;
  await target.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
  return await target.evaluate(callExpr);
}

function isAbsoluteOrSpecialUrl(raw: string): boolean {
  return (
    raw.startsWith("http://") ||
    raw.startsWith("https://") ||
    raw === "about:blank" ||
    raw.startsWith("data:") ||
    raw.startsWith("file:")
  );
}

export function resolveNavTargetUrl(
  raw: string,
  baseUrl: string | undefined,
  activePage: Page,
): string {
  if (isAbsoluteOrSpecialUrl(raw)) return raw;
  if (baseUrl && baseUrl !== "about:blank") {
    if (URL.canParse(raw, baseUrl)) return new URL(raw, baseUrl).toString();
    return `${baseUrl.replace(/\/$/, "")}/${raw.replace(/^\//, "")}`;
  }
  const cur = currentPageUrl(activePage);
  if ((cur.startsWith("http://") || cur.startsWith("https://")) && URL.canParse(cur)) {
    const origin = new URL(cur).origin;
    if (URL.canParse(raw, origin)) return new URL(raw, origin).toString();
  }
  return raw;
}

export function buildNavigationOptions(
  waitUntil: PlaywrightConfig["waitUntil"],
  timeout: number | undefined,
) {
  const opts = {
    ...ifTruthy(waitUntil, (val) => ({ waitUntil: val })),
    ...ifDefined(timeout, (val) => ({ timeout: val })),
  };
  return Object.keys(opts).length > 0 ? opts : undefined;
}

export function routeMatchersEqual(a: BrowserRouteMatcher, b: BrowserRouteMatcher): boolean {
  if (a === b) return true;
  if (Predicate.isRegExp(a) && Predicate.isRegExp(b)) {
    return a.source === b.source && a.flags === b.flags;
  }
  return false;
}

const isolatedUrlRegexes = new WeakMap<RegExp, RegExp>();

export function matchesPlaywrightUrl(matcher: string | RegExp, url: string): boolean {
  if (!Predicate.isRegExp(matcher)) return url.includes(matcher);
  let isolated = isolatedUrlRegexes.get(matcher);
  if (!isolated) {
    isolated = new RegExp(matcher.source, matcher.flags);
    isolatedUrlRegexes.set(matcher, isolated);
  }
  isolated.lastIndex = 0;
  return isolated.test(url);
}

export function matchPlaywrightResponse(
  res: PlaywrightResponse,
  matcher: string | RegExp | ((res: BrowserResponseInfo) => boolean),
): BrowserResponseInfo | null {
  const info: BrowserResponseInfo = {
    url: res.url(),
    status: res.status(),
    statusText: res.statusText(),
    headers: res.headers(),
    method: res.request().method(),
    body: () => res.text(),
    json: async <T = unknown>(): Promise<T> =>
      uncheckedCast<T>(Schema.decodeSync(PlaywrightJsonSchema)(await res.text())),
  };
  const ok =
    typeof matcher === "function" ? matcher(info) : matchesPlaywrightUrl(matcher, info.url);
  return ok ? info : null;
}

export interface HarFinishedMetadata {
  readonly pageref: string;
  readonly requestHeaders: Record<string, string>;
  readonly responseHeaders: Record<string, string>;
  readonly sizes: {
    readonly requestBodySize: number;
    readonly requestHeadersSize: number;
    readonly responseBodySize: number;
    readonly responseHeadersSize: number;
  };
  readonly httpVersion: string;
  readonly serverIp?: string;
}

export function buildFinishedHarEntry(
  request: Request,
  response: PlaywrightResponse,
  meta: HarFinishedMetadata,
): BrowserHAREntry {
  const timing = request.timing();
  const responseContentType =
    meta.responseHeaders["content-type"] ??
    response.headers()["content-type"] ??
    "application/octet-stream";
  const redirectURL = meta.responseHeaders["location"] ?? response.headers()["location"] ?? "";
  const requestContentType = meta.requestHeaders["content-type"] ?? "";
  const postData = request.postData();
  return {
    pageref: meta.pageref,
    startedDateTime:
      timing.startTime > 0 ? new Date(timing.startTime).toISOString() : new Date().toISOString(),
    time: totalHarTime(timing),
    request: {
      method: request.method(),
      url: request.url(),
      httpVersion: meta.httpVersion,
      headers: toHarHeaders(meta.requestHeaders),
      queryString: toHarQueryString(request.url()),
      headersSize: meta.sizes.requestHeadersSize,
      bodySize: meta.sizes.requestBodySize,
      ...ifTruthy(postData, (val) => ({
        postData: {
          mimeType: requestContentType || "application/octet-stream",
          text: val,
        },
      })),
    },
    response: {
      status: response.status(),
      statusText: response.statusText(),
      httpVersion: meta.httpVersion,
      headers: toHarHeaders(meta.responseHeaders),
      redirectURL,
      headersSize: meta.sizes.responseHeadersSize,
      bodySize: meta.sizes.responseBodySize,
      content: {
        size: meta.sizes.responseBodySize,
        mimeType: responseContentType,
      },
    },
    cache: {},
    timings: {
      blocked: 0,
      dns: timingDuration(timing.domainLookupStart, timing.domainLookupEnd),
      connect: timingDuration(timing.connectStart, timing.connectEnd),
      ssl: timingDuration(timing.secureConnectionStart, timing.connectEnd),
      send: 0,
      wait: timingDuration(timing.requestStart, timing.responseStart),
      receive: timingDuration(timing.responseStart, timing.responseEnd),
    },
    ...ifTruthy(meta.serverIp, (serverIPAddress) => ({ serverIPAddress })),
    _resourceType: request.resourceType(),
  };
}

export async function applyContextInitScripts(ctx: BrowserContext, config: PlaywrightConfig) {
  if (typeof ctx.addInitScript !== "function") return;
  // Inject Spana's DOM runtime once per document so DOM calls send ~100 B instead of ~85 KB.
  await ctx.addInitScript(SPANA_INJECTED_RUNTIME_SCRIPT).catch(ignoreBestEffortFailure);
  if (config.instantAnimations) {
    await ctx.addInitScript(INSTANT_ANIMATIONS_INIT_SCRIPT);
  }
  if (config.profiling) {
    await ctx.addInitScript(WEB_PERF_INIT_SCRIPT);
  }
  if (config.readyExpression) {
    const expr = config.readyExpression;
    await ctx.addInitScript(
      `(() => { window.__SPANA_APP_READY__ = () => { try { return Boolean(${expr}); } catch { return false; } }; })();`,
    );
  }
}

export async function applyContextResourceBlocking(
  ctx: BrowserContext,
  config: PlaywrightConfig,
  pageBlockReady: WeakMap<Page, Promise<void>>,
): Promise<boolean> {
  if (
    !config.blockResources ||
    config.blockResources.length === 0 ||
    typeof ctx.route !== "function"
  ) {
    return false;
  }
  if ((config.browser ?? "chromium") === "chromium" && typeof ctx.newCDPSession === "function") {
    // Chromium: block in the network stack with Network.setBlockedURLs, per page. A
    // ctx.route("**/*") handler pauses EVERY request (Fetch interception) for a round trip
    // to Node just to let most of them continue, which made suites slower, not faster.
    const urls = resourceBlockPatterns(config.blockResources);
    const blockOn = async (p: Page) => {
      try {
        const session = await ctx.newCDPSession(p);
        await session.send("Network.enable");
        await session.send("Network.setBlockedURLs", { urls });
      } catch {
        // The page closed first: nothing to block.
      }
    };
    ctx.on("page", (p) => {
      pageBlockReady.set(p, blockOn(p));
    });
    await Promise.all(ctx.pages().map(blockOn));
    return false;
  }
  const blocked = new Set<string>(config.blockResources);
  await ctx.route("**/*", async (route) => {
    if (blocked.has(route.request().resourceType())) {
      await route.abort();
    } else {
      await route.continue();
    }
  });
  return true;
}

export async function waitForIframeContentFrame(
  activePage: Page,
  frameCss: string,
  deadline: number,
): Promise<PlaywrightFrame | null> {
  if (Date.now() >= deadline) return null;
  const iframeHandle = await activePage
    .locator(frameCss)
    .first()
    .elementHandle()
    .catch(() => null);
  const cf = iframeHandle ? await iframeHandle.contentFrame().catch(() => null) : null;
  if (cf) return cf;
  await new Promise((r) => setTimeout(r, 40));
  return waitForIframeContentFrame(activePage, frameCss, deadline);
}
