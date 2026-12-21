import { defineConfig } from "../../packages/spana/dist/index.js";

const engine = process.env.BENCH_IOS_ENGINE || "auto";
const agentSimDevice = process.env.AGENT_SIM_DEVICE || "p";
const slim = process.env.BENCH_IOS_SLIM === "1";

export default defineConfig({
  flowDir: "./flows/ios",
  platforms: ["ios"],
  apps: {
    ios: {
      bundleId: "com.apple.Preferences",
      engine,
      agentSimDevice,
      slim,
      reduceMotion: true,
      inputEngine: "auto",
    },
  },
  defaults: {
    waitTimeout: 12_000,
    retries: 0,
  },
  artifacts: {
    outputDir: "./.spana-out/ios",
    screenshot: false,
  },
});
