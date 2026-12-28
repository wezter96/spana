import { runEffectPromise } from "../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import {
  buildDomFillScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForMatchScript,
  buildDomWaitForSelectorScript,
  type DomChannel,
} from "../channels/dom-channel.js";
import { waitForNotVisible } from "../smart/auto-wait.js";
import { createCoordinator } from "../smart/coordinator.js";
import { makeLightweightCdpDriver } from "../drivers/cdp-browser.js";
import type { MinimalWebSocket } from "../channels/cdp-client.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { applyShard } from "./runner.js";
import { deterministicImpactFilter, type FilterCandidate } from "./filters.js";
import { compareScreenshots } from "./screenshot-compare.js";
import { isNativeAcceleratorActive } from "./native-accel.js";
import { tokenizeXML } from "../drivers/common/xml-tokenizer.js";
import { PNG } from "pngjs";
import {
  createApiClient,
  createApiFixture,
  createFlowWithFixtures,
  definePersona,
  PersonaAuthCache,
} from "../api/fixtures.js";
import type { Element } from "../schemas/element.js";
import type { FlowContext } from "../api/flow.js";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import { DriverError } from "../errors.js";
import { isRecord } from "./type-guards.js";
import { rejectionOf } from "../testing/rejection-of.js";

function isElement(value: unknown): value is Element {
  if (!isRecord(value)) return false;
  const bounds = value["bounds"];
  return (
    isRecord(bounds) &&
    typeof bounds["x"] === "number" &&
    typeof bounds["y"] === "number" &&
    typeof bounds["width"] === "number" &&
    typeof bounds["height"] === "number"
  );
}

const parseElement = (raw: string): Element => {
  const parsed: unknown = JSON.parse(raw);
  if (!isElement(parsed)) throw new Error("Invalid element JSON");
  return parsed;
};

type WsListener = Parameters<MinimalWebSocket["addEventListener"]>[1];

const CdpReqSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: z
    .object({
      authenticatorId: z.string().optional(),
    })
    .optional(),
  sessionId: z.string().optional(),
});

type ParsedCdpReq = z.infer<typeof CdpReqSchema>;

function parseCdpReq(raw: string): ParsedCdpReq {
  const parsed: unknown = JSON.parse(raw);
  return CdpReqSchema.parse(parsed);
}

function beginFlow(driver: RawDriverService, flowName: string) {
  if (!driver.beginFlow) throw new Error("Expected driver.beginFlow");
  return runEffectPromise(driver.beginFlow(flowName));
}

function getRawPage(driver: RawDriverService) {
  if (!driver.getRawPage) throw new Error("Expected driver.getRawPage");
  return driver.getRawPage();
}

function getVirtualCredentials(driver: RawDriverService) {
  if (!driver.getVirtualCredentials) throw new Error("Expected driver.getVirtualCredentials");
  return runEffectPromise(driver.getVirtualCredentials());
}

function newTab(driver: RawDriverService, url?: string) {
  if (!driver.newTab) throw new Error("Expected driver.newTab");
  return runEffectPromise(driver.newTab(url));
}

function getTabIds(driver: RawDriverService) {
  if (!driver.getTabIds) throw new Error("Expected driver.getTabIds");
  return runEffectPromise(driver.getTabIds());
}

function switchToTab(driver: RawDriverService, index: number) {
  if (!driver.switchToTab) throw new Error("Expected driver.switchToTab");
  return runEffectPromise(driver.switchToTab(index));
}

function closeTab(driver: RawDriverService) {
  if (!driver.closeTab) throw new Error("Expected driver.closeTab");
  return runEffectPromise(driver.closeTab());
}

function setNetworkConditions(
  driver: RawDriverService,
  ...args: Parameters<NonNullable<RawDriverService["setNetworkConditions"]>>
) {
  if (!driver.setNetworkConditions) throw new Error("Expected driver.setNetworkConditions");
  return runEffectPromise(driver.setNetworkConditions(...args));
}

function createTestFlowContext(appOverrides: Partial<PromiseApp> = {}): FlowContext {
  const driver = createBaseDriver();
  const baseApp = createPromiseApp(driver, "http://localhost", { parse: parseElement });
  function skipImpl(reason?: string): never;
  function skipImpl(condition: boolean, reason?: string): void;
  function skipImpl(conditionOrReason?: boolean | string): void {
    if (typeof conditionOrReason === "boolean") return;
    throw new Error(conditionOrReason ?? "skipped");
  }
  return {
    app: { ...baseApp, ...appOverrides },
    expect: createPromiseExpect(driver, { parse: parseElement }),
    platform: "web",
    sessions: {
      open: async () => {
        throw new Error("not implemented");
      },
    },
    workerIndex: 0,
    parallelIndex: 0,
    skip: skipImpl,
  };
}

function createBaseDriver(domChannel?: DomChannel): RawDriverService {
  return {
    domChannel,
    dumpHierarchy: Effect.succeed(
      JSON.stringify({ bounds: { x: 0, y: 0, width: 1280, height: 720 }, children: [] }),
    ),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1, 2, 3])),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "test",
      name: "Test",
      isEmulator: false,
      screenWidth: 1280,
      screenHeight: 720,
      driverType: "playwright",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "not implemented" })),
  };
}

describe("in-page actionability & zero-polling DOM waits", () => {
  test("buildDomWaitForSelectorScript uses light-DOM fast path, TreeWalker, and full actionability", () => {
    const script = buildDomWaitForSelectorScript({ testID: "submit" }, { forAction: true });
    expect(script).toContain("__SPANA_APP_READY__");
    expect(script).toContain("deepElementFromPoint");
    expect(script).toContain("isHitTestClear");
    expect(script).toContain("ensureInViewport");
    expect(script).toContain("requestAnimationFrame");
    expect(script).toContain("__spana_instant_anim");
    expect(script).toContain("findTextInRoot");
    expect(script).toContain("searchRoot");

    const fillScript = buildDomFillScript({ testID: "email" }, "alice@example.com");
    expect(fillScript).toContain("HTMLInputElement");
    expect(fillScript).toContain("alice@example.com");
  });

  test("buildDomWaitForHiddenScript and buildDomWaitForMatchScript emit reactive MutationObserver scripts", () => {
    const hiddenScript = buildDomWaitForHiddenScript({ testID: "spinner" }, { timeoutMs: 2000 });
    expect(hiddenScript).toContain("MutationObserver");
    expect(hiddenScript).toContain("isHiddenNow");

    const matchScript = buildDomWaitForMatchScript(
      { testID: "status" },
      { kind: "containsText", expected: "Saved", timeoutMs: 2000 },
    );
    expect(matchScript).toContain("MutationObserver");
    expect(matchScript).toContain("containsText");
    expect(matchScript).toContain("Saved");
  });

  test("waitForNotVisible uses reactive domChannel.waitForHidden without polling backoff", async () => {
    let calls = 0;
    const domChannel: DomChannel = {
      kind: "playwright",
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      evaluate: async () => {
        throw new Error("not implemented");
      },
      query: async () => [],
      waitForHidden: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 12));
        return true;
      },
      tapDom: async () => true,
    };
    const driver = createBaseDriver(domChannel);
    const parse = parseElement;

    // timeout=250 < pollInterval=500: only succeeds if reactive waitForHidden resolves without sleeping on pollInterval
    await runEffectPromise(
      waitForNotVisible(driver, { testID: "loading" }, parse, {
        timeout: 250,
        pollInterval: 500,
        platform: "web",
      }),
    );
    expect(calls).toBe(1);
  });

  test("coordinator assertText / assertValue / assertAttribute use reactive domChannel.waitForMatch", async () => {
    const seenKinds: string[] = [];
    const domChannel: DomChannel = {
      kind: "cdp",
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      evaluate: async () => {
        throw new Error("not implemented");
      },
      query: async () => [],
      waitForMatch: async (_sel, opts) => {
        seenKinds.push(opts.kind);
        return { matched: true, actual: opts.expected ?? "ok" };
      },
      tapDom: async () => true,
    };
    const driver = createBaseDriver(domChannel);
    const coord = createCoordinator(driver, {
      parse: parseElement,
      platform: "web",
    });

    await runEffectPromise(coord.assertText({ testID: "h1" }, "Welcome"));
    await runEffectPromise(coord.assertContainsText({ testID: "h1" }, "Wel"));
    await runEffectPromise(coord.assertMatchesText({ testID: "h1" }, /^Wel/));
    await runEffectPromise(coord.assertValue({ testID: "email" }, "a@b.co"));
    await runEffectPromise(coord.assertAttribute({ testID: "btn" }, "data-state", "ready"));
    await runEffectPromise(coord.assertAccessibilityLabel({ testID: "btn" }, "Save"));

    expect(seenKinds).toEqual([
      "text",
      "containsText",
      "matchesText",
      "value",
      "attribute",
      "accessibilityLabel",
    ]);
  });

  test("coordinator falls back to bridge query when CSP blocks reactive eval", async () => {
    const match = {
      id: "status",
      tag: "div",
      text: "Saved",
      textContent: "Saved",
      rect: { x: 0, y: 0, width: 100, height: 24 },
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      viewportWidth: 1280,
      viewportHeight: 720,
      visible: true,
      enabled: true,
      clickable: true,
    };
    let waitForMatchCalls = 0;
    const domChannel: DomChannel = {
      kind: "bridge",
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      evaluate: async () => {
        throw new Error("not implemented");
      },
      query: async () => [match],
      waitForMatch: async () => {
        waitForMatchCalls += 1;
        throw new Error(
          "EvalError: Evaluating a string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval' is not allowed",
        );
      },
      tapDom: async () => true,
    };
    const driver = createBaseDriver(domChannel);
    const coord = createCoordinator(driver, {
      parse: parseElement,
      platform: "web",
    });

    await runEffectPromise(
      coord.assertText({ testID: "status" }, "Saved", { timeout: 200, pollInterval: 10 }),
    );
    expect(waitForMatchCalls).toBe(1);
  });

  test("CSP query fallback preserves live checked state for negated checked assertions", async () => {
    const match = {
      id: "terms",
      tag: "input",
      rect: { x: 0, y: 0, width: 20, height: 20 },
      scrollX: 0,
      scrollY: 0,
      devicePixelRatio: 1,
      viewportWidth: 1280,
      viewportHeight: 720,
      visible: true,
      enabled: true,
      clickable: true,
      checked: true,
    };
    const domChannel: DomChannel = {
      kind: "bridge",
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      evaluate: async () => {
        throw new Error("not implemented");
      },
      query: async () => [match],
      waitForMatch: async () => {
        throw new Error(
          "EvalError: Evaluating a string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval' is not allowed",
        );
      },
      tapDom: async () => true,
    };
    const driver = createBaseDriver(domChannel);
    const check = createPromiseExpect(driver, { parse: parseElement, platform: "web" });

    const message = await rejectionOf(
      check({ testID: "terms" }).not.toBeChecked({ timeout: 100, pollInterval: 10 }),
    );
    expect(message).toContain("NOT to be checked");
  });

  test("coordinator.fill uses atomic 1-RTT domChannel.fillDom on web", async () => {
    const filled: Array<{ sel: unknown; val: string }> = [];
    const domChannel: DomChannel = {
      kind: "cdp",
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      evaluate: async () => {
        throw new Error("not implemented");
      },
      query: async () => [],
      fillDom: async (sel, val) => {
        filled.push({ sel, val });
        return true;
      },
      tapDom: async () => true,
    };
    const driver = createBaseDriver(domChannel);
    const coord = createCoordinator(driver, {
      parse: parseElement,
      platform: "web",
    });

    await runEffectPromise(coord.fill({ testID: "email" }, "hello@spana.dev"));
    expect(filled).toEqual([{ sel: { testID: "email" }, val: "hello@spana.dev" }]);
  });
});

describe("direct CDP driver isolated browser contexts, prefetch & WebAuthn", () => {
  test("creates isolated contexts, swaps pre-warmed context on beginFlow, and supports WebAuthn", async () => {
    const sent: Array<{
      method: string;
      params?: ParsedCdpReq["params"];
      sessionId?: string | undefined;
    }> = [];
    let ctxSeq = 1;
    let targetSeq = 1;
    let sessionSeq = 1;

    const replyFor = (method: string) => {
      switch (method) {
        case "Target.createBrowserContext":
          return { browserContextId: `ctx-${ctxSeq++}` };
        case "Target.createTarget":
          return { targetId: `tgt-${targetSeq++}` };
        case "Target.attachToTarget":
          return { sessionId: `sid-${sessionSeq++}` };
        case "WebAuthn.addVirtualAuthenticator":
          return { authenticatorId: "auth-42" };
        case "WebAuthn.getCredentials":
          return {
            credentials: [
              {
                credentialId: "cred-1",
                isResidentCredential: true,
                rpId: "localhost",
                signCount: 1,
              },
            ],
          };
        case "Runtime.evaluate":
          return { result: { type: "number", value: 6 } };
        default:
          return {};
      }
    };

    const mockWs = {
      readyState: 1,
      listeners: new Map<string, Set<WsListener>>(),
      addEventListener(type: string, fn: WsListener) {
        let s = this.listeners.get(type);
        if (!s) {
          s = new Set();
          this.listeners.set(type, s);
        }
        s.add(fn);
      },
      send(raw: string) {
        const req = parseCdpReq(raw);
        sent.push({ method: req.method, params: req.params, sessionId: req.sessionId });
        const result = replyFor(req.method);

        const msgListeners = this.listeners.get("message");
        queueMicrotask(() => {
          for (const fn of msgListeners ?? []) {
            fn({ data: JSON.stringify({ id: req.id, result }) });
          }
        });
      },
      close() {
        this.readyState = 3;
      },
    };

    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9350/devtools/browser/abc",
        useBrowserContexts: true,
        freshContextPerFlow: true,
        contextIsolation: "fresh",
        virtualAuthenticator: true,
        createWebSocket: () => mockWs,
      }),
    );

    // First flow uses initial context (ctx-1 / sid-1) and prefetches ctx-2
    await beginFlow(driver, "flow-1");
    const rawPage1 = getRawPage(driver);
    expect(isRecord(rawPage1) ? rawPage1["sessionId"] : undefined).toBe("sid-1");

    // Multi-arg evaluate
    const sum = await runEffectPromise(
      driver.evaluate((a: number, b: number, c: number) => a + b + c, 1, 2, 3),
    );
    expect(sum).toBe(6);

    // Virtual authenticator credentials
    const creds = await getVirtualCredentials(driver);
    expect(creds).toHaveLength(1);
    expect(creds[0]?.credentialId).toBe("cred-1");

    // Second flow swaps to prefetched ctx-2 / sid-2 and disposes ctx-1 in background
    await beginFlow(driver, "flow-2");
    const rawPage2 = getRawPage(driver);
    expect(isRecord(rawPage2) ? rawPage2["sessionId"] : undefined).toBe("sid-2");

    // Multi-tab management & network conditions over direct CDP
    const tab2 = await newTab(driver, "https://example.com");
    expect(tab2).toMatch(/^tab-/);
    const tabIds = await getTabIds(driver);
    expect(tabIds).toHaveLength(2);
    await switchToTab(driver, 0);
    await closeTab(driver);
    expect(await getTabIds(driver)).toHaveLength(1);
    await setNetworkConditions(driver, { profile: "3g" });

    await runEffectPromise(driver.killApp(""));
    expect(sent.some((m) => m.method === "Target.createBrowserContext")).toBe(true);
    expect(sent.some((m) => m.method === "Target.disposeBrowserContext")).toBe(true);
    expect(sent.some((m) => m.method === "WebAuthn.addVirtualAuthenticator")).toBe(true);
    expect(sent.some((m) => m.method === "Network.emulateNetworkConditions")).toBe(true);
  });

  test("tracks virtual authenticator per tab across newTab, switchToTab, closeTab, and hot-cache beginFlow", async () => {
    const sent: Array<{
      method: string;
      params?: ParsedCdpReq["params"];
      sessionId?: string | undefined;
    }> = [];
    let ctxSeq = 1;
    let targetSeq = 1;
    let sessionSeq = 1;
    let authSeq = 1;
    // Map of sessionId -> Set of authenticatorIds currently attached to that session
    const sessionAuths = new Map<string, Set<string>>();

    const handleReq = (req: ParsedCdpReq) => {
      switch (req.method) {
        case "Target.createBrowserContext":
          return { result: { browserContextId: `ctx-${ctxSeq++}` } };
        case "Target.createTarget":
          return { result: { targetId: `tgt-${targetSeq++}` } };
        case "Target.attachToTarget":
          return { result: { sessionId: `sid-${sessionSeq++}` } };
        case "WebAuthn.addVirtualAuthenticator": {
          const authId = `auth-${authSeq++}`;
          const sid = req.sessionId ?? "";
          let set = sessionAuths.get(sid);
          if (!set) {
            set = new Set();
            sessionAuths.set(sid, set);
          }
          set.add(authId);
          return { result: { authenticatorId: authId } };
        }
        case "WebAuthn.disable":
          sessionAuths.delete(req.sessionId ?? "");
          return { result: {} };
        case "WebAuthn.getCredentials":
        case "WebAuthn.clearCredentials": {
          const authId = req.params?.authenticatorId ?? "";
          const known = sessionAuths.get(req.sessionId ?? "");
          if (!known || !known.has(authId)) {
            return {
              error: {
                code: -32602,
                message: `Could not find a Virtual Authenticator matching the ID (${authId})`,
              },
            };
          }
          return req.method === "WebAuthn.getCredentials"
            ? { result: { credentials: [] } }
            : { result: {} };
        }
        case "Runtime.evaluate":
          return { result: { result: { type: "number", value: 1 } } };
        default:
          return { result: {} };
      }
    };

    const mockWs = {
      readyState: 1,
      listeners: new Map<string, Set<WsListener>>(),
      addEventListener(type: string, fn: WsListener) {
        let s = this.listeners.get(type);
        if (!s) {
          s = new Set();
          this.listeners.set(type, s);
        }
        s.add(fn);
      },
      send(raw: string) {
        const req = parseCdpReq(raw);
        sent.push({ method: req.method, params: req.params, sessionId: req.sessionId });
        const payload = handleReq(req);

        const msgListeners = this.listeners.get("message");
        queueMicrotask(() => {
          for (const fn of msgListeners ?? []) {
            fn({ data: JSON.stringify({ id: req.id, ...payload }) });
          }
        });
      },
      close() {
        this.readyState = 3;
      },
    };

    const driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: "ws://127.0.0.1:9350/devtools/browser/abc",
        useBrowserContexts: true,
        freshContextPerFlow: true,
        contextIsolation: "hot-cache",
        virtualAuthenticator: true,
        createWebSocket: () => mockWs,
      }),
    );

    // Flow 1: tab 0 gets sid-1 / auth-1
    await beginFlow(driver, "flow-1");
    await getVirtualCredentials(driver);
    expect(sent.at(-1)).toMatchObject({
      method: "WebAuthn.getCredentials",
      sessionId: "sid-1",
      params: { authenticatorId: "auth-1" },
    });

    // newTab creates sid-2 / auth-2 and switches active authenticator to auth-2
    await newTab(driver, "https://example.com");
    await getVirtualCredentials(driver);
    expect(sent.at(-1)).toMatchObject({
      method: "WebAuthn.getCredentials",
      sessionId: "sid-2",
      params: { authenticatorId: "auth-2" },
    });

    // switchToTab(0) restores sid-1 / auth-1
    await switchToTab(driver, 0);
    await getVirtualCredentials(driver);
    expect(sent.at(-1)).toMatchObject({
      method: "WebAuthn.getCredentials",
      sessionId: "sid-1",
      params: { authenticatorId: "auth-1" },
    });

    // closeTab() closes tab 0 and falls back to tab 1 (sid-2 / auth-2)
    await closeTab(driver);
    await getVirtualCredentials(driver);
    expect(sent.at(-1)).toMatchObject({
      method: "WebAuthn.getCredentials",
      sessionId: "sid-2",
      params: { authenticatorId: "auth-2" },
    });

    // Flow 2 (hot-cache): clears auth-2 on sid-2 without adding a duplicate authenticator
    const addCountBeforeFlow2 = sent.filter(
      (m) => m.method === "WebAuthn.addVirtualAuthenticator",
    ).length;
    await beginFlow(driver, "flow-2");
    const clearCallsFlow2 = sent.filter((m) => m.method === "WebAuthn.clearCredentials");
    expect(clearCallsFlow2.at(-1)).toMatchObject({
      sessionId: "sid-2",
      params: { authenticatorId: "auth-2" },
    });
    expect(sent.filter((m) => m.method === "WebAuthn.addVirtualAuthenticator").length).toBe(
      addCountBeforeFlow2,
    );
    expect(sessionAuths.get("sid-2")?.size).toBe(1);

    // Leaving an extra tab open at end of flow: beginFlow closes tab 1 and restores tab 0's auth-2
    await newTab(driver, "https://example.com/extra");
    const addCountBeforeFlow3 = sent.filter(
      (m) => m.method === "WebAuthn.addVirtualAuthenticator",
    ).length;
    await beginFlow(driver, "flow-3");
    const clearCallsFlow3 = sent.filter((m) => m.method === "WebAuthn.clearCredentials");
    expect(clearCallsFlow3.at(-1)).toMatchObject({
      sessionId: "sid-2",
      params: { authenticatorId: "auth-2" },
    });
    expect(sent.filter((m) => m.method === "WebAuthn.addVirtualAuthenticator").length).toBe(
      addCountBeforeFlow3,
    );

    await runEffectPromise(driver.killApp(""));
  });
});

describe("API setup client & per-persona auth cache", () => {
  test("createApiClient executes HTTP calls and runs onCleanup hooks in strict LIFO order", async () => {
    const calls: Array<{ url: string; method: string; body?: string | undefined }> = [];
    const api = createApiClient({
      baseUrl: "http://localhost:3000/api",
      headers: { authorization: "Bearer secret" },
      fetchFn: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          calls.push({
            url:
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url,
            method: init?.method ?? "GET",
            body: typeof init?.body === "string" ? init.body : undefined,
          });
          return new Response(JSON.stringify({ id: "item-1" }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        },
        { preconnect: fetch.preconnect },
      ),
    });

    const res = await api.post<{ id: string }>("/items", { name: "Alpha" });
    expect(res.status).toBe(201);
    expect(res.data.id).toBe("item-1");
    expect(calls[0]?.url).toBe("http://localhost:3000/api/items");

    const order: string[] = [];
    api.onCleanup(async () => {
      order.push("first-registered");
    });
    api.onCleanup(async () => {
      order.push("second-registered");
    });
    await api.cleanup();
    expect(order).toEqual(["second-registered", "first-registered"]);
  });

  test("createApiFixture cleans up even if the flow throws", async () => {
    const cleaned: string[] = [];
    const flowWithApi = createFlowWithFixtures({
      fixtures: {
        api: createApiFixture({
          baseUrl: "http://localhost:3000/api",
          fetchFn: Object.assign(async () => new Response("{}", { status: 200 }), {
            preconnect: fetch.preconnect,
          }),
        }),
      },
    });

    const f = flowWithApi("failing flow", async ({ api }) => {
      api.onCleanup(() => {
        cleaned.push("rolled-back");
      });
      throw new Error("boom");
    });

    expect(await rejectionOf(f.fn(createTestFlowContext()))).toContain("boom");
    expect(cleaned).toEqual(["rolled-back"]);
  });

  test("PersonaAuthCache signs in once across concurrent calls and restores cached state", async () => {
    let signInCount = 0;
    const restoredStorage: unknown[] = [];

    const admin = definePersona("admin", {
      signIn: async () => {
        signInCount += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { storage: { localStorage: { token: "jwt-123" } } };
      },
    });

    const cache = new PersonaAuthCache();
    const makeCtx = (): FlowContext =>
      createTestFlowContext({
        setStorage: async (entries) => {
          restoredStorage.push(entries);
        },
        openLink: async () => {},
      });

    await Promise.all([cache.authenticate(admin, makeCtx()), cache.authenticate(admin, makeCtx())]);
    expect(signInCount).toBe(1);

    await cache.authenticate(admin, makeCtx());
    expect(signInCount).toBe(1);
    expect(restoredStorage).toHaveLength(1);
    expect(restoredStorage[0]).toEqual({ localStorage: { token: "jwt-123" } });
  });
});

describe("LPT balanced sharding & deterministic zero-AI impact filter", () => {
  test("applyShard uses LPT bin-packing when durationHintsMs are provided", () => {
    const flows = [
      { name: "slow-a" },
      { name: "med-b" },
      { name: "med-c" },
      { name: "fast-d" },
      { name: "fast-e" },
      { name: "fast-f" },
    ];
    const hints: Record<string, number> = {
      "slow-a": 10000,
      "med-b": 5000,
      "med-c": 4000,
      "fast-d": 3000,
      "fast-e": 2000,
      "fast-f": 1000,
    };

    const s1 = applyShard(
      flows,
      { current: 1, total: 2 },
      { durationHintsMs: hints, getName: (f) => f.name },
    );
    const s2 = applyShard(
      flows,
      { current: 2, total: 2 },
      { durationHintsMs: hints, getName: (f) => f.name },
    );

    const sum = (arr: typeof flows) => arr.reduce((acc, f) => acc + (hints[f.name] ?? 0), 0);
    // Total is 25000ms -> balanced shards should be 13000ms vs 12000ms (vs naive 19000 vs 6000!)
    expect(Math.abs(sum(s1) - sum(s2))).toBeLessThanOrEqual(2000);
    expect(s1.length + s2.length).toBe(flows.length);
  });

  test("deterministicImpactFilter traces transitive static imports with 0 AI calls", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-impact-"));
    try {
      mkdirSync(join(root, "src/checkout"), { recursive: true });
      mkdirSync(join(root, "src/profile"), { recursive: true });
      mkdirSync(join(root, "flows"), { recursive: true });

      writeFileSync(join(root, "src/checkout/pricing.ts"), "export const tax = 0.25;\n");
      writeFileSync(
        join(root, "src/checkout/cart.ts"),
        'import { tax } from "./pricing.js";\nexport const total = 1 + tax;\n',
      );
      writeFileSync(join(root, "src/profile/avatar.ts"), "export const avatar = 'ok';\n");
      writeFileSync(
        join(root, "flows/checkout.flow.ts"),
        'import { total } from "../src/checkout/cart.js";\nexport default total;\n',
      );
      writeFileSync(
        join(root, "flows/profile.flow.ts"),
        'import { avatar } from "../src/profile/avatar.js";\nexport default avatar;\n',
      );

      const candidates: FilterCandidate[] = [
        { id: "checkout", name: "checkout", file: "flows/checkout.flow.ts", tags: ["checkout"] },
        { id: "profile", name: "profile", file: "flows/profile.flow.ts", tags: ["profile"] },
      ];

      const filter = deterministicImpactFilter();
      const out = await filter.filter(candidates, {
        cwd: root,
        platforms: ["web"],
        changes: {
          baseRef: "main",
          files: ["src/checkout/pricing.ts"],
          entries: [{ path: "src/checkout/pricing.ts", status: "M" }],
          diff: "",
          diffBytes: 0,
          truncated: false,
        },
      });

      expect(out.exclude["checkout"]).toBeUndefined();
      expect(out.exclude["profile"]).toBeDefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Rust native accelerator (visual regression PNG diff & quick-xml tokenizer)", () => {
  function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
    const png = new PNG({ width, height });
    for (let i = 0; i < width * height * 4; i += 4) {
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
    return PNG.sync.write(png);
  }

  test("loads Rust native library when built and performs fast PNG diff + XML tokenization", () => {
    expect(typeof isNativeAcceleratorActive()).toBe("boolean");

    const red = makeSolidPng(64, 64, 220, 40, 40);
    const blue = makeSolidPng(64, 64, 40, 80, 220);

    const same = compareScreenshots(red, red);
    expect(same.match).toBe(true);
    expect(same.diffPixelCount).toBe(0);

    const diff = compareScreenshots(red, blue, { threshold: 0.2, maxDiffPixelRatio: 0.01 });
    expect(diff.match).toBe(false);
    expect(diff.diffPixelCount).toBe(64 * 64);
    expect(diff.diffPixelRatio).toBeCloseTo(1, 2);
    expect(diff.diffImage).toBeDefined();
    expect(diff.diffImage?.byteLength).toBeGreaterThan(50);

    const xml = `<?xml version="1.0"?><hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2400]" enabled="true"><android.widget.Button text="Continue" resource-id="btn-ok" enabled="true" /></android.widget.FrameLayout></hierarchy>`;
    const nodes = tokenizeXML(xml, "hierarchy");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.tagName).toBe("android.widget.FrameLayout");
    expect(nodes[0]?.children).toHaveLength(1);
    expect(nodes[0]?.children[0]?.attrs["resource-id"]).toBe("btn-ok");
  });
});
