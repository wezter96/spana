import { uncheckedCast } from "../core/unchecked-generic.js";
import { ifDefined } from "../core/compact.js";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import { DriverError } from "../errors.js";
import type { DomChannel } from "../channels/dom-channel.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { createPromiseApp } from "./app.js";
import { rejectionOf } from "../testing/rejection-of.js";

function createElement(overrides: Partial<Element> = {}): Element {
  return {
    bounds: { x: 10, y: 20, width: 30, height: 40 },
    children: [],
    visible: true,
    clickable: true,
    ...overrides,
  };
}

function createDriver(hierarchy: Element | Element[]) {
  const events: Array<[string, ...unknown[]]> = [];
  const hierarchies = Array.isArray(hierarchy) ? hierarchy : [hierarchy];
  let dumpCount = 0;
  const consoleLogs = [{ type: "info", text: "web flow ready" }];
  const jsErrors: Array<{ name?: string; message: string; stack?: string }> = [];
  const deviceInfo: DeviceInfo = {
    platform: "web",
    deviceId: "playwright",
    name: "Chromium",
    isEmulator: false,
    screenWidth: 1280,
    screenHeight: 720,
    driverType: "playwright",
  };

  const driver: RawDriverService = {
    dumpHierarchy: Effect.suspend(() => {
      const index = Math.min(dumpCount, hierarchies.length - 1);
      dumpCount += 1;
      return Effect.succeed(JSON.stringify(hierarchies[index]));
    }),
    tapAtCoordinate: (x, y) => {
      events.push(["tapAtCoordinate", x, y]);
      return Effect.void;
    },
    doubleTapAtCoordinate: (x, y) => {
      events.push(["doubleTapAtCoordinate", x, y]);
      return Effect.void;
    },
    longPressAtCoordinate: (x, y, duration) => {
      events.push(["longPressAtCoordinate", x, y, duration]);
      return Effect.void;
    },
    swipe: (sx, sy, ex, ey, duration) => {
      events.push(["swipe", sx, sy, ex, ey, duration]);
      return Effect.void;
    },
    inputText: (text) => {
      events.push(["inputText", text]);
      return Effect.void;
    },
    pressKey: (key) => {
      events.push(["pressKey", key]);
      return Effect.void;
    },
    hideKeyboard: Effect.suspend(() => {
      events.push(["hideKeyboard"]);
      return Effect.void;
    }),
    takeScreenshot: Effect.suspend(() => {
      events.push(["takeScreenshot"]);
      return Effect.succeed(new Uint8Array([1, 2, 3]));
    }),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: (appId, opts) => {
      events.push(["launchApp", appId, opts]);
      return Effect.void;
    },
    stopApp: (appId) => {
      events.push(["stopApp", appId]);
      return Effect.void;
    },
    killApp: (appId) => {
      events.push(["killApp", appId]);
      return Effect.void;
    },
    clearAppState: (appId) => {
      events.push(["clearAppState", appId]);
      return Effect.void;
    },
    openLink: (url) => {
      events.push(["openLink", url]);
      return Effect.void;
    },
    back: Effect.suspend(() => {
      events.push(["back"]);
      return Effect.void;
    }),
    evaluate: () => Effect.fail(new DriverError({ message: "evaluate not implemented in stub" })),
    mockNetwork: (matcher, response) => {
      events.push(["mockNetwork", matcher, response]);
      return Effect.void;
    },
    blockNetwork: (matcher) => {
      events.push(["blockNetwork", matcher]);
      return Effect.void;
    },
    clearNetworkMocks: () => {
      events.push(["clearNetworkMocks"]);
      return Effect.void;
    },
    setNetworkConditions: (conditions) => {
      events.push(["setNetworkConditions", conditions]);
      return Effect.void;
    },
    saveCookies: (path) => {
      events.push(["saveCookies", path]);
      return Effect.void;
    },
    loadCookies: (path) => {
      events.push(["loadCookies", path]);
      return Effect.void;
    },
    saveAuthState: (path) => {
      events.push(["saveAuthState", path]);
      return Effect.void;
    },
    loadAuthState: (path) => {
      events.push(["loadAuthState", path]);
      return Effect.void;
    },
    downloadFile: (path) => {
      events.push(["downloadFile", path]);
      return Effect.void;
    },
    uploadFile: (selector, path) => {
      events.push(["uploadFile", selector, path]);
      return Effect.void;
    },
    newTab: (url) => {
      events.push(["newTab", url]);
      return Effect.succeed("tab-2");
    },
    switchToTab: (index) => {
      events.push(["switchToTab", index]);
      return Effect.void;
    },
    closeTab: () => {
      events.push(["closeTab"]);
      return Effect.void;
    },
    getTabIds: () => {
      events.push(["getTabIds"]);
      return Effect.succeed(["tab-1", "tab-2"]);
    },
    getConsoleLogs: () => {
      events.push(["getConsoleLogs"]);
      return Effect.succeed(consoleLogs);
    },
    getJSErrors: () => {
      events.push(["getJSErrors"]);
      return Effect.succeed(jsErrors);
    },
    getHAR: () => {
      events.push(["getHAR"]);
      return Effect.succeed({
        log: {
          version: "1.2",
          creator: { name: "spana", version: "dev" },
          browser: { name: "Chromium" },
          pages: [
            {
              id: "tab-1",
              title: "https://example.com",
              startedDateTime: "2026-04-07T00:00:00.000Z",
              pageTimings: { onContentLoad: -1, onLoad: -1 },
            },
          ],
          entries: [],
        },
      });
    },
    pinch: (cx, cy, scale, duration) => {
      events.push(["pinch", cx, cy, scale, duration]);
      return Effect.void;
    },
    zoom: (cx, cy, scale, duration) => {
      events.push(["zoom", cx, cy, scale, duration]);
      return Effect.void;
    },
    multiTouch: (sequences) => {
      events.push(["multiTouch", sequences]);
      return Effect.void;
    },
  };

  return { driver, events };
}

function createRecorder() {
  const stepCalls: Array<{
    command: string;
    opts?: { selector?: unknown; captureScreenshot?: boolean } | undefined;
  }> = [];
  const screenshotCalls: Array<{
    command: string;
    opts?: { selector?: unknown; name?: string } | undefined;
  }> = [];

  const recorder: StepRecorder = {
    runStep: async (command, action, opts) => {
      stepCalls.push({ command, opts });
      return action();
    },
    runScreenshotStep: async (command, action, opts) => {
      screenshotCalls.push({ command, opts });
      return action();
    },
    getSteps: () => [],
  };

  return { recorder, stepCalls, screenshotCalls };
}

function toElement(value: unknown): Element {
  if (!isRecord(value) || !isRecord(value["bounds"])) {
    throw new Error("Invalid element payload");
  }
  const b = value["bounds"];
  const id = asOptString(value["id"]);
  const text = asOptString(value["text"]);
  const val = asOptString(value["value"]);
  const accessibilityLabel = asOptString(value["accessibilityLabel"]);
  const elementType = asOptString(value["elementType"]);
  const enabled = asOptBoolean(value["enabled"]);
  const visible = asOptBoolean(value["visible"]);
  const clickable = asOptBoolean(value["clickable"]);
  const rawAttrs = isRecord(value["attributes"]) ? value["attributes"] : undefined;
  let attributes: Record<string, string> | undefined;
  if (rawAttrs) {
    attributes = {};
    for (const [k, v] of Object.entries(rawAttrs)) {
      if (typeof v === "string") attributes[k] = v;
    }
  }
  const rawChildren = Array.isArray(value["children"]) ? value["children"] : undefined;
  const children = rawChildren ? rawChildren.map(toElement) : undefined;
  return {
    ...ifDefined(id, (v) => ({ id: v })),
    ...ifDefined(text, (v) => ({ text: v })),
    ...ifDefined(val, (v) => ({ value: v })),
    ...ifDefined(accessibilityLabel, (v) => ({ accessibilityLabel: v })),
    ...ifDefined(elementType, (v) => ({ elementType: v })),
    bounds: {
      x: asOptNumber(b["x"]) ?? 0,
      y: asOptNumber(b["y"]) ?? 0,
      width: asOptNumber(b["width"]) ?? 0,
      height: asOptNumber(b["height"]) ?? 0,
    },
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    ...ifDefined(visible, (v) => ({ visible: v })),
    ...ifDefined(clickable, (v) => ({ clickable: v })),
    ...ifDefined(attributes, (v) => ({ attributes: v })),
    ...ifDefined(children, (v) => ({ children: v })),
  };
}

const parse = (raw: string): Element => toElement(JSON.parse(raw));

describe("promise app", () => {
  test("records wrapped commands with selectors, screenshots, and app lifecycle metadata", async () => {
    const { driver, events } = createDriver(
      createElement({ children: [createElement({ text: "Ready" })] }),
    );
    const { recorder, stepCalls, screenshotCalls } = createRecorder();
    const app = createPromiseApp(driver, "com.example.app", { parse }, recorder);

    await app.tap({ text: "Ready" });
    await app.tapXY(7, 9);
    await app.doubleTap({ text: "Ready" });
    await app.longPress({ text: "Ready" }, { duration: 1200 });
    await app.longPressXY(1, 2, { duration: 400 });
    await app.inputText("hello");
    await app.pressKey("Enter");
    await app.hideKeyboard();
    await app.swipe("left", { duration: 250 });
    await app.scroll("down");
    await app.launch({ deepLink: "app://home" });
    await app.stop();
    await app.kill();
    await app.clearState();
    await app.openLink("https://example.com");
    await app.back();
    await app.mockNetwork(/\/api\/user$/, { json: { ok: true } });
    await app.blockNetwork("**/ads");
    await app.clearNetworkMocks();
    await app.setNetworkConditions({ offline: true });
    await app.saveCookies("./cookies.json");
    await app.loadCookies("./cookies.json");
    await app.saveAuthState("./auth.json");
    await app.loadAuthState("./auth.json");
    await app.downloadFile("./download.txt");
    await app.uploadFile({ testID: "upload-input" }, "./upload.txt");
    const newTabId = await app.newTab("https://tab.test");
    await app.switchToTab(1);
    await app.closeTab();
    const tabIds = await app.getTabIds();
    const consoleLogs = await app.getConsoleLogs();
    const jsErrors = await app.getJSErrors();
    const har = await app.getHAR();
    const screenshot = await app.takeScreenshot("home");

    expect(screenshot).toEqual(new Uint8Array([1, 2, 3]));
    expect(newTabId).toBe("tab-2");
    expect(tabIds).toEqual(["tab-1", "tab-2"]);
    expect(consoleLogs).toEqual([{ type: "info", text: "web flow ready" }]);
    expect(jsErrors).toEqual([]);
    expect(har.log.browser.name).toBe("Chromium");
    expect(stepCalls.map((call) => call.command)).toEqual([
      "tap",
      "tapXY",
      "doubleTap",
      "longPress",
      "longPressXY",
      "inputText",
      "pressKey(Enter)",
      "hideKeyboard",
      "swipe(left)",
      "scroll(down)",
      "launch",
      "stop",
      "kill",
      "clearState",
      "openLink",
      "back",
      "mockNetwork",
      "blockNetwork",
      "clearNetworkMocks",
      "setNetworkConditions",
      "saveCookies",
      "loadCookies",
      "saveAuthState",
      "loadAuthState",
      "downloadFile",
      "uploadFile",
      "newTab",
      "switchToTab(1)",
      "closeTab",
      "getTabIds",
      "getConsoleLogs",
      "getJSErrors",
      "getHAR",
    ]);
    expect(stepCalls[0]?.opts).toEqual({
      selector: { text: "Ready" },
      captureScreenshot: true,
    });
    expect(stepCalls[1]?.opts).toEqual({
      selector: { point: { x: 7, y: 9 } },
      captureScreenshot: true,
    });
    expect(stepCalls[10]?.opts).toEqual({
      selector: { deepLink: "app://home" },
      captureScreenshot: true,
    });
    expect(stepCalls[14]?.opts).toEqual({
      selector: { url: "https://example.com" },
      captureScreenshot: true,
    });
    expect(stepCalls[16]?.opts).toEqual({
      selector: { matcher: "/\\/api\\/user$/", response: { json: { ok: true } } },
    });
    expect(stepCalls[17]?.opts).toEqual({
      selector: { matcher: "**/ads" },
    });
    expect(stepCalls[19]?.opts).toEqual({
      selector: { offline: true },
    });
    expect(stepCalls[20]?.opts).toEqual({
      selector: { path: "./cookies.json" },
    });
    expect(stepCalls[23]?.opts).toEqual({
      selector: { path: "./auth.json" },
    });
    expect(stepCalls[24]?.opts).toEqual({
      selector: { path: "./download.txt" },
    });
    expect(stepCalls[25]?.opts).toEqual({
      selector: { target: { testID: "upload-input" }, path: "./upload.txt" },
      captureScreenshot: true,
    });
    expect(stepCalls[26]?.opts).toEqual({
      selector: { url: "https://tab.test" },
      captureScreenshot: true,
    });
    expect(stepCalls[27]?.opts).toEqual({
      selector: { index: 1 },
      captureScreenshot: true,
    });
    expect(screenshotCalls).toEqual([
      {
        command: "takeScreenshot(home)",
        opts: { name: "home" },
      },
    ]);
    expect(events).toContainEqual(["tapAtCoordinate", 25, 40]);
    expect(events.filter((event) => event[0] === "tapAtCoordinate")).toHaveLength(4);
    expect(events).toContainEqual(["longPressAtCoordinate", 25, 40, 1200]);
    expect(events).toContainEqual(["longPressAtCoordinate", 1, 2, 400]);
    expect(events).toContainEqual(["launchApp", "com.example.app", { deepLink: "app://home" }]);
    expect(events).toContainEqual(["stopApp", "com.example.app"]);
    expect(events).toContainEqual(["killApp", "com.example.app"]);
    expect(events).toContainEqual(["clearAppState", "com.example.app"]);
    expect(events).toContainEqual(["openLink", "https://example.com"]);
    expect(events).toContainEqual(["back"]);
    expect(events).toContainEqual(["mockNetwork", /\/api\/user$/, { json: { ok: true } }]);
    expect(events).toContainEqual(["blockNetwork", "**/ads"]);
    expect(events).toContainEqual(["clearNetworkMocks"]);
    expect(events).toContainEqual(["setNetworkConditions", { offline: true }]);
    expect(events).toContainEqual(["saveCookies", "./cookies.json"]);
    expect(events).toContainEqual(["loadCookies", "./cookies.json"]);
    expect(events).toContainEqual(["saveAuthState", "./auth.json"]);
    expect(events).toContainEqual(["loadAuthState", "./auth.json"]);
    expect(events).toContainEqual(["downloadFile", "./download.txt"]);
    expect(events).toContainEqual(["uploadFile", { testID: "upload-input" }, "./upload.txt"]);
    expect(events).toContainEqual(["newTab", "https://tab.test"]);
    expect(events).toContainEqual(["switchToTab", 1]);
    expect(events).toContainEqual(["closeTab"]);
    expect(events).toContainEqual(["getTabIds"]);
    expect(events).toContainEqual(["getConsoleLogs"]);
    expect(events).toContainEqual(["getJSErrors"]);
    expect(events).toContainEqual(["getHAR"]);
    expect(events).toContainEqual(["takeScreenshot"]);
  });

  test("doubleTapXY records a coordinate double tap and uses the platform gesture", async () => {
    const { driver, events } = createDriver(createElement());
    const withDom = {
      ...driver,
      domChannel: uncheckedCast<DomChannel>({ isConnected: () => true }),
    };
    const { recorder, stepCalls } = createRecorder();
    const app = createPromiseApp(withDom, "com.example.app", { parse }, recorder);

    await app.doubleTapXY(7, 9);

    expect(stepCalls).toEqual([
      {
        command: "doubleTapXY",
        opts: { selector: { point: { x: 7, y: 9 } }, captureScreenshot: true },
      },
    ]);
    expect(events).toEqual([["doubleTapAtCoordinate", 7, 9]]);
  });

  test("launch merges default launch options with per-call overrides", async () => {
    const { driver, events } = createDriver(createElement());
    const app = createPromiseApp(driver, "com.example.app", { parse }, undefined, {
      launchOptions: {
        clearState: true,
        launchArguments: { featureFlag: "on", retries: 1 },
        deviceState: { language: "fr", locale: "fr_CA" },
      },
    });

    await app.launch({
      deepLink: "app://checkout",
      launchArguments: { retries: 2, entry: "promo" },
      deviceState: { locale: "en_US", timeZone: "UTC" },
    });

    expect(events).toContainEqual([
      "launchApp",
      "com.example.app",
      {
        clearState: true,
        deepLink: "app://checkout",
        launchArguments: { featureFlag: "on", retries: 2, entry: "promo" },
        deviceState: { language: "fr", locale: "en_US", timeZone: "UTC" },
      },
    ]);
  });

  test("openStory builds a Storybook iframe URL and records the navigation step", async () => {
    const { driver, events } = createDriver(createElement({ text: "Ready" }));
    const { recorder, stepCalls } = createRecorder();
    const app = createPromiseApp(driver, "http://localhost:3000", { parse }, recorder, {
      platform: "web",
      storybook: { url: "http://localhost:6006", iframePath: "/iframe.html" },
    });

    await app.openStory("components-button--primary", {
      args: { disabled: true, size: "lg" },
      globals: { theme: "dark" },
    });

    expect(stepCalls.at(-1)).toEqual({
      command: "openStory(components-button--primary)",
      opts: {
        selector: {
          storyId: "components-button--primary",
          viewMode: "story",
          args: { disabled: true, size: "lg" },
          globals: { theme: "dark" },
          baseUrl: undefined,
        },
        captureScreenshot: true,
      },
    });
    expect(events.at(-1)).toEqual([
      "openLink",
      "http://localhost:6006/iframe.html?id=components-button--primary&viewMode=story&args=disabled%3Atrue%3Bsize%3Alg&globals=theme%3Adark",
    ]);
  });

  test("scrollUntilVisible records a targeted helper step and stops once the element appears", async () => {
    const { driver, events } = createDriver([
      createElement({ children: [createElement({ text: "Top" })] }),
      createElement({ children: [createElement({ id: "target-card" })] }),
    ]);
    const { recorder, stepCalls } = createRecorder();
    const app = createPromiseApp(
      driver,
      "com.example.app",
      { parse, screenWidth: 100, screenHeight: 200 },
      recorder,
    );

    await app.scrollUntilVisible({ testID: "target-card" });

    expect(stepCalls).toEqual([
      {
        command: "scrollUntilVisible(down)",
        opts: {
          selector: {
            target: { testID: "target-card" },
            direction: "down",
            maxScrolls: 5,
          },
          captureScreenshot: true,
        },
      },
    ]);
    expect(events.filter((event) => event[0] === "swipe")).toEqual([
      ["swipe", 50, 130, 50, 70, 500],
    ]);
  });

  test("dismissKeyboard records the requested strategy and delegates to back when asked", async () => {
    const { driver, events } = createDriver(createElement());
    let keyboardShown = true;
    const probedDriver: RawDriverService = {
      ...driver,
      isKeyboardShown: Effect.sync(() => keyboardShown),
      back: Effect.suspend(() => {
        keyboardShown = false;
        return driver.back;
      }),
    };
    const { recorder, stepCalls } = createRecorder();
    const app = createPromiseApp(probedDriver, "com.example.app", { parse }, recorder);

    await app.dismissKeyboard({ strategy: "back" });

    expect(stepCalls).toEqual([
      {
        command: "dismissKeyboard(back)",
        opts: {
          selector: { strategy: "back" },
          captureScreenshot: true,
        },
      },
    ]);
    expect(events).toEqual([["back"]]);
  });

  test("backUntilVisible records a targeted helper step and stops once the target screen appears", async () => {
    const { driver, events } = createDriver([
      createElement({ children: [createElement({ text: "Modal title" })] }),
      createElement({ children: [createElement({ id: "home-title" })] }),
    ]);
    const { recorder, stepCalls } = createRecorder();
    const app = createPromiseApp(driver, "com.example.app", { parse }, recorder);

    await app.backUntilVisible({ testID: "home-title" }, { maxBacks: 2 });

    expect(stepCalls).toEqual([
      {
        command: "backUntilVisible(2)",
        opts: {
          selector: {
            target: { testID: "home-title" },
            maxBacks: 2,
          },
          captureScreenshot: true,
        },
      },
    ]);
    expect(events).toEqual([["back"]]);
  });

  test("works without a step recorder", async () => {
    const { driver, events } = createDriver(createElement());
    const app = createPromiseApp(driver, "com.example.app", { parse });

    await app.back();
    const screenshot = await app.takeScreenshot();

    expect(screenshot).toEqual(new Uint8Array([1, 2, 3]));
    expect(events).toEqual([["back"], ["takeScreenshot"]]);
  });

  test("getText returns element text content", async () => {
    const { driver } = createDriver(
      createElement({ children: [createElement({ text: "Hello World" })] }),
    );
    const app = createPromiseApp(driver, "com.example.app", { parse });
    const text = await app.getText({ text: "Hello World" });
    expect(text).toBe("Hello World");
  });

  test("getAttribute returns element attribute value", async () => {
    const { driver } = createDriver(
      createElement({
        children: [createElement({ text: "Submit", attributes: { role: "button", disabled: "" } })],
      }),
    );
    const app = createPromiseApp(driver, "com.example.app", { parse });
    const role = await app.getAttribute({ text: "Submit" }, "role");
    expect(role).toBe("button");
    const missing = await app.getAttribute({ text: "Submit" }, "nonexistent");
    expect(missing).toBeNull();
  });

  test("isVisible returns true for visible elements and false for missing ones", async () => {
    const { driver } = createDriver(
      createElement({ children: [createElement({ text: "Visible" })] }),
    );
    const app = createPromiseApp(driver, "com.example.app", { parse });
    expect(await app.isVisible({ text: "Visible" })).toBe(true);
    expect(await app.isVisible({ text: "Missing" }, { timeout: 50 })).toBe(false);
  });

  test("isEnabled returns true for enabled elements", async () => {
    const { driver } = createDriver(
      createElement({ children: [createElement({ text: "Button", enabled: true })] }),
    );
    const app = createPromiseApp(driver, "com.example.app", { parse });
    expect(await app.isEnabled({ text: "Button" })).toBe(true);
  });

  test("pinch delegates to driver with element center coordinates", async () => {
    const { driver, events } = createDriver(
      createElement({ children: [createElement({ text: "Map" })] }),
    );
    const app = createPromiseApp(driver, "com.example.app", { parse });
    await app.pinch({ text: "Map" }, { scale: 0.75, duration: 1000 });
    expect(events).toContainEqual(["pinch", 25, 40, 0.75, 1000]);
  });

  test("zoom delegates to driver with element center coordinates", async () => {
    const { driver, events } = createDriver(
      createElement({ children: [createElement({ text: "Map" })] }),
    );
    const app = createPromiseApp(driver, "com.example.app", { parse });
    await app.zoom({ text: "Map" }, { scale: 0.8, duration: 2000 });
    expect(events).toContainEqual(["zoom", 25, 40, 0.8, 2000]);
  });

  test("pinch and zoom use default scale and duration when not specified", async () => {
    const { driver, events } = createDriver(
      createElement({ children: [createElement({ text: "Map" })] }),
    );
    const app = createPromiseApp(driver, "com.example.app", { parse });
    await app.pinch({ text: "Map" });
    await app.zoom({ text: "Map" });
    expect(events).toContainEqual(["pinch", 25, 40, 0.5, 1500]);
    expect(events).toContainEqual(["zoom", 25, 40, 0.5, 1500]);
  });

  test("multiTouch delegates sequences to driver", async () => {
    const { driver, events } = createDriver(createElement());
    const app = createPromiseApp(driver, "com.example.app", { parse });
    const sequences = [
      {
        id: 0,
        actions: [
          { type: "move" as const, x: 100, y: 200 },
          { type: "down" as const },
          { type: "move" as const, x: 50, y: 100, duration: 500 },
          { type: "up" as const },
        ],
      },
      {
        id: 1,
        actions: [
          { type: "move" as const, x: 300, y: 200 },
          { type: "down" as const },
          { type: "move" as const, x: 350, y: 300, duration: 500 },
          { type: "up" as const },
        ],
      },
    ];
    await app.multiTouch(sequences);
    expect(events).toContainEqual(["multiTouch", sequences]);
  });

  test("pinch fails cleanly on web (no driver support)", async () => {
    const { driver } = createDriver(createElement({ children: [createElement({ text: "Map" })] }));
    const app = createPromiseApp({ ...driver, pinch: undefined }, "com.example.app", { parse });
    expect(await rejectionOf(app.pinch({ text: "Map" }))).toContain(
      "pinch() is only supported on mobile platforms",
    );
  });

  test("zoom fails cleanly on web (no driver support)", async () => {
    const { driver } = createDriver(createElement({ children: [createElement({ text: "Map" })] }));
    const app = createPromiseApp({ ...driver, zoom: undefined }, "com.example.app", { parse });
    expect(await rejectionOf(app.zoom({ text: "Map" }))).toContain(
      "zoom() is only supported on mobile platforms",
    );
  });

  test("multiTouch fails cleanly on web (no driver support)", async () => {
    const { driver } = createDriver(createElement());
    const app = createPromiseApp({ ...driver, multiTouch: undefined }, "com.example.app", {
      parse,
    });
    expect(await rejectionOf(app.multiTouch([{ id: 0, actions: [{ type: "down" }] }]))).toContain(
      "multiTouch() is only supported on mobile platforms",
    );
  });

  test("web-only browser helpers fail cleanly when the driver does not support them", async () => {
    const { driver } = createDriver(createElement());
    const app = createPromiseApp(
      {
        ...driver,
        saveCookies: undefined,
        downloadFile: undefined,
        newTab: undefined,
        getConsoleLogs: undefined,
        getHAR: undefined,
      },
      "com.example.app",
      { parse },
    );

    expect(await rejectionOf(app.saveCookies("./cookies.json"))).toContain(
      "saveCookies() is only supported on the web platform",
    );
    expect(await rejectionOf(app.downloadFile("./download.txt"))).toContain(
      "downloadFile() is only supported on the web platform",
    );
    expect(await rejectionOf(app.newTab())).toContain(
      "newTab() is only supported on the web platform",
    );
    expect(await rejectionOf(app.getConsoleLogs())).toContain(
      "getConsoleLogs() is only supported on the web platform",
    );
    expect(await rejectionOf(app.getHAR())).toContain(
      "getHAR() is only supported on the web platform",
    );
  });

  test("openStory rejects on non-web platforms", async () => {
    const { driver } = createDriver(createElement({ text: "Ready" }));
    const app = createPromiseApp(driver, "com.example.app", { parse }, undefined, {
      platform: "android",
    });

    expect(await rejectionOf(app.openStory("components-button--primary"))).toContain(
      "openStory() is only supported on the web platform",
    );
  });

  test("uses fastPromise hooks for web openLink, tap, check, uncheck, pressKey, and evaluate", async () => {
    const { driver } = createDriver(createElement({ text: "Submit" }));
    const calls: string[] = [];
    let checkedState = false;
    const domChannel: DomChannel = {
      kind: "cdp",
      connect: async () => {},
      isConnected: () => true,
      query: async () => [],
      tapDom: async () => false,
      evaluate: async <T = unknown>(): Promise<T> => uncheckedCast<T>(undefined),
      waitForIdle: async () => {},
      setStorage: async () => {},
      clearStorage: async () => {},
      getConsoleLogs: async () => [],
      disconnect: async () => {},
      supportsInlineTapGuard: () => true,
      checkTapGuard: async () => false,
      waitForMatch: async (_sel, opts) => ({
        matched: opts.negate ? !checkedState : checkedState,
        actual: String(checkedState),
      }),
      waitForSelector: async () => [
        {
          tag: "input",
          role: "checkbox",
          visible: true,
          enabled: true,
          clickable: true,
          checked: checkedState,
          scrollX: 0,
          scrollY: 0,
          devicePixelRatio: 1,
          viewportWidth: 1280,
          viewportHeight: 720,
          rect: { x: 10, y: 20, width: 40, height: 20 },
          clickPoint: { x: 30, y: 30 },
        },
      ],
    };
    const fastDriver = {
      ...driver,
      domChannel,
      fastPromise: {
        openLink: async (url: string) => {
          calls.push(`openLink:${url}`);
        },
        tapAtCoordinate: async (x: number, y: number) => {
          calls.push(`tap:${x},${y}`);
          checkedState = !checkedState;
        },
        pressKey: async (key: string) => {
          calls.push(`pressKey:${key}`);
        },
        evaluate: async <V = unknown>(_fn: string | ((...args: never[]) => V)): Promise<V> => {
          calls.push("evaluate");
          return uncheckedCast<V>("ok");
        },
      },
    };
    const app = createPromiseApp(
      fastDriver,
      "https://example.test",
      { parse, platform: "web" },
      undefined,
      {
        platform: "web",
      },
    );

    await app.openLink("https://example.test/pack");
    await app.tap({ testID: "btn" });
    await app.check({ testID: "cb" });
    await app.uncheck({ testID: "cb" });
    await app.pressKey("Enter");
    expect(await app.evaluate<string>("1")).toBe("ok");

    expect(calls).toEqual([
      "openLink:https://example.test/pack",
      "tap:30,30",
      "tap:30,30",
      "pressKey:Enter",
      "evaluate",
    ]);
  });

  test("invalid clock fast-forward bounds reject asynchronously instead of throwing synchronously", async () => {
    const { driver } = createDriver(createElement());
    const app = createPromiseApp(driver, "com.example.app", { parse });

    expect(await rejectionOf(app.clock.fastForwardIdle({ maxAdvanceMs: Number.NaN }))).toContain(
      "maxAdvanceMs must be a finite non-negative number",
    );
    expect(await rejectionOf(app.clock.flushTimers({ maxSteps: 0 }))).toContain(
      "maxSteps must be a positive safe integer",
    );
  });
});
