import { Predicate } from "effect";
import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
import { mapPermissionToCdpGrantNames } from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";

let port = 0;

// The binding exists for a moment while a call starts; none may stay behind after it.
const WATCH_GLOBALS = `window.probeLeft = () =>
  Object.getOwnPropertyNames(window).some((n) => n.startsWith("__spanaEvalStarted"));`;

const PAGES = new Map<string, () => string>(
  Object.entries({
    // A same-origin iframe below the fold whose button sets a flag (1.32).
    "/frame-below": () => `<!doctype html><html><body style="margin:0">
    <div style="height:200vh"></div>
    <iframe src="/frame-button" style="width:300px;height:120px"></iframe>
  </body></html>`,
    // Same site, other origin: an in-process frame that SOP keeps out of contentDocument.
    "/frame-below-xo": () => `<!doctype html><html><body style="margin:0">
    <div style="height:200vh"></div>
    <iframe src="http://b.localhost:${port}/frame-button" style="width:300px;height:120px"></iframe>
  </body></html>`,
    // The first press lands on the parent page (a cover it then removes), like a stale hit test
    // that has not yet moved the frame to where spana scrolled it (1.32).
    "/frame-first-press-parent-xo": () => `<!doctype html><html><body style="margin:0">
    <iframe src="http://b.localhost:${port}/frame-button" style="width:300px;height:120px"></iframe>
    <div id="cover" style="position:absolute;left:0;top:0;width:300px;height:120px"></div>
    <script>
      window.parentPresses = 0;
      addEventListener("pointerdown", () => { parentPresses++; document.getElementById("cover").remove(); }, true);
    </script>
  </body></html>`,
    // An iframe taller than the viewport with its button near the bottom (1.32).
    "/frame-tall-xo": () => `<!doctype html><html><body style="margin:0">
    <div style="height:300px"></div>
    <iframe src="http://b.localhost:${port}/frame-button-low" style="width:300px;height:1500px"></iframe>
    <div style="height:600px"></div>
    <script>scrollTo(0, 200)</script>
  </body></html>`,
    "/frame-button-low": () => `<!doctype html><html><body style="margin:0">
    <div style="height:1400px"></div>
    <button data-testid="b" onclick="window.clicked = (window.clicked || 0) + 1">Press</button>
    <input data-testid="f">
  </body></html>`,
    "/frame-button": () => `<!doctype html><html><body>
    <button data-testid="b" onclick="window.clicked = (window.clicked || 0) + 1">Press</button>
    <input data-testid="f" onfocus="window.focused = true">
  </body></html>`,

    // A banner is inserted above the button at ?d= ms after load: a tap must still reach the button (2.38).
    "/late-banner": () => `<!doctype html><html><body style="margin:0">
    <div id="slot"></div>
    <button id="target" style="display:block;width:200px;height:40px">Dismiss</button>
    <script>
      window.hits = { target: 0, banner: 0 };
      document.getElementById("target").addEventListener("click", () => window.hits.target++);
      const d = Number(new URLSearchParams(location.search).get("d") || 0);
      addEventListener("load", () => setTimeout(() => {
        const b = document.createElement("div");
        b.style.cssText = "height:150px;background:#fc0";
        b.textContent = "Late banner";
        b.addEventListener("click", () => window.hits.banner++);
        document.getElementById("slot").appendChild(b);
      }, d));
    </script>
  </body></html>`,

    // Inline children keep their own leading space in the accessible name (2.37).
    // The first press inserts a banner above the button before the release (2.38): the release
    // and the click then go elsewhere, and the button's handler never runs.
    "/banner-on-press": () => `<!doctype html><html><body style="margin:0">
    <div id="slot"></div>
    <button id="target" style="display:block;width:200px;height:40px">Dismiss</button>
    <script>
      window.hits = { target: 0, banner: 0 };
      const t = document.getElementById("target");
      t.addEventListener("click", () => window.hits.target++);
      t.addEventListener("pointerdown", () => {
        if (document.getElementById("banner")) return;
        const b = document.createElement("div");
        b.id = "banner";
        b.style.cssText = "height:150px;background:#fc0";
        b.addEventListener("click", () => window.hits.banner++);
        document.getElementById("slot").appendChild(b);
      });
    </script>
  </body></html>`,

    // A display:contents wrapper has an empty box; the tap lands on its child (2.38).
    "/contents-target": () => `<!doctype html><html><body>
    <div id="wrap" style="display:contents" onclick="window.hits = (window.hits || 0) + 1">
      <button style="width:200px;height:40px">Inside</button>
    </div>
  </body></html>`,

    // Controls that change the page on press: one removes itself, one opens an overlay over itself.
    "/press-changes": () => `<!doctype html><html><body style="margin:0">
    <div id="list"><button id="opt" style="display:block;width:200px;height:40px">Pick</button></div>
    <button id="menu" style="display:block;width:200px;height:40px;margin-top:20px">Menu</button>
    <script>
      window.hits = { picked: 0, menu: 0 };
      document.getElementById("opt").addEventListener("mousedown", () => {
        window.hits.picked++;
        document.getElementById("list").remove();
      });
      const menu = document.getElementById("menu");
      menu.addEventListener("pointerdown", () => {
        window.hits.menu++;
        const o = document.createElement("div");
        o.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.3)";
        document.body.appendChild(o);
      });
    </script>
  </body></html>`,

    "/accname-inline": () => `<!doctype html><html><body>
    <button id="filters">Filters<span> (1)</span></button>
    <a href="#d" id="open">Open<b> details</b></a>
  </body></html>`,

    // Main page renders its title 500 ms after load; a cross-site iframe shows the same test id (2.39).
    "/oopif-host": () => `<!doctype html><html><body>
    <div id="main"></div>
    <iframe src="http://localhost:${port}/oopif-inner" style="width:300px;height:150px"></iframe>
    <script>
      addEventListener("load", () => setTimeout(() => {
        document.getElementById("main").innerHTML =
          '<h1 data-testid="title">Main title</h1><input data-testid="name">';
      }, 500));
    </script>
  </body></html>`,
    // A client-side route: the title renders 500 ms after a click, long after the load (2.39).
    // A new click cancels the pending render, as a router does: else an older render replaces the
    // input after the fill typed into it.
    "/oopif-spa": () => `<!doctype html><html><body>
    <button id="go">Go</button><div id="main"></div>
    <iframe src="http://localhost:${port}/oopif-inner" style="width:300px;height:150px"></iframe>
    <script>
      let pending;
      document.getElementById("go").addEventListener("click", () => {
        clearTimeout(pending);
        pending = setTimeout(() => {
          document.getElementById("main").innerHTML =
            '<h1 data-testid="title">Main title</h1><input data-testid="name">';
        }, 500);
      });
    </script>
  </body></html>`,
    "/oopif-inner": () => `<!doctype html><html><body>
    <h1 data-testid="title">Iframe title</h1><input data-testid="name">
  </body></html>`,

    // The page and its iframes watch for spana's eval-start binding (3.35).
    "/globals": () => `<!doctype html><html><body>
    <iframe src="/globals-frame"></iframe>
    <iframe src="http://b.localhost:${port}/globals-frame"></iframe>
    <script>${WATCH_GLOBALS}</script></body></html>`,
    "/globals-frame": () =>
      `<!doctype html><html><body><script>${WATCH_GLOBALS}</script></body></html>`,

    // Half of the box is below the bottom of a 390x400 viewport (3.36).
    "/viewport-small": () => `<!doctype html><html><body style="margin:0">
    <div id="half" style="position:absolute;top:350px;left:0;width:100px;height:100px;background:#c00"></div>
  </body></html>`,

    // One server-sent event, then the stream stays open and silent; nothing else renders (1.22).
    "/sse-once": () => `<!doctype html><html><body><script>
    const es = new EventSource("/events-once");
    es.onmessage = () => {};
  </script></body></html>`,

    // A listbox that closes on any scroll, partly covered by a sticky toast for 100 ms (1.18).
    "/popover-briefly-covered": () => `<!doctype html><html><head><style>
    body { margin: 0; height: 3000px; }
    #pop { position: absolute; top: 200px; left: 50px; }
    #opt { display: block; width: 200px; height: 40px; }
    #toast { position: fixed; top: 190px; left: 0; width: 400px; height: 70px; background: #222; }
  </style></head><body>
    <div id="pop" role="listbox"><button id="opt" role="option" onclick="document.body.dataset.picked='x'">x</button></div>
    <div id="toast">Saved</div>
    <script>
      addEventListener("scroll", () => document.getElementById("pop")?.remove(), { once: true });
      setTimeout(() => document.getElementById("toast").remove(), 30);
    </script>
  </body></html>`,

    "/plain": () => `<!doctype html><html><body><p>Plain</p></body></html>`,
  }),
);

function startServer() {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolveServer) => {
    const server = http.createServer((req, res) => {
      const path = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (path === "/events-once") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("data: first\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGES.get(path)?.() ?? "<html><body>Not found</body></html>");
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected TCP server address");
      }
      port = addr.port;
      resolveServer({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((resolveClose) => {
            server.closeAllConnections();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

async function rejectionOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "";
  } catch (e) {
    return Predicate.isError(e) ? e.message : String(e);
  }
}

describe("0.21.0 client feedback — frames, taps, permissions, accessible names", () => {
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
    dir = mkdtempSync(join(tmpdir(), "spana-021-"));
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
    await runEffectPromise(driver.launchApp(`${server.url}/plain`));
  }, 30_000);

  afterAll(async () => {
    await cleanupDriver?.();
    await cleanupBrowser?.();
    await cleanupServer?.();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const makeAppAndExpect = (defaults: CoordinatorConfig["defaults"] = {}) => {
    const coordConfig = {
      parse: parseWebHierarchy,
      platform: "web" as const,
      defaults: { timeout: 3_000, ...defaults },
      outputDir: join(dir, "out"),
    };
    const flowContext = {
      flowFilePath: join(dir, "flows", "f.flow.ts"),
      flowName: "f",
      platform: "web",
    };
    const app = createPromiseApp(driver, server.url, coordConfig, undefined, {
      platform: "web",
      flowContext,
    });
    const expect = createPromiseExpect(driver, coordConfig, undefined, flowContext);
    return { app, expect };
  };

  for (const [label, host, path] of [
    ["same-origin", "127.0.0.1", "/frame-below"],
    ["same-site cross-origin", "a.localhost", "/frame-below-xo"],
    ["tall same-site cross-origin", "a.localhost", "/frame-tall-xo"],
  ] as const) {
    test(`a tap and a focus inside a ${label} iframe below the fold act at once (1.32)`, async () => {
      const { app } = makeAppAndExpect();
      await app.openLink(`http://${host}:${port}${path}`);
      const frame = app.frame(byCss("iframe"));
      const started = Date.now();
      await frame.tap({ testID: "b" });
      await frame.focus({ testID: "f" });
      bunExpect(Date.now() - started).toBeLessThan(2_000);
      await frame.expect({ testID: "f" }).toBeFocused();
      bunExpect(await frame.evaluate<number>(`window.clicked || 0`)).toBe(1);
    });
  }

  test("a framed tap whose press lands on the parent page retries into the frame (1.32)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`http://a.localhost:${port}/frame-first-press-parent-xo`);
    const frame = app.frame(byCss("iframe"));
    await frame.tap({ testID: "b" });
    bunExpect(await app.evaluate<number>(`window.parentPresses`)).toBe(1);
    bunExpect(await frame.evaluate<number>(`window.clicked || 0`)).toBe(1);
  });

  test("a tap lands on its target when a banner is inserted above it just before (2.38)", async () => {
    const { app } = makeAppAndExpect();
    const delays = [0, 5, 10, 20, 30, 40, 60, 80];
    const checkDelay = async (index: number): Promise<void> => {
      const d = delays[index];
      if (d === undefined) return;
      await app.openLink(`${server.url}/late-banner?d=${d}`);
      await app.tap(byCss("#target"));
      const hits = await app.evaluate<{ target: number; banner: number }>(`window.hits`);
      bunExpect({ d, ...hits }).toEqual({ d, target: 1, banner: 0 });
      return checkDelay(index + 1);
    };
    await checkDelay(0);
  });

  test("a tap whose release lands on content inserted during the press is retried (2.38)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/banner-on-press`);
    await app.tap(byCss("#target"));
    bunExpect(await app.evaluate<{ target: number; banner: number }>(`window.hits`)).toEqual({
      target: 1,
      banner: 0,
    });
  });

  test("a press that removes its target or covers it is one activation, not a miss (2.38)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/press-changes`);
    await app.tap(byCss("#opt"));
    await app.tap(byCss("#menu"));
    bunExpect(await app.evaluate<{ picked: number; menu: number }>(`window.hits`)).toEqual({
      picked: 1,
      menu: 1,
    });
  });

  test("a tap on a display:contents target counts once (2.38)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/contents-target`);
    await app.tap(byCss("#wrap"));
    bunExpect(await app.evaluate<number>("window.hits || 0")).toBe(1);
  });

  test("grantPermission merges with earlier grants and takes a list (3.34)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/plain`);
    const state = (name: string) =>
      app.evaluate<string>(
        `navigator.permissions.query({ name: ${JSON.stringify(name)} }).then((s) => s.state)`,
      );
    await app.grantPermission("camera", { origin: server.url });
    await app.grantPermission("microphone", { origin: server.url });
    bunExpect(await state("camera")).toBe("granted");
    bunExpect(await state("microphone")).toBe("granted");

    await app.grantPermission(["geolocation", "notifications"], { origin: server.url });
    bunExpect(await state("geolocation")).toBe("granted");
    bunExpect(await state("camera")).toBe("granted");

    // Chrome accepts the three local-network names, and a rejected name does not stick.
    await app.grantPermission("local-network-access", { origin: server.url });
    bunExpect(
      await rejectionOf(app.grantPermission("no-such-permission", { origin: server.url })),
    ).not.toBe("");
    await app.grantPermission("clipboard-read", { origin: server.url });
    bunExpect(await state("camera")).toBe("granted");

    bunExpect(mapPermissionToCdpGrantNames("local-network-access")).toEqual([
      "localNetworkAccess",
      "localNetwork",
      "loopbackNetwork",
    ]);
  });

  test("an inline child keeps its leading space in the accessible name (2.37)", async () => {
    const { app, expect } = makeAppAndExpect();
    await app.openLink(`${server.url}/accname-inline`);
    await expect(byCss("#filters")).toHaveAccessibleName("Filters (1)");
    await expect(byCss("#open")).toHaveAccessibleName("Open details");
    bunExpect(await app.count(byRole("button", { name: "Filters (1)" }))).toBe(1);
  });

  test("a selector without a frame waits in the main frame before a cross-site iframe (2.39)", async () => {
    const { app, expect: expectEl } = makeAppAndExpect();
    const titleSelector = { testID: "title" };
    const fillInput = app.fill.bind(app);
    await app.openLink(`${server.url}/oopif-host`);
    await expectEl(titleSelector).toHaveText("Main title");
    await fillInput({ testID: "name" }, "typed");
    bunExpect(await app.evaluate<string>(`document.querySelector("input").value`)).toBe("typed");

    // Main still shows "Main title": the iframe's other title must not satisfy the negation.
    bunExpect(
      await rejectionOf(expectEl(titleSelector).not.toHaveText("Main title", { timeout: 500 })),
    ).not.toBe("");

    await app.evaluate(`document.getElementById("main").innerHTML = ""`);
    await expectEl(titleSelector).toHaveCount(0);
    await expectEl(titleSelector).not.toHaveText("Main title");
  });

  test("after a client-side route change the main frame still answers first (2.39)", async () => {
    const { app, expect: expectEl } = makeAppAndExpect();
    const titleSelector = { testID: "title" };
    const fillInput = app.fill.bind(app);
    await app.openLink(`${server.url}/oopif-spa`);
    await app.evaluate("new Promise((r) => setTimeout(r, 1200))");
    await app.tap(byCss("#go"));
    await expectEl(titleSelector).toHaveText("Main title");
    // Route change: the main view empties and renders again 500 ms after the tap. One tap only:
    // each tap starts its own re-render timer, and a second one replaced the filled input.
    await app.evaluate(`document.getElementById("main").innerHTML = ""`);
    await app.tap(byCss("#go"));
    await fillInput({ testID: "name" }, "typed");
    bunExpect(await app.evaluate<string>(`document.querySelector("input").value`)).toBe("typed");
    // The cross-site iframe with the same test id was not used.
    const inner = app.frame(byCss("iframe"));
    bunExpect(await inner.evaluate<string>(`document.querySelector("input").value`)).toBe("");
  });

  test("app.evaluate leaves no page-visible global behind (3.35)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`http://a.localhost:${port}/globals`);
    // openLink returns at DOMContentLoaded; the probes below need the iframes' documents.
    await app.waitForLoadState("load");
    await Array.from({ length: 5 }).reduce<Promise<unknown>>(
      (chain) => chain.then(() => app.evaluate("1 + 1")),
      Promise.resolve(),
    );
    // Concurrent calls each get their own probe.
    bunExpect(await Promise.all([app.evaluate("1"), app.evaluate("2"), app.evaluate("3")])).toEqual(
      [1, 2, 3],
    );
    bunExpect(await app.evaluate<boolean>("window.probeLeft()")).toBe(false);
    bunExpect(await app.evaluate<boolean>("frames[0].probeLeft()")).toBe(false);
    const crossOrigin = app.frame(byCss('iframe[src^="http://b."]'));
    bunExpect(await crossOrigin.evaluate<boolean>("window.probeLeft()")).toBe(false);
  });

  test("toBeInViewport measures against the current viewport (3.36)", async () => {
    const { app, expect } = makeAppAndExpect();
    await app.setViewport({ width: 390, height: 400 });
    try {
      await app.openLink(`${server.url}/viewport-small`);
      await expect(byCss("#half")).toBeInViewport({ ratio: 0.4 });
      bunExpect(
        await rejectionOf(expect(byCss("#half")).toBeInViewport({ ratio: 1, timeout: 500 })),
      ).toMatch(/50% in viewport/);
    } finally {
      await app.setViewport({ width: 1280, height: 720 });
    }
  });

  test("idleStreams 'quiet-after-message' lets failFastWhenIdle end with a silent open stream (1.22)", async () => {
    const opts = { failFastWhenIdle: true, idleQuietMs: 250, timeout: 2_500 };
    const busy = makeAppAndExpect(opts);
    await busy.app.openLink(`${server.url}/sse-once`);
    let started = Date.now();
    bunExpect(await rejectionOf(busy.app.tap(byCss("#never")))).not.toBe("");
    bunExpect(Date.now() - started).toBeGreaterThan(2_000);

    const quiet = makeAppAndExpect({ ...opts, idleStreams: "quiet-after-message" });
    await quiet.app.openLink(`${server.url}/sse-once`);
    started = Date.now();
    bunExpect(await rejectionOf(quiet.app.tap(byCss("#never")))).not.toBe("");
    bunExpect(Date.now() - started).toBeLessThan(1_500);
  });

  test("an in-viewport target covered for a moment is not scrolled (closing its popover) (1.18)", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/popover-briefly-covered`);
    await app.tap(byRole("option", { name: "x" }));
    bunExpect(await app.evaluate<string>(`document.body.dataset.picked || ""`)).toBe("x");
    bunExpect(await app.evaluate<number>(`window.scrollY`)).toBe(0);
  });
});
