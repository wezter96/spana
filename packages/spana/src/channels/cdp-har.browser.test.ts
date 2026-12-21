import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeFlow, type EngineConfig } from "../core/engine.js";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "../drivers/cdp-browser.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import type { BrowserHAR, RawDriverService } from "../drivers/raw-driver.js";
import { flow, makeLightweightCdpDriver } from "../index.js";

// 1×1 transparent PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const PAGE = `<!doctype html><title>har</title><body><p id="out">waiting</p>
<img id="px" src="/pixel.png?v=1">
<script>
  const img = new Promise((r) => (px.complete ? r() : (px.onload = r)));
  const api = fetch("/api/items", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "ada" }),
  }).then((r) => r.json());
  Promise.all([img, api]).then(([, json]) => (out.textContent = "done " + json.id));
</script></body>`;

describe("artifacts.har on Direct CDP (no Playwright)", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  const outputDir = mkdtempSync(join(tmpdir(), "spana-cdp-har-"));

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/api/items") {
          return Response.json({ id: 7, sent: JSON.parse(await req.text()) }, { status: 201 });
        }
        if (pathname === "/pixel.png") {
          return new Response(PNG, { headers: { "content-type": "image/png" } });
        }
        return new Response(PAGE, {
          headers: { "content-type": "text/html", "set-cookie": "sid=abc; Path=/; HttpOnly" },
        });
      },
    });
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        recordHar: { redactHeaders: ["set-cookie"] },
      }),
    );
  });

  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await server?.stop(true);
    rmSync(outputDir, { recursive: true, force: true });
  });

  test("writes a HAR 1.2 file with every request, timings and embedded bodies", async () => {
    if (!driver || !server) throw new Error("expected driver and server");
    const base = server.url.origin;
    const f = flow("har", { autoLaunch: false }, async ({ app, expect }) => {
      await app.openLink(`${base}/page`);
      await expect({ css: "#out" }).toHaveText("done 7");
    });
    const config: EngineConfig = {
      appId: base,
      platform: "web",
      coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
      artifactConfig: { outputDir, har: true, captureOnSuccess: true, screenshot: false },
    };
    const res = await executeFlow(f, driver, config);
    bunExpect(res.error?.message).toBeUndefined();
    bunExpect(res.status).toBe("passed");

    const harPath = res.attachments?.find((a) => a.name === "passed-network-har")?.path;
    if (!harPath) throw new Error("expected a network.har attachment");
    bunExpect(harPath.endsWith("network.har")).toBe(true);
    const har: BrowserHAR = JSON.parse(readFileSync(harPath, "utf8"));
    bunExpect(har.log.version).toBe("1.2");
    bunExpect(har.log.creator.name).toBe("spana");
    bunExpect(har.log.pages.length).toBeGreaterThan(0);

    const byPath = (path: string) => {
      const entry = har.log.entries.find((e) => new URL(e.request.url).pathname === path);
      if (!entry) throw new Error(`expected a HAR entry for ${path}`);
      return entry;
    };
    const doc = byPath("/page");
    const api = byPath("/api/items");
    const png = byPath("/pixel.png");

    bunExpect([doc, api, png].map((e) => e.response.status)).toEqual([200, 201, 200]);
    for (const e of [doc, api, png]) {
      bunExpect(Number.isNaN(Date.parse(e.startedDateTime))).toBe(false);
      bunExpect(e.time).toBeGreaterThanOrEqual(0);
      bunExpect(e.timings.wait).toBeGreaterThanOrEqual(0);
      bunExpect(e.timings.send).toBeGreaterThanOrEqual(0);
      bunExpect(e.timings.receive).toBeGreaterThanOrEqual(0);
      bunExpect(har.log.pages.map((p) => p.id)).toContain(e.pageref);
    }

    bunExpect(doc.response.content.text).toContain("<title>har</title>");
    bunExpect(doc.response.cookies).toEqual([
      { name: "sid", value: "[REDACTED]", path: "/", httpOnly: true },
    ]);
    bunExpect(api.request.method).toBe("POST");
    bunExpect(api.request.postData).toEqual({
      mimeType: "application/json",
      text: '{"name":"ada"}',
    });
    bunExpect(JSON.parse(api.response.content.text ?? "")).toEqual({
      id: 7,
      sent: { name: "ada" },
    });
    bunExpect(png.request.queryString).toEqual([{ name: "v", value: "1" }]);
    bunExpect(png.response.content.encoding).toBe("base64");
    bunExpect(Buffer.from(png.response.content.text ?? "", "base64")).toEqual(PNG);
  });
});
