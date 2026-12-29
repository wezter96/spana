import { ifTruthy, whenObj } from "./src/core/compact.js";
/**
 * Driver conformance config.
 *
 * This config drives the flows in `flows/conformance/` against any
 * `RawDriverService` implementation. Run it with `--driver local` (direct
 * WDA / Android agent) and `--driver appium` (via local or remote Appium
 * server) — both runs must pass identically. That's what "driver conformance"
 * means in spana: same flows, same app, different driver paths, same result.
 *
 * See `flows/conformance/README.md` for the full coverage matrix and
 * invocation examples, and `docs/internals/appium-local-dev.md` for how to
 * point it at a local Appium server.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "./src/schemas/config.js";

const androidReleaseApk = fileURLToPath(
  new URL(
    "../../apps/native/android/app/build/outputs/apk/release/app-release.apk",
    import.meta.url,
  ),
);
const androidDebugApk = fileURLToPath(
  new URL("../../apps/native/android/app/build/outputs/apk/debug/app-debug.apk", import.meta.url),
);
const iosIpa = fileURLToPath(
  new URL("../../apps/native/ios/build/export/spana.ipa", import.meta.url),
);

const androidAppPath = existsSync(androidReleaseApk)
  ? androidReleaseApk
  : existsSync(androidDebugApk)
    ? androidDebugApk
    : undefined;
const iosAppPath = existsSync(iosIpa) ? iosIpa : undefined;

const appiumServerUrl = process.env.SPANA_APPIUM_URL;

export default defineConfig({
  apps: {
    web: { url: "http://127.0.0.1:8081" },
    android: {
      packageName: "com.wezter96.spana.testapp",
      engine: "agent",
      ...ifTruthy(androidAppPath, (val) => ({ appPath: val })),
    },
    ios: {
      bundleId: "com.wezter96.spana.testapp",
      inputEngine: "wda",
      ...ifTruthy(iosAppPath, (val) => ({ appPath: val })),
    },
  },
  defaults: {
    waitTimeout: 10_000,
    typingFrequency: 8,
    pollInterval: 200,
  },
  artifacts: {
    outputDir: "./spana-conformance-output",
    captureOnFailure: true,
    captureOnSuccess: false,
    screenshot: true,
    uiHierarchy: true,
  },
  platforms: ["android", "ios"],
  flowDir: "./flows/conformance",
  reporters: ["console", "junit"],
  execution: {
    ...whenObj(appiumServerUrl, { mode: "appium" }),
    appium: {
      ...ifTruthy(appiumServerUrl, (val) => ({ serverUrl: val })),
      reportToProvider: false,
      platformCapabilities: {
        android: {
          "appium:automationName": "UiAutomator2",
          "appium:uiautomator2ServerInstallTimeout": 120_000,
          "appium:uiautomator2ServerLaunchTimeout": 120_000,
          "appium:androidInstallTimeout": 120_000,
          "appium:adbExecTimeout": 60_000,
          "appium:deviceName": process.env.SPANA_ANDROID_DEVICE ?? "emulator-5554",
          "appium:platformVersion": process.env.SPANA_ANDROID_VERSION ?? "13.0",
          ...ifTruthy(androidAppPath, (val) => ({ "appium:app": val })),
        },
        ...whenObj(appiumServerUrl, {
          ios: {
            "appium:deviceName": process.env.SPANA_IOS_DEVICE ?? "iPhone 15",
            "appium:platformVersion": process.env.SPANA_IOS_VERSION ?? "17.0",
            ...ifTruthy(iosAppPath, (v) => ({ "appium:app": v })),
          },
        }),
      },
    },
  },
});
