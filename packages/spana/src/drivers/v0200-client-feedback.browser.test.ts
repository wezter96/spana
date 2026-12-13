import { Predicate } from "effect";
import { ifTruthy } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  byCss,
  byRole,
  createPromiseApp,
  createPromiseExpect,
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
  type RawDriverService,
} from "../index.js";
import { buildWebRuntime } from "../runtime/local.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import { parseWebHierarchy } from "./playwright-parser.js";

const RANDOM_BOXES = `<script>
  for (const el of document.querySelectorAll(".t")) {
    el.style.background = "rgb(" + [0, 0, 0].map(() => Math.floor(Math.random() * 256)).join(",") + ")";
    el.textContent = String(Math.random()).slice(2, 8);
  }
</script>`;

const PAGES = new Map<string, string>(
  Object.entries({
    "/shot": `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; font: 16px sans-serif; background: #fff; }
    .t { display: inline-block; width: 80px; height: 30px; margin: 8px; color: #fff; }
  </style></head><body>
    <h1 style="margin:8px">Static heading</h1>
    <span class="t"></span><span class="t"></span><span class="t"></span>
    ${RANDOM_BOXES}
  </body></html>`,

    // Taller than the viewport; one random box sits below the fold.
    "/tall": `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; background: #9cf; }
    .t { position: absolute; left: 20px; top: 1500px; width: 200px; height: 100px; }
  </style></head><body><div style="height:2000px"></div><span class="t"></span>${RANDOM_BOXES}</body></html>`,

    // UI that appears after a server-sent event, well after the 250 ms quiet window.
    "/sse": `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <script>
      const es = new EventSource("/events");
      es.onmessage = () => {
        const b = document.createElement("button");
        b.textContent = "Pushed";
        document.body.appendChild(b);
      };
    </script>
  </body></html>`,

    // A fetch that ends ~1 s after load, then the app renders 500 ms later.
    "/slow-fetch": `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <script>
      fetch("/slow").then((r) => r.text()).then(() => setTimeout(() => {
        const b = document.createElement("button");
        b.textContent = "Loaded";
        document.body.appendChild(b);
      }, 500));
    </script>
  </body></html>`,

    "/plain": `<!doctype html><html><head><meta charset="utf-8"></head><body><p>Plain</p></body></html>`,

    // Half of the box is below the bottom edge of a 720px viewport.
    "/viewport": `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
    <div id="half" style="position:absolute;top:670px;left:0;width:100px;height:100px;background:#c00"></div>
    <div id="whole" style="position:absolute;top:10px;left:0;width:100px;height:100px;background:#0c0"></div>
  </body></html>`,

    // A closed menu kept at opacity:0 (still in the layout and hit-testable) after the visible button.
    "/opacity": `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <button onclick="document.body.dataset.clicked='visible'">Save</button>
    <div style="opacity:0;position:absolute;top:200px;left:200px">
      <button onclick="document.body.dataset.clicked='transparent'">Save</button>
    </div>
    <div id="ghost" style="opacity:0">Ghost</div>
  </body></html>`,

    // A popover that closes on any scroll; two fixed toasts cover the centre and corners of its button.
    "/popover-scroll": `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; height: 3000px; }
    #pop { position: absolute; top: 300px; left: 100px; padding: 0; background: #eee; }
    #act { display: block; width: 300px; height: 40px; margin: 0; }
    .toast { position: fixed; top: 290px; height: 60px; background: rgba(0,0,0,.8); color: #fff; }
  </style></head><body>
    <div id="pop"><button id="act" onclick="document.body.dataset.clicked='yes'">Apply filter</button></div>
    <div class="toast" style="left:90px;width:170px">Saved</div>
    <div class="toast" style="left:340px;width:80px">Undo</div>
    <script>
      window.addEventListener("scroll", () => document.getElementById("pop")?.remove(), { once: true });
    </script>
  </body></html>`,

    "/below-fold": `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <div style="height:3000px"></div>
    <p id="far">Far below the fold</p>
    <section id="list"><span>Alpha</span> <span>Beta</span></section>
    <div style="height:3000px"></div>
    <section style="content-visibility:auto;contain-intrinsic-size:auto 400px">
      <p id="lazy">Lazily rendered text</p>
    </section>
  </body></html>`,

    // Visually hidden (sr-only) text is part of the accessible name.
    "/sr-only": `<!doctype html><html><head><meta charset="utf-8"><style>
    .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  </style></head><body>
    <button id="add">Lägg till<span class="sr-only"> Galleri</span></button>
    <a href="#x" id="more">Läs mer<span class="sr-only"> om priser</span></a>
  </body></html>`,

    // A label that wraps its radio: the click toggles the associated control.
    "/label-radio": `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <fieldset><legend>Plan</legend>
      <label for="o1"><span>Pro</span><input id="o1" name="o" type="radio"></label>
      <label for="o2"><span>Plain</span><input id="o2" name="o" type="radio"></label>
      <label><input id="c1" type="checkbox"><span>Remember me</span></label>
    </fieldset>
  </body></html>`,

    // Fixed boxes escape the overflow:clip/hidden ancestors they are nested in (wez-outreach repro).
    "/fixed-escape": `<!doctype html><html><body style="margin:0">
    <div style="overflow:clip;height:100px;width:300px;background:#eee">
      <div style="position:fixed;top:60px;left:10px;display:grid">
        <button id="in">Inside</button>
        <button id="out" style="margin-top:100px">Outside</button>
      </div>
    </div>
    <div style="overflow:hidden;height:100px;width:300px;margin-top:200px;background:#ddd">
      <button id="hid" style="position:fixed;top:400px;left:10px">FixedInHidden</button>
    </div>
    <div style="position:relative;margin-top:20px">
      <div style="overflow:hidden;height:20px;width:300px;background:#ccc">
        <div style="position:absolute;top:60px;left:0"><button id="abs">AbsoluteEscape</button></div>
      </div>
    </div>
    <script>
      window.hits = [];
      for (const b of document.querySelectorAll("button")) b.addEventListener("click", () => window.hits.push(b.id));
    </script>
  </body></html>`,

    "/navigate-away": `<!doctype html><html><head><meta charset="utf-8"><title>First</title></head><body>
    <p>First</p></body></html>`,
  }),
);

function startServer() {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolveServer) => {
    const server = http.createServer((req, res) => {
      const path = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (path === "/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": open\n\n");
        const timer = setTimeout(() => res.write("data: ready\n\n"), 900);
        req.on("close", () => clearTimeout(timer));
        return;
      }
      if (path === "/slow") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("ok");
        }, 1000);
        return;
      }
      if (path === "/slow-document") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><title>Slow</title><p>Slow document</p>");
        }, 1800);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGES.get(path) ?? "<html><body>Not found</body></html>");
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      resolveServer({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((resolveClose) => {
            server.closeAllConnections();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

/**
 * The message a promise rejects with ("" when it resolves). bun's `expect(promise).rejects` can
 * stall a promise that waits on the CDP WebSocket until the test times out, so the error is
 * captured with `.then` and asserted afterwards.
 */
async function rejectionOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "";
  } catch (e) {
    return Predicate.isError(e) ? e.message : String(e);
  }
}

interface PngDimensions {
  width: number;
  height: number;
}

/** PNG width/height from the IHDR chunk. */
function pngSize(path: string): PngDimensions {
  const buf = readFileSync(path);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe("0.20.0 client feedback — screenshots, idle detection, viewport ratio, actionability", () => {
  let server: { url: string; close: () => Promise<void> };
  let browser: DirectCdpBrowserHandle;
  let driver: RawDriverService;
  let dir: string;
  let cleanupServer: (() => Promise<void>) | undefined;
  let cleanupBrowser: (() => Promise<void>) | undefined;
  let cleanupDriver: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    server = await startServer();
    cleanupServer = () => server.close().catch(() => {});
    dir = mkdtempSync(join(tmpdir(), "spana-020-"));
    browser = await launchDirectCdpBrowser({ headless: true });
    cleanupBrowser = () => browser.close().catch(() => {});
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        baseUrl: server.url,
        viewport: { width: 1280, height: 720 },
        useBrowserContexts: true,
      }),
    );
    cleanupDriver = () => runEffectPromise(driver.killApp("")).catch(() => {});
    // A fresh Chromium's first frame (and screenshot) can take seconds on a loaded machine.
    await runEffectPromise(driver.launchApp(`${server.url}/plain`));
    await runEffectPromise(driver.takeScreenshot);
  }, 30_000);

  afterAll(async () => {
    await cleanupDriver?.();
    await cleanupBrowser?.();
    await cleanupServer?.();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const makeAppAndExpect = (
    opts: {
      flowName?: string;
      missingBaseline?: "write" | "fail";
      defaults?: CoordinatorConfig["defaults"];
    } = {},
  ) => {
    const coordConfig = {
      parse: parseWebHierarchy,
      platform: "web" as const,
      defaults: { timeout: 3_000, ...opts.defaults },
      outputDir: join(dir, "out"),
    };
    const flowContext = {
      flowFilePath: join(dir, "flows", "shots.flow.ts"),
      flowName: opts.flowName ?? "shots",
      platform: "web",
    };
    const visualRegression = {
      baselinesDir: join(dir, "baselines"),
      threshold: 0,
      maxDiffPixelRatio: 0,
      ...ifTruthy(opts.missingBaseline, (v) => ({ missingBaseline: v })),
    };
    const app = createPromiseApp(driver, server.url, coordConfig, undefined, {
      platform: "web",
      flowContext,
      visualRegression,
    });
    const expect = createPromiseExpect(
      driver,
      coordConfig,
      undefined,
      flowContext,
      visualRegression,
    );
    return { app, expect };
  };

  test("a missing baseline fails and writes the actual unless missingBaseline is 'write' (1.30)", async () => {
    const { app, expect } = makeAppAndExpect({ flowName: "missing" });
    await app.openLink(`${server.url}/plain`);
    const baseline = join(dir, "baselines", "missing-web", "first.png");

    bunExpect(await rejectionOf(expect(byCss("p")).toMatchScreenshot("first"))).toMatch(
      /baseline for "first" does not exist/,
    );
    bunExpect(existsSync(baseline)).toBe(false);
    bunExpect(existsSync(join(dir, "out", "missing-web-first-actual.png"))).toBe(true);
    // Still failing on a re-run: nothing was recorded as the baseline.
    bunExpect(await rejectionOf(expect(byCss("p")).toMatchScreenshot("first"))).toMatch(
      /does not exist/,
    );

    const writing = makeAppAndExpect({ flowName: "missing", missingBaseline: "write" });
    await writing.expect(byCss("p")).toMatchScreenshot("first");
    bunExpect(existsSync(baseline)).toBe(true);
    await expect(byCss("p")).toMatchScreenshot("first");
  });

  test("mask covers every match of each selector (2.36)", async () => {
    const { app, expect } = makeAppAndExpect({ flowName: "mask", missingBaseline: "write" });
    await app.openLink(`${server.url}/shot`);
    await expect(byCss("body")).toMatchScreenshot("boxes", { mask: [byCss(".t")] });

    await app.reload();
    await expect(byCss("body")).toMatchScreenshot("boxes", { mask: [byCss(".t")] });
  });

  test("page-level expect.toMatchScreenshot shoots the viewport or the whole page (3.31)", async () => {
    const { app, expect } = makeAppAndExpect({ flowName: "page", missingBaseline: "write" });
    await app.openLink(`${server.url}/tall`);

    await expect.toMatchScreenshot("viewport");
    bunExpect(pngSize(join(dir, "baselines", "page-web", "viewport.png")).height).toBe(720);

    // The masked box is below the fold; with the page scrolled the mask still lands on it.
    // A full-page capture is stitched from tiles; allow a few pixels, far below the 20,000 of an
    // unmasked or misplaced box.
    const full = { fullPage: true, mask: [byCss(".t")], maxDiffPixelRatio: 0.001 };
    await app.evaluate("window.scrollTo(0, 900)");
    await expect.toMatchScreenshot("full", full);
    bunExpect(pngSize(join(dir, "baselines", "page-web", "full.png")).height).toBe(2000);

    await app.reload();
    await app.evaluate("window.scrollTo(0, 400)");
    await expect.toMatchScreenshot("full", full);
  });

  test("failFastWhenIdle waits for a server-sent event while the stream is open (1.22)", async () => {
    const { app, expect } = makeAppAndExpect({ defaults: { failFastWhenIdle: true } });
    await app.openLink(`${server.url}/sse`);
    await expect(byRole("button", { name: "Pushed" })).toBeVisible();
    await app.tap(byRole("button", { name: "Pushed" }));
  });

  test("failFastWhenIdle honours idleQuietMs after a request ends (1.22)", async () => {
    const { app, expect } = makeAppAndExpect({
      defaults: { failFastWhenIdle: true, idleQuietMs: 700 },
    });
    await app.openLink(`${server.url}/slow-fetch`);
    await expect(byRole("button", { name: "Loaded" })).toBeVisible();
  });

  test("failFastWhenIdle still ends a wait early on a quiet page, without wrapping fetch (1.22, 3.33)", async () => {
    const { app } = makeAppAndExpect({ defaults: { failFastWhenIdle: true, timeout: 4_000 } });
    await app.openLink(`${server.url}/plain`);
    const started = Date.now();
    bunExpect(await rejectionOf(app.tap(byRole("button", { name: "Missing" })))).toMatch(
      /not found/,
    );
    bunExpect(Date.now() - started).toBeLessThan(2_000);

    const natives = await app.evaluate<boolean[]>(
      `[String(window.fetch), String(XMLHttpRequest.prototype.send)].map((s) => s.includes("[native code]"))`,
    );
    bunExpect(natives).toEqual([true, true]);
  });

  test("toBeInViewport({ ratio }) asserts the share of the element inside the viewport (3.32)", async () => {
    const { app, expect } = makeAppAndExpect({ defaults: { timeout: 600 } });
    await app.openLink(`${server.url}/viewport`);

    await expect(byCss("#half")).toBeInViewport();
    await expect(byCss("#half")).toBeInViewport({ ratio: 0.5 });
    bunExpect(await rejectionOf(expect(byCss("#half")).toBeInViewport({ ratio: 0.6 }))).toMatch(
      /50% in viewport/,
    );
    await expect(byCss("#half")).not.toBeInViewport({ ratio: 1 });
    await expect(byCss("#whole")).toBeInViewport({ ratio: 1 });
  });

  test("tap prefers an opaque match over one inside an opacity:0 container; toBeVisible keeps Playwright semantics (2.29)", async () => {
    const { app, expect } = makeAppAndExpect();
    await app.openLink(`${server.url}/opacity`);
    await app.tap(byRole("button", { name: "Save" }));
    bunExpect(await app.evaluate<string>(`document.body.dataset.clicked || ""`)).toBe("visible");
    await expect(byCss("#ghost")).toBeVisible();
  });

  test("tap does not scroll (closing a scroll-sensitive popover) while any point of the target is clear (1.18)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/popover-scroll`);
    await app.tap(byRole("button", { name: "Apply filter" }));
    bunExpect(await app.evaluate<string>(`document.body.dataset.clicked || ""`)).toBe("yes");
    bunExpect(await app.evaluate<number>(`window.scrollY`)).toBe(0);
  });

  test("text matchers read an element below the fold (2.30)", async () => {
    const { app, expect } = makeAppAndExpect();
    await app.openLink(`${server.url}/below-fold`);
    await expect(byCss("#far")).toHaveText("Far below the fold");
    await expect(byCss("#far")).toContainText("below the fold");
    await expect(byCss("#list")).toHaveText(/Alpha\s+Beta/);
    bunExpect(await app.getText(byCss("#far"))).toBe("Far below the fold");
    await expect(byCss("#lazy")).toHaveText("Lazily rendered text");
  });

  test("byRole name includes visually hidden (sr-only) text (wez-outreach B1)", async () => {
    const { app, expect } = makeAppAndExpect();
    await app.openLink(`${server.url}/sr-only`);
    bunExpect(await app.count(byRole("button", { name: "Lägg till Galleri" }))).toBe(1);
    bunExpect(await app.count(byRole("link", { name: "Läs mer om priser" }))).toBe(1);
    await expect(byCss("#add")).toHaveAccessibleName("Lägg till Galleri");
  });

  test("check() on a label verifies the radio/checkbox it toggles (wez-outreach B2)", async () => {
    const { app, expect } = makeAppAndExpect();
    await app.openLink(`${server.url}/label-radio`);
    await app.check(byCss('label[for="o2"]'));
    bunExpect(await app.evaluate<boolean>(`document.getElementById("o2").checked`)).toBe(true);
    await expect(byCss('label[for="o2"]')).toBeChecked();
    await expect(byCss('label[for="o1"]')).not.toBeChecked();

    await app.check({ text: "Remember me" });
    await app.check(byCss("label:has(#c1)"));
    bunExpect(await app.evaluate<boolean>(`document.getElementById("c1").checked`)).toBe(true);
    await app.uncheck(byCss("label:has(#c1)"));
    bunExpect(await app.evaluate<boolean>(`document.getElementById("c1").checked`)).toBe(false);
  });

  test("tap reaches boxes that escape an overflow:clip/hidden ancestor (wez-outreach B3)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/fixed-escape`);
    await app.tap(byRole("button", { name: "Outside" }));
    await app.tap(byRole("button", { name: "FixedInHidden" }));
    await app.tap(byRole("button", { name: "AbsoluteEscape" }));
    bunExpect(await app.evaluate<string[]>(`window.hits`)).toEqual(["out", "hid", "abs"]);
  });

  test("app.evaluate names the navigation when the page navigates mid-call (C)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/navigate-away`);
    let err: string | null = null;
    try {
      await app.evaluate(
        `new Promise((r) => { setTimeout(() => location.assign("/plain"), 50); setTimeout(r, 5000); })`,
      );
    } catch (e) {
      err = Predicate.isError(e) ? e.message : String(e);
    }
    bunExpect(err).toMatch(/navigated while the function was running/);
    bunExpect(err).toMatch(/not re-run/);
    // The next evaluate runs in the new document.
    await app.waitForURL(/\/plain$/);
    bunExpect(await app.evaluate<string>(`document.body.textContent.trim()`)).toBe("Plain");
  });

  test("navigationTimeout defaults to 30 s, not defaults.waitTimeout (1.31)", async () => {
    const { runtime } = await buildWebRuntime({
      apps: { web: { url: server.url } },
      defaults: { waitTimeout: 500 },
      execution: { web: { engine: "cdp", cdpUrl: browser.browserWsUrl } },
    });
    try {
      await runEffectPromise(runtime.driver.launchApp(`${server.url}/slow-document`));
      bunExpect(await runEffectPromise(runtime.driver.evaluate<string>("document.title"))).toBe(
        "Slow",
      );
    } finally {
      await runtime.cleanup();
    }
  });
});
