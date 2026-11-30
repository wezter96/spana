import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { Effect } from "effect";
import { chromium, type Browser as PwBrowser } from "playwright-core";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { byCss, byRole } from "../schemas/selector.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

// Parity gaps found by probing 0.27.0 against Bolagy's spana-compat.ts workarounds. Each case is
// checked against Playwright itself (playwright-core's getByRole / fill) so the expectation is
// what Playwright does, not what we think it does.

// `inert` is not an accessibility-tree rule in Playwright: its role engine (roleUtils
// isElementHiddenForAria) hides only display:none, visibility, aria-hidden="true", unslotted
// shadow children and <style>/<script>/… — it never reads `inert`.
const INERT_PAGE = `<!doctype html><body>
  <div inert id="drawer"><button>Inert save</button><a href="#x">Inert link</a></div>
  <section><span inert><button>Deep inert</button></span></section>
  <div aria-hidden="true"><button>Aria hidden</button></div>
  <button>Live</button>
</body>`;

// An autocomplete popover that covers the input under it (Bolagy's address field).
const COVERED_PAGE = `<!doctype html><body style="margin:0">
  <input id="name" aria-label="Name" style="position:absolute;top:40px;left:20px;width:200px;height:24px">
  <textarea id="notes" aria-label="Notes" style="position:absolute;top:80px;left:20px;width:200px;height:40px"></textarea>
  <div id="editor" contenteditable="true" aria-label="Editor" role="textbox" style="position:absolute;top:130px;left:20px;width:200px;height:30px"></div>
  <div id="pop" onclick="window.__popClicks++" style="position:absolute;top:0;left:0;width:400px;height:200px;background:rgba(255,255,255,.95);z-index:10">Suggestions</div>
  <script>
    window.__popClicks = 0;
    window.__events = [];
    for (const id of ["name", "notes"]) {
      document.getElementById(id).addEventListener("input", () => window.__events.push(id + ":input"));
      document.getElementById(id).addEventListener("change", () => window.__events.push(id + ":change"));
    }
  </script>
</body>`;

type CoveredState = { name: string; notes: string; editor: string; popClicks: number };
const READ_COVERED = `({ name: document.getElementById("name").value,
  notes: document.getElementById("notes").value,
  editor: document.getElementById("editor").textContent, popClicks: window.__popClicks })`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let cdpDriver: RawDriverService;
let pwDriver: RawDriverService;
let oracle: PwBrowser;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(path === "/inert" ? INERT_PAGE : COVERED_PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  cdpDriver = await Effect.runPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
    }),
  );
  pwDriver = await Effect.runPromise(makePlaywrightDriver({ headless: true, baseUrl: base }));
  oracle = await chromium.connectOverCDP(browser.browserWsUrl);
}, 30_000);

afterAll(async () => {
  if (oracle) await oracle.close().catch(() => {});
  if (cdpDriver) await Effect.runPromise(cdpDriver.killApp("")).catch(() => {});
  if (pwDriver) await Effect.runPromise(pwDriver.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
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

/** Runs `fn` on a fresh Playwright page in its own context of the shared browser. */
async function withOraclePage<T>(
  path: string,
  fn: (page: import("playwright-core").Page) => Promise<T>,
): Promise<T> {
  const context = await oracle.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${base}${path}`);
    return await fn(page);
  } finally {
    await context.close();
  }
}

const engines = [
  ["Direct CDP", () => cdpDriver],
  ["Playwright", () => pwDriver],
] as const;

const ROLE_CASES = [
  ["button", "Inert save"],
  ["link", "Inert link"],
  ["button", "Deep inert"],
  ["button", "Aria hidden"],
  ["button", "Live"],
] as const;

describe.each(engines)(
  "byRole inside an inert subtree counts like Playwright — %s",
  (_n, driver) => {
    test("each role/name pair has Playwright's count", async () => {
      const expected = await withOraclePage("/inert", async (page) => {
        const out: number[] = [];
        for (const [role, name] of ROLE_CASES) {
          out.push(await page.getByRole(role, { name, exact: true }).count());
        }
        return out;
      });
      // The oracle itself: inert is ignored, aria-hidden is not.
      expect(expected).toEqual([1, 1, 1, 0, 1]);

      const app = appFor(driver());
      await app.openLink(`${base}/inert`);
      const actual: number[] = [];
      for (const [role, name] of ROLE_CASES) {
        actual.push(await app.count(byRole(role, { name, exact: true })));
      }
      expect(actual).toEqual(expected);
    });

    test("an inert role match is found by waits and assertions", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/inert`);
      expect(await app.isVisible(byRole("button", { name: "Inert save" }))).toBe(true);
      expect(await app.getText(byRole("button", { name: "Deep inert" }))).toBe("Deep inert");
    });
  },
);

describe.each(engines)(
  "fill on an input under a popover fills like Playwright — %s",
  (_n, driver) => {
    test("Playwright fills a covered input, textarea and contenteditable", async () => {
      const got = await withOraclePage("/covered", async (page) => {
        await page.locator("#name").fill("Ada", { timeout: 1_500 });
        await page.locator("#notes").fill("line", { timeout: 1_500 });
        await page.locator("#editor").fill("rich", { timeout: 1_500 });
        return (await page.evaluate(READ_COVERED)) as CoveredState;
      });
      expect(got).toEqual({ name: "Ada", notes: "line", editor: "rich", popClicks: 0 });
    });

    test("spana fills them too, without clicking the popover", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/covered`);
      await app.fill(byCss("#name"), "Ada");
      await app.fill(byRole("textbox", { name: "Notes" }), "line");
      await app.fill(byCss("#editor"), "rich");
      expect(await app.evaluate<CoveredState>(READ_COVERED)).toEqual({
        name: "Ada",
        notes: "line",
        editor: "rich",
        popClicks: 0,
      });
      const events = await app.evaluate<string[]>("window.__events");
      expect(events).toContain("name:input");
      expect(events).toContain("notes:input");
    });

    test("a tap on the covered input still fails the hit test", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/covered`);
      const err = await rejectionOf(app.tap(byCss("#name"), { timeout: 800 }));
      expect(String(err)).toMatch(/covered|obscured|intercept|not (found|visible|actionable)/i);
      expect(await app.evaluate<number>("window.__popClicks")).toBe(0);
    });
  },
);
