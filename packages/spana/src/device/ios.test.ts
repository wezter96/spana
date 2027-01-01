import { describe, expect, test } from "bun:test";
import {
  getSimulatorClipboard,
  pfctlSetThrottle,
  startIproxy,
  parseDevicectlPhysicalDevices,
  parseSimctlSimulatorsOutput,
  setSimulatorBattery,
  setSimulatorClipboard,
  setSimulatorStatusBar,
  shakeSimulator,
  triggerSimulatorMemoryWarning,
  type SimctlCommandDeps,
} from "./ios.js";

interface CommandCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly input?: string;
}

function commandRecorder(result = "") {
  const calls: CommandCall[] = [];
  const deps: SimctlCommandDeps = {
    command: (file, args, input) => {
      calls.push({ file, args: [...args], ...(input === undefined ? {} : { input }) });
      return result;
    },
  };
  return { calls, deps };
}

describe("parseSimctlSimulatorsOutput", () => {
  test("parses runtimes exactly, filters case-insensitively, and preserves availability defaults", () => {
    const output = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
          { udid: "IOS-1", name: "iPhone 16", state: "Booted", isAvailable: true },
          { udid: "IOS-2", name: "iPhone SE", state: "Shutdown" },
        ],
        "com.apple.CoreSimulator.SimRuntime.tvOS-18-1": [
          { udid: "TV-1", name: "Apple TV", state: "Booted", isAvailable: false },
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
          { udid: "W-1", name: "Watch", state: "Shutdown", isAvailable: true },
        ],
      },
    });

    expect(parseSimctlSimulatorsOutput(output, "tvos")).toEqual([
      {
        udid: "TV-1",
        name: "Apple TV",
        state: "Booted",
        runtime: "tvOS.18.1",
        isAvailable: false,
      },
    ]);
    expect(parseSimctlSimulatorsOutput(output, "IOS")).toEqual([
      {
        udid: "IOS-1",
        name: "iPhone 16",
        state: "Booted",
        runtime: "iOS.18.0",
        isAvailable: true,
      },
      {
        udid: "IOS-2",
        name: "iPhone SE",
        state: "Shutdown",
        runtime: "iOS.18.0",
        isAvailable: true,
      },
    ]);
    expect(parseSimctlSimulatorsOutput(output)).toHaveLength(4);
  });

  test("returns an empty list for malformed JSON, wrong shapes, and missing device maps", () => {
    expect(parseSimctlSimulatorsOutput("not json")).toEqual([]);
    expect(parseSimctlSimulatorsOutput("{}")).toEqual([]);
    expect(parseSimctlSimulatorsOutput('{"devices":[]}')).toEqual([]);
    expect(parseSimctlSimulatorsOutput('{"devices":{"runtime":"bad"}}')).toEqual([]);
    expect(
      parseSimctlSimulatorsOutput(
        JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
              { name: "Missing identifier", state: "Shutdown", isAvailable: true },
              { udid: "   ", name: "Blank identifier", state: "Shutdown", isAvailable: true },
            ],
          },
        }),
      ),
    ).toEqual([]);
  });
});

describe("parseDevicectlPhysicalDevices", () => {
  test("keeps only connected physical iPhones and iPads with exact fallback fields", () => {
    const devices = parseDevicectlPhysicalDevices({
      result: {
        devices: [
          {
            identifier: "identifier-iphone",
            hardwareProperties: { deviceType: "iPhone", reality: "physical" },
            connectionProperties: { transportType: "wired", tunnelState: "connected" },
            deviceProperties: { name: "Work iPhone" },
          },
          {
            identifier: "identifier-ipad",
            hardwareProperties: { deviceType: "iPad", udid: "hardware-ipad" },
            connectionProperties: { transportType: "Wi-Fi", tunnelState: "connected" },
          },
          {
            identifier: "simulated",
            hardwareProperties: { deviceType: "iPhone", reality: "simulated", udid: "sim" },
            connectionProperties: { transportType: "wired", tunnelState: "connected" },
          },
          {
            identifier: "same-machine",
            hardwareProperties: { deviceType: "iPhone", udid: "same" },
            connectionProperties: { transportType: "sameMachine", tunnelState: "connected" },
          },
          {
            identifier: "disconnected",
            hardwareProperties: { deviceType: "iPhone", udid: "offline" },
            connectionProperties: { transportType: "wired", tunnelState: "disconnected" },
          },
          {
            identifier: "mac",
            hardwareProperties: { deviceType: "MacBookPro", udid: "mac" },
            connectionProperties: { transportType: "wired", tunnelState: "connected" },
          },
        ],
      },
    });

    expect(devices).toEqual([
      { udid: "identifier-iphone", name: "Work iPhone", connectionType: "USB" },
      { udid: "hardware-ipad", name: "Unknown", connectionType: "Wi-Fi" },
    ]);
    expect(parseDevicectlPhysicalDevices({})).toEqual([]);
    expect(parseDevicectlPhysicalDevices({ result: {} })).toEqual([]);
    expect(
      parseDevicectlPhysicalDevices({
        result: {
          devices: [
            {
              hardwareProperties: { deviceType: "iPhone" },
              connectionProperties: { transportType: "wired", tunnelState: "connected" },
            },
            {
              identifier: "   ",
              hardwareProperties: { deviceType: "iPhone" },
              connectionProperties: { transportType: "wired", tunnelState: "connected" },
            },
          ],
        },
      }),
    ).toEqual([]);
  });
});

describe("physical device and host-network input validation", () => {
  test("rejects invalid iproxy ports and empty device ids before probing host tools", () => {
    const cases: Array<[string, number, number]> = [
      ["", 8100, 8100],
      ["device", Number.NaN, 8100],
      ["device", 0, 8100],
      ["device", 65_536, 8100],
      ["device", 8100.5, 8100],
      ["device", 8100, Number.POSITIVE_INFINITY],
      ["device", 8100, -1],
    ];
    for (const [udid, localPort, devicePort] of cases) {
      expect(() => startIproxy(udid, localPort, devicePort)).toThrow(RangeError);
    }
  });

  test("accepts zero bandwidth as unlimited while applying latency-only throttling", () => {
    const { calls, deps } = commandRecorder();
    pfctlSetThrottle(0, 50, deps);
    expect(calls).toEqual([
      {
        file: "sudo",
        args: ["dnctl", "pipe", "1", "config", "bw", "0Kbit/s", "delay", "50ms"],
      },
      {
        file: "sudo",
        args: ["pfctl", "-a", "com.spana.network", "-f", "-"],
        input: "dummynet out all pipe 1\n",
      },
      { file: "sudo", args: ["pfctl", "-e"] },
    ]);
  });

  test("rejects non-finite or negative host throttling values before invoking sudo", () => {
    const cases: Array<[number, number]> = [
      [Number.NaN, 0],
      [Number.POSITIVE_INFINITY, 0],
      [-1, 0],
      [100, Number.NaN],
      [100, Number.POSITIVE_INFINITY],
      [100, -1],
    ];
    for (const [throughputKbps, delayMs] of cases) {
      expect(() => pfctlSetThrottle(throughputKbps, delayMs)).toThrow(RangeError);
    }
  });
});

describe("simctl command construction", () => {
  test("builds exact status bar override and clear commands with rounded values", () => {
    const { calls, deps } = commandRecorder();
    setSimulatorStatusBar("SIM-1", { time: "9:41", wifiLevel: 2.6, batteryLevel: 80.4 }, deps);
    expect(calls).toEqual([
      {
        file: "xcrun",
        args: [
          "simctl",
          "status_bar",
          "SIM-1",
          "override",
          "--time",
          "9:41",
          "--wifiBars",
          "3",
          "--batteryLevel",
          "80",
        ],
      },
    ]);

    const reset = commandRecorder();
    setSimulatorStatusBar("SIM-1", { reset: true, time: "ignored" }, reset.deps);
    expect(reset.calls).toEqual([
      { file: "xcrun", args: ["simctl", "status_bar", "SIM-1", "clear"] },
    ]);

    const noop = commandRecorder();
    setSimulatorStatusBar("SIM-1", {}, noop.deps);
    expect(noop.calls).toEqual([]);
  });

  test("rejects non-finite and out-of-range simulator values before running xcrun", () => {
    const wifi = commandRecorder();
    expect(() => setSimulatorStatusBar("SIM-1", { wifiLevel: 4 }, wifi.deps)).toThrow(
      "Wi-Fi level must be a finite number between 0 and 3 (got 4)",
    );
    expect(wifi.calls).toEqual([]);

    const battery = commandRecorder();
    expect(() => setSimulatorBattery("SIM-1", { level: Number.NaN }, battery.deps)).toThrow(
      "Battery level must be a finite number between 0 and 100 (got NaN)",
    );
    expect(battery.calls).toEqual([]);
  });

  test("maps battery charging state exactly, including charged at 100 percent", () => {
    const { calls, deps } = commandRecorder();
    setSimulatorBattery("SIM-1", { level: 100, charging: true }, deps);
    setSimulatorBattery("SIM-1", { level: 99.5, charging: true }, deps);
    setSimulatorBattery("SIM-1", { charging: true }, deps);
    setSimulatorBattery("SIM-1", { level: 100, charging: false }, deps);
    setSimulatorBattery("SIM-1", { reset: true, level: 10 }, deps);

    expect(calls).toEqual([
      {
        file: "xcrun",
        args: [
          "simctl",
          "status_bar",
          "SIM-1",
          "override",
          "--batteryLevel",
          "100",
          "--batteryState",
          "charged",
        ],
      },
      {
        file: "xcrun",
        args: [
          "simctl",
          "status_bar",
          "SIM-1",
          "override",
          "--batteryLevel",
          "100",
          "--batteryState",
          "charged",
        ],
      },
      {
        file: "xcrun",
        args: ["simctl", "status_bar", "SIM-1", "override", "--batteryState", "charging"],
      },
      {
        file: "xcrun",
        args: [
          "simctl",
          "status_bar",
          "SIM-1",
          "override",
          "--batteryLevel",
          "100",
          "--batteryState",
          "discharging",
        ],
      },
      { file: "xcrun", args: ["simctl", "status_bar", "SIM-1", "clear"] },
    ]);
  });

  test("passes clipboard stdin and exact notification commands without mutation", () => {
    const paste = commandRecorder("clipboard text");
    setSimulatorClipboard("SIM-1", "hello\nworld", paste.deps);
    expect(paste.calls).toEqual([
      { file: "xcrun", args: ["simctl", "pbcopy", "SIM-1"], input: "hello\nworld" },
    ]);
    expect(getSimulatorClipboard("SIM-1", paste.deps)).toBe("clipboard text");
    expect(paste.calls[1]).toEqual({ file: "xcrun", args: ["simctl", "pbpaste", "SIM-1"] });

    const notify = commandRecorder();
    shakeSimulator("SIM-1", notify.deps);
    triggerSimulatorMemoryWarning("SIM-1", "com.acme.app", notify.deps);
    expect(notify.calls).toEqual([
      {
        file: "xcrun",
        args: ["simctl", "notify_post", "SIM-1", "com.apple.UIKit.simulatorShake"],
      },
      {
        file: "xcrun",
        args: ["simctl", "notify_post", "SIM-1", "com.apple.UIKit.memoryWarning"],
      },
    ]);
  });
});
