import { runEffectPromise } from "../../effect/runtime.js";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createAgentSimDriver, parseAgentSimSnapshot } from "./index.js";

const SAMPLE_SNAPSHOT = JSON.stringify({
  app: "com.apple.Preferences",
  locked: false,
  orientation: "portrait",
  elements: [
    {
      ref: "@e1",
      role: "button",
      label: "General",
      id: "general-row",
      states: ["enabled"],
      frame: [16.4, 300.6, 360.2, 44.0],
      owner: "Preferences",
    },
    {
      ref: "@e2",
      role: "textfield",
      label: "Email",
      value: "alice@example.com",
      id: "email-input",
      states: ["enabled"],
      frame: [20, 120, 353, 40],
      owner: "App",
    },
    {
      ref: "@e3",
      role: "textfield",
      label: "Password",
      value: "••••",
      id: "password-input",
      states: ["enabled", "secure"],
      frame: [20, 180, 353, 40],
      owner: "App",
    },
    {
      ref: "@e4",
      role: "button",
      label: "Disabled Action",
      states: ["disabled"],
      frame: [20, 240, 353, 44],
      owner: "App",
    },
    {
      ref: "@e5",
      role: "link",
      label: "Sign in with SSO",
      frame: [20, 500, 373, 352],
      owner: "WebContent",
    },
  ],
});

describe("parseAgentSimSnapshot", () => {
  test("maps agent-sim JSON snapshot elements to Spana Element schema with XCUIElementType roles", () => {
    const elements = parseAgentSimSnapshot(SAMPLE_SNAPSHOT);
    expect(elements).toHaveLength(5);

    expect(elements[0]).toEqual({
      id: "general-row",
      text: "General",
      accessibilityLabel: "General",
      elementType: "XCUIElementTypeButton",
      bounds: { x: 16, y: 301, width: 360, height: 44 },
      enabled: true,
      visible: true,
      clickable: true,
    });

    expect(elements[1]).toEqual({
      id: "email-input",
      text: "alice@example.com",
      value: "alice@example.com",
      accessibilityLabel: "Email",
      elementType: "XCUIElementTypeTextField",
      bounds: { x: 20, y: 120, width: 353, height: 40 },
      enabled: true,
      visible: true,
      clickable: true,
    });

    expect(elements[2]?.elementType).toBe("XCUIElementTypeSecureTextField");
    expect(elements[3]?.enabled).toBe(false);
    expect(elements[4]?.elementType).toBe("XCUIElementTypeLink");
  });

  test("returns empty array for malformed JSON", () => {
    expect(parseAgentSimSnapshot("not-json")).toEqual([]);
  });
});

describe("createAgentSimDriver", () => {
  test("rejects non-finite gesture input before invoking agent-sim", async () => {
    const recorded: string[][] = [];
    const driver = await runEffectPromise(
      createAgentSimDriver("com.example.app", {
        device: "pool1",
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
      await rejectionOf(runEffectPromise(driver.longPressAtCoordinate(10, 20, Number.NaN))),
    ).toContain("finite");
    expect(await rejectionOf(runEffectPromise(driver.swipe(10, 20, Infinity, 40, 100)))).toContain(
      "finite",
    );
    if (!driver.pinch) throw new Error("expected driver.pinch");
    expect(await rejectionOf(runEffectPromise(driver.pinch(10, 20, Number.NaN, 100)))).toContain(
      "finite",
    );
    expect(recorded).toEqual([]);
  });
  test("dispatches taps, swipes, text input, lifecycle, screenshot, and device controls to agent-sim", async () => {
    const recorded: string[][] = [];
    const runner = async (args: string[]): Promise<string> => {
      recorded.push(args);
      if (args[0] === "snapshot") return SAMPLE_SNAPSHOT;
      if (args[0] === "clipboard" && args.length === 1) return "copied-text\n";
      if (args[0] === "screenshot") {
        const outIdx = args.indexOf("--out");
        const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;
        if (outPath) {
          writeFileSync(outPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        }
      }
      return "";
    };

    const driver = await runEffectPromise(
      createAgentSimDriver("com.example.app", { device: "pool1", runner }),
    );

    const info = await runEffectPromise(driver.getDeviceInfo);
    expect(info).toEqual({
      platform: "ios",
      deviceId: "pool1",
      name: "iOS Simulator (pool1)",
      isEmulator: true,
      screenWidth: 393,
      screenHeight: 852,
      driverType: "agent-sim",
    });

    await runEffectPromise(driver.tapAtCoordinate(100.4, 200.6));
    await runEffectPromise(driver.longPressAtCoordinate(50, 60, 750));
    await runEffectPromise(driver.swipe(200, 650, 200, 200, 300));
    if (!driver.pinch) throw new Error("expected driver.pinch");
    await runEffectPromise(driver.pinch(200, 400, 0.5, 400));
    await runEffectPromise(driver.inputText("hello"));
    await runEffectPromise(driver.pressKey("enter"));
    await runEffectPromise(driver.pressKey("home"));
    await runEffectPromise(
      driver.launchApp("com.example.app", {
        clearState: true,
        clearKeychain: true,
        launchArguments: { env: "test" },
      }),
    );
    await runEffectPromise(driver.openLink("myapp://login"));
    if (
      !driver.setOrientation ||
      !driver.setGeolocation ||
      !driver.setPermission ||
      !driver.setClipboard ||
      !driver.getClipboard
    ) {
      throw new Error("expected optional driver device controls");
    }
    await runEffectPromise(driver.setOrientation("landscape"));
    await runEffectPromise(driver.setGeolocation({ latitude: 59.33, longitude: 18.06 }));
    await runEffectPromise(driver.setPermission("com.example.app", "photos", "grant"));
    await runEffectPromise(driver.setClipboard("hello-clip"));
    const clip = await runEffectPromise(driver.getClipboard());
    expect(clip).toBe("copied-text");

    const shot = await runEffectPromise(driver.takeScreenshot);
    expect(Array.from(shot)).toEqual([0x89, 0x50, 0x4e, 0x47]);

    expect(recorded).toContainEqual(["tap", "100", "201"]);
    expect(recorded).toContainEqual(["tap", "50", "60", "--hold-ms", "750"]);
    expect(recorded).toContainEqual(["swipe", "200", "650", "200", "200", "--ms", "300"]);
    expect(recorded).toContainEqual(["pinch", "200", "400", "100", "10", "--ms", "400"]);
    expect(recorded).toContainEqual(["type", "hello"]);
    expect(recorded).toContainEqual(["type", "\n"]);
    expect(recorded).toContainEqual(["press", "home"]);
    expect(recorded).toContainEqual(["terminate", "com.example.app"]);
    expect(recorded).toContainEqual(["privacy", "reset", "all", "com.example.app"]);
    expect(recorded).toContainEqual(["env", "--keychain-reset"]);
    expect(recorded).toContainEqual(["launch", "com.example.app", "--", "-env", "test"]);
    expect(recorded).toContainEqual(["open", "myapp://login"]);
    expect(recorded).toContainEqual(["orientation", "landscapeLeft"]);
    expect(recorded).toContainEqual(["location", "set", "59.33,18.06"]);
    expect(recorded).toContainEqual(["privacy", "grant", "photos", "com.example.app"]);
    expect(recorded).toContainEqual(["clipboard", "hello-clip"]);
  });
});
