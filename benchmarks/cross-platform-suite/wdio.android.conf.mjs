import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dir = dirname(fileURLToPath(import.meta.url));
const appiumPort = Number(process.env.BENCH_APPIUM_PORT || 4723);
const udid = process.env.BENCH_ANDROID_UDID || "emulator-5554";
const skipInstall = process.env.BENCH_ANDROID_SKIP_INSTALL === "1";

export const config = {
  runner: "local",
  hostname: "127.0.0.1",
  port: appiumPort,
  path: "/",
  specs: ["./wdio/android/**/*.spec.mjs"],
  maxInstances: 1,
  logLevel: "error",
  waitforTimeout: 10_000,
  connectionRetryTimeout: 60_000,
  connectionRetryCount: 1,
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: {
    ui: "bdd",
    timeout: 60_000,
  },
  capabilities: [
    {
      platformName: "Android",
      "appium:automationName": "UiAutomator2",
      "appium:udid": udid,
      "appium:appPackage": "dev.apksim.composeapp",
      "appium:appActivity": ".MainActivity",
      ...(skipInstall ? {} : { "appium:app": resolve(__dir, "./app/apksim-testapp.apk") }),
      "appium:noReset": true,
      "appium:disableWindowAnimation": true,
      "appium:newCommandTimeout": 120,
    },
  ],
};
