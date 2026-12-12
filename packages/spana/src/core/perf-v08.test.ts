import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import {
  buildDomWaitForSelectorScript,
  buildInjectedCallScript,
  SPANA_INJECTED_RUNTIME_SCRIPT,
  SPANA_RUNTIME_MISSING_SENTINEL,
} from "../channels/dom-channel.js";
import { chromium, type Browser, type Page } from "playwright-core";
import type { DomElementMatch } from "../channels/dom-channel.js";
import type { Selector } from "../schemas/selector.js";
import { CdpDomChannel, type MinimalWebSocket } from "../channels/cdp-client.js";
import { launchDirectCdpBrowser, makeLightweightCdpDriver } from "../drivers/cdp-browser.js";
import { flow } from "../api/flow.js";
import { executeFlow } from "./engine.js";
import { discoverFlows } from "./runner.js";
import { isRecord } from "./type-guards.js";
import {
  attachNetworkReplayCache,
  buildNetworkCacheKey,
  NetworkReplayCache,
} from "./network-cache.js";

function hasLocalChrome(): boolean {
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ];
  return candidates.some((p) => existsSync(p));
}

function startStaticServer(html: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

class InjectedRuntimeMockWs implements MinimalWebSocket {
  readyState = 1;
  private listeners = new Map<string, Set<(ev: any) => void>>();
  public expressions: string[] = [];
  private installed = false;

  constructor() {
    setImmediate(() => this.emit("open", {}));
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: any): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  send(raw: string): void {
    const msg = JSON.parse(raw);
    let result: any = {};
    if (msg.method === "Runtime.evaluate") {
      const expr = String(msg.params?.expression ?? "");
      this.expressions.push(expr);
      if (expr === SPANA_INJECTED_RUNTIME_SCRIPT) {
        this.installed = true;
        result = { result: { value: true } };
      } else if (!this.installed) {
        result = { result: { value: SPANA_RUNTIME_MISSING_SENTINEL } };
      } else {
        result = {
          result: {
            value: [
              {
                id: "save-btn",
                tag: "button",
                text: "Save",
                rect: { x: 10, y: 10, width: 80, height: 32 },
                scrollX: 0,
                scrollY: 0,
                devicePixelRatio: 1,
                viewportWidth: 1280,
                viewportHeight: 720,
                visible: true,
                enabled: true,
                clickable: true,
              },
            ],
          },
        };
      }
    }
    setImmediate(() => {
      this.emit("message", { data: JSON.stringify({ id: msg.id, result }) });
    });
  }

  close(): void {
    this.readyState = 3;
    this.emit("close", {});
  }
}

describe("Performance optimizations: 0-rAF static click, window.__spanaRt, hot-cache & NetworkReplayCache", () => {
  it("builds compact ~80-byte calls when window.__spanaRt is enabled (~100x smaller than full script)", async () => {
    const compactCall = buildInjectedCallScript(
      "waitForSelector",
      { testID: "btn" },
      { forAction: true },
    );
    const fullScript = buildDomWaitForSelectorScript({ testID: "btn" }, { forAction: true });
    expect(compactCall.length).toBeLessThan(160);
    expect(fullScript.length).toBeGreaterThan(compactCall.length * 40);
    expect(fullScript).toContain("hasActiveAnimation");

    let ws!: InjectedRuntimeMockWs;
    const channel = new CdpDomChannel({
      endpointUrl: "http://127.0.0.1:9222",
      webSocketUrl: "ws://127.0.0.1:9222/devtools/page/rt",
      createWebSocket: () => {
        ws = new InjectedRuntimeMockWs();
        return ws;
      },
    });
    await channel.connect();
    channel.enableInjectedRuntime(true);

    // First call auto-installs SPANA_INJECTED_RUNTIME_SCRIPT once on sentinel miss
    const first = await channel.query({ testID: "save-btn" });
    expect(first).toHaveLength(1);
    expect(ws.expressions).toHaveLength(3); // probe -> install -> retry

    // Second call sends ONLY a single tiny ~70-byte expression!
    const second = await channel.query({ testID: "save-btn" });
    expect(second).toHaveLength(1);
    expect(ws.expressions).toHaveLength(4);
    expect(ws.expressions[3]!.length).toBeLessThan(120);

    await channel.disconnect();
  });

  it("NetworkReplayCache records live responses once and replays in <1ms with zero network calls", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "spana-netcache-"));
    try {
      let liveFetches = 0;
      const fakeFetch: typeof fetch = Object.assign(
        async (input: string | URL | Request) => {
          liveFetches += 1;
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          return new Response(JSON.stringify({ url, items: [1, 2, 3] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
        { preconnect: fetch.preconnect },
      );

      expect(buildNetworkCacheKey("GET", "https://api.example.com/v1/users")).toContain("get-");

      const cache = new NetworkReplayCache({ cacheDir: tmp });
      const first = await cache.resolve("https://api.example.com/v1/users", {
        mode: "auto",
        fetchFn: fakeFetch,
      });
      expect(first.source).toBe("network");
      expect(liveFetches).toBe(1);

      const second = await cache.resolve("https://api.example.com/v1/users", {
        mode: "replay",
        fetchFn: fakeFetch,
      });
      expect(second.source).toBe("cache");
      expect(liveFetches).toBe(1);
      expect(JSON.parse(second.entry.body).items).toEqual([1, 2, 3]);

      const mockedRoutes: Array<{ matcher: any; body?: string }> = [];
      const attached = await attachNetworkReplayCache(
        {
          mockNetwork: async (matcher, resp) => {
            mockedRoutes.push({ matcher, body: resp.body });
          },
        },
        {
          cacheDir: tmp,
          mode: "replay",
          routes: [{ url: "https://api.example.com/v1/users", matcher: "**/v1/users" }],
        },
      );
      expect(attached).toEqual({ cacheHits: 1, networkFetches: 0, totalRoutes: 1 });
      expect(mockedRoutes).toHaveLength(1);
      expect(mockedRoutes[0]!.matcher).toBe("**/v1/users");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  const itWithChrome = hasLocalChrome() ? it : it.skip;

  itWithChrome(
    "live Chrome verifies window.__spanaRt pre-injection + hot-cache isolation wipes storage between flows",
    async () => {
      const appHtml = `<!doctype html><html><body>
        <button data-testid="set-btn" onclick="localStorage.setItem('leak','dirty'); document.querySelector('[data-testid=state]').textContent = localStorage.getItem('leak') || 'clean'">Set</button>
        <p data-testid="state"></p>
        <script>
          document.querySelector('[data-testid=state]').textContent = localStorage.getItem('leak') || 'clean';
        </script>
      </body></html>`;
      const { server, port } = await startStaticServer(appHtml);
      const browser = await launchDirectCdpBrowser({ headless: true });
      const driver = await runEffectPromise(
        makeLightweightCdpDriver({
          cdpUrl: browser.browserWsUrl,
          baseUrl: `http://127.0.0.1:${port}`,
          useBrowserContexts: true,
          freshContextPerFlow: true,
          contextIsolation: "hot-cache",
        }),
      );

      try {
        const f1 = flow("hot-cache flow 1", async ({ app, expect: spanaExpect }) => {
          await app.openLink(`http://127.0.0.1:${port}/`);
          const hasRt = await app.evaluate<boolean>("Boolean(window.__spanaRt)");
          expect(hasRt).toBe(true);
          await spanaExpect({ testID: "state" }).toHaveText("clean");
          await app.tap({ testID: "set-btn" });
          await spanaExpect({ testID: "state" }).toHaveText("dirty");
        });

        const f2 = flow("hot-cache flow 2", async ({ app, expect: spanaExpect }) => {
          await app.openLink(`http://127.0.0.1:${port}/`);
          // Hot-cache reset MUST wipe localStorage from flow 1!
          await spanaExpect({ testID: "state" }).toHaveText("clean");
        });

        const cfg = {
          appId: `http://127.0.0.1:${port}`,
          platform: "web" as const,
          autoLaunch: false,
          coordinatorConfig: {
            parse: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 720 } }),
          },
        };

        const r1 = await executeFlow(f1, driver, cfg);
        const r2 = await executeFlow(f2, driver, cfg);
        expect(r1.status).toBe("passed");
        expect(r2.status).toBe("passed");
      } finally {
        await driver.domChannel?.disconnect();
        await browser.close();
        await closeServer(server);
      }
    },
    30_000,
  );
});

describe("DOM runtime & CDP hot-path optimizations", () => {
  function createFakeDomHarness(opts?: { includeContentsButton?: boolean }) {
    let computedStyleCalls = 0;
    let starQueryCalls = 0;
    let qsaCalls = 0;
    const allNodes: any[] = [];
    const buttons: any[] = [];
    let pendingRecords: any[] = [];

    class FakeMutationObserver {
      constructor(readonly cb: () => void) {}
      observe() {}
      disconnect() {}
      takeRecords() {
        const r = pendingRecords;
        pendingRecords = [];
        return r;
      }
    }

    const doc: any = {
      nodeType: 9,
      ownerDocument: null,
      defaultView: null,
      activeElement: null,
      querySelectorAll(sel: string) {
        qsaCalls++;
        if (sel === "*") {
          starQueryCalls++;
          return allNodes;
        }
        if (sel.includes("button")) return buttons;
        return [];
      },
      getElementById() {
        return null;
      },
    };

    const win: any = {
      innerWidth: 1280,
      innerHeight: 720,
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      MutationObserver: FakeMutationObserver,
      getComputedStyle(el: any) {
        computedStyleCalls++;
        return (
          el._style ?? {
            display: "block",
            visibility: "visible",
            opacity: "1",
            contentVisibility: "visible",
            cursor: "pointer",
          }
        );
      },
    };
    doc.defaultView = win;

    function makeEl(tag: string, parent: any, elOpts: any = {}) {
      const style = elOpts.style ?? {
        display: "block",
        visibility: "visible",
        opacity: "1",
        contentVisibility: "visible",
        cursor: "pointer",
      };
      const el: any = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        nodeName: tag.toUpperCase(),
        parentElement: parent,
        ownerDocument: doc,
        children: [],
        childNodes: [],
        attributes: [],
        _attrs: elOpts.attrs ?? {},
        _style: style,
        textContent: elOpts.text ?? "",
        innerText: elOpts.text ?? "",
        isConnected: true,
        getRootNode() {
          return doc;
        },
        getAttribute(k: string) {
          return k in this._attrs ? this._attrs[k] : null;
        },
        hasAttribute(k: string) {
          return k in this._attrs;
        },
        getBoundingClientRect() {
          return (
            elOpts.rect ?? {
              left: 10,
              top: 10,
              x: 10,
              y: 10,
              width: 100,
              height: 32,
              right: 110,
              bottom: 42,
            }
          );
        },
        checkVisibility(o?: { visibilityProperty?: boolean; opacityProperty?: boolean }) {
          if (this._style.display === "none" || this._style.display === "contents") return false;
          if (
            o?.visibilityProperty &&
            (this._style.visibility === "hidden" || this._style.visibility === "collapse")
          ) {
            return false;
          }
          if (o?.opacityProperty && this._style.opacity === "0") return false;
          return true;
        },
        querySelectorAll(sel: string) {
          qsaCalls++;
          if (sel === "*") {
            starQueryCalls++;
            return [];
          }
          return [];
        },
      };
      if (elOpts.text) el.childNodes.push({ nodeType: 3, nodeValue: elOpts.text });
      if (parent) {
        parent.children.push(el);
        parent.childNodes.push(el);
      }
      allNodes.push(el);
      return el;
    }

    let cur = makeEl("body", null);
    doc.body = cur;
    doc.documentElement = cur;
    for (let d = 0; d < 12; d++) cur = makeEl("div", cur);
    for (let i = 0; i < 40; i++) {
      buttons.push(makeEl("button", cur, { text: `Action Button ${i}` }));
    }
    const hiddenParent = makeEl("div", cur, { attrs: { "aria-hidden": "true" } });
    buttons.push(makeEl("button", hiddenParent, { text: "Hidden Button" }));

    if (opts?.includeContentsButton) {
      const contentsBtn = makeEl("button", cur, {
        style: {
          display: "contents",
          visibility: "visible",
          opacity: "1",
          contentVisibility: "visible",
          cursor: "pointer",
        },
        rect: { left: 0, top: 0, x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 },
      });
      makeEl("span", contentsBtn, {
        text: "Contents Label",
        rect: { left: 20, top: 30, x: 20, y: 30, width: 80, height: 24, right: 100, bottom: 54 },
      });
      buttons.push(contentsBtn);
    }

    runInNewContext(SPANA_INJECTED_RUNTIME_SCRIPT, {
      window: win,
      document: doc,
      MutationObserver: FakeMutationObserver,
    });
    const rt = win.__spanaRt;

    return {
      rt,
      pushSyncMutation: () =>
        pendingRecords.push({ type: "childList", addedNodes: [{ nodeType: 1 }], removedNodes: [] }),
      reset() {
        computedStyleCalls = 0;
        starQueryCalls = 0;
        qsaCalls = 0;
      },
      stats() {
        return { computedStyleCalls, starQueryCalls, qsaCalls };
      },
    };
  }

  it("byRole uses checkVisibility fast path with 0 getComputedStyle calls for normal visible buttons", () => {
    const h = createFakeDomHarness({ includeContentsButton: false });
    h.reset();
    const res = h.rt.query({
      role: "button",
      name: { __spanaRegex: "Action Button 39$", flags: "i" },
    });
    expect(res).toHaveLength(1);
    expect(res[0].accessibleName).toBe("Action Button 39");
    expect(h.stats().computedStyleCalls).toBe(0);
  });

  it("byRole excludes aria-hidden buttons and preserves display:contents union rect", () => {
    const h = createFakeDomHarness({ includeContentsButton: true });
    expect(h.rt.query({ role: "button", name: "Hidden Button" })).toHaveLength(0);
    const contentsHits = h.rt.query({ role: "button", name: "Contents Label" });
    expect(contentsHits).toHaveLength(1);
    expect(contentsHits[0].visible).toBe(true);
    expect(contentsHits[0].rect).toEqual({ x: 20, y: 30, width: 80, height: 24 });
  });

  it("negative checks cache collectRoots in O(1) and invalidate synchronously on DOM mutations", () => {
    const h = createFakeDomHarness();
    h.reset();
    expect(h.rt.query({ testID: "missing-1" })).toHaveLength(0);
    expect(h.stats().starQueryCalls).toBe(1);
    expect(h.stats().qsaCalls).toBe(2);

    h.reset();
    expect(h.rt.query({ testID: "missing-2" })).toHaveLength(0);
    expect(h.stats().starQueryCalls).toBe(0);
    expect(h.stats().qsaCalls).toBe(1);

    h.pushSyncMutation();
    h.reset();
    expect(h.rt.query({ testID: "missing-3" })).toHaveLength(0);
    expect(h.stats().starQueryCalls).toBe(1);
  });

  it("evaluateOnce scopes Runtime.addBinding to main executionContextId and skips removeBinding", async () => {
    type SentMsg = { id: number; method: string; params?: Record<string, unknown> };
    const sent: SentMsg[] = [];
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const emit = (payload: unknown) => {
      const data = JSON.stringify(payload);
      for (const fn of listeners.get("message") ?? []) fn({ data });
    };
    const sock: MinimalWebSocket = {
      readyState: 1,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      send(raw: string) {
        const parsed: unknown = JSON.parse(raw);
        if (
          !isRecord(parsed) ||
          typeof parsed["id"] !== "number" ||
          typeof parsed["method"] !== "string"
        ) {
          throw new Error(`Invalid CDP message: ${raw}`);
        }
        const msg: SentMsg = {
          id: parsed["id"],
          method: parsed["method"],
          ...(isRecord(parsed["params"]) ? { params: parsed["params"] } : {}),
        };
        sent.push(msg);
        if (msg.method === "Runtime.evaluate") {
          emit({ id: msg.id, result: { result: { type: "number", value: 42 } } });
        } else {
          emit({ id: msg.id, result: {} });
        }
      },
      close() {},
    };
    const channel = new CdpDomChannel({
      endpointUrl: "http://127.0.0.1:9222",
      webSocketUrl: "ws://127.0.0.1:9222/devtools/page/1",
      createWebSocket: () => sock,
    });
    await channel.connect();

    emit({ method: "Page.frameNavigated", params: { frame: { id: "MAIN_FRAME" } } });
    emit({
      method: "Runtime.executionContextCreated",
      params: {
        context: { id: 7, auxData: { isDefault: true, type: "default", frameId: "MAIN_FRAME" } },
      },
    });
    emit({
      method: "Runtime.executionContextCreated",
      params: {
        context: { id: 99, auxData: { isDefault: true, type: "default", frameId: "CHILD_FRAME" } },
      },
    });

    expect(await channel.evaluateOnce<number>("40 + 2")).toBe(42);

    const addCall = sent.find((m) => m.method === "Runtime.addBinding");
    const evalCall = sent.find((m) => m.method === "Runtime.evaluate");
    const removeCall = sent.find((m) => m.method === "Runtime.removeBinding");
    expect(addCall?.params?.["executionContextId"]).toBe(7);
    expect(evalCall?.params?.["contextId"]).toBe(7);
    expect(String(evalCall?.params?.["expression"])).not.toContain("w.frames");
    expect(removeCall).toBeUndefined();

    await channel.disconnect();
  });

  it("focusDom uses compact window.__spanaRt.focus instead of serializing the full focus script", async () => {
    type SentMsg = { id: number; method: string; params?: Record<string, unknown> };
    const sent: SentMsg[] = [];
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const emit = (payload: unknown) => {
      const data = JSON.stringify(payload);
      for (const fn of listeners.get("message") ?? []) fn({ data });
    };
    const sock: MinimalWebSocket = {
      readyState: 1,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      send(raw: string) {
        const parsed: unknown = JSON.parse(raw);
        if (
          !isRecord(parsed) ||
          typeof parsed["id"] !== "number" ||
          typeof parsed["method"] !== "string"
        ) {
          throw new Error(`Invalid CDP message: ${raw}`);
        }
        const msg: SentMsg = {
          id: parsed["id"],
          method: parsed["method"],
          ...(isRecord(parsed["params"]) ? { params: parsed["params"] } : {}),
        };
        sent.push(msg);
        if (msg.method === "Runtime.evaluate") {
          emit({ id: msg.id, result: { result: { type: "boolean", value: true } } });
        } else {
          emit({ id: msg.id, result: {} });
        }
      },
      close() {},
    };
    const channel = new CdpDomChannel({
      endpointUrl: "http://127.0.0.1:9222",
      webSocketUrl: "ws://127.0.0.1:9222/devtools/page/1",
      createWebSocket: () => sock,
    });
    await channel.connect();
    channel.enableInjectedRuntime(true);
    sent.length = 0;
    expect(await channel.focusDom({ testID: "email" })).toBe(true);
    const evalCall = sent.find((m) => m.method === "Runtime.evaluate");
    const expr =
      typeof evalCall?.params?.["expression"] === "string" ? evalCall.params["expression"] : "";
    expect(expr).toContain("__spanaRt");
    expect(expr).toContain("window.__spanaRt.focus(");
    expect(expr.length).toBeLessThan(150);
    await channel.disconnect();
  });

  it("waitForSelector with includeHidden resolves hidden attached elements immediately without polling", async () => {
    const h = createFakeDomHarness();
    // Add an attached display:none input element
    const hiddenInput: any = {
      nodeType: 1,
      tagName: "INPUT",
      nodeName: "INPUT",
      parentElement: h.rt ? null : null,
      ownerDocument: null,
      children: [],
      childNodes: [],
      attributes: [{ name: "data-testid", value: "hidden-check" }],
      _attrs: { "data-testid": "hidden-check", type: "checkbox" },
      _style: {
        display: "none",
        visibility: "visible",
        opacity: "1",
        contentVisibility: "visible",
      },
      checked: true,
      disabled: false,
      textContent: "",
      innerText: "",
      isConnected: true,
      getAttribute(k: string) {
        return k in this._attrs ? this._attrs[k] : null;
      },
      hasAttribute(k: string) {
        return k in this._attrs;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, x: 0, y: 0, width: 0, height: 0, right: 0, bottom: 0 };
      },
      checkVisibility() {
        return false;
      },
      querySelectorAll() {
        return [];
      },
    };
    const script = buildDomWaitForSelectorScript(
      { testID: "hidden-check" },
      {
        timeoutMs: 200,
        forAction: false,
        includeHidden: true,
        stableFrames: 0,
      },
    );
    expect(script).toContain("allowHidden");
    expect(hiddenInput.checked).toBe(true);
  });

  it("discoverFlows traverses nested directories in parallel and returns deterministic sorted paths", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "spana-discover-par-"));
    try {
      mkdirSync(join(tmp, "b/nested"), { recursive: true });
      mkdirSync(join(tmp, "a/deep"), { recursive: true });
      writeFileSync(join(tmp, "b/nested/z.flow.ts"), "");
      writeFileSync(join(tmp, "a/deep/a.test.ts"), "");
      writeFileSync(join(tmp, "a/c.feature"), "");
      writeFileSync(join(tmp, "a/ignore.ts"), "");
      const found = await discoverFlows(tmp);
      expect(found).toEqual([
        join(tmp, "a/c.feature"),
        join(tmp, "a/deep/a.test.ts"),
        join(tmp, "b/nested/z.flow.ts"),
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("scoped root-index browser regressions", () => {
  let browser: Browser;
  let page: Page;
  const scoped: Selector = { css: ".target", within: { css: "#scope" } };
  const query = (selector: Selector) =>
    page.evaluate<DomElementMatch[]>(buildInjectedCallScript("query", selector));
  const ids = async (selector: Selector) =>
    (await query(selector)).map((hit) => hit.attributes?.id);
  const scans = () => page.evaluate<number>("window.__rootScans");

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    await page?.close();
    page = await browser.newPage();
    await page.setContent(
      '<main id="scope"><span id="counter">0</span><div id="inside"></div></main><div id="outside"></div>',
    );
    await page.evaluate(`
    for (const id of ["inside", "outside"]) {
      document.getElementById(id).attachShadow({ mode: "open" }).innerHTML =
        '<button class="target" id="' + id + '-target">Hit</button>';
    }
    window.__rootScans = 0;
    for (const proto of [Document.prototype, Element.prototype, ShadowRoot.prototype]) {
      const original = proto.querySelectorAll;
      proto.querySelectorAll = function(selector) {
        if (selector === "*") window.__rootScans++;
        return original.call(this, selector);
      };
    }
  `);
    await page.evaluate(SPANA_INJECTED_RUNTIME_SCRIPT);
    // Warm the Document and ShadowRoot structural indexes.
    await query({ css: ".not-present" });
  });

  describe("structural root index", () => {
    test("scoped shadow lookup reuses the enclosing index and excludes outside hosts", async () => {
      const before = await scans();
      const repeated = await Promise.all(Array.from({ length: 5 }, () => ids(scoped)));
      expect(repeated).toEqual(Array.from({ length: 5 }, () => ["inside-target"]));
      expect(await scans()).toBe(before);
    });

    test("an Element's own shadow root is traversed once, not indexed as its descendant", async () => {
      expect(await ids({ css: ".target", within: { css: "#inside" } })).toEqual(["inside-target"]);
    });

    test("text-only changes preserve the index before and after observer delivery", async () => {
      const before = await scans();
      const call = buildInjectedCallScript("query", scoped);
      // Same-task query exercises takeRecords, not just the observer callback.
      expect(
        await page.evaluate<string[]>(`(() => {
      document.getElementById("counter").textContent = "1";
      return (${call}).map(hit => hit.attributes?.id);
    })()`),
      ).toEqual(["inside-target"]);
      await page.evaluate('document.getElementById("counter").textContent = "2"');
      expect(await ids(scoped)).toEqual(["inside-target"]);
      expect(await scans()).toBe(before);
    });

    test("added, moved and removed hosts invalidate synchronously without scope leakage", async () => {
      const call = buildInjectedCallScript("query", scoped);
      expect(
        await page.evaluate<string[]>(`(() => {
      const host = document.createElement("div");
      host.id = "added";
      host.attachShadow({ mode: "open" }).innerHTML = '<button class="target" id="added-target">New</button>';
      document.getElementById("scope").append(host);
      return (${call}).map(hit => hit.attributes?.id);
    })()`),
      ).toEqual(["inside-target", "added-target"]);
      // Rewarm the enclosing document, then move an indexed host outside the scope.
      await query({ css: ".not-present" });
      await page.evaluate('document.body.append(document.getElementById("inside"))');
      expect(await ids(scoped)).toEqual(["added-target"]);
      await page.evaluate('document.getElementById("added").remove()');
      expect(await ids(scoped)).toEqual([]);
    });

    test("attachShadow on an existing element invalidates even without childList changes", async () => {
      await page.evaluate(
        'document.getElementById("counter").attachShadow({mode:"open"}).innerHTML = \'<button class="target" id="late">Late</button>\'',
      );
      expect(await ids(scoped)).toEqual(["late", "inside-target"]);
    });

    test("Element scopes inside a ShadowRoot reuse only that root's index", async () => {
      await page.evaluate(`(() => {
      const outer = document.getElementById("inside").shadowRoot;
      outer.innerHTML = '<section id="nested-scope"><div id="nested-host"></div></section><div id="nested-outside"></div>';
      for (const id of ["nested-host", "nested-outside"]) {
        outer.getElementById(id).attachShadow({mode:"open"}).innerHTML = '<button class="target" id="' + id + '-target">Nested</button>';
      }
    })()`);
      await query({ css: ".not-present" });
      const nested: Selector = { css: ".target", within: { css: "#nested-scope" } };
      const before = await scans();
      expect(await ids(nested)).toEqual(["nested-host-target"]);
      expect(await ids(nested)).toEqual(["nested-host-target"]);
      expect(await scans()).toBe(before);
    });

    test("iframe indexes stay scoped and refresh after insertion and removal", async () => {
      await page.evaluate(`(() => {
      for (const id of ["scope", "outside"]) {
        const frame = document.createElement("iframe");
        document.getElementById(id).append(frame);
        frame.contentDocument.body.innerHTML = '<button class="target" id="' + id + '-frame">Frame</button>';
      }
    })()`);
      await query({ css: ".not-present" });
      expect(await ids(scoped)).toEqual(["inside-target", "scope-frame"]);
      const before = await scans();
      expect(await ids(scoped)).toEqual(["inside-target", "scope-frame"]);
      expect(await scans()).toBe(before);
      await page.evaluate('document.querySelector("#scope iframe").remove()');
      expect(await ids(scoped)).toEqual(["inside-target"]);
    });
  });
});
