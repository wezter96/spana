import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  flow,
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
  type RawDriverService,
} from "../index.js";
import { executeFlow } from "../core/engine.js";
import { parseWebHierarchy } from "./playwright-parser.js";

// A button that a re-render replaces with an equal new node as the release starts (2.38), with
// a page mousedown handler that stops propagation (React's e.stopPropagation() in onMouseDown).
const replacePage = (
  stop: boolean,
) => `<!doctype html><body><ul id="list"><li><button data-testid="dismiss">Dismiss</button></li></ul><script>
  window.hits = 0;
  let replaced = false;
  const wire = (b) => {
    b.addEventListener("click", () => window.hits++);
    ${stop ? 'b.addEventListener("mousedown", (e) => e.stopPropagation());' : ""}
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
</script></body>`;

// The 0.25 report's repro: a keyed list shows banner A, then 50-150 ms later inserts banner B
// above it (A's node moves down). The flow dismisses A.
const keyedPage = (delay: number) => `<!doctype html><body><ul id="list"></ul><script>
  window.dismissed = [];
  const list = document.getElementById("list");
  const item = (key) => {
    const li = document.createElement("li");
    li.style.cssText = "height:60px;display:flex;gap:8px;align-items:center";
    li.innerHTML = "<span>Banner " + key + "</span><button data-testid=dismiss-" + key + ">Close</button>";
    li.querySelector("button").addEventListener("click", () => { window.dismissed.push(key); li.remove(); });
    return li;
  };
  list.appendChild(item("A"));
  setTimeout(() => list.insertBefore(item("B"), list.firstChild), ${delay});
</script></body>`;

describe("0.26 tap guard (2.38)", () => {
  let server: http.Server;
  let base = "";
  let browser: DirectCdpBrowserHandle;
  let driver: RawDriverService;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const html =
        url.pathname === "/replace"
          ? replacePage(false)
          : url.pathname === "/replace-stop"
            ? replacePage(true)
            : url.pathname === "/keyed"
              ? keyedPage(Number(url.searchParams.get("d") ?? 100))
              : "<p>none</p>";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await Effect.runPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
  });
  afterAll(async () => {
    if (driver) await Effect.runPromise(driver.killApp("")).catch(() => {});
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
        outputDir: join(tmpdir(), `spana-026-${process.pid}`),
        captureOnFailure: false,
      },
    });

  for (const path of ["/replace", "/replace-stop"]) {
    test(`a button replaced during the press is retried, not passed (${path})`, async () => {
      let hits = -1;
      const f = flow(path, { autoLaunch: false }, async ({ app }) => {
        await app.openLink(`${base}${path}`);
        await app.tap({ testID: "dismiss" });
        hits = await app.evaluate<number>("window.hits");
      });
      const result = await run(f);
      bunExpect(result.error?.message ?? "").toBe("");
      bunExpect(hits).toBe(1);
      const tap = result.steps?.find((s) => s.command.startsWith("tap"));
      bunExpect(tap?.timings?.["attempts"]).toBe(2);
    });
  }

  test("a tap right after the target is stable dismisses it when a banner is inserted above", async () => {
    const outcomes: string[] = [];
    const f = flow("keyed", { autoLaunch: false }, async ({ app }) => {
      for (let i = 0; i < 24; i++) {
        await app.openLink(`${base}/keyed?d=${50 + ((i * 37) % 100)}`);
        await app.tap({ testID: "dismiss-A" });
        outcomes.push(await app.evaluate<string>('window.dismissed.join(",")'));
      }
    });
    bunExpect((await run(f)).error?.message ?? "").toBe("");
    bunExpect(outcomes.filter((o) => o !== "A")).toEqual([]);
  });
});
