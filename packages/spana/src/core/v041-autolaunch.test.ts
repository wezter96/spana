import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { effectFlow } from "../api/effect-flow.js";
import type { FlowConfig, FlowDefinition } from "../api/flow.js";
import type { Element } from "../schemas/element.js";
import { buildEngineConfig } from "../runtime/local.js";
import { validateConfig } from "../schemas/config.js";
import { executeFlow, type EngineConfig } from "./engine.js";

const BASE = "http://127.0.0.1:4510";
const tempDir = mkdtempSync(join(tmpdir(), "spana-autolaunch-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

const root: Element = {
  bounds: { x: 0, y: 0, width: 100, height: 40 },
  children: [],
  visible: true,
};

function createDriver() {
  const events: Array<[string, ...unknown[]]> = [];
  const log =
    (name: string) =>
    (...args: unknown[]) => {
      events.push([name, ...args]);
      return Effect.void;
    };
  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(JSON.stringify(root)),
    tapAtCoordinate: log("tap"),
    doubleTapAtCoordinate: log("doubleTap"),
    longPressAtCoordinate: log("longPress"),
    swipe: log("swipe"),
    inputText: log("inputText"),
    pressKey: log("pressKey"),
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1])),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "cdp",
      name: "Chromium",
      isEmulator: false,
      screenWidth: 1280,
      screenHeight: 720,
      driverType: "cdp",
    }),
    launchApp: log("launchApp"),
    stopApp: log("stopApp"),
    killApp: log("killApp"),
    clearAppState: log("clearAppState"),
    openLink: log("openLink"),
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "stub evaluate" })),
    beginFlow: log("beginFlow"),
  };
  return { driver, events };
}

const engineConfig = (
  autoLaunch?: boolean,
  platform: EngineConfig["platform"] = "web",
): EngineConfig => ({
  appId: BASE,
  platform,
  coordinatorConfig: { parse: (raw) => JSON.parse(raw) },
  artifactConfig: {
    outputDir: tempDir,
    captureOnFailure: false,
    captureOnSuccess: false,
    captureSteps: false,
  },
  ...(autoLaunch === undefined ? {} : { autoLaunch }),
});

async function run(config: FlowConfig, autoLaunch?: boolean, openLink?: string) {
  const { driver, events } = createDriver();
  const definition: FlowDefinition = {
    name: "autolaunch",
    config,
    fn: async ({ app }) => {
      if (openLink) await app.openLink(openLink);
    },
  };
  const result = await executeFlow(definition, driver, engineConfig(autoLaunch));
  expect(result.status).toBe("passed");
  return events.map(([name, target, opts]) => [
    name,
    name === "launchApp" && typeof opts === "object" && opts && "deepLink" in opts
      ? opts.deepLink
      : target,
  ]);
}

describe("web autoLaunch and per-flow url", () => {
  test("autoLaunch defaults to launching apps.web.url before the body", async () => {
    expect(await run({})).toEqual([
      ["beginFlow", "autolaunch"],
      ["launchApp", BASE],
    ]);
  });

  test("autoLaunch: false skips launchApp but still begins the flow and allows openLink", async () => {
    expect(await run({}, false, "/listings")).toEqual([
      ["beginFlow", "autolaunch"],
      ["openLink", "/listings"],
    ]);
  });

  test("a flow's own deepLink still launches when the project disables autoLaunch", async () => {
    expect(await run({ launchOptions: { deepLink: `${BASE}/a` } }, false)).toEqual([
      ["beginFlow", "autolaunch"],
      ["launchApp", `${BASE}/a`],
    ]);
  });

  test.each([
    ["/listings", `${BASE}/listings`],
    ["listings?q=1", `${BASE}/listings?q=1`],
    ["https://other.test/x", "https://other.test/x"],
  ])("url %s launches once, straight to %s", async (url, expected) => {
    for (const autoLaunch of [undefined, false]) {
      expect(await run({ url }, autoLaunch)).toEqual([
        ["beginFlow", "autolaunch"],
        ["launchApp", expected],
      ]);
    }
  });

  test("url resolves against the flow's baseUrl when it has one", async () => {
    expect(await run({ url: "/x", baseUrl: "http://other.test:9000" })).toEqual([
      ["beginFlow", "autolaunch"],
      ["launchApp", "http://other.test:9000/x"],
    ]);
  });

  test("effectFlow forwards url, and Electron with an http app url resolves it too", async () => {
    const effectDef = effectFlow("effect url", { url: "/listings" }, () => Effect.void);
    for (const platform of ["web", "electron"] as const) {
      const { driver, events } = createDriver();
      const result = await executeFlow(effectDef, driver, engineConfig(false, platform));
      expect(result.status).toBe("passed");
      expect(events).toEqual([
        ["beginFlow", "effect url"],
        ["launchApp", BASE, { deepLink: `${BASE}/listings` }],
      ]);
    }
  });

  test("execution.web.autoLaunch is validated and reaches the web EngineConfig only", () => {
    const config = validateConfig({
      apps: { web: { url: BASE } },
      execution: { web: { autoLaunch: false } },
    });
    expect(buildEngineConfig(BASE, "web", JSON.parse, config).autoLaunch).toBe(false);
    expect(buildEngineConfig("com.x", "android", JSON.parse, config).autoLaunch).toBe(true);
    expect(buildEngineConfig(BASE, "web", JSON.parse, validateConfig({})).autoLaunch).toBe(true);
    expect(() => validateConfig({ execution: { web: { autoLaunch: "no" } } })).toThrow();
  });
});
