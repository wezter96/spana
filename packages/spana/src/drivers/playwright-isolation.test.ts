import { describe, expect, test } from "bun:test";
import type { Browser } from "playwright-core";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runEffectPromise } from "../effect/runtime.js";
import { createPlaywrightDriver, makePlaywrightDriver } from "./playwright.js";
import { matchesPlaywrightUrl } from "./playwright-helpers.js";

interface MockPageRecord {
  url: string;
  closed: boolean;
  gotoCalls: string[];
  evaluateScripts: string[];
  setViewportCalls: Array<{ width: number; height: number }>;
  emulateMediaCalls: Array<Record<string, unknown>>;
  clockSetSystemTimeCalls: Array<number | string | Date>;
  clockResumeCalls: number;
  viewport: { width: number; height: number };
}

interface MockContextRecord {
  closed: boolean;
  pages: MockPageRecord[];
  newPageCalls: number;
  clearCookiesCalls: number;
  setGeolocationCalls: Array<unknown>;
  clearPermissionsCalls: number;
  setOfflineCalls: boolean[];
  unrouteAllCalls: number;
  routeCalls: Array<{ matcher: unknown; handler: unknown }>;
  unrouteCalls: Array<{ matcher: unknown; handler: unknown }>;
  addInitScriptCalls: number;
}

interface MockBrowserHarness {
  browser: Browser;
  newContextCalls: Array<Record<string, unknown>>;
  contexts: MockContextRecord[];
  hookResult: { ranHook: boolean; origin: string | null } | "throw" | "use-eval";
  createPage: (ctx: MockContextRecord, initialUrl?: string) => MockPageRecord;
}

function createMockPlaywrightBrowser(options?: {
  hookResult?: MockBrowserHarness["hookResult"];
}): MockBrowserHarness {
  const harness: MockBrowserHarness = {
    browser: uncheckedCast<Browser>({}),
    newContextCalls: [],
    contexts: [],
    hookResult: options?.hookResult ?? { ranHook: true, origin: "http://127.0.0.1:4100" },
    createPage: () => {
      throw new Error("uninitialized");
    },
  };

  const pageMap = new WeakMap<MockPageRecord, Record<string, unknown>>();

  const wrapPage = (ctx: MockContextRecord, rec: MockPageRecord): Record<string, unknown> => {
    const existing = pageMap.get(rec);
    if (existing) return existing;
    const obj: Record<string, unknown> = {
      url: () => rec.url,
      isClosed: () => rec.closed,
      on: () => {},
      off: () => {},
      mainFrame: () => ({ url: () => rec.url }),
      viewportSize: () => rec.viewport,
      setViewportSize: async (size: { width: number; height: number }) => {
        rec.viewport = size;
        rec.setViewportCalls.push(size);
      },
      emulateMedia: async (opts: Record<string, unknown>) => {
        rec.emulateMediaCalls.push(opts);
      },
      goto: async (url: string) => {
        rec.url = url;
        rec.gotoCalls.push(url);
        return { status: () => 200 };
      },
      close: async () => {
        rec.closed = true;
        const idx = ctx.pages.indexOf(rec);
        if (idx >= 0) ctx.pages.splice(idx, 1);
      },
      evaluate: async (script: unknown) => {
        const src = typeof script === "string" ? script : String(script);
        rec.evaluateScripts.push(src);
        if (src.includes("ranHook")) {
          if (harness.hookResult === "throw") {
            throw new Error("reset hook exploded");
          }
          if (harness.hookResult !== "use-eval") {
            return harness.hookResult;
          }
        }
        return true;
      },
      clock: {
        setSystemTime: async (time: number | string | Date) => {
          rec.clockSetSystemTimeCalls.push(time);
        },
        resume: async () => {
          rec.clockResumeCalls += 1;
        },
      },
      context: () => wrapContext(ctx),
    };
    pageMap.set(rec, obj);
    return obj;
  };

  const contextMap = new WeakMap<MockContextRecord, Record<string, unknown>>();
  const wrapContext = (ctx: MockContextRecord): Record<string, unknown> => {
    const existing = contextMap.get(ctx);
    if (existing) return existing;
    const obj: Record<string, unknown> = {
      on: () => {},
      off: () => {},
      pages: () => ctx.pages.map((p) => wrapPage(ctx, p)),
      newPage: async () => {
        ctx.newPageCalls += 1;
        const p = harness.createPage(ctx, "about:blank");
        return wrapPage(ctx, p);
      },
      close: async () => {
        ctx.closed = true;
      },
      addInitScript: async () => {
        ctx.addInitScriptCalls += 1;
      },
      clearCookies: async () => {
        ctx.clearCookiesCalls += 1;
      },
      setGeolocation: async (geo: unknown) => {
        ctx.setGeolocationCalls.push(geo);
      },
      clearPermissions: async () => {
        ctx.clearPermissionsCalls += 1;
      },
      grantPermissions: async () => {},
      setOffline: async (offline: boolean) => {
        ctx.setOfflineCalls.push(offline);
      },
      route: async (matcher: unknown, handler: unknown) => {
        ctx.routeCalls.push({ matcher, handler });
      },
      unroute: async (matcher: unknown, handler: unknown) => {
        ctx.unrouteCalls.push({ matcher, handler });
      },
      unrouteAll: async () => {
        ctx.unrouteAllCalls += 1;
      },
    };
    contextMap.set(ctx, obj);
    return obj;
  };

  harness.createPage = (ctx, initialUrl = "about:blank") => {
    const rec: MockPageRecord = {
      url: initialUrl,
      closed: false,
      gotoCalls: [],
      evaluateScripts: [],
      setViewportCalls: [],
      emulateMediaCalls: [],
      clockSetSystemTimeCalls: [],
      clockResumeCalls: 0,
      viewport: { width: 1280, height: 720 },
    };
    ctx.pages.push(rec);
    return rec;
  };

  harness.browser = uncheckedCast<Browser>({
    newContext: async (opts: Record<string, unknown> = {}) => {
      harness.newContextCalls.push(opts);
      const ctx: MockContextRecord = {
        closed: false,
        pages: [],
        newPageCalls: 0,
        clearCookiesCalls: 0,
        setGeolocationCalls: [],
        clearPermissionsCalls: 0,
        setOfflineCalls: [],
        unrouteAllCalls: 0,
        routeCalls: [],
        unrouteCalls: [],
        addInitScriptCalls: 0,
      };
      harness.contexts.push(ctx);
      return wrapContext(ctx);
    },
    close: async () => {},
  });

  return harness;
}

function expectFn<T>(fn: T | undefined, name: string): T {
  if (fn === undefined) throw new Error(`Expected driver.${name} to be defined`);
  return fn;
}

describe("Playwright contextIsolation", () => {
  test("fresh mode creates a new BrowserContext on every flow", async () => {
    const mock = createMockPlaywrightBrowser();
    const driver = await runEffectPromise(
      createPlaywrightDriver({
        browser: "firefox",
        sharedBrowser: mock.browser,
        freshContextPerFlow: true,
        contextIsolation: "fresh",
        baseUrl: "http://127.0.0.1:4100",
      }),
    );

    const beginFlow = expectFn(driver.beginFlow, "beginFlow");
    await runEffectPromise(beginFlow("flow-1"));
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4100"));
    await runEffectPromise(beginFlow("flow-2"));
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4100"));

    expect(mock.newContextCalls.length).toBeGreaterThanOrEqual(2);
    expect(mock.contexts.length).toBeGreaterThanOrEqual(2);
  });

  test("hot-cache is default when freshContextPerFlow is enabled: reuses context, wipes origin state, closes extra tabs, skips clean resets", async () => {
    const mock = createMockPlaywrightBrowser();
    const driver = await runEffectPromise(
      makePlaywrightDriver({
        browser: "firefox",
        sharedBrowser: mock.browser,
        freshContextPerFlow: true,
        baseUrl: "http://127.0.0.1:4100",
      }),
    );

    const ctx = mock.contexts[0];
    if (!ctx) throw new Error("Expected initial context");
    const page0 = ctx.pages[0];
    if (!page0) throw new Error("Expected initial page");

    const beginFlow = expectFn(driver.beginFlow, "beginFlow");
    const newTab = expectFn(driver.newTab, "newTab");
    await runEffectPromise(beginFlow("flow-1"));
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4100/home"));
    await runEffectPromise(newTab("http://127.0.0.1:4101/other"));
    const extraTab = ctx.pages[1];
    if (!extraTab) throw new Error("Expected extra tab");

    await runEffectPromise(beginFlow("flow-2"));

    expect(mock.newContextCalls.length).toBe(1);
    expect(extraTab.closed).toBe(true);
    expect(
      extraTab.evaluateScripts.some(
        (s) => s.includes("indexedDB.databases") && s.includes("caches.keys"),
      ),
    ).toBe(true);
    expect(ctx.clearCookiesCalls).toBe(1);
    expect(
      page0.evaluateScripts.some(
        (s) =>
          s.includes("localStorage.clear()") &&
          s.includes("sessionStorage.clear()") &&
          s.includes("indexedDB.databases") &&
          s.includes("caches.keys") &&
          s.includes("serviceWorker.getRegistrations"),
      ),
    ).toBe(true);
    expect(page0.gotoCalls.at(-1)).toBe("about:blank");

    // Dirty-tracked resets were skipped because flow-1 touched none of them.
    expect(page0.setViewportCalls.length).toBe(0);
    expect(page0.emulateMediaCalls.length).toBe(0);
    expect(ctx.setGeolocationCalls.length).toBe(0);
    expect(ctx.clearPermissionsCalls).toBe(0);
    expect(ctx.setOfflineCalls.length).toBe(0);
    expect(ctx.unrouteAllCalls).toBe(0);
    expect(page0.clockSetSystemTimeCalls.length).toBe(0);
    expect(page0.clockResumeCalls).toBe(0);
  });

  test("hot-cache resets dirty viewport, media, geolocation, permissions, offline, routes, and clock — then skips on next clean flow", async () => {
    const mock = createMockPlaywrightBrowser();
    const driver = await runEffectPromise(
      makePlaywrightDriver({
        browser: "webkit",
        sharedBrowser: mock.browser,
        freshContextPerFlow: true,
        contextIsolation: "hot-cache",
        viewport: { width: 1024, height: 768 },
        baseUrl: "http://127.0.0.1:4100",
      }),
    );

    const ctx = mock.contexts[0];
    if (!ctx) throw new Error("Expected initial context");
    const page0 = ctx.pages[0];
    if (!page0) throw new Error("Expected initial page");

    const beginFlow = expectFn(driver.beginFlow, "beginFlow");
    await runEffectPromise(beginFlow("flow-dirty"));
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4100"));
    await runEffectPromise(
      expectFn(driver.setViewport, "setViewport")({ width: 390, height: 844 }),
    );
    await runEffectPromise(
      expectFn(
        driver.setEmulation,
        "setEmulation",
      )({
        colorScheme: "dark",
        reducedMotion: "reduce",
      }),
    );
    await runEffectPromise(
      expectFn(driver.setGeolocation, "setGeolocation")({ latitude: 59.33, longitude: 18.06 }),
    );
    await runEffectPromise(
      expectFn(driver.setPermission, "setPermission")("", "geolocation", "grant"),
    );
    await runEffectPromise(
      expectFn(driver.setNetworkConditions, "setNetworkConditions")({ offline: true }),
    );
    await runEffectPromise(
      expectFn(driver.mockNetwork, "mockNetwork")("**/api/test", { status: 200, body: "ok" }),
    );
    await runEffectPromise(expectFn(driver.setSystemTime, "setSystemTime")(1_700_000_000_000));

    await runEffectPromise(beginFlow("flow-clean"));

    expect(mock.newContextCalls.length).toBe(1);
    expect(page0.setViewportCalls.at(-1)).toEqual({ width: 1024, height: 768 });
    expect(page0.emulateMediaCalls.at(-1)).toEqual({
      colorScheme: null,
      reducedMotion: null,
    });
    expect(ctx.setGeolocationCalls.at(-1)).toBeNull();
    expect(ctx.clearPermissionsCalls).toBe(1);
    expect(ctx.setOfflineCalls.at(-1)).toBe(false);
    expect(ctx.unrouteAllCalls).toBe(1);
    expect(page0.clockSetSystemTimeCalls.length).toBe(2);
    expect(page0.clockResumeCalls).toBe(1);

    // Next flow without mutations skips every dirty reset.
    const vpCount = page0.setViewportCalls.length;
    const mediaCount = page0.emulateMediaCalls.length;
    const geoCount = ctx.setGeolocationCalls.length;
    const permCount = ctx.clearPermissionsCalls;
    const offCount = ctx.setOfflineCalls.length;
    const unrouteCount = ctx.unrouteAllCalls;
    const clockCount = page0.clockSetSystemTimeCalls.length;

    await runEffectPromise(beginFlow("flow-clean-2"));

    expect(page0.setViewportCalls.length).toBe(vpCount);
    expect(page0.emulateMediaCalls.length).toBe(mediaCount);
    expect(ctx.setGeolocationCalls.length).toBe(geoCount);
    expect(ctx.clearPermissionsCalls).toBe(permCount);
    expect(ctx.setOfflineCalls.length).toBe(offCount);
    expect(ctx.unrouteAllCalls).toBe(unrouteCount);
    expect(page0.clockSetSystemTimeCalls.length).toBe(clockCount);
  });

  test("hot-cache preserves persistent blockResources route on Firefox/WebKit", async () => {
    const mock = createMockPlaywrightBrowser();
    const driver = await runEffectPromise(
      makePlaywrightDriver({
        browser: "firefox",
        sharedBrowser: mock.browser,
        freshContextPerFlow: true,
        blockResources: ["image"],
        baseUrl: "http://127.0.0.1:4100",
      }),
    );

    const ctx = mock.contexts[0];
    if (!ctx) throw new Error("Expected initial context");

    const beginFlow = expectFn(driver.beginFlow, "beginFlow");
    await runEffectPromise(beginFlow("flow-1"));
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4100"));
    await runEffectPromise(
      expectFn(driver.mockNetwork, "mockNetwork")("**/api/foo", { status: 200, body: "mock" }),
    );

    await runEffectPromise(beginFlow("flow-2"));

    // Must unroute only the flow route, NOT wipe the persistent blockResources **/* route.
    expect(ctx.unrouteAllCalls).toBe(0);
    expect(ctx.unrouteCalls.length).toBe(1);
    expect(ctx.unrouteCalls[0]?.matcher).toBe("**/api/foo");
  });

  test("hydrated mode keeps page live, runs hydratedResetScript, and skips redundant launchApp goto", async () => {
    const mock = createMockPlaywrightBrowser({
      hookResult: { ranHook: true, origin: "http://127.0.0.1:4100" },
    });
    const driver = await runEffectPromise(
      makePlaywrightDriver({
        browser: "firefox",
        sharedBrowser: mock.browser,
        freshContextPerFlow: true,
        contextIsolation: "hydrated",
        hydratedResetScript: "window.__customReset()",
        baseUrl: "http://127.0.0.1:4100",
      }),
    );

    const ctx = mock.contexts[0];
    if (!ctx) throw new Error("Expected initial context");
    const page0 = ctx.pages[0];
    if (!page0) throw new Error("Expected initial page");

    const beginFlow = expectFn(driver.beginFlow, "beginFlow");
    await runEffectPromise(beginFlow("flow-1"));
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4100"));
    expect(page0.gotoCalls).toEqual(["http://127.0.0.1:4100"]);

    await runEffectPromise(beginFlow("flow-2"));
    expect(mock.newContextCalls.length).toBe(1);
    expect(ctx.clearCookiesCalls).toBe(1);
    expect(page0.gotoCalls).toEqual(["http://127.0.0.1:4100"]);
    expect(page0.evaluateScripts.some((s) => s.includes("window.__customReset()"))).toBe(true);

    // launchApp to same origin skips redundant page.goto()!
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4100/"));
    expect(page0.gotoCalls).toEqual(["http://127.0.0.1:4100"]);

    // launchApp to a different origin navigates normally.
    await runEffectPromise(beginFlow("flow-3"));
    await runEffectPromise(driver.launchApp("http://127.0.0.1:4200/"));
    expect(page0.gotoCalls).toEqual(["http://127.0.0.1:4100", "http://127.0.0.1:4200/"]);
  });

  test("hydrated mode falls back to about:blank and full navigation when reset hook is missing, returns false, or throws", async () => {
    for (const hookResult of [
      { ranHook: false, origin: "http://127.0.0.1:4100" },
      "throw" as const,
    ]) {
      const mock = createMockPlaywrightBrowser({ hookResult });
      const driver = await runEffectPromise(
        makePlaywrightDriver({
          browser: "webkit",
          sharedBrowser: mock.browser,
          contextIsolation: "hydrated",
          baseUrl: "http://127.0.0.1:4100",
        }),
      );

      const ctx = mock.contexts[0];
      if (!ctx) throw new Error("Expected initial context");
      const page0 = ctx.pages[0];
      if (!page0) throw new Error("Expected initial page");

      const beginFlow = expectFn(driver.beginFlow, "beginFlow");
      await runEffectPromise(beginFlow("flow-1"));
      await runEffectPromise(driver.launchApp("http://127.0.0.1:4100"));
      await runEffectPromise(beginFlow("flow-2"));
      await runEffectPromise(driver.launchApp("http://127.0.0.1:4100"));

      expect(page0.gotoCalls).toEqual([
        "http://127.0.0.1:4100",
        "about:blank",
        "http://127.0.0.1:4100",
      ]);
    }
  });

  test("recordHar and recordVideo force fresh per-flow context teardown", async () => {
    const harMock = createMockPlaywrightBrowser();
    const harDriver = await runEffectPromise(
      makePlaywrightDriver({
        browser: "firefox",
        sharedBrowser: harMock.browser,
        freshContextPerFlow: true,
        contextIsolation: "hot-cache",
        recordHar: true,
      }),
    );

    const harBeginFlow = expectFn(harDriver.beginFlow, "beginFlow");
    await runEffectPromise(harBeginFlow("flow-1"));
    await runEffectPromise(harBeginFlow("flow-2"));
    expect(harMock.newContextCalls.length).toBeGreaterThanOrEqual(2);

    const videoMock = createMockPlaywrightBrowser();
    const videoDriver = await runEffectPromise(
      makePlaywrightDriver({
        browser: "webkit",
        sharedBrowser: videoMock.browser,
        freshContextPerFlow: true,
        contextIsolation: "hydrated",
        recordVideo: { dir: "/tmp/spana-videos" },
      }),
    );

    const videoBeginFlow = expectFn(videoDriver.beginFlow, "beginFlow");
    await runEffectPromise(videoBeginFlow("flow-1"));
    await runEffectPromise(videoBeginFlow("flow-2"));
    expect(videoMock.newContextCalls.length).toBeGreaterThanOrEqual(2);
    expect(videoMock.newContextCalls[0]?.["recordVideo"]).toEqual({ dir: "/tmp/spana-videos" });
  });

  test("hot-cache skips redundant about:blank navigation when already blank (autoLaunch: false)", async () => {
    const mock = createMockPlaywrightBrowser();
    const driver = await runEffectPromise(
      makePlaywrightDriver({
        browser: "firefox",
        sharedBrowser: mock.browser,
        freshContextPerFlow: true,
        baseUrl: "http://127.0.0.1:4100",
      }),
    );

    const ctx = mock.contexts[0];
    if (!ctx) throw new Error("Expected initial context");
    const page0 = ctx.pages[0];
    if (!page0) throw new Error("Expected initial page");

    const beginFlow = expectFn(driver.beginFlow, "beginFlow");
    await runEffectPromise(beginFlow("flow-1"));
    await runEffectPromise(beginFlow("flow-2"));
    expect(page0.gotoCalls).toEqual([]);

    await runEffectPromise(driver.openLink("http://127.0.0.1:4100/direct"));
    expect(page0.gotoCalls).toEqual(["http://127.0.0.1:4100/direct"]);
  });
});

describe("matchesPlaywrightUrl", () => {
  test("does not carry regex lastIndex across request or response events", () => {
    const matcher = /^https:\/\/example\.test\/api$/g;
    const url = "https://example.test/api";

    expect(matchesPlaywrightUrl(matcher, url)).toBe(true);
    expect(matchesPlaywrightUrl(matcher, url)).toBe(true);
  });
});
