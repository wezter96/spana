import { ifDefined } from "../core/compact.js";
import { execFileSync } from "node:child_process";
import { Effect } from "effect";
import { isRecord } from "../core/type-guards.js";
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
  findADB,
} from "../device/android.js";
import {
  getSimulatorClipboard,
  setSimulatorBattery,
  setSimulatorClipboard,
  setSimulatorStatusBar,
  shakeSimulator,
  triggerSimulatorMemoryWarning,
} from "../device/ios.js";
import { DriverError } from "../errors.js";

export interface Geolocation {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

export type Orientation = "portrait" | "landscape";

export interface PermissionOptions {
  origin?: string;
}

export type BiometricOptions =
  | { type: "faceId" | "touchId"; match?: boolean }
  | { type: "fingerprint"; fingerId: number };

export type PushPayload = Record<string, unknown>;

export interface AndroidPushNotificationPayload {
  title: string;
  body: string;
  tag?: string;
  channel?: string;
  packageName?: string;
  intentAction?: string;
  extras?: Record<string, string | number | boolean>;
}

export interface BatteryOptions {
  level?: number;
  charging?: boolean;
  reset?: boolean;
}

export interface StatusBarOptions {
  time?: string;
  wifiLevel?: number;
  batteryLevel?: number;
  notifications?: boolean;
  reset?: boolean;
}

export type HardwareKey =
  | "home"
  | "back"
  | "volumeUp"
  | "volumeDown"
  | "power"
  | "lock"
  | "appSwitch"
  | "menu"
  | "dpadUp"
  | "dpadDown"
  | "dpadLeft"
  | "dpadRight"
  | "dpadCenter"
  | "playPause";

export function deviceEffect<A>(operation: string, action: () => A | Promise<A>) {
  return Effect.tryPromise({
    try: async () => action(),
    catch: (error) =>
      new DriverError({
        message: `${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
  }).pipe(Effect.withSpan("Spana.deviceEffect"));
}

type Command = (file: string, args: string[], input?: string) => string;
const run: Command = (file, args, input) =>
  execFileSync(file, args, { encoding: "utf8", input, timeout: 15_000 });

function androidIdentifier(name: string): string {
  if (!/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(name)) {
    throw new Error(`Invalid Android package or permission: ${name}`);
  }
  return name;
}

function assertCoordinate(value: number, min: number, max: number, label: string): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be a finite number between ${min} and ${max} (got ${value})`);
  }
}

function isExtraValue(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function parseAndroidExtras(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error("Android push notification extras must be an object");
  const extras: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isExtraValue(value)) {
      throw new Error(
        `Android push notification extras must contain only string, number, or boolean values (key "${key}")`,
      );
    }
    extras[key] = value;
  }
  return Object.keys(extras).length > 0 ? extras : undefined;
}

function extractApsAlert(payload: PushPayload): { title?: string; body?: string } {
  const rawAps = payload["aps"];
  if (!isRecord(rawAps)) return {};
  const alert = rawAps["alert"];
  if (typeof alert === "string") return { body: alert };
  if (!isRecord(alert)) return {};
  return {
    ...ifDefined(typeof alert["title"] === "string" ? alert["title"] : undefined, (value) => ({
      title: value,
    })),
    ...ifDefined(typeof alert["body"] === "string" ? alert["body"] : undefined, (value) => ({
      body: value,
    })),
  };
}

function toAndroidPushPayload(appId: string, payload: PushPayload): AndroidPushNotificationPayload {
  const aps = extractApsAlert(payload);
  const title = typeof payload["title"] === "string" ? payload["title"] : (aps.title ?? "");
  const body = typeof payload["body"] === "string" ? payload["body"] : (aps.body ?? "");
  if (!title && !body) {
    throw new Error("Android push notification payload requires a title or body string");
  }
  const result: AndroidPushNotificationPayload = { title, body };
  if (typeof payload["tag"] === "string") {
    result.tag = payload["tag"];
  }
  if (typeof payload["channel"] === "string") {
    result.channel = payload["channel"];
  }
  if (typeof payload["packageName"] === "string") {
    result.packageName = payload["packageName"];
  } else if (appId) {
    result.packageName = appId;
  }
  if (typeof payload["intentAction"] === "string") {
    result.intentAction = payload["intentAction"];
  }
  const extras = parseAndroidExtras(payload["extras"]);
  if (extras) {
    result.extras = extras;
  }
  return result;
}

export function androidDeviceControls(
  serial: string,
  command = run,
  adbPath = findADB,
  defaultPackageName?: string,
) {
  const deps = { command, adbPath };
  const adb = (...args: string[]) => {
    const file = adbPath();
    if (!file) throw new Error("adb not found");
    return command(file, ["-s", serial, ...args]);
  };
  const emulator = (operation: string, ...args: string[]) => {
    if (!serial.startsWith("emulator-")) {
      throw new Error(`${operation} is not supported on physical Android devices`);
    }
    const result = adb("emu", ...args);
    if (/^KO:/m.test(result)) throw new Error(result.trim());
  };
  return {
    setGeolocation: (point: Geolocation) =>
      deviceEffect("setGeolocation", () =>
        adbSetLocation(serial, point.latitude, point.longitude, deps),
      ),
    setPermission: (appId: string, permission: string, state: "grant" | "deny") =>
      deviceEffect("setPermission", () => {
        adb(
          "shell",
          "pm",
          state === "grant" ? "grant" : "revoke",
          androidIdentifier(appId),
          androidIdentifier(permission),
        );
      }),
    simulateBiometric: (opts: BiometricOptions) =>
      deviceEffect("simulateBiometric", () => {
        if (opts.type !== "fingerprint")
          throw new Error("Only fingerprint simulation is supported on Android");
        if (!Number.isInteger(opts.fingerId) || opts.fingerId < 1)
          throw new Error("fingerId must be a positive integer");
        emulator("Fingerprint simulation", "finger", "touch", String(opts.fingerId));
      }),
    sendPushNotification: (appId: string, payload: PushPayload) =>
      deviceEffect("sendPushNotification", () => {
        adbSendPushNotification(serial, toAndroidPushPayload(appId, payload), deps);
      }),
    setBattery: (options: BatteryOptions) =>
      deviceEffect("setBattery", () => adbSetBattery(serial, options, deps)),
    setStatusBar: (options: StatusBarOptions) =>
      deviceEffect("setStatusBar", () => adbSetStatusBar(serial, options, deps)),
    setClipboard: (text: string) =>
      deviceEffect("setClipboard", () => adbSetClipboard(serial, text, deps)),
    getClipboard: () => deviceEffect("getClipboard", () => adbGetClipboard(serial, deps)),
    shake: () => deviceEffect("shake", () => adbShake(serial, deps)),
    triggerMemoryWarning: () =>
      deviceEffect("triggerMemoryWarning", () => {
        if (!defaultPackageName) {
          throw new Error("triggerMemoryWarning requires an Android package name");
        }
        adbTriggerMemoryWarning(serial, defaultPackageName, deps);
      }),
    pressHardwareKey: (key: HardwareKey) =>
      deviceEffect("pressHardwareKey", () => adbPressHardwareKey(serial, key, deps)),
  };
}

export function iosSimulatorControls(udid?: string, command = run, defaultBundleId?: string) {
  const deps = { command };
  const requireUdid = (operation: string): string => {
    if (!udid) throw new Error(`${operation} is not supported on physical iOS devices`);
    return udid;
  };
  const simctl = (subcommand: string, args: string[], input?: string) =>
    command("xcrun", ["simctl", subcommand, requireUdid(subcommand), ...args], input);
  const notify = (args: string[]) => simctl("spawn", ["notifyutil", ...args]);
  return {
    setGeolocation: (point: Geolocation) =>
      deviceEffect("setGeolocation", () => {
        assertCoordinate(point.latitude, -90, 90, "Latitude");
        assertCoordinate(point.longitude, -180, 180, "Longitude");
        simctl("location", ["set", `${point.latitude.toFixed(7)},${point.longitude.toFixed(7)}`]);
      }),
    setPermission: (appId: string, permission: string, state: "grant" | "deny") =>
      deviceEffect("setPermission", () => {
        simctl("privacy", [state === "grant" ? "grant" : "revoke", permission, appId]);
      }),
    setBiometricEnrollment: (enabled: boolean) =>
      deviceEffect("setBiometricEnrollment", () => {
        const event = "com.apple.BiometricKit.enrollmentChanged";
        notify(["-s", event, enabled ? "1" : "0"]);
        notify(["-p", event]);
      }),
    simulateBiometric: (opts: BiometricOptions) =>
      deviceEffect("simulateBiometric", () => {
        if (opts.type === "fingerprint") throw new Error("Use touchId or faceId on iOS");
        const sensor = opts.type === "faceId" ? "pearl" : "fingerTouch";
        notify([
          "-p",
          `com.apple.BiometricKit_Sim.${sensor}.${opts.match === false ? "nomatch" : "match"}`,
        ]);
      }),
    sendPushNotification: (appId: string, payload: PushPayload) =>
      deviceEffect("sendPushNotification", () => {
        simctl("push", [appId, "-"], JSON.stringify(payload));
      }),
    setBattery: (options: BatteryOptions) =>
      deviceEffect("setBattery", () =>
        setSimulatorBattery(requireUdid("status_bar"), options, deps),
      ),
    setStatusBar: (options: StatusBarOptions) =>
      deviceEffect("setStatusBar", () =>
        setSimulatorStatusBar(requireUdid("status_bar"), options, deps),
      ),
    setClipboard: (text: string) =>
      deviceEffect("setClipboard", () => setSimulatorClipboard(requireUdid("pbcopy"), text, deps)),
    getClipboard: () =>
      deviceEffect("getClipboard", () => getSimulatorClipboard(requireUdid("pbpaste"), deps)),
    shake: () => deviceEffect("shake", () => shakeSimulator(requireUdid("notify_post"), deps)),
    triggerMemoryWarning: () =>
      deviceEffect("triggerMemoryWarning", () =>
        triggerSimulatorMemoryWarning(requireUdid("notify_post"), defaultBundleId, deps),
      ),
  };
}
