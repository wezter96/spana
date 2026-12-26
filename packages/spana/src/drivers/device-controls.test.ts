import { runEffectPromise } from "../effect/runtime.js";
import { expect, test } from "bun:test";
import { androidDeviceControls, iosSimulatorControls } from "./device-controls.js";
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
