import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

  function writeExecutable(name: string, script: string): string {
    const file = join(dir, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
    return file;
  }

  function writeActivePortFake(
    name: string,
    portLine: string,
    websocketPath = "/devtools/browser",
    extraCheck = "",
  ): string {
    return writeExecutable(
      name,
      `#!/bin/sh
[ "$1" = "--remote-debugging-port=0" ] || exit 1
case "$2" in --user-data-dir=*) ;; *) exit 1;; esac
[ "$3" = "--no-startup-window" ] || exit 1
${extraCheck}
dir=\${2#--user-data-dir=}
printf '%s\n%s\n' '${portLine}' '${websocketPath}' > "$dir/DevToolsActivePort"
printf '%s' "$dir" > "$0.user-dir"
exec sleep 5
`,
    );
  }

  test("a valid DevToolsActivePort returns exact endpoints and close removes the process and profile", async () => {
    if (process.platform === "win32") return;
    const fake = writeActivePortFake("valid-blood", "65535");
    const handle = await launchBloodBrowser({ executablePath: fake, launchTimeout: 1_000 });
    expect(handle.httpEndpoint).toBe("http://127.0.0.1:65535");
    expect(handle.browserWsUrl).toBe("ws://127.0.0.1:65535/devtools/browser");
    expect(handle.reused).toBe(false);
    const pid = handle.pid;
    if (pid === undefined) throw new Error("expected a blood-browser pid");
    const userDataDir = readFileSync(`${fake}.user-dir`, "utf8");
    await handle.close();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(dirname(userDataDir))).toBe(true);
    expect(existsSync(userDataDir)).toBe(false);
  });

  test("custom browser arguments are appended after the required launch arguments", async () => {
    if (process.platform === "win32") return;
    const fake = writeActivePortFake(
      "custom-args-blood",
      "12345",
      "/devtools/browser",
      '[ "$4" = "--force-dark-mode" ] || exit 1',
    );
    const handle = await launchBloodBrowser({
      executablePath: fake,
      launchTimeout: 1_000,
      args: ["--force-dark-mode"],
    });
    expect(handle.browserWsUrl).toBe("ws://127.0.0.1:12345/devtools/browser");
    await handle.close();
  });

  test("malformed DevToolsActivePort records reject invalid ports and websocket paths", async () => {
    if (process.platform === "win32") return;
    const cases: Array<[string, string]> = [
      ["0", "/devtools/browser"],
      ["-1", "/devtools/browser"],
      ["12345.5", "/devtools/browser"],
      ["12345", "devtools/browser"],
      ["12345", "/bad path"],
    ];
    for (const [index, [portLine, websocketPath]] of cases.entries()) {
      const fake = writeActivePortFake(`bad-active-${index}`, portLine, websocketPath);
      expect(
        await rejectionOf(launchBloodBrowser({ executablePath: fake, launchTimeout: 100 })),
      ).toMatch(/did not start/);
    }
  });

  test("stderr DevTools endpoints require loopback ports in range", async () => {
    if (process.platform === "win32") return;
    const valid = writeExecutable(
      "stderr-valid-blood",
      '#!/bin/sh\necho "DevTools listening on ws://127.0.0.1:65535/devtools/browser" >&2\nexec sleep 5\n',
    );
    const handle = await launchBloodBrowser({ executablePath: valid, launchTimeout: 1_000 });
    expect(handle.httpEndpoint).toBe("http://127.0.0.1:65535");
    expect(handle.browserWsUrl).toBe("ws://127.0.0.1:65535/devtools/browser");
    await handle.close();

    const invalid = writeExecutable(
      "stderr-invalid-blood",
      '#!/bin/sh\necho "DevTools listening on ws://127.0.0.1:65536/devtools/browser" >&2\nexec sleep 5\n',
    );
    expect(
      await rejectionOf(launchBloodBrowser({ executablePath: invalid, launchTimeout: 500 })),
    ).toMatch(/65536/);
  });

  test("browser discovery requires regular files and orders env, cache, then PATH", () => {
    const binary = process.platform === "win32" ? "blood-browser.exe" : "blood-browser";
    const installed = join(bloodBrowserInstallDir(), binary);
    const envCopy = join(dir, `env-${binary}`);
    process.env["PATH"] = dir;
    mkdirSync(bloodBrowserInstallDir(), { recursive: true });

    expect(findBloodBrowserBinary()).toBeUndefined();
    mkdirSync(join(dir, binary), { recursive: true });
    expect(findBloodBrowserBinary()).toBeUndefined();
    rmSync(join(dir, binary), { recursive: true, force: true });
    writeFileSync(join(dir, binary), "path-copy");
    expect(findBloodBrowserBinary()).toBe(join(dir, binary));
    writeFileSync(installed, "installed-copy");
    expect(findBloodBrowserBinary()).toBe(installed);
    writeFileSync(envCopy, "env-copy");
    process.env["SPANA_BLOOD_BROWSER_PATH"] = envCopy;
    expect(findBloodBrowserBinary()).toBe(envCopy);
  });

  test("an existing regular installed binary short-circuits without fetching", async () => {
    const binary = process.platform === "win32" ? "blood-browser.exe" : "blood-browser";
    const exe = join(bloodBrowserInstallDir(), binary);
    mkdirSync(bloodBrowserInstallDir(), { recursive: true });
    writeFileSync(exe, "already here");
    const fetchFn: typeof fetch = Object.assign(
      async () => {
        throw new Error("must not fetch");
      },
      { preconnect: fetch.preconnect },
    );
    expect(await installBloodBrowser({ fetchFn })).toEqual({
      version: "0.1.12",
      executablePath: exe,
      alreadyInstalled: true,
    });
  });

  test("a non-OK release download rejects with its exact HTTP status", async () => {
    const fetchFn: typeof fetch = Object.assign(
      async () => new Response("missing", { status: 418 }),
      { preconnect: fetch.preconnect },
    );
    expect(await rejectionOf(installBloodBrowser({ fetchFn }))).toMatch(
      /blood-browser download: HTTP 418/,
    );
    expect(readdirSync(dir).filter((name) => name.startsWith(".install-"))).toEqual([]);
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
    for (const launchTimeout of [Number.NaN, Infinity, -Infinity, -1, 0]) {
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
