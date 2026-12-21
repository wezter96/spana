import { defineConfig } from "../../packages/spana/dist/index.js";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const __dir = dirname(fileURLToPath(import.meta.url));
const electronBin = require("electron");
const baseUrl = process.env.BENCH_URL || "http://127.0.0.1:4510";

export default defineConfig({
  flowDir: "./flows/electron",
  platforms: ["electron"],
  apps: {
    electron: {
      engine: "cdp",
      executablePath: electronBin,
      entry: resolve(__dir, "./app/electron-main.mjs"),
      url: baseUrl,
      env: { BENCH_URL: baseUrl },
    },
  },
  defaults: {
    waitTimeout: 10_000,
    retries: 0,
  },
  artifacts: {
    outputDir: "./.spana-out/electron",
    screenshot: false,
  },
});
