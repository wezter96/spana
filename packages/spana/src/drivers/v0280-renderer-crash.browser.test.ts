import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { createPromiseExpect, type PromiseExpectFn } from "../api/expect.js";
import { byRole } from "../schemas/selector.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import type { RawDriverService } from "./raw-driver.js";

// collie on chrome-headless-shell 156 (Playwright 1.64's revision 1248): the page's renderer
// sometimes died mid-flow (Target.targetCrashed, exit code 133: a CHECK on its compositor
// thread). Chrome answers no command on a crashed page until it navigates again, so every
// Runtime.evaluate waited out its 10 s CDP timeout and a 60 s wait took 60-237 s before the flow
// failed. Page.crash kills the renderer the same way.

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let driver: RawDriverService;
let app: PromiseApp;
let spanaExpect: PromiseExpectFn;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>crash</title><button>Alive</button>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  driver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
    }),
  );
  const config = {
    parse: parseWebHierarchy,
    platform: "web" as const,
    defaults: { timeout: 20_000, platform: "web" as const },
  };
  app = createPromiseApp(driver, base, config, undefined, { platform: "web" });
  spanaExpect = createPromiseExpect(driver, config);
}, 30_000);

afterAll(async () => {
  if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server?.close();
}, 20_000);

/** Kills the page's renderer; resolves once Chrome reported the crash. */
async function crashRenderer(): Promise<void> {
  const session = app.cdp();
  const crashed = new Promise<void>((resolve) =>
    session.on("Inspector.targetCrashed", () => resolve()),
  );
  // Page.crash never answers: the process that would answer is gone.
  void session.send("Page.crash").catch(() => {});
  await crashed;
}

describe("0.28: a crashed renderer fails the step at once", () => {
  test("a wait and an evaluate on the crashed page fail in well under their timeouts", async () => {
    await app.openLink(base);
    await spanaExpect(byRole("button", "Alive")).toBeVisible();
    await crashRenderer();

    const waitError = await rejectionOf(
      spanaExpect(byRole("button", "Never")).toBeVisible({ timeout: 20_000 }),
    );
    // Before: "Element not found within 20000ms … Runtime.evaluate timed out after 10000ms" (40 s).
    expect(waitError).toContain("Page crashed");
    expect(waitError).not.toContain("timed out");

    const evalError = await rejectionOf(app.evaluate<string>("document.title"));
    expect(evalError).toContain("Page crashed");
  });

  test("navigating reloads the crashed page and the next steps work", async () => {
    await app.openLink(base);
    await spanaExpect(byRole("button", "Alive")).toBeVisible();
    await crashRenderer();
    await app.openLink(`${base}/again`);
    await spanaExpect(byRole("button", "Alive")).toBeVisible();
    expect(await app.evaluate<string>("location.pathname")).toBe("/again");
  });
});
