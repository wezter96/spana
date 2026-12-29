import { ifDefined } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { Effect, Schema } from "effect";
import type { Selector } from "../schemas/selector.js";
import {
  byCss,
  createPromiseApp,
  createPromiseExpect,
  flow,
  makeLightweightCdpDriver,
  type RawDriverService,
} from "../index.js";
import {
  cdpErrorReason,
  launchDirectCdpBrowser,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { executeFlow } from "../core/engine.js";
import { selectImpactedFlows, type ImpactMap } from "../core/impact-map.js";
import {
  defaultDaemonStateDir,
  getHealthyWarmDaemon,
  isPidAlive,
  listWarmDaemons,
  registerWarmDaemon,
  spawnWarmDaemonReaper,
  stopWarmDaemon,
  unregisterWarmDaemon,
} from "../runtime/daemon-manager.js";
import { resolveCdpWarmBrowser } from "../runtime/web-prelaunch.js";

const scope = `v022-${process.pid}-${Date.now()}`;
const opened: DirectCdpBrowserHandle[] = [];

const ImpactAttachmentSchema = Schema.Struct({
  files: Schema.Array(Schema.String),
});

function requireInitialized<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`expected initialized ${label}`);
  return value;
}

async function runImpactFlow(
  driver: RawDriverService,
  base: string,
  outDir: string,
  flowName: string,
  url: string,
  readySelector: Selector,
  checkPassed: boolean,
): Promise<string[]> {
  const f = flow(flowName, { autoLaunch: false }, async ({ app, expect: flowExpect }) => {
    await app.openLink(url);
    await flowExpect(readySelector).toBeVisible();
  });
  const res = await executeFlow(f, driver, {
    appId: base,
    platform: "web",
    coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
    artifactConfig: {
      outputDir: outDir,
      jsCoverage: true,
      recordImpact: true,
      captureOnFailure: false,
    },
  });
  if (checkPassed) bunExpect(res.status).toBe("passed");
  const att = res.attachments?.find((a) => a.name === "impact-sources");
  if (!att) throw new Error("expected impact-sources attachment");
  const decoded = Schema.decodeUnknownSync(ImpactAttachmentSchema)(
    JSON.parse(readFileSync(att.path, "utf8")),
  );
  return [...decoded.files];
}

describe("0.22 warm browser by default (item 2)", () => {
  // A stand-in daemon process for the reaper test.
  let daemon: ChildProcess | undefined;
  let daemonExited: Promise<string | null> | undefined;
  beforeAll(() => {
    const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    daemon = child;
    daemonExited = new Promise((r) => child.once("exit", (_c, sig) => r(sig)));
  });

  afterAll(() => {
    daemon?.kill("SIGKILL");
    for (const b of opened) if (b.pid && isPidAlive(b.pid)) process.kill(b.pid, "SIGKILL");
    // Stopping the warm daemons also removes their profiles (they used to stay in the temp dir).
    for (const r of listWarmDaemons())
      if (r.deviceId.includes(scope)) stopWarmDaemon(r.kind, r.deviceId);
  });

  test("on for local runs, off in CI and under test runners, explicit wins", () => {
    const saved = { ci: process.env["CI"], env: process.env["NODE_ENV"] };
    try {
      delete process.env["CI"];
      process.env["NODE_ENV"] = "development";
      bunExpect(resolveCdpWarmBrowser({})).toBe(true);
      process.env["CI"] = "1";
      bunExpect(resolveCdpWarmBrowser({})).toBe(false);
      delete process.env["CI"];
      process.env["NODE_ENV"] = "test";
      bunExpect(resolveCdpWarmBrowser({})).toBe(false);
      bunExpect(resolveCdpWarmBrowser({ execution: { web: { warmBrowser: true } } })).toBe(true);
      process.env["NODE_ENV"] = "development";
      bunExpect(resolveCdpWarmBrowser({ execution: { web: { warmBrowser: false } } })).toBe(false);
      bunExpect(resolveCdpWarmBrowser({ execution: { web: { headless: false } } })).toBe(false);
    } finally {
      if (saved.ci === undefined) delete process.env["CI"];
      else process.env["CI"] = saved.ci;
      if (saved.env === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = saved.env;
    }
  });

  test("a warm browser is reused only with the same launch options", async () => {
    const warm = { headless: true, warmBrowser: true, warmBrowserScope: scope };
    const a = await launchDirectCdpBrowser(warm);
    opened.push(a);
    const again = await launchDirectCdpBrowser(warm);
    const other = await launchDirectCdpBrowser({ ...warm, args: ["--lang=sv"] });
    opened.push(other);
    bunExpect(again.pid).toBe(a.pid);
    bunExpect(other.pid).not.toBe(a.pid);
    await Promise.all([a.close(), again.close(), other.close()]);
  });

  test("the reaper stops an idle warm daemon without another run", async () => {
    const deviceId = `${scope}-reap`;
    registerWarmDaemon({
      kind: "chromium",
      deviceId,
      host: "127.0.0.1",
      port: 1,
      ...ifDefined(requireInitialized(daemon, "daemon").pid, (value) => ({ pid: value })),
      startedAt: new Date().toISOString(),
    });
    try {
      spawnWarmDaemonReaper("chromium", deviceId, 300);
      bunExpect(await requireInitialized(daemonExited, "daemonExited")).toBe("SIGTERM");
    } finally {
      unregisterWarmDaemon("chromium", deviceId);
    }
  });

  test("daemon records are ignored from a state dir others can write, or for a remote host", async () => {
    const record = {
      kind: "chromium" as const,
      host: "127.0.0.1",
      port: 9,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    const remote = `${scope}-remote`;
    registerWarmDaemon({ ...record, deviceId: remote, host: "10.0.0.1" });
    try {
      bunExpect(await getHealthyWarmDaemon("chromium", remote, { idleTtlMs: 0 })).toBeNull();
    } finally {
      unregisterWarmDaemon("chromium", remote);
    }

    chmodSync(defaultDaemonStateDir(), 0o777);
    try {
      bunExpect(() => registerWarmDaemon({ ...record, deviceId: `${scope}-unsafe` })).toThrow(
        /Unsafe warm daemon state dir/,
      );
    } finally {
      chmodSync(defaultDaemonStateDir(), 0o700);
    }
  });
});

describe("0.22 Direct CDP by default (item 3)", () => {
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  beforeAll(async () => {
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
    await runEffectPromise(driver.launchApp("data:text/html,<p>clock</p>"));
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
  });

  const makeApp = () => {
    const activeDriver = requireInitialized(driver, "driver");
    const cfg = {
      parse: parseWebHierarchy,
      platform: "web" as const,
      defaults: { timeout: 2_000 },
    };
    return {
      app: createPromiseApp(activeDriver, "", cfg, undefined, { platform: "web" }),
      expect: createPromiseExpect(activeDriver, cfg),
    };
  };

  test("setSystemTime works on Direct CDP through the fake clock", async () => {
    const { app } = makeApp();
    const t = Date.parse("2030-01-02T03:04:05.000Z");
    await app.setSystemTime(t);
    const now = await app.evaluate<number>("Date.now()");
    bunExpect(now).toBeGreaterThanOrEqual(t);
    bunExpect(now - t).toBeLessThan(5_000);
  });

  test("setOrientation swaps the viewport on Direct CDP", async () => {
    const { app } = makeApp();
    const size = () =>
      app.evaluate<string>("`${innerWidth}x${innerHeight} ${screen.orientation.type}`");
    const before = await size();
    const [w, h] = (before.split(" ")[0] ?? "").split("x").map(Number);
    if (w === undefined || h === undefined) throw new Error(`unexpected viewport size: ${before}`);
    await app.setOrientation(w > h ? "portrait" : "landscape");
    const after = await size();
    bunExpect(after.split(" ")[0]).toBe(`${h}x${w}`);
    bunExpect(after).toContain(w > h ? "portrait" : "landscape");
    // Asking for the orientation it already has changes nothing.
    await app.setOrientation(w > h ? "portrait" : "landscape");
    bunExpect(await size()).toBe(after);
  });

  test("toMatchAriaSnapshot works on Direct CDP (0.26)", async () => {
    const { expect } = makeApp();
    await expect(byCss("p")).toMatchAriaSnapshot("- paragraph: clock");
  });
});

describe("0.22 no page dump after a DOM miss on web (item 4)", () => {
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  beforeAll(async () => {
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
    await runEffectPromise(driver.launchApp("data:text/html,<button>Save</button>"));
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
  });

  test("a check for a missing element does not dump the page", async () => {
    const activeDriver = requireInitialized(driver, "driver");
    let dumps = 0;
    const counting: RawDriverService = {
      ...activeDriver,
      dumpHierarchy: Effect.suspend(() => {
        dumps++;
        return activeDriver.dumpHierarchy;
      }),
    };
    const cfg = { parse: parseWebHierarchy, platform: "web" as const, defaults: { timeout: 500 } };
    const app = createPromiseApp(counting, "", cfg, undefined, { platform: "web" });
    bunExpect(await app.isVisible({ testID: "missing" })).toBe(false);
    bunExpect(await app.isVisible({ text: "Save" })).toBe(true);
    bunExpect(dumps).toBe(0);
  });
});

describe("0.22 app.snapshot: set up once, restore after (item 6)", () => {
  let server: http.Server | undefined;
  let base = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  const PAGE = `<!doctype html><html><body><div id="root"></div><script>
    const root = document.getElementById("root");
    const show = () => {
      root.innerHTML = document.cookie.includes("sid=") && localStorage.getItem("profile")
        ? '<h1 data-testid="dash">Hello ' + JSON.parse(localStorage.getItem("profile")).name + '</h1>'
        : '<button data-testid="signin">Sign in</button>';
      const b = root.querySelector("button");
      if (b) b.onclick = async () => {
        document.cookie = "sid=abc; path=/";
        localStorage.setItem("profile", JSON.stringify({ name: "Ada" }));
        sessionStorage.setItem("tab", "one");
        const db = await new Promise((ok) => {
          const r = indexedDB.open("app", 2);
          r.onupgradeneeded = () => r.result.createObjectStore("prefs", { keyPath: "id" }).createIndex("by", "by");
          r.onsuccess = () => ok(r.result);
        });
        await new Promise((ok) => {
          const tx = db.transaction("prefs", "readwrite");
          tx.objectStore("prefs").put({ id: 1, by: "x", at: new Date(Date.UTC(2030, 0, 2)), tags: new Map([["a", 1]]) });
          tx.oncomplete = ok;
        });
        db.close();
        history.pushState(null, "", "/dashboard");
        show();
      };
    };
    show();
  </script></body></html>`;

  beforeAll(async () => {
    const created = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    base = `http://127.0.0.1:${addr.port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
      }),
    );
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
  });

  let flowNo = 0;
  const startFlow = async () => {
    const activeDriver = requireInitialized(driver, "driver");
    if (!activeDriver.beginFlow) throw new Error("expected driver.beginFlow");
    // What the engine does at a flow boundary: begin the flow (hot-cache reset), then launch.
    await runEffectPromise(activeDriver.beginFlow(`snapshot-flow-${++flowNo}`));
    await runEffectPromise(activeDriver.launchApp(base));
    const cfg = {
      parse: parseWebHierarchy,
      platform: "web" as const,
      defaults: { timeout: 2_000 },
    };
    return {
      app: createPromiseApp(activeDriver, base, cfg, undefined, { platform: "web" }),
      expect: createPromiseExpect(activeDriver, cfg),
    };
  };

  test("the second flow restores cookies, storage and IndexedDB instead of signing in", async () => {
    let setups = 0;
    const signIn = (f: Awaited<ReturnType<typeof startFlow>>) => async () => {
      setups++;
      await f.app.tap({ testID: "signin" });
      await f.expect({ testID: "dash" }).toBeVisible();
    };

    const first = await startFlow();
    bunExpect(await first.app.snapshot("signed-in", signIn(first))).toBe("created");

    const second = await startFlow();
    // The new flow starts clean: the hot-cache reset wiped the first flow's state.
    await second.expect({ testID: "signin" }).toBeVisible();
    bunExpect(await second.app.snapshot("signed-in", signIn(second))).toBe("restored");
    bunExpect(setups).toBe(1);
    await second.expect({ testID: "dash" }).toHaveText("Hello Ada");
    // Restored on the page setup ended on, not the page the flow was on.
    bunExpect(await second.app.evaluate<string>("location.pathname")).toBe("/dashboard");
    bunExpect(await second.app.evaluate<string>("sessionStorage.getItem('tab')")).toBe("one");
    const rec = await second.app.evaluate<string>(`new Promise((ok) => {
      const r = indexedDB.open("app");
      r.onsuccess = () => {
        const g = r.result.transaction("prefs").objectStore("prefs").index("by").get("x");
        g.onsuccess = () => ok([g.result.at instanceof Date, g.result.at.toISOString(), g.result.tags instanceof Map, g.result.tags.get("a")].join(","));
      };
    })`);
    bunExpect(rec).toBe("true,2030-01-02T00:00:00.000Z,true,1");
  });
});

describe("0.22 coverage impact map (item 8)", () => {
  let server: http.Server | undefined;
  let base = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  let outDir = "";
  // Three app sources in one bundle; an inline source map says which line came from which.
  const APP = [
    'function login() { document.body.dataset.page = "login"; }',
    'function cart() { document.body.dataset.page = "cart"; }',
    'location.hash === "#cart" ? cart() : login();',
  ].join("\n");
  const MAP = {
    version: 3,
    sources: ["src/Login.ts", "src/Cart.ts", "src/main.ts"],
    mappings: "AAAA;ACAA;ACAA",
  };
  const SCRIPT = `${APP}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(MAP)).toString("base64")}`;
  // A real minified esbuild bundle (login.ts, cart.ts, main.ts in one IIFE, inline source map).
  const ESBUILD_BUNDLE =
    '(()=>{var t="Sign in";function r(n){n.innerHTML=`<h1>${t}</h1>`}var i="Cart";function e(n){n.innerHTML=`<h1>${i}</h1><p>3 items</p>`}var o=document.body;location.hash==="#cart"?e(o):r(o);})();\n//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsic3JjL2xvZ2luLnRzIiwgInNyYy9jYXJ0LnRzIiwgInNyYy9tYWluLnRzIl0sCiAgInNvdXJjZXNDb250ZW50IjogWyJleHBvcnQgY29uc3QgTE9HSU5fVElUTEUgPSBcIlNpZ24gaW5cIjtcbmV4cG9ydCBmdW5jdGlvbiByZW5kZXJMb2dpbihyb290OiBIVE1MRWxlbWVudCkgeyByb290LmlubmVySFRNTCA9IGA8aDE+JHtMT0dJTl9USVRMRX08L2gxPmA7IH1cbiIsICJleHBvcnQgY29uc3QgQ0FSVF9USVRMRSA9IFwiQ2FydFwiO1xuZXhwb3J0IGZ1bmN0aW9uIHJlbmRlckNhcnQocm9vdDogSFRNTEVsZW1lbnQpIHsgcm9vdC5pbm5lckhUTUwgPSBgPGgxPiR7Q0FSVF9USVRMRX08L2gxPjxwPjMgaXRlbXM8L3A+YDsgfVxuIiwgImltcG9ydCB7IHJlbmRlckxvZ2luIH0gZnJvbSBcIi4vbG9naW5cIjtcbmltcG9ydCB7IHJlbmRlckNhcnQgfSBmcm9tIFwiLi9jYXJ0XCI7XG5jb25zdCByb290ID0gZG9jdW1lbnQuYm9keTtcbmlmIChsb2NhdGlvbi5oYXNoID09PSBcIiNjYXJ0XCIpIHJlbmRlckNhcnQocm9vdCk7IGVsc2UgcmVuZGVyTG9naW4ocm9vdCk7XG4iXSwKICAibWFwcGluZ3MiOiAiTUFBTyxJQUFNQSxFQUFjLFVBQ3BCLFNBQVNDLEVBQVlDLEVBQW1CLENBQUVBLEVBQUssVUFBWSxPQUFPRixDQUFXLE9BQVMsQ0NEdEYsSUFBTUcsRUFBYSxPQUNuQixTQUFTQyxFQUFXQyxFQUFtQixDQUFFQSxFQUFLLFVBQVksT0FBT0YsQ0FBVSxxQkFBdUIsQ0NDekcsSUFBTUcsRUFBTyxTQUFTLEtBQ2xCLFNBQVMsT0FBUyxRQUFTQyxFQUFXRCxDQUFJLEVBQVFFLEVBQVlGLENBQUkiLAogICJuYW1lcyI6IFsiTE9HSU5fVElUTEUiLCAicmVuZGVyTG9naW4iLCAicm9vdCIsICJDQVJUX1RJVExFIiwgInJlbmRlckNhcnQiLCAicm9vdCIsICJyb290IiwgInJlbmRlckNhcnQiLCAicmVuZGVyTG9naW4iXQp9Cg==\n';

  beforeAll(async () => {
    const created = http.createServer((req, res) => {
      if (req.url === "/app.js" || req.url === "/esbuild.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(req.url === "/app.js" ? SCRIPT : ESBUILD_BUNDLE);
        return;
      }
      if (req.url?.startsWith("/esb")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<!doctype html><body></body><script src="/esbuild.js"></script>');
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<!doctype html><body><p data-testid="ok">ok</p><script src="/app.js"></script></body>',
      );
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    base = `http://127.0.0.1:${addr.port}`;
    outDir = mkdtempSync(join(tmpdir(), "spana-impact-"));
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
      }),
    );
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  test("a flow records only the app sources it ran, and the filter picks flows by them", async () => {
    const activeDriver = requireInitialized(driver, "driver");
    const recorded = {
      "flows/login.flow.ts": await runImpactFlow(
        activeDriver,
        base,
        outDir,
        "impact login",
        base,
        { testID: "ok" },
        true,
      ),
      "flows/cart.flow.ts": await runImpactFlow(
        activeDriver,
        base,
        outDir,
        "impact cart",
        `${base}/#cart`,
        { testID: "ok" },
        true,
      ),
    };
    // main.ts is top-level code only: every load runs it, so it is in no flow's map.
    bunExpect(recorded["flows/login.flow.ts"]).toEqual(["src/Login.ts"]);
    bunExpect(recorded["flows/cart.flow.ts"]).toEqual(["src/Cart.ts"]);

    const map: ImpactMap = {
      version: 1,
      flows: Object.fromEntries(Object.entries(recorded).map(([k, files]) => [k, { files }])),
    };
    const flowsList = Object.keys(recorded);
    bunExpect(selectImpactedFlows(map, flowsList, ["src/Cart.ts"]).flows).toEqual([
      "flows/cart.flow.ts",
    ]);
    bunExpect(selectImpactedFlows(map, flowsList, ["src/main.ts"]).flows).toBeUndefined();
  });

  test("a real esbuild bundle maps each flow to the route module it ran", async () => {
    const activeDriver = requireInitialized(driver, "driver");
    const files = {
      login: await runImpactFlow(
        activeDriver,
        base,
        outDir,
        "esbuild login",
        `${base}/esb`,
        { css: "h1" },
        false,
      ),
      cart: await runImpactFlow(
        activeDriver,
        base,
        outDir,
        "esbuild cart",
        `${base}/esb#cart`,
        { css: "h1" },
        false,
      ),
    };
    bunExpect(files).toEqual({ login: ["src/login.ts"], cart: ["src/cart.ts"] });
  });
});

describe("0.22 per-flow network cassettes (item 9)", () => {
  let server: http.Server | undefined;
  let base = "";
  let apiHits = 0;
  let items: string[] = [];
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  let dir = "";
  const PAGE = `<!doctype html><body><ul id="list"></ul><button data-testid="add">Add</button><script>
    const load = async () => {
      const data = await (await fetch("/api/items")).json();
      document.getElementById("list").innerHTML = data.map((x) => '<li data-testid="item">' + x + '</li>').join("");
    };
    document.querySelector("[data-testid=add]").onclick = async () => {
      await fetch("/api/items", { method: "POST", body: "new" });
      await load();
    };
    load();
  </script></body>`;

  beforeAll(async () => {
    const created = http.createServer((req, res) => {
      if (req.url === "/api/items") {
        apiHits++;
        if (req.method === "POST") items.push(`item ${items.length + 1}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(items));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    base = `http://127.0.0.1:${addr.port}`;
    dir = mkdtempSync(join(tmpdir(), "spana-cassette-"));
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
      }),
    );
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const addTwice = flow("cassette add twice", async ({ app, expect: flowExpect }) => {
    await flowExpect({ testID: "add" }).toBeVisible();
    await app.tap({ testID: "add" });
    await flowExpect({ testID: "item" }).toHaveCount(1);
    await app.tap({ testID: "add" });
    await flowExpect({ testID: "item" }).toHaveCount(2);
  });
  const run = (mode: "record" | "replay") =>
    executeFlow(addTwice, requireInitialized(driver, "driver"), {
      appId: base,
      platform: "web",
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 2_000 },
      },
      artifactConfig: { outputDir: join(dir, "out"), captureOnFailure: false },
      networkCassette: { mode, match: "**/api/**", dir: join(dir, "cassettes") },
    });

  test("replay answers every backend call in order from the recording", async () => {
    const recorded = await run("record");
    bunExpect(recorded.status).toBe("passed");
    bunExpect(apiHits).toBe(5); // GET, POST, GET, POST, GET

    // The backend now holds other data: a replay must not see it, nor call it.
    items = ["stale 1", "stale 2", "stale 3"];
    apiHits = 0;
    const replayed = await run("replay");
    bunExpect(replayed.status).toBe("passed");
    bunExpect(apiHits).toBe(0);
  });

  test("route.abort takes Playwright's error codes", () => {
    bunExpect(cdpErrorReason("failed")).toBe("Failed");
    bunExpect(cdpErrorReason("blockedbyclient")).toBe("BlockedByClient");
    bunExpect(cdpErrorReason(undefined)).toBe("Failed");
    bunExpect(cdpErrorReason("nonsense")).toBe("Failed");
  });

  test("a call the recording lacks fails a replay clearly", async () => {
    const other = flow("cassette never recorded", async ({ app }) => {
      await app.evaluate("fetch('/api/items?page=2').catch(() => {})");
    });
    const res = await executeFlow(other, requireInitialized(driver, "driver"), {
      appId: base,
      platform: "web",
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 2_000 },
      },
      artifactConfig: { outputDir: join(dir, "out"), captureOnFailure: false },
      networkCassette: { mode: "replay", match: "**/api/**", dir: join(dir, "cassettes") },
    });
    bunExpect(res.status).toBe("failed");
    bunExpect(res.error?.message ?? "").toMatch(/has no recording/);
  });
});
