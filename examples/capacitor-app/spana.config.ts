import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "../../packages/spana/dist/index.js";

const defaultAndroidDebugApk = fileURLToPath(
  new URL("./android/app/build/outputs/apk/debug/app-debug.apk", import.meta.url),
);
const defaultIosSimApp = fileURLToPath(
  new URL("./ios/build/Build/Products/Debug-iphonesimulator/App.app", import.meta.url),
);

const androidAppPath =
  process.env["SPANA_CAPACITOR_ANDROID_APK"] ??
  (existsSync(defaultAndroidDebugApk) ? defaultAndroidDebugApk : undefined);
const iosAppPath =
  process.env["SPANA_CAPACITOR_IOS_APP"] ??
  (existsSync(defaultIosSimApp) ? defaultIosSimApp : undefined);

const androidEngine =
  (process.env["SPANA_ANDROID_ENGINE"] as "auto" | "adb" | "redroid" | "emulator" | undefined) ??
  "auto";
const iosEngine =
  (process.env["SPANA_IOS_ENGINE"] as "auto" | "wda" | "x86sim" | "agent-sim" | undefined) ??
  "auto";

export default defineConfig({
  apps: {
    web: { url: "http://127.0.0.1:4173" },
    android: {
      packageName: "com.spana.capacitor.e2e",
      ...(androidAppPath ? { appPath: androidAppPath } : {}),
    },
    ios: {
      bundleId: "com.spana.capacitor.e2e",
      ...(iosAppPath ? { appPath: iosAppPath } : {}),
    },
  },
  webServer: {
    command:
      'bun -e \'Bun.serve({ hostname: "127.0.0.1", port: 4173, fetch: () => new Response(Bun.file("./www/index.html"), { headers: { "content-type": "text/html; charset=utf-8" } }) })\'',
    url: "http://127.0.0.1:4173",
    reuseExistingServer: true,
    timeout: 10_000,
  },
  platforms: ["web", "android", "ios"],
  flowDir: "./flows",
  reporters: ["console", "junit"],
  defaults: {
    waitTimeout: 15_000,
    pollInterval: 200,
    retries: 1,
  },
  artifacts: {
    outputDir: "./spana-capacitor-output",
    captureOnFailure: true,
    screenshot: true,
    uiHierarchy: true,
  },
  execution: {
    web: {
      engine: "cdp",
      headless: true,
    },
    android: {
      engine: androidEngine,
      disableAnimations: true,
      redroid: {
        image: "redroid/redroid:14.0.0-latest",
        gpuMode: "guest",
      },
    },
    ios: {
      engine: iosEngine,
      linuxSimulator: {
        deviceName: process.env["SPANA_LINUX_IOS_DEVICE"] || undefined,
        usePool: !process.env["SPANA_LINUX_IOS_DEVICE"],
        autoBoot: process.env["SPANA_LINUX_IOS_AUTOBOOT"] !== "0",
        poolName: process.env["X86SIM_POOL"] || undefined,
        fidelity: "fast",
        dataDir: process.env["X86SIM_DATA"] || undefined,
      },
    },
  },
});
