import { ifDefined } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  byCss,
  flow,
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
  type FlowContext,
  type RawDriverService,
} from "../index.js";
import { executeFlow } from "../core/engine.js";
import type { NetworkCassetteConfig } from "../core/network-cassette.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";

let port = 0;
let apiHits = 0;

// A cookie-session app: /api/login sets an HttpOnly sid, /api/me answers 401 without it, and
// /api/bin answers raw bytes (2.40).
const PAGE = `<!doctype html><body><p data-testid="me">-</p><p data-testid="bin">-</p><script>
  (async () => {
    await fetch("/api/login", { method: "POST", body: "ada" });
    const me = await fetch("/api/me");
    document.querySelector("[data-testid=me]").textContent = me.status + " " + (await me.text());
    const bin = new Uint8Array(await (await fetch("/api/bin", { method: "POST" })).arrayBuffer());
    document.querySelector("[data-testid=bin]").textContent = Array.from(bin, (b) => b.toString(16).padStart(2, "0")).join("");
  })();
</script></body>`;

function startServer() {
  return new Promise<{ url: string; close: () => void }>((resolve) => {
    const server = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path.startsWith("/api/")) apiHits++;
      if (path === "/api/login") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "set-cookie": "sid=s3cret; Path=/; HttpOnly",
        });
        res.end("ok");
        return;
      }
      if (path === "/api/me") {
        const ok = /(^|; )sid=s3cret/.test(req.headers.cookie ?? "");
        res.writeHead(ok ? 200 : 401, { "content-type": "text/plain" });
        res.end(ok ? "ada" : "no session");
        return;
      }
      if (path === "/api/bin") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from([0xff, 0x00, 0x80]));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
      port = addr.port;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

const signUpPasskey =
  (base: string, app: FlowContext["app"], flowExpect: FlowContext["expect"]) => async () => {
    await app.openLink(`${base}/login`);
    await app.tap({ testID: "register" });
    await flowExpect({ testID: "state" }).toHaveText("signed in /dash");
  };

describe("0.23 client feedback", () => {
  let server: { url: string; close: () => void } | undefined;
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  let dir = "";

  beforeAll(async () => {
    server = await startServer();
    dir = mkdtempSync(join(tmpdir(), "spana-023-"));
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

  const run = (
    f: ReturnType<typeof flow>,
    extra: { networkCassette?: NetworkCassetteConfig } = {},
  ) => {
    if (!driver || !server) throw new Error("expected initialized driver and server");
    return executeFlow(f, driver, {
      appId: server.url,
      platform: "web",
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 3_000 },
      },
      artifactConfig: { outputDir: join(dir, "out"), captureOnFailure: false },
      ...extra,
    });
  };

  test("a cassette records through the browser: cookies, Set-Cookie and bytes reach the page (2.40)", async () => {
    const session = flow("cassette session", async ({ expect: flowExpect }) => {
      await flowExpect({ testID: "me" }).toHaveText("200 ada");
      await flowExpect({ testID: "bin" }).toHaveText("ff0080");
    });
    const cassette: NetworkCassetteConfig = {
      mode: "record",
      match: "**/api/**",
      dir: join(dir, "c"),
    };
    const recorded = await run(session, { networkCassette: cassette });
    bunExpect(recorded.error?.message ?? "").toBe("");

    // On disk: no credentials, and the binary body as base64.
    const file = readdirSync(join(dir, "c"))[0];
    if (!file) throw new Error("expected recorded cassette file");
    const text = readFileSync(join(dir, "c", file), "utf8");
    bunExpect(text).not.toContain("s3cret");
    bunExpect(text).toContain(Buffer.from([0xff, 0x00, 0x80]).toString("base64"));

    apiHits = 0;
    const replayed = await run(session, { networkCassette: { ...cassette, mode: "replay" } });
    bunExpect(replayed.error?.message ?? "").toBe("");
    bunExpect(apiHits).toBe(0);
  });

  test("route.fetch() goes through the browser: it keeps the page's cookies (2.40)", async () => {
    const edited = flow("route fetch edit", async ({ app, expect: flowExpect }) => {
      await app.route("**/api/me", async (route) => {
        const res = await route.fetch();
        if (!res.body) throw new Error("expected res.body");
        await route.fulfill({ status: res.status, body: `${await res.body()}!` });
      });
      await app.reload();
      await flowExpect({ testID: "me" }).toHaveText("200 ada!");
      await app.unroute("**/api/me");
    });
    const res = await run(edited);
    bunExpect(res.error?.message ?? "").toBe("");
  });
});

// A passkey app on localhost (an IP is not a valid WebAuthn RP id) (2.41).
const PASSKEY_PAGE = `<!doctype html><body><p data-testid="state">-</p>
  <button data-testid="register">Register</button><button data-testid="stepup">Step up</button><script>
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const state = document.querySelector("[data-testid=state]");
  state.textContent = localStorage.getItem("user") ? "signed in " + location.pathname : "signed out";
  document.querySelector("[data-testid=register]").onclick = async () => {
    await navigator.credentials.create({ publicKey: {
      rp: { id: "localhost", name: "Bench" }, user: { id: rand(8), name: "ada", displayName: "Ada" },
      challenge: rand(16), pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" } } });
    localStorage.setItem("user", "ada");
    history.pushState(null, "", "/dash");
    state.textContent = "signed in /dash";
  };
  document.querySelector("[data-testid=stepup]").onclick = async () => {
    try {
      await navigator.credentials.get({ publicKey: { challenge: rand(16), rpId: "localhost", userVerification: "preferred" } });
      state.textContent = "step-up ok";
    } catch (e) { state.textContent = "step-up failed: " + e.name; }
  };
</script></body>`;

describe("0.23 app.snapshot with passkeys and blank start pages (2.41)", () => {
  let server: http.Server | undefined;
  let base = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  let dir = "";
  beforeAll(async () => {
    const created = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PASSKEY_PAGE);
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    base = `http://localhost:${addr.port}`;
    dir = mkdtempSync(join(tmpdir(), "spana-023-pk-"));
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
        virtualAuthenticator: true,
      }),
    );
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const exec = (f: ReturnType<typeof flow>) => {
    if (!driver) throw new Error("expected initialized driver");
    return executeFlow(f, driver, {
      appId: base,
      platform: "web",
      autoLaunch: false,
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 3_000 },
      },
      artifactConfig: { outputDir: join(dir, "out"), captureOnFailure: false },
    });
  };

  test("a flow that starts on about:blank restores onto the end page, passkey included", async () => {
    const outcomes: string[] = [];
    const first = flow("pk first", { autoLaunch: false }, async ({ app, expect: flowExpect }) => {
      outcomes.push(await app.snapshot("passkey-user", signUpPasskey(base, app, flowExpect)));
    });
    const second = flow("pk second", { autoLaunch: false }, async ({ app, expect: flowExpect }) => {
      outcomes.push(await app.snapshot("passkey-user", signUpPasskey(base, app, flowExpect)));
      await flowExpect({ testID: "state" }).toHaveText("signed in /dash");
      await app.tap({ testID: "stepup" });
      await flowExpect({ testID: "state" }).toHaveText("step-up ok");
    });
    bunExpect((await exec(first)).error?.message ?? "").toBe("");
    bunExpect((await exec(second)).error?.message ?? "").toBe("");
    bunExpect(outcomes).toEqual(["created", "restored"]);
  });

  test("a failing validate step sets up again and replaces the snapshot", async () => {
    let validations = 0;
    let outcome = "";
    const again = flow(
      "pk validate",
      { autoLaunch: false },
      async ({ app, expect: flowExpect }) => {
        outcome = await app.snapshot("passkey-user", signUpPasskey(base, app, flowExpect), {
          validate: async () => {
            validations++;
            throw new Error("session revoked");
          },
        });
      },
    );
    bunExpect((await exec(again)).error?.message ?? "").toBe("");
    bunExpect([validations, outcome]).toEqual([1, "created"]);
  });
});

describe("0.23 the main frame answers first while it still loads (2.39)", () => {
  let server: http.Server | undefined;
  let p = 0;
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  beforeAll(async () => {
    const created = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/slow") {
        setTimeout(() => res.end("ok"), 2500);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      if (path === "/inner") {
        res.end(
          '<!doctype html><h1 data-testid="title">Iframe title</h1><input data-testid="name"><p data-testid="only-inner">inner</p>',
        );
        return;
      }
      res.end(`<!doctype html><body><div id="main"></div>
        <iframe src="http://localhost:${p}/inner"></iframe>
        <script>fetch("/slow").then(() => {
          document.getElementById("main").innerHTML = '<h1 data-testid="title">Main title</h1><input data-testid="name">';
        });</script></body>`);
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    p = addr.port;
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

  test("a fill waits for a main page that renders after a 2.5 s fetch, not the iframe's copy", async () => {
    const f = flow("main first", async ({ app, expect: flowExpect }) => {
      // Only in the iframe: found there once the main page has settled without it.
      await flowExpect({ testID: "only-inner" }).toHaveText("inner");
      // In both: the main page, still fetching, must get it, not the iframe's copy.
      await app.fill(byCss('[data-testid="name"]'), "typed");
      bunExpect(
        await app.evaluate<string>(`document.querySelector("#main input")?.value ?? ""`),
      ).toBe("typed");
      await flowExpect({ testID: "title" }).toHaveText("Main title");
    });
    if (!driver) throw new Error("expected initialized driver");
    const res = await executeFlow(f, driver, {
      appId: `http://127.0.0.1:${p}`,
      platform: "web",
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 10_000 },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-023-mf-${process.pid}`),
        captureOnFailure: false,
      },
    });
    bunExpect(res.error?.message ?? "").toBe("");
  });

  test("failFastWhenIdle still ends early with a cross-site iframe on the page", async () => {
    // The iframe's document request starts in the page's session and never ends there.
    const f = flow("fail fast with iframe", async ({ expect: flowExpect }) => {
      await flowExpect({ testID: "title" }).toHaveText("Main title");
      const started = Date.now();
      const err = await flowExpect({ testID: "missing" })
        .toBeVisible({ timeout: 4_000, failFastWhenIdle: true })
        .then(
          () => "",
          (cause: unknown) => String(cause),
        );
      bunExpect(err).not.toBe("");
      bunExpect(Date.now() - started).toBeLessThan(2_500);
    });
    if (!driver) throw new Error("expected initialized driver");
    const res = await executeFlow(f, driver, {
      appId: `http://127.0.0.1:${p}`,
      platform: "web",
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 4_000 },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-023-ff-${process.pid}`),
        captureOnFailure: false,
      },
    });
    bunExpect(res.error?.message ?? "").toBe("");
  });
});

describe("0.23 failFastWhenIdle sees streams on the Playwright engine (1.22)", () => {
  let server: http.Server | undefined;
  let base = "";
  let driver: RawDriverService | undefined;
  beforeAll(async () => {
    const created = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/events") {
        // One message at once, the UI-bearing one 900 ms later, then the stream stays open.
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("data: hello\n\n");
        const t = setTimeout(() => res.write("data: show\n\n"), 900);
        req.on("close", () => clearTimeout(t));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><body><script>
        new EventSource("/events").onmessage = (e) => {
          if (e.data === "show") document.body.insertAdjacentHTML("beforeend", '<button data-testid="pushed">Pushed</button>');
        };
      </script></body>`);
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    base = `http://127.0.0.1:${addr.port}`;
    driver = await runEffectPromise(makePlaywrightDriver({ headless: true, baseUrl: base }));
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    server?.close();
  });

  const exec = (f: ReturnType<typeof flow>, idleStreams?: "busy" | "quiet-after-message") => {
    if (!driver) throw new Error("expected initialized driver");
    return executeFlow(f, driver, {
      appId: base,
      platform: "web",
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: {
          timeout: 3_000,
          failFastWhenIdle: true,
          idleQuietMs: 250,
          ...ifDefined(idleStreams, (defined) => ({ idleStreams: defined })),
        },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-023-pw-${process.pid}`),
        captureOnFailure: false,
      },
    });
  };

  test("an open stream keeps the wait going: the pushed UI is found (default busy)", async () => {
    const f = flow("pw stream busy", async ({ expect: flowExpect }) => {
      await flowExpect({ testID: "pushed" }).toBeVisible();
    });
    bunExpect((await exec(f)).error?.message ?? "").toBe("");
  });

  test("quiet-after-message ends the wait once the stream went quiet", async () => {
    const f = flow("pw stream quiet", async ({ expect: flowExpect }) => {
      const started = Date.now();
      const err = await flowExpect({ testID: "never" })
        .toBeVisible()
        .then(
          () => "",
          (cause: unknown) => String(cause),
        );
      bunExpect(err).not.toBe("");
      bunExpect(Date.now() - started).toBeLessThan(2_500);
    });
    bunExpect((await exec(f, "quiet-after-message")).error?.message ?? "").toBe("");
  });
});
