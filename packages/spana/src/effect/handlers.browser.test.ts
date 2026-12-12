// Browser smoke: scoped native route/dialog handlers on Direct CDP and Playwright Chromium.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { Effect } from "effect";
import { allocateFreePort } from "../core/port-allocator.js";
import { executeFlow } from "../core/engine.js";
import {
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
} from "../drivers/cdp-browser.js";
import { makePlaywrightDriver } from "../drivers/playwright.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import * as Spana from "./index.js";
import { runEffectPromise } from "./runtime.js";

let server: Server;
let port = 0;
let browser: DirectCdpBrowserHandle | undefined;
let realHits = 0;
const page = `<!doctype html><html><body>
<button id="load" onclick="fetch('/api/data').then(r=>r.json()).then(j=>{document.getElementById('out').textContent=j.v}).catch(e=>{document.getElementById('out').textContent='err'})">load</button>
<button id="ask" onclick="document.getElementById('ans').textContent = confirm('Sure?') ? 'yes' : 'no'">ask</button>
<div id="out">-</div><div id="ans">-</div></body></html>`;

beforeAll(async () => {
  port = await allocateFreePort();
  server = createServer((req, res) => {
    if (req.url === "/api/data") {
      realHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ v: "real" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  browser = await launchDirectCdpBrowser({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const coordinator = { parse: parseWebHierarchy, defaults: { timeout: 3000 } };
const base = () => `http://127.0.0.1:${port}`;

function scenario(driver: RawDriverService) {
  const out = { testID: "out" } as const;
  const load = Spana.locator({ css: "#load" });
  return Effect.gen(function* () {
    yield* Spana.navigate(base() + "/");
    // 1. mock with an injected value, removed with the scope
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Spana.route("**/api/data", (req) =>
          req.fulfill({ status: 200, json: { v: "mocked" } }),
        );
        yield* load.tap();
        yield* Spana.expectText({ css: "#out" }, "mocked");
      }),
    );
    yield* load.tap();
    yield* Spana.expectText({ css: "#out" }, "real");
    // 2. fetch + modify the real response
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Spana.route("**/api/data", (req) =>
          Effect.gen(function* () {
            const res = yield* req.fetch();
            const body = yield* res.json;
            const v =
              typeof body === "object" && body !== null && "v" in body ? String(body.v) : "?";
            yield* req.fulfill({ status: 200, json: { v: `${v}+edited` } });
          }),
        );
        yield* load.tap();
        yield* Spana.expectText({ css: "#out" }, "real+edited");
      }),
    );
    // 3. fail before resolving -> driver continues to network; failure observable
    const failed = yield* Effect.scoped(
      Effect.gen(function* () {
        const reg = yield* Spana.route("**/api/data", () => Effect.fail("nope"));
        yield* Spana.evaluate("document.getElementById('out').textContent='-'");
        yield* load.tap();
        yield* Spana.expectText({ css: "#out" }, "real");
        return yield* Effect.flip(reg.failures);
      }),
    );
    // 4. fulfill then fail: stays fulfilled
    const late = yield* Effect.scoped(
      Effect.gen(function* () {
        const reg = yield* Spana.route("**/api/data", (req) =>
          Effect.andThen(req.fulfill({ status: 200, json: { v: "kept" } }), Effect.fail("late")),
        );
        yield* load.tap();
        yield* Spana.expectText({ css: "#out" }, "kept");
        return yield* Effect.flip(reg.failures);
      }),
    );
    // 5. operation inside handler fails fast (no deadlock), request continues
    const fast = yield* Effect.scoped(
      Effect.gen(function* () {
        const reg = yield* Spana.route("**/api/data", () => Spana.tap(out));
        yield* Spana.evaluate("document.getElementById('out').textContent='-'");
        yield* load.tap();
        yield* Spana.expectText({ css: "#out" }, "real");
        return yield* Effect.flip(reg.failures);
      }),
    );
    // 6. dialog accepted by handler; default after close
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Spana.onDialog((d) => d.accept());
        yield* Spana.tap({ css: "#ask" });
        yield* Spana.expectText({ css: "#ans" }, "yes");
      }),
    );
    return { failed, late, fast, driverHasRoute: driver.route !== undefined };
  });
}

async function runWith(driver: RawDriverService) {
  return runEffectPromise(
    scenario(driver).pipe(
      Effect.provideServiceEffect(
        Spana.AppSession,
        Spana.makeAppSession(driver, { appId: base(), platform: "web", coordinator }),
      ),
    ),
  );
}

function check(result: Awaited<ReturnType<typeof runWith>>) {
  expect(result.failed.message).toContain("failed: nope");
  expect(result.failed.method).toBe("GET");
  expect(result.late.message).toContain("failed: late");
  expect(result.fast.message).toContain("cannot run inside a route or dialog handler");
}

describe("native handlers browser smoke", () => {
  test("Direct CDP", async () => {
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser!.browserWsUrl, baseUrl: base() }),
    );
    try {
      check(await runWith(driver));
    } finally {
      await runEffectPromise(Effect.exit(driver.killApp(base())));
    }
  });

  test("Playwright", async () => {
    const driver = await runEffectPromise(
      makePlaywrightDriver({ headless: true, baseUrl: base() }),
    );
    try {
      check(await runWith(driver));
    } finally {
      await runEffectPromise(Effect.exit(driver.killApp(base())));
    }
  });

  test("a failing handler fails a native flow via the runner, with report steps", async () => {
    const driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser!.browserWsUrl, baseUrl: base() }),
    );
    try {
      const result = await executeFlow(
        Spana.flow(
          "handler failure",
          Effect.gen(function* () {
            yield* Spana.navigate(base() + "/");
            yield* Spana.route("**/api/data", () => Effect.fail("broken"));
            yield* Spana.tap({ css: "#load" });
            return yield* Effect.never;
          }),
        ),
        driver,
        {
          appId: base(),
          platform: "web",
          coordinatorConfig: coordinator,
          artifactConfig: { captureOnFailure: false },
        },
      );
      expect(result.status).toBe("failed");
      expect(String(result.error?.message)).toContain(
        "Route handler for **/api/data failed: broken",
      );
      expect(result.steps?.map((s) => s.command)).toEqual(["launch", "openLink", "route", "tap"]);
    } finally {
      await runEffectPromise(Effect.exit(driver.killApp(base())));
    }
  });
});
