import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bloodBrowserInstallDir,
  findBloodBrowserBinary,
  installBloodBrowser,
  launchBloodBrowser,
} from "./blood-browser.js";
import { createLightweightCdpDriver } from "./cdp-browser.js";
import { flow } from "../api/flow.js";
import { executeFlow } from "../core/engine.js";
import { runEffectPromise } from "../effect/runtime.js";
import { getWebLaunchGroupKey } from "../runtime/local.js";
import { resolveCdpWarmBrowser, resolveWebEngine } from "../runtime/web-prelaunch.js";
import type { ProvConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";

describe('engine "blood-browser"', () => {
  let dir: string;
  const saved = {
    browsers: process.env["SPANA_BROWSERS_PATH"],
    path: process.env["PATH"],
    override: process.env["SPANA_BLOOD_BROWSER_PATH"],
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "spana-blood-browser-test-"));
    process.env["SPANA_BROWSERS_PATH"] = dir;
    delete process.env["SPANA_BLOOD_BROWSER_PATH"];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved.browsers === undefined) delete process.env["SPANA_BROWSERS_PATH"];
    else process.env["SPANA_BROWSERS_PATH"] = saved.browsers;
    if (saved.override === undefined) delete process.env["SPANA_BLOOD_BROWSER_PATH"];
    else process.env["SPANA_BLOOD_BROWSER_PATH"] = saved.override;
    process.env["PATH"] = saved.path;
  });

  test("refuses a download whose SHA-256 does not match and leaves cache empty", async () => {
    const supported = ["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64"];
    if (!supported.includes(`${process.platform}-${process.arch}`)) return;
    const fetchFn: typeof fetch = Object.assign(async () => new Response("corrupted archive"), {
      preconnect: fetch.preconnect,
    });
    expect(await rejectionOf(installBloodBrowser({ fetchFn }))).toMatch(/refusing to install/);
    expect(existsSync(bloodBrowserInstallDir())).toBe(false);
    expect(readdirSync(dir).filter((n) => n.startsWith(".install-"))).toEqual([]);
  });

  test("missing binary errors cleanly and names spana install blood-browser", async () => {
    process.env["PATH"] = dir;
    expect(await rejectionOf(launchBloodBrowser())).toMatch(/spana install blood-browser/);
  });

  test("rejects malformed DevToolsActivePort ports and invalid launch timeouts", async () => {
    if (process.platform === "win32") return;
    for (const portLine of ["123abc", "65536"]) {
      const fake = join(dir, `fake-blood-${portLine}`);
      writeFileSync(
        fake,
        `#!/bin/sh
for arg in "$@"; do
  case "$arg" in --user-data-dir=*) dir=\${arg#--user-data-dir=};; esac
done
printf '${portLine}\n/devtools/browser\n' > "$dir/DevToolsActivePort"
sleep 5
`,
      );
      chmodSync(fake, 0o755);
      expect(
        await rejectionOf(launchBloodBrowser({ executablePath: fake, launchTimeout: 200 })),
      ).toMatch(/did not start/);
    }

    const fake = join(dir, "fake-blood-timeout");
    writeFileSync(fake, "#!/bin/sh\nsleep 5\n");
    chmodSync(fake, 0o755);
    for (const launchTimeout of [Number.NaN, Infinity, -Infinity, -1]) {
      expect(
        await rejectionOf(launchBloodBrowser({ executablePath: fake, launchTimeout })),
      ).toContain("launchTimeout");
    }
  });

  test("runs on Direct CDP path, never warm, and stays isolated in its own launch group", () => {
    const bb: ProvConfig = { execution: { web: { engine: "blood-browser", warmBrowser: true } } };
    const chromium: ProvConfig = { execution: { web: { engine: "cdp", warmBrowser: false } } };
    const obscura: ProvConfig = { execution: { web: { engine: "obscura" } } };
    expect(resolveWebEngine(bb)).toBe("cdp");
    expect(resolveCdpWarmBrowser(bb)).toBe(false);
    expect(getWebLaunchGroupKey(bb)).not.toBe(getWebLaunchGroupKey(chromium));
    expect(getWebLaunchGroupKey(bb)).not.toBe(getWebLaunchGroupKey(obscura));
  });
});

describe("live blood-browser", () => {
  test("executes DOM interaction, app.batch(), and PNG screenshot over Direct CDP", async () => {
    const bin = findBloodBrowserBinary();
    if (!bin) return;
    const html = `<!doctype html><html><body>
      <h1 data-testid="title">Hello Blood</h1>
      <button data-testid="btn">Go</button>
      <span data-testid="count">0</span>
      <script>
        document.querySelector("[data-testid=btn]").addEventListener("click", () => {
          const el = document.querySelector("[data-testid=count]");
          el.textContent = String(Number(el.textContent) + 1);
        });
      </script>
    </body></html>`;
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    });
    const url = `http://127.0.0.1:${server.port}`;
    const handle = await launchBloodBrowser({ executablePath: bin });
    try {
      const driver = await runEffectPromise(
        createLightweightCdpDriver({
          cdpUrl: handle.browserWsUrl,
          engineLabel: "blood-browser",
          baseUrl: url,
        }),
      );
      await runEffectPromise(driver.launchApp(url));
      const png = await runEffectPromise(driver.takeScreenshot);
      expect(png.byteLength).toBeGreaterThan(100);
      expect(png[0]).toBe(0x89);
      expect(png[1]).toBe(0x50);
      const res = await executeFlow(
        flow("blood-browser-live", async ({ app }) => {
          await app.openLink(url);
          await app.batch((b) =>
            b
              .expectText({ testID: "title" }, "Hello Blood", { exact: true })
              .tap({ testID: "btn" })
              .tap({ testID: "btn" })
              .expectText({ testID: "count" }, "2", { exact: true }),
          );
        }),
        driver,
        {
          appId: url,
          platform: "web",
          coordinatorConfig: {
            parse: () => ({
              id: "root",
              bounds: { x: 0, y: 0, width: 1280, height: 720 },
              visible: true,
              enabled: true,
              clickable: false,
              children: [],
            }),
            platform: "web",
          },
          autoLaunch: false,
          flowTimeout: 10_000,
        },
      );
      expect(res.status).toBe("passed");
      await runEffectPromise(driver.killApp(url));
    } finally {
      await handle.close();
      await server.stop(true);
    }
  });
});
