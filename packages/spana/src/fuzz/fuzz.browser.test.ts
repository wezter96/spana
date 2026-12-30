import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { createPromiseApp } from "../api/app.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "../drivers/cdp-browser.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { runEffectPromise } from "../effect/runtime.js";
import { weighted } from "./actions.js";
import { extract } from "./extract.js";
import { always, eventually, now } from "./ltl.js";
import { defineFuzzSpec, runFuzzSession } from "./runner.js";

const BUGGY_PAGE = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Buggy Cart</title></head>
  <body>
    <div data-testid="total">100</div>
    <div data-testid="status">idle</div>
    <button data-testid="noop">Noop</button>
    <button data-testid="coupon">Apply Coupon</button>
    <button data-testid="decrement">Decrement</button>
    <button data-testid="checkout">Checkout</button>
    <script>
      let total = 100;
      let couponApplied = false;
      let loading = false;
      const render = () => {
        document.querySelector('[data-testid="total"]').textContent = String(total);
        document.querySelector('[data-testid="status"]').textContent = loading ? "submitting" : "idle";
      };
      document.querySelector('[data-testid="coupon"]').addEventListener("click", () => {
        couponApplied = true;
        total -= 60;
        render();
      });
      document.querySelector('[data-testid="decrement"]').addEventListener("click", () => {
        if (couponApplied) {
          total -= 50; // Bug: total drops to -10
        } else {
          total = Math.max(0, total - 10);
        }
        render();
      });
      document.querySelector('[data-testid="checkout"]').addEventListener("click", () => {
        // Bug: clicking checkout enters submitting and never clears it
        loading = true;
        render();
      });
      render();
    </script>
  </body>
</html>`;

let server: Server;
let baseUrl: string;
let browser: DirectCdpBrowserHandle;
let driver: RawDriverService;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(BUGGY_PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  browser = await launchDirectCdpBrowser({ headless: true });
  driver = await runEffectPromise(
    makeLightweightCdpDriver({
      cdpUrl: browser.browserWsUrl,
      useBrowserContexts: true,
      freshContextPerFlow: true,
      contextIsolation: "hot-cache",
    }),
  );
});

afterAll(async () => {
  if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

describe("spana fuzz live Direct CDP browser integration", () => {
  test("discovers a 2-step cart underflow invariant violation, shrinks it, and exports .flow.ts", async () => {
    await runEffectPromise(driver.launchApp(baseUrl));
    const app = createPromiseApp(driver, baseUrl, {
      parse: parseWebHierarchy,
      platform: "web",
    });
    await app.openLink(baseUrl);

    const total = extract("total", (s) => Number(s.custom["total"] ?? 0));
    const spec = defineFuzzSpec({
      extractors: [total],
      customStateScript:
        '({ total: Number(document.querySelector("[data-testid=total]")?.textContent || 0) })',
      properties: {
        "cart-total-non-negative": always(() => total.current >= 0),
      },
      actions: weighted([
        [5, { kind: "tap", selector: { testID: "noop" } }],
        [2, { kind: "tap", selector: { testID: "coupon" } }],
        [2, { kind: "tap", selector: { testID: "decrement" } }],
      ]),
    });

    const result = await runFuzzSession({
      app,
      platform: "web",
      startUrl: baseUrl,
      seed: 1337,
      maxSteps: 60,
      timeoutMs: 15_000,
      spec,
      shrink: true,
      shrinkOptions: { maxAttempts: 40, timeoutMs: 10_000 },
      resetApp: async () => {
        await app.openLink(baseUrl);
      },
    });

    expect(result.endReason).toBe("violation");
    expect(result.violations.length).toBeGreaterThanOrEqual(1);
    const violation = result.violations[0];
    expect(violation?.propertyName).toBe("cart-total-non-negative");
    expect(violation?.shrunkTrace.length).toBeLessThanOrEqual(2);
    expect(violation?.shrunkTrace.length).toBeLessThanOrEqual(violation?.originalTrace.length ?? 0);
    expect(violation?.flowCode).toContain('import { flow } from "spana-test";');
    expect(violation?.flowCode).toContain("cart-total-non-negative");
  });

  test("catches temporal liveness violation with eventually().within()", async () => {
    await appReset(driver, baseUrl);
    const app = createPromiseApp(driver, baseUrl, {
      parse: parseWebHierarchy,
      platform: "web",
    });
    await app.openLink(baseUrl);

    const status = extract("status", (s) =>
      typeof s.custom["status"] === "string" ? s.custom["status"] : "idle",
    );
    const spec = defineFuzzSpec({
      extractors: [status],
      customStateScript:
        '({ status: document.querySelector("[data-testid=status]")?.textContent || "idle" })',
      properties: {
        "checkout-settles": always(() =>
          now(() => status.current === "submitting").implies(
            eventually(() => status.current === "idle").within(250, "milliseconds"),
          ),
        ),
      },
      actions: weighted([
        [4, { kind: "tap", selector: { testID: "checkout" } }],
        [4, { kind: "wait", ms: 150 }],
      ]),
    });

    const result = await runFuzzSession({
      app,
      platform: "web",
      startUrl: baseUrl,
      seed: 7,
      maxSteps: 15,
      timeoutMs: 10_000,
      spec,
      shrink: false,
    });

    expect(result.endReason).toBe("violation");
    expect(result.violations[0]?.propertyName).toBe("checkout-settles");
  });
});

async function appReset(activeDriver: RawDriverService, url: string): Promise<void> {
  await runEffectPromise(activeDriver.launchApp(url));
}
