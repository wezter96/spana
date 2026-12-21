import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const baseUrl = process.env.BENCH_URL || "http://127.0.0.1:4510";

export const config = {
  runner: "local",
  specs: ["./wdio/electron/**/*.spec.mjs"],
  maxInstances: 1,
  baseUrl,
  logLevel: "error",
  waitforTimeout: 10_000,
  connectionRetryTimeout: 30_000,
  connectionRetryCount: 1,
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: {
    ui: "bdd",
    timeout: 30_000,
  },
  services: ["electron"],
  capabilities: [
    {
      browserName: "electron",
      "wdio:electronServiceOptions": {
        appEntryPoint: resolve(__dir, "./app/electron-main.mjs"),
      },
    },
  ],
};
