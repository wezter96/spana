import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PNG } from "pngjs";
import { runEffectPromise } from "../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import { DriverError, ElementNotFoundError, TextMismatchError } from "../errors.js";
import { createCoordinator } from "./coordinator.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

const deviceInfo: DeviceInfo = {
  platform: "web",
  deviceId: "playwright",
  name: "Chromium",
  isEmulator: false,
  screenWidth: 1280,
  screenHeight: 720,
  driverType: "playwright",
};

function createElement(overrides: Partial<Element> = {}): Element {
  return {
    bounds: { x: 10, y: 20, width: 30, height: 40 },
    children: [],
    visible: true,
    clickable: true,
    ...overrides,
  };
}

function createDriver(hierarchies: Element[], overrides: Partial<RawDriverService> = {}) {
  let dumpCount = 0;
  const taps: Array<{ x: number; y: number }> = [];
  const doubleTaps: Array<{ x: number; y: number }> = [];
  const longPresses: Array<{ x: number; y: number; duration: number }> = [];
  const swipes: Array<{
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    duration: number;
  }> = [];

  const baseDriver: RawDriverService = {
    dumpHierarchy: Effect.sync(() => {
      const index = Math.min(dumpCount, hierarchies.length - 1);
      dumpCount += 1;
      return JSON.stringify(hierarchies[index]);
    }),
    tapAtCoordinate: (x, y) => {
      taps.push({ x, y });
      return Effect.void;
    },
    doubleTapAtCoordinate: (x, y) => {
      doubleTaps.push({ x, y });
      return Effect.void;
    },
    longPressAtCoordinate: (x, y, duration) => {
      longPresses.push({ x, y, duration });
      return Effect.void;
    },
    swipe: (startX, startY, endX, endY, duration) => {
      swipes.push({ startX, startY, endX, endY, duration });
      return Effect.void;
    },
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1, 2, 3])),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "stub evaluate" })),
  };

  const driver = { ...baseDriver, ...overrides } as RawDriverService;

  return {
    driver,
    taps,
    doubleTaps,
    longPresses,
    swipes,
  };
}

const parse = (raw: string): Element => {
  const el: Element = JSON.parse(raw);
  return el;
};

function unwrapFailure<A, E>(result: Result.Result<A, E>): E {
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) {
    throw new Error("Expected Effect failure");
  }
  return result.failure;
}

describe("coordinator", () => {
  test("uses matched element centers for tap, double tap, and long press", async () => {
    const element = createElement({ text: "Ready" });
    const { driver, taps, doubleTaps, longPresses } = createDriver([
      createElement({ children: [element] }),
    ]);
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.tap({ text: "Ready" }));
    await runEffectPromise(coordinator.doubleTap({ text: "Ready" }));
    await runEffectPromise(coordinator.longPress({ text: "Ready" }));

    // doubleTap now uses two tapAtCoordinate calls instead of doubleTapAtCoordinate
    expect(taps).toEqual([
      { x: 25, y: 40 },
      { x: 25, y: 40 },
      { x: 25, y: 40 },
    ]);
    expect(doubleTaps).toEqual([]);
    expect(longPresses).toEqual([{ x: 25, y: 40, duration: 1000 }]);
  });

  test("doubleTapXY performs the double-tap gesture at exact coordinates and settles once", async () => {
    const events: string[] = [];
    const { driver } = createDriver([createElement()], {
      tapAtCoordinate: (x, y) => {
        events.push(`tap:${x},${y}`);
        return Effect.void;
      },
      doubleTapAtCoordinate: (x, y) => {
        events.push(`doubleTap:${x},${y}`);
        return Effect.void;
      },
      waitForNativeIdle: () => {
        events.push("idle");
        return Effect.void;
      },
    });
    const coordinator = createCoordinator(driver, { parse, waitForIdleTimeout: 10 });

    await runEffectPromise(coordinator.doubleTapXY(7, 9));

    expect(events).toEqual(["tap:7,9", "tap:7,9", "idle"]);
  });

  test("doubleTapXY uses doubleTapAtCoordinate when a DOM channel is attached", async () => {
    const events: string[] = [];
    const { driver } = createDriver([createElement()], {
      domChannel: uncheckedCast<never>({ isConnected: () => true }),
      tapAtCoordinate: (x, y) => {
        events.push(`tap:${x},${y}`);
        return Effect.void;
      },
      doubleTapAtCoordinate: (x, y) => {
        events.push(`doubleTap:${x},${y}`);
        return Effect.void;
      },
    });
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.doubleTapXY(11, 13));

    expect(events).toEqual(["doubleTap:11,13"]);
  });

  test("prefers clickable container coordinates for nested label targets", async () => {
    const label = createElement({
      text: "Nested CTA",
      clickable: false,
      bounds: { x: 40, y: 50, width: 30, height: 10 },
    });
    const card = createElement({
      id: "nested-card",
      clickable: true,
      bounds: { x: 20, y: 30, width: 120, height: 80 },
      children: [label],
    });
    const { driver, taps } = createDriver([createElement({ children: [card] })]);
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.tap({ text: "Nested CTA" }));

    expect(taps).toEqual([{ x: 80, y: 70 }]);
  });

  test("calculates swipe and scroll coordinates from screen dimensions", async () => {
    const { driver, swipes } = createDriver([createElement()]);
    const coordinator = createCoordinator(driver, {
      parse,
      screenWidth: 100,
      screenHeight: 200,
    });

    await runEffectPromise(coordinator.swipe("left", { duration: 700 }));
    await runEffectPromise(coordinator.scroll("up"));

    expect(swipes).toEqual([
      { startX: 70, startY: 100, endX: 30, endY: 100, duration: 700 },
      { startX: 50, startY: 130, endX: 50, endY: 70, duration: 500 },
    ]);
  });

  test("scrollUntilVisible looks farther down the content by default", async () => {
    const { driver, swipes } = createDriver([
      createElement({ children: [createElement({ text: "Top" })] }),
      createElement({ children: [createElement({ id: "target-card" })] }),
    ]);
    const coordinator = createCoordinator(driver, {
      parse,
      screenWidth: 100,
      screenHeight: 200,
    });

    await runEffectPromise(coordinator.scrollUntilVisible({ testID: "target-card" }));

    expect(swipes).toEqual([{ startX: 50, startY: 130, endX: 50, endY: 70, duration: 500 }]);
  });

  test("scrollUntilVisible fails after maxScrolls when the target stays off-screen", async () => {
    const { driver, swipes } = createDriver([createElement(), createElement(), createElement()]);
    const coordinator = createCoordinator(driver, {
      parse,
      screenWidth: 100,
      screenHeight: 200,
    });

    const result = await runEffectPromise(
      Effect.result(coordinator.scrollUntilVisible({ testID: "missing-card" }, { maxScrolls: 2 })),
    );

    const failure = unwrapFailure(result);
    expect(failure).toBeInstanceOf(ElementNotFoundError);
    expect(failure.message).toContain("after 2 scroll(s) toward down");
    expect(swipes).toHaveLength(2);
  });

  test("dismissKeyboard falls back to back on Android when a visible keyboard resists hideKeyboard", async () => {
    const backCalls: number[] = [];
    let keyboardShown = true;
    const { driver } = createDriver([createElement()], {
      getDeviceInfo: Effect.succeed({
        ...deviceInfo,
        platform: "android",
        driverType: "uiautomator2",
      }),
      hideKeyboard: Effect.fail(new DriverError({ message: "IME ignored ESC" })),
      isKeyboardShown: Effect.sync(() => keyboardShown),
      back: Effect.sync(() => {
        keyboardShown = false;
        backCalls.push(1);
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.dismissKeyboard());

    expect(backCalls).toEqual([1]);
  });

  test("dismissKeyboard does not use the legacy back fallback without a visibility probe", async () => {
    const backCalls: number[] = [];
    const { driver } = createDriver([createElement()], {
      getDeviceInfo: Effect.succeed({
        ...deviceInfo,
        platform: "android",
        driverType: "uiautomator2",
      }),
      hideKeyboard: Effect.fail(new DriverError({ message: "no on-screen keyboard visible" })),
      back: Effect.sync(() => {
        backCalls.push(1);
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    const result = await runEffectPromise(Effect.result(coordinator.dismissKeyboard()));

    expect(unwrapFailure(result).message).toContain("Back was not pressed");
    expect(backCalls).toEqual([]);
  });

  test("dismissKeyboard takes no action when Android reports no keyboard", async () => {
    let hideCalls = 0;
    const backCalls: number[] = [];
    const { driver } = createDriver([createElement()], {
      getDeviceInfo: Effect.succeed({
        ...deviceInfo,
        platform: "android",
        driverType: "uiautomator2",
      }),
      hideKeyboard: Effect.sync(() => {
        hideCalls += 1;
      }),
      isKeyboardShown: Effect.succeed(false),
      back: Effect.sync(() => {
        backCalls.push(1);
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.dismissKeyboard());

    expect(hideCalls).toBe(0);
    expect(backCalls).toEqual([]);
  });

  test("dismissKeyboard presses back only while a keyboard is shown and verifies it is gone", async () => {
    let hideCalls = 0;
    const backCalls: number[] = [];
    const keyboardStates = [true, true, false];
    let keyboardReads = 0;
    const { driver } = createDriver([createElement()], {
      getDeviceInfo: Effect.succeed({
        ...deviceInfo,
        platform: "android",
        driverType: "uiautomator2",
      }),
      hideKeyboard: Effect.gen(function* () {
        hideCalls += 1;
        return yield* new DriverError({ message: "native dismiss failed" });
      }),
      isKeyboardShown: Effect.sync(() => {
        const shown = keyboardStates[Math.min(keyboardReads, keyboardStates.length - 1)] ?? false;
        keyboardReads += 1;
        return shown;
      }),
      back: Effect.sync(() => {
        backCalls.push(1);
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.dismissKeyboard());

    expect(hideCalls).toBe(1);
    expect(backCalls).toEqual([1]);
    expect(keyboardReads).toBe(3);
  });

  test("dismissKeyboard waits for async hideKeyboard dismissal before falling back to back", async () => {
    let hideCalls = 0;
    const backCalls: number[] = [];
    const keyboardStates = [true, true, false];
    let keyboardReads = 0;
    const { driver } = createDriver([createElement()], {
      getDeviceInfo: Effect.succeed({
        ...deviceInfo,
        platform: "android",
        driverType: "uiautomator2",
      }),
      hideKeyboard: Effect.sync(() => {
        hideCalls += 1;
      }),
      isKeyboardShown: Effect.sync(() => {
        const shown = keyboardStates[Math.min(keyboardReads, keyboardStates.length - 1)] ?? false;
        keyboardReads += 1;
        return shown;
      }),
      back: Effect.sync(() => {
        backCalls.push(1);
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.dismissKeyboard());

    expect(hideCalls).toBe(1);
    expect(backCalls).toEqual([]);
    expect(keyboardReads).toBe(3);
  });

  test("dismissKeyboard falls back to back when hideKeyboard leaves the keyboard visible", async () => {
    let hideCalls = 0;
    const backCalls: number[] = [];
    let keyboardShown = true;
    const { driver } = createDriver([createElement()], {
      getDeviceInfo: Effect.succeed({
        ...deviceInfo,
        platform: "android",
        driverType: "uiautomator2",
      }),
      hideKeyboard: Effect.sync(() => {
        hideCalls += 1;
      }),
      isKeyboardShown: Effect.sync(() => keyboardShown),
      back: Effect.sync(() => {
        backCalls.push(1);
        keyboardShown = false;
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.dismissKeyboard());

    expect(hideCalls).toBe(1);
    expect(backCalls).toEqual([1]);
  });

  test("hideKeyboard verifies dismissal and includes probe error details", async () => {
    let probeCalls = 0;
    const { driver } = createDriver([createElement()], {
      isKeyboardShown: Effect.suspend(() => {
        probeCalls += 1;
        return probeCalls === 1
          ? Effect.succeed(true)
          : Effect.fail(new DriverError({ message: "adb timed out" }));
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    const result = await runEffectPromise(Effect.result(coordinator.hideKeyboard()));

    expect(unwrapFailure(result).message).toContain(
      "hideKeyboard() succeeded but keyboard dismissal could not be verified: adb timed out",
    );
    expect(probeCalls).toBe(2);
  });

  test("dismissKeyboard fails when a visible keyboard remains after the fallback", async () => {
    const { driver } = createDriver([createElement()], {
      getDeviceInfo: Effect.succeed({
        ...deviceInfo,
        platform: "android",
        driverType: "uiautomator2",
      }),
      hideKeyboard: Effect.fail(new DriverError({ message: "native dismiss failed" })),
      isKeyboardShown: Effect.succeed(true),
    });
    const coordinator = createCoordinator(driver, { parse });

    const result = await runEffectPromise(Effect.result(coordinator.dismissKeyboard()));

    expect(unwrapFailure(result).message).toContain(
      "back() reported success but the keyboard is still visible",
    );
  });

  test("explicit back strategy does not press back when keyboard visibility cannot be verified", async () => {
    const backCalls: number[] = [];
    const { driver } = createDriver([createElement()], {
      isKeyboardShown: Effect.fail(new DriverError({ message: "dumpsys unavailable" })),
      back: Effect.sync(() => {
        backCalls.push(1);
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    const result = await runEffectPromise(
      Effect.result(coordinator.dismissKeyboard({ strategy: "back" })),
    );

    expect(unwrapFailure(result).message).toContain("Back was not pressed");
    expect(backCalls).toEqual([]);
  });

  test("explicit back strategy does not press back when no keyboard is shown", async () => {
    const backCalls: number[] = [];
    const { driver } = createDriver([createElement()], {
      isKeyboardShown: Effect.succeed(false),
      back: Effect.sync(() => {
        backCalls.push(1);
      }),
    });
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.dismissKeyboard({ strategy: "back" }));

    expect(backCalls).toEqual([]);
  });

  test("backUntilVisible navigates back until the target appears", async () => {
    const backCalls: number[] = [];
    const { driver } = createDriver(
      [
        createElement({ children: [createElement({ text: "Modal title" })] }),
        createElement({ children: [createElement({ id: "home-title" })] }),
      ],
      {
        back: Effect.sync(() => {
          backCalls.push(1);
        }),
      },
    );
    const coordinator = createCoordinator(driver, { parse });

    await runEffectPromise(coordinator.backUntilVisible({ testID: "home-title" }));

    expect(backCalls).toEqual([1]);
  });

  test("backUntilVisible surfaces driver failures immediately", async () => {
    const { driver } = createDriver([createElement()], {
      back: Effect.fail(new DriverError({ message: "back() is not supported on iOS" })),
    });
    const coordinator = createCoordinator(driver, { parse });

    const result = await runEffectPromise(
      Effect.result(coordinator.backUntilVisible({ testID: "home-title" })),
    );

    const failure = unwrapFailure(result);
    expect(failure.message).toContain("backUntilVisible() failed on back attempt 1");
    expect(failure.message).toContain("back() is not supported on iOS");
  });

  test("getText returns element text content", async () => {
    const { driver } = createDriver([
      createElement({ children: [createElement({ text: "Hello" })] }),
    ]);
    const coordinator = createCoordinator(driver, { parse });
    const text = await runEffectPromise(coordinator.getText({ text: "Hello" }));
    expect(text).toBe("Hello");
  });

  test("negated regex assertions do not carry lastIndex across polls", async () => {
    const { driver } = createDriver([
      createElement({ children: [createElement({ text: "ready" })] }),
    ]);
    const coordinator = createCoordinator(driver, { parse });

    expect(
      await rejectionOf(
        runEffectPromise(
          coordinator.assertText(
            { text: "ready" },
            /^ready$/g,
            {
              timeout: 20,
              pollInterval: 1,
            },
            true,
          ),
        ),
      ),
    ).toContain("Expected text NOT to match");
  });

  test("returns TextMismatchError when assertText sees a different value", async () => {
    const { driver } = createDriver([
      createElement({
        children: [createElement({ text: "Actual" })],
      }),
    ]);
    const coordinator = createCoordinator(driver, { parse });

    const result = await runEffectPromise(
      Effect.result(
        coordinator.assertText({ text: "Actual" }, "Expected", { timeout: 50, pollInterval: 10 }),
      ),
    );

    const failure = unwrapFailure(result);
    expect(failure).toBeInstanceOf(TextMismatchError);
    expect(failure).toMatchObject({
      expected: "Expected",
      actual: "Actual",
      selector: { text: "Actual" },
    });
  });
});

/** Create a driver that counts dumpHierarchy calls */
function createCountingDriver(hierarchies: Element[]) {
  let dumpCount = 0;
  const inner = createDriver(hierarchies);
  const originalDump = inner.driver.dumpHierarchy;

  const countingDriver: RawDriverService = {
    ...inner.driver,
    dumpHierarchy: Effect.suspend(() => {
      dumpCount++;
      return originalDump;
    }),
  };

  return {
    driver: countingDriver,
    getDumpCount: () => dumpCount,
    taps: inner.taps,
    doubleTaps: inner.doubleTaps,
    longPresses: inner.longPresses,
    swipes: inner.swipes,
  };
}

describe("coordinator hierarchy cache", () => {
  test("tap followed by assertVisible dumps fresh after tap invalidation", async () => {
    const element = createElement({ text: "Button" });
    const root = createElement({ children: [element] });
    const { driver, getDumpCount } = createCountingDriver([root]);

    const coordinator = createCoordinator(driver, {
      parse,
      hierarchyCacheTtl: 10_000,
    });

    await runEffectPromise(coordinator.tap({ text: "Button" }));
    const dumpAfterTap = getDumpCount();

    // tap invalidates cache, so assertVisible must dump fresh
    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBe(dumpAfterTap + 1);
  });

  test("consecutive assertVisible calls reuse cache for first poll", async () => {
    const element = createElement({ text: "Button" });
    const root = createElement({ children: [element] });
    const { driver, getDumpCount } = createCountingDriver([root]);

    const coordinator = createCoordinator(driver, {
      parse,
      hierarchyCacheTtl: 10_000,
    });

    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBe(1);

    // Reuses cache — element found on first poll
    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBe(1);

    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBe(1);
  });

  test("cache disabled (ttl=0) dumps every time", async () => {
    const element = createElement({ text: "Button" });
    const root = createElement({ children: [element] });
    const { driver, getDumpCount } = createCountingDriver([root]);

    const coordinator = createCoordinator(driver, {
      parse,
      hierarchyCacheTtl: 0,
    });

    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));

    expect(getDumpCount()).toBe(2);
  });

  test("scroll invalidates cache", async () => {
    const element = createElement({ text: "Button" });
    const root = createElement({ children: [element] });
    const { driver, getDumpCount } = createCountingDriver([root]);

    const coordinator = createCoordinator(driver, {
      parse,
      hierarchyCacheTtl: 10_000,
      screenWidth: 100,
      screenHeight: 200,
    });

    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBe(1);

    await runEffectPromise(coordinator.scroll("down"));

    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBeGreaterThan(1);
  });

  test("inputText invalidates cache", async () => {
    const element = createElement({ text: "Button" });
    const root = createElement({ children: [element] });
    const { driver, getDumpCount } = createCountingDriver([root]);

    const coordinator = createCoordinator(driver, {
      parse,
      hierarchyCacheTtl: 10_000,
    });

    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBe(1);

    await runEffectPromise(coordinator.inputText("hello"));

    await runEffectPromise(coordinator.assertVisible({ text: "Button" }));
    expect(getDumpCount()).toBeGreaterThan(1);
  });
});

test("lossless iOS capture reads metrics only for bounds and clips masks at the crop edge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spana-pixels-"));
  try {
    let reads = 0;
    const frame = new PNG({ width: 200, height: 200 });
    frame.data.fill(255);
    const { driver } = createDriver(
      [createElement({ children: [createElement({ text: "Ready" })] })],
      {
        takeScreenshot: Effect.fail(new DriverError({ message: "Unexpected diagnostic capture" })),
        takeVisualScreenshot: Effect.succeed(PNG.sync.write(frame)),
        getDeviceInfo: Effect.sync(() => {
          reads++;
          return { ...deviceInfo, screenWidth: 100, screenHeight: 100 };
        }),
      },
    );
    const coordinator = createCoordinator(driver, { parse, platform: "ios" });
    const options = { updateBaselines: true, baselinesDir: dir };
    await runEffectPromise(
      coordinator.assertScreenshot(undefined, "full", "", "sample", "ios", options),
    );
    expect(reads).toBe(0);
    await runEffectPromise(
      coordinator.assertScreenshot({ text: "Ready" }, "shot", "", "sample", "ios", {
        ...options,
        mask: [{ x: 15, y: 40, width: 8, height: 8 }],
        maskColor: "#000000",
      }),
    );
    expect(reads).toBe(1);
    const shot = PNG.sync.read(readFileSync(join(dir, "sample-ios", "shot.png")));
    expect([shot.width, shot.height]).toEqual([60, 80]);
    expect(shot.data[2 * 4]).toBe(0);
    expect(shot.data[3 * 4]).toBe(255);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
