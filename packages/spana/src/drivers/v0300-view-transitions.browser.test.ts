import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { VIEW_TRANSITION_STALL_MS } from "../channels/dom-channel.js";
import { byCss } from "../schemas/selector.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

// lingo (TanStack Router `defaultViewTransition`): `execution.web.instantAnimations` did not reach
// the `::view-transition-*` pseudo-elements, so every navigation still ran its full transition.

// A 2 s cross-fade of the root and a named card, plus a 3 s Web Animations slide the page starts
// on `::view-transition-new(card)` once the transition is ready.
const PAGE = `<!doctype html><html><head><style>
  ::view-transition-old(root), ::view-transition-new(root) { animation-duration: 2s; }
  ::view-transition-group(card) { animation-duration: 2s; }
  .card { view-transition-name: card; width: 120px; height: 60px; background: #c33; }
</style></head><body>
  <button id="go">go</button>
  <h1 id="title">Page 0</h1>
  <div class="card"></div>
  <script>
    window.__vts = [];
    window.__vtDone = [];
    document.getElementById("go").addEventListener("click", () => {
      const t0 = performance.now();
      window.__vts.push(t0);
      const n = window.__vts.length;
      const vt = document.startViewTransition(() => {
        document.getElementById("title").textContent = "Page " + n;
        document.querySelector(".card").style.width = (120 + n * 20) + "px";
      });
      vt.ready.then(() => {
        document.documentElement.animate(
          [{ transform: "translateX(100px)" }, { transform: "none" }],
          { duration: 3000, pseudoElement: "::view-transition-new(card)" },
        );
      });
      window.__vtDone.push(vt.finished.then(() => performance.now() - t0));
    });
  </script>
</body></html>`;

// A transition that stops making progress, as when headless Chrome stops producing frames: the page
// freezes its ::view-transition animations (playbackRate 0) once they start. Chrome would end such a
// transition only after ~4 s (frame stall) or never (this page).
const STALL_PAGE = `<!doctype html><html><head><style>
  ::view-transition-old(root), ::view-transition-new(root) { animation-duration: 1s; }
</style></head><body>
  <h1 id="title">Before</h1>
  <button id="next" onclick="window.__nextTapped = true">next</button>
  <script>
    // Resolves once the transition's animations are frozen.
    window.startFrozenTransition = () => new Promise((frozen) => {
      window.__vt = { finished: false };
      const vt = document.startViewTransition(() => {
        document.getElementById("title").textContent = "After";
      });
      vt.ready.then(() => {
        setTimeout(() => {
          for (const a of document.getAnimations()) a.playbackRate = 0;
          frozen();
        }, 0);
      });
      vt.finished.then(() => { window.__vt.finished = true; });
    });
  </script>
</body></html>`;

// A web component whose shadow root runs a 5 s animation; document CSS cannot reach it.
const SHADOW_PAGE = `<!doctype html><html><body>
  <x-spin id="host"></x-spin>
  <x-lit id="lit"></x-lit>
  <script>
    customElements.define("x-spin", class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: "open" }).innerHTML =
          "<style>@keyframes s { to { opacity: 0.2 } } div { animation: s 5s }</style><div>spin</div>";
      }
    });
    // Lit-style: styles assigned as a fresh adoptedStyleSheets array after attachShadow.
    customElements.define("x-lit", class extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: "open" });
        const sheet = new CSSStyleSheet();
        sheet.replaceSync("@keyframes t { to { opacity: 0.2 } } div { animation: t 5s }");
        root.adoptedStyleSheets = [sheet];
        root.innerHTML = "<div>lit</div>";
      }
    });
  </script>
</body></html>`;
const SHADOW_DURATION = `["host", "lit"].map((id) => parseFloat(getComputedStyle(document.getElementById(id).shadowRoot.querySelector("div")).animationDuration))`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let cdpDriver: RawDriverService;
let pwDriver: RawDriverService;
let cdpPlainDriver: RawDriverService;
let pwPlainDriver: RawDriverService;
let cleanupServer: (() => void) | undefined;
let cleanupBrowser: (() => Promise<void>) | undefined;
const driverCleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      req.url?.startsWith("/stall")
        ? STALL_PAGE
        : req.url?.startsWith("/shadow")
          ? SHADOW_PAGE
          : PAGE,
    );
  });
  cleanupServer = () => {
    server.closeAllConnections();
    server.close();
  };
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  cleanupBrowser = () => browser.close().catch(() => {});
  cdpDriver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
      instantAnimations: true,
    }),
  );
  driverCleanups.push(() => runEffectPromise(cdpDriver.killApp("")).catch(() => {}));
  pwDriver = await runEffectPromise(
    makePlaywrightDriver({ headless: true, baseUrl: base, instantAnimations: true }),
  );
  driverCleanups.push(() => runEffectPromise(pwDriver.killApp("")).catch(() => {}));
  cdpPlainDriver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
    }),
  );
  driverCleanups.push(() => runEffectPromise(cdpPlainDriver.killApp("")).catch(() => {}));
  pwPlainDriver = await runEffectPromise(makePlaywrightDriver({ headless: true, baseUrl: base }));
  driverCleanups.push(() => runEffectPromise(pwPlainDriver.killApp("")).catch(() => {}));
}, 30_000);

afterAll(async () => {
  await driverCleanups.reduce<Promise<void>>(
    (chain, cleanup) => chain.then(() => cleanup()),
    Promise.resolve(),
  );
  await cleanupBrowser?.();
  cleanupServer?.();
}, 20_000);

const appFor = (driver: RawDriverService): PromiseApp =>
  createPromiseApp(
    driver,
    base,
    { parse: parseWebHierarchy, platform: "web", defaults: { timeout: 5_000, platform: "web" } },
    undefined,
    { platform: "web" },
  );

const triggerTransitions = async (app: PromiseApp, remaining: number): Promise<void> => {
  if (remaining <= 0) return;
  await app.tap(byCss("#go"));
  await app.evaluate(`document.getElementById("title").textContent`);
  return triggerTransitions(app, remaining - 1);
};

// Starts the frozen transition and returns once its animations are frozen.
const freezeTransition = async (app: PromiseApp) => {
  await app.openLink(`${base}/stall`);
  await app.evaluate(`window.startFrozenTransition()`);
};

const engines = [
  ["Direct CDP", () => cdpDriver, () => cdpPlainDriver],
  ["Playwright", () => pwDriver, () => pwPlainDriver],
] as const;

for (const [engine, driver, plainDriver] of engines) {
  describe(`a view transition that stops making progress (${engine})`, () => {
    test("an action skips it after the stall window instead of waiting it out", async () => {
      const app = appFor(plainDriver());
      await freezeTransition(app);
      const started = Date.now();
      await app.tap(byCss("#next"), { timeout: 4_000 });
      const elapsed = Date.now() - started;
      // The stall window ran first: the tap was not let through at once.
      expect(elapsed).toBeGreaterThanOrEqual(VIEW_TRANSITION_STALL_MS - 50);
      const state = await app.evaluate<{ tapped: boolean; stalled: number; title: string }>(
        `({ tapped: Boolean(window.__nextTapped), stalled: window.__spanaVtStalled || 0,
            title: document.getElementById("title").textContent })`,
      );
      expect(state).toEqual({ tapped: true, stalled: 1, title: "After" });
      // skipTransition() settles the transition's promises.
      expect(
        await app.evaluate<boolean>(
          `new Promise((r) => requestAnimationFrame(() => setTimeout(() => r(window.__vt.finished))))`,
        ),
      ).toBe(true);
    });

    test("a transition that makes progress is waited for, not skipped", async () => {
      const app = appFor(plainDriver());
      await app.openLink(`${base}/stall`);
      await app.evaluate(`void document.startViewTransition(() => {})`);
      await app.tap(byCss("#next"));
      expect(await app.evaluate<number>(`window.__spanaVtSkipped || 0`)).toBe(0);
    });
  });

  describe(`instantAnimations skips a running view transition before an action (${engine})`, () => {
    test("a frozen transition does not hold the tap", async () => {
      const app = appFor(driver());
      await freezeTransition(app);
      await app.tap(byCss("#next"), { timeout: 4_000 });
      // Skipped by the instantAnimations rule, not after the stall window.
      const state = await app.evaluate<{ tapped: boolean; skipped: number; stalled: number }>(
        `({ tapped: Boolean(window.__nextTapped), skipped: window.__spanaVtSkipped || 0,
            stalled: window.__spanaVtStalled || 0 })`,
      );
      expect(state).toEqual({ tapped: true, skipped: 1, stalled: 0 });
    });
  });

  describe(`instantAnimations reaches into shadow roots (${engine})`, () => {
    test("an animation inside a web component's shadow root is instant", async () => {
      await appFor(driver()).openLink(`${base}/shadow`);
      expect(
        (await appFor(driver()).evaluate<number[]>(SHADOW_DURATION)).every((d) => d < 0.001),
      ).toBe(true);
      await appFor(plainDriver()).openLink(`${base}/shadow`);
      expect(await appFor(plainDriver()).evaluate<number[]>(SHADOW_DURATION)).toEqual([5, 5]);
    });
  });

  describe(`instantAnimations and view transitions (${engine})`, () => {
    test("a view transition finishes at once, CSS and Web Animations alike", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/`);
      await triggerTransitions(app, 3);
      const times = await app.evaluate<number[]>(`Promise.all(window.__vtDone)`);
      expect(times).toHaveLength(3);
      for (const ms of times) expect(ms).toBeLessThan(500); // 2–3 s without the override
      const css = await app.evaluate<string>(
        `document.getElementById("__spana_instant_anim").textContent`,
      );
      expect(css).toContain("::view-transition-group(*)");
    });
  });
}
