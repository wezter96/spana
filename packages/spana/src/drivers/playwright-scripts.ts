import { UNINSTALL_CLOCK_SNIPPET } from "./virtual-clock.js";
import { isRecord } from "../core/type-guards.js";
import type { Page, Request } from "playwright-core";
import { DriverError } from "../errors.js";
import type { WebContextIsolation } from "../schemas/config.js";
import type { BrowserMockResponse, BrowserHARHeader } from "./raw-driver.js";

import type { PlaywrightConfig } from "./playwright-launch.js";

export const CLEAR_STORAGE_SCRIPT = `
  (() => {
    try { localStorage.clear(); } catch {}
    try { sessionStorage.clear(); } catch {}
  })();
`;

const WIPE_ORIGIN_STATE_BODY = `
  try { localStorage.clear(); } catch {}
  try { sessionStorage.clear(); } catch {}
  try {
    if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
      const dbs = await indexedDB.databases();
      await Promise.all(
        (dbs || []).map((db) =>
          db && db.name
            ? new Promise((resolve) => {
                try {
                  const req = indexedDB.deleteDatabase(db.name);
                  req.onsuccess = () => resolve();
                  req.onerror = () => resolve();
                  req.onblocked = () => resolve();
                } catch {
                  resolve();
                }
              })
            : Promise.resolve(),
        ),
      );
    }
  } catch {}
  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      const keys = await caches.keys();
      await Promise.all((keys || []).map((key) => caches.delete(key).catch(() => false)));
    }
  } catch {}
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.serviceWorker &&
      typeof navigator.serviceWorker.getRegistrations === "function"
    ) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all((regs || []).map((reg) => reg.unregister().catch(() => false)));
    }
  } catch {}
`;

export const WIPE_ORIGIN_STATE_SCRIPT = `(async () => {
  if (location.protocol !== "http:" && location.protocol !== "https:") return false;
  ${WIPE_ORIGIN_STATE_BODY}
  return true;
})()`;

export function buildHydratedResetScript(customReset?: string): string {
  const hookSnippet = customReset
    ? `const hookResult = await (${customReset}); ranHook = Boolean(hookResult);`
    : `if (typeof window.__spanaReset === "function") { const hookResult = await window.__spanaReset(); ranHook = Boolean(hookResult); }`;
  return `(async () => {
    ${UNINSTALL_CLOCK_SNIPPET}
    const isHttp = location.protocol === "http:" || location.protocol === "https:";
    if (isHttp) {
      ${WIPE_ORIGIN_STATE_BODY}
    } else {
      try { localStorage.clear(); } catch {}
      try { sessionStorage.clear(); } catch {}
    }
    let ranHook = false;
    try {
      ${hookSnippet}
    } catch {
      return { ranHook: false, origin: null };
    }
    return { ranHook, origin: isHttp ? location.origin : null };
  })()`;
}

export function extractHttpOrigin(url: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed) return null;
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
}

export function isHttpOriginUrl(url: string): boolean {
  return extractHttpOrigin(url) !== null;
}

export interface PlaywrightContextIsolationConfig {
  readonly enabled: boolean;
  readonly mode: WebContextIsolation;
}

export function resolvePlaywrightContextIsolation(
  config: PlaywrightConfig,
): PlaywrightContextIsolationConfig {
  const enabled = Boolean(config.freshContextPerFlow) || config.contextIsolation !== undefined;
  const forcesFresh = Boolean(config.recordHar) || Boolean(config.recordVideo);
  const mode: WebContextIsolation = forcesFresh
    ? "fresh"
    : (config.contextIsolation ?? "hot-cache");
  return { enabled, mode };
}

export function isDisposable(value: unknown): value is { dispose(): Promise<void> } {
  return isRecord(value) && typeof value["dispose"] === "function";
}

export function parseHydratedResetResult(value: unknown): {
  ranHook: boolean;
  origin: string | null;
} {
  if (!isRecord(value)) return { ranHook: false, origin: null };
  const ranHook = value["ranHook"] === true;
  const origin = typeof value["origin"] === "string" ? value["origin"] : null;
  return { ranHook, origin };
}

function hasContentTypeHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === "content-type");
}

export interface PlaywrightFulfillOptions {
  readonly status: number;
  readonly body?: string | Buffer;
  readonly json?: BrowserMockResponse["json"];
  readonly headers: Record<string, string>;
}

export function buildMockResponse(response: BrowserMockResponse): PlaywrightFulfillOptions {
  const bodyForms =
    Number(response.body !== undefined) +
    Number(response.bodyBase64 !== undefined) +
    Number(response.json !== undefined);
  if (bodyForms > 1) {
    throw new DriverError({
      message: "mockNetwork() response cannot include multiple body forms.",
    });
  }

  const headers = { ...response.headers };
  if (response.contentType && !hasContentTypeHeader(headers)) {
    headers["content-type"] = response.contentType;
  }

  if (response.json !== undefined) {
    return {
      status: response.status ?? 200,
      json: response.json,
      headers,
    };
  }

  return {
    status: response.status ?? 200,
    body:
      response.bodyBase64 !== undefined
        ? Buffer.from(response.bodyBase64, "base64")
        : (response.body ?? ""),
    headers,
  };
}

export function toBytesPerSecond(kbps: number): number {
  if (kbps < 0) {
    return -1;
  }

  return Math.max(Math.round((kbps * 1024) / 8), 0);
}

export function currentPageUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return "about:blank";
  }
}

export function toHarHeaders(headers: Record<string, string>): BrowserHARHeader[] {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

export function toHarQueryString(url: string): BrowserHARHeader[] {
  if (!URL.canParse(url)) return [];
  return Array.from(new URL(url).searchParams.entries()).map(([name, value]) => ({
    name,
    value,
  }));
}

export function timingDuration(start: number, end: number): number {
  if (start < 0 || end < start) {
    return -1;
  }

  return Math.max(Math.round(end - start), 0);
}

type RequestTiming = ReturnType<Request["timing"]>;

export function totalHarTime(timing: RequestTiming): number {
  if (timing.responseEnd >= 0) return Math.max(Math.round(timing.responseEnd), 0);
  if (timing.responseStart >= 0) return Math.max(Math.round(timing.responseStart), 0);
  if (timing.requestStart >= 0) return Math.max(Math.round(timing.requestStart), 0);
  return 0;
}
