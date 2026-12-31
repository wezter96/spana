import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asOptString, isRecord } from "../core/type-guards.js";
import {
  byCss,
  createPromiseApp,
  createPromiseExpect,
  makeLightweightCdpDriver,
  type RawDriverService,
} from "../index.js";
import { isPidAlive } from "../runtime/daemon-manager.js";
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

let server: http.Server | undefined;
let base = "";
let browser: DirectCdpBrowserHandle | undefined;
let cdp: RawDriverService | undefined;
let pw: RawDriverService | undefined;

function requireDriver(driver: RawDriverService | undefined, label: string): RawDriverService {
  if (!driver) throw new Error(`expected initialized ${label} driver`);
  return driver;
}

async function snapAria(driver: RawDriverService, url: string): Promise<string> {
  await runEffectPromise(driver.launchApp(url));
  await runEffectPromise(
    driver.evaluate(
      `new Promise(r => document.readyState === "complete" ? r(1) : addEventListener("load", () => r(1)))`,
    ),
  );
  if (!driver.getAriaSnapshot) throw new Error("expected d.getAriaSnapshot");
  return await runEffectPromise(driver.getAriaSnapshot({ css: "body" }));
}

async function verifyElectronAttach(cdpUrl: string): Promise<void> {
  const attached = await runEffectPromise(makeElectronCdpDriver({ cdpUrl }));
  const title = `new Promise(r => document.readyState === "complete" ? r(document.title) : addEventListener("load", () => r(document.title)))`;
  expect(await runEffectPromise(attached.evaluate(title))).toBe("Electron fixture");
  await runEffectPromise(attached.killApp(""));
}

function argsOfPid(pid?: number): string {
  return spawnSync("ps", ["-o", "args=", "-p", String(pid)]).stdout.toString();
}

beforeAll(async () => {
  const created = http.createServer((req, res) => {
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
  server = created;
  await new Promise<void>((r) => created.listen(0, "127.0.0.1", r));
  const addr = created.address();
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
  if (cdp) await runEffectPromise(cdp.killApp("")).catch(() => {});
  if (pw) await runEffectPromise(pw.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server?.close();
});

async function harOf(driver: RawDriverService): Promise<BrowserHAR> {
  await runEffectPromise(driver.launchApp(`${base}/old`));
  await runEffectPromise(driver.evaluate("window.__done"));
  if (!driver.getHAR) throw new Error("expected driver.getHAR");
  return await runEffectPromise(driver.getHAR());
}

const summary = (har: BrowserHAR) =>
  har.log.entries
    .filter((e) => !e.request.url.endsWith("/favicon.ico"))
    .map((e) => `${e.request.method} ${e.request.url.replace(base, "")} ${e.response.status}`)
    .toSorted();

describe("0.26 HAR on Direct CDP", () => {
  test("records redirect, POST body, 404 and a refused request like Playwright does", async () => {
    const cdpHar = await harOf(requireDriver(cdp, "cdp"));
    const pwHar = await harOf(requireDriver(pw, "playwright"));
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
    const activeCdp = requireDriver(cdp, "cdp");
    if (!activeCdp.beginFlow || !activeCdp.getHAR) {
      throw new Error("expected cdp.beginFlow and cdp.getHAR");
    }
    await runEffectPromise(activeCdp.beginFlow("second"));
    expect((await runEffectPromise(activeCdp.getHAR())).log.entries).toHaveLength(0);
  });
});

describe("0.26 ARIA snapshot on Direct CDP", () => {
  // Byte-identical to Playwright 1.65's locator.ariaSnapshot() (also checked on 25 public sites).
  for (const fixture of [
    "aria-basic.html",
    "aria-names.html",
    "aria-shadow.html",
    "aria-css.html",
  ]) {
    test(`${fixture} matches the Playwright engine exactly`, async () => {
      const url = `${base}/fixtures/${fixture}`;
      const mine = await snapAria(requireDriver(cdp, "cdp"), url);
      expect(mine.split("\n").length).toBeGreaterThan(10);
      expect(mine).toBe(await snapAria(requireDriver(pw, "playwright"), url));
    });
  }

  test("toMatchAriaSnapshot passes and fails on Direct CDP", async () => {
    const activeCdp = requireDriver(cdp, "cdp");
    await runEffectPromise(activeCdp.launchApp(`${base}/fixtures/aria-basic.html`));
    const expectCdp = createPromiseExpect(activeCdp, {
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
        (cause: unknown) => String(cause),
      );
    expect(err).toContain("ARIA snapshot did not match");
  });

  test("waits for the element, then fails clearly when it never comes", async () => {
    const activeCdp = requireDriver(cdp, "cdp");
    await runEffectPromise(activeCdp.launchApp(`${base}/fixtures/aria-basic.html`));
    await runEffectPromise(
      activeCdp.evaluate(
        `setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<h4 id=late>Late</h4>"), 100), 1`,
      ),
    );
    if (!activeCdp.getAriaSnapshot) throw new Error("expected cdp.getAriaSnapshot");
    expect(await runEffectPromise(activeCdp.getAriaSnapshot({ css: "#late" }, 3_000))).toBe(
      '- heading "Late" [level=4]',
    );
    const err = await runEffectPromise(activeCdp.getAriaSnapshot({ css: "#never" }, 100)).then(
      () => "",
      (cause: unknown) => String(cause),
    );
    expect(err).toContain("no element matches");
  });
});

// Real Electron, no playwright-core. Set SPANA_TEST_ELECTRON to an Electron binary, or install the
// "electron" package where this repo can resolve it; skipped otherwise.
const electronExe = process.env["SPANA_TEST_ELECTRON"] || resolveElectronExecutable();
describe.skipIf(!electronExe)("0.26 Electron over Direct CDP", () => {
  let electron: RawDriverService | undefined;
  const appDir = join(import.meta.dir, "fixtures", "electron-app");
  let pids: number[] = [];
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
    if (electron) await runEffectPromise(electron.killApp("")).catch(() => {});
  });

  test("drives the app window: tap, fill, assert, ARIA snapshot", async () => {
    const activeElectron = requireDriver(electron, "electron");
    const cfg = {
      parse: parseWebHierarchy,
      platform: "electron" as const,
      defaults: { timeout: 3_000 },
    };
    const app = createPromiseApp(activeElectron, "", cfg, undefined, { platform: "electron" });
    const expectApp = createPromiseExpect(activeElectron, cfg);
    await app.launch();
    await app.fill(byCss("#name"), "Ada");
    await app.tap({ text: "Greet" });
    await expectApp(byCss("#out")).toHaveText("Hello Ada");
    await expectApp(byCss("h1")).toMatchAriaSnapshot('- heading "Desktop app" [level=1]');
  });

  test("reports Electron and the real window size (no viewport override)", async () => {
    const info = await runEffectPromise(requireDriver(electron, "electron").getDeviceInfo);
    expect(info).toMatchObject({
      platform: "electron",
      driverType: "electron",
      screenWidth: 800,
      screenHeight: 600,
    });
  });

  test("resetFast clears storage and reloads the app page", async () => {
    const activeElectron = requireDriver(electron, "electron");
    expect(await runEffectPromise(activeElectron.evaluate("localStorage.getItem('k')"))).toBe("1");
    if (!activeElectron.resetFast) throw new Error("expected electron.resetFast");
    await runEffectPromise(activeElectron.resetFast());
    expect(await runEffectPromise(activeElectron.evaluate("localStorage.getItem('k')"))).toBeNull();
    expect(await runEffectPromise(activeElectron.evaluate("document.title"))).toBe(
      "Electron fixture",
    );
  });

  test("a second flow keeps the app window and its state reset rules", async () => {
    const activeElectron = requireDriver(electron, "electron");
    if (!activeElectron.beginFlow) throw new Error("expected electron.beginFlow");
    await runEffectPromise(activeElectron.beginFlow("second flow"));
    expect(await runEffectPromise(activeElectron.evaluate("document.title"))).toBe(
      "Electron fixture",
    );
    const app = createPromiseApp(
      activeElectron,
      "",
      { parse: parseWebHierarchy, platform: "electron" as const, defaults: { timeout: 3_000 } },
      undefined,
      { platform: "electron" },
    );
    await app.launch();
    await app.fill(byCss("#name"), "Bo");
    await app.tap({ text: "Greet" });
    expect(
      await runEffectPromise(activeElectron.evaluate("document.getElementById('out').textContent")),
    ).toBe("Hello Bo");
  });

  test("killApp stops the Electron process", async () => {
    expect(pids.length).toBeGreaterThan(0);
    expect(pids.some(isPidAlive)).toBe(true);
    await runEffectPromise(requireDriver(electron, "electron").killApp(""));
    expect(pids.filter(isPidAlive)).toEqual([]);
  });
});

describe.skipIf(!electronExe)("0.26 Electron attach over Direct CDP", () => {
  let proc: ElectronCdpProcess | undefined;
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
    if (!proc) throw new Error("expected Electron process");
    const rawVersion: unknown = await (await fetch(`${proc.endpoint}/json/version`)).json();
    const wsUrl = isRecord(rawVersion)
      ? asOptString(rawVersion["webSocketDebuggerUrl"])
      : undefined;
    if (!wsUrl) throw new Error("Expected webSocketDebuggerUrl in /json/version response");
    await verifyElectronAttach(proc.endpoint);
    await verifyElectronAttach(wsUrl);
    // Not ours to stop: the app still answers after both detaches.
    expect((await fetch(`${proc.endpoint}/json/version`)).ok).toBe(true);
  });
});

describe("3.39 a pinned shell launches as given", () => {
  const shell = findHeadlessShellExecutable();
  let pinned: DirectCdpBrowserHandle | undefined;
  let picked: DirectCdpBrowserHandle | undefined;
  let pinnedArgs = "";
  let pickedArgs = "";
  beforeAll(async () => {
    if (!shell) return;
    pinned = await launchDirectCdpBrowser({ headless: true, executablePath: shell });
    picked = await launchDirectCdpBrowser({ headless: true });
    pinnedArgs = argsOfPid(pinned.pid);
    pickedArgs = argsOfPid(picked.pid);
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
