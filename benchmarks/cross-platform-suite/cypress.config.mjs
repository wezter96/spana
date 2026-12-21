import { defineConfig } from "cypress";

const baseUrl = process.env.BENCH_URL || "http://127.0.0.1:4510";

// Mirrors playwright.config.mjs: 1280x720, 10 s assertion wait, no retries, no video/screenshots.
// Cypress OSS runs specs serially in one browser; it has no worker flag (parallelism is Cypress Cloud only).
export default defineConfig({
  // 07.2 reads a cross-origin iframe's DOM; Cypress can only do that with web security off.
  // Set BENCH_CY_WEB_SECURITY=1 to measure the default (secure) behaviour.
  chromeWebSecurity: process.env.BENCH_CY_WEB_SECURITY === "1",
  retries: 0,
  video: false,
  screenshotOnRunFailure: false,
  defaultCommandTimeout: 10_000,
  viewportWidth: 1280,
  viewportHeight: 720,
  e2e: {
    baseUrl,
    specPattern: "cypress/e2e/**/*.cy.mjs",
    supportFile: false,
  },
});
