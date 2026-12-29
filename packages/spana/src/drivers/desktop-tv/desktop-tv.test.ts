import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { isRecord } from "../../core/type-guards.js";
import { isAndroidTvProperties } from "../../device/android.js";
import { discoverDevices } from "../../device/discover.js";
import { parseSimctlSimulatorsOutput } from "../../device/ios.js";
import { buildLocalMacOSRuntime, buildLocalWindowsRuntime } from "../../runtime/local.js";
import { buildLocalTvOSRuntime } from "../../runtime/local-mobile.js";
import { validateConfig } from "../../schemas/config.js";
import { createAndroidTvDriver } from "../android-tv/index.js";
import {
  chooseDpadDirection,
  findFocusedElement,
  focusUntilMatch,
  navigateFocusAndSelect,
} from "../common/dpad-focus.js";
import { createMacOSDriver, parseMacOSAXTree } from "../macos/index.js";
import { createTvOSDriver } from "../tvos/index.js";
import { createWindowsDriver, parseWindowsUIATree } from "../windows/index.js";
import type { Element } from "../../schemas/element.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("macOS driver & AX tree parser", () => {
  test("parses JXA System Events JSON hierarchy into Element tree", () => {
    const raw = JSON.stringify({
      role: "AXApplication",
      title: "Calculator",
      position: [0, 0],
      size: [1440, 900],
      children: [
        {
          role: "AXWindow",
          title: "Calculator",
          position: [100, 80],
          size: [320, 480],
          children: [
            {
              role: "AXButton",
              identifier: "btn-eq",
              title: "Equals",
              description: "Compute result",
              position: [260, 420],
              size: [60, 40],
              enabled: true,
              focused: false,
            },
            {
              role: "AXTextField",
              identifier: "display",
              value: "42",
              position: [120, 120],
              size: [280, 50],
              enabled: true,
              focused: true,
            },
          ],
        },
      ],
    });
    const tree = parseMacOSAXTree(raw);
    expect(tree.elementType).toBe("AXApplication");
    expect(tree.bounds).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    const win = tree.children?.[0];
    expect(win?.elementType).toBe("AXWindow");
    const btn = win?.children?.[0];
    expect(btn?.id).toBe("btn-eq");
    expect(btn?.text).toBe("Equals");
    expect(btn?.role).toBe("button");
    expect(btn?.clickable).toBe(true);
    expect(btn?.bounds).toEqual({ x: 260, y: 420, width: 60, height: 40 });
    const field = win?.children?.[1];
    expect(field?.value).toBe("42");
    expect(field?.editable).toBe(true);
    expect(field?.focused).toBe(true);
  });

  test("parses Appium Mac2 XML fallback via parseMacOSAXTree", () => {
    const xml = `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Calc" x="0" y="0" width="800" height="600"><XCUIElementTypeButton type="XCUIElementTypeButton" name="ok" label="OK" x="10" y="20" width="80" height="30" enabled="true" visible="true"/></XCUIElementTypeApplication></AppiumAUT>`;
    const tree = parseMacOSAXTree(xml);
    expect(tree.elementType).toBe("XCUIElementTypeApplication");
    expect(tree.children?.[0]?.id).toBe("ok");
  });

  test("executes JXA launch, dump, tap, inputText, pressKey, screenshot, and terminate", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const axJson = JSON.stringify({
      role: "AXApplication",
      title: "Demo",
      position: [0, 0],
      size: [1280, 800],
      children: [],
    });
    const fakePng = new Uint8Array([137, 80, 78, 71]);
    const driver = await Effect.runPromise(
      createMacOSDriver({
        bundleId: "com.example.demo",
        appName: "Demo",
        windowId: 77,
        runner: async (file, args) => {
          calls.push({ file, args });
          if (file === "osascript" && args.join(" ").includes("System Events")) {
            return axJson;
          }
          return "";
        },
        readFile: () => fakePng,
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.platform).toBe("macos");
    expect(info.driverType).toBe("macos-jxa");

    await Effect.runPromise(driver.launchApp("com.example.demo"));
    const dumped = await Effect.runPromise(driver.dumpHierarchy);
    expect(dumped).toBe(axJson);
    await Effect.runPromise(driver.tapAtCoordinate(200, 150));
    await Effect.runPromise(driver.inputText("hello"));
    await Effect.runPromise(driver.pressKey("enter"));
    const shot = await Effect.runPromise(driver.takeScreenshot);
    expect(shot).toEqual(fakePng);
    await Effect.runPromise(driver.stopApp("com.example.demo"));

    expect(calls.some((c) => c.file === "open" && c.args.includes("-b"))).toBe(true);
    expect(calls.some((c) => c.file === "screencapture" && c.args.includes("77"))).toBe(true);
    expect(
      calls.some((c) => c.file === "osascript" && c.args.join(" ").includes("keyCode(36)")),
    ).toBe(true);
    expect(
      calls.some((c) => c.file === "osascript" && c.args.join(" ").includes("CGEventPost")),
    ).toBe(true);
  });

  test("supports Appium Mac2 W3C fallback", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const driver = await Effect.runPromise(
      createMacOSDriver({
        bundleId: "com.example.demo",
        engine: "appium-mac2",
        appiumUrl: "http://127.0.0.1:4723",
        fetchFn: async (url, init) => {
          const method = init?.method ?? "GET";
          requests.push({ url, method });
          if (url.endsWith("/session") && method === "POST") {
            return jsonResponse({ value: { sessionId: "mac-s1" } });
          }
          if (url.endsWith("/source")) {
            return jsonResponse({
              value: `<AppiumAUT><XCUIElementTypeWindow type="XCUIElementTypeWindow" x="0" y="0" width="800" height="600"/></AppiumAUT>`,
            });
          }
          if (url.endsWith("/screenshot")) {
            return jsonResponse({ value: Buffer.from("png").toString("base64") });
          }
          return jsonResponse({ value: null });
        },
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.driverType).toBe("appium-mac2");
    expect(await Effect.runPromise(driver.dumpHierarchy)).toContain("XCUIElementTypeWindow");
    await Effect.runPromise(driver.tapAtCoordinate(10, 20));
    await Effect.runPromise(driver.inputText("hi"));
    expect((await Effect.runPromise(driver.takeScreenshot)).length).toBeGreaterThan(0);
    await Effect.runPromise(driver.killApp(""));

    expect(requests.some((r) => r.url.endsWith("/session/mac-s1/actions"))).toBe(true);
    expect(requests.some((r) => r.method === "DELETE" && r.url.endsWith("/session/mac-s1"))).toBe(
      true,
    );
  });

  test.skipIf(process.platform !== "darwin")(
    "live macOS JXA dumpHierarchy and screencapture smoke check",
    async () => {
      const driver = await Effect.runPromise(createMacOSDriver({ appName: "Finder", maxDepth: 2 }));
      const dumpOutcome = await Effect.runPromise(Effect.result(driver.dumpHierarchy));
      const dumpOk = Result.isSuccess(dumpOutcome);
      const dumpSummary = dumpOk ? parseMacOSAXTree(dumpOutcome.success) : undefined;
      const dumpErr = dumpOk ? "" : dumpOutcome.failure.message;
      const dumpPermissionDenied =
        /Accessibility permission|Automation permission|not allowed assistive access|-1719|-25211|-1743/i.test(
          dumpErr,
        );
      expect(dumpOk || dumpPermissionDenied).toBe(true);
      expect(dumpOk ? dumpSummary?.elementType : dumpErr).toEqual(
        dumpOk ? "AXApplication" : expect.stringContaining("System Settings"),
      );
      expect(dumpOk ? dumpSummary?.text : "ok").toBe(dumpOk ? "Finder" : "ok");

      const shotOutcome = await Effect.runPromise(Effect.result(driver.takeScreenshot));
      const shotOk = Result.isSuccess(shotOutcome);
      const shotErr = shotOk ? "" : shotOutcome.failure.message;
      const shotPermissionDenied =
        /Screen Recording permission|could not create image from display/i.test(shotErr);
      expect(shotOk || shotPermissionDenied).toBe(true);
      expect(shotOk ? shotOutcome.success.slice(0, 4) : shotErr).toEqual(
        shotOk
          ? new Uint8Array([0x89, 0x50, 0x4e, 0x47])
          : expect.stringContaining("System Settings"),
      );
    },
  );
});

describe("Windows driver & UIA tree parser", () => {
  test("parses PowerShell UI Automation JSON tree", () => {
    const raw = JSON.stringify({
      AutomationId: "main-win",
      Name: "Notepad",
      ControlType: "ControlType.Window",
      BoundingRectangle: { x: 0, y: 0, width: 1280, height: 720 },
      IsEnabled: true,
      IsOffscreen: false,
      Children: [
        {
          AutomationId: "editor",
          Name: "Text Editor",
          ControlType: "ControlType.Edit",
          BoundingRectangle: "10, 40, 1200, 600",
          IsEnabled: true,
          IsOffscreen: false,
          HasKeyboardFocus: true,
          ValuePattern: "Hello Windows",
        },
        {
          AutomationId: "hidden-btn",
          Name: "Offscreen",
          ControlType: "ControlType.Button",
          BoundingRectangle: { x: 0, y: 0, width: 100, height: 30 },
          IsEnabled: false,
          IsOffscreen: true,
        },
      ],
    });
    const tree = parseWindowsUIATree(raw);
    expect(tree.id).toBe("main-win");
    expect(tree.elementType).toBe("Window");
    expect(tree.bounds).toEqual({ x: 0, y: 0, width: 1280, height: 720 });
    const editor = tree.children?.[0];
    expect(editor?.value).toBe("Hello Windows");
    expect(editor?.editable).toBe(true);
    expect(editor?.focused).toBe(true);
    const hidden = tree.children?.[1];
    expect(hidden?.visible).toBe(false);
    expect(hidden?.enabled).toBe(false);
  });

  test("executes PowerShell UIA launch, invoke, value, sendKeys, and screenshot", async () => {
    const scripts: string[] = [];
    const uiaJson = JSON.stringify({
      AutomationId: "win",
      Name: "Notepad",
      ControlType: "ControlType.Window",
      BoundingRectangle: { x: 0, y: 0, width: 1600, height: 900 },
      IsEnabled: true,
      IsOffscreen: false,
    });
    const pngBase64 = Buffer.from([137, 80, 78, 71]).toString("base64");
    const driver = await Effect.runPromise(
      createWindowsDriver({
        appPath: "C:\\Windows\\notepad.exe",
        windowTitle: "Notepad",
        shellBinary: "powershell.exe",
        runner: async (_file, args) => {
          const cmd = args[args.length - 1] ?? "";
          scripts.push(cmd);
          if (cmd.includes("Walk-Uia")) return uiaJson;
          if (cmd.includes("CopyFromScreen")) return pngBase64;
          return "";
        },
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.platform).toBe("windows");
    expect(info.driverType).toBe("windows-uia");

    await Effect.runPromise(driver.launchApp("notepad"));
    expect(await Effect.runPromise(driver.dumpHierarchy)).toBe(uiaJson);
    await Effect.runPromise(driver.tapAtCoordinate(50, 80));
    await Effect.runPromise(driver.inputText("test value"));
    await Effect.runPromise(driver.pressKey("enter"));
    const shot = await Effect.runPromise(driver.takeScreenshot);
    expect(shot).toEqual(new Uint8Array([137, 80, 78, 71]));

    expect(scripts.some((s) => s.includes("Start-Process"))).toBe(true);
    expect(scripts.some((s) => s.includes("InvokePattern"))).toBe(true);
    expect(scripts.some((s) => s.includes("ValuePattern"))).toBe(true);
    expect(scripts.some((s) => s.includes("{ENTER}"))).toBe(true);
  });

  test("supports WinAppDriver W3C fallback", async () => {
    const requests: string[] = [];
    const driver = await Effect.runPromise(
      createWindowsDriver({
        appId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
        engine: "winappdriver",
        appiumUrl: "http://127.0.0.1:4723",
        fetchFn: async (url, init) => {
          requests.push(`${init?.method ?? "GET"} ${url}`);
          if (url.endsWith("/session") && init?.method === "POST") {
            return jsonResponse({ sessionId: "win-s1" });
          }
          if (url.endsWith("/source")) {
            return jsonResponse({
              value: `<Window AutomationId="calc" Name="Calculator" x="0" y="0" width="400" height="600" IsEnabled="true" IsOffscreen="false"/>`,
            });
          }
          return jsonResponse({ value: null });
        },
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.driverType).toBe("winappdriver");
    const xml = await Effect.runPromise(driver.dumpHierarchy);
    expect(parseWindowsUIATree(xml).id).toBe("calc");
    await Effect.runPromise(driver.tapAtCoordinate(100, 120));
    await Effect.runPromise(driver.killApp(""));
    expect(
      requests.some((r) => r.includes("POST http://127.0.0.1:4723/session/win-s1/actions")),
    ).toBe(true);
  });
});

describe("D-pad spatial focus & Android TV driver", () => {
  test("detects Android TV devices from build characteristics and leanback feature", () => {
    expect(isAndroidTvProperties("tv,nosdcard", "")).toBe(true);
    expect(isAndroidTvProperties("default", "feature:android.software.leanback\n")).toBe(true);
    expect(isAndroidTvProperties("phone", "feature:android.hardware.touchscreen\n")).toBe(false);
  });

  test("chooses dominant D-pad direction and navigates focus to target", async () => {
    expect(chooseDpadDirection({ x: 0, y: 0, width: 100, height: 100 }, 300, 50)).toBe("right");
    expect(chooseDpadDirection({ x: 200, y: 200, width: 100, height: 100 }, 250, 20)).toBe("up");
    expect(chooseDpadDirection({ x: 0, y: 0, width: 100, height: 100 }, 52, 48)).toBeNull();

    const focusPositions = [
      { id: "c0", bounds: { x: 0, y: 0, width: 100, height: 100 } },
      { id: "c1", bounds: { x: 200, y: 0, width: 100, height: 100 } },
      { id: "c2", bounds: { x: 400, y: 0, width: 100, height: 100 } },
    ];
    let idx = 0;
    const moves: string[] = [];
    let selected = false;

    const makeTree = (): Element => {
      const f = focusPositions[idx] ?? focusPositions[0];
      return {
        elementType: "FrameLayout",
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        children: f ? [{ id: f.id, bounds: f.bounds, focused: true }] : [],
      };
    };

    const result = await navigateFocusAndSelect(
      {
        dumpTree: async () => makeTree(),
        move: async (dir) => {
          moves.push(dir);
          if (dir === "right" && idx < focusPositions.length - 1) idx++;
        },
        select: async () => {
          selected = true;
        },
      },
      450,
      50,
    );

    expect(result).toEqual({ steps: 2, reached: true });
    expect(moves).toEqual(["right", "right"]);
    expect(selected).toBe(true);
    expect(findFocusedElement(makeTree())?.id).toBe("c2");

    idx = 0;
    const matched = await focusUntilMatch(
      {
        dumpTree: async () => makeTree(),
        move: async () => {
          if (idx < focusPositions.length - 1) idx++;
        },
      },
      "right",
      (el) => el.id === "c1",
    );
    expect(matched?.id).toBe("c1");
  });

  test("Android TV driver dispatches D-pad hardware keys and leanback launch", async () => {
    const adbCalls: string[][] = [];
    let focusedIdx = 0;
    const buildXml = () => {
      const x0 = focusedIdx === 0;
      const x1 = focusedIdx === 1;
      return `<hierarchy rotation="0"><node index="0" bounds="[0,0][1920,1080]" class="android.widget.FrameLayout"><node index="0" resource-id="card-0" bounds="[0,0][200,200]" focused="${x0}" clickable="true"/><node index="1" resource-id="card-1" bounds="[300,0][500,200]" focused="${x1}" clickable="true"/></node></hierarchy>`;
    };

    const driver = await Effect.runPromise(
      createAndroidTvDriver({
        serial: "emulator-5554",
        packageName: "com.example.tv",
        adbPath: () => "/usr/bin/adb",
        adbCommand: (_file, args) => {
          adbCalls.push(args);
          if (args.includes("uiautomator")) return buildXml();
          if (args.includes("KEYCODE_DPAD_RIGHT")) focusedIdx = 1;
          return "";
        },
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.platform).toBe("android-tv");
    expect(info.driverType).toBe("android-tv");

    await Effect.runPromise(driver.launchApp("com.example.tv"));
    await Effect.runPromise(driver.tapAtCoordinate(400, 100));
    await Effect.runPromise(driver.pressHardwareKey?.("playPause") ?? Effect.void);
    await Effect.runPromise(driver.back);

    expect(adbCalls.some((a) => a.includes("android.intent.category.LEANBACK_LAUNCHER"))).toBe(
      true,
    );
    expect(adbCalls.some((a) => a.includes("KEYCODE_DPAD_RIGHT"))).toBe(true);
    expect(adbCalls.some((a) => a.includes("KEYCODE_DPAD_CENTER"))).toBe(true);
    expect(adbCalls.some((a) => a.includes("KEYCODE_MEDIA_PLAY_PAUSE"))).toBe(true);
    expect(adbCalls.some((a) => a.includes("KEYCODE_BACK"))).toBe(true);
  });
});

describe("tvOS discovery & driver", () => {
  test("filters tvOS runtimes from simctl JSON output", () => {
    const json = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
          { udid: "IOS-1", name: "iPhone 16", state: "Booted", isAvailable: true },
        ],
        "com.apple.CoreSimulator.SimRuntime.tvOS-18-0": [
          { udid: "TV-1", name: "Apple TV 4K", state: "Booted", isAvailable: true },
          { udid: "TV-2", name: "Apple TV", state: "Shutdown", isAvailable: false },
        ],
      },
    });
    const tvSims = parseSimctlSimulatorsOutput(json, "tvOS");
    expect(tvSims).toHaveLength(2);
    expect(tvSims[0]?.udid).toBe("TV-1");
    expect(tvSims[0]?.runtime).toBe("tvOS.18.0");
    expect(tvSims[1]?.isAvailable).toBe(false);
  });

  test("executes simctl lifecycle, screenshots, and WDA Siri Remote commands", async () => {
    const cmdCalls: Array<{ file: string; args: string[] }> = [];
    const remoteButtons: string[] = [];
    const xml = `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" x="0" y="0" width="1920" height="1080"><XCUIElementTypeButton type="XCUIElementTypeButton" name="play" label="Play" x="100" y="100" width="200" height="100" focused="true" visible="true"/></XCUIElementTypeApplication></AppiumAUT>`;
    const driver = await Effect.runPromise(
      createTvOSDriver({
        bundleId: "com.example.tvos",
        udid: "TV-1",
        appPath: "/tmp/App.app",
        wdaUrl: "http://127.0.0.1:8100",
        runner: async (file, args) => {
          cmdCalls.push({ file, args });
          return "";
        },
        readFile: () => new Uint8Array([1, 2, 3]),
        fetchFn: async (url, init) => {
          if (url.endsWith("/session") && init?.method === "POST") {
            return jsonResponse({ value: { sessionId: "tv-s1" } });
          }
          if (url.endsWith("/wda/pressButton")) {
            const rawBody = typeof init?.body === "string" ? init.body : "{}";
            const parsed: unknown = JSON.parse(rawBody);
            if (isRecord(parsed) && typeof parsed["name"] === "string") {
              remoteButtons.push(parsed["name"]);
            }
            return jsonResponse({ value: null });
          }
          if (url.endsWith("/source")) {
            return jsonResponse({ value: xml });
          }
          return jsonResponse({ value: null });
        },
      }),
    );

    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.platform).toBe("tvos");
    expect(info.driverType).toBe("tvos-wda");

    await Effect.runPromise(driver.launchApp("com.example.tvos"));
    expect(await Effect.runPromise(driver.dumpHierarchy)).toContain("XCUIElementTypeButton");
    await Effect.runPromise(driver.tapAtCoordinate(200, 150));
    await Effect.runPromise(driver.pressKey("playPause"));
    await Effect.runPromise(driver.back);
    expect(await Effect.runPromise(driver.takeScreenshot)).toEqual(new Uint8Array([1, 2, 3]));
    await Effect.runPromise(driver.stopApp("com.example.tvos"));

    expect(cmdCalls.some((c) => c.args.includes("boot"))).toBe(true);
    expect(cmdCalls.some((c) => c.args.includes("install"))).toBe(true);
    expect(cmdCalls.some((c) => c.args.includes("launch"))).toBe(true);
    expect(cmdCalls.some((c) => c.args.includes("screenshot"))).toBe(true);
    expect(cmdCalls.some((c) => c.args.includes("terminate"))).toBe(true);
    expect(remoteButtons).toEqual(["select", "playPause", "menu"]);
  });

  test("simctl-only mode reports tvos-simctl driverType", async () => {
    const driver = await Effect.runPromise(
      createTvOSDriver({
        bundleId: "com.example.tvos",
        udid: "TV-1",
        engine: "simctl",
        runner: async () => "",
        readFile: () => new Uint8Array([9, 9]),
      }),
    );
    const info = await Effect.runPromise(driver.getDeviceInfo);
    expect(info.driverType).toBe("tvos-simctl");
  });
});

describe("config schema & buildLocalRuntime dispatch", () => {
  test("dispatches buildLocalMacOSRuntime, buildLocalWindowsRuntime, and buildLocalTvOSRuntime", async () => {
    const config = validateConfig({
      platforms: ["macos", "windows", "tvos", "android-tv"],
      apps: {
        macos: { bundleId: "com.apple.Calculator", engine: "jxa" },
        windows: { windowTitle: "Calculator", engine: "uia" },
        tvos: { bundleId: "com.example.tvos", udid: "TV-1", engine: "simctl" },
        "android-tv": { packageName: "com.example.tv", engine: "agent" },
      },
    });
    const identity = (p: string) => p;

    const mac = await buildLocalMacOSRuntime(config, identity);
    expect(mac?.runtime.metadata["platform"]).toBe("macos");
    await mac?.runtime.cleanup();

    const win = await buildLocalWindowsRuntime(config, identity);
    expect(win?.runtime.metadata["platform"]).toBe("windows");
    await win?.runtime.cleanup();

    const tvos = await buildLocalTvOSRuntime(config, null, identity);
    expect(tvos?.runtime.metadata["platform"]).toBe("tvos");
    await tvos?.runtime.cleanup();
  });

  test("discovers local desktop host on matching OS", () => {
    const macIds = discoverDevices(["macos"]).map((d) => d.id);
    const winIds = discoverDevices(["windows"]).map((d) => d.id);
    const expectMac = process.platform === "darwin" ? ["macos-local"] : [];
    const expectWin = process.platform === "win32" ? ["windows-local"] : [];
    expect(macIds).toEqual(expectMac);
    expect(winIds).toEqual(expectWin);
  });
});
