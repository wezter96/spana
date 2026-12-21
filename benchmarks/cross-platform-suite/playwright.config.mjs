import { defineConfig } from "@playwright/test";

const baseUrl = process.env.BENCH_URL || "http://127.0.0.1:4510";
const workers = Number(process.env.BENCH_WORKERS || 4);
const executablePath = process.env.BENCH_CHROMIUM || undefined;

export default defineConfig({
  testDir: "./playwright/web",
  testMatch: "**/*.spec.mjs",
  fullyParallel: true,
  workers,
  retries: 0,
  timeout: 15_000,
  expect: { timeout: 10_000 },
  reporter: [["json", { outputFile: "./.pw-out/results.json" }]],
  use: {
    baseURL: baseUrl,
    headless: true,
    launchOptions: executablePath ? { executablePath } : {},
    viewport: { width: 1280, height: 720 },
  },
});
