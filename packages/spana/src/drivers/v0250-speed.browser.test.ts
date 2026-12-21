import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  flow,
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
  type RawDriverService,
} from "../index.js";
import { executeFlow } from "../core/engine.js";
import { defaultActionStableFrames, DEFAULT_FILL_VERIFY_MS } from "../channels/dom-channel.js";
import { parseWebHierarchy } from "./playwright-parser.js";

let port = 0;

const PAGES: Record<string, () => string> = {
  // The first press re-renders the list: the button is replaced by an equal new node (2.38).
  "/replace":
    () => `<!doctype html><body><ul id="list"><li><button data-testid="dismiss">Dismiss</button></li></ul><script>
    window.hits = 0;
    let replaced = false;
    const wire = (b) => {
      b.addEventListener("click", () => window.hits++);
      // The re-render lands after the press, as the release starts (a list update, not the press).
      b.addEventListener("pointerup", () => {
        if (replaced) return;
        replaced = true;
        const fresh = document.createElement("button");
        fresh.dataset.testid = "dismiss";
        fresh.textContent = "Dismiss";
        wire(fresh);
        document.getElementById("list").innerHTML = "<li>New banner</li><li></li>";
        document.querySelectorAll("#list li")[1].appendChild(fresh);
      });
    };
    wire(document.querySelector("[data-testid=dismiss]"));
  </script></body>`,
  // A multi-select option that toggles on mousedown and re-renders itself (an equal new node).
  "/toggle-option": () => `<!doctype html><body><ul id="opts"></ul><script>
    window.toggles = 0;
    const render = () => {
      const li = document.createElement("li");
      li.setAttribute("role", "option");
      li.textContent = "Red";
      li.addEventListener("mousedown", () => { window.toggles++; render(); });
      document.getElementById("opts").replaceChildren(li);
    };
    render();
  </script></body>`,
  // An editor with a cross-site iframe (127.0.0.1 page, localhost frame) and, on /editor-sse, a
  // live server-sent event stream on the main page.
  "/editor": () => editor(false),
  "/editor-sse": () => editor(true),
  "/frame":
    () => `<!doctype html><body><input id="name"><button id="apply">Apply</button><output id="applied">0</output><script>
    let a = 0; document.getElementById("apply").onclick = () => { document.getElementById("applied").textContent = String(++a); };
  </script></body>`,
};
const editor = (sse: boolean) => `<!doctype html><body><h1>Editor</h1>
  <iframe id="ed" src="http://localhost:${port}/frame"></iframe>
  ${sse ? '<script>new EventSource("/events");</script>' : ""}</body>`;

describe("0.25 speed and frame fixes", () => {
  let server: http.Server;
  let base = "";
  let browser: DirectCdpBrowserHandle;
  let driver: RawDriverService;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const t = setInterval(() => res.write("data: tick\n\n"), 300);
        req.on("close", () => clearInterval(t));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGES[path]?.() ?? "<p>none</p>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP AddressInfo");
    port = addr.port;
    base = `http://127.0.0.1:${port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
      }),
    );
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
  });

  const run = (f: ReturnType<typeof flow>) =>
    executeFlow(f, driver, {
      appId: base,
      platform: "web",
      autoLaunch: false,
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 5_000 },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-025-${process.pid}`),
        captureOnFailure: false,
      },
    });

  test("a tap whose button a re-render replaces during the press is retried, not passed (2.38)", async () => {
    let hits = -1;
    const f = flow("replace", { autoLaunch: false }, async ({ app }) => {
      await app.openLink(`${base}/replace`);
      await app.tap({ testID: "dismiss" });
      hits = await app.evaluate<number>("window.hits");
    });
    bunExpect((await run(f)).error?.message ?? "").toBe("");
    bunExpect(hits).toBe(1);
  });

  test("an option that toggles on press and re-renders itself is toggled once (2.38)", async () => {
    let toggles = -1;
    const f = flow("toggle", { autoLaunch: false }, async ({ app }) => {
      await app.openLink(`${base}/toggle-option`);
      await app.tap({ role: "option", name: "Red" });
      toggles = await app.evaluate<number>("window.toggles");
    });
    bunExpect((await run(f)).error?.message ?? "").toBe("");
    bunExpect(toggles).toBe(1);
  });

  test("framed fills into a cross-site iframe stay fast after the first (was 5 s each)", async () => {
    const took: number[] = [];
    const f = flow("frame fills", { autoLaunch: false }, async ({ app }) => {
      await app.openLink(`${base}/editor`);
      const frame = app.frame({ css: "#ed" });
      for (let i = 0; i < 3; i++) {
        const started = Date.now();
        await frame.fill({ css: "#name" }, `n${i}`);
        took.push(Date.now() - started);
      }
    });
    bunExpect((await run(f)).error?.message ?? "").toBe("");
    bunExpect(Math.max(...took.slice(1))).toBeLessThan(1_000);
  });

  test("an un-framed tap and check reach an iframe that attached after the wait began", async () => {
    const f = flow("late frame", { autoLaunch: false }, async ({ app, expect }) => {
      await app.openLink(`${base}/editor`);
      await app.tap({ css: "#apply" });
      await expect({ css: "#applied" }).toHaveText("1");
    });
    bunExpect((await run(f)).error?.message ?? "").toBe("");
  });

  test("an open SSE stream on the main page does not hold an un-framed iframe check for half its timeout", async () => {
    let took = 0;
    const f = flow("sse frame", { autoLaunch: false }, async ({ app, expect }) => {
      await app.openLink(`${base}/editor-sse`);
      await app.frame({ css: "#ed" }).expect({ css: "#applied" }).toHaveText("0");
      const started = Date.now();
      await expect({ css: "#applied" }).toHaveText("0");
      took = Date.now() - started;
    });
    bunExpect((await run(f)).error?.message ?? "").toBe("");
    bunExpect(took).toBeLessThan(1_500);
  });

  test("tap steps report where their time went (1.33)", async () => {
    const f = flow("timings", { autoLaunch: false }, async ({ app }) => {
      await app.openLink(`${base}/replace`);
      await app.tap({ testID: "dismiss" });
    });
    const res = await run(f);
    const tap = res.steps?.find((s) => s.command === "tap");
    bunExpect(Object.keys(tap?.timings ?? {})).toEqual(
      bunExpect.arrayContaining(["wait", "dispatch"]),
    );
  });

  test("defaults: smart auto stability (-1), adaptive fill verify (0); the env var overrides the frames", () => {
    bunExpect(DEFAULT_FILL_VERIFY_MS).toBe(0);
    const saved = process.env["SPANA_ACTION_STABLE_FRAMES"];
    try {
      delete process.env["SPANA_ACTION_STABLE_FRAMES"];
      bunExpect(defaultActionStableFrames()).toBe(-1);
      process.env["SPANA_ACTION_STABLE_FRAMES"] = "2";
      bunExpect(defaultActionStableFrames()).toBe(2);
    } finally {
      if (saved === undefined) delete process.env["SPANA_ACTION_STABLE_FRAMES"];
      else process.env["SPANA_ACTION_STABLE_FRAMES"] = saved;
    }
  });
});
