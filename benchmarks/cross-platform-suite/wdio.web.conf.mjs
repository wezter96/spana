const baseUrl = process.env.BENCH_URL || "http://127.0.0.1:4510";
const workers = Number(process.env.BENCH_WORKERS || 4);
const chromiumBinary = process.env.BENCH_CHROMIUM || undefined;

export const config = {
  runner: "local",
  specs: ["./wdio/web/**/*.spec.mjs"],
  maxInstances: workers,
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
  capabilities: [
    {
      browserName: "chrome",
      maxInstances: workers,
      "goog:chromeOptions": {
        ...(chromiumBinary ? { binary: chromiumBinary } : {}),
        args: [
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--window-size=1280,720",
        ],
      },
    },
  ],
};
