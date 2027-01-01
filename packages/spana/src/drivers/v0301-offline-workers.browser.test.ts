import { whenObj } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import type { RawDriverService } from "./raw-driver.js";

// uts-one 0.30.0: "A offline, B online: B completes the window while A waits; A back online,
// answered earlier, wins" passed on Playwright and failed on spana. Playwright's
// `context.setOffline(true)` takes every target of the context offline: the pages, their
// dedicated workers and the service workers. Spana's `setOffline` reached only the page
// sessions, so a fetch from a Web Worker, or a page fetch that a service worker answers with its
// own `fetch()`, still reached the server while the page said `navigator.onLine === false`.
// Expected values below are what Playwright 1.5x returns on the same page.

const SW = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));
self.addEventListener("fetch", (e) => { if (e.request.url.includes("/api")) e.respondWith(fetch(e.request)); });`;
const WORKER = `onmessage = () => fetch("/api?w" + Math.random()).then((r) => r.text())
  .then((t) => postMessage(navigator.onLine + ":" + t), () => postMessage(navigator.onLine + ":ERR"));`;
const LATE_WORKER = `fetch("/api?late").then((r) => r.text())
  .then((t) => postMessage(navigator.onLine + ":" + t), () => postMessage(navigator.onLine + ":ERR"));`;
const page = (withSw: boolean) => `<!doctype html><body>offline lab<script>
  window.__ready = ${
    withSw
      ? `navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready)
          .then(() => new Promise((r) => navigator.serviceWorker.controller ? r()
            : navigator.serviceWorker.addEventListener("controllerchange", r)))`
      : "Promise.resolve()"
  };
  window.__worker = new Worker("/worker.js");
</script></body>`;

const PAGE_PROBE = `__ready.then(() => fetch("/api?" + Math.random())).then((r) => r.text())
  .then((t) => navigator.onLine + ":" + t, () => navigator.onLine + ":ERR")`;
const PLAIN_PROBE = `fetch("/api?" + Math.random()).then((r) => r.text())
  .then((t) => navigator.onLine + ":" + t, () => navigator.onLine + ":ERR")`;
const WORKER_PROBE = `new Promise((r) => { __worker.onmessage = (e) => r(e.data); __worker.postMessage(1); })`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
const drivers: RawDriverService[] = [];
let lateWorkerRequested: (() => void) | undefined;
let releaseLateWorker: (() => void) | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/sw.js" || url === "/worker.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end(url === "/sw.js" ? SW : WORKER);
    } else if (url === "/late-worker.js") {
      lateWorkerRequested?.();
      const gate = new Promise<void>((resolve) => {
        releaseLateWorker = resolve;
      });
      void gate.then(() => {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end(LATE_WORKER);
      });
    } else if (url === "/plain") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><body>plain</body>");
    } else if (url.startsWith("/api")) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    } else {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page(url.startsWith("/sw")));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP AddressInfo");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
}, 30_000);

afterAll(async () => {
  for (const d of drivers) await runEffectPromise(d.killApp("")).catch(() => {});
  await browser?.close().catch(() => {});
  server?.close();
}, 20_000);

async function newApp(
  contextIsolation: "hot-cache" | "default" = "hot-cache",
): Promise<{ app: PromiseApp; driver: RawDriverService }> {
  const driver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
      ...whenObj(contextIsolation === "hot-cache", { contextIsolation: "hot-cache" as const }),
    }),
  );
  drivers.push(driver);
  const app = createPromiseApp(
    driver,
    base,
    { parse: parseWebHierarchy, platform: "web", defaults: { timeout: 3_000, platform: "web" } },
    undefined,
    { platform: "web" },
  );
  return { app, driver };
}

describe("0.30.1: setOffline reaches workers and service workers (Playwright parity)", () => {
  for (const [label, path] of [
    ["dedicated worker", "/"],
    ["service worker", "/sw"],
  ] as const) {
    test(`${label}: offline blocks the page and the worker, online restores both`, async () => {
      const { app, driver } = await newApp();
      if (!driver.beginFlow) throw new Error("expected driver.beginFlow");
      await runEffectPromise(driver.beginFlow(`offline-${label}`));
      await app.openLink(`${base}${path}`);
      await app.evaluate("__ready");
      await app.setOffline(true);
      expect(await app.evaluate<string>(PAGE_PROBE)).toBe("false:ERR");
      expect(await app.evaluate<string>(WORKER_PROBE)).toBe("false:ERR");
      await app.setOffline(false);
      expect(await app.evaluate<string>(PAGE_PROBE)).toBe("true:ok");
      expect(await app.evaluate<string>(WORKER_PROBE)).toBe("true:ok");
    });
  }

  test("a worker started while offline starts offline", async () => {
    const { app, driver } = await newApp();
    if (!driver.beginFlow) throw new Error("expected driver.beginFlow");
    await runEffectPromise(driver.beginFlow("offline-late-worker"));
    await app.openLink(`${base}/`);
    await app.setOffline(true);
    const got = await app.evaluate<string>(`new Promise((r) => {
      const w = new Worker("data:application/javascript," + encodeURIComponent(
        'fetch("${base}/api?late").then(() => postMessage("ok"), () => postMessage("ERR"))'));
      w.onmessage = (e) => r(e.data);
    })`);
    expect(got).toBe("ERR");
    await app.setOffline(false);
  });

  test("a worker that attaches while offline cannot fetch before conditions apply", async () => {
    const { app, driver } = await newApp();
    if (!driver.beginFlow) throw new Error("expected driver.beginFlow");
    await runEffectPromise(driver.beginFlow("offline-attaching-worker"));
    await app.openLink(`${base}/plain`);
    const requested = new Promise<void>((resolve) => {
      lateWorkerRequested = resolve;
    });
    const probe = app.evaluate<string>(`new Promise((r) => {
      const w = new Worker("/late-worker.js");
      w.onmessage = (e) => r(e.data);
    })`);
    await requested;
    await app.setOffline(true);
    releaseLateWorker?.();
    expect(await probe).toBe("false:ERR");
    await app.setOffline(false);
  });

  test("two contexts of one flow, many flows on one browser: offline stays in its context and its flow", async () => {
    const run = async (i: number) => {
      const { app, driver } = await newApp();
      const failures: string[] = [];
      for (let round = 0; round < 2; round++) {
        if (!driver.beginFlow) throw new Error("expected driver.beginFlow");
        await runEffectPromise(driver.beginFlow(`two-contexts-${i}-${round}`));
        await app.openLink(`${base}/sw`);
        await app.evaluate("__ready");
        const other = await app.newContext({ url: `${base}/sw` });
        await other.app.evaluate("__ready");
        const check = async (who: string, a: PromiseApp, want: string) => {
          const got = await a.evaluate<string>(PAGE_PROBE);
          if (got !== want) failures.push(`${i}/${round} ${who}: ${got}`);
        };
        await app.setOffline(true);
        await check("A offline", app, "false:ERR");
        await check("B while A offline", other.app, "true:ok");
        await app.setOffline(false);
        await check("A back online", app, "true:ok");
        await app.setOffline(true); // left offline: the next flow must start online
        await other.close();
      }
      if (!driver.beginFlow) throw new Error("expected driver.beginFlow");
      await runEffectPromise(driver.beginFlow(`two-contexts-${i}-final`));
      await app.openLink(`${base}/sw`);
      await app.evaluate("__ready");
      const after = await app.evaluate<string>(PAGE_PROBE);
      if (after !== "true:ok") failures.push(`${i} next flow: ${after}`);
      return failures;
    };
    const failures = (await Promise.all(Array.from({ length: 8 }, (_, i) => run(i)))).flat();
    expect(failures).toEqual([]);
  });

  // The CLI's default (no `contextIsolation`, no `freshContextPerFlow`) keeps the flow's context
  // and its page; its beginFlow reset no emulation at all, so a flow that ended offline (or failed
  // while offline) failed the next flow on that worker with net::ERR_INTERNET_DISCONNECTED.
  test("default reused context: the next flow starts online, with the run's emulation", async () => {
    const { app, driver } = await newApp("default");
    if (!driver.beginFlow) throw new Error("expected driver.beginFlow");
    await runEffectPromise(driver.beginFlow("leaves-offline"));
    await app.openLink(`${base}/plain`);
    await app.setOffline(true);
    await runEffectPromise(driver.beginFlow("expects-online"));
    await app.openLink(`${base}/plain`);
    expect(await app.evaluate<string>(PLAIN_PROBE)).toBe("true:ok");
    const tz = await app.evaluate<string>("Intl.DateTimeFormat().resolvedOptions().timeZone");
    await app.setEmulation({ timezoneId: tz === "Asia/Tokyo" ? "Europe/Oslo" : "Asia/Tokyo" });
    await runEffectPromise(driver.beginFlow("expects-run-timezone"));
    await app.openLink(`${base}/plain`);
    expect(await app.evaluate<string>("Intl.DateTimeFormat().resolvedOptions().timeZone")).toBe(tz);
  });
});
