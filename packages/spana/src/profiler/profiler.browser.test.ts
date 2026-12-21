import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "../drivers/cdp-browser.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { Element } from "../schemas/element.js";
import { rejectionOf } from "../testing/rejection-of.js";

let server: Server;
let baseUrl = "";
let browser: DirectCdpBrowserHandle;

const PAGE = `<!doctype html><body>
<button data-testid="add" onclick="const list = document.getElementById('list'); for (let i = 0; i < 200; i++) { const li = document.createElement('li'); li.textContent = 'row ' + i; list.append(li); } document.getElementById('count').textContent = list.children.length">Add rows</button>
<span data-testid="count" id="count">0</span><ul id="list"></ul>
<button data-testid="load" onclick="const s = document.getElementById('status'); s.textContent = 'loading'; fetch('/slow').then(() => { s.textContent = 'done'; })">Load</button>
<span id="status">idle</span>
</body>`;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/slow") {
      setTimeout(() => res.end("ok"), 200);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE);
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

describe("app.profiler on Direct CDP Chromium", () => {
  test("profiles a flow and checks budgets", async () => {
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
    const config = {
      parse: (raw: string): Element => {
        const el: Element = JSON.parse(raw);
        return el;
      },
      platform: "web" as const,
      defaults: { timeout: 4000, platform: "web" as const },
    };
    const app = createPromiseApp(driver, baseUrl, config, undefined, { platform: "web" });
    const check = createPromiseExpect(driver, config);
    try {
      await app.openLink(baseUrl);
      await app.profiler.start();
      await app.tap({ testID: "add" });
      await check({ testID: "count" }).toHaveText("200");
      // A 60 ms busy loop in a page task (CDP's own evaluate is not a page task): one long task.
      // Two frames later the sampler has recorded the long frame gap.
      await app.evaluate(`setTimeout(() => {
        const t = performance.now();
        while (performance.now() - t < 60) {}
        requestAnimationFrame(() => requestAnimationFrame(() => { window.__busyDone = true; }));
      }, 0)`);
      await app.waitForFunction("window.__busyDone === true");
      const report = await app.profiler.stop();

      expect(report.source).toBe("cdp");
      expect(report.memory?.jsHeapMb ?? 0).toBeGreaterThan(0);
      expect(report.frames?.total ?? 0).toBeGreaterThan(0);
      expect(report.frames?.janky ?? 0).toBeGreaterThanOrEqual(1);
      expect(report.cpu?.longTasks ?? 0).toBeGreaterThanOrEqual(1);
      expect(report.cpu?.maxLongTaskMs ?? 0).toBeGreaterThanOrEqual(50);
      expect(report.cpu?.totalCpuMs ?? 0).toBeGreaterThan(0);

      await check.profile(report).toMeetBudget({ maxJsHeapMb: 512, maxLongTaskMs: 5000 });
      const error = await rejectionOf(
        check.profile(report).toMeetBudget({ maxLongTasks: 0, maxRssMb: 1 }),
      );
      expect(error).toContain("is above maxLongTasks 0");
      expect(error).toContain("rssMb was not measured by cdp");

      // Gray-box sync on the page: waits out the 200 ms request.
      await app.profiler.waitForIdle({ stableMs: 20 });
      await app.tap({ testID: "load" });
      await app.profiler.waitForIdle({ stableMs: 20, timeoutMs: 3000 });
      expect(await app.evaluate<string>("document.getElementById('status').textContent")).toBe(
        "done",
      );
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });
});
