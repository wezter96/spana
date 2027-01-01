import { PAGE_NATIVE } from "../drivers/virtual-clock.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { StepRecorder } from "../core/step-recorder.js";
import type { BrowserRouteMatcher, RawDriverService } from "../drivers/raw-driver.js";
import {
  buildRestoreStateScript,
  CAPTURE_STATE_SCRIPT,
  CLEAR_ORIGIN_STATE_SCRIPT,
  type StateSnapshot,
} from "./state-snapshot.js";
import type { BrowserCallbackReturn } from "./app-types.js";

export const describeMatcher = (matcher: BrowserRouteMatcher) =>
  typeof matcher === "string" ? matcher : matcher.toString();

function nonnegativeFiniteOption(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number, got ${String(value)}`);
  }
  return value;
}

/**
 * In-page: the URLs of images still loading. A `loading="lazy"` image that is not rendered or lies
 * outside the viewport is skipped (unless `includeLazy`): the browser does not load it until it is
 * scrolled to, so it would never finish.
 */
export function pendingImagesScript(includeLazy: boolean): string {
  return `(() => {
    const vw = window.innerWidth, vh = window.innerHeight, out = [];
    for (const img of Array.from(document.images)) {
      if (img.complete) continue;
      if (!${includeLazy} && img.loading === "lazy") {
        if (img.getClientRects().length === 0) continue;
        const r = img.getBoundingClientRect();
        if (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
      }
      out.push(img.currentSrc || img.src);
    }
    return out;
  })()`;
}

export function decodeImagesScript(maxMs: number): string {
  nonnegativeFiniteOption("maxMs", maxMs);
  return `(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const imgs = Array.from(document.images).filter((img) => {
      if (!img.complete || img.naturalWidth === 0) return false;
      const r = img.getBoundingClientRect();
      return !(r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw);
    });
    return Promise.race([
      Promise.all(imgs.map((img) => img.decode().catch(() => {}))),
      new Promise((r) => ${PAGE_NATIVE}.setTimeout(r, ${Math.round(maxMs)})),
    ]).then(() => true);
  })()`;
}

/** Resolve a relative `openLink` URL against the flow's `baseUrl` (shared with `spana-test/effect`). */
export function resolveFlowUrl(url: string, flowBaseUrl: string | undefined): string {
  if (
    !flowBaseUrl ||
    url.startsWith("http://") ||
    url.startsWith("https://") ||
    url === "about:blank" ||
    url.startsWith("data:") ||
    url.startsWith("file:")
  ) {
    return url;
  }
  try {
    return new URL(url, flowBaseUrl).toString();
  } catch {
    return `${flowBaseUrl.replace(/\/$/, "")}/${url.replace(/^\//, "")}`;
  }
}

export function formatEvaluateCommand(fn: { toString(): string } | string): string {
  const raw = typeof fn === "string" ? fn : fn.toString();
  const compact = raw.replaceAll(/\s+/g, " ").trim();
  const snippet = compact.length > 72 ? `${compact.slice(0, 69)}...` : compact;
  return `evaluate(${snippet})`;
}

async function openSnapshotBlankPage<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  openResolvedLink: (url: string) => Promise<void>,
  origin: string,
  fallback: string,
): Promise<void> {
  // An empty page on `origin`, answered by spana (the app does not boot there), so storage
  // can be written or cleared without the app reading it first (2.42).
  const blank = `${origin}/__spana_snapshot__`;
  if (!driver.mockNetwork || !driver.unroute) {
    await openResolvedLink(fallback);
    return;
  }
  await runEffectPromise(
    driver.mockNetwork(blank, {
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>spana snapshot</title>",
    }),
  );
  try {
    await openResolvedLink(blank);
  } finally {
    await runEffectPromise(driver.unroute(blank));
  }
}

export async function captureStateSnapshot<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  setup: () => Promise<void>,
): Promise<StateSnapshot> {
  await setup();
  const [page, cookies, credentials] = await Promise.all([
    runEffectPromise(
      driver.evaluate<Omit<StateSnapshot, "cookies" | "credentials">>(CAPTURE_STATE_SCRIPT),
    ),
    driver.getCookies ? runEffectPromise(driver.getCookies()) : [],
    driver.getVirtualCredentials
      ? runEffectPromise(driver.getVirtualCredentials()).catch(() => [])
      : [],
  ]);
  return { ...page, cookies, credentials };
}

export async function restoreStateSnapshot<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  openResolvedLink: (url: string) => Promise<void>,
  saved: StateSnapshot,
): Promise<void> {
  if (saved.cookies.length > 0 && driver.setCookies) {
    await runEffectPromise(driver.setCookies(saved.cookies));
  }
  const addCred = driver.addVirtualCredential;
  if (addCred) {
    await saved.credentials.reduce<Promise<void>>((chain, c) => {
      const privateKey = c.privateKey;
      if (!privateKey) return chain;
      return chain.then(() => runEffectPromise(addCred({ ...c, privateKey })));
    }, Promise.resolve());
  }
  // Storage can only be written on its own origin: write it on an empty page there, then
  // open the page setup ended on once, so the app boots with its state.
  await openSnapshotBlankPage(driver, openResolvedLink, saved.origin, saved.href);
  await runEffectPromise(driver.evaluate(buildRestoreStateScript(saved)));
  await openResolvedLink(saved.href);
}

export async function clearInvalidatedSnapshot<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  openResolvedLink: (url: string) => Promise<void>,
  origin: string,
): Promise<void> {
  // The saved session is gone (signed out, expired): clear what the restore put in place
  // (cookies, storage, passkeys), then set up again and replace the snapshot.
  await openSnapshotBlankPage(driver, openResolvedLink, origin, "about:blank");
  await runEffectPromise(driver.evaluate(CLEAR_ORIGIN_STATE_SCRIPT)).catch(() => {});
  if (driver.clearCookies) await runEffectPromise(driver.clearCookies()).catch(() => {});
  if (driver.clearVirtualCredentials) {
    await runEffectPromise(driver.clearVirtualCredentials()).catch(() => {});
  }
}

export interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasStableConfig {
  quietMs: number;
  timeout: number;
  intervalMs: number;
  maxDiffPixelRatio: number;
  threshold: number;
}

export function resolveCanvasStableConfig(opts?: {
  quietMs?: number;
  timeout?: number;
  intervalMs?: number;
  maxDiffPixelRatio?: number;
  threshold?: number;
}): CanvasStableConfig {
  return {
    quietMs: nonnegativeFiniteOption("quietMs", opts?.quietMs ?? 200),
    timeout: nonnegativeFiniteOption("timeout", opts?.timeout ?? 5000),
    intervalMs: nonnegativeFiniteOption("intervalMs", opts?.intervalMs ?? 50),
    maxDiffPixelRatio: nonnegativeFiniteOption(
      "maxDiffPixelRatio",
      opts?.maxDiffPixelRatio ?? 0.001,
    ),
    threshold: nonnegativeFiniteOption("threshold", opts?.threshold ?? 0.05),
  };
}

function hasPositiveBounds(bounds: ElementRect | undefined): bounds is ElementRect {
  return bounds !== undefined && bounds.width > 0 && bounds.height > 0;
}

export async function captureCanvasFrame<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  bounds: ElementRect | undefined,
): Promise<Uint8Array> {
  const usableBounds = hasPositiveBounds(bounds) ? bounds : undefined;
  if (usableBounds && typeof driver.takeClippedScreenshot === "function") {
    return await runEffectPromise(driver.takeClippedScreenshot(usableBounds));
  }
  const full = await runEffectPromise(driver.takeVisualScreenshot ?? driver.takeScreenshot);
  if (usableBounds && full.byteLength > 0) {
    const { cropToElement } = await import("../core/screenshot-compare.js");
    return await cropToElement(full, usableBounds);
  }
  return full;
}

export async function pollCanvasUntilStable(
  capture: () => Promise<Uint8Array>,
  cfg: CanvasStableConfig,
): Promise<void> {
  const { compareScreenshots } = await import("../core/screenshot-compare.js");
  const deadline = Date.now() + cfg.timeout;
  const pollCanvas = async (prev: Uint8Array, stableSince: number): Promise<void> => {
    if (Date.now() >= deadline) {
      throw new Error(
        `Canvas did not stabilize within ${cfg.timeout}ms (quietMs=${cfg.quietMs}, maxDiffPixelRatio=${cfg.maxDiffPixelRatio})`,
      );
    }
    await new Promise((r) => setTimeout(r, Math.min(cfg.intervalMs, deadline - Date.now())));
    const next = await capture();
    if (prev.byteLength === 0 || next.byteLength === 0) return;
    const diff = compareScreenshots(prev, next, {
      threshold: cfg.threshold,
      maxDiffPixelRatio: cfg.maxDiffPixelRatio,
    });
    if (diff.match && Date.now() - stableSince >= cfg.quietMs) return;
    return pollCanvas(next, diff.match ? stableSince : Date.now());
  };
  return pollCanvas(await capture(), Date.now());
}

const RECORDED_RAW_PAGE_METHODS = new Set([
  "goto",
  "reload",
  "click",
  "dblclick",
  "fill",
  "hover",
  "press",
  "type",
  "check",
  "uncheck",
  "selectOption",
  "setInputFiles",
  "waitForURL",
  "waitForResponse",
  "waitForSelector",
  "evaluate",
]);

type ProxyMethodFn = (this: object, ...args: unknown[]) => BrowserCallbackReturn;

export function isCallableMethod(value: unknown): value is ProxyMethodFn {
  return typeof value === "function";
}

function hasPageNavigationMethods(rawPage: object): boolean {
  return (
    "goto" in rawPage &&
    typeof rawPage.goto === "function" &&
    "click" in rawPage &&
    typeof rawPage.click === "function"
  );
}

export function wrapRawPageWithStepRecording<PageType>(
  rawPage: PageType,
  recorder?: StepRecorder,
): PageType {
  if (!recorder || !rawPage || typeof rawPage !== "object") return rawPage;
  // Only proxy Playwright-like Page objects (leave direct CDP descriptor objects untouched)
  if (!hasPageNavigationMethods(rawPage)) {
    return rawPage;
  }
  return new Proxy(rawPage, {
    get(target, prop, receiver) {
      if (prop === "then") return undefined;
      const value: unknown = Reflect.get(target, prop, receiver);
      if (!isCallableMethod(value)) return value;
      if (typeof prop === "string" && RECORDED_RAW_PAGE_METHODS.has(prop)) {
        return (...callArgs: unknown[]) => {
          const argHint =
            typeof callArgs[0] === "string"
              ? callArgs[0].length > 60
                ? `${callArgs[0].slice(0, 57)}...`
                : callArgs[0]
              : undefined;
          const cmd = argHint ? `page.${prop}(${JSON.stringify(argHint)})` : `page.${prop}`;
          return recorder.runStep(cmd, () => Promise.resolve(value.apply(target, callArgs)), {
            captureScreenshot: false,
          });
        };
      }
      return value.bind(target);
    },
  });
}

export const CLOSED_PROXY_SUBOBJECTS = new Set<PropertyKey>([
  "request",
  "clock",
  "keyboard",
  "mouse",
]);
export const CLOSED_PROXY_SYNC_METHODS = new Set<PropertyKey>([
  "getPage",
  "cdp",
  "onRequest",
  "frame",
]);

export const TAP_LIKE_STEP =
  /^(tap|tapXY|doubleTapXY|doubleTap|longPress|longPressXY|mouse\.click)\b/;
