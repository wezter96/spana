import { describe, expect, test } from "bun:test";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { Effect } from "effect";
import { createPromiseApp } from "../api/app.js";
import { effectify } from "../api/effect-flow.js";
import { runEffectPromise } from "../effect/runtime.js";
import { DriverError } from "../errors.js";
import { createAndroidAgentDriver } from "../drivers/android-agent/driver.js";
import {
  androidDeviceControls,
  iosSimulatorControls,
  type HardwareKey,
} from "../drivers/device-controls.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { createUiAutomator2Driver } from "../drivers/uiautomator2/driver.js";
import { createWDADriver, type WDADriverOptions } from "../drivers/wda/driver.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  adbGetClipboard,
  adbPressHardwareKey,
  adbSendPushNotification,
  adbSetBattery,
  adbSetClipboard,
  adbSetLocation,
  adbSetStatusBar,
  adbShake,
  adbTriggerMemoryWarning,
  ANDROID_HARDWARE_KEY_MAP,
} from "./android.js";
import {
  getSimulatorClipboard,
  setSimulatorBattery,
  setSimulatorClipboard,
  setSimulatorStatusBar,
  shakeSimulator,
  triggerSimulatorMemoryWarning,
} from "./ios.js";

interface RecordedCall {
  file: string;
  args: string[];
  input?: string;
}

function createRecorder(handler?: (call: RecordedCall) => string) {
  const calls: RecordedCall[] = [];
  const command = (file: string, args: string[], input?: string): string => {
    const call: RecordedCall = input !== undefined ? { file, args, input } : { file, args };
    calls.push(call);
    return handler ? handler(call) : "OK";
  };
  return { calls, command, adbPath: () => "adb" };
}

function createStubDriver(overrides: Partial<RawDriverService> = {}): RawDriverService {
  return {
    dumpHierarchy: Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform: "android",
      deviceId: "emulator-5554",
      name: "Pixel",
      isEmulator: true,
      screenWidth: 1080,
      screenHeight: 2400,
      driverType: "android-agent",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "evaluate not stubbed" })),
    ...overrides,
  };
}

function readJsonRequestId(line: string): number {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed === "object" && parsed !== null && "id" in parsed) {
    const id = parsed["id"];
    if (typeof id === "number") return id;
  }
  return 1;
}

async function startMockAgentServer() {
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        socket.write(`${JSON.stringify({ id: readJsonRequestId(line), result: { ok: true } })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind mock agent server");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

async function startMockHttpDriverServer(
  onRequest: (method: string, path: string, body: string) => { status?: number; body: unknown },
) {
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const reply = onRequest(
        req.method ?? "GET",
        req.url ?? "/",
        Buffer.concat(chunks).toString("utf8"),
      );
      res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind mock HTTP server");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe("Android mobile simulation helpers", () => {
  test("adbSendPushNotification safely quotes special chars and broadcasts custom intents with extras", () => {
    const rec = createRecorder();
    adbSendPushNotification(
      "emulator-5554",
      {
        title: "It's $100; $(whoami)",
        body: "Line with 'quotes' & spaces",
        tag: "order-1",
        channel: "alerts",
        packageName: "com.example.app",
        intentAction: "com.example.app.PUSH",
        extras: {
          orderId: "abc '123'",
          count: 3,
          score: 4.5,
          urgent: true,
        },
      },
      rec,
    );

    expect(rec.calls).toEqual([
      {
        file: "adb",
        args: [
          "-s",
          "emulator-5554",
          "shell",
          "cmd",
          "notification",
          "post",
          "-t",
          "'It'\\''s $100; $(whoami)'",
          "'order-1'",
          "'Line with '\\''quotes'\\'' & spaces'",
        ],
      },
      {
        file: "adb",
        args: [
          "-s",
          "emulator-5554",
          "shell",
          "am",
          "broadcast",
          "-a",
          "com.example.app.PUSH",
          "-p",
          "com.example.app",
          "--es",
          "title",
          "'It'\\''s $100; $(whoami)'",
          "--es",
          "body",
          "'Line with '\\''quotes'\\'' & spaces'",
          "--es",
          "tag",
          "'order-1'",
          "--es",
          "channel",
          "'alerts'",
          "--es",
          "orderId",
          "'abc '\\''123'\\'''",
          "--ei",
          "count",
          "3",
          "--ef",
          "score",
          "4.5",
          "--ez",
          "urgent",
          "true",
        ],
      },
    ]);
  });

  test("adbSendPushNotification defaults tag and validates unsafe identifiers", () => {
    const rec = createRecorder();
    adbSendPushNotification("emulator-5554", { title: "", body: "Hello" }, rec);
    expect(rec.calls).toEqual([
      {
        file: "adb",
        args: ["-s", "emulator-5554", "shell", "cmd", "notification", "post", "'spana'", "'Hello'"],
      },
    ]);

    expect(() =>
      adbSendPushNotification(
        "emulator-5554",
        { title: "T", body: "B", intentAction: "bad action; id" },
        rec,
      ),
    ).toThrow("Invalid Android intent action");
    expect(() =>
      adbSendPushNotification(
        "emulator-5554",
        { title: "T", body: "B", intentAction: "com.test.PUSH", packageName: "bad;pkg" },
        rec,
      ),
    ).toThrow("Invalid Android package name");
    expect(() =>
      adbSendPushNotification(
        "emulator-5554",
        { title: "T", body: "B", intentAction: "com.test.PUSH", extras: { "bad key": "x" } },
        rec,
      ),
    ).toThrow("Invalid Android intent extra key");
  });

  test("adbSetLocation passes longitude before latitude and guards physical devices and KO replies", () => {
    const rec = createRecorder();
    adbSetLocation("emulator-5554", 59.3293, 18.0686, rec);
    expect(rec.calls).toEqual([
      { file: "adb", args: ["-s", "emulator-5554", "emu", "geo", "fix", "18.0686", "59.3293"] },
    ]);

    expect(() => adbSetLocation("R5CR12345", 59.3293, 18.0686, rec)).toThrow(
      "not supported on physical Android devices",
    );
    expect(() => adbSetLocation("emulator-5554", 91, 0, rec)).toThrow("Latitude");
    expect(() => adbSetLocation("emulator-5554", 0, -181, rec)).toThrow("Longitude");

    const koRec = createRecorder(() => "KO: invalid coordinates");
    expect(() => adbSetLocation("emulator-5554", 10, 20, koRec)).toThrow("KO: invalid coordinates");
  });

  test("adbSetBattery handles charging, discharging, level, and reset", () => {
    const rec = createRecorder();
    adbSetBattery("emulator-5554", { level: 75, charging: true }, rec);
    adbSetBattery("emulator-5554", { charging: false }, rec);
    adbSetBattery("emulator-5554", { reset: true }, rec);

    expect(rec.calls.map((c) => c.args)).toEqual([
      ["-s", "emulator-5554", "shell", "dumpsys", "battery", "set", "level", "75"],
      ["-s", "emulator-5554", "shell", "dumpsys", "battery", "set", "ac", "1"],
      ["-s", "emulator-5554", "shell", "dumpsys", "battery", "set", "status", "2"],
      ["-s", "emulator-5554", "shell", "dumpsys", "battery", "unplug"],
      ["-s", "emulator-5554", "shell", "dumpsys", "battery", "set", "status", "3"],
      ["-s", "emulator-5554", "shell", "dumpsys", "battery", "reset"],
    ]);

    expect(() => adbSetBattery("emulator-5554", { level: 120 }, rec)).toThrow("Battery level");
  });

  test("adbSetStatusBar applies demo mode overrides and resets cleanly", () => {
    const rec = createRecorder();
    adbSetStatusBar(
      "emulator-5554",
      { time: "09:41", wifiLevel: 3, batteryLevel: 100, notifications: false },
      rec,
    );
    adbSetStatusBar("emulator-5554", { reset: true }, rec);

    expect(rec.calls.map((c) => c.args)).toEqual([
      ["-s", "emulator-5554", "shell", "settings", "put", "global", "sysui_demo_allowed", "1"],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "broadcast",
        "-a",
        "com.android.systemui.demo",
        "-e",
        "command",
        "enter",
      ],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "broadcast",
        "-a",
        "com.android.systemui.demo",
        "-e",
        "command",
        "clock",
        "-e",
        "hhmm",
        "0941",
      ],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "broadcast",
        "-a",
        "com.android.systemui.demo",
        "-e",
        "command",
        "network",
        "-e",
        "wifi",
        "show",
        "-e",
        "level",
        "3",
      ],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "broadcast",
        "-a",
        "com.android.systemui.demo",
        "-e",
        "command",
        "battery",
        "-e",
        "level",
        "100",
        "-e",
        "plugged",
        "false",
      ],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "broadcast",
        "-a",
        "com.android.systemui.demo",
        "-e",
        "command",
        "notifications",
        "-e",
        "visible",
        "false",
      ],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "broadcast",
        "-a",
        "com.android.systemui.demo",
        "-e",
        "command",
        "exit",
      ],
    ]);

    expect(() => adbSetStatusBar("emulator-5554", { time: "25:99" }, rec)).toThrow(
      "Invalid status bar time",
    );
  });

  test("adbSetClipboard and adbGetClipboard use cmd clipboard with clipper fallback", () => {
    const primary = createRecorder((call) => (call.args.includes("get") ? "copied value\n" : "OK"));
    adbSetClipboard("emulator-5554", "it's copied", primary);
    expect(adbGetClipboard("emulator-5554", primary)).toBe("copied value");
    expect(primary.calls.map((c) => c.args)).toEqual([
      ["-s", "emulator-5554", "shell", "cmd", "clipboard", "set", "text", "'it'\\''s copied'"],
      ["-s", "emulator-5554", "shell", "cmd", "clipboard", "get"],
    ]);

    const fallback = createRecorder((call) => {
      if (call.args.includes("clipboard")) throw new Error("Unknown command: clipboard");
      if (call.args.includes("clipper.get"))
        return 'Broadcast completed: result=-1, data="clip-fb"';
      return "Broadcast completed";
    });
    adbSetClipboard("emulator-5554", "fallback text", fallback);
    expect(adbGetClipboard("emulator-5554", fallback)).toBe("clip-fb");
    expect(fallback.calls[1]?.args).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "am",
      "broadcast",
      "-a",
      "clipper.set",
      "-e",
      "text",
      "'fallback text'",
    ]);
  });

  test("adbShake pulses emulator accelerometer and triggers KEYCODE_MENU", () => {
    const emu = createRecorder();
    adbShake("emulator-5554", emu);
    expect(emu.calls.map((c) => c.args)).toEqual([
      ["-s", "emulator-5554", "emu", "sensor", "set", "acceleration", "0:9.81:25"],
      ["-s", "emulator-5554", "emu", "sensor", "set", "acceleration", "0:9.81:0"],
      ["-s", "emulator-5554", "shell", "input", "keyevent", "KEYCODE_MENU"],
    ]);

    const physical = createRecorder();
    adbShake("R5CR12345", physical);
    expect(physical.calls.map((c) => c.args)).toEqual([
      ["-s", "R5CR12345", "shell", "input", "keyevent", "KEYCODE_MENU"],
    ]);
  });

  test("adbTriggerMemoryWarning trims memory and validates package name", () => {
    const rec = createRecorder();
    adbTriggerMemoryWarning("emulator-5554", "com.example.app", rec);
    expect(rec.calls).toEqual([
      {
        file: "adb",
        args: [
          "-s",
          "emulator-5554",
          "shell",
          "am",
          "send-trim-memory",
          "com.example.app",
          "RUNNING_CRITICAL",
        ],
      },
    ]);
    expect(() => adbTriggerMemoryWarning("emulator-5554", "bad pkg", rec)).toThrow(
      "Invalid Android package name",
    );
  });

  test("adbPressHardwareKey maps every unified HardwareKey to its KEYCODE_*", () => {
    const expected: Record<HardwareKey, string> = {
      home: "KEYCODE_HOME",
      back: "KEYCODE_BACK",
      volumeUp: "KEYCODE_VOLUME_UP",
      volumeDown: "KEYCODE_VOLUME_DOWN",
      power: "KEYCODE_POWER",
      lock: "KEYCODE_SLEEP",
      appSwitch: "KEYCODE_APP_SWITCH",
      menu: "KEYCODE_MENU",
      dpadUp: "KEYCODE_DPAD_UP",
      dpadDown: "KEYCODE_DPAD_DOWN",
      dpadLeft: "KEYCODE_DPAD_LEFT",
      dpadRight: "KEYCODE_DPAD_RIGHT",
      dpadCenter: "KEYCODE_DPAD_CENTER",
      playPause: "KEYCODE_MEDIA_PLAY_PAUSE",
    };

    const rec = createRecorder();
    const keys: readonly HardwareKey[] = [
      "home",
      "back",
      "volumeUp",
      "volumeDown",
      "power",
      "lock",
      "appSwitch",
      "menu",
      "dpadUp",
      "dpadDown",
      "dpadLeft",
      "dpadRight",
      "dpadCenter",
      "playPause",
    ];
    expect(Object.keys(expected).toSorted()).toEqual(
      Object.keys(ANDROID_HARDWARE_KEY_MAP).toSorted(),
    );
    for (const key of keys) {
      adbPressHardwareKey("emulator-5554", key, rec);
    }

    expect(rec.calls.map((c) => c.args)).toEqual(
      keys.map((key) => ["-s", "emulator-5554", "shell", "input", "keyevent", expected[key]]),
    );
  });
});

describe("iOS simulator mobile simulation helpers", () => {
  test("setSimulatorStatusBar overrides indicators, ignores empty opts, and clears on reset", () => {
    const rec = createRecorder();
    setSimulatorStatusBar(
      "SIM-UDID",
      { time: "09:41", wifiLevel: 3, batteryLevel: 88, notifications: true },
      rec,
    );
    setSimulatorStatusBar("SIM-UDID", {}, rec);
    setSimulatorStatusBar("SIM-UDID", { reset: true }, rec);

    expect(rec.calls).toEqual([
      {
        file: "xcrun",
        args: [
          "simctl",
          "status_bar",
          "SIM-UDID",
          "override",
          "--time",
          "09:41",
          "--wifiBars",
          "3",
          "--batteryLevel",
          "88",
        ],
      },
      { file: "xcrun", args: ["simctl", "status_bar", "SIM-UDID", "clear"] },
    ]);
  });

  test("setSimulatorBattery maps charging/charged/discharging and reset", () => {
    const rec = createRecorder();
    setSimulatorBattery("SIM-UDID", { level: 55, charging: true }, rec);
    setSimulatorBattery("SIM-UDID", { level: 100, charging: true }, rec);
    setSimulatorBattery("SIM-UDID", { charging: false }, rec);
    setSimulatorBattery("SIM-UDID", { reset: true }, rec);

    expect(rec.calls.map((c) => [c.file].concat(c.args))).toEqual([
      [
        "xcrun",
        "simctl",
        "status_bar",
        "SIM-UDID",
        "override",
        "--batteryLevel",
        "55",
        "--batteryState",
        "charging",
      ],
      [
        "xcrun",
        "simctl",
        "status_bar",
        "SIM-UDID",
        "override",
        "--batteryLevel",
        "100",
        "--batteryState",
        "charged",
      ],
      ["xcrun", "simctl", "status_bar", "SIM-UDID", "override", "--batteryState", "discharging"],
      ["xcrun", "simctl", "status_bar", "SIM-UDID", "clear"],
    ]);
  });

  test("setSimulatorClipboard, getSimulatorClipboard, shakeSimulator, triggerSimulatorMemoryWarning", () => {
    const rec = createRecorder((call) => (call.args.includes("pbpaste") ? "ios-paste" : ""));
    setSimulatorClipboard("SIM-UDID", "hello ios", rec);
    expect(getSimulatorClipboard("SIM-UDID", rec)).toBe("ios-paste");
    shakeSimulator("SIM-UDID", rec);
    triggerSimulatorMemoryWarning("SIM-UDID", "com.example.app", rec);

    expect(rec.calls).toEqual([
      { file: "xcrun", args: ["simctl", "pbcopy", "SIM-UDID"], input: "hello ios" },
      { file: "xcrun", args: ["simctl", "pbpaste", "SIM-UDID"] },
      {
        file: "xcrun",
        args: ["simctl", "notify_post", "SIM-UDID", "com.apple.UIKit.simulatorShake"],
      },
      {
        file: "xcrun",
        args: ["simctl", "notify_post", "SIM-UDID", "com.apple.UIKit.memoryWarning"],
      },
    ]);
  });
});

describe("device-controls, drivers, and app API wiring", () => {
  test("androidDeviceControls and iosSimulatorControls wire all new simulation methods", async () => {
    const androidRec = createRecorder((call) =>
      call.args.includes("get") ? "android-clip\n" : "OK",
    );
    const android = androidDeviceControls(
      "emulator-5554",
      androidRec.command,
      androidRec.adbPath,
      "com.example.app",
    );
    await runEffectPromise(
      android.sendPushNotification("com.example.app", {
        aps: { alert: { title: "Hi", body: "APNs shape" } },
      }),
    );
    await runEffectPromise(android.setGeolocation({ latitude: 1.5, longitude: 2.5 }));
    await runEffectPromise(android.setBattery({ level: 20, charging: false }));
    await runEffectPromise(android.setStatusBar({ time: "12:00" }));
    await runEffectPromise(android.setClipboard("hello"));
    expect(await runEffectPromise(android.getClipboard())).toBe("android-clip");
    await runEffectPromise(android.shake());
    await runEffectPromise(android.triggerMemoryWarning());
    await runEffectPromise(android.pressHardwareKey("appSwitch"));

    expect(
      await rejectionOf(
        runEffectPromise(
          androidDeviceControls(
            "emulator-5554",
            androidRec.command,
            androidRec.adbPath,
          ).triggerMemoryWarning(),
        ),
      ),
    ).toContain("package name");

    const iosRec = createRecorder((call) => (call.args.includes("pbpaste") ? "ios-clip" : ""));
    const ios = iosSimulatorControls("SIM-UDID", iosRec.command, "com.example.ios");
    await runEffectPromise(ios.setBattery({ level: 80, charging: true }));
    await runEffectPromise(ios.setStatusBar({ wifiLevel: 2 }));
    await runEffectPromise(ios.setClipboard("hi"));
    expect(await runEffectPromise(ios.getClipboard())).toBe("ios-clip");
    await runEffectPromise(ios.shake());
    await runEffectPromise(ios.triggerMemoryWarning());

    expect(
      await rejectionOf(runEffectPromise(iosSimulatorControls().setBattery({ level: 50 }))),
    ).toContain("not supported on physical iOS devices");
  });

  test("android-agent, uiautomator2, and wda drivers expose simulation methods and WDA pressHardwareKey works with HID fallback", async () => {
    const agentServer = await startMockAgentServer();
    const ui2Server = await startMockHttpDriverServer((_method, path) => {
      if (path === "/session") return { body: { sessionId: "ui2-1", value: {} } };
      return { body: { value: null } };
    });

    const wdaCalls: Array<{ path: string; body: string }> = [];
    let failNextButton = false;
    const wdaServer = await startMockHttpDriverServer((_method, path, body) => {
      wdaCalls.push({ path, body });
      if (path === "/session") return { body: { sessionId: "wda-1", value: {} } };
      if (path.endsWith("/wda/pressButton") && failNextButton) {
        failNextButton = false;
        return { status: 500, body: { value: { message: "button failed" } } };
      }
      return { body: { value: null } };
    });

    const hidButtons: string[] = [];
    const hidClient: NonNullable<WDADriverOptions["hidClient"]> = {
      isAlive: () => true,
      tap: async () => {},
      doubleTap: async () => {},
      longPress: async () => {},
      swipe: async () => {},
      pinch: async () => {},
      pressButton: async (name: string) => {
        hidButtons.push(name);
      },
      close: async () => {},
    };

    try {
      const agentDriver = await runEffectPromise(
        createAndroidAgentDriver(
          "127.0.0.1",
          agentServer.port,
          "emulator-5554",
          "com.example.app",
          {
            enableWebViewCdp: false,
          },
        ),
      );
      const ui2Driver = await runEffectPromise(
        createUiAutomator2Driver("127.0.0.1", ui2Server.port, "emulator-5554", "com.example.app", {
          enableWebViewCdp: false,
        }),
      );
      const wdaDriver = await runEffectPromise(
        createWDADriver("127.0.0.1", wdaServer.port, "com.example.ios", "SIM-UDID", 50, {
          hidClient,
          inputEngine: "wda",
          autoStartInspectorProxy: false,
        }),
      );

      for (const driver of [agentDriver, ui2Driver, wdaDriver]) {
        expect(typeof driver.sendPushNotification).toBe("function");
        expect(typeof driver.setGeolocation).toBe("function");
        expect(typeof driver.setBattery).toBe("function");
        expect(typeof driver.setStatusBar).toBe("function");
        expect(typeof driver.setClipboard).toBe("function");
        expect(typeof driver.getClipboard).toBe("function");
        expect(typeof driver.shake).toBe("function");
        expect(typeof driver.triggerMemoryWarning).toBe("function");
        expect(typeof driver.pressHardwareKey).toBe("function");
      }

      if (!wdaDriver.pressHardwareKey) throw new Error("wdaDriver.pressHardwareKey missing");
      await runEffectPromise(wdaDriver.pressHardwareKey("home"));
      await runEffectPromise(wdaDriver.pressHardwareKey("volumeUp"));
      await runEffectPromise(wdaDriver.pressHardwareKey("volumeDown"));
      await runEffectPromise(wdaDriver.pressHardwareKey("lock"));
      failNextButton = true;
      await runEffectPromise(wdaDriver.pressHardwareKey("volumeUp"));

      const buttonPayloads = wdaCalls
        .filter((call) => call.path === "/session/wda-1/wda/pressButton")
        .map((call) => JSON.parse(call.body));
      expect(buttonPayloads).toEqual([
        { name: "home" },
        { name: "volumeUp" },
        { name: "volumeDown" },
        { name: "volumeUp" },
      ]);
      expect(hidButtons).toEqual(["lock", "volumeup"]);

      expect(await rejectionOf(runEffectPromise(wdaDriver.pressHardwareKey("menu")))).toContain(
        'Hardware key "menu" is not supported on iOS',
      );
    } finally {
      await Promise.all([agentServer.close(), ui2Server.close(), wdaServer.close()]);
    }
  });

  test("PromiseApp and effectify propagate all new mobile simulation methods", async () => {
    const events: unknown[] = [];
    const driver = createStubDriver({
      sendPushNotification: (appId, payload) => {
        events.push(["push", appId, payload]);
        return Effect.void;
      },
      setGeolocation: (point) => {
        events.push(["geo", point]);
        return Effect.void;
      },
      setBattery: (opts) => {
        events.push(["battery", opts]);
        return Effect.void;
      },
      setStatusBar: (opts) => {
        events.push(["statusBar", opts]);
        return Effect.void;
      },
      setClipboard: (text) => {
        events.push(["setClipboard", text]);
        return Effect.void;
      },
      getClipboard: () => {
        events.push(["getClipboard"]);
        return Effect.succeed("clip");
      },
      shake: () => {
        events.push(["shake"]);
        return Effect.void;
      },
      triggerMemoryWarning: () => {
        events.push(["memoryWarning"]);
        return Effect.void;
      },
      pressHardwareKey: (key) => {
        events.push(["hardwareKey", key]);
        return Effect.void;
      },
    });

    const app = createPromiseApp(
      driver,
      "com.example.app",
      { parse: () => ({ bounds: { x: 0, y: 0, width: 0, height: 0 }, children: [] }) },
      undefined,
      { platform: "android" },
    );
    await app.sendPushNotification({ title: "Hi", body: "World" });
    await app.setGeolocation({ latitude: 59.33, longitude: 18.06 });
    await app.setBattery({ level: 42, charging: true });
    await app.setStatusBar({ time: "09:41", wifiLevel: 4 });
    await app.setClipboard("hello");
    expect(await app.getClipboard()).toBe("clip");
    await app.shake();
    await app.triggerMemoryWarning();
    await app.pressHardwareKey("playPause");

    const effApp = effectify(app);
    await runEffectPromise(effApp.setBattery({ reset: true }));
    await runEffectPromise(effApp.setStatusBar({ reset: true }));
    await runEffectPromise(effApp.shake());
    await runEffectPromise(effApp.triggerMemoryWarning());
    await runEffectPromise(effApp.pressHardwareKey("dpadCenter"));

    expect(events).toEqual([
      ["push", "com.example.app", { title: "Hi", body: "World" }],
      ["geo", { latitude: 59.33, longitude: 18.06 }],
      ["battery", { level: 42, charging: true }],
      ["statusBar", { time: "09:41", wifiLevel: 4 }],
      ["setClipboard", "hello"],
      ["getClipboard"],
      ["shake"],
      ["memoryWarning"],
      ["hardwareKey", "playPause"],
      ["battery", { reset: true }],
      ["statusBar", { reset: true }],
      ["shake"],
      ["memoryWarning"],
      ["hardwareKey", "dpadCenter"],
    ]);
  });
});
