import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Effect } from "effect";
import {
  byCss,
  createPromiseExpect,
  makeLightweightCdpDriver,
  type RawDriverService,
} from "../index.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "./cdp-browser.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { BrowserHAR } from "./raw-driver.js";

const PAGE = `<!doctype html><title>har</title><body><p>har</p><script>
  window.__done = fetch("/api?x=1", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' })
    .then((r) => r.text())
    .then(() => fetch("/missing"))
    .then((r) => r.text())
    .then(() => fetch("http://127.0.0.1:1/refused").catch(() => {}))
    .then(() => 1);
</script></body>`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let cdp: RawDriverService;
let pw: RawDriverService;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const fixture = /^\/fixtures\/(aria-[a-z]+\.html)$/.exec(req.url ?? "")?.[1];
    if (fixture) {
      const html = readFileSync(join(import.meta.dir, "fixtures", fixture));
      return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    }
    if (req.url === "/old") return res.writeHead(302, { location: "/page" }).end();
    if (req.url === "/page") return res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    if (req.url?.startsWith("/api")) {
      return res.writeHead(201, { "content-type": "application/json" }).end('{"ok":true}');
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("nope");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await launchDirectCdpBrowser({ headless: true });
  cdp = await Effect.runPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      useBrowserContexts: true,
      recordHar: true,
    }),
  );
  pw = await Effect.runPromise(makePlaywrightDriver({ headless: true, recordHar: true }));
});

afterAll(async () => {
  for (const d of [cdp, pw]) if (d) await Effect.runPromise(d.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server?.close();
});

const run = (e: Effect.Effect<unknown, unknown>) => Effect.runPromise(e as Effect.Effect<unknown>);

async function harOf(driver: RawDriverService): Promise<BrowserHAR> {
  await run(driver.launchApp(`${base}/old`));
  await run(driver.evaluate("window.__done"));
  return (await run(driver.getHAR!())) as BrowserHAR;
}

const summary = (har: BrowserHAR) =>
  har.log.entries
    .filter((e) => !e.request.url.endsWith("/favicon.ico"))
    .map((e) => `${e.request.method} ${e.request.url.replace(base, "")} ${e.response.status}`)
    .toSorted();

describe("0.26 HAR on Direct CDP", () => {
  test("records redirect, POST body, 404 and a refused request like Playwright does", async () => {
    const cdpHar = await harOf(cdp);
    const pwHar = await harOf(pw);
    expect(summary(cdpHar)).toEqual([
      "GET /missing 404",
      "GET /old 302",
      "GET /page 200",
      "GET http://127.0.0.1:1/refused 0",
      "POST /api?x=1 201",
    ]);
    // The Playwright driver writes an entry a few ms after its request ends, so it can lag here.
    expect(summary(cdpHar)).toEqual(expect.arrayContaining(summary(pwHar)));

    const post = cdpHar.log.entries.find((e) => e.request.method === "POST")!;
    expect(post.request.postData).toEqual({ mimeType: "application/json", text: '{"a":1}' });
    expect(post.request.queryString).toEqual([{ name: "x", value: "1" }]);
    expect(post.response.content.mimeType).toBe("application/json");
    expect(post.response.bodySize).toBeGreaterThan(0);
    expect(post.time).toBeGreaterThanOrEqual(0);
    const redirect = cdpHar.log.entries.find((e) => e.response.status === 302)!;
    expect(redirect.response.redirectURL).toBe("/page");
    expect(cdpHar.log.pages.map((p) => p.id)).toContain(post.pageref);
  });

  test("a new flow starts with an empty HAR", async () => {
    await run(cdp.beginFlow!("second"));
    expect(((await run(cdp.getHAR!())) as BrowserHAR).log.entries).toHaveLength(0);
  });
});

describe("0.26 ARIA snapshot on Direct CDP", () => {
  // Byte-identical to Playwright 1.59's locator.ariaSnapshot() (also checked on 25 public sites).
  for (const fixture of ["aria-basic.html", "aria-names.html", "aria-shadow.html"]) {
    test(`${fixture} matches the Playwright engine exactly`, async () => {
      const snap = async (d: RawDriverService) => {
        await run(d.launchApp(`${base}/fixtures/${fixture}`));
        await run(
          d.evaluate(
            `new Promise(r => document.readyState === "complete" ? r(1) : addEventListener("load", () => r(1)))`,
          ),
        );
        return (await run(d.getAriaSnapshot!({ css: "body" }))) as string;
      };
      const mine = await snap(cdp);
      expect(mine.split("\n").length).toBeGreaterThan(10);
      expect(mine).toBe(await snap(pw));
    });
  }

  test("toMatchAriaSnapshot passes and fails on Direct CDP", async () => {
    await run(cdp.launchApp(`${base}/fixtures/aria-basic.html`));
    const expectCdp = createPromiseExpect(cdp, {
      parse: parseWebHierarchy,
      platform: "web",
      defaults: { timeout: 300 },
    });
    await expectCdp(byCss("nav")).toMatchAriaSnapshot(`
      - navigation "Main":
        - list:
          - listitem:
            - link "Home":
              - /url: /home
          - listitem:
            - link "About us":
              - /url: https://x.test/about?q=1
    `);
    const err = await expectCdp(byCss("nav"))
      .toMatchAriaSnapshot('- navigation "Other"')
      .then(
        () => "",
        (e: unknown) => String(e),
      );
    expect(err).toContain("ARIA snapshot did not match");
  });

  test("waits for the element, then fails clearly when it never comes", async () => {
    await run(cdp.launchApp(`${base}/fixtures/aria-basic.html`));
    await run(
      cdp.evaluate(
        `setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<h4 id=late>Late</h4>"), 100), 1`,
      ),
    );
    expect(await run(cdp.getAriaSnapshot!({ css: "#late" }, 3_000))).toBe(
      '- heading "Late" [level=4]',
    );
    const err = await run(cdp.getAriaSnapshot!({ css: "#never" }, 100)).then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain("no element matches");
  });
});
