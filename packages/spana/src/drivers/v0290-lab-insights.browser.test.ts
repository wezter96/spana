import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { FlowTimer } from "../core/flow-timing.js";
import { byCss } from "../schemas/selector.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

// 0.29 lab insights. sokhem's a11y flows raced `img.decode()` of every incomplete image against a
// 5 s timer; two `loading="lazy"` partner logos below the fold never load, so every flow sat out
// the full 5 s. `app.waitForImages()` skips such images; the time-sink report shows the waits.

// 1×1 transparent PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

// A hero image that takes 300 ms, and a lazy logo far below the fold whose server never answers.
const LAZY_PAGE = `<!doctype html><body style="margin:0">
  <img id="hero" src="/slow.png" width="40" height="40" alt="hero">
  <div style="height:6000px"></div>
  <img id="logo" loading="lazy" src="/hang-logo.png" width="40" height="40" alt="partner">
  <img id="hidden" loading="lazy" src="/hang-hidden.png" style="display:none" alt="">
</body>`;

// A lazy image in the viewport is loaded by the browser, so it is waited for.
const IN_VIEW_PAGE = `<!doctype html><body>
  <img loading="lazy" src="/hang-inview.png" width="40" height="40" alt="in view">
</body>`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let cdpDriver: RawDriverService;
let pwDriver: RawDriverService;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path.startsWith("/hang")) return; // never answers
    if (path === "/slow.png") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        res.end(PNG);
      }, 300);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(path === "/in-view" ? IN_VIEW_PAGE : LAZY_PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  cdpDriver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
    }),
  );
  pwDriver = await runEffectPromise(makePlaywrightDriver({ headless: true, baseUrl: base }));
}, 30_000);

afterAll(async () => {
  if (cdpDriver) await runEffectPromise(cdpDriver.killApp("")).catch(() => {});
  if (pwDriver) await runEffectPromise(pwDriver.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server?.closeAllConnections();
  server?.close();
}, 20_000);

const appFor = (driver: RawDriverService): PromiseApp =>
  createPromiseApp(
    driver,
    base,
    { parse: parseWebHierarchy, platform: "web", defaults: { timeout: 1_500, platform: "web" } },
    undefined,
    { platform: "web" },
  );

const engines = [
  ["Direct CDP", () => cdpDriver],
  ["Playwright", () => pwDriver],
] as const;

for (const [engine, driver] of engines) {
  describe(`app.waitForImages (${engine})`, () => {
    test("waits for the hero, skips the lazy logo below the fold", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/lazy`);
      // Resolving at all proves the logo was skipped: waiting for it would time out.
      await app.waitForImages({ timeout: 4000 });
      const state = await app.evaluate<{ hero: boolean; heroWidth: number; logo: boolean }>(
        `({ hero: document.getElementById("hero").complete,
            heroWidth: document.getElementById("hero").naturalWidth,
            logo: document.getElementById("logo").complete })`,
      );
      expect(state.hero).toBe(true);
      expect(state.heroWidth).toBe(1);
      expect(state.logo).toBe(false); // never loaded: it was skipped, not waited out
    });

    test("a lazy image in the viewport that never loads times out, naming it", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/in-view`);
      const error = await rejectionOf(app.waitForImages({ timeout: 500 }));
      expect(error).toContain("/hang-inview.png");
      expect(error).toMatch(/timed out/i);
    });
  });
}

describe("time sinks with a real driver", () => {
  test("an element wait that runs to its timeout is a timed-out wait at the flow's line", async () => {
    const timer = new FlowTimer({ sourcePath: import.meta.path });
    const app = timer.instrument(appFor(cdpDriver), "app");
    await timer.phase("bodyMs", () =>
      timer.userCode(async () => {
        await app.openLink(`${base}/lazy`);
        await app.tap(byCss("#missing"), { timeout: 400 }).catch(() => {});
        expect(await app.isVisible(byCss("#missing"), { timeout: 300 })).toBe(false);
        await new Promise((r) => setTimeout(r, 120));
      }),
    );
    const sinks = timer.snapshot().sinks;
    if (!sinks) throw new Error("expected timer sinks");
    expect(sinks.timedOutMs).toBeGreaterThanOrEqual(600);
    expect(sinks.sleepMs).toBeGreaterThanOrEqual(110);
    expect(sinks.navigationMs).toBeGreaterThan(0);
    const calls = sinks.sites.filter((s) => s.kind === "timeout").map((s) => s.call);
    expect(
      calls.toSorted((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0)),
    ).toEqual(["app.isVisible", "app.tap"]);
    for (const site of sinks.sites) {
      expect(site.site).toMatch(/v0290-lab-insights\.browser\.test\.ts:\d+$/);
    }
  });
});
