import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTestCommandWithResult } from "../cli/test-command.js";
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

// uts-one (issue 1.36): the browser's CDP connection dropped mid-flow and the run hung ~19 min,
// each step and artifact capture waiting out its own timeout. A lost connection must fail the
// in-flight command and the flow at once, with a message that says so.

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let driver: RawDriverService;
let app: PromiseApp;
let spanaExpect: PromiseExpectFn;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>lost</title><button>Alive</button>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP AddressInfo");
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
  if (browser) await browser.close().catch(() => {});
  server?.close();
}, 20_000);

describe("0.29: a lost browser connection fails the step at once", () => {
  test("a wait in flight and the next steps fail naming the lost connection, not a timeout", async () => {
    await app.openLink(base);
    await spanaExpect(byRole("button", "Alive")).toBeVisible();

    // A 20 s wait (longer than this test may run) is in flight when the browser dies.
    const inFlight = rejectionOf(
      spanaExpect(byRole("button", "Never")).toBeVisible({ timeout: 20_000 }),
    );
    if (browser.pid === undefined) throw new Error("expected browser.pid");
    process.kill(browser.pid, "SIGKILL");
    const waitError = await inFlight;
    // Before: "Element not found within 20000ms … CDP WebSocket error: … Failed to connect".
    expect(waitError).toContain("Browser connection lost");
    expect(waitError).not.toContain("within 20000ms");

    // Every later step and artifact capture fails at once with the same reason.
    expect(await rejectionOf(app.tap(byRole("button", "Alive")))).toContain(
      "Browser connection lost",
    );
    expect(await rejectionOf(runEffectPromise(driver.takeScreenshot))).toContain(
      "Browser connection lost",
    );
    expect(await rejectionOf(runEffectPromise(driver.dumpHierarchy))).toContain(
      "Browser connection lost",
    );
  });
});

describe("0.29: the run goes on after a lost browser", () => {
  test("the flow that lost the browser fails with the reason; the next flow runs on a new browser", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-conn-lost-"));
    try {
      writeFileSync(
        join(dir, "spana.config.ts"),
        `export default {
  platforms: ["web"],
  apps: { web: { url: ${JSON.stringify(base)} } },
  execution: { web: { engine: "cdp", headless: true, warmBrowser: false } },
  artifacts: { captureOnFailure: false },
};\n`,
      );
      writeFileSync(
        join(dir, "lost.flow.ts"),
        `import { flow, byRole } from ${JSON.stringify(join(import.meta.dir, "../index.ts"))};
export default [
  flow("before", async ({ app, expect }) => {
    await expect(byRole("button", "Alive")).toBeVisible();
  }),
  flow("browser goes away", async ({ app, expect }) => {
    await expect(byRole("button", "Alive")).toBeVisible();
    // Closing the browser drops its CDP WebSocket mid-flow (as an OOM kill or crash does).
    void app.cdp().send("Browser.close").catch(() => {});
    await expect(byRole("button", "Never")).toBeVisible({ timeout: 20_000 });
  }),
  flow("after", async ({ app, expect }) => {
    await expect(byRole("button", "Alive")).toBeVisible();
  }),
];\n`,
      );
      const summary = await runTestCommandWithResult({
        platforms: ["web"],
        configPath: join(dir, "spana.config.ts"),
        flowPath: join(dir, "lost.flow.ts"),
        reporter: "json",
        cwd: dir,
        workers: 1,
      });
      const byName = new Map(summary.results.map((r) => [r.name, r]));
      expect(summary.total).toBe(3);
      expect(byName.get("before")?.status).toBe("passed");
      expect(byName.get("browser goes away")?.status).toBe("failed");
      expect(byName.get("browser goes away")?.error?.message).toContain("Browser connection lost");
      expect(byName.get("browser goes away")?.error?.category).toBe("device-disconnected");
      expect(byName.get("after")?.status).toBe("passed");
      expect(summary.success).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
