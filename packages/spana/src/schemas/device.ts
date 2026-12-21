import { Schema } from "effect";

export const DeviceInfo = Schema.Struct({
  platform: Schema.Literals(["android", "ios", "harmonyos", "web", "electron", "electrobun"]),
  deviceId: Schema.String,
  name: Schema.String,
  isEmulator: Schema.Boolean,
  screenWidth: Schema.Finite,
  screenHeight: Schema.Finite,
  driverType: Schema.Literals([
    "playwright",
    "cdp",
    "uiautomator2",
    "android-agent",
    "apksim",
    "wda",
    "agent-sim",
    "harmonyos",
    "appium",
    "electron",
    "electrobun",
    "wasm",
  ]),
});
export type DeviceInfo = typeof DeviceInfo.Type;
