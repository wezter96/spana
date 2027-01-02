import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import {
  buildDomFillScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForMatchScript,
  buildDomWaitForSelectorScript,
} from "../channels/dom-channel-wait-scripts.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { createCdpApp, type DirectCdpAppHandle } from "./cdp-embed.js";

const PAGES: Record<string, string> = {
  "/shown": `<!doctype html><body><p data-testid="card">Paid<script>self.data = ["Order sent"]</script></p>
    <noscript>Turn on scripts</noscript><style>/* Blue theme */</style>
    <script>self.more = "Order sent"</script></body>`,
  "/names": `<!doctype html><body><button id="plain">Save</button><button id="other">Cancel</button>
    <button id="labelled" aria-label="Archive">x</button><button id="titled" title="Print"></button>
    <label for="tagged">Upload</label><button id="tagged">y</button>
    <button id="nested"><b>Send</b> now</button><button id="hidden" style="display:none">Secret</button></body>`,
  "/late": `<!doctype html><body><p id="going">Loading</p><p data-testid="state">old</p><script>
    setTimeout(() => {
      document.getElementById("going").remove();
      document.querySelector("[data-testid=state]").textContent = "new";
      document.body.append(Object.assign(document.createElement("button"), { textContent: "Ready" }));
      document.body.append(Object.assign(document.createElement("input"), { id: "email" }));
    }, 400);
  </script></body>`,
  // Every document-wide scan costs 5 ms here, and the page renders 60 times in a row.
  "/busy": `<!doctype html><head><script>
    self.looks = 0;
    const scan = Document.prototype.querySelectorAll;
    Document.prototype.querySelectorAll = function (css) {
      if (css.startsWith("button,")) { self.looks++; const end = performance.now() + 5; while (performance.now() < end); }
      return scan.call(this, css);
    };
    self.start = () => {
      const { port1, port2 } = new MessageChannel();
      let left = 60;
      port1.onmessage = () => {
        document.getElementById("tick").textContent = String(left);
        if (--left > 0) return port2.postMessage(0);
        document.body.append(Object.assign(document.createElement("button"), { textContent: "Ready" }));
      };
      setTimeout(() => port2.postMessage(0), 50);
    };
  </script></head><body><i id="tick"></i></body>`,
};

describe("what a look at the page sees and costs", () => {
  let server: Server;
  let page: DirectCdpAppHandle;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(PAGES[req.url ?? ""] ?? "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    page = await createCdpApp({ baseUrl: `http://127.0.0.1:${port}` });
  });

  afterAll(async () => {
    await page.close();
    server.close();
  });

  test("text in an inline script, style or noscript is not text of the page", async () => {
    await page.app.openLink("/shown");
    await page.expect({ text: "Paid", exact: true }).toBeVisible({ timeout: 2000 });
    await page.expect({ testID: "card" }).toHaveText("Paid", { timeout: 2000 });
    await page.expect({ testID: "card", hasNotText: "Order sent" }).toBeVisible({ timeout: 2000 });
    for (const text of ["Order sent", "Turn on scripts", "Blue theme", /Order s/]) {
      expect(await rejectionOf(page.expect({ text }).toBeVisible({ timeout: 100 }))).toContain(
        "not found",
      );
    }
    expect(
      await rejectionOf(
        page.expect({ testID: "card", hasText: "Order sent" }).toBeVisible({ timeout: 100 }),
      ),
    ).toContain("not found");
  });

  test("a role name is found wherever the name comes from", async () => {
    await page.app.openLink("/names");
    const idOf = async (name: string | RegExp) =>
      (await page.app.getAttribute({ role: "button", name }, "id")) ?? undefined;
    expect(await idOf("Save")).toBe("plain");
    expect(await idOf(/^canc/i)).toBe("other");
    expect(await idOf("Archive")).toBe("labelled");
    expect(await idOf("Print")).toBe("titled");
    expect(await idOf("Upload")).toBe("tagged");
    expect(await idOf("Send now")).toBe("nested");
    expect(
      await rejectionOf(
        page.expect({ role: "button", name: "Secret" }).toBeVisible({ timeout: 100 }),
      ),
    ).toContain("not found");
  });

  test("the scripts for channels without our page runtime wait for a later change", async () => {
    await page.app.openLink("/late");
    const opts = { timeoutMs: 5000 };
    const results = await Promise.all([
      page.app.evaluate(buildDomWaitForSelectorScript({ role: "button", name: "Ready" }, opts)),
      page.app.evaluate(buildDomWaitForHiddenScript({ text: "Loading" }, opts)),
      page.app.evaluate(
        buildDomWaitForMatchScript({ testID: "state" }, { ...opts, kind: "text", expected: "new" }),
      ),
      page.app.evaluate(buildDomFillScript({ css: "#email" }, "a@b.se", opts)),
    ]);
    expect(results).toMatchObject([[{ text: "Ready" }], true, { matched: true }, true]);
  });

  test("a costly wait leaves a rendering page most of its time and still sees the last change", async () => {
    await page.app.openLink("/busy");
    await page.app.evaluate("self.start()");
    await page.expect({ role: "button", name: "Ready" }).toBeVisible({ timeout: 10_000 });
    // One look per render would be 60 or more.
    expect(Number(await page.app.evaluate("self.looks"))).toBeLessThan(30);
  });
});
