import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asOptString, isRecord } from "../core/type-guards.js";
import type { Effect } from "effect";
import {
  byCss,
  createPromiseApp,
  createPromiseExpect,
  makeLightweightCdpDriver,
  type RawDriverService,
} from "../index.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "./cdp-browser.js";
import { findHeadlessShellExecutable } from "./chromium-binary.js";
import {
  launchElectronForCdp,
  makeElectronCdpDriver,
  resolveElectronExecutable,
  type ElectronCdpProcess,
} from "./electron-cdp.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { BrowserHAR } from "./raw-driver.js";

const PAGE = `<!doctype html><title>har</title><body><p>har</p><script>
  window.__done = fetch("/api?x=1", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' })
    .then((r) => r.text())
    .then(() => fetch("/missing"))
    .then((r) => r.text())
    .then(() => fetch("http://127.0.0.1:1/refused").catch(() => {}))
    .then(() => 1);
</script></body>`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let cdp: RawDriverService;
let pw: RawDriverService;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const fixture = /^\/fixtures\/(aria-[a-z]+\.html)$/.exec(req.url ?? "")?.[1];
    if (fixture) {
      const html = readFileSync(join(import.meta.dir, "fixtures", fixture));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
      return;
    }
    if (req.url === "/old") {
      res.writeHead(302, { location: "/page" }).end();
      return;
    }
    if (req.url === "/page") {
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
      return;
    }
    if (req.url?.startsWith("/api")) {
      res.writeHead(201, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("nope");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true });
  cdp = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      useBrowserContexts: true,
      recordHar: true,
    }),
  );
  pw = await runEffectPromise(makePlaywrightDriver({ headless: true, recordHar: true }));
});

afterAll(async () => {
  for (const d of [cdp, pw]) if (d) await runEffectPromise(d.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server?.close();
});

const run = <A, E>(e: Effect.Effect<A, E>) => runEffectPromise(e);

async function harOf(driver: RawDriverService): Promise<BrowserHAR> {
  await run(driver.launchApp(`${base}/old`));
  await run(driver.evaluate("window.__done"));
  if (!driver.getHAR) throw new Error("expected driver.getHAR");
  return await run(driver.getHAR());
}

const summary = (har: BrowserHAR) =>
  har.log.entries
    .filter((e) => !e.request.url.endsWith("/favicon.ico"))
    .map((e) => `${e.request.method} ${e.request.url.replace(base, "")} ${e.response.status}`)
    .toSorted();

describe("0.26 HAR on Direct CDP", () => {
  test("records redirect, POST body, 404 and a refused request like Playwright does", async () => {
    const cdpHar = await harOf(cdp);
    const pwHar = await harOf(pw);
    expect(summary(cdpHar)).toEqual([
      "GET /missing 404",
      "GET /old 302",
      "GET /page 200",
      "GET http://127.0.0.1:1/refused 0",
      "POST /api?x=1 201",
    ]);
    // The Playwright driver writes an entry a few ms after its request ends, so it can lag here.
    expect(summary(cdpHar)).toEqual(expect.arrayContaining(summary(pwHar)));

    const post = cdpHar.log.entries.find((e) => e.request.method === "POST");
    if (!post) throw new Error("expected POST HAR entry");
    expect(post.request.postData).toEqual({ mimeType: "application/json", text: '{"a":1}' });
    expect(post.request.queryString).toEqual([{ name: "x", value: "1" }]);
    expect(post.response.content.mimeType).toBe("application/json");
    expect(post.response.bodySize).toBeGreaterThan(0);
    expect(post.time).toBeGreaterThanOrEqual(0);
    const redirect = cdpHar.log.entries.find((e) => e.response.status === 302);
    if (!redirect) throw new Error("expected 302 HAR entry");
    expect(redirect.response.redirectURL).toBe("/page");
    expect(cdpHar.log.pages.map((p) => p.id)).toContain(post.pageref);
  });

  test("a new flow starts with an empty HAR", async () => {
    if (!cdp.beginFlow || !cdp.getHAR) throw new Error("expected cdp.beginFlow and cdp.getHAR");
    await run(cdp.beginFlow("second"));
    expect((await run(cdp.getHAR())).log.entries).toHaveLength(0);
  });
});

describe("0.26 ARIA snapshot on Direct CDP", () => {
  // Byte-identical to Playwright 1.65's locator.ariaSnapshot() (also checked on 25 public sites).
  for (const fixture of ["aria-basic.html", "aria-names.html", "aria-shadow.html"]) {
    test(`${fixture} matches the Playwright engine exactly`, async () => {
      const snap = async (d: RawDriverService) => {
        await run(d.launchApp(`${base}/fixtures/${fixture}`));
        await run(
          d.evaluate(
            `new Promise(r => document.readyState === "complete" ? r(1) : addEventListener("load", () => r(1)))`,
          ),
        );
        if (!d.getAriaSnapshot) throw new Error("expected d.getAriaSnapshot");
        return await run(d.getAriaSnapshot({ css: "body" }));
      };
      const mine = await snap(cdp);
      expect(mine.split("\n").length).toBeGreaterThan(10);
      expect(mine).toBe(await snap(pw));
    });
  }

  test("toMatchAriaSnapshot passes and fails on Direct CDP", async () => {
    await run(cdp.launchApp(`${base}/fixtures/aria-basic.html`));
    const expectCdp = createPromiseExpect(cdp, {
      parse: parseWebHierarchy,
      platform: "web",
      defaults: { timeout: 300 },
    });
    await expectCdp(byCss("nav")).toMatchAriaSnapshot(`
      - navigation "Main":
        - list:
          - listitem:
            - link "Home":
              - /url: /home
          - listitem:
            - link "About us":
              - /url: https://x.test/about?q=1
    `);
    const err = await expectCdp(byCss("nav"))
      .toMatchAriaSnapshot('- navigation "Other"')
      .then(
        () => "",
        (e: unknown) => String(e),
      );
    expect(err).toContain("ARIA snapshot did not match");
  });

  test("waits for the element, then fails clearly when it never comes", async () => {
    await run(cdp.launchApp(`${base}/fixtures/aria-basic.html`));
    await run(
      cdp.evaluate(
        `setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<h4 id=late>Late</h4>"), 100), 1`,
      ),
    );
    if (!cdp.getAriaSnapshot) throw new Error("expected cdp.getAriaSnapshot");
    expect(await run(cdp.getAriaSnapshot({ css: "#late" }, 3_000))).toBe(
      '- heading "Late" [level=4]',
    );
    const err = await run(cdp.getAriaSnapshot({ css: "#never" }, 100)).then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain("no element matches");
  });
});

// Real Electron, no playwright-core. Set SPANA_TEST_ELECTRON to an Electron binary, or install the
// "electron" package where this repo can resolve it; skipped otherwise.
const electronExe = process.env["SPANA_TEST_ELECTRON"] || resolveElectronExecutable();
describe.skipIf(!electronExe)("0.26 Electron over Direct CDP", () => {
  let electron: RawDriverService;
  const appDir = join(import.meta.dir, "fixtures", "electron-app");
  let pids: number[] = [];
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  beforeAll(async () => {
    electron = await runEffectPromise(
      makeElectronCdpDriver({
        executablePath: electronExe,
        entry: appDir,
      }),
    );
    pids = spawnSync("pgrep", ["-f", appDir])
      .stdout.toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
  });
  afterAll(async () => {
    if (electron) await run(electron.killApp("")).catch(() => {});
  });

  test("drives the app window: tap, fill, assert, ARIA snapshot", async () => {
    const cfg = {
      parse: parseWebHierarchy,
      platform: "electron" as const,
      defaults: { timeout: 3_000 },
    };
    const app = createPromiseApp(electron, "", cfg, undefined, { platform: "electron" });
    const expectApp = createPromiseExpect(electron, cfg);
    await app.launch();
    await app.fill(byCss("#name"), "Ada");
    await app.tap({ text: "Greet" });
    await expectApp(byCss("#out")).toHaveText("Hello Ada");
    await expectApp(byCss("h1")).toMatchAriaSnapshot('- heading "Desktop app" [level=1]');
  });

  test("reports Electron and the real window size (no viewport override)", async () => {
    const info = await run(electron.getDeviceInfo);
    expect(info).toMatchObject({
      platform: "electron",
      driverType: "electron",
      screenWidth: 800,
      screenHeight: 600,
    });
  });

  test("resetFast clears storage and reloads the app page", async () => {
    expect(await run(electron.evaluate("localStorage.getItem('k')"))).toBe("1");
    if (!electron.resetFast) throw new Error("expected electron.resetFast");
    await run(electron.resetFast());
    expect(await run(electron.evaluate("localStorage.getItem('k')"))).toBeNull();
    expect(await run(electron.evaluate("document.title"))).toBe("Electron fixture");
  });

  test("a second flow keeps the app window and its state reset rules", async () => {
    if (!electron.beginFlow) throw new Error("expected electron.beginFlow");
    await run(electron.beginFlow("second flow"));
    expect(await run(electron.evaluate("document.title"))).toBe("Electron fixture");
    const app = createPromiseApp(
      electron,
      "",
      { parse: parseWebHierarchy, platform: "electron" as const, defaults: { timeout: 3_000 } },
      undefined,
      { platform: "electron" },
    );
    await app.launch();
    await app.fill(byCss("#name"), "Bo");
    await app.tap({ text: "Greet" });
    expect(await run(electron.evaluate("document.getElementById('out').textContent"))).toBe(
      "Hello Bo",
    );
  });

  test("killApp stops the Electron process", async () => {
    expect(pids.length).toBeGreaterThan(0);
    expect(pids.some(alive)).toBe(true);
    await run(electron.killApp(""));
    expect(pids.filter(alive)).toEqual([]);
  });
});

describe.skipIf(!electronExe)("0.26 Electron attach over Direct CDP", () => {
  let proc: ElectronCdpProcess;
  beforeAll(async () => {
    proc = await launchElectronForCdp({
      executablePath: electronExe,
      entry: join(import.meta.dir, "fixtures", "electron-app"),
    });
  });
  afterAll(async () => {
    await proc?.close();
  });

  test("attaches by http endpoint and by browser ws URL, and leaves the app running", async () => {
    const rawVersion: unknown = await (await fetch(`${proc.endpoint}/json/version`)).json();
    const wsUrl = isRecord(rawVersion)
      ? asOptString(rawVersion["webSocketDebuggerUrl"])
      : undefined;
    if (!wsUrl) throw new Error("Expected webSocketDebuggerUrl in /json/version response");
    for (const cdpUrl of [proc.endpoint, wsUrl]) {
      const attached = await runEffectPromise(makeElectronCdpDriver({ cdpUrl }));
      const title = `new Promise(r => document.readyState === "complete" ? r(document.title) : addEventListener("load", () => r(document.title)))`;
      expect(await run(attached.evaluate(title))).toBe("Electron fixture");
      await run(attached.killApp(""));
    }
    // Not ours to stop: the app still answers after both detaches.
    expect((await fetch(`${proc.endpoint}/json/version`)).ok).toBe(true);
  });
});

describe("3.39 a pinned shell launches as given", () => {
  const shell = findHeadlessShellExecutable();
  let pinned: DirectCdpBrowserHandle | undefined;
  let picked: DirectCdpBrowserHandle | undefined;
  const argsOf = (pid?: number) =>
    spawnSync("ps", ["-o", "args=", "-p", String(pid)]).stdout.toString();
  let pinnedArgs = "";
  let pickedArgs = "";
  beforeAll(async () => {
    if (!shell) return;
    pinned = await launchDirectCdpBrowser({ headless: true, executablePath: shell });
    picked = await launchDirectCdpBrowser({ headless: true });
    pinnedArgs = argsOf(pinned.pid);
    pickedArgs = argsOf(picked.pid);
  });
  afterAll(async () => {
    await pinned?.close().catch(() => {});
    await picked?.close().catch(() => {});
  });

  test.skipIf(!shell)(
    "no --site-per-process on an explicit executablePath, kept on spana's pick",
    () => {
      expect(pinnedArgs).toContain("headless");
      expect(pinnedArgs).not.toContain("--site-per-process");
      expect(pickedArgs).toContain("--site-per-process");
    },
  );
});
