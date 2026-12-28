import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import type { DomChannel } from "../channels/dom-channel.js";
import { byRole } from "../schemas/selector.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "./cdp-browser.js";
import { classifyError } from "../report/classify-error.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

function conformancePage(reactive: boolean, lateFrame: boolean): string {
  return `<!doctype html><html><body style="margin:0;min-height:1600px">
  <form data-testid="checkout-form" class="checkout" aria-label="Checkout">
    <label data-testid="email-label" for="email">Email</label>
    <input id="email" data-testid="email" type="email" autocomplete="off">
    <button data-testid="save" type="button" class="primary action" aria-label="Save changes">Save changes</button>
    <button data-testid="hidden-action" type="button" hidden>Hidden action</button>
    <button data-testid="disabled-action" type="button" disabled>Disabled action</button>
    <div data-testid="status">Idle</div>
    <div data-testid="spinner">Loading</div>
  </form>
  <div id="shadow-host"></div>
  <iframe id="frame" data-testid="frame" title="payment frame" src="/frame-one"></iframe>
  <iframe id="frame-two" title="second payment frame" src="/frame-two"></iframe>
  <iframe class="cross-frame" title="visible cross-origin frame" src="${crossBase}/frame-visible"></iframe>
  <iframe class="cross-frame" title="hidden cross-origin frame" src="${crossBase}/frame-hidden" hidden></iframe>
  <iframe class="hidden-only-frame" src="${crossBase}/frame-hidden" hidden></iframe>
  <div style="height:1100px"></div>
  <button data-testid="below-fold">Below fold</button>
  <script>
    window.__taps = 0;
    window.__inputEvents = [];
    document.querySelector('[data-testid="save"]').addEventListener('click', () => {
      window.__taps += 1;
    });
    const email = document.querySelector('[data-testid="email"]');
    email.addEventListener('input', () => window.__inputEvents.push('input'));
    email.addEventListener('change', () => window.__inputEvents.push('change'));
    const shadow = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    shadow.innerHTML = '<button data-testid="shadow-save">Shadow Save</button><iframe class="shadow-cross-frame nested-order-frame" src="${crossBase}/frame-visible"></iframe>';
    ${
      reactive
        ? `setTimeout(() => {
      const late = document.createElement('div');
      late.dataset.testid = 'late';
      late.textContent = 'Late ready';
      document.body.append(late);
      document.querySelector('[data-testid="spinner"]').remove();
      document.querySelector('[data-testid="status"]').textContent = 'Saved';
    }, 80);`
        : ""
    }
    ${
      lateFrame
        ? `setTimeout(() => {
      const frame = document.createElement('iframe');
      frame.className = 'late-frame';
      document.body.append(frame);
    }, 80);`
        : ""
    }
  </script>
</body></html>`;
}

let server: http.Server;
let crossServer: http.Server;
let base = "";
let crossBase = "";
let browser: DirectCdpBrowserHandle;
let cdpDriver: RawDriverService;
let pwDriver: RawDriverService;

beforeAll(async () => {
  const handler: http.RequestListener = (req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url?.startsWith("/frame-one") === true) {
      res.end(
        `<button data-testid="frame-save">Frame Save</button><iframe class="nested-cross-frame nested-order-frame" src="${crossBase}/frame-visible"></iframe>`,
      );
      return;
    }
    if (req.url?.startsWith("/frame-two") === true) {
      res.end('<button data-testid="frame-save">Frame Save Two</button>');
      return;
    }
    if (req.url?.startsWith("/frame-visible") === true) {
      res.end("<html><body>Visible cross frame</body></html>");
      return;
    }
    if (req.url?.startsWith("/frame-hidden") === true) {
      res.end("<html><body>Hidden cross frame</body></html>");
      return;
    }
    res.end(
      conformancePage(
        req.url?.includes("reactive=1") === true,
        req.url?.includes("late-frame=1") === true,
      ),
    );
  };
  server = http.createServer(handler);
  crossServer = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  await new Promise<void>((resolve) => crossServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const crossAddr = crossServer.address();
  if (!addr || typeof addr === "string" || !crossAddr || typeof crossAddr === "string") {
    throw new Error("Expected TCP server address");
  }
  base = `http://127.0.0.1:${addr.port}`;
  crossBase = `http://127.0.0.1:${crossAddr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  cdpDriver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      baseUrl: base,
      useBrowserContexts: true,
      waitUntil: "load",
    }),
  );
  pwDriver = await runEffectPromise(
    makePlaywrightDriver({ headless: true, baseUrl: base, waitUntil: "load" }),
  );
}, 30_000);

afterAll(async () => {
  if (cdpDriver) await runEffectPromise(cdpDriver.killApp("")).catch(() => {});
  if (pwDriver) await runEffectPromise(pwDriver.killApp("")).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  server?.close();
  crossServer?.close();
}, 20_000);

const engines = [
  ["Direct CDP", () => cdpDriver],
  ["Playwright", () => pwDriver],
] as const;

function appFor(driver: RawDriverService): PromiseApp {
  return createPromiseApp(
    driver,
    base,
    { parse: parseWebHierarchy, platform: "web", defaults: { timeout: 1_500, platform: "web" } },
    undefined,
    { platform: "web" },
  );
}

function requireDomChannel(driver: RawDriverService): DomChannel {
  if (!driver.domChannel) throw new Error("Expected driver to expose a DOM channel");
  return driver.domChannel;
}

async function openConformancePage(
  driver: RawDriverService,
  reactive = false,
): Promise<DomChannel> {
  await runEffectPromise(driver.openLink(reactive ? `${base}/?reactive=1` : base));
  const channel = requireDomChannel(driver);
  await channel.connect();
  return channel;
}

function requireFillDom(channel: DomChannel): NonNullable<DomChannel["fillDom"]> {
  if (!channel.fillDom) throw new Error(`DOM channel "${channel.kind}" is missing fillDom`);
  return channel.fillDom.bind(channel);
}

function requireFocusDom(channel: DomChannel): NonNullable<DomChannel["focusDom"]> {
  if (!channel.focusDom) throw new Error(`DOM channel "${channel.kind}" is missing focusDom`);
  return channel.focusDom.bind(channel);
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`Expected an Error rejection, got ${String(error)}`, { cause: error });
  }
  throw new Error("Expected promise to reject");
}

function requireEvaluateInFrame(channel: DomChannel): NonNullable<DomChannel["evaluateInFrame"]> {
  if (!channel.evaluateInFrame) {
    throw new Error(`DOM channel "${channel.kind}" is missing evaluateInFrame`);
  }
  return channel.evaluateInFrame.bind(channel);
}

function requireScrollIntoView(channel: DomChannel): NonNullable<DomChannel["scrollIntoView"]> {
  if (!channel.scrollIntoView) {
    throw new Error(`DOM channel "${channel.kind}" is missing scrollIntoView`);
  }
  return channel.scrollIntoView.bind(channel);
}

describe.each(engines)("browser-backed DOM channel conformance — %s", (_name, getDriver) => {
  test("resolves testID, role, Shadow DOM, and same-origin iframe selectors", async () => {
    const channel = await openConformancePage(getDriver());

    const testIdMatches = await channel.query({ testID: "save" });
    expect(testIdMatches).toHaveLength(1);
    expect(testIdMatches[0]).toMatchObject({
      text: "Save changes",
      tag: "button",
      visible: true,
      enabled: true,
      clickable: true,
    });

    expect(await channel.query(byRole("button", { name: "Save changes" }))).toHaveLength(1);

    const shadowMatches = await channel.query({ testID: "shadow-save" });
    expect(shadowMatches).toHaveLength(1);
    expect(shadowMatches[0]?.inShadowDom).toBe(true);

    const frameMatches = await channel.query({ testID: "frame-save" });
    expect(frameMatches).toHaveLength(2);
    expect(frameMatches.every((match) => match.inIframe)).toBe(true);
  });

  test("performs tap, fill, focus, and scroll-into-view DOM actions", async () => {
    const driver = getDriver();
    const channel = await openConformancePage(driver);

    expect(await channel.tapDom({ testID: "save" })).toBe(true);
    expect(await channel.evaluate<number>("window.__taps")).toBe(1);

    const fillDom = requireFillDom(channel);
    expect(await fillDom({ testID: "email" }, "person@example.com")).toBe(true);
    expect(
      await channel.evaluate<string>(`document.querySelector('[data-testid="email"]').value`),
    ).toBe("person@example.com");
    expect(await channel.evaluate<string[]>("window.__inputEvents")).toEqual(["input", "change"]);

    const focusDom = requireFocusDom(channel);
    expect(await focusDom({ testID: "save" })).toBe(true);
    expect(
      await channel.evaluate<boolean>(
        `document.activeElement === document.querySelector('[data-testid="save"]')`,
      ),
    ).toBe(true);

    const scrollIntoView = requireScrollIntoView(channel);
    const match = await scrollIntoView({ testID: "below-fold" });
    expect(match).toMatchObject({ id: "below-fold", visible: true });
    expect(await channel.evaluate<number>("window.scrollY")).toBeGreaterThan(0);
  });

  test("honors indexed frame selectors without blocking on missing frames", async () => {
    const channel = await openConformancePage(getDriver());
    const focusDom = requireFocusDom(channel);
    expect(await focusDom({ testID: "frame-save", frame: { css: "iframe", nth: 1 } })).toBe(true);
    expect(
      await channel.evaluate<string>(
        `document.querySelectorAll('iframe')[1].contentDocument.activeElement?.dataset.testid`,
      ),
    ).toBe("frame-save");

    expect(await focusDom({ testID: "frame-save", frame: { css: "iframe.missing" } })).toBe(false);
  });

  test("prefers the visible cross-origin iframe for indexed frame selectors", async () => {
    const channel = await openConformancePage(getDriver());
    const evaluateInFrame = requireEvaluateInFrame(channel);

    expect(
      await evaluateInFrame<string>(
        { css: "iframe.cross-frame", nth: -1 },
        "window.location.pathname",
      ),
    ).toBe("/frame-visible");
  });

  test("classifies missing, hidden, and disabled targets with nearby suggestions", async () => {
    const app = appFor(getDriver());
    await app.openLink(base);

    const missing = await captureError(app.tap({ testID: "save-btn" }, { timeout: 100 }));
    expect(missing.message).toContain('Did you mean testID "save"');
    expect(classifyError(missing).category).toBe("element-not-found");

    const hidden = await captureError(app.tap({ testID: "hidden-action" }, { timeout: 100 }));
    expect(hidden.message).toMatch(/not visible|visible=false/i);
    expect(classifyError(hidden).category).toBe("element-not-visible");

    const disabled = await captureError(app.tap({ testID: "disabled-action" }, { timeout: 100 }));
    expect(disabled.message).toMatch(/disabled|not actionable|not interactive/i);
    expect(classifyError(disabled).category).toBe("element-not-interactive");
  });

  test("runs reactive selector, hidden, and text assertions in page", async () => {
    const channel = await openConformancePage(getDriver(), true);
    if (!channel.waitForSelector || !channel.waitForHidden || !channel.waitForMatch) {
      throw new Error(`DOM channel "${channel.kind}" is missing reactive wait methods`);
    }

    const matches = await channel.waitForSelector(
      { testID: "late" },
      { timeoutMs: 1_000, stableFrames: 0 },
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ text: "Late ready", visible: true });

    expect(await channel.waitForHidden({ testID: "spinner" }, { timeoutMs: 1_000 })).toBe(true);

    const textResult = await channel.waitForMatch(
      { testID: "status" },
      { kind: "containsText", expected: "Saved", timeoutMs: 1_000 },
    );
    expect(textResult).toMatchObject({ matched: true, actual: "Saved" });
  });

  test("keeps app-level relative selectors and introspection consistent", async () => {
    const driver = getDriver();
    const app = appFor(driver);
    const check = createPromiseExpect(driver, { parse: parseWebHierarchy, platform: "web" });
    await app.openLink(base);

    expect(
      await app.getText({
        selector: { testID: "save" },
        rightOf: { testID: "email" },
        childOf: { testID: "checkout-form" },
      }),
    ).toBe("Save changes");
    expect(await app.getAttribute({ testID: "save" }, "aria-label")).toBe("Save changes");
    expect(await app.isVisible({ testID: "save" })).toBe(true);
    expect(await app.isEnabled({ testID: "save" })).toBe(true);
    await check({ testID: "email" }).toHaveValue("");
    await check({ testID: "status" }).toContainText("Idle");
    await check({ testID: "save" }).toMatchText(/^save changes$/i);
  });
});

test("Playwright evaluateInFrame waits for a late-mounted iframe", async () => {
  await runEffectPromise(pwDriver.openLink(`${base}/?late-frame=1`));
  const channel = requireDomChannel(pwDriver);
  await channel.connect();
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(await evaluateInFrame<string>({ css: "iframe.late-frame" }, `"ready"`)).toBe("ready");
});

test("Playwright evaluateInFrame waits for a late-mounted indexed iframe", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);
  await channel.evaluate(`(() => {
    const first = document.createElement('iframe');
    first.className = 'late-indexed-pair';
    first.src = '${crossBase}/frame-visible';
    document.body.append(first);
    setTimeout(() => {
      const second = document.createElement('iframe');
      second.className = 'late-indexed-pair';
      second.src = '${crossBase}/frame-hidden';
      document.body.append(second);
    }, 80);
    return true;
  })()`);

  expect(
    await evaluateInFrame<string>(
      { css: "iframe.late-indexed-pair", nth: 1 },
      "window.location.pathname",
    ),
  ).toBe("/frame-hidden");
});

test("Playwright evaluateInFrame reaches a cross-origin iframe inside an open shadow root", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(
    await evaluateInFrame<string>({ css: "iframe.shadow-cross-frame" }, "window.location.pathname"),
  ).toBe("/frame-visible");
});

test("Playwright evaluateInFrame accepts CSS string frame selectors", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(await evaluateInFrame<string>("iframe.cross-frame", "window.location.pathname")).toBe(
    "/frame-visible",
  );
});

test("Playwright evaluateInFrame matches iframe titles as accessibility labels", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(
    await evaluateInFrame<string>(
      { accessibilityLabel: "visible cross-origin frame" },
      "window.location.pathname",
    ),
  ).toBe("/frame-visible");
});

test("Playwright evaluateInFrame falls back to a hidden indexed iframe when none are visible", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(
    await evaluateInFrame<string>(
      { css: "iframe.hidden-only-frame", nth: 0 },
      "window.location.pathname",
    ),
  ).toBe("/frame-hidden");
});

test("Playwright evaluateInFrame gives first precedence over an out-of-range index", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(
    await evaluateInFrame<string>(
      { css: "iframe.cross-frame", first: true, nth: 99 },
      "window.location.pathname",
    ),
  ).toBe("/frame-visible");
});

test("Playwright evaluateInFrame matches a descendant iframe inside an open shadow root", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(
    await evaluateInFrame<string>(
      { css: "#shadow-host iframe.shadow-cross-frame" },
      "window.location.pathname",
    ),
  ).toBe("/frame-visible");
});

test("Playwright evaluateInFrame does not let nested iframe probes block a top-level indexed frame", async () => {
  const channel = await openConformancePage(pwDriver);
  const evaluateInFrame = requireEvaluateInFrame(channel);

  expect(
    await evaluateInFrame<string>(
      { css: "iframe.nested-order-frame", last: true },
      "window.location.pathname",
    ),
  ).toBe("/frame-visible");
});
