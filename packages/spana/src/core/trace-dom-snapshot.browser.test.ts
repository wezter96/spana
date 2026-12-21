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

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Snap</title>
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
  console.log('clicked go');
});
</script></body></html>`;

const RICH_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>Rich Snap</title></head>
<body style="margin:0;width:2400px">
<p data-testid="literal">Use onclick=foo and javascript:bar safely</p>
<shadow-card data-testid="card"></shadow-card>
<canvas data-testid="paint" width="40" height="20" style="border:1px solid #000"></canvas>
<iframe data-testid="child" src="/iframe" style="width:200px;height:60px"></iframe>
<div data-testid="scroller" style="width:200px;height:60px;overflow:auto">
  <div style="height:400px;padding-top:150px">Scrolled content</div>
</div>
<button data-testid="trigger">Trigger</button>
<p data-testid="result"></p>
<script>
class ShadowCard extends HTMLElement {
  constructor() {
    super();
    const sr = this.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('.badge { color: rgb(0, 100, 200); font-weight: bold; }');
    sr.adoptedStyleSheets = [sheet];
    const span = document.createElement('span');
    span.className = 'badge';
    span.textContent = 'Shadow Hello';
    sr.appendChild(span);
  }
}
customElements.define('shadow-card', ShadowCard);

const canvas = document.querySelector('[data-testid=paint]');
const ctx = canvas.getContext('2d');
ctx.fillStyle = 'rgb(255, 0, 0)';
ctx.fillRect(0, 0, 40, 20);

const scroller = document.querySelector('[data-testid=scroller]');
scroller.scrollTop = 120;
window.scrollTo(200, 0);

document.querySelector('[data-testid=trigger]').addEventListener('click', () => {
  scroller.scrollTop = 120;
  window.scrollTo(200, 0);
  document.querySelector('[data-testid=result]').textContent = 'Ready';
});
</script></body></html>`;

const IFRAME_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Inner</title>
<script>window.innerScriptRan = true;</script></head>
<body><p id="inner-text">Inside same-origin iframe</p></body></html>`;

describe("trace.json DOM time-travel snapshots", () => {
  let server: http.Server;
  let base = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  const outputDir = mkdtempSync(join(tmpdir(), "spana-dom-snap-"));

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url === "/rich") {
        res.end(RICH_PAGE);
      } else if (req.url === "/iframe") {
        res.end(IFRAME_PAGE);
      } else {
        res.end(PAGE);
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
    base = `http://127.0.0.1:${addr.port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        recordHar: true,
      }),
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
      bunExpect(entry.html ?? "").not.toMatch(/<script|&lt;meta/i);
      bunExpect(entry.html ?? "").not.toMatch(/\sonclick=/i);
      bunExpect(entry.html ?? "").not.toContain("javascript:");
      bunExpect(entry.viewport.width).toBeGreaterThan(0);
    }

    // Console and network rows carry the same wall clock as the step windows.
    const tapWindow = tap.wallTimeMs ?? { start: Infinity, end: -Infinity };
    const log = trace.consoleLogs.find((l) => l.text === "clicked go");
    bunExpect(log?.timestampMs).toBeGreaterThanOrEqual(tapWindow.start);
    bunExpect(log?.timestampMs).toBeLessThanOrEqual(tapWindow.end + 500);
    const open = trace.steps.find((s) => s.command === "openLink")?.wallTimeMs;
    const doc = trace.network.find((r) => r.url.endsWith("/form"));
    bunExpect(doc?.startedAtMs).toBeGreaterThanOrEqual((open?.start ?? Infinity) - 100);
    bunExpect(doc?.startedAtMs).toBeLessThanOrEqual((open?.end ?? -Infinity) + 100);

    // What the viewer draws: the Before snapshot of the tap, rendered at the same viewport,
    // puts the button exactly where the recorded target rect says.
    const beforeTap = snapshots.get(tap.beforeSnapshotId ?? "")?.html;
    if (!beforeTap || !driver) throw new Error("expected the tap's Before snapshot");
    await runEffectPromise(driver.openLink("about:blank"));
    const drawn = await runEffectPromise(
      driver.evaluate<{ x: number; y: number; width: number; height: number }>(`(() => {
        document.open(); document.write(${JSON.stringify(beforeTap)}); document.close();
        const r = document.querySelector('[data-testid=go]').getBoundingClientRect();
        return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
      })()`),
    );
    for (const key of ["x", "y", "width", "height"] as const) {
      bunExpect(Math.abs(drawn[key] - (tap.targetRect?.[key] ?? Infinity))).toBeLessThanOrEqual(1);
    }

    // The standalone viewer page does not embed the snapshots a second time.
    const viewer = res.attachments?.find((a) => a.name === "trace-viewer")?.path;
    bunExpect(readFileSync(viewer ?? "", "utf8")).not.toContain("data-spana-inlined");
  });

  test("captures Shadow DOM, canvas, same-origin iframe, inner scroll, horizontal scroll and literal handler text", async () => {
    const f = flow("rich dom snap", { autoLaunch: false }, async ({ app, expect }) => {
      await app.openLink(`${base}/rich`);
      await app.evaluate(`new Promise((r) => {
        const frame = document.querySelector('[data-testid=child]');
        if (frame.contentDocument?.getElementById('inner-text')) return r(true);
        frame.addEventListener('load', () => r(true), { once: true });
      })`);
      await app.tap({ testID: "trigger" });
      await expect({ testID: "result" }).toHaveText("Ready");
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
    const tap = trace.steps.findLast((s) => s.command === "tap");
    const afterEntry = snapshots.get(tap?.afterSnapshotId ?? "");
    const html = afterEntry?.html ?? "";
    if (!afterEntry || !html) throw new Error("expected rich After snapshot HTML");

    // Zero script tags survive anywhere.
    bunExpect(html).not.toMatch(/<script/i);
    bunExpect(html).not.toMatch(/innerScriptRan/i);

    // Declarative Shadow DOM with adoptedStyleSheets.
    bunExpect(html).toContain('<template shadowrootmode="open">');
    bunExpect(html).toContain("Shadow Hello");
    bunExpect(html).toContain("data-spana-inlined");
    bunExpect(html).toContain("rgb(0, 100, 200)");

    // Rasterized <canvas> preserved as an <img> with dimensions and styles.
    bunExpect(html).toContain('data-spana-canvas="1"');
    bunExpect(html).toContain('src="data:image/png;base64,');
    bunExpect(html).toMatch(/width="40"[^>]*height="20"|height="20"[^>]*width="40"/);

    // Same-origin <iframe> interior serialized into srcdoc with src removed.
    bunExpect(html).toContain('data-spana-iframe="1"');
    bunExpect(html).toContain('srcdoc="');
    bunExpect(html).toContain("Inside same-origin iframe");
    bunExpect(html).not.toContain('src="/iframe"');
    bunExpect(html).not.toContain("data-spana-srcdoc=");

    // Inner-container scroll captured with pure-CSS offset.
    bunExpect(html).toContain('data-spana-scroll-top="120"');
    bunExpect(html).toContain('data-spana-scroll-inner="1"');
    bunExpect(html).toContain("transform:translate(");
    bunExpect(html).toContain("overflow:hidden");

    // Horizontal page scroll captured on entry.scroll.x.
    bunExpect(afterEntry.scroll.x).toBeGreaterThan(0);

    // Literal text mentioning onclick= and javascript: survives unmangled.
    bunExpect(html).toContain("Use onclick=foo and javascript:bar safely");

    // Verify zero-JS rendering in live Chromium via sandbox="allow-same-origin" (no allow-scripts).
    await runEffectPromise(driver.openLink("about:blank"));
    const verified = await runEffectPromise(
      driver.evaluate<{
        shadowText: string | null;
        shadowColor: string | null;
        canvasLoaded: boolean;
        canvasWidth: number;
        iframeText: string | null;
        literalText: string | null;
      }>(`new Promise((resolve) => {
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-same-origin');
        frame.srcdoc = ${JSON.stringify(html)};
        frame.addEventListener('load', () => {
          const d = frame.contentDocument;
          const card = d.querySelector('[data-testid=card]');
          const badge = card?.shadowRoot?.querySelector('.badge');
          const canvasImg = d.querySelector('[data-spana-canvas="1"]');
          const innerFrame = d.querySelector('[data-spana-iframe="1"]');
          const check = () => resolve({
            shadowText: badge?.textContent ?? null,
            shadowColor: badge ? frame.contentWindow.getComputedStyle(badge).color : null,
            canvasLoaded: Boolean(canvasImg?.complete && canvasImg?.naturalWidth === 40),
            canvasWidth: canvasImg?.naturalWidth ?? 0,
            iframeText: innerFrame?.contentDocument?.getElementById('inner-text')?.textContent ?? null,
            literalText: d.querySelector('[data-testid=literal]')?.textContent ?? null,
          });
          if (innerFrame?.contentDocument?.getElementById('inner-text') && canvasImg?.complete) {
            check();
          } else {
            setTimeout(check, 200);
          }
        }, { once: true });
        document.body.appendChild(frame);
      })`),
    );
    bunExpect(verified.shadowText).toBe("Shadow Hello");
    bunExpect(verified.shadowColor).toBe("rgb(0, 100, 200)");
    bunExpect(verified.canvasLoaded).toBe(true);
    bunExpect(verified.canvasWidth).toBe(40);
    bunExpect(verified.iframeText).toBe("Inside same-origin iframe");
    bunExpect(verified.literalText).toBe("Use onclick=foo and javascript:bar safely");
  });
});
