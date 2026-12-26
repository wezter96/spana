import { defineConfig } from "@playwright/test";

// Everything optional is off (trace, video, screenshots, retries) so Playwright runs at its fastest.
export default defineConfig({
  testDir: ".",
  testMatch: "matrix.spec.mjs",
  fullyParallel: true,
  workers: Number(process.env.BENCH_WORKERS || 16),
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  outputDir: process.env.BENCH_OUT,
  reporter: [["json", { outputFile: `${process.env.BENCH_OUT}/results.json` }]],
  use: {
    baseURL: process.env.BENCH_URL,
    headless: true,
    actionTimeout: 5_000,
    viewport: { width: 1280, height: 720 },
    trace: "off",
    video: "off",
    screenshot: "off",
  },
});
