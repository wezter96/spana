import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byCss, flow, makeLightweightCdpDriver, type RawDriverService } from "../index.js";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "./cdp-browser.js";
import { makePlaywrightDriver } from "./playwright.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { executeFlow, type EngineConfig } from "../core/engine.js";

// A page of 20,000 rows (40,000 elements): big enough that a slow failure capture shows.
const HEAVY = `<!doctype html><html><body><h1>Heavy</h1><div id="rows"></div><script>
  const f = document.createDocumentFragment();
  for (let i = 0; i < 20000; i++) {
    const d = document.createElement("div");
    d.innerHTML = "<span>row " + i + "</span>";
    f.appendChild(d);
  }
  document.getElementById("rows").appendChild(f);
</script></body></html>`;

describe("0.22.1 feedback: screenshot diffs and failure capture", () => {
  let server: http.Server;
  let base = "";
  let dir = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let cdp: RawDriverService | undefined;
  let pw: RawDriverService | undefined;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/heavy" ? HEAVY : "<!doctype html><body><h1>Hi</h1></body>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
    base = `http://127.0.0.1:${addr.port}`;
    dir = mkdtempSync(join(tmpdir(), "spana-v0221-"));
    browser = await launchDirectCdpBrowser({ headless: true });
    cdp = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
    pw = await runEffectPromise(makePlaywrightDriver({ headless: true, baseUrl: base }));
    // Playwright 1.59's headless shell fails its very first capture on some hosts (seen on
    // Ubuntu 26.04); one throwaway shot keeps that out of the assertions below.
    await runEffectPromise(pw.openLink(base));
    await runEffectPromise(pw.takeScreenshot).catch(() => {});
  });
  afterAll(async () => {
    for (const d of [cdp, pw]) if (d) await runEffectPromise(d.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const engineConfig = (outputDir: string, captureOnFailure: boolean): EngineConfig => ({
    appId: base,
    platform: "web",
    coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
    artifactConfig: { outputDir, captureOnFailure },
    visualRegression: { baselinesDir: join(dir, "baselines") },
  });

  test("a missing baseline writes its actual under artifacts.outputDir (cdp + playwright)", async () => {
    if (!pw || !cdp) throw new Error("expected pw and cdp drivers");
    for (const [name, driver] of [
      ["pw", pw],
      ["cdp", cdp],
    ] as const) {
      const outputDir = join(dir, `out-${name}`);
      const f = flow(`missing ${name}`, { autoLaunch: false }, async ({ app, expect }) => {
        await app.openLink(base);
        await expect(byCss("body")).toMatchScreenshot("x");
      });
      const res = await executeFlow(f, driver, engineConfig(outputDir, false));
      bunExpect(res.status).toBe("failed");
      bunExpect(res.error?.message).toContain(join(outputDir, `missing-${name}-web-x-actual.png`));
      bunExpect(readdirSync(outputDir)).toContain(`missing-${name}-web-x-actual.png`);
      bunExpect(existsSync(join("spana-output", `missing-${name}-web-x-actual.png`))).toBe(false);
    }
  });

  test("a failure on a 40,000-element page fails fast on the Playwright engine", async () => {
    const f = flow("missing heavy", { autoLaunch: false }, async ({ app, expect }) => {
      await app.openLink(`${base}/heavy`);
      await expect(byCss("h1")).toMatchScreenshot("heavy");
    });
    const pwDriver = pw;
    if (!pwDriver) throw new Error("expected pw driver");
    // Warm-up: the first run pays page and compositor start-up.
    await executeFlow(f, pwDriver, engineConfig(join(dir, "out-heavy"), false));
    const timed = async (captureOnFailure: boolean) => {
      const started = performance.now();
      const res = await executeFlow(
        f,
        pwDriver,
        engineConfig(join(dir, "out-heavy"), captureOnFailure),
      );
      return { res, ms: performance.now() - started };
    };
    // The fastest of three: other test files run at the same time and can stall one sample.
    let added = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3 && added >= 1200; attempt++) {
      const plain = await timed(false);
      const captured = await timed(true);
      added = captured.ms - plain.ms;
      bunExpect(captured.res.error?.message).toContain('baseline for "heavy" does not exist');
      bunExpect(captured.res.attachments?.some((a) => a.name === "failed-hierarchy")).toBe(true);
    }
    // The failure capture (screenshot, hierarchy, DOM) added ~2 s here when Playwright
    // serialized the hierarchy as an object; stringified in the page it adds ~0.3 s.
    bunExpect(added).toBeLessThan(1200);
  });
});
