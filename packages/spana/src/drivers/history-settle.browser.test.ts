import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { createPromiseApp } from "../api/app.js";
import type { Element } from "../schemas/element.js";

// back()/forward() settle: they wait while the page keeps changing its DOM, and return quickly
// once it is quiet (the quiet window is 20 ms; it was a fixed 80 ms minimum before).
let server: Server;
let baseUrl: string;
let browser: DirectCdpBrowserHandle;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    res.writeHead(200, { "content-type": "text/html" });
    if (path === "/busy") {
      // Re-renders every 10 ms for 150 ms after load, like hydration, then marks itself done.
      res.end(`<!doctype html><body><div id="box">0</div><script>
        window.__busyDone = false; const t0 = performance.now();
        const tick = () => { document.getElementById("box").textContent = String(performance.now());
          if (performance.now() - t0 < 150) setTimeout(tick, 10); else window.__busyDone = true; };
        tick();
      </script></body>`);
    } else {
      res.end(`<!doctype html><body><h1>${path}</h1></body>`);
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true });
});

afterAll(async () => {
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

describe("history settle", () => {
  test("back() waits through a re-rendering page and is fast on a quiet one", async () => {
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
    const app = createPromiseApp(
      driver,
      baseUrl,
      {
        parse: (raw: string): Element => {
          const el: Element = JSON.parse(raw);
          return el;
        },
        platform: "web" as const,
        defaults: { timeout: 4000, platform: "web" as const },
      },
      undefined,
      { platform: "web" },
    );
    try {
      // Busy page: back() returns only after the 150 ms of DOM changes are over.
      await app.openLink(`${baseUrl}/busy`);
      await app.openLink(`${baseUrl}/next`);
      await app.back();
      expect(await app.evaluate<boolean>("window.__busyDone")).toBe(true);
      await app.forward();
      expect(await app.url()).toBe(`${baseUrl}/next`);

      // Quiet page: the fastest of 3 back() calls is well under the old 80 ms floor.
      const times: number[] = [];
      for (let i = 0; i < 3; i++) {
        await app.openLink(`${baseUrl}/a`);
        await app.openLink(`${baseUrl}/b`);
        const t = performance.now();
        await app.back();
        times.push(performance.now() - t);
        expect(await app.url()).toBe(`${baseUrl}/a`);
      }
      expect(Math.min(...times)).toBeLessThan(70);
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });
});
