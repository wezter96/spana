import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import http from "node:http";
import { chromium, firefox, webkit } from "playwright-core";
import { isRecord } from "../core/type-guards.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { BrowserName } from "../schemas/config.js";
import { makePlaywrightDriver } from "./playwright.js";
import type { RawDriverService } from "./raw-driver.js";

let server: http.Server;
let baseUrl = "";
let cacheableHits = 0;

function availableBrowsers(): BrowserName[] {
  const result: BrowserName[] = [];
  if (existsSync(chromium.executablePath())) result.push("chromium");
  if (existsSync(firefox.executablePath())) result.push("firefox");
  if (existsSync(webkit.executablePath())) result.push("webkit");
  return result;
}

const browsers = availableBrowsers();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath === "/cacheable.js") {
      cacheableHits += 1;
      res.writeHead(200, {
        "content-type": "application/javascript",
        "cache-control": "public, max-age=3600",
      });
      res.end("window.__cachedLoaded = true;");
      return;
    }
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end(`<!doctype html>
      <html>
        <head><script src="/cacheable.js"></script></head>
        <body>
          <h1 id="status">ready</h1>
          <script>
            window.__bootCount = (window.__bootCount || 0) + 1;
            window.__bootId = Math.random().toString(36).slice(2);
            window.__resetCount = 0;
            window.__allowReset = true;
            window.__spanaReset = () => {
              if (!window.__allowReset) return false;
              window.__resetCount += 1;
              return true;
            };
          </script>
        </body>
      </html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server failed to bind TCP port");
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function runBeginFlow(driver: RawDriverService, name: string): Promise<void> {
  if (!driver.beginFlow) throw new Error("Expected driver.beginFlow to be defined");
  return runEffectPromise(driver.beginFlow(name));
}

function runEvaluate<T = unknown>(
  driver: RawDriverService,
  script: string | ((...args: never[]) => T),
): Promise<T> {
  if (!driver.evaluate) throw new Error("Expected driver.evaluate to be defined");
  return runEffectPromise(driver.evaluate<T>(script));
}

function runSetViewport(
  driver: RawDriverService,
  viewport: { width: number; height: number },
): Promise<void> {
  if (!driver.setViewport) throw new Error("Expected driver.setViewport to be defined");
  return runEffectPromise(driver.setViewport(viewport));
}

describe.each(browsers)("Playwright isolation live (%s)", (browserName) => {
  test("hot-cache isolates cookies, localStorage, sessionStorage, viewport, and keeps HTTP cache warm", async () => {
    cacheableHits = 0;
    const driver = await runEffectPromise(
      makePlaywrightDriver({
        browser: browserName,
        headless: true,
        freshContextPerFlow: true,
        contextIsolation: "hot-cache",
        viewport: { width: 1000, height: 700 },
        baseUrl,
      }),
    );

    try {
      await runBeginFlow(driver, "f1");
      await runEffectPromise(driver.launchApp(baseUrl));
      expect(cacheableHits).toBe(1);

      await runEvaluate(
        driver,
        `(() => {
          document.cookie = "spana_test=secret; path=/";
          localStorage.setItem("k", "v1");
          sessionStorage.setItem("s", "sv1");
        })()`,
      );
      await runSetViewport(driver, { width: 420, height: 800 });

      await runBeginFlow(driver, "f2");
      await runEffectPromise(driver.launchApp(baseUrl));

      const state = await runEvaluate(
        driver,
        `({
          cookie: document.cookie,
          local: localStorage.getItem("k"),
          session: sessionStorage.getItem("s"),
          width: window.innerWidth,
          height: window.innerHeight,
        })`,
      );

      expect(state).toEqual({
        cookie: "",
        local: null,
        session: null,
        width: 1000,
        height: 700,
      });
      // HTTP cache stayed warm across flows (no second download of /cacheable.js).
      expect(cacheableHits).toBe(1);
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });

  test("hydrated preserves JS runtime (__bootCount === 1), wipes storage/cookies, and falls back when hook returns false", async () => {
    const driver = await runEffectPromise(
      makePlaywrightDriver({
        browser: browserName,
        headless: true,
        freshContextPerFlow: true,
        contextIsolation: "hydrated",
        baseUrl,
      }),
    );

    try {
      // Flow 1: initial full boot
      await runBeginFlow(driver, "h1");
      await runEffectPromise(driver.launchApp(baseUrl));
      await runEvaluate(
        driver,
        `(() => {
          document.cookie = "session=abc; path=/";
          localStorage.setItem("token", "123");
          sessionStorage.setItem("tab", "xyz");
        })()`,
      );
      const readBootState = async () => {
        const raw = await runEvaluate(
          driver,
          `({
            bootCount: window.__bootCount,
            bootId: window.__bootId,
            resetCount: window.__resetCount,
            cookie: document.cookie,
            local: localStorage.getItem("token"),
            session: sessionStorage.getItem("tab")
          })`,
        );
        if (!isRecord(raw)) throw new Error("Expected object from boot state evaluate");
        return {
          bootCount: raw["bootCount"],
          bootId: raw["bootId"],
          resetCount: raw["resetCount"],
          cookie: raw["cookie"],
          local: raw["local"],
          session: raw["session"],
        };
      };

      const boot1 = await readBootState();
      expect(boot1.bootCount).toBe(1);
      expect(typeof boot1.bootId).toBe("string");

      // Flow 2: hydrated soft-reset skips reload, preserves __bootCount === 1 & same __bootId, wipes storage & cookies
      await runBeginFlow(driver, "h2");
      await runEffectPromise(driver.launchApp(baseUrl));
      const state2 = await readBootState();
      expect(state2).toEqual({
        bootCount: 1,
        bootId: boot1.bootId,
        resetCount: 1,
        cookie: "",
        local: null,
        session: null,
      });

      // Flow 3: hook returns false -> falls back to about:blank + full reload (new __bootId, __resetCount === 0)
      await runEvaluate(driver, "window.__allowReset = false");
      await runBeginFlow(driver, "h3");
      await runEffectPromise(driver.launchApp(baseUrl));
      const state3 = await readBootState();
      expect(state3.bootCount).toBe(1);
      expect(state3.resetCount).toBe(0);
      expect(state3.bootId).not.toBe(boot1.bootId);
    } finally {
      await runEffectPromise(driver.killApp(""));
    }
  });
});
