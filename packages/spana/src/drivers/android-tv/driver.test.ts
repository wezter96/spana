import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createAndroidTvDriver } from "./driver.js";

const FOCUSED_TREE =
  '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][100,100]" focused="true"/></hierarchy>';

async function adbBackedDriver() {
  const calls: string[][] = [];
  const driver = await Effect.runPromise(
    createAndroidTvDriver({
      serial: "emulator-5554",
      packageName: "com.example.tv",
      adbPath: () => "adb",
      adbCommand: (_file, args) => {
        calls.push(args);
        return args.includes("uiautomator") ? FOCUSED_TREE : "";
      },
    }),
  );
  return { driver, calls };
}

describe("Android TV driver gesture validation", () => {
  test("rejects non-finite gesture input before moving focus", async () => {
    const { driver, calls } = await adbBackedDriver();

    expect(await rejectionOf(Effect.runPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
      "finite",
    );
    expect(
      await rejectionOf(Effect.runPromise(driver.doubleTapAtCoordinate(10, Infinity))),
    ).toContain("finite");
    expect(
      await rejectionOf(Effect.runPromise(driver.longPressAtCoordinate(10, 20, Number.NaN))),
    ).toContain("finite");
    expect(await rejectionOf(Effect.runPromise(driver.swipe(10, 20, Infinity, 40, 100)))).toContain(
      "finite",
    );
    expect(calls).toEqual([]);
  });
});
