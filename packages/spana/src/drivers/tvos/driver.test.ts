import { describe, expect, test } from "bun:test";
import { runEffectPromise } from "../../effect/runtime.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createTvOSDriver, type TvOSDriverOptions } from "./driver.js";

interface CommandCall {
  file: string;
  args: string[];
}

function createHarness(
  options: Partial<TvOSDriverOptions> = {},
  shouldFail: (args: string[]) => boolean = () => false,
) {
  const calls: CommandCall[] = [];
  const runner = async (file: string, args: string[]) => {
    calls.push({ file, args: [...args] });
    if (shouldFail(args)) throw new Error(`${args[1] ?? "command"} failed`);
    return "";
  };
  return {
    calls,
    createDriver: () =>
      runEffectPromise(
        createTvOSDriver({
          bundleId: "com.example.tv",
          udid: "tv-sim",
          engine: "simctl",
          ...options,
          runner,
        }),
      ),
  };
}

describe("createTvOSDriver lifecycle", () => {
  test("opens deep links through simctl openurl instead of passing app arguments", async () => {
    const harness = createHarness({ appPath: "/apps/Example.app" });
    const driver = await harness.createDriver();

    await runEffectPromise(driver.launchApp("", { deepLink: "example://checkout/1" }));

    expect(harness.calls).toEqual([
      { file: "xcrun", args: ["simctl", "boot", "tv-sim"] },
      { file: "xcrun", args: ["simctl", "install", "tv-sim", "/apps/Example.app"] },
      { file: "xcrun", args: ["simctl", "openurl", "tv-sim", "example://checkout/1"] },
    ]);
  });

  test("clearState reinstalls the app bundle before launch", async () => {
    const harness = createHarness({ appPath: "/apps/Example.app" });
    const driver = await harness.createDriver();

    await runEffectPromise(driver.launchApp("", { clearState: true }));

    expect(harness.calls).toEqual([
      { file: "xcrun", args: ["simctl", "boot", "tv-sim"] },
      { file: "xcrun", args: ["simctl", "terminate", "tv-sim", "com.example.tv"] },
      { file: "xcrun", args: ["simctl", "install", "tv-sim", "/apps/Example.app"] },
      { file: "xcrun", args: ["simctl", "uninstall", "tv-sim", "com.example.tv"] },
      { file: "xcrun", args: ["simctl", "install", "tv-sim", "/apps/Example.app"] },
      { file: "xcrun", args: ["simctl", "launch", "tv-sim", "com.example.tv"] },
    ]);
  });

  test("clearState rejects without an app bundle instead of silently keeping app data", async () => {
    const harness = createHarness();
    const driver = await harness.createDriver();

    expect(
      await rejectionOf(runEffectPromise(driver.launchApp("", { clearState: true }))),
    ).toContain("clearState requires apps.tvos.appPath");
  });

  test("clearAppState reinstalls the app bundle", async () => {
    const harness = createHarness({ appPath: "/apps/Example.app" });
    const driver = await harness.createDriver();

    await runEffectPromise(driver.clearAppState("com.example.tv"));

    expect(harness.calls).toEqual([
      { file: "xcrun", args: ["simctl", "terminate", "tv-sim", "com.example.tv"] },
      { file: "xcrun", args: ["simctl", "install", "tv-sim", "/apps/Example.app"] },
      { file: "xcrun", args: ["simctl", "uninstall", "tv-sim", "com.example.tv"] },
      { file: "xcrun", args: ["simctl", "install", "tv-sim", "/apps/Example.app"] },
    ]);
  });

  test("clearState rejects without an explicit simulator UDID", async () => {
    const harness = createHarness({ udid: undefined, appPath: "/apps/Example.app" });
    const driver = await harness.createDriver();

    expect(
      await rejectionOf(runEffectPromise(driver.launchApp("", { clearState: true }))),
    ).toContain("clearState requires apps.tvos.udid");
    expect(harness.calls).toEqual([]);
  });

  test("a failed validation install does not uninstall the existing app", async () => {
    const harness = createHarness(
      { appPath: "/apps/Missing.app" },
      (args) => args[1] === "install",
    );
    const driver = await harness.createDriver();

    expect(await rejectionOf(runEffectPromise(driver.clearAppState("com.example.tv")))).toContain(
      "install failed",
    );
    expect(harness.calls.map((call) => call.args[1])).toEqual(["terminate", "install"]);
  });

  test("a failed uninstall fails the reset instead of reporting success", async () => {
    const harness = createHarness(
      { appPath: "/apps/Example.app" },
      (args) => args[1] === "uninstall",
    );
    const driver = await harness.createDriver();

    expect(await rejectionOf(runEffectPromise(driver.clearAppState("com.example.tv")))).toContain(
      "uninstall failed",
    );
    expect(harness.calls.map((call) => call.args[1])).toEqual([
      "terminate",
      "install",
      "uninstall",
    ]);
  });
});
