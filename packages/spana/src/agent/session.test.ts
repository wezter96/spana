import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { Session } from "./session.js";

const deviceInfo: DeviceInfo = {
  platform: "web",
  deviceId: "stub",
  name: "Stub",
  isEmulator: false,
  screenWidth: 1280,
  screenHeight: 720,
  driverType: "playwright",
};

function createFlakyDeviceInfoDriver() {
  let attempts = 0;
  const taps: Array<{ x: number; y: number }> = [];
  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(
      JSON.stringify({ bounds: { x: 0, y: 0, width: 1280, height: 720 }, children: [] }),
    ),
    tapAtCoordinate: (x, y) => {
      taps.push({ x, y });
      return Effect.void;
    },
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.suspend(() => {
      attempts += 1;
      return attempts === 1
        ? Effect.fail(new DriverError({ message: "device info unavailable" }))
        : Effect.succeed(deviceInfo);
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "stub evaluate" })),
  };
  return { driver, taps, getAttempts: () => attempts };
}

const parse = (): Element => ({
  bounds: { x: 0, y: 0, width: 1280, height: 720 },
  children: [],
});

describe("Session", () => {
  test("retries coordinator creation after a transient device-info failure", async () => {
    const { driver, taps, getAttempts } = createFlakyDeviceInfoDriver();
    const session = new Session(driver, "web", parse);

    expect(await rejectionOf(session.tapXY(10, 20))).toContain("device info unavailable");
    await session.tapXY(10, 20);

    expect(taps).toEqual([{ x: 10, y: 20 }]);
    expect(getAttempts()).toBe(2);
  });

  test("retries flow app creation after a transient device-info failure", async () => {
    const { driver, getAttempts } = createFlakyDeviceInfoDriver();
    const session = new Session(driver, "web", parse);

    expect(await rejectionOf(session.flowApp())).toContain("device info unavailable");
    expect(typeof (await session.flowApp()).tap).toBe("function");
    expect(getAttempts()).toBe(2);
  });
});
