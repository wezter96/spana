import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Effect } from "effect";
import { makeLightweightCdpDriver, type RawDriverService } from "../index.js";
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
    expect(summary(cdpHar)).toEqual(summary(pwHar));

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
