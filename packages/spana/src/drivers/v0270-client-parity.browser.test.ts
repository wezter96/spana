import { secret } from "../api/agent-fixture.js";
import { createPromiseExpect } from "../api/expect.js";
import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { byCss, byRole } from "../schemas/selector.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

/** The DOM element a page function receives (the test's tsconfig has no DOM lib). */
type PageElement = { id: string; textContent: string | null };

// Gaps the client migrations (Bolagy's spana-compat.ts, wez's spana-browser.mjs) shimmed around.

const UPLOAD_PAGE = `<!doctype html><body>
  <label id="wrap">Attach receipt <input type="file" id="f1" style="display:none"></label>
  <label for="f2" id="lab-for">Choose avatar</label><input type="file" id="f2" hidden>
  <div id="dropzone">Drop files here <input type="file" id="f3" style="display:none"></div>
  <button id="pick">Upload document</button><input type="file" id="f4" hidden>
  <button id="nothing">Does nothing</button>
  <script>
    window.__got = {};
    for (const input of document.querySelectorAll("input[type=file]")) {
      input.addEventListener("change", () => {
        window.__got[input.id] = Array.from(input.files).map((f) => f.name + ":" + f.type).join(",");
      });
    }
    document.getElementById("pick").addEventListener("click", () => document.getElementById("f4").click());
  </script>
</body>`;

// A dropdown that closes when the page scrolls (react-aria / MUI style), with a list whose sticky
// footer covers "Item 4" although the item is inside the viewport.
const POPOVER_PAGE = `<!doctype html><body style="margin:0;height:3000px">
  <div style="height:520px"></div>
  <div id="pop" style="position:absolute;top:520px;left:10px;width:220px;border:1px solid #888;background:#fff">
    <div id="list" style="height:120px;overflow:auto">
      ${[1, 2, 3, 4, 5, 6, 7, 8]
        .map(
          (i) =>
            `<button style="display:block;height:30px;width:100%" onclick="window.__picked='Item ${i}'">Item ${i}</button>`,
        )
        .join("")}
      <div style="position:sticky;bottom:0;height:40px;background:#eee">Footer</div>
    </div>
  </div>
  <script>
    window.__closed = 0;
    window.addEventListener("scroll", () => {
      window.__closed++;
      document.getElementById("pop").remove();
    });
  </script>
</body>`;

const ROLES_PAGE = `<!doctype html><body>
  <input type="checkbox" aria-label="Newsletter" checked>
  <input type="checkbox" aria-label="Terms">
  <div role="checkbox" aria-checked="true" aria-label="Fancy" tabindex="0">x</div>
  <select aria-label="Size" size="2"><option>S</option><option selected>M</option></select>
  <div role="tablist"><button role="tab" aria-selected="true">Tab A</button><button role="tab" aria-selected="false">Tab B</button></div>
  <button aria-expanded="true">Menu open</button>
  <button aria-expanded="false">Menu closed</button>
  <button>Plain</button>
  <button disabled>Save</button>
  <div aria-disabled="true"><button>Nested</button></div>
  <button>Enabled</button>
</body>`;

const NETWORK_PAGE = `<!doctype html><body>Network parity</body>`;

const SETTLE_PAGE = `<!doctype html><body><img id="slow" src="/slow-image" alt="slow"></body>`;

const EVAL_PAGE = `<!doctype html><body>
  <ul><li class="row" id="r1">First</li><li class="row" id="r2">Second</li><li class="row" id="r3" hidden>Third</li></ul>
  <input id="k">
  <script>
    window.__keys = [];
    document.getElementById("k").addEventListener("keydown", (e) => {
      window.__keys.push(e.key + (e.ctrlKey ? "+ctrl" : "") + (e.shiftKey ? "+shift" : ""));
    });
    setTimeout(() => {
      const late = document.createElement("p");
      late.id = "late";
      late.textContent = "late";
      document.body.append(late);
    }, 300);
    setTimeout(() => history.pushState({}, "", "/eval?step=2"), 200);
  </script>
</body>`;

let server: http.Server;
let base = "";
let browser: DirectCdpBrowserHandle;
let cdpDriver: RawDriverService;
let pwDriver: RawDriverService;
let tmpDir: string;
let samplePath: string;
let apiDataRequests = 0;
let assetRequests = 0;
let slowImageRequested: Promise<void>;
let markSlowImageRequested!: () => void;
let releaseSlowImage!: () => void;
let slowImageRelease: Promise<void>;

function resetSlowImageGate(): void {
  slowImageRequested = new Promise<void>((resolve) => {
    markSlowImageRequested = resolve;
  });
  slowImageRelease = new Promise<void>((resolve) => {
    releaseSlowImage = resolve;
  });
}

resetSlowImageGate();

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "spana-026-"));
  samplePath = join(tmpDir, "hello.txt");
  writeFileSync(samplePath, "hello", "utf8");
  server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/data") {
      apiDataRequests++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ source: "real" }));
      return;
    }
    if (path === "/asset.js") {
      assetRequests++;
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end("window.__assetLoaded = true");
      return;
    }
    if (path === "/slow-image") {
      markSlowImageRequested();
      void slowImageRelease.then(() => {
        res.writeHead(200, { "content-type": "image/gif" });
        res.end(Buffer.from("R0lGODlhAQABAAAAACw=", "base64"));
      });
      return;
    }
    const page =
      {
        "/upload": UPLOAD_PAGE,
        "/popover": POPOVER_PAGE,
        "/roles": ROLES_PAGE,
        "/network": NETWORK_PAGE,
        "/settle": SETTLE_PAGE,
      }[path] ?? EVAL_PAGE;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  base = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  cdpDriver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
    }),
  );
  pwDriver = await runEffectPromise(
    makePlaywrightDriver({ headless: true, baseUrl: base, waitUntil: "domcontentloaded" }),
  );
}, 30_000);

afterAll(async () => {
  if (cdpDriver) await runEffectPromise(cdpDriver.killApp("")).catch(() => {});
  if (pwDriver) await runEffectPromise(pwDriver.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
}, 20_000);

const appFor = (driver: RawDriverService): PromiseApp =>
  createPromiseApp(
    driver,
    base,
    { parse: parseWebHierarchy, platform: "web", defaults: { timeout: 3_000, platform: "web" } },
    undefined,
    { platform: "web" },
  );

const engines = [
  ["Direct CDP", () => cdpDriver],
  ["Playwright", () => pwDriver],
] as const;

describe.each(engines)("browser diagnostics — %s", (_name, driver) => {
  test("watch excludes prior logs and masks secrets in logs, errors and assertions", async () => {
    const app = appFor(driver());
    const check = createPromiseExpect(driver(), { parse: parseWebHierarchy, platform: "web" });
    await app.openLink(base + "/upload");
    await app.evaluate("console.log('before')");
    const watch = app.watch();
    const value = secret("fixture-credential").reveal();
    await app.evaluate(
      `console.error("after " + ${JSON.stringify(value)}); setTimeout(() => { throw new Error(${JSON.stringify(value)}) }, 0); true`,
    );
    await check.poll(() => watch.getJSErrors().length).toBe(1);
    await check.toHaveConsoleLog("after ***", watch);
    expect(watch.getConsoleLogs().some((log) => log.text === "before")).toBe(false);
    expect(JSON.stringify([await app.getConsoleLogs(), await app.getJSErrors()])).not.toContain(
      value,
    );
    for (const failure of [
      () => check.noJSErrors(watch),
      () => check.noConsoleErrors(watch),
      () => check.toHaveConsoleLog(value, watch),
    ]) {
      const message = await rejectionOf(failure());
      expect(message).toContain("***");
      expect(message).not.toContain(value);
    }
  });
});

describe.each(engines)(
  "uploadFile resolves labels, wrappers and buttons (3a) — %s",
  (_name, driver) => {
    test("a <label> around a hidden file input sets the files on the input", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/upload`);
      await app.uploadFile({ text: "Attach receipt" }, samplePath);
      expect(await app.evaluate<string>("window.__got.f1 || ''")).toBe("hello.txt:text/plain");
    });

    test("a <label for> resolves to its control", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/upload`);
      await app.uploadFile(byCss("#lab-for"), samplePath);
      expect(await app.evaluate<string>("window.__got.f2 || ''")).toBe("hello.txt:text/plain");
    });

    test("a dropzone wrapper resolves to the file input inside it", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/upload`);
      await app.uploadFile(byCss("#dropzone"), samplePath);
      expect(await app.evaluate<string>("window.__got.f3 || ''")).toBe("hello.txt:text/plain");
    });

    test("a button that opens a hidden input fills the file chooser it opens", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/upload`);
      await app.uploadFile(byRole("button", { name: "Upload document" }), samplePath);
      expect(await app.evaluate<string>("window.__got.f4 || ''")).toBe("hello.txt:text/plain");
    });

    test("an in-memory file keeps its name and type through the file chooser", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/upload`);
      await app.uploadFile(byRole("button", { name: "Upload document" }), {
        name: "notes.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# hi"),
      });
      expect(await app.evaluate<string>("window.__got.f4 || ''")).toBe("notes.md:text/markdown");
    });

    test("a target that is no file input and opens no chooser fails with a clear error", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/upload`);
      const message = await rejectionOf(app.uploadFile(byCss("#nothing"), samplePath));
      expect(message).toMatch(/file chooser|filechooser/i);
    });
  },
);

describe("scroll-to-unobscure keeps a scroll-closing popover open (3b)", () => {
  test("an in-viewport item under a sticky footer is scrolled within its list only", async () => {
    const app = appFor(cdpDriver);
    await app.openLink(`${base}/popover`);
    await app.tap(byRole("button", { name: "Item 4" }));
    expect(await app.evaluate<string>("window.__picked || ''")).toBe("Item 4");
    expect(await app.evaluate<number>("window.__closed")).toBe(0);
    expect(await app.evaluate<number>("window.scrollY")).toBe(0);
    expect(await app.evaluate<number>("document.getElementById('list').scrollTop")).toBeGreaterThan(
      0,
    );
  });
});

describe.each(engines)(
  "byRole state options checked / selected / expanded / disabled — %s",
  (_name, driver) => {
    test("each state filters like Playwright's getByRole", async () => {
      const app = appFor(driver());
      await app.openLink(`${base}/roles`);
      expect(await app.count(byRole("checkbox", { checked: true }))).toBe(2);
      expect(await app.count(byRole("checkbox", { checked: false }))).toBe(1);
      expect(await app.getText(byRole("option", { selected: true }))).toBe("M");
      expect(await app.getText(byRole("tab", { selected: true }))).toBe("Tab A");
      expect(await app.count(byRole("button", { expanded: true }))).toBe(1);
      expect(await app.count(byRole("button", { expanded: false }))).toBe(1);
      expect(await app.count(byRole("button", { disabled: true }))).toBe(2);
      expect(await app.count(byRole("button", { disabled: false }))).toBe(4);
      expect(await app.count(byRole("button", { name: "Nested", disabled: true }))).toBe(1);
    });
  },
);

describe.each(engines)("$eval / $$eval and waitForURL predicates — %s", (_name, driver) => {
  test("$eval runs on the first match, $$eval on all (hidden ones included)", async () => {
    const app = appFor(driver());
    await app.openLink(`${base}/eval`);
    expect(await app.$eval(byCss("li.row"), (el: PageElement) => el.textContent)).toBe("First");
    expect(
      await app.$eval(byCss("li.row"), (el: PageElement, suffix: string) => el.id + suffix, "-x"),
    ).toBe("r1-x");
    expect(
      await app.$$eval(byCss("li.row"), (els: PageElement[]) => els.map((e) => e.textContent)),
    ).toEqual(["First", "Second", "Third"]);
    expect(await app.$$eval(byCss(".nope"), (els: PageElement[]) => els.length)).toBe(0);
    expect(await app.$eval(byCss("li.row"), async (el: PageElement) => el.id.length)).toBe(2);
  });

  test("$eval waits for the element to attach and fails clearly when it never does", async () => {
    const app = appFor(driver());
    await app.openLink(`${base}/eval`);
    expect(await app.$eval(byCss("#late"), (el: PageElement) => el.textContent)).toBe("late");
    const message = await rejectionOf(
      app.$eval(byCss("#never"), (el: PageElement) => el.id, undefined, { timeout: 200 }),
    );
    expect(message).toContain("no element matches");
  });

  test("waitForURL and expect.toHaveURL take a (url: URL) => boolean predicate", async () => {
    const app = appFor(driver());
    await app.openLink(`${base}/eval`);
    await app.waitForURL((url) => url.searchParams.get("step") === "2");
    expect(await app.url()).toContain("/eval?step=2");
    const message = await rejectionOf(
      app.waitForURL((url) => url.pathname === "/elsewhere", { timeout: 200 }),
    );
    expect(message).toContain("matching the predicate");
  });
});

describe.each(engines)("storage, network, and navigation parity — %s", (_name, driver) => {
  test("injects and clears local, session, and cookie storage", async () => {
    const app = appFor(driver());
    await app.openLink(`${base}/network`);

    await app.setStorage({
      localStorage: { "parity-token": "local" },
      sessionStorage: { "parity-step": "session" },
      cookies: [{ name: "parity-auth", value: "cookie" }],
    });
    expect(
      await app.evaluate<(string | null)[]>(`[
        window.localStorage.getItem('parity-token'),
        window.sessionStorage.getItem('parity-step'),
        document.cookie
      ]`),
    ).toEqual(["local", "session", expect.stringContaining("parity-auth=cookie")]);

    await app.clearStorage({ localStorage: true, sessionStorage: true, cookies: true });
    expect(
      await app.evaluate<(string | null)[]>(`[
        window.localStorage.getItem('parity-token'),
        window.sessionStorage.getItem('parity-step')
      ]`),
    ).toEqual([null, null]);
    expect(await app.evaluate<string>(`document.cookie`)).not.toContain("parity-auth=");
  });

  test("clears cookies written with a custom path", async () => {
    const app = appFor(driver());
    await app.openLink(`${base}/nested/path`);
    await app.setStorage({
      cookies: [{ name: "path-scoped", value: "cookie", path: "/nested" }],
    });
    expect(await app.evaluate<string>(`document.cookie`)).toContain("path-scoped=cookie");

    await app.clearStorage({ cookies: true });
    expect(await app.evaluate<string>(`document.cookie`)).not.toContain("path-scoped=");
  });

  test("clears only cookies visible to the current site", async () => {
    const raw = driver();
    if (!raw.setCookies || !raw.getCookies) throw new Error("Expected driver cookie methods");
    const app = appFor(raw);
    await runEffectPromise(
      raw.setCookies([
        { name: "unrelated-site", value: "cookie", domain: "example.com", path: "/" },
      ]),
    );
    await app.openLink(`${base}/network`);
    await app.setStorage({ cookies: [{ name: "current-site", value: "cookie" }] });

    await app.clearStorage({ cookies: true });

    const cookies = await runEffectPromise(raw.getCookies());
    expect(cookies.some((cookie) => cookie.name === "unrelated-site")).toBe(true);
    expect(cookies.some((cookie) => cookie.name === "current-site")).toBe(false);
  });

  test("clears storage without a document cookie origin", async () => {
    const app = appFor(driver());
    await app.openLink("about:blank");

    await app.clearStorage({ localStorage: true, sessionStorage: true, cookies: true });
  });

  test("mocks fetch responses and blocks subresources before they reach the server", async () => {
    const app = appFor(driver());
    apiDataRequests = 0;
    assetRequests = 0;
    await app.openLink(`${base}/network`);
    try {
      await app.mockNetwork("**/api/data", { status: 201, json: { source: "mock" } });
      expect(
        await app.evaluate<{ source: string }>(`fetch('/api/data').then((r) => r.json())`),
      ).toEqual({
        source: "mock",
      });
      expect(apiDataRequests).toBe(0);

      await app.blockNetwork(/asset\.js/);
      expect(
        await app.evaluate<string>(`new Promise((resolve) => {
          const script = document.createElement('script');
          script.src = '/asset.js';
          script.onload = () => resolve('loaded');
          script.onerror = () => resolve('blocked');
          document.head.append(script);
        })`),
      ).toBe("blocked");
      expect(assetRequests).toBe(0);
    } finally {
      await app.clearNetworkMocks().catch(() => {});
    }
  });

  test("waitForLoadState waits for a held subresource after domcontentloaded navigation", async () => {
    const app = appFor(driver());
    resetSlowImageGate();
    const openPromise = app.openLink(`${base}/settle`);
    await slowImageRequested;
    await openPromise;

    let loadSettled = false;
    const loadPromise = app.waitForLoadState("load").then(() => {
      loadSettled = true;
    });
    try {
      await Promise.resolve();
      expect(loadSettled).toBe(false);
      releaseSlowImage();
      await loadPromise;
      expect(await app.evaluate<boolean>(`document.getElementById('slow').complete`)).toBe(true);
    } finally {
      releaseSlowImage();
    }
  });
});

describe("key combos on Direct CDP", () => {
  test("Shift types the shifted character and Control++ presses '+'", async () => {
    const app = appFor(cdpDriver);
    await app.openLink(`${base}/eval`);
    await app.tap(byCss("#k"));
    await app.pressKey("Shift+a");
    await app.pressKey("Shift+1");
    await app.pressKey("Shift+Comma");
    await app.pressKey("Control++");
    expect(await app.evaluate<string>("document.getElementById('k').value")).toBe("A!<");
    expect(await app.evaluate<string[]>("window.__keys")).toEqual([
      "A+shift",
      "!+shift",
      "<+shift",
      "++ctrl",
    ]);
  });
});
