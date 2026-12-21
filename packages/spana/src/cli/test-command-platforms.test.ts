import { describe, expect, test } from "bun:test";
import type { DiscoveredDevice } from "../device/discover.js";
import { selectPlatformDevices } from "./test-command-platforms.js";

const adb: DiscoveredDevice = {
  platform: "android",
  id: "emulator-5554",
  name: "Pixel",
  type: "emulator",
  state: "device",
};

describe("selectPlatformDevices", () => {
  test("apksim synthesizes one virtual device per worker without adb devices", () => {
    const config = { apps: { android: { packageName: "p", engine: "apksim" as const } } };
    expect(selectPlatformDevices("android", [], config, 3).map((d) => d.id)).toEqual([
      "apksim-1",
      "apksim-2",
      "apksim-3",
    ]);
    expect(selectPlatformDevices("android", [adb], config, undefined).map((d) => d.name)).toEqual([
      "apksim",
    ]);
  });

  test("apksim attached to a control port gets a single device", () => {
    const config = {
      apps: { android: { packageName: "p", engine: "apksim" as const, apksimControlPort: 7001 } },
    };
    expect(selectPlatformDevices("android", [], config, 4)).toHaveLength(1);
  });

  test("other engines keep discovered devices, capped at maxWorkers", () => {
    const second = { ...adb, id: "emulator-5556" };
    expect(selectPlatformDevices("android", [adb, second], {}, 1)).toEqual([adb]);
    expect(selectPlatformDevices("ios", [adb], {}, 2)).toEqual([]);
  });
});
