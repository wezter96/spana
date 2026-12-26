import { Effect } from "effect";
import { createPromiseApp, type PromiseApp } from "../../src/api/app.js";
import { DriverError } from "../../src/errors.js";
import type { RawDriverService } from "../../src/drivers/raw-driver.js";

export function makeStubApp(calls: string[]): PromiseApp {
  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "stub",
      name: "stub",
      isEmulator: true,
      screenWidth: 1280,
      screenHeight: 720,
      driverType: "playwright",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "evaluate not implemented in stub" })),
  };
  const base = createPromiseApp(driver, "stub", {
    parse: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 720 } }),
    platform: "web",
  });
  return {
    ...base,
    tap: async (sel) => {
      calls.push(`tap:${JSON.stringify(sel)}`);
    },
    inputText: async (text: string) => {
      calls.push(`input:${text}`);
    },
    url: async () => "http://localhost:3000/login",
  };
}
