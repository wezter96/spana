import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createWindowsDriver } from "./driver.js";

async function runnerBackedDriver() {
  const commands: string[] = [];
  const driver = await Effect.runPromise(
    createWindowsDriver({
      runner: async (_file, args) => {
        commands.push(args.join("\n"));
        return "";
      },
    }),
  );
  return { driver, commands };
}

describe("Windows driver gesture validation", () => {
  test("rejects non-finite gesture input before invoking powershell", async () => {
    const { driver, commands } = await runnerBackedDriver();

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
    expect(await rejectionOf(Effect.runPromise(driver.swipe(10, 20, 30, 40, Infinity)))).toContain(
      "finite",
    );
    expect(commands).toEqual([]);
  });
});
