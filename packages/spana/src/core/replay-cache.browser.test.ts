import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPromiseApp, type PromiseApp } from "../api/app.js";
import { makePlaywrightDriver } from "../drivers/playwright.js";
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { runEffectPromise } from "../effect/runtime.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { ReplaySession, ReplayCacheStore } from "./replay-cache.js";

let app: PromiseApp;
let driver: RawDriverService;
const dir = mkdtempSync(join(tmpdir(), "spana-replay-state-"));

beforeAll(async () => {
  driver = await runEffectPromise(makePlaywrightDriver({ headless: true, baseUrl: "about:blank" }));
  app = createPromiseApp(driver, "about:blank", { parse: parseWebHierarchy, platform: "web" });
  await app.openLink("about:blank");
});
afterAll(async () => {
  await runEffectPromise(driver.killApp(""));
  rmSync(dir, { recursive: true, force: true });
});

test("checks the starting route before tapping and waits only for a new matching control", async () => {
  const setup = (route: string, label: string, delay: number) =>
    app.evaluate(`(() => {
    location.hash = ${JSON.stringify(route)};
    document.body.innerHTML = '<button data-testid="go">Go</button>';
    const button = document.querySelector('button');
    button.onclick = () => setTimeout(() => button.textContent = ${JSON.stringify(label)}, ${delay});
  })()`);
  const options = { app, flowName: "login", platform: "web", store: new ReplayCacheStore(dir) };
  const live = new ReplaySession({
    ...options,
    executor: {
      async act() {
        await app.tap({ testID: "go" });
        return { actions: [{ kind: "tap", selector: { testID: "go" } }] };
      },
    },
  });
  await setup("login", "Done", 120);
  const outcome = await live.act("go");
  await app.waitForFunction("document.querySelector('button').textContent === 'Done'");
  await live.verifyScreen("checked");
  expect(options.store.get(outcome.key)?.changedControls).toHaveLength(1);
  const replay = new ReplaySession({ ...options, mode: "strict" });
  await setup("wrong", "Done", 0);
  expect(await rejectionOf(replay.act("go"))).toContain("start route");
  expect(await app.evaluate("document.querySelector('button').textContent")).toBe("Go");
  await setup("login", "Done", 120);
  expect((await replay.act("go")).status).toBe("replayed");
  expect(await app.evaluate("document.querySelector('button').textContent")).toBe("Done");
  await setup("login", "Wrong screen", 0);
  expect(await rejectionOf(live.act("go"))).toContain("recorded control change");
  expect(options.store.get(outcome.key)).toBeNull();
});
