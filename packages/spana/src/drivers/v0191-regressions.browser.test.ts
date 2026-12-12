import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import http from "node:http";
import {
  byCss,
  byRole,
  createPromiseApp,
  createPromiseExpect,
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  within,
  type DirectCdpBrowserHandle,
  type RawDriverService,
} from "../index.js";
import { parseWebHierarchy } from "./playwright-parser.js";

const PAGES: Record<string, string> = {
  // Name from content of flex/inline-flex children (Bolagy's "Join as support" row button).
  "/accname-flex": `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <button id="b" style="display:flex;gap:8px"><span aria-hidden="true">CC</span><span>Carls Café AB</span><span class="hint">Join as support</span></button>
    <button id="r" style="display:inline-flex;gap:4px"><svg aria-hidden="true" width="8" height="8"></svg><span>1 reply</span><span>Last reply 12:34</span></button>
    <a id="l" href="#x" style="display:flex"><span>Activity</span><span class="badge">(3 unread)</span></a>
    <button id="g" style="display:grid"><span>Grid</span><span>cell</span></button>
    <button id="i"><b>Bold</b>face <span>split</span>ted</button>
  </body></html>`,

  // A fractional box: the click lands on its exact center (Playwright parity), not a rounded one.
  "/fractional-center": `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
    <button id="f" style="position:absolute;left:10.1px;top:20.1px;width:101.4px;height:21.4px"
      onpointerdown="window.__pt=[event.clientX,event.clientY]">Fractional</button>
  </body></html>`,

  // An <option>'s value is data, not text (Bolagy's voucher picker: value="voucher:<id>").
  "/option-value": `<!doctype html><html><head><meta charset="utf-8"></head><body>
    <select><option value="">No voucher</option><option value="voucher:01a2">A2 · Telia januari</option></select>
    <input type="submit" value="voucher: send" />
  </body></html>`,

  // A modal <dialog> rendered inside a short overflow:hidden box (Bolagy's Dialog lives in the
  // page tree): the box is above the button, but cannot clip a dialog in the top layer.
  "/dialog-in-clip": `<!doctype html><html><head><meta charset="utf-8"><style>
    .wrap { height: 40px; overflow: hidden; }
    dialog[open] { display: flex; flex-direction: column; overflow: hidden; }
    dialog .body { overflow: auto; }
  </style></head><body>
    <div class="wrap"><button id="open" onclick="document.getElementById('d').showModal()">Open</button>
      <dialog id="d" aria-labelledby="t"><h2 id="t">Invoice Klippning</h2>
        <div class="body"><div style="height:200px"></div>
          <button id="nc" onclick="document.body.dataset.clicked='yes'">New customer</button>
        </div>
      </dialog>
    </div>
  </body></html>`,
};

function startServer() {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolveServer) => {
    const server = http.createServer((req, res) => {
      const path = new URL(req.url || "/", "http://127.0.0.1").pathname;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGES[path] ?? "<html><body>Not found</body></html>");
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP AddressInfo");
      resolveServer({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
      });
    });
  });
}

describe("0.19.1 regressions — flex accname, option hasText, click point & top-layer dialog hit-test", () => {
  let server: { url: string; close: () => Promise<void> };
  let browser: DirectCdpBrowserHandle;
  let driver: RawDriverService;

  beforeAll(async () => {
    server = await startServer();
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        baseUrl: server.url,
        viewport: { width: 1280, height: 720 },
        useBrowserContexts: true,
      }),
    );
  }, 30_000);

  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (server) await server.close().catch(() => {});
  });

  const makeAppAndExpect = () => {
    const coordConfig = {
      parse: parseWebHierarchy,
      platform: "web" as const,
      defaults: { timeout: 3_000 },
    };
    const app = createPromiseApp(driver, server.url, coordConfig, undefined, { platform: "web" });
    const expect = createPromiseExpect(driver, coordConfig);
    return { app, expect };
  };

  test("byRole name joins flex/grid children with a space, inline children without", async () => {
    const { app, expect } = makeAppAndExpect();
    await app.openLink(`${server.url}/accname-flex`);

    bunExpect(await app.count(byRole("button", { name: "Carls Café AB Join as support" }))).toBe(1);
    bunExpect(await app.count(byRole("button", { name: "1 reply Last reply 12:34" }))).toBe(1);
    bunExpect(await app.count(byRole("link", { name: "Activity (3 unread)" }))).toBe(1);
    bunExpect(await app.count(byRole("button", { name: "Grid cell" }))).toBe(1);
    await expect(byCss("#i")).toHaveAccessibleName("Boldface splitted");
  });

  test("hasText matches an <option>'s text, never its value; a submit input still matches by value", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/option-value`);

    bunExpect(await app.count(byCss("option", { hasText: /voucher:/ }))).toBe(0);
    bunExpect(await app.count(byCss("option", { hasText: "Telia januari" }))).toBe(1);
    bunExpect(await app.count(byCss("input", { hasText: /voucher:/ }))).toBe(1);
  });

  test("tap clicks the exact (fractional) center of the target", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/fractional-center`);
    await app.tap(byRole("button", { name: "Fractional" }));

    const [x, y] = await app.evaluate<[number, number]>(`window.__pt`);
    bunExpect(x).toBeCloseTo(10.1 + 101.4 / 2, 1);
    bunExpect(y).toBeCloseTo(20.1 + 21.4 / 2, 1);
  });

  test("tap reaches a button in a modal <dialog> nested inside a small overflow:hidden box", async () => {
    const { app } = makeAppAndExpect();
    await app.openLink(`${server.url}/dialog-in-clip`);
    await app.tap(byCss("#open"));

    const dialog = byRole("dialog", { name: "Invoice Klippning" });
    await app.tap(within(dialog, byRole("button", { name: "New customer" })));
    bunExpect(await app.evaluate<string>(`document.body.dataset.clicked || ""`)).toBe("yes");
  });
});
