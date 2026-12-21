import { defineConfig } from "../../packages/spana/dist/index.js";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const engine = process.env.BENCH_ANDROID_ENGINE || "apksim";
// BENCH_ANDROID_WARM=1: flows share the running app and the on-device agent stays warm across
// runs (WebdriverIO/Appium warm-session parity). Unset: every flow force-stops and relaunches.
const warm = process.env.BENCH_ANDROID_WARM === "1";

export default defineConfig({
  flowDir: "./flows/android",
  platforms: ["android"],
  apps: {
    android: {
      packageName: "dev.apksim.composeapp",
      appPath: resolve(__dir, "./app/apksim-testapp.apk"),
      engine,
      apksimHeadless: true,
      disableAnimations: true,
      syncInput: false,
      ...(warm ? { reuseRunningApp: true, warmAgent: true } : {}),
    },
  },
  // Keeps the UiAutomator2 server warm too (`warmAgent` covers only the lean agent).
  ...(warm ? { execution: { warmDaemons: { enabled: true } } } : {}),
  defaults: {
    waitTimeout: 10_000,
    retries: 0,
  },
  artifacts: {
    outputDir: "./.spana-out/android",
    screenshot: false,
  },
});
