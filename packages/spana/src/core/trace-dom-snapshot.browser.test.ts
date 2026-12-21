import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flow, makeLightweightCdpDriver, type RawDriverService } from "../index.js";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "../drivers/cdp-browser.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import { parseDomSnapshots } from "./dom-snapshot.js";
import { executeFlow, type EngineConfig } from "./engine.js";
import type { RichFlowTrace } from "./trace-viewer.js";

const PAGE = `<!doctype html><html><head><title>Snap</title>
<style>.done { color: rgb(0, 128, 0); }</style>
<script>window.loaded = true;</script></head>
<body>
<input data-testid="name" />
<input data-testid="pw" type="password" />
<input data-testid="agree" type="checkbox" />
<button data-testid="go" onclick="window.clicked = true" style="margin-top: 20px">Go</button>
<a data-testid="bad" href="javascript:alert(1)">bad</a>
<p data-testid="out"></p>
<script>
document.querySelector('[data-testid=go]').addEventListener('click', () => {
  const out = document.querySelector('[data-testid=out]');
  out.textContent = 'Hello ' + document.querySelector('[data-testid=name]').value;
  out.className = 'done';
});
</script></body></html>`;

describe("trace.json DOM time-travel snapshots", () => {
  let server: http.Server;
  let base = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  const outputDir = mkdtempSync(join(tmpdir(), "spana-dom-snap-"));

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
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
    rmSync(outputDir, { recursive: true, force: true });
  });

  test("records deduplicated Before/After snapshots with live form state and targets", async () => {
    const f = flow("dom snap", { autoLaunch: false }, async ({ app, expect }) => {
      await app.openLink(`${base}/form`);
      await app.fill({ testID: "name" }, "Ada");
      await app.fill({ testID: "pw" }, "hunter2");
      await app.tap({ testID: "agree" });
      await app.tap({ testID: "go" });
      await expect({ testID: "out" }).toHaveText("Hello Ada");
    });
    const config: EngineConfig = {
      appId: base,
      platform: "web",
      coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
      artifactConfig: { outputDir, trace: true, captureOnFailure: false },
    };
    if (!driver) throw new Error("expected driver");
    const res = await executeFlow(f, driver, config);
    bunExpect(res.error?.message).toBeUndefined();
    bunExpect(res.status).toBe("passed");

    const tracePath = res.attachments?.find((a) => a.name === "trace-json")?.path;
    if (!tracePath) throw new Error("expected a trace.json attachment");
    const trace: RichFlowTrace = JSON.parse(readFileSync(tracePath, "utf8"));
    const snapshots = parseDomSnapshots(trace.domSnapshots);
    bunExpect(snapshots.size).toBeGreaterThan(0);

    const fill = trace.steps.find((s) => s.command === "fill");
    const tap = trace.steps.findLast((s) => s.command === "tap");
    if (!fill || !tap) throw new Error("expected fill and tap steps");
    for (const step of [fill, tap]) {
      bunExpect(step.beforeSnapshotId).toBeString();
      bunExpect(step.afterSnapshotId).toBeString();
      bunExpect(step.targetRect?.width).toBeGreaterThan(0);
      bunExpect(step.wallTimeMs?.end).toBeGreaterThanOrEqual(step.wallTimeMs?.start ?? Infinity);
    }

    // Each step's Before is the previous action's After: stored once, not twice.
    const refs = trace.steps.flatMap((s) => [s.beforeSnapshotId, s.afterSnapshotId]);
    const ids = refs.filter((id): id is string => typeof id === "string");
    bunExpect(snapshots.size).toBeLessThan(ids.length);
    bunExpect(new Set(ids).size).toBe(snapshots.size);

    const afterFill = snapshots.get(fill.afterSnapshotId ?? "")?.html ?? "";
    bunExpect(afterFill).toMatch(
      /data-testid="name"[^>]*value="Ada"|value="Ada"[^>]*data-testid="name"/,
    );
    bunExpect(afterFill).toContain("<base href=");

    const afterTap = snapshots.get(tap.afterSnapshotId ?? "")?.html ?? "";
    bunExpect(afterTap).toContain("Hello Ada");
    bunExpect(afterTap).toContain("data-spana-inlined");
    bunExpect(afterTap).toMatch(/data-testid="agree"[^>]*checked|checked[^>]*data-testid="agree"/);
    bunExpect(afterTap).not.toContain("hunter2");

    for (const entry of snapshots.values()) {
      bunExpect(entry.html ?? "").not.toMatch(/<script/i);
      bunExpect(entry.html ?? "").not.toMatch(/\sonclick=/i);
      bunExpect(entry.html ?? "").not.toContain("javascript:");
      bunExpect(entry.viewport.width).toBeGreaterThan(0);
    }

    // The standalone viewer page does not embed the snapshots a second time.
    const viewer = res.attachments?.find((a) => a.name === "trace-viewer")?.path;
    bunExpect(readFileSync(viewer ?? "", "utf8")).not.toContain("data-spana-inlined");
  });
});
