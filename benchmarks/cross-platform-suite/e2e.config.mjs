import { web } from "@e2e-dev/web";

const workers = Number(process.env.BENCH_WORKERS || 4);

// Mirrors playwright.config.mjs: 1280x720 Chromium, 15 s test / 10 s assertion budget, no retries.
// web() takes no executablePath: e2e runs the Chromium pinned by its own playwright-core.
/** @type {import('e2e').E2EConfig} */
export default {
  tests: "e2e/web/**/*.e2e.ts",
  workers,
  fullyParallel: true,
  retries: 0,
  timeout: 15_000,
  assertionTimeout: 10_000,
  trace: "off",
  video: "off",
  reporters: ["list"],
  output: ".e2e-out",
  cache: "off",
  targets: [
    {
      name: "web",
      engine: web({ viewport: { width: 1280, height: 720 } }),
      app: { url: process.env.BENCH_URL || "http://127.0.0.1:4510" },
    },
  ],
};
