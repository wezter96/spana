import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import http from "node:http";
import { flow, makeLightweightCdpDriver, type RawDriverService } from "../index.js";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "../drivers/cdp-browser.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import { executeFlow, type EngineConfig } from "./engine.js";

// 0.26.0: the per-flow call timing wraps `expect` in a Proxy, and `expect.not` was a read-only,
// non-configurable property, so every `expect.not.toHaveURL(...)` in a flow threw "'get' on
// proxy: property 'not' is a read-only and non-configurable data property" (collie).

describe("0.27.0: expect.not inside a timed flow", () => {
  let server: http.Server;
  let base = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Home</title><h1>Home</h1>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
    base = `http://127.0.0.1:${addr.port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
  });

  test("expect.not.toHaveURL / toHaveTitle work and are counted", async () => {
    const f = flow("expect not", { autoLaunch: false }, async ({ app, expect }) => {
      await app.openLink(`${base}/home`);
      await expect.not.toHaveURL(/\/pair(?:[?#]|$)/, { timeout: 2_000 });
      await expect.not.toHaveTitle("Elsewhere", { timeout: 2_000 });
    });
    const config: EngineConfig = {
      appId: base,
      platform: "web",
      coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
    };
    if (!driver) throw new Error("expected driver");
    const res = await executeFlow(f, driver, config);
    bunExpect(res.error?.message).toBeUndefined();
    bunExpect(res.status).toBe("passed");
    bunExpect(res.timings?.calls["expect.not.toHaveURL"]?.count).toBe(1);
    bunExpect(res.timings?.calls["expect.not.toHaveTitle"]?.count).toBe(1);
  });
});
