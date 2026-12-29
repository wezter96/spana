import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { PromiseApp } from "../api/app.js";
import type { FlowContext } from "../api/flow.js";
import { flow } from "../api/flow.js";
import { executeFlow } from "../core/engine.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { VirtualClockConfig } from "../schemas/config.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

// A page with the waits a suite spends its time on: a debounced search (500 ms), a banner that
// goes away by itself (3 s) and a poller that never stops (1 s). `/slow` answers after 300 ms.
const PAGE = `<!doctype html><body>
  <input data-testid="search">
  <p data-testid="result"></p>
  <button data-testid="save">Save</button>
  <p data-testid="banner" hidden>Saved</p>
  <p data-testid="ticks">0</p>
  <button data-testid="load">Load</button>
  <script>
    window.__doc = Math.random();
    window.__loadedAt = Date.now();
    const el = (id) => document.querySelector('[data-testid="' + id + '"]');
    let debounce;
    el("search").addEventListener("input", (e) => {
      clearTimeout(debounce);
      debounce = setTimeout(() => { el("result").textContent = "found " + e.target.value; }, 500);
    });
    el("save").addEventListener("click", () => {
      el("banner").hidden = false;
      setTimeout(() => { el("banner").hidden = true; }, 3000);
    });
    el("load").addEventListener("click", async () => {
      await fetch("/slow");
      el("result").textContent = "loaded";
    });
    setInterval(() => { el("ticks").textContent = String(Number(el("ticks").textContent) + 1); }, 1000);
    window.__spanaReset = () => {
      el("ticks").textContent = "0"; el("result").textContent = ""; el("search").value = "";
      return true;
    };
  </script>
</body>`;

let server: Server;
let baseUrl: string;
let browser: DirectCdpBrowserHandle;
let cdp: RawDriverService;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/slow") {
      setTimeout(() => res.end("ok"), 300);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true });
  cdp = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      useBrowserContexts: true,
      freshContextPerFlow: true,
      contextIsolation: "hydrated",
    }),
  );
});

afterAll(async () => {
  if (cdp) await runEffectPromise(cdp.killApp("")).catch(() => {});
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

async function run(
  driver: RawDriverService,
  body: (ctx: FlowContext) => Promise<void>,
  virtualClock?: VirtualClockConfig,
): Promise<void> {
  const result = await executeFlow(
    flow("virtual clock", async (ctx) => body(ctx)),
    driver,
    {
      appId: baseUrl,
      platform: "web",
      autoLaunch: true,
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 4_000 },
        virtualClock,
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-virtual-clock-${process.pid}`),
        captureOnFailure: false,
      },
    },
  );
  if (result.status !== "passed") throw new Error(result.error?.message ?? result.status);
}

const pageNow = (app: PromiseApp) => app.evaluate<number>(() => Date.now());
const elapsed = async (action: () => Promise<unknown>): Promise<number> => {
  const started = performance.now();
  await action();
  return performance.now() - started;
};

/** Longest a page's 4.5 s of timers may take in real time. */
const FAST_MS = 500;

describe("virtual clock (Direct CDP)", () => {
  test("a debounced search, a 3 s banner and a 1 s poller finish at once", async () => {
    await run(
      cdp,
      async ({ app, expect }) => {
        const ms = await elapsed(async () => {
          await app.fill({ testID: "search" }, "spana");
          await app.waitForIdle();
          await expect({ testID: "result" }).toHaveText("found spana");
          await app.tap({ testID: "save" });
          await expect({ testID: "banner" }).toBeVisible();
          await app.waitForIdle();
          await expect({ testID: "banner" }).toBeHidden();
          await expect({ testID: "ticks" }).toHaveText("3");
        });
        bunExpect(ms).toBeLessThan(FAST_MS);
      },
      true,
    );
  });

  test("fastForwardIdle() reports what it did and leaves the poller alone", async () => {
    await run(cdp, async ({ app }) => {
      await app.clock.install();
      await app.reload();
      await app.tap({ testID: "save" });
      const pending = await app.clock.pendingTimers();
      bunExpect(pending.count).toBe(2);
      bunExpect(pending.timers.map((t) => t.recurring)).toEqual([true, false]);
      bunExpect(pending.nextDelayMs).toBeLessThanOrEqual(1000);
      bunExpect(pending.maxDelayMs).toBeGreaterThan(2000);

      const before = await pageNow(app);
      const short = await app.clock.fastForwardIdle({ maxAdvanceMs: 100 });
      bunExpect(short).toEqual({ advancedMs: 0, firedCount: 0, remainingTimers: 2 });

      const jumped = await app.clock.fastForwardIdle();
      // The banner, and the poller's ticks on the way to it.
      bunExpect(jumped.firedCount).toBeGreaterThanOrEqual(3);
      bunExpect(jumped.remainingTimers).toBe(1);
      bunExpect((await pageNow(app)) - before).toBeGreaterThanOrEqual(jumped.advancedMs);

      bunExpect((await app.clock.fastForwardIdle()).firedCount).toBe(0);
      bunExpect((await app.clock.flushTimers()).firedCount).toBe(0);
      const intervals = await app.clock.fastForwardIdle({ includeIntervals: true, maxSteps: 4 });
      bunExpect(intervals.firedCount).toBe(4);
    });
  });

  test("a page that always sets its next timer stops at the limits", async () => {
    await run(cdp, async ({ app }) => {
      await app.clock.install();
      await app.evaluate(
        "(function again() { window.__n = (window.__n || 0) + 1; setTimeout(again, 10); })()",
      );
      const steps = await app.clock.fastForwardIdle({ maxSteps: 7 });
      bunExpect(steps).toMatchObject({ firedCount: 7 });
      const time = await app.clock.fastForwardIdle({ maxAdvanceMs: 200 });
      bunExpect(time.advancedMs).toBeLessThanOrEqual(200);
      bunExpect(time.advancedMs).toBeGreaterThan(150);
    });
  });

  test("Spana's own waits run on real time while the page clock jumps or stands still", async () => {
    await run(cdp, async ({ app, expect }) => {
      await app.clock.install();
      await app.reload();
      // The answer takes 300 ms of real time; the page's clock moves an hour meanwhile.
      await app.tap({ testID: "load" });
      const found = expect({ testID: "result" }).toHaveText("loaded", { timeout: 2_000 });
      const missing = elapsed(() =>
        bunExpect(expect({ testID: "nope" }).toBeVisible({ timeout: 400 })).rejects.toThrow(),
      );
      const noTap = elapsed(() =>
        bunExpect(app.tap({ testID: "nope" }, { timeout: 400 })).rejects.toThrow(),
      );
      await app.evaluate("setTimeout(() => {}, 3_000_000)");
      bunExpect((await app.clock.flushTimers()).advancedMs).toBeGreaterThan(2_000_000);
      await found;
      bunExpect(await missing).toBeGreaterThan(350);
      bunExpect(await noTap).toBeGreaterThan(350);

      await app.clock.pauseAt("2026-01-01T00:00:00Z");
      const paused = await elapsed(() =>
        bunExpect(expect({ testID: "nope" }).toBeVisible({ timeout: 400 })).rejects.toThrow(),
      );
      bunExpect(paused).toBeGreaterThan(350);
      bunExpect(paused).toBeLessThan(2_000);
    });
  });

  test("a hydrated page gets its real clock back for the next flow, and can install it again", async () => {
    const frozenAt = Date.parse("2020-01-01T00:00:00Z");
    let doc = 0;
    for (const stop of ["pauseAt", "setFixedTime"] as const) {
      await run(cdp, async ({ app }) => {
        await app.reload();
        doc = await app.evaluate<number>("window.__doc");
        await app.clock.install({ time: 1_000 });
        await app.clock[stop](frozenAt);
        bunExpect(await pageNow(app)).toBe(frozenAt);
      });
      await run(cdp, async ({ app, expect }) => {
        bunExpect(await app.evaluate<number>("window.__doc")).toBe(doc);
        bunExpect(Math.abs((await pageNow(app)) - Date.now())).toBeLessThan(1_000);
        // The poller the page set up under the first flow's clock ticks in real time again.
        await expect({ testID: "ticks" }).toHaveText("1", { timeout: 3_000 });
        await app.clock.install({ time: frozenAt });
        bunExpect((await pageNow(app)) - frozenAt).toBeLessThan(1_000);
      });
      await run(
        cdp,
        async ({ app }) => {
          bunExpect(await app.evaluate<number>("window.__doc")).toBe(doc);
          bunExpect((await pageNow(app)) - frozenAt).toBeLessThan(5_000);
        },
        { time: "2020-01-01T00:00:00Z" },
      );
    }
  });

  test("a running clock goes on across page loads, and resume() ends it", async () => {
    await run(cdp, async ({ app }) => {
      const start = Date.parse("2030-01-01T00:00:00Z");
      await app.clock.install({ time: start });
      await app.clock.runFor(60_000);
      await app.reload();
      const loadedAt = await app.evaluate<number>("window.__loadedAt");
      bunExpect(loadedAt - start).toBeGreaterThanOrEqual(60_000);
      bunExpect(loadedAt - start).toBeLessThan(65_000);
      await app.clock.resume();
      await app.reload();
      bunExpect(Math.abs((await pageNow(app)) - Date.now())).toBeLessThan(1_000);
    });
  });

  test("waitForIdle() leaves the clock alone when the flow stopped it or the config says so", async () => {
    await run(
      cdp,
      async ({ app }) => {
        await app.clock.pauseAt(5_000);
        await app.evaluate("setTimeout(() => {}, 100)");
        await app.waitForIdle();
        bunExpect(await pageNow(app)).toBe(5_000);
      },
      true,
    );
    await run(
      cdp,
      async ({ app }) => {
        await app.evaluate("setTimeout(() => {}, 4_000)");
        await app.waitForIdle();
        bunExpect((await app.clock.pendingTimers()).maxDelayMs).toBeGreaterThan(3_000);
      },
      { autoAdvanceOnWaitForIdle: false },
    );
  });

  test("a page that fakes the clock's state cannot run code in the next page", async () => {
    await run(cdp, async ({ app }) => {
      await app.clock.install();
      await app.evaluate(`(() => {
        const code = "(window.__injected = 1)";
        window.__spanaClock.state = () => ({ mode: "running", now: code, offsetMs: code });
      })()`);
      await app.clock.nextFrame();
      await app.reload();
      bunExpect(await app.evaluate("String(window.__injected)")).toBe("undefined");
    });
  });

  test("an error in a page timer reaches the page's error handling", async () => {
    await run(cdp, async ({ app }) => {
      await app.clock.install();
      await app.evaluate("setTimeout(() => { throw new Error('late boom'); }, 1000)");
      await app.clock.fastForwardIdle();
      await app.evaluate("new Promise((r) => __spanaNative.setTimeout(r, 20))");
      const errors = await app.getJSErrors();
      bunExpect(errors.map((e) => e.message).join()).toContain("late boom");
    });
  });
});

describe.if(existsSync(chromium.executablePath()))("virtual clock (Playwright)", () => {
  test("starts with the flow, jumps, and does not reach the next flow", async () => {
    const driver = await runEffectPromise(
      makePlaywrightDriver({ headless: true, baseUrl, contextIsolation: "hydrated" }),
    );
    try {
      let doc = 0;
      await run(
        driver,
        async ({ app, expect }) => {
          doc = await app.evaluate<number>("window.__doc");
          await app.tap({ testID: "save" });
          const ms = await elapsed(async () => {
            await app.clock.fastForwardIdle();
            await expect({ testID: "banner" }).toBeHidden();
          });
          bunExpect(ms).toBeLessThan(FAST_MS);
          await app.clock.pauseAt(5_000);
        },
        true,
      );
      await run(driver, async ({ app }) => {
        bunExpect(await app.evaluate<number>("window.__doc")).toBe(doc);
        bunExpect(Math.abs((await pageNow(app)) - Date.now())).toBeLessThan(1_000);
        await app.reload();
        bunExpect(Math.abs((await pageNow(app)) - Date.now())).toBeLessThan(1_000);
      });
    } finally {
      await runEffectPromise(driver.killApp("")).catch(() => {});
    }
  });
});
