import { runEffectPromise } from "../../effect/runtime.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { parseHdcTargets } from "../../device/harmony.js";
import {
  createHarmonyDriver,
  parseHarmonyAppState,
  parseHarmonyBounds,
  parseHarmonyLayout,
} from "./index.js";

const SAMPLE_LAYOUT = JSON.stringify({
  attributes: {
    type: "root",
    bounds: "[0,0][1216,2688]",
    visible: "true",
  },
  children: [
    {
      attributes: {
        type: "Button",
        text: "Sign in",
        id: "sign-in-btn",
        bounds: "[100,400][1116,520]",
        clickable: "true",
        enabled: "true",
        visible: "true",
      },
      children: [],
    },
    {
      attributes: {
        type: "Button",
        text: "Allow",
        bounds: "[600,1500][1000,1600]",
        clickable: "true",
        enabled: "true",
        visible: "true",
      },
      children: [],
    },
  ],
});

describe("HarmonyOS hdc & uitest layout", () => {
  test("parseHdcTargets parses emulator and physical serials and skips [Empty]", () => {
    expect(parseHdcTargets("[Empty]\n")).toEqual([]);
    expect(parseHdcTargets("127.0.0.1:5555\nFMR0224100012345\n")).toEqual([
      "127.0.0.1:5555",
      "FMR0224100012345",
    ]);
  });

  test("parseHarmonyBounds and parseHarmonyLayout convert uitest JSON to Spana Element tree", () => {
    expect(parseHarmonyBounds("[100,400][1116,520]")).toEqual({
      x: 100,
      y: 400,
      width: 1016,
      height: 120,
    });

    const root = parseHarmonyLayout(SAMPLE_LAYOUT);
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 1216, height: 2688 });
    expect(root.children).toHaveLength(2);
    expect(root.children?.[0]).toEqual({
      id: "sign-in-btn",
      text: "Sign in",
      elementType: "Button",
      bounds: { x: 100, y: 400, width: 1016, height: 120 },
      clickable: true,
      enabled: true,
      visible: true,
    });
  });

  test("createHarmonyDriver dispatches uitest input, caches dumpLayout, handles screenshots, lifecycle, and system alerts", async () => {
    const recorded: string[][] = [];
    const runner = async (args: string[]): Promise<string> => {
      recorded.push(args);
      if (args[0] === "file" && args[1] === "recv" && args[2]?.endsWith(".json") && args[3]) {
        writeFileSync(args[3], SAMPLE_LAYOUT, "utf8");
      }
      if (args[0] === "file" && args[1] === "recv" && args[2]?.endsWith(".jpeg") && args[3]) {
        writeFileSync(args[3], Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      }
      return "";
    };

    const driver = await runEffectPromise(
      createHarmonyDriver("127.0.0.1:5555", "com.example.harmony", {
        abilityName: "EntryAbility",
        layoutCacheTtlMs: 5000,
        runner,
      }),
    );

    const info = await runEffectPromise(driver.getDeviceInfo);
    expect(info).toEqual({
      platform: "harmonyos",
      deviceId: "127.0.0.1:5555",
      name: "HarmonyOS (127.0.0.1:5555)",
      isEmulator: true,
      screenWidth: 1216,
      screenHeight: 2688,
      driverType: "harmonyos",
    });

    // Second dumpHierarchy within TTL should hit cache (no extra dumpLayout call)
    const dumpCountBefore = recorded.filter((c) => c[1]?.includes("dumpLayout")).length;
    await runEffectPromise(driver.dumpHierarchy);
    const dumpCountAfter = recorded.filter((c) => c[1]?.includes("dumpLayout")).length;
    expect(dumpCountAfter).toBe(dumpCountBefore);

    await runEffectPromise(driver.tapAtCoordinate(200.4, 300.6));
    await runEffectPromise(driver.doubleTapAtCoordinate(200, 300));
    await runEffectPromise(driver.longPressAtCoordinate(200, 300, 800));
    await runEffectPromise(driver.swipe(500, 1800, 500, 600, 300));
    await runEffectPromise(driver.inputText("hello@example.com"));
    await runEffectPromise(driver.pressKey("enter"));
    await runEffectPromise(driver.back);
    await runEffectPromise(
      driver.launchApp("com.example.harmony", {
        clearState: true,
        deepLink: "myapp://callback?code=123",
      }),
    );
    if (!driver.acceptSystemAlert) throw new Error("expected driver.acceptSystemAlert");
    const accepted = await runEffectPromise(driver.acceptSystemAlert());
    expect(accepted).toBe(true);

    const shot = await runEffectPromise(driver.takeScreenshot);
    expect(Array.from(shot)).toEqual([0xff, 0xd8, 0xff, 0xd9]);

    expect(recorded).toContainEqual(["shell", "uitest uiInput click 200 301"]);
    expect(recorded).toContainEqual(["shell", "uitest uiInput doubleClick 200 300"]);
    expect(recorded).toContainEqual(["shell", "uitest uiInput longClick 200 300"]);
    expect(recorded).toContainEqual(["shell", "uitest uiInput swipe 500 1800 500 600 4000"]);
    expect(recorded).toContainEqual(["shell", "uitest uiInput text 'hello@example.com'"]);
    expect(recorded).toContainEqual(["shell", "uitest uiInput keyEvent 2054"]);
    expect(recorded).toContainEqual(["shell", "uitest uiInput keyEvent Back"]);
    expect(recorded).toContainEqual(["shell", "aa force-stop com.example.harmony"]);
    expect(recorded).toContainEqual(["shell", "bm clean -n com.example.harmony -d"]);
    expect(recorded).toContainEqual([
      "shell",
      "aa start -a EntryAbility -b com.example.harmony -U 'myapp://callback?code=123'",
    ]);
    // acceptSystemAlert clicked center of "Allow" ([600,1500][1000,1600] -> 800, 1550)
    expect(recorded).toContainEqual(["shell", "uitest uiInput click 800 1550"]);
  });

  test("rejects non-finite gesture input before invoking hdc", async () => {
    const recorded: string[][] = [];
    const driver = await runEffectPromise(
      createHarmonyDriver("127.0.0.1:5555", "com.example.harmony", {
        abilityName: "EntryAbility",
        runner: async (args) => {
          recorded.push(args);
          return "";
        },
      }),
    );

    expect(await rejectionOf(runEffectPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
      "finite",
    );
    expect(
      await rejectionOf(runEffectPromise(driver.doubleTapAtCoordinate(10, Infinity))),
    ).toContain("finite");
    expect(
      await rejectionOf(runEffectPromise(driver.longPressAtCoordinate(Number.NaN, 20, 100))),
    ).toContain("finite");
    expect(
      await rejectionOf(runEffectPromise(driver.longPressAtCoordinate(10, 20, Infinity))),
    ).toContain("finite");
    expect(await rejectionOf(runEffectPromise(driver.swipe(0, 0, Infinity, 20, 100)))).toContain(
      "finite",
    );
    expect(await rejectionOf(runEffectPromise(driver.swipe(0, 0, 10, 20, Number.NaN)))).toContain(
      "finite",
    );
    expect(recorded).toEqual([]);
  });

  test("parseHarmonyAppState and lifecycle methods (backgroundApp, activateApp, getAppState)", async () => {
    const fgDump = `Mission ID #12
  AbilityRecord ID #34
    bundle name [com.example.harmony]
    main name [EntryAbility]
    state #FOREGROUND
`;
    const bgDump = `Mission ID #12
  AbilityRecord ID #34
    bundle name [com.example.harmony]
    main name [EntryAbility]
    state #BACKGROUND
`;
    expect(parseHarmonyAppState(fgDump, "com.example.harmony")).toBe("foreground");
    expect(parseHarmonyAppState(bgDump, "com.example.harmony")).toBe("background");
    expect(parseHarmonyAppState(bgDump, "com.other.app")).toBe("not_running");

    const recorded: string[][] = [];
    let currentDump = fgDump;
    const runner = async (args: string[]): Promise<string> => {
      recorded.push(args);
      if (args[0] === "shell" && args[1] === "aa dump -a") {
        return currentDump;
      }
      return "";
    };

    const driver = await runEffectPromise(
      createHarmonyDriver("127.0.0.1:5555", "com.example.harmony", {
        abilityName: "EntryAbility",
        runner,
      }),
    );

    if (!driver.getAppState || !driver.backgroundApp || !driver.activateApp) {
      throw new Error("expected harmony app lifecycle methods");
    }
    expect(await runEffectPromise(driver.getAppState())).toBe("foreground");

    await runEffectPromise(driver.backgroundApp());
    expect(recorded).toContainEqual(["shell", "uitest uiInput keyEvent Home"]);

    currentDump = bgDump;
    expect(await runEffectPromise(driver.getAppState())).toBe("background");

    await runEffectPromise(driver.activateApp());
    expect(recorded).toContainEqual(["shell", "aa start -a EntryAbility -b com.example.harmony"]);

    currentDump = "";
    expect(await runEffectPromise(driver.getAppState())).toBe("not_running");
  });
});
