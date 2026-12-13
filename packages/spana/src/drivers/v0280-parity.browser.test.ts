import { runEffectPromise } from "../effect/runtime.js";
import type { Page as PlaywrightPage } from "playwright-core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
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

// Labelable elements (HTML's list: button, input, meter, output, progress, select, textarea) take
// their name from a wrapping <label> or <label for>; an ARIA role on a non-labelable element does
// not. Playwright's getByRole reads element.labels, so it follows exactly that list.
const LABELS_PAGE = `<!doctype html><body>
  <label><span>Microphone level</span><meter value="0.3"></meter></label>
  <label for="m2">Battery</label><meter id="m2" value="0.5"></meter>
  <meter aria-label="Disk" value="0.5"></meter>
  <label>Upload <progress value="3" max="10"></progress></label>
  <label for="p2">Download</label><progress id="p2" value="3" max="10"></progress>
  <label>Total <output>42</output></label>
  <label for="o2">Sum</label><output id="o2">7</output>
  <label>Email <input type="email"></label>
  <label for="i2">Phone</label><input id="i2" type="tel">
  <label>Country <select><option>SE</option></select></label>
  <label for="t2">Bio</label><textarea id="t2"></textarea>
  <label>Wrapped <button>Go</button></label>
  <label for="b2">Labelled</label><button id="b2">Press</button>
  <label for="d1">Div meter</label><div id="d1" role="meter" aria-valuenow="1"></div>
  <label>Span bar <span role="progressbar" aria-valuenow="1"></span></label>
  <label for="m3">Both</label><meter id="m3" aria-label="Aria wins" value="0.1"></meter>
  <label for="m4">First</label><label>Second <meter id="m4" value="0.4"></meter></label>
  <label for="i4">One</label><label>Two <input id="i4"></label>
  <label>Send label <input type="submit" value="Send"></label>
  <label>Placeholder label <input placeholder="Ph"></label>
  <label><input placeholder="Only ph"></label>
  <span id="lb">Referenced</span><label>Ignored <meter aria-labelledby="lb" value="0.2"></meter></label>
</body>`;

const LABEL_CASES = [
  ["meter", "Microphone level"],
  ["meter", "Battery"],
  ["meter", "Disk"],
  ["progressbar", "Upload"],
  ["progressbar", "Download"],
  ["status", "Total"],
  ["status", "Sum"],
  ["textbox", "Email"],
  ["textbox", "Phone"],
  ["combobox", "Country"],
  ["textbox", "Bio"],
  ["button", "Wrapped Go"],
  ["button", "Labelled"],
  ["meter", "Div meter"],
  ["progressbar", "Span bar"],
  ["meter", "Both"],
  ["meter", "Aria wins"],
  ["meter", "First Second"],
  ["textbox", "One Two"],
  ["textbox", "One"],
  ["button", "Send"],
  ["button", "Send label"],
  ["textbox", "Placeholder label"],
  ["textbox", "Only ph"],
  ["meter", "Referenced"],
  ["meter", "Ignored"],
] as const;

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

// A router with view transitions (TanStack's defaultViewTransition, lingo's /projects/new): the
// navigation runs inside document.startViewTransition, whose update callback swaps in a new <input>.
// Until it settles, document.activeViewTransition is set, rendering is paused and the input on screen
// is about to be replaced, so a value written into it is lost. 0.28.0's fill (no hit test) wrote it.
const VIEW_TRANSITION_PAGE = `<!doctype html><body><form id="f"><input id="name"></form>
<script>
  const mount = () => {
    const input = document.createElement("input");
    input.id = "name";
    document.getElementById("f").replaceChildren(input);
  };
  window.__vt = document.startViewTransition(() => new Promise((r) => setTimeout(() => { mount(); r(); }, 400)));
</script></body>`;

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
    res.end(
      { "/inert": INERT_PAGE, "/labels": LABELS_PAGE, "/view-transition": VIEW_TRANSITION_PAGE }[
        path
      ] ?? COVERED_PAGE,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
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
  oracle = await chromium.connectOverCDP(browser.browserWsUrl);
}, 30_000);

afterAll(async () => {
  if (oracle) await oracle.close().catch(() => {});
  if (cdpDriver) await runEffectPromise(cdpDriver.killApp("")).catch(() => {});
  if (pwDriver) await runEffectPromise(pwDriver.killApp("")).catch(() => {});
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
  fn: (page: PlaywrightPage) => Promise<T>,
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
        return await page.evaluate<CoveredState>(READ_COVERED);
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

    test("fill waits for a running view transition, so the value lands in the new input", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/view-transition`);
      await app.fill(byCss("#name"), "Ada");
      const value = await app.evaluate<string>(
        `window.__vt.finished.then(() => document.getElementById("name").value)`,
      );
      expect(value).toBe("Ada");
    });

    test("a tap on the covered input still fails the hit test", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/covered`);
      const err = await rejectionOf(app.tap(byCss("#name"), { timeout: 800 }));
      expect(err).toMatch(/covered|obscured|intercept|not (found|visible|actionable)/i);
      expect(await app.evaluate<number>("window.__popClicks")).toBe(0);
    });
  },
);

describe.each(engines)(
  "byRole names a labelable element from its <label> like Playwright — %s",
  (_n, driver) => {
    test("each role/name pair has Playwright's count", async () => {
      const expected = await withOraclePage("/labels", async (page) => {
        const out: number[] = [];
        for (const [role, name] of LABEL_CASES) {
          out.push(await page.getByRole(role, { name, exact: true }).count());
        }
        return out;
      });
      // The oracle itself: wrapping and for= labels name a <meter> (the bolagy repro).
      expect(expected.slice(0, 3)).toEqual([1, 1, 1]);

      const app = appFor(driver());
      await app.openLink(`${base}/labels`);
      const actual: number[] = [];
      for (const [role, name] of LABEL_CASES) {
        actual.push(await app.count(byRole(role, { name, exact: true })));
      }
      expect(Object.fromEntries(LABEL_CASES.map(([r, n], i) => [`${r}:${n}`, actual[i]]))).toEqual(
        Object.fromEntries(LABEL_CASES.map(([r, n], i) => [`${r}:${n}`, expected[i]])),
      );
    });

    test("a <label>-named meter is found by waits and assertions", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/labels`);
      expect(await app.isVisible(byRole("meter", { name: "Microphone level" }))).toBe(true);
      expect(await app.isVisible(byRole("meter", { name: "Battery" }))).toBe(true);
    });
  },
);
