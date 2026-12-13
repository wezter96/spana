import { runEffectPromise } from "../effect/runtime.js";
import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  flow,
  launchDirectCdpBrowser,
  makeLightweightCdpDriver,
  type DirectCdpBrowserHandle,
  type FlowContext,
  type RawDriverService,
} from "../index.js";
import { executeFlow } from "../core/engine.js";
import { parseWebHierarchy } from "./playwright-parser.js";
import { makePlaywrightDriver } from "./playwright.js";

// A button that a re-render replaces with an equal new node as the release starts (2.38), with
// a page mousedown handler that stops propagation (React's e.stopPropagation() in onMouseDown).
const replacePage = (
  stop: boolean,
) => `<!doctype html><body><ul id="list"><li><button data-testid="dismiss">Dismiss</button></li></ul><script>
  window.hits = 0;
  let replaced = false;
  const wire = (b) => {
    b.addEventListener("click", () => window.hits++);
    ${stop ? 'b.addEventListener("mousedown", (e) => e.stopPropagation());' : ""}
    b.addEventListener("pointerup", () => {
      if (replaced) return;
      replaced = true;
      const fresh = document.createElement("button");
      fresh.dataset.testid = "dismiss";
      fresh.textContent = "Dismiss";
      wire(fresh);
      document.getElementById("list").innerHTML = "<li>New banner</li><li></li>";
      document.querySelectorAll("#list li")[1].appendChild(fresh);
    });
  };
  wire(document.querySelector("[data-testid=dismiss]"));
</script></body>`;

// The 0.25 report's repro: a keyed list shows banner A, then 50-150 ms later inserts banner B
// above it (A's node moves down). The flow dismisses A.
const keyedPage = (delay: number) => `<!doctype html><body><ul id="list"></ul><script>
  window.dismissed = [];
  const list = document.getElementById("list");
  const item = (key) => {
    const li = document.createElement("li");
    li.style.cssText = "height:60px;display:flex;gap:8px;align-items:center";
    li.innerHTML = "<span>Banner " + key + "</span><button data-testid=dismiss-" + key + ">Close</button>";
    li.querySelector("button").addEventListener("click", () => { window.dismissed.push(key); li.remove(); });
    return li;
  };
  list.appendChild(item("A"));
  setTimeout(() => list.insertBefore(item("B"), list.firstChild), ${delay});
</script></body>`;

async function dismissKeyedSequence(
  app: FlowContext["app"],
  base: string,
  index: number,
  total: number,
  outcomes: string[],
): Promise<void> {
  if (index >= total) return;
  await app.openLink(`${base}/keyed?d=${50 + ((index * 37) % 100)}`);
  await app.tap({ testID: "dismiss-A" });
  outcomes.push(await app.evaluate<string>('window.dismissed.join(",")'));
  await dismissKeyedSequence(app, base, index + 1, total, outcomes);
}

const signIn =
  (
    base: string,
    app: FlowContext["app"],
    flowExpect: FlowContext["expect"],
    seen?: string[],
    to = "/app",
  ) =>
  async () => {
    await app.openLink(`${base}/login?to=${to}`);
    seen?.push(await app.getText({ css: "#before" }));
    await app.tap({ testID: "login" });
    await flowExpect({ testID: "state" }).toHaveText("signed in ada");
  };

describe("0.26 tap guard (2.38)", () => {
  let server: http.Server | undefined;
  let base = "";
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  beforeAll(async () => {
    const created = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const html = (() => {
        switch (url.pathname) {
          case "/replace":
            return replacePage(false);
          case "/replace-stop":
            return replacePage(true);
          case "/keyed":
            return keyedPage(Number(url.searchParams.get("d") ?? 100));
          default:
            return "<p>none</p>";
        }
      })();
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    base = `http://127.0.0.1:${addr.port}`;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, useBrowserContexts: true }),
    );
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
  });

  const run = (f: ReturnType<typeof flow>) => {
    if (!driver) throw new Error("expected initialized driver");
    return executeFlow(f, driver, {
      appId: base,
      platform: "web",
      autoLaunch: false,
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 5_000 },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-026-${process.pid}`),
        captureOnFailure: false,
      },
    });
  };

  for (const path of ["/replace", "/replace-stop"]) {
    test(`a button replaced during the press is retried, not passed (${path})`, async () => {
      let hits = -1;
      const f = flow(path, { autoLaunch: false }, async ({ app }) => {
        await app.openLink(`${base}${path}`);
        await app.tap({ testID: "dismiss" });
        hits = await app.evaluate<number>("window.hits");
      });
      const result = await run(f);
      bunExpect(result.error?.message ?? "").toBe("");
      bunExpect(hits).toBe(1);
      const tap = result.steps?.find((s) => s.command.startsWith("tap"));
      bunExpect(tap?.timings?.["attempts"]).toBe(2);
    });
  }

  test("a tap right after the target is stable dismisses it when a banner is inserted above", async () => {
    const outcomes: string[] = [];
    const f = flow("keyed", { autoLaunch: false }, async ({ app }) => {
      await dismissKeyedSequence(app, base, 0, 24, outcomes);
    });
    bunExpect((await run(f)).error?.message ?? "").toBe("");
    bunExpect(outcomes.filter((o) => o !== "A")).toEqual([]);
  });
});

// An app that keeps sign-in state in a cookie and localStorage, and signs out on boot when the
// stored profile is missing (2.42).
const APP_PAGES = new Map<string, string>([
  [
    "/login",
    `<!doctype html><body><p id="before"></p><button data-testid="login">Sign in</button><script>
    document.getElementById("before").textContent = document.cookie.includes("sid=") ? "had-session" : "no-session";
    document.querySelector("[data-testid=login]").onclick = () => {
      document.cookie = "sid=abc; path=/";
      localStorage.setItem("profile", "ada");
      location.href = new URLSearchParams(location.search).get("to") || "/app";
    };
  </script></body>`,
  ],
  // The same app without the sign-out on boot.
  [
    "/app-keep",
    `<!doctype html><body><p data-testid="state"></p><script>
    document.querySelector("[data-testid=state]").textContent =
      document.cookie.includes("sid=abc") ? "signed in " + localStorage.getItem("profile") : "signed out";
  </script></body>`,
  ],
  [
    "/app",
    `<!doctype html><body><p data-testid="state"></p><script>
    if (!localStorage.getItem("profile")) document.cookie = "sid=; path=/; max-age=0";
    document.querySelector("[data-testid=state]").textContent =
      document.cookie.includes("sid=abc") ? "signed in " + localStorage.getItem("profile") : "signed out";
  </script></body>`,
  ],
]);

describe("0.26 app.snapshot restore (2.42)", () => {
  let server: http.Server | undefined;
  let port = 0;
  let appHits: string[] = [];
  let browser: DirectCdpBrowserHandle | undefined;
  let driver: RawDriverService | undefined;
  let pw: RawDriverService | undefined;
  beforeAll(async () => {
    const created = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/app") appHits.push(req.headers.cookie ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end(APP_PAGES.get(path) ?? "<p>none</p>");
    });
    server = created;
    await new Promise<void>((r) => created.listen(0, "127.0.0.1", () => r()));
    const addr = created.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    port = addr.port;
    browser = await launchDirectCdpBrowser({ headless: true });
    driver = await runEffectPromise(
      makeLightweightCdpDriver({
        cdpUrl: browser.browserWsUrl,
        useBrowserContexts: true,
        freshContextPerFlow: true,
      }),
    );
    pw = await runEffectPromise(makePlaywrightDriver({ headless: true }));
  });
  afterAll(async () => {
    if (driver) await runEffectPromise(driver.killApp("")).catch(() => {});
    if (pw) await runEffectPromise(pw.killApp("")).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    server?.close();
  });

  const exec = (f: ReturnType<typeof flow>, appId: string, on?: RawDriverService) => {
    const target = on ?? driver;
    if (!target) throw new Error("expected initialized driver");
    return executeFlow(f, target, {
      appId,
      platform: "web",
      autoLaunch: false,
      coordinatorConfig: {
        parse: parseWebHierarchy,
        platform: "web",
        defaults: { timeout: 3_000 },
      },
      artifactConfig: {
        outputDir: join(tmpdir(), `spana-026-snap-${process.pid}`),
        captureOnFailure: false,
      },
    });
  };

  test("a restore boots the app once, with its storage", async () => {
    const base = `http://127.0.0.1:${port}`;
    const outcomes: string[] = [];
    const first = flow("snap 1", { autoLaunch: false }, async ({ app, expect: flowExpect }) => {
      outcomes.push(await app.snapshot("user", signIn(base, app, flowExpect)));
    });
    const second = flow("snap 2", { autoLaunch: false }, async ({ app, expect: flowExpect }) => {
      appHits = [];
      outcomes.push(await app.snapshot("user", signIn(base, app, flowExpect)));
      await flowExpect({ testID: "state" }).toHaveText("signed in ada");
    });
    bunExpect((await exec(first, base)).error?.message ?? "").toBe("");
    bunExpect((await exec(second, base)).error?.message ?? "").toBe("");
    bunExpect(outcomes).toEqual(["created", "restored"]);
    // One load of the app page, already signed in (0.25 loaded it once without its storage).
    bunExpect(appHits).toEqual(["sid=abc"]);
  });

  test("the restore boots the app once on the Playwright engine too", async () => {
    const base = `http://127.0.0.1:${port}`;
    const outcomes: string[] = [];
    const step = (name: string) =>
      flow(name, { autoLaunch: false }, async ({ app, expect: flowExpect }) => {
        appHits = [];
        await app.openLink("about:blank");
        await app.clearCookies();
        outcomes.push(await app.snapshot("pw-user", signIn(base, app, flowExpect)));
        await flowExpect({ testID: "state" }).toHaveText("signed in ada");
      });
    if (!pw) throw new Error("expected initialized Playwright driver");
    bunExpect((await exec(step("pw 1"), base, pw)).error?.message ?? "").toBe("");
    bunExpect((await exec(step("pw 2"), base, pw)).error?.message ?? "").toBe("");
    bunExpect(outcomes).toEqual(["created", "restored"]);
    bunExpect(appHits).toEqual(["sid=abc"]);
  });

  test("a failed validate clears the restored state before setup runs again", async () => {
    const base = `http://127.0.0.1:${port}`;
    const seen: string[] = [];
    let outcome = "";
    const again = flow(
      "snap validate",
      { autoLaunch: false },
      async ({ app, expect: flowExpect }) => {
        // Created first, so the failing validate below restores a real session.
        await app.snapshot("keep-user", signIn(base, app, flowExpect, [], "/app-keep"));
        outcome = await app.snapshot(
          "keep-user",
          signIn(base, app, flowExpect, seen, "/app-keep"),
          {
            validate: async () => {
              throw new Error("session revoked");
            },
          },
        );
      },
    );
    bunExpect((await exec(again, base)).error?.message ?? "").toBe("");
    bunExpect([outcome, seen]).toEqual(["created", ["no-session"]]);
  });

  test("two base URLs keep separate snapshots of one name", async () => {
    const w1 = `http://127.0.0.1:${port}`;
    const w2 = `http://localhost:${port}`;
    const outcomes: string[] = [];
    const on = (base: string) =>
      flow(`snap ${base}`, { autoLaunch: false }, async ({ app, expect: flowExpect }) => {
        outcomes.push(await app.snapshot("worker-user", signIn(base, app, flowExpect)));
        bunExpect(await app.evaluate<string>("location.origin")).toBe(base);
      });
    bunExpect((await exec(on(w1), w1)).error?.message ?? "").toBe("");
    bunExpect((await exec(on(w2), w2)).error?.message ?? "").toBe("");
    bunExpect((await exec(on(w2), w2)).error?.message ?? "").toBe("");
    bunExpect(outcomes).toEqual(["created", "created", "restored"]);
  });
});
