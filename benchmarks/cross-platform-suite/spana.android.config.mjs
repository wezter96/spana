import { defineConfig } from "../../packages/spana/dist/index.js";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const engine = process.env.BENCH_ANDROID_ENGINE || "apksim";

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
    },
  },
  defaults: {
    waitTimeout: 10_000,
    retries: 0,
  },
  artifacts: {
    outputDir: "./.spana-out/android",
    screenshot: false,
  },
});
