import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import http, { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEffectPromise } from "../effect/runtime.js";
import { CdpDomChannel } from "../channels/cdp-client.js";
import {
  compareRgbaNative,
  flow,
  isNativeAcceleratorActive,
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  startSharedFlowQueueServer,
  type DirectCdpBrowserHandle,
  type RawDriverService,
} from "../index.js";
import { buildDirectChromiumLaunchArgs } from "./cdp-browser.js";
import { executeFlow } from "../core/engine.js";
import { isRecord } from "../core/type-guards.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { buildWdaNativePredicate } from "./wda/driver.js";
import { buildUiAutomator2Locator, createUiAutomator2Driver } from "./uiautomator2/driver.js";
import { stateSnapshots } from "../api/state-snapshot.js";

describe("Direct CDP hot-path, hydrated soft-reset, native queries, and shared snapshots", () => {
  test("buildDirectChromiumLaunchArgs preserves headless vsync pacing for view-transition fidelity", () => {
    const headlessArgs = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/spana-vsync-headless",
      headless: true,
    });
    expect(headlessArgs).not.toContain("--disable-frame-rate-limit");
    expect(headlessArgs).not.toContain("--disable-gpu-vsync");
  });

  test("buildWdaNativePredicate maps ordinary iOS selectors while falling back on composite ones", () => {
    expect(buildWdaNativePredicate({ testID: "login-btn" })).toBe("name == 'login-btn'");
    expect(buildWdaNativePredicate({ accessibilityLabel: "Email" })).toBe("label == 'Email'");
    expect(buildWdaNativePredicate({ text: "Sign in", exact: true })).toBe(
      "label == 'Sign in' OR value == 'Sign in'",
    );
    expect(buildWdaNativePredicate({ text: "Sign" })).toBe(
      "label CONTAINS 'Sign' OR value CONTAINS 'Sign'",
    );
    expect(buildWdaNativePredicate({ text: /Sign/ })).toBeNull();
    expect(buildWdaNativePredicate({ testID: "btn", within: { testID: "modal" } })).toBeNull();
  });

  test("UiAutomator2 findNativeElement resolves in 1-2 RTTs without calling /source", async () => {
    expect(buildUiAutomator2Locator({ testID: "email" })).toEqual({
      strategy: "id",
      value: "email",
    });
    expect(buildUiAutomator2Locator({ accessibilityLabel: "Submit" })).toEqual({
      strategy: "accessibility id",
      value: "Submit",
    });
    expect(buildUiAutomator2Locator({ text: "Save", exact: true })).toEqual({
      strategy: "-android uiautomator",
      value: 'new UiSelector().text("Save")',
    });

    const seenPaths: string[] = [];
    const server = createServer((req, res) => {
      const url = req.url ?? "";
      seenPaths.push(`${req.method} ${url}`);
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        const parsedBody: unknown = bodyStr ? JSON.parse(bodyStr) : {};
        const body = isRecord(parsedBody) ? parsedBody : {};
        res.setHeader("content-type", "application/json");
        if (url === "/session") {
          res.end(JSON.stringify({ sessionId: "ua2-fast", value: {} }));
        } else if (url === "/session/ua2-fast/elements") {
          if (body["selector"] === "missing-id") {
            res.end(JSON.stringify({ value: [] }));
          } else {
            res.end(JSON.stringify({ value: [{ "element-6066-11e4-a52e-4f735466cecf": "el-1" }] }));
          }
        } else if (url === "/session/ua2-fast/element/el-1/rect") {
          res.end(JSON.stringify({ value: { x: 10, y: 20, width: 120, height: 48 } }));
        } else if (url === "/session/ua2-fast/element/el-1/text") {
          res.end(JSON.stringify({ value: "Continue" }));
        } else if (url === "/session/ua2-fast/element/el-1/attribute/content-desc") {
          res.end(JSON.stringify({ value: "Continue button" }));
        } else if (url === "/session/ua2-fast/element/el-1/attribute/resource-id") {
          res.end(JSON.stringify({ value: "continue-btn" }));
        } else if (url === "/session/ua2-fast/element/el-1/attribute/class") {
          res.end(JSON.stringify({ value: "android.widget.Button" }));
        } else if (url === "/session/ua2-fast/element/el-1/attribute/clickable") {
          res.end(JSON.stringify({ value: "true" }));
        } else if (url === "/session/ua2-fast/element/el-1/enabled") {
          res.end(JSON.stringify({ value: true }));
        } else if (url === "/session/ua2-fast/element/el-1/displayed") {
          res.end(JSON.stringify({ value: true }));
        } else {
          res.statusCode = 404;
          res.end(JSON.stringify({ value: { error: "not found" } }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    try {
      const driver = await runEffectPromise(
        createUiAutomator2Driver("127.0.0.1", addr.port, "emu-1", "com.acme.app", {
          enableWebViewCdp: false,
        }),
      );
      const findNativeElement = driver.findNativeElement;
      if (!findNativeElement) throw new Error("Expected findNativeElement");
      const found = await runEffectPromise(findNativeElement({ testID: "continue-btn" }));
      expect(found?.id).toBe("continue-btn");
      expect(found?.text).toBe("Continue");
      expect(found?.clickable).toBe(true);
      expect(found?.bounds).toEqual({ x: 10, y: 20, width: 120, height: 48 });

      const missed = await runEffectPromise(findNativeElement({ testID: "missing-id" }));
      expect(missed).toBeNull();
      expect(seenPaths.some((p) => p.includes("/source"))).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("compareRgbaNative compares raw RGBA buffers with zero PNG encode on pass and diff PNG on mismatch", () => {
    if (!isNativeAcceleratorActive()) return;
    const w = 16;
    const h = 16;
    const a = new Uint8Array(w * h * 4);
    const b = new Uint8Array(w * h * 4);
    for (let i = 0; i < a.length; i += 4) {
      a[i] = 40;
      a[i + 1] = 120;
      a[i + 2] = 200;
      a[i + 3] = 255;
      b[i] = 40;
      b[i + 1] = 120;
      b[i + 2] = 200;
      b[i + 3] = 255;
    }
    const pass = compareRgbaNative(w, h, a, w, h, b, 0.1, 0, false);
    expect(pass?.match).toBe(true);
    expect(pass?.diffPixelCount).toBe(0);
    expect(pass?.diffImage).toBeUndefined();

    // Flip 4 pixels
    for (let p = 0; p < 4; p++) {
      b[p * 4] = 255;
      b[p * 4 + 1] = 0;
      b[p * 4 + 2] = 0;
    }
    const fail = compareRgbaNative(w, h, a, w, h, b, 0.1, 0, false);
    expect(fail?.match).toBe(false);
    expect(fail?.diffPixelCount).toBe(4);
    // Valid PNG magic bytes
    expect(fail?.diffImage?.[0]).toBe(0x89);
    expect(fail?.diffImage?.[1]).toBe(0x50);
  });

  test("shared queue server coalesces cross-process app.snapshot() acquire/put/delete", async () => {
    const queue = await startSharedFlowQueueServer(["f1"]);
    try {
      const firstRaw: unknown = await (
        await fetch(`${queue.url}/snapshot/acquire`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "auth-admin" }),
        })
      ).json();
      expect(isRecord(firstRaw) ? firstRaw["status"] : undefined).toBe("create");

      // Second process acquires concurrently and blocks until first puts
      const secondPromise = fetch(`${queue.url}/snapshot/acquire`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "auth-admin" }),
      }).then((r): Promise<unknown> => r.json());

      await fetch(`${queue.url}/snapshot/put`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: "auth-admin",
          snapshot: { origin: "http://127.0.0.1:3000" },
        }),
      });

      const secondRaw = await secondPromise;
      expect(isRecord(secondRaw) ? secondRaw["status"] : undefined).toBe("hit");
      const snap =
        isRecord(secondRaw) && isRecord(secondRaw["snapshot"]) ? secondRaw["snapshot"] : undefined;
      expect(snap?.["origin"]).toBe("http://127.0.0.1:3000");

      await fetch(`${queue.url}/snapshot/delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "auth-admin" }),
      });
      const thirdRaw: unknown = await (
        await fetch(`${queue.url}/snapshot/acquire`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "auth-admin" }),
        })
      ).json();
      expect(isRecord(thirdRaw) ? thirdRaw["status"] : undefined).toBe("create");
    } finally {
      stateSnapshots.clear();
      await queue.close();
    }
  });
});

describe("hydrated SPA soft-reset mode & adaptive fill/navigation guards (live Chromium)", () => {
  let server: http.Server;
  let baseUrl = "";
  let browser: DirectCdpBrowserHandle;
  let driver: RawDriverService;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/next") {
        res.end(`<!doctype html><body><p data-testid="next-ok">Next Page</p></body>`);
        return;
      }
      res.end(`<!doctype html><body>
        <div id="root"></div>
        <script>
          window.__bootCount = (window.__bootCount || 0) + 1;
          function render(route) {
            const root = document.getElementById("root");
            if (route === "/done") {
              root.innerHTML = '<h1 data-testid="done">Done</h1>';
              return;
            }
            root.innerHTML =
              '<input data-testid="email" />' +
              '<input data-testid="tricky" />' +
              '<button data-testid="save">Save</button>' +
              '<div data-testid="out"></div>' +
              '<a data-testid="nav-link" href="/next">Go Next</a>';
            let resetOnce = false;
            const tricky = document.querySelector('[data-testid="tricky"]');
            tricky.addEventListener("input", () => {
              if (!resetOnce && tricky.value === "Remount Safe") {
                resetOnce = true;
                setTimeout(() => { tricky.value = ""; }, 2);
              }
            });
            document.querySelector('[data-testid="save"]').onclick = () => {
              localStorage.setItem("dirty", "1");
              document.cookie = "session=leaked; path=/";
              document.querySelector('[data-testid="out"]').textContent =
                document.querySelector('[data-testid="email"]').value + "|" + tricky.value;
            };
          }
          window.__spanaReset = () => {
            history.replaceState(null, "", "/");
            render("/");
          };
          render("/");
        </script>
      </body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
        contextIsolation: "hydrated",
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
      appId: baseUrl,
      platform: "web",
      autoLaunch: true,
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 5_000 },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-hydrated-${process.pid}`),
        captureOnFailure: false,
      },
    });

  test("keeps JS runtime hydrated across flows, wipes storage/cookies, and catches 2 ms async fill resets", async () => {
    const f1 = flow("hydrated-1", async ({ app, expect: ex }) => {
      await app.fill({ testID: "email" }, "a@b.com");
      await app.fill({ testID: "tricky" }, "Remount Safe");
      await app.tap({ testID: "save" });
      await ex({ testID: "out" }).toHaveText("a@b.com|Remount Safe");
      expect(await app.evaluate<number>("window.__bootCount")).toBe(1);
    });
    const r1 = await run(f1);
    expect(r1.error?.message ?? "").toBe("");

    // Flow 2: autoLaunch skips full reload (window.__bootCount stays 1!), but storage & cookies are clean!
    const f2 = flow("hydrated-2", async ({ app, expect: ex }) => {
      expect(await app.evaluate<number>("window.__bootCount")).toBe(1);
      expect(await app.evaluate<string | null>('localStorage.getItem("dirty")')).toBeNull();
      expect(await app.evaluate<string>("document.cookie")).toBe("");
      await ex({ testID: "out" }).toHaveText("");
      await app.tap({ testID: "nav-link" });
      await ex({ testID: "next-ok" }).toHaveText("Next Page");
    });
    const r2 = await run(f2);
    expect(r2.error?.message ?? "").toBe("");
  });
});

describe("explicit-frame routing, pipelined taps, landed tap reports and hot-cache isolation (live Chromium)", () => {
  let server: http.Server;
  let port = 0;
  let base = "";
  let browser: DirectCdpBrowserHandle;
  let driver: RawDriverService;
  let channel: CdpDomChannel;

  const calc = `<!doctype html><body style="margin:0">
    <input data-testid="a">
    <button data-testid="go" style="width:120px;height:40px"
      onclick="window.clicks=(window.clicks||0)+1;document.querySelector('[data-testid=out]').textContent='v:'+document.querySelector('[data-testid=a]').value">Go</button>
    <div data-testid="out"></div></body>`;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      const url = new URL(req.url ?? "/", "http://x");
      const xo = `http://localhost:${port}`;
      const pages: Record<string, string> = {
        "/calc": calc,
        "/label": `<!doctype html><p data-testid="label">${url.searchParams.get("x") ?? ""}</p>`,
        // One same-origin and one cross-site (out-of-process) iframe, as on a real embed page.
        "/host": `<!doctype html><body style="margin:0">
          <iframe id="same" src="/calc" style="width:300px;height:140px;border:0"></iframe>
          <iframe id="xo" src="${xo}/calc" style="width:300px;height:140px;border:0"></iframe></body>`,
        "/swap": `<!doctype html><body>
          <iframe id="target" src="/label?x=one"></iframe>
          <iframe id="other" src="/label?x=two"></iframe></body>`,
        "/twins": `<!doctype html><body style="margin:0">
          <iframe id="first" src="${xo}/calc" style="width:300px;height:140px;border:0"></iframe>
          <iframe id="second" src="${xo}/calc" style="width:300px;height:140px;border:0"></iframe></body>`,
        "/tall": `<!doctype html><body style="margin:0">
          <div style="height:900px"></div>
          <iframe id="xo" src="${xo}/calc" style="width:300px;height:140px;border:0"></iframe>
          <div style="height:900px"></div></body>`,
        "/button": `<!doctype html><body>
          <div id="slot"></div>
          <button data-testid="t" style="width:200px;height:60px">T</button>
          <script>
            window.log = []; window.t = 0; window.decoy = 0; window.moveOnce = false;
            window.blockPressMs = 0; window.releaseLagMs = -1;
            let pressStamp = 0;
            for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
              addEventListener(type, (e) => {
                window.log.push(type);
                if (type === "mousedown") {
                  pressStamp = e.timeStamp;
                  const until = performance.now() + window.blockPressMs;
                  while (performance.now() < until) {}
                }
                if (type === "mouseup") window.releaseLagMs = e.timeStamp - pressStamp;
              }, true);
            }
            const t = document.querySelector('[data-testid=t]');
            t.addEventListener("mousedown", () => {
              if (!window.moveOnce) return;
              window.moveOnce = false;
              const d = document.createElement("button");
              d.style.cssText = "display:block;width:200px;height:200px";
              d.onclick = () => window.decoy++;
              document.getElementById("slot").appendChild(d);
            });
            t.onclick = () => window.t++;
          </script></body>`,
        "/plain": `<!doctype html><p data-testid="p">plain</p>`,
      };
      res.end(pages[url.pathname] ?? "not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    port = addr.port;
    base = `http://127.0.0.1:${port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
        contextIsolation: "hot-cache",
      }),
    );
    if (!(driver.domChannel instanceof CdpDomChannel)) throw new Error("Expected CdpDomChannel");
    channel = driver.domChannel;
  });

  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
  });

  const run = async (f: ReturnType<typeof flow>) => {
    const r = await executeFlow(f, driver, {
      appId: `${base}/plain`,
      platform: "web",
      autoLaunch: true,
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 5_000 },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-v041-frames-${process.pid}`),
        captureOnFailure: false,
      },
    });
    expect(r.error?.message ?? "").toBe("");
  };

  /** The CDP methods `fn` sends. */
  const methodsOf = async (fn: () => Promise<unknown>): Promise<string[]> => {
    const spy = spyOn(channel, "sendCommand");
    try {
      await fn();
      return spy.mock.calls.map((c) => c[0]);
    } finally {
      spy.mockRestore();
    }
  };

  test("same-origin and out-of-process frames: few round trips, no keyboard fallback right after load", async () => {
    await run(
      flow("frames", async ({ app }) => {
        await app.openLink(`${base}/host`);
        const xo = app.frame({ css: "#xo" });
        // The frame moves out of process right after load; the fill must reach it there instead
        // of giving up and typing with the keyboard.
        const firstFill = await methodsOf(() => xo.fill({ testID: "a" }, "5"));
        expect(firstFill).not.toContain("Input.insertText");
        expect(firstFill).not.toContain("Input.dispatchKeyEvent");
        // While the frame changes process, Chromium can have no frame id for it yet, so the fill
        // cannot remember the iframe. One more look after the move does.
        await xo.expect({ testID: "a" }).toHaveValue("5");
        const xoTap = await methodsOf(() => xo.tap({ testID: "go" }));
        // No frame-tree walk and no element lookup for an iframe already seen.
        expect(xoTap).not.toContain("Page.getFrameTree");
        expect(xoTap).not.toContain("DOM.describeNode");
        // The iframe element is looked up once; later offset reads go straight to it.
        expect(xoTap.filter((m) => m === "DOM.getFrameOwner").length).toBeLessThanOrEqual(1);
        const xoTapAgain = await methodsOf(() => xo.tap({ testID: "go" }));
        expect(xoTapAgain).not.toContain("DOM.getFrameOwner");
        expect(xoTapAgain).not.toContain("Page.getFrameTree");
        await xo.expect({ testID: "out" }).toHaveText("v:5");

        // A same-origin frame is reached from the main page: one look at the iframes, then the
        // action itself (other commands may come from frames attaching in the background).
        const evals = (methods: string[]) => methods.filter((m) => m === "Runtime.evaluate").length;
        const same = app.frame({ css: "#same" });
        await same.fill({ testID: "a" }, "7");
        const sameFill = await methodsOf(() => same.fill({ testID: "a" }, "8"));
        expect(sameFill).not.toContain("Page.getFrameTree");
        expect(sameFill).not.toContain("DOM.describeNode");
        expect(evals(sameFill)).toBe(2);
        const sameTap = await methodsOf(() => same.tap({ testID: "go" }));
        expect(sameTap).not.toContain("Page.getFrameTree");
        expect(sameTap).not.toContain("DOM.describeNode");
        expect(sameTap.filter((m) => m === "Input.dispatchMouseEvent")).toHaveLength(3);
        expect(evals(sameTap)).toBeLessThanOrEqual(5);
        const sameExpect = await methodsOf(() => same.expect({ testID: "out" }).toHaveText("v:8"));
        expect(sameExpect).not.toContain("Page.getFrameTree");
        expect(evals(sameExpect)).toBe(2);
      }),
    );
  });

  test("frame routing follows a frame selector that moves to another iframe", async () => {
    await run(
      flow("frames-selector-moves", async ({ app }) => {
        await app.openLink(`${base}/swap`);
        await app.frame({ css: "#target" }).expect({ testID: "label" }).toHaveText("one");
        // A plain DOM change, no frame event: the selector now names the other iframe.
        await app.evaluate(
          `document.getElementById("target").id = "was"; document.getElementById("other").id = "target";`,
        );
        await app.frame({ css: "#target" }).expect({ testID: "label" }).toHaveText("two");
      }),
    );
  });

  test("frame routing follows an iframe that goes cross-site, or is moved in the page", async () => {
    await run(
      flow("frames-navigate-move", async ({ app }) => {
        await app.openLink(`${base}/host`);
        const same = app.frame({ css: "#same" });
        await same.fill({ testID: "a" }, "1");
        // The same iframe element goes cross-site, so out of process.
        await app.evaluate(
          `new Promise((resolve) => { const f = document.getElementById("same"); f.addEventListener("load", () => resolve(true), { once: true }); f.src = "http://localhost:${port}/calc"; })`,
        );
        await same.fill({ testID: "a" }, "2");
        await same.tap({ testID: "go" });
        await same.expect({ testID: "out" }).toHaveText("v:2");

        // Two out-of-process iframes on one URL. Moving one in the page gives it a new frame,
        // so a frame id kept for the element must not be used again.
        await app.openLink(`${base}/twins`);
        const first = app.frame({ css: "#first" });
        await first.fill({ testID: "a" }, "x");
        await app.evaluate(`document.body.appendChild(document.getElementById("first"))`);
        await first.fill({ testID: "a" }, "moved");
        await first.tap({ testID: "go" });
        await first.expect({ testID: "out" }).toHaveText("v:moved");
        await app.frame({ css: "#second" }).expect({ testID: "out" }).toHaveText("");
      }),
    );
  });

  test("a framed tap lands after the page scrolled since the last one", async () => {
    await run(
      flow("frames-scroll", async ({ app }) => {
        await app.openLink(`${base}/tall`);
        const xo = app.frame({ css: "#xo" });
        await xo.tap({ testID: "go" });
        await app.evaluate("window.scrollTo(0, 0)");
        await xo.tap({ testID: "go" });
        expect(await xo.evaluate<number>("window.clicks || 0")).toBe(2);
      }),
    );
  });

  test("a tap sends move, press and release in one burst and the page sees them in order", async () => {
    await run(
      flow("pipelined-tap", async ({ app }) => {
        await app.openLink(`${base}/button`);
        // The press handler blocks the page for 300 ms. The browser stamps each input event when
        // the command reaches it: sent in one burst, the release is stamped while the press is
        // still being handled; sent after the press was answered, 300 ms later.
        await app.evaluate("window.blockPressMs = 300");
        await app.tap({ testID: "t" });
        expect(await app.evaluate<number>("window.t")).toBe(1);
        expect(await app.evaluate<number>("window.releaseLagMs")).toBeLessThan(150);
        expect(await app.evaluate<string[]>("window.log")).toEqual([
          "pointerdown",
          "mousedown",
          "pointerup",
          "mouseup",
          "click",
        ]);
      }),
    );
  });

  test("taps that land report it over the binding; a target that moves under the press is still retried", async () => {
    await run(
      flow("landed-taps", async ({ app }) => {
        await app.openLink(`${base}/button`);
        for (let i = 0; i < 10; i++) await app.tap({ testID: "t" });
        expect(await app.evaluate<number>("window.t")).toBe(10);
        expect(await app.evaluate<string>("typeof window.__spanaTapLanded")).toBe("function");
        // The press inserts a block above the target: the release lands on that block.
        await app.evaluate("window.moveOnce = true");
        await app.tap({ testID: "t" });
        expect(await app.evaluate<number>("window.t")).toBe(11);
        expect(await app.evaluate<number>("window.decoy")).toBe(0);
      }),
    );
  });

  test("hot-cache: a flow that touched viewport, media, timezone and storage leaves the next one clean", async () => {
    const read = `({ w: innerWidth, dark: matchMedia("(prefers-color-scheme: dark)").matches,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone, ls: localStorage.length,
      ss: sessionStorage.length, cookie: document.cookie })`;
    let clean: unknown;
    await run(
      flow("clean-baseline", async ({ app }) => {
        clean = await app.evaluate(read);
      }),
    );
    await run(
      flow("dirty", async ({ app }) => {
        await app.setViewport({ width: 500, height: 400 });
        await app.setEmulation({ colorScheme: "dark", timezoneId: "Asia/Tokyo" });
        await app.evaluate(
          `localStorage.setItem("k", "1"); sessionStorage.setItem("k", "1"); document.cookie = "k=1; path=/";`,
        );
        expect(await app.evaluate(read)).not.toEqual(clean);
      }),
    );
    let afterDirty: string[] = [];
    await run(
      flow("after-dirty", async ({ app }) => {
        expect(await app.evaluate(read)).toEqual(clean);
      }),
    );
    // A flow after a clean one resets nothing it did not touch.
    const beginFlow = driver.beginFlow;
    if (!beginFlow) throw new Error("Expected beginFlow");
    afterDirty = await methodsOf(() => runEffectPromise(beginFlow("clean-again")));
    expect(afterDirty.filter((m) => m.startsWith("Emulation.") || m.startsWith("Fetch."))).toEqual(
      [],
    );
  });
});
