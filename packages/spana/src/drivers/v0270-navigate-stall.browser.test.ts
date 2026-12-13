import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import http from "node:http";
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import { makeLightweightCdpDriver, type RawDriverService } from "../index.js";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "./cdp-browser.js";

// collie on chrome-headless-shell: a flow's next Page.navigate after a cross-port redirect
// sometimes got no reply at all (no request, no history entry) and openLink waited for the whole
// navigation timeout; a second Page.navigate committed at once. The proxy below reproduces "the
// browser never starts the navigation" by not passing that one Page.navigate on to Chrome.

describe("0.27.0: a navigation that never starts, or is superseded, is re-issued", () => {
  let server: http.Server;
  let base = "";
  const hits = new Map<string, number>();
  let browser: DirectCdpBrowserHandle | undefined;
  let proxy: ReturnType<typeof Bun.serve> | undefined;
  let dropped = 0;
  let superseded = 0;
  let driver: RawDriverService | undefined;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.set(req.url ?? "", (hits.get(req.url ?? "") ?? 0) + 1);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>${req.url}</title><h1>${req.url}</h1>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
    base = `http://127.0.0.1:${addr.port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    const upstreamUrl = browser.browserWsUrl;

    // Passes every CDP message through, except the first Page.navigate to a "/stall" URL.
    const targetBySession = new Map<string, string>();
    const attachRequests = new Map<number, string>();
    proxy = Bun.serve<{ upstream?: WebSocket; queue: string[] }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        return srv.upgrade(req, { data: { queue: [] } })
          ? undefined
          : new Response("ws only", { status: 400 });
      },
      websocket: {
        open(ws) {
          const upstream = new WebSocket(upstreamUrl);
          ws.data.upstream = upstream;
          upstream.addEventListener("open", () => {
            for (const m of ws.data.queue) upstream.send(m);
            ws.data.queue.length = 0;
          });
          upstream.addEventListener("message", (e) => {
            const text = String(e.data);
            const rawMsg: unknown = JSON.parse(text);
            const msg = isRecord(rawMsg) ? rawMsg : undefined;
            const id = asOptNumber(msg?.["id"]);
            const result = isRecord(msg?.["result"]) ? msg["result"] : undefined;
            const sessionId = asOptString(result?.["sessionId"]);
            const target = id !== undefined ? attachRequests.get(id) : undefined;
            if (target && sessionId) targetBySession.set(sessionId, target);
            ws.send(text);
          });
          upstream.addEventListener("close", () => ws.close());
        },
        message(ws, raw) {
          const text = String(raw);
          const rawMsg: unknown = JSON.parse(text);
          const msg = isRecord(rawMsg) ? rawMsg : undefined;
          const id = asOptNumber(msg?.["id"]);
          const method = asOptString(msg?.["method"]);
          const params = isRecord(msg?.["params"]) ? msg["params"] : undefined;
          const sessionId = asOptString(msg?.["sessionId"]);
          const targetId = asOptString(params?.["targetId"]);
          const url = asOptString(params?.["url"]);
          if (method === "Target.attachToTarget" && id !== undefined && targetId) {
            attachRequests.set(id, targetId);
          }
          // What collie's CDP log showed on the shell: our navigation starts, then the page's own
          // in-flight navigation commits (another loaderId), and Page.navigate gets no reply.
          if (method === "Page.navigate" && url?.includes("/super") && superseded === 0) {
            superseded++;
            const frameId = targetBySession.get(sessionId ?? "") ?? "unknown";
            const event = (evMethod: string, evParams: unknown) =>
              ws.send(JSON.stringify({ method: evMethod, params: evParams, sessionId }));
            event("Page.frameStartedNavigating", {
              frameId,
              url,
              loaderId: "OURS",
              navigationType: "differentDocument",
            });
            event("Page.frameNavigated", {
              frame: {
                id: frameId,
                loaderId: "OTHER",
                url: `${base}/first`,
                mimeType: "text/html",
              },
              type: "Navigation",
            });
            return;
          }
          if (method === "Page.navigate" && url?.includes("/stall") && dropped === 0) {
            dropped++;
            return;
          }
          const upstream = ws.data.upstream;
          if (!upstream) throw new Error("expected upstream websocket");
          if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
          else ws.data.queue.push(text);
        },
        close(ws) {
          ws.data.upstream?.close();
        },
      },
    });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: `ws://127.0.0.1:${proxy.port}/devtools/browser`,
        useBrowserContexts: true,
        navigationTimeout: 15_000,
      }),
    );
  });

  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    await proxy?.stop(true);
    if (browser) await browser.close().catch(() => {});
    server?.close();
  });

  test("openLink stops the load and navigates again instead of waiting for the timeout", async () => {
    if (!driver) throw new Error("expected driver");
    await runEffectPromise(driver.openLink(`${base}/first`));
    const started = performance.now();
    await runEffectPromise(driver.openLink(`${base}/stall`));
    const elapsed = performance.now() - started;
    bunExpect(dropped).toBe(1);
    bunExpect(hits.get("/stall")).toBe(1);
    bunExpect(await runEffectPromise(driver.evaluate<string>("location.pathname"))).toBe("/stall");
    // Re-issued after the 3 s stall window, far inside the 15 s navigation timeout.
    bunExpect(elapsed).toBeLessThan(8_000);
  });

  test("a slow server is not a stall: the navigation started, so it is not re-issued", async () => {
    const slow = http.createServer((req, res) => {
      hits.set(`slow${req.url}`, (hits.get(`slow${req.url}`) ?? 0) + 1);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><h1>slow</h1>");
      }, 3_400); // longer than the 3 s stall window
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", () => r()));
    try {
      const slowAddr = slow.address();
      if (!slowAddr || typeof slowAddr === "string") {
        throw new Error("Slow server failed to bind a TCP port");
      }
      const port = slowAddr.port;
      if (!driver) throw new Error("expected driver");
      await runEffectPromise(driver.openLink(`http://127.0.0.1:${port}/slow`));
      bunExpect(hits.get("slow/slow")).toBe(1);
    } finally {
      slow.close();
    }
  });
  test("openLink navigates again when the page's own navigation supersedes it", async () => {
    if (!driver) throw new Error("expected driver");
    await runEffectPromise(driver.openLink(`${base}/first`));
    const started = performance.now();
    await runEffectPromise(driver.openLink(`${base}/super`));
    const elapsed = performance.now() - started;
    bunExpect(superseded).toBe(1);
    bunExpect(hits.get("/super")).toBe(1);
    bunExpect(await runEffectPromise(driver.evaluate<string>("location.pathname"))).toBe("/super");
    // Re-issued once the superseding document is in (at most 2 s), not after the 15 s timeout.
    bunExpect(elapsed).toBeLessThan(4_500);
  });
});
