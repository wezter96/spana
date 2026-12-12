import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { createPromiseApp } from "./app.js";
import { createPromiseExpect } from "./expect.js";
import { resetRetryScopeWarnings } from "./retry-scope.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { Element } from "../schemas/element.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";

const root: Element = {
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  children: [
    {
      id: "go",
      text: "Go",
      bounds: { x: 10, y: 10, width: 20, height: 20 },
      visible: true,
      children: [],
    },
  ],
};
const driver: RawDriverService = {
  dumpHierarchy: () => Effect.succeed(JSON.stringify(root)),
  tapAtCoordinate: () => Effect.void,
  doubleTapAtCoordinate: () => Effect.void,
  longPressAtCoordinate: () => Effect.void,
  swipe: () => Effect.void,
  inputText: () => Effect.void,
  pressKey: () => Effect.void,
  hideKeyboard: () => Effect.void,
  takeScreenshot: () => Effect.succeed(new Uint8Array()),
  getDeviceInfo: () =>
    Effect.succeed({
      platform: "android",
      deviceId: "x",
      name: "x",
      isEmulator: true,
      screenWidth: 100,
      screenHeight: 100,
      driverType: "uiautomator2",
    }),
  launchApp: () => Effect.void,
  stopApp: () => Effect.void,
  killApp: () => Effect.void,
  clearAppState: () => Effect.void,
  openLink: () => Effect.void,
  back: () => Effect.void,
  evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
};
const config: CoordinatorConfig = {
  parse: () => root,
  platform: "android",
  defaults: { timeout: 500, pollInterval: 10 },
};

afterEach(() => resetRetryScopeWarnings());

describe("tap inside toPass", () => {
  test("warns once that a retried tap can apply twice", async () => {
    const warn = spyOn(console, "warn");
    try {
      const app = createPromiseApp(driver, "app", config, undefined, { platform: "android" });
      const expect_ = createPromiseExpect(driver, config);
      let attempts = 0;
      await expect_(async () => {
        await app.tapXY(5, 5);
        if (++attempts < 3) throw new Error("not yet");
      }).toPass({ timeout: 2_000, intervals: [1] });
      const messages = warn.mock.calls.map((c) => String(c[0]));
      const ours = messages.filter((m) => m.includes("toPass"));
      expect(ours).toHaveLength(1);
      expect(ours[0]).toContain("app.tapXY()");
    } finally {
      warn.mockRestore();
    }
  });

  test("does not warn for a tap outside a retry block", async () => {
    const warn = spyOn(console, "warn");
    try {
      const app = createPromiseApp(driver, "app", config, undefined, { platform: "android" });
      await app.tapXY(5, 5);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("toPass"))).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });
});
