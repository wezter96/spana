import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
import type { NetworkCassetteConfig } from "../core/network-cassette.js";
import { parseWebHierarchy } from "./playwright-parser.js";

let port = 0;
let apiHits = 0;

// A cookie-session app: /api/login sets an HttpOnly sid, /api/me answers 401 without it, and
// /api/bin answers raw bytes (2.40).
const PAGE = `<!doctype html><body><p data-testid="me">-</p><p data-testid="bin">-</p><script>
  (async () => {
    await fetch("/api/login", { method: "POST", body: "ada" });
    const me = await fetch("/api/me");
    document.querySelector("[data-testid=me]").textContent = me.status + " " + (await me.text());
    const bin = new Uint8Array(await (await fetch("/api/bin", { method: "POST" })).arrayBuffer());
    document.querySelector("[data-testid=bin]").textContent = Array.from(bin, (b) => b.toString(16).padStart(2, "0")).join("");
  })();
</script></body>`;

function startServer() {
  return new Promise<{ url: string; close: () => void }>((resolve) => {
    const server = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path.startsWith("/api/")) apiHits++;
      if (path === "/api/login") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "set-cookie": "sid=s3cret; Path=/; HttpOnly",
        });
        return res.end("ok");
      }
      if (path === "/api/me") {
        const ok = /(^|; )sid=s3cret/.test(req.headers.cookie ?? "");
        res.writeHead(ok ? 200 : 401, { "content-type": "text/plain" });
        return res.end(ok ? "ada" : "no session");
      }
      if (path === "/api/bin") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(Buffer.from([0xff, 0x00, 0x80]));
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as { port: number }).port;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

describe("0.23 client feedback", () => {
  let server: { url: string; close: () => void };
  let browser: DirectCdpBrowserHandle;
  let driver: RawDriverService;
  let dir: string;

  beforeAll(async () => {
    server = await startServer();
    dir = mkdtempSync(join(tmpdir(), "spana-023-"));
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await Effect.runPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
      }),
    );
  });
  afterAll(async () => {
    if (driver) await Effect.runPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const run = (
    f: ReturnType<typeof flow>,
    extra: { networkCassette?: NetworkCassetteConfig } = {},
  ) =>
    executeFlow(f, driver, {
      appId: server.url,
      platform: "web",
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 3_000 },
      },
      artifactConfig: { outputDir: join(dir, "out"), captureOnFailure: false },
      ...extra,
    });

  test("a cassette records through the browser: cookies, Set-Cookie and bytes reach the page (2.40)", async () => {
    const session = flow("cassette session", async ({ expect }) => {
      await expect({ testID: "me" }).toHaveText("200 ada");
      await expect({ testID: "bin" }).toHaveText("ff0080");
    });
    const cassette: NetworkCassetteConfig = {
      mode: "record",
      match: "**/api/**",
      dir: join(dir, "c"),
    };
    const recorded = await run(session, { networkCassette: cassette });
    bunExpect(recorded.error?.message ?? "").toBe("");

    // On disk: no credentials, and the binary body as base64.
    const file = readdirSync(join(dir, "c"))[0]!;
    const text = readFileSync(join(dir, "c", file), "utf8");
    bunExpect(text).not.toContain("s3cret");
    bunExpect(text).toContain(Buffer.from([0xff, 0x00, 0x80]).toString("base64"));

    apiHits = 0;
    const replayed = await run(session, { networkCassette: { ...cassette, mode: "replay" } });
    bunExpect(replayed.error?.message ?? "").toBe("");
    bunExpect(apiHits).toBe(0);
  });

  test("route.fetch() goes through the browser: it keeps the page's cookies (2.40)", async () => {
    const edited = flow("route fetch edit", async ({ app, expect }) => {
      await app.route("**/api/me", async (route) => {
        const res = await route.fetch();
        await route.fulfill({ status: res.status, body: `${await res.body!()}!` });
      });
      await app.reload();
      await expect({ testID: "me" }).toHaveText("200 ada!");
      await app.unroute("**/api/me");
    });
    const res = await run(edited);
    bunExpect(res.error?.message ?? "").toBe("");
  });
});
