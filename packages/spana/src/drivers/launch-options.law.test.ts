import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  buildIOSLaunchConfiguration,
  deviceStateToAppiumCapabilities,
  isPlainLaunch,
  mergeLaunchOptions,
} from "./launch-options.js";

describe("launch option boundary laws", () => {
  test("common dashed and underscored locales normalize to platform forms", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("en", "sv", "fr", "zh"),
        fc.constantFrom("US", "SE", "CA", "TW"),
        fc.constantFrom("-", "_"),
        (language, region, separator) => {
          const locale = `${language}${separator}${region}`;
          expect(deviceStateToAppiumCapabilities("android", { locale })).toEqual({
            "appium:language": language,
            "appium:locale": region,
          });
          expect(deviceStateToAppiumCapabilities("ios", { locale })).toEqual({
            "appium:language": language,
            "appium:locale": `${language}_${region}`,
          });
        },
      ),
    );
  });

  test("explicit language and multi-part locale regions normalize exactly", () => {
    expect(deviceStateToAppiumCapabilities("ios", { locale: "zh-Hant-TW" })).toEqual({
      "appium:language": "zh",
      "appium:locale": "zh_Hant_TW",
    });
    expect(deviceStateToAppiumCapabilities("android", { locale: "zh-Hant-TW" })).toEqual({
      "appium:language": "zh",
      "appium:locale": "Hant_TW",
    });
    expect(deviceStateToAppiumCapabilities("ios", { language: "en", locale: "sv-SE" })).toEqual({
      "appium:language": "en",
      "appium:locale": "en_SE",
    });
  });

  test("non-empty launch arguments make a launch non-plain", () => {
    expect(isPlainLaunch({ launchArguments: { mode: "test" } })).toBe(false);
  });

  test("one-sided merges preserve the provided launch options", () => {
    expect(mergeLaunchOptions({ clearState: true }, undefined)).toEqual({ clearState: true });
    expect(mergeLaunchOptions(undefined, { deepLink: "app://home" })).toEqual({
      deepLink: "app://home",
    });
    expect(mergeLaunchOptions({ launchArguments: {} }, undefined)).toEqual({ launchArguments: {} });
    expect(mergeLaunchOptions(undefined, { deviceState: {} })).toEqual({ deviceState: {} });
  });

  test("iOS launch configuration keeps argument-only and environment-only shapes distinct", () => {
    expect(buildIOSLaunchConfiguration({ launchArguments: { mode: "test" } })).toEqual({
      arguments: ["-mode", "test"],
    });
    expect(buildIOSLaunchConfiguration({ deviceState: { timeZone: "UTC" } })).toEqual({
      environment: { TZ: "UTC" },
    });
  });

  test("iOS launch arguments reject non-finite and unrepresentable values", async () => {
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      undefined,
      () => true,
      Symbol("bad"),
    ]) {
      expect(
        await rejectionOf(
          Promise.resolve().then(() =>
            buildIOSLaunchConfiguration({ launchArguments: { bad: value } }),
          ),
        ),
      ).toBe(
        'iOS launch argument "bad" must be a string, finite number, boolean, null, or JSON-serializable value',
      );
    }
  });

  test("iOS launch arguments reject circular objects with the serialization contract", async () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(
      await rejectionOf(
        Promise.resolve().then(() =>
          buildIOSLaunchConfiguration({ launchArguments: { bad: circular } }),
        ),
      ),
    ).toBe(
      'iOS launch argument "bad" must be a string, finite number, boolean, null, or JSON-serializable value',
    );
  });
});
