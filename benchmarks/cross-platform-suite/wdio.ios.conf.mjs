const appiumPort = Number(process.env.BENCH_APPIUM_PORT || 4725);
const udid = process.env.BENCH_IOS_UDID || undefined;
const deviceName = process.env.BENCH_IOS_DEVICE || "iPhone 17";

export const config = {
  runner: "local",
  hostname: "127.0.0.1",
  port: appiumPort,
  path: "/",
  specs: ["./wdio/ios/**/*.spec.mjs"],
  maxInstances: 1,
  logLevel: "error",
  waitforTimeout: 12_000,
  connectionRetryTimeout: 120_000,
  connectionRetryCount: 1,
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: {
    ui: "bdd",
    timeout: 60_000,
  },
  capabilities: [
    {
      platformName: "iOS",
      "appium:automationName": "XCUITest",
      "appium:deviceName": deviceName,
      ...(udid ? { "appium:udid": udid } : {}),
      "appium:bundleId": "com.apple.Preferences",
      "appium:noReset": true,
      "appium:newCommandTimeout": 120,
    },
  ],
};
