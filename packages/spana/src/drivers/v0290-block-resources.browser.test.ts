import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

// uts-one: blockResources made a suite 6% slower. On the Playwright engine it was a
// context.route("**/*") handler: every request paused for a round trip to Node, and Playwright
// turns the HTTP cache off while any route is set, so cacheable scripts downloaded again on
// every page load. Blocking now happens in Chromium's network stack (Network.setBlockedURLs).

let server: http.Server;
let base = "";
const hits = { script: 0, image: 0 };
let driver: RawDriverService;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url?.startsWith("/app.js")) {
      hits.script++;
      res.writeHead(200, {
        "content-type": "text/javascript",
        "cache-control": "public, max-age=3600",
      });
      res.end("window.__ready = 1;");
      return;
    }
    if (req.url?.startsWith("/logo.png")) {
      hits.image++;
      res.writeHead(200, { "content-type": "image/png" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end(`<!doctype html><img src="/logo.png?v=2"><script src="/app.js"></script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
  base = `http://127.0.0.1:${addr.port}`;
  driver = await runEffectPromise(
    makePlaywrightDriver({
      headless: true,
      baseUrl: base,
      waitUntil: "load",
      blockResources: ["image"],
    }),
  );
}, 30_000);

afterAll(async () => {
  if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
  server?.close();
}, 20_000);

describe("0.29: blockResources on Playwright", () => {
  test("blocks images without turning off the HTTP cache for everything else", async () => {
    await runEffectPromise(driver.openLink(base));
    await runEffectPromise(driver.openLink(`${base}/?second`));
    await runEffectPromise(driver.openLink(`${base}/?third`));
    expect(await runEffectPromise(driver.evaluate<number>("window.__ready"))).toBe(1);
    expect(hits.image).toBe(0);
    // Served from the HTTP cache after the first load (a route handler re-downloads it: 3).
    expect(hits.script).toBe(1);
  });
});
