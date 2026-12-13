import { Predicate } from "effect";
import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { chromium, type Browser as PwBrowser, type Page } from "playwright-core";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { byCss } from "../schemas/selector.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import type { RawDriverService } from "./raw-driver.js";

// uts-one 0.30.0: "kit plan warning … warns in the cart and the details" passed on Playwright
// and not on spana. Playwright's visibility starts with Element.checkVisibility(), which is false
// for the content of a closed <details>: Chrome hides it with the UA shadow tree's
// ::details-content slot (content-visibility: hidden), which no ancestor's computed style shows.
// Spana walked the ancestors' styles only, so a warning inside a closed <details> was "visible".
// Every case below is checked against Playwright on the same browser.

const PAGE = `<!doctype html><body>
<div id="op0" style="opacity:0">Opacity zero</div>
<details id="closed"><summary id="closed-summary">Closed summary</summary><p id="closed-p">Inside closed details</p></details>
<details open><summary>Open summary</summary><p id="open-p">Inside open details</p></details>
<div id="cart"><div class="warn" id="warn-cart">Kit plan warning</div></div>
<details id="kit"><summary id="kit-summary">Details</summary><div class="warn" id="warn-details">Kit plan warning</div>
  <div style="display:contents"><span id="kit-contents">Contents in details</span></div>
  <button id="kit-button">Details button</button></details>
<div style="content-visibility:hidden"><p id="cv-hidden">Content hidden</p></div>
<div hidden="until-found"><p id="until-found">Until found</p></div>
<div aria-hidden="true"><p id="aria-hidden">Aria hidden</p></div>
<div style="width:0;height:0;overflow:visible"><span id="zero-child" style="white-space:nowrap">Zero box child</span></div>
<div id="zero-own" style="width:0;height:0;overflow:visible">Zero box own text</div>
<div id="contents" style="display:contents"><span>Contents child</span></div>
<div id="fixed-off" style="position:fixed;left:-9999px;top:0">Offscreen fixed</div>
<div id="vis-hidden" style="visibility:hidden">Visibility hidden</div>
<div style="max-height:0;overflow:hidden"><p id="collapsed">Collapsed accordion</p></div>
</body>`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let oracle: PwBrowser;
let page: Page;
let driver: RawDriverService;
let app: PromiseApp;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP AddressInfo");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  oracle = await chromium.connectOverCDP(browser.browserWsUrl);
  page = await (await oracle.newContext()).newPage();
  await page.goto(base);
  driver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
    }),
  );
  app = createPromiseApp(
    driver,
    base,
    { parse: parseWebHierarchy, platform: "web", defaults: { timeout: 1_000, platform: "web" } },
    undefined,
    { platform: "web" },
  );
  await app.openLink(base);
}, 30_000);

afterAll(async () => {
  await oracle?.close().catch(() => {});
  if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
  await browser?.close().catch(() => {});
  server?.close();
}, 20_000);

const IDS = [...PAGE.matchAll(/id="([\w-]+)"/g)].flatMap((m) => (m[1] ? [m[1]] : []));

describe("0.30.1: isVisible follows Playwright's visibility rules", () => {
  test("every case matches Playwright's locator.isVisible()", async () => {
    const diffs: string[] = [];
    for (const id of IDS) {
      const want = await page.locator(`#${id}`).isVisible();
      const got = await app.isVisible(byCss(`#${id}`));
      if (want !== got) diffs.push(`#${id}: Playwright ${want}, spana ${got}`);
    }
    expect(diffs).toEqual([]);
  });

  test("content of a closed <details> is hidden, its <summary> is visible; tapping the summary shows it", async () => {
    expect(await app.isVisible(byCss("#warn-details"))).toBe(false);
    expect(await app.isVisible(byCss("#kit-summary"))).toBe(true);
    expect(await app.isVisible({ role: "button", name: "Details button" })).toBe(false);
    // The text is in the cart too: the visible one is the match.
    expect(await app.isVisible({ text: "Kit plan warning" })).toBe(true);
    await app.tap(byCss("#kit-summary"));
    expect(await app.isVisible(byCss("#warn-details"), { timeout: 2_000 })).toBe(true);
    expect(await app.isVisible({ role: "button", name: "Details button" })).toBe(true);
    await app.tap(byCss("#kit-summary"));
    expect(await app.isVisible(byCss("#warn-details"))).toBe(false);
  });

  test("a tap on closed-details content fails with a reason that says so", async () => {
    const error = await app.tap(byCss("#closed-p"), { timeout: 300 }).then(
      () => undefined,
      (e: unknown) => (Predicate.isError(e) ? e : undefined),
    );
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).toContain("closed <details>");
  });

  test("isVisible without a timeout answers at once, like Playwright; with one it waits", async () => {
    await app.evaluate(`setTimeout(() => {
      const el = document.createElement("p");
      el.id = "late";
      el.textContent = "Late";
      document.body.append(el);
    }, 300)`);
    expect(await app.isVisible(byCss("#late"))).toBe(false);
    expect(await app.isVisible(byCss("#late"), { timeout: 3_000 })).toBe(true);
    const started = performance.now();
    expect(await app.isVisible(byCss("#nope"), { timeout: 400 })).toBe(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(380);
  });
});
