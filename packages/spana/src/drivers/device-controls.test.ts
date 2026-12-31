import { runEffectPromise } from "../effect/runtime.js";
import { expect, test } from "bun:test";
import fc from "fast-check";
import { androidDeviceControls, deviceEffect, iosSimulatorControls } from "./device-controls.js";
import { rejectionOf } from "../testing/rejection-of.js";

test("Android device controls target the selected emulator and application", async () => {
  const calls: string[][] = [];
  const android = androidDeviceControls(
    "emulator-5556",
    (command, args) => {
      calls.push([command, ...args]);
      return "OK";
    },
    () => "adb",
  );
  await runEffectPromise(android.setGeolocation({ latitude: -20.5, longitude: 45.7 }));
  await runEffectPromise(
    android.setPermission("com.example.app", "android.permission.CAMERA", "grant"),
  );
  await runEffectPromise(android.simulateBiometric({ type: "fingerprint", fingerId: 4 }));
  expect(calls).toEqual([
    ["adb", "-s", "emulator-5556", "emu", "geo", "fix", "45.7", "-20.5"],
    [
      "adb",
      "-s",
      "emulator-5556",
      "shell",
      "pm",
      "grant",
      "com.example.app",
      "android.permission.CAMERA",
    ],
    ["adb", "-s", "emulator-5556", "emu", "finger", "touch", "4"],
  ]);
});

test("iOS device controls send simulator-scoped permissions, biometrics, location and push", async () => {
  const calls: { cmd: string; args: string[]; input?: string | undefined }[] = [];
  const ios = iosSimulatorControls("device-id", (cmd, args, input) => {
    calls.push({ cmd, args, input });
    return "";
  });
  await runEffectPromise(ios.setGeolocation({ latitude: -2.5, longitude: 45.7 }));
  await runEffectPromise(ios.setPermission("com.example.app", "location", "deny"));
  await runEffectPromise(ios.setBiometricEnrollment(true));
  await runEffectPromise(ios.simulateBiometric({ type: "faceId", match: false }));
  await runEffectPromise(ios.sendPushNotification("com.example.app", { aps: { alert: "Test" } }));
  expect(calls.map((call) => [call.cmd, ...call.args])).toEqual([
    ["xcrun", "simctl", "location", "device-id", "set", "-2.5000000,45.7000000"],
    ["xcrun", "simctl", "privacy", "device-id", "revoke", "location", "com.example.app"],
    [
      "xcrun",
      "simctl",
      "spawn",
      "device-id",
      "notifyutil",
      "-s",
      "com.apple.BiometricKit.enrollmentChanged",
      "1",
    ],
    [
      "xcrun",
      "simctl",
      "spawn",
      "device-id",
      "notifyutil",
      "-p",
      "com.apple.BiometricKit.enrollmentChanged",
    ],
    [
      "xcrun",
      "simctl",
      "spawn",
      "device-id",
      "notifyutil",
      "-p",
      "com.apple.BiometricKit_Sim.pearl.nomatch",
    ],
    ["xcrun", "simctl", "push", "device-id", "com.example.app", "-"],
  ]);
  expect(JSON.parse(calls.at(-1)?.input ?? "{}")).toEqual({ aps: { alert: "Test" } });
  expect(
    await rejectionOf(
      runEffectPromise(iosSimulatorControls().setGeolocation({ latitude: 0, longitude: 0 })),
    ),
  ).toContain("not supported on physical iOS devices");
});

test("iOS geolocation rejects non-finite and out-of-range coordinates before invoking simctl", async () => {
  const calls: unknown[] = [];
  const ios = iosSimulatorControls("device-id", (cmd, args) => {
    calls.push([cmd, ...args]);
    return "";
  });
  for (const point of [
    { latitude: Number.NaN, longitude: 0 },
    { latitude: 91, longitude: 0 },
    { latitude: 0, longitude: 181 },
    { latitude: 0, longitude: Number.POSITIVE_INFINITY },
  ]) {
    expect(await rejectionOf(runEffectPromise(ios.setGeolocation(point)))).toContain(
      "must be a finite number between",
    );
  }
  expect(calls).toEqual([]);
});

test("Android push rejects malformed extras before invoking adb", async () => {
  const calls: unknown[] = [];
  const android = androidDeviceControls(
    "emulator-5556",
    (cmd, args) => {
      calls.push([cmd, ...args]);
      return "OK";
    },
    () => "adb",
  );
  for (const extras of [{ nested: { value: true } }, { list: ["value"] }, { missing: undefined }]) {
    expect(
      await rejectionOf(
        runEffectPromise(
          android.sendPushNotification("com.example.app", { title: "Title", extras }),
        ),
      ),
    ).toContain(
      "Android push notification extras must contain only string, number, or boolean values",
    );
  }
  expect(
    await rejectionOf(
      runEffectPromise(
        android.sendPushNotification("com.example.app", { title: "Title", extras: "bad" }),
      ),
    ),
  ).toContain("Android push notification extras must be an object");
  expect(calls).toEqual([]);
});

test("Android push payloads preserve aps fallbacks, package precedence, and typed extras exactly", async () => {
  const calls: string[][] = [];
  const android = androidDeviceControls(
    "emulator-5556",
    (cmd, args) => {
      calls.push([cmd, ...args]);
      return "OK";
    },
    () => "adb",
  );
  await runEffectPromise(
    android.sendPushNotification("com.example.app", {
      aps: { alert: { title: "Fallback title", body: "Fallback body" } },
      title: "Hello world",
      tag: "tag-1",
      channel: "alerts",
      packageName: "com.example.override",
      intentAction: "com.example.OPEN",
      extras: { stringValue: "x y", numberValue: 1.5, booleanValue: true },
    }),
  );
  expect(calls).toEqual([
    [
      "adb",
      "-s",
      "emulator-5556",
      "shell",
      "cmd",
      "notification",
      "post",
      "-t",
      "'Hello world'",
      "'tag-1'",
      "'Fallback body'",
    ],
    [
      "adb",
      "-s",
      "emulator-5556",
      "shell",
      "am",
      "broadcast",
      "-a",
      "com.example.OPEN",
      "-p",
      "com.example.override",
      "--es",
      "title",
      "'Hello world'",
      "--es",
      "body",
      "'Fallback body'",
      "--es",
      "tag",
      "'tag-1'",
      "--es",
      "channel",
      "'alerts'",
      "--es",
      "stringValue",
      "'x y'",
      "--ef",
      "numberValue",
      "1.5",
      "--ez",
      "booleanValue",
      "true",
    ],
  ]);
});

test("Android push accepts aps string and object fallbacks but rejects missing text", async () => {
  for (const payload of [
    { aps: { alert: "String alert" } },
    { aps: { alert: { title: "Object title" } } },
    { body: "Direct body" },
  ]) {
    const android = androidDeviceControls(
      "emulator-5556",
      () => "OK",
      () => "adb",
    );
    await runEffectPromise(android.sendPushNotification("com.example.app", payload));
  }
  const android = androidDeviceControls(
    "emulator-5556",
    () => "OK",
    () => "adb",
  );
  expect(
    await rejectionOf(
      runEffectPromise(android.sendPushNotification("com.example.app", { aps: { alert: {} } })),
    ),
  ).toContain("requires a title or body string");
});

test("Android identifiers follow the dotted Java-name contract", async () => {
  await fc.assert(
    fc.asyncProperty(fc.string({ maxLength: 80 }), async (value) => {
      const android = androidDeviceControls(
        "emulator-5556",
        () => "OK",
        () => "adb",
      );
      const accepted = await runEffectPromise(
        android.setPermission(value, "android.permission.CAMERA", "grant"),
      ).then(
        () => true,
        () => false,
      );
      expect(accepted).toBe(/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(value));
    }),
  );
});

test("Android emulator failures and biometric boundaries reject before or after adb exactly", async () => {
  const physical = androidDeviceControls(
    "android-device",
    () => "OK",
    () => "adb",
  );
  expect(
    await rejectionOf(
      runEffectPromise(physical.simulateBiometric({ type: "fingerprint", fingerId: 1 })),
    ),
  ).toContain("not supported on physical Android devices");

  const emulator = androidDeviceControls(
    "emulator-5556",
    () => "KO: fingerprint sensor unavailable  \n",
    () => "adb",
  );
  expect(
    await rejectionOf(
      runEffectPromise(emulator.simulateBiometric({ type: "fingerprint", fingerId: 2 })),
    ),
  ).toBe("simulateBiometric failed: KO: fingerprint sensor unavailable");

  for (const fingerId of [0, -1, 1.5, Number.NaN]) {
    expect(
      await rejectionOf(
        runEffectPromise(emulator.simulateBiometric({ type: "fingerprint", fingerId })),
      ),
    ).toContain("positive integer");
  }
  expect(
    await rejectionOf(runEffectPromise(emulator.simulateBiometric({ type: "faceId" }))),
  ).toContain("Only fingerprint simulation is supported");
});

test("Android utility controls invoke every wrapper and preserve clipboard output", async () => {
  const calls: string[][] = [];
  const android = androidDeviceControls(
    "emulator-5556",
    (cmd, args) => {
      calls.push([cmd, ...args]);
      return "clipboard value";
    },
    () => "adb",
    "com.example.app",
  );
  await runEffectPromise(android.setBattery({ level: 42, charging: false }));
  await runEffectPromise(android.setStatusBar({ time: "12:34", wifiLevel: 2 }));
  await runEffectPromise(android.setClipboard("copied"));
  expect(await runEffectPromise(android.getClipboard())).toBe("clipboard value");
  await runEffectPromise(android.shake());
  await runEffectPromise(android.triggerMemoryWarning());
  await runEffectPromise(android.pressHardwareKey("home"));
  expect(calls).toHaveLength(14);
});

test("Android utility controls reject missing adb or package context", async () => {
  const missingAdb = androidDeviceControls(
    "emulator-5556",
    () => "OK",
    () => null,
  );
  expect(await rejectionOf(runEffectPromise(missingAdb.pressHardwareKey("home")))).toContain(
    "adb not found",
  );
  const missingPackage = androidDeviceControls(
    "emulator-5556",
    () => "OK",
    () => "adb",
  );
  expect(await rejectionOf(runEffectPromise(missingPackage.triggerMemoryWarning()))).toContain(
    "requires an Android package name",
  );
});

test("iOS utility controls invoke every wrapper and preserve clipboard output", async () => {
  const calls: string[][] = [];
  const ios = iosSimulatorControls(
    "device-id",
    (cmd, args) => {
      calls.push([cmd, ...args]);
      return "ios clipboard";
    },
    "com.example.app",
  );
  await runEffectPromise(ios.setBattery({ level: 42, charging: false }));
  await runEffectPromise(ios.setStatusBar({ time: "12:34", wifiLevel: 2 }));
  await runEffectPromise(ios.setClipboard("copied"));
  expect(await runEffectPromise(ios.getClipboard())).toBe("ios clipboard");
  await runEffectPromise(ios.shake());
  await runEffectPromise(ios.triggerMemoryWarning());
  expect(calls).toHaveLength(6);
  expect(
    await rejectionOf(
      runEffectPromise(ios.simulateBiometric({ type: "fingerprint", fingerId: 1 })),
    ),
  ).toContain("Use touchId or faceId on iOS");
});

test("identifier anchors, coordinate boundaries, empty extras, and error wrapping stay exact", async () => {
  const android = androidDeviceControls(
    "emulator-5556",
    () => "OK",
    () => "adb",
  );
  for (const value of ["1com.example.app", "com.example.app-"]) {
    expect(
      await rejectionOf(
        runEffectPromise(android.setPermission(value, "android.permission.CAMERA", "grant")),
      ),
    ).toContain("Invalid Android package or permission");
  }
  const ios = iosSimulatorControls("device-id", () => "");
  await runEffectPromise(ios.setGeolocation({ latitude: 90, longitude: 180 }));
  await runEffectPromise(ios.setGeolocation({ latitude: -90, longitude: -180 }));
  await runEffectPromise(
    android.sendPushNotification("com.example.app", { title: "Title", extras: {} }),
  );
  expect(
    await rejectionOf(runEffectPromise(deviceEffect("operation", () => Promise.reject("plain")))),
  ).toBe("operation failed: plain");
});
