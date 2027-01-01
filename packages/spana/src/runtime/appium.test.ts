import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { parseAndroidHierarchy } from "../drivers/uiautomator2/pagesource.js";
import { parseIOSHierarchy } from "../drivers/wda/pagesource.js";
import type { ProvConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { runEffectPromise } from "../effect/runtime.js";
import { buildAppiumAndroidRuntime, buildAppiumIOSRuntime } from "./appium.js";

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

interface FakeBehavior {
  failSession: boolean;
  windowSize404: boolean;
  windowSize500: boolean;
  settingsFail: boolean;
  deleteFail: boolean;
  androidWidth: number;
  androidHeight: number;
}

let server: Server;
let baseUrl = "";
let requests: RecordedRequest[] = [];
let behavior: FakeBehavior;

function defaultBehavior(): FakeBehavior {
  return {
    failSession: false,
    windowSize404: false,
    windowSize500: false,
    settingsFail: false,
    deleteFail: false,
    androidWidth: 1080,
    androidHeight: 2400,
  };
}

function writeJson(res: import("node:http").ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ value }));
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const request: RecordedRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        authorization: req.headers.authorization,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      };
      requests.push(request);

      if (request.method === "POST" && request.path === "/session") {
        if (behavior.failSession) {
          writeJson(res, 500, { error: "session not created", message: "create boom" });
          return;
        }
        const body = uncheckedCast<{ capabilities: { alwaysMatch: Record<string, unknown> } }>(
          request.body,
        );
        const ios = body.capabilities.alwaysMatch["platformName"] === "iOS";
        writeJson(res, 200, {
          sessionId: ios ? "ios-session" : "android-session",
          capabilities: {
            deviceName: ios ? "iPhone 16" : "Pixel 8",
            customCap: "cap-value",
          },
        });
        return;
      }

      const windowSize = /^\/session\/[^/]+\/window\/size$/.test(request.path);
      const windowRect = /^\/session\/[^/]+\/window\/rect$/.test(request.path);
      const settings = /^\/session\/[^/]+\/appium\/settings$/.test(request.path);
      const deletion = request.method === "DELETE" && /^\/session\/[^/]+$/.test(request.path);

      if (windowSize && behavior.windowSize500) {
        writeJson(res, 500, { error: "unknown error", message: "size boom" });
      } else if (windowSize && behavior.windowSize404) {
        writeJson(res, 404, { error: "unknown command", message: "size missing" });
      } else if (windowSize) {
        writeJson(res, 200, { width: behavior.androidWidth, height: behavior.androidHeight });
      } else if (windowRect) {
        writeJson(res, 200, { x: 0, y: 0, width: 390, height: 844 });
      } else if (settings && behavior.settingsFail) {
        writeJson(res, 500, { error: "unknown error", message: "settings broken" });
      } else if (settings) {
        writeJson(res, 200, null);
      } else if (deletion && behavior.deleteFail) {
        writeJson(res, 500, { error: "unknown error", message: "delete boom" });
      } else if (deletion) {
        writeJson(res, 200, null);
      } else if (request.path.endsWith("/execute/sync")) {
        writeJson(res, 200, null);
      } else {
        writeJson(res, 404, { error: "unknown command", message: "missing route" });
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = uncheckedCast<AddressInfo>(server.address());
  baseUrl = `http://user:pass@127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  behavior = defaultBehavior();
});

function config(defaults?: ProvConfig["defaults"], extras?: Partial<ProvConfig>): ProvConfig {
  return uncheckedCast<ProvConfig>({
    apps: {
      android: { packageName: "com.example.config" },
      ios: { bundleId: "se.example.config" },
    },
    defaults,
    ...extras,
  });
}

describe("buildAppiumAndroidRuntime", () => {
  test("creates exact W3C sessions, propagates metadata/config, and deletes the session on cleanup", async () => {
    const result = await buildAppiumAndroidRuntime(
      config(
        {
          waitTimeout: 120,
          pollInterval: 5,
          settleTimeout: 7,
          initialPollInterval: 3,
          waitForIdleTimeout: 11,
          typingDelay: 13,
          hierarchyCacheTtl: 17,
        },
        uncheckedCast<Partial<ProvConfig>>({
          artifacts: { outputDir: "artifacts" },
          launchOptions: { clearState: true },
          hooks: { beforeEach: "hook" },
          visualRegression: { enabled: true },
          replayCache: { mode: "read" },
          agent: { provider: "agent" },
        }),
      ),
      baseUrl,
      { "appium:appPackage": "com.example.override", "appium:noReset": true },
    );

    expect(requests[0]).toMatchObject({
      method: "POST",
      path: "/session",
      authorization: `Basic ${Buffer.from("user:pass").toString("base64")}`,
      body: {
        capabilities: {
          alwaysMatch: {
            platformName: "Android",
            "appium:appPackage": "com.example.override",
            "appium:noReset": true,
          },
        },
      },
    });
    expect(requests[1]?.path).toBe("/session/android-session/window/size");
    expect(result.runtime.metadata).toEqual({
      platform: "android",
      mode: "appium",
      sessionId: "android-session",
      sessionCaps: { deviceName: "Pixel 8", customCap: "cap-value" },
    });
    expect(result.engineConfig.appId).toBe("com.example.override");
    expect(result.engineConfig.platform).toBe("android");
    expect(result.engineConfig.driverType).toBe("appium");
    expect(result.engineConfig.coordinatorConfig.parse).toBe(parseAndroidHierarchy);
    expect(result.engineConfig.coordinatorConfig.screenWidth).toBe(1080);
    expect(result.engineConfig.coordinatorConfig.screenHeight).toBe(2400);
    expect(result.engineConfig.coordinatorConfig.defaults).toEqual({
      timeout: 120,
      pollInterval: 5,
      settleTimeout: 7,
      initialPollInterval: 3,
    });
    expect(result.engineConfig.coordinatorConfig.waitForIdleTimeout).toBe(11);
    expect(result.engineConfig.coordinatorConfig.typingDelay).toBe(13);
    expect(result.engineConfig.coordinatorConfig.hierarchyCacheTtl).toBe(17);
    expect(result.engineConfig.autoLaunch).toBe(false);
    expect(result.engineConfig.flowTimeout).toBe(1_200);
    expect(result.engineConfig.artifactConfig).toEqual({ outputDir: "artifacts" });
    expect(result.engineConfig.launchOptions).toEqual({ clearState: true });
    expect(uncheckedCast<unknown>(result.engineConfig.hooks)).toEqual({ beforeEach: "hook" });
    expect(uncheckedCast<unknown>(result.engineConfig.visualRegression)).toEqual({ enabled: true });
    expect(uncheckedCast<unknown>(result.engineConfig.replayCache)).toEqual({ mode: "read" });
    expect(uncheckedCast<unknown>(result.engineConfig.agent)).toEqual({ provider: "agent" });

    await runEffectPromise(result.runtime.driver.openLink("app://deep"));
    expect(
      uncheckedCast<{ args: Array<Record<string, unknown>> }>(requests.at(-1)?.body).args,
    ).toEqual([{ url: "app://deep", package: "com.example.override" }]);

    await result.runtime.cleanup();
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", path: "/session/android-session" });
  });

  test("handles absent app config and omits the deep-link package", async () => {
    const result = await buildAppiumAndroidRuntime(uncheckedCast<ProvConfig>({}), baseUrl, {});
    expect(result.engineConfig.appId).toBe("");
    expect(result.engineConfig.flowTimeout).toBe(60_000);
    await runEffectPromise(result.runtime.driver.openLink("app://deep"));
    expect(
      uncheckedCast<{ args: Array<Record<string, unknown>> }>(requests.at(-1)?.body).args,
    ).toEqual([{ url: "app://deep" }]);

    await result.runtime.cleanup();
    const partial = await buildAppiumAndroidRuntime(
      uncheckedCast<ProvConfig>({ apps: {} }),
      baseUrl,
      {},
    );
    expect(partial.engineConfig.appId).toBe("");
    await partial.runtime.cleanup();
    const ios = await buildAppiumIOSRuntime(uncheckedCast<ProvConfig>({}), baseUrl, {});
    expect(ios.engineConfig.appId).toBe("");
    await ios.runtime.cleanup();
    const iosPartial = await buildAppiumIOSRuntime(
      uncheckedCast<ProvConfig>({ apps: {} }),
      baseUrl,
      {},
    );
    expect(iosPartial.engineConfig.appId).toBe("");
    await iosPartial.runtime.cleanup();
  });

  test("includes the detected cloud provider in Android and iOS metadata", async () => {
    const cloudUrl = baseUrl.replace("127.0.0.1", "browserstack.com.localhost");
    const android = await buildAppiumAndroidRuntime(config(), cloudUrl, {});
    expect(android.runtime.metadata.provider).toBe("BrowserStack");
    await android.runtime.cleanup();

    const ios = await buildAppiumIOSRuntime(config(), cloudUrl, {});
    expect(ios.runtime.metadata.provider).toBe("BrowserStack");
    await ios.runtime.cleanup();
  });

  test("rolls back the created session when device initialization fails", async () => {
    behavior.windowSize500 = true;
    const message = await rejectionOf(buildAppiumAndroidRuntime(config(), baseUrl, {}));
    expect(message).toContain("Get device info failed:");
    expect(message).toContain("size boom");
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /session",
      "GET /session/android-session/window/size",
      "DELETE /session/android-session",
    ]);
  });

  test("propagates exact session creation errors without a rollback delete", async () => {
    behavior.failSession = true;
    expect(await rejectionOf(buildAppiumAndroidRuntime(config(), baseUrl, {}))).toBe(
      "Appium: failed to create session: create boom",
    );
    expect(requests).toHaveLength(1);
  });
});

describe("buildAppiumIOSRuntime", () => {
  test("sets snapshot depth, falls back to window rect, propagates config, and hides delete failures", async () => {
    behavior.windowSize404 = true;
    behavior.deleteFail = true;
    const result = await buildAppiumIOSRuntime(
      config({
        waitTimeout: 80,
        snapshotMaxDepth: 123,
        pollInterval: 4,
        settleTimeout: 6,
        initialPollInterval: 2,
        waitForIdleTimeout: 10,
        typingDelay: 12,
        hierarchyCacheTtl: 16,
      }),
      baseUrl,
      { "appium:bundleId": "se.example.override" },
    );

    expect(
      uncheckedCast<{ capabilities: { alwaysMatch: Record<string, unknown> } }>(requests[0]?.body)
        .capabilities.alwaysMatch,
    ).toEqual({
      platformName: "iOS",
      "appium:automationName": "XCUITest",
      "appium:bundleId": "se.example.override",
    });
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /session",
      "POST /session/ios-session/appium/settings",
      "GET /session/ios-session/window/size",
      "GET /session/ios-session/window/rect",
    ]);
    expect(
      uncheckedCast<{ settings: { snapshotMaxDepth: number } }>(requests[1]?.body).settings,
    ).toEqual({
      snapshotMaxDepth: 123,
    });
    expect(result.engineConfig.appId).toBe("se.example.override");
    expect(result.engineConfig.driverType).toBe("appium");
    expect(result.engineConfig.coordinatorConfig.parse).toBe(parseIOSHierarchy);
    expect(result.engineConfig.coordinatorConfig.screenWidth).toBe(390);
    expect(result.engineConfig.coordinatorConfig.screenHeight).toBe(844);
    expect(result.runtime.metadata).toEqual({
      platform: "ios",
      mode: "appium",
      sessionId: "ios-session",
      sessionCaps: { deviceName: "iPhone 16", customCap: "cap-value" },
    });
    expect(result.engineConfig.platform).toBe("ios");
    expect(result.engineConfig.coordinatorConfig.defaults).toEqual({
      timeout: 80,
      pollInterval: 4,
      settleTimeout: 6,
      initialPollInterval: 2,
    });
    expect(result.engineConfig.coordinatorConfig.waitForIdleTimeout).toBe(10);
    expect(result.engineConfig.coordinatorConfig.typingDelay).toBe(12);
    expect(result.engineConfig.coordinatorConfig.hierarchyCacheTtl).toBe(16);
    expect(result.engineConfig.autoLaunch).toBe(false);
    expect(result.engineConfig.flowTimeout).toBe(800);

    await result.runtime.cleanup();
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", path: "/session/ios-session" });
  });

  test("warns and continues when the snapshot settings request fails", async () => {
    behavior.settingsFail = true;
    const originalWarn: typeof console.warn = Reflect.get(console, "warn");
    const warnings: string[] = [];
    Reflect.set(console, "warn", (message: unknown) => {
      warnings.push(String(message));
    });
    try {
      const result = await buildAppiumIOSRuntime(config(), baseUrl, {});
      expect(result.runtime.metadata.sessionId).toBe("ios-session");
    } finally {
      Reflect.set(console, "warn", originalWarn);
    }
    expect(warnings).toEqual([
      "Failed to set snapshotMaxDepth (continuing): Appium POST /session/ios-session/appium/settings -> 500: settings broken",
    ]);
  });
});
