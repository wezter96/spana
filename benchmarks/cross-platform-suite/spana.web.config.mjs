import { defineConfig } from "../../packages/spana/dist/index.js";

const baseUrl = process.env.BENCH_URL || "http://127.0.0.1:4510";
const isolation = process.env.BENCH_ISOLATION || "fresh";
const executablePath = process.env.BENCH_CHROMIUM || undefined;
const tapMode = process.env.BENCH_TAP_MODE === "dom" ? "dom" : "native";
const autoLaunch = process.env.BENCH_AUTO_LAUNCH === "1";

export default defineConfig({
  flowDir: "./flows/web",
  platforms: ["web"],
  apps: {
    web: {
      url: baseUrl,
    },
  },
  defaults: {
    waitTimeout: 10_000,
    retries: 0,
    tapMode,
    disableAnimations: false,
  },
  execution: {
    web: {
      engine: "cdp",
      headless: true,
      executablePath,
      warmBrowser: false,
      autoLaunch,
      freshContextPerFlow: true,
      contextIsolation: isolation,
      hydratedResetScript: "typeof window.__spanaReset === 'function' && window.__spanaReset()",
      viewport: { width: 1280, height: 720 },
    },
  },
  artifacts: {
    outputDir: "./.spana-out/web",
    screenshot: false,
  },
});
