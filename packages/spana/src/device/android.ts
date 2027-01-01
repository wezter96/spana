import { execFileSync, spawn } from "node:child_process";
import type {
  AndroidPushNotificationPayload,
  BatteryOptions,
  HardwareKey,
  StatusBarOptions,
} from "../drivers/device-controls.js";

// A wedged adb server or offline device would otherwise block the event loop forever.
export const ADB_TIMEOUT_MS = 30_000;
const ADB_INSTALL_TIMEOUT_MS = 300_000;

export interface AdbCommandDeps {
  readonly command?: ((file: string, args: string[], input?: string) => string) | undefined;
  readonly adbPath?: (() => string | null) | undefined;
}

const defaultAdbRun = (file: string, args: string[], input?: string): string =>
  execFileSync(file, args, { encoding: "utf8", input, timeout: ADB_TIMEOUT_MS });

function runAdb(serial: string, args: string[], deps?: AdbCommandDeps, input?: string): string {
  const adb = (deps?.adbPath ?? findADB)();
  if (!adb) throw new Error("adb not found");
  const exec = deps?.command ?? defaultAdbRun;
  return exec(adb, ["-s", serial, ...args], input);
}

function runEmulatorCommand(
  serial: string,
  operation: string,
  args: string[],
  deps?: AdbCommandDeps,
): void {
  if (!serial.startsWith("emulator-")) {
    throw new Error(`${operation} is not supported on physical Android devices`);
  }
  const result = runAdb(serial, ["emu", ...args], deps);
  if (/^KO:/m.test(result)) {
    throw new Error(result.trim());
  }
}

function validateAndroidPackage(name: string): string {
  if (!/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(name)) {
    throw new Error(`Invalid Android package name: ${name}`);
  }
  return name;
}

function validateIntentAction(action: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(action)) {
    throw new Error(`Invalid Android intent action: ${action}`);
  }
  return action;
}

function validateExtraKey(key: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) {
    throw new Error(`Invalid Android intent extra key: ${key}`);
  }
  return key;
}

export const ANDROID_HARDWARE_KEY_MAP: Record<HardwareKey, string> = {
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

export interface AndroidDevice {
  serial: string;
  state: string; // "device", "offline", "unauthorized"
  type: "emulator" | "device";
}

let cachedAdbPath: string | null | undefined;

/** Find the adb binary (memoized per process to avoid repeated `adb version` subprocesses) */
export function findADB(): string | null {
  if (cachedAdbPath !== undefined) return cachedAdbPath;
  // Check common locations
  const candidates = [
    "adb", // on PATH
    process.env.ANDROID_HOME ? `${process.env.ANDROID_HOME}/platform-tools/adb` : "",
    process.env.ANDROID_SDK_ROOT ? `${process.env.ANDROID_SDK_ROOT}/platform-tools/adb` : "",
    "/usr/local/bin/adb",
    process.env.HOME ? `${process.env.HOME}/Library/Android/sdk/platform-tools/adb` : "",
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["version"], { stdio: "ignore", timeout: ADB_TIMEOUT_MS });
      cachedAdbPath = candidate;
      return candidate;
    } catch {
      // try next
    }
  }
  cachedAdbPath = null;
  return null;
}

/** List connected Android devices */
export function listAndroidDevices(): AndroidDevice[] {
  const adb = findADB();
  if (!adb) return [];

  try {
    const output = execFileSync(adb, ["devices"], { encoding: "utf-8", timeout: ADB_TIMEOUT_MS });
    return parseDeviceList(output);
  } catch {
    return [];
  }
}

function parseDeviceList(output: string): AndroidDevice[] {
  const devices: AndroidDevice[] = [];
  const lines = output.split("\n");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("List of")) continue;

    const [serial, state] = trimmed.split(/\s+/);
    if (!serial || !state) continue;

    devices.push({
      serial,
      state,
      type: serial.startsWith("emulator-") ? "emulator" : "device",
    });
  }

  return devices;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Returns true when Android build characteristics or system features indicate Android TV / Leanback. */
export function isAndroidTvProperties(characteristics: string, features: string): boolean {
  const tokens = characteristics
    .toLowerCase()
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.includes("tv")) return true;
  return features.toLowerCase().includes("android.software.leanback");
}

/** Check whether a connected ADB device reports Android TV characteristics or Leanback feature. */
function isAndroidTvDevice(serial: string, deps?: AdbCommandDeps): boolean {
  try {
    const characteristics = runAdb(serial, ["shell", "getprop", "ro.build.characteristics"], deps);
    const features = runAdb(serial, ["shell", "pm", "list", "features"], deps);
    return isAndroidTvProperties(characteristics, features);
  } catch {
    return false;
  }
}

/** List connected Android TV devices (devices matching `ro.build.characteristics=tv` or `leanback`). */
export function listAndroidTvDevices(deps?: AdbCommandDeps): AndroidDevice[] {
  return listAndroidDevices().filter(
    (d) => d.state === "device" && isAndroidTvDevice(d.serial, deps),
  );
}

/** Get first available (state === "device") Android device */
export function firstAndroidDevice(): AndroidDevice | null {
  const devices = listAndroidDevices();
  return devices.find((d) => d.state === "device") ?? null;
}

const ANIMATION_SCALE_KEYS = [
  "window_animation_scale",
  "transition_animation_scale",
  "animator_duration_scale",
];

const HIDDEN_API_KEYS = [
  "hidden_api_policy",
  "hidden_api_policy_pre_p_apps",
  "hidden_api_policy_p_apps",
];

const quietAdbRun = (file: string, args: string[]): string => {
  execFileSync(file, args, { stdio: "ignore", timeout: 5000 });
  return "";
};

/**
 * Enable or disable Android window/transition/animator animations via `adb shell settings`.
 * Disabling animations removes 200–400 ms transition stalls per navigation and prevents
 * mid-transition tap drops on emulators.
 */
export function setAndroidAnimations(
  serial: string,
  enabled: boolean,
  deps?: AdbCommandDeps,
): void {
  const scale = enabled ? "1" : "0";
  const command = ANIMATION_SCALE_KEYS.map((key) => `settings put global ${key} ${scale}`).join(
    " && ",
  );
  try {
    runAdb(serial, ["shell", command], { command: quietAdbRun, ...deps });
  } catch {
    // Non-critical — some locked physical devices restrict global settings writes
  }
}

/** One shell line that sets (`put`) or clears (`delete`) every hidden-API policy key. */
export function hiddenApiPolicyCommand(action: "put" | "delete"): string {
  return HIDDEN_API_KEYS.map((key) =>
    action === "put" ? `settings put global ${key} 1` : `settings delete global ${key}`,
  ).join("; ");
}

function parseAndroidInputShown(output: string): boolean {
  const match = /(?:^|\s)mInputShown=(true|false)(?=\s|$)/m.exec(output);
  if (!match?.[1]) {
    throw new Error("adb: dumpsys input_method did not contain mInputShown");
  }
  return match[1] === "true";
}

function packageOwnerPattern(packageName: string): RegExp {
  const escapedPackage = validateAndroidPackage(packageName).replaceAll(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );
  return new RegExp(`(^|[\\s{=])${escapedPackage}(?:[/\\s}]|$)`);
}

const KNOWN_SYSTEM_WINDOW_PATTERN =
  /\b(?:NotificationShade|StatusBar|NavigationBar\d*|ScreenDecorOverlay|Keyguard|LockScreen|Bouncer|VolumeDialog(?:Impl)?|AssistPreviewPanel|BiometricPrompt|PipMenu(?:Activity)?|Taskbar|EdgeBackGestureHandler|InputMethod|com\.android\.systemui|Application Not Responding|Application Error)\b/;

function legacyInputTargetOwnership(output: string, packageName: string): boolean | undefined {
  const target = /^\s*m(?:Cur|Ime)?Input(?:Method)?Target=.*$/m.exec(output)?.[0];
  return target === undefined ? undefined : packageOwnerPattern(packageName).test(target);
}

function containsPackageComponent(line: string): boolean {
  return /[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+\//.test(line);
}

function isNullFocus(line: string): boolean {
  return /(?:=|\s)null\s*$/.test(line);
}

function isOpaquePopupFocus(line: string): boolean {
  return /\bPopupWindow:/.test(line);
}

function extractFocusedWindowToken(line: string): string | undefined {
  return /Window\{([0-9a-fA-F]+)\s/.exec(line)?.[1];
}

function windowMetadataPackage(windowWindowsDump: string, token: string): string | undefined {
  const lines = windowWindowsDump.split(/\r?\n/);
  const headerPattern = new RegExp(`^\\s*(?:Window #\\d+\\s+)?Window\\{${token}\\b`);
  const headerIndex = lines.findIndex((line) => headerPattern.test(line));
  if (headerIndex === -1) return undefined;
  const headerIndent = lines[headerIndex]?.match(/^\s*/)?.[0].length ?? 0;
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (indent <= headerIndent) break;
    const pkg = /\bpackage=([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+)\b/.exec(line)?.[1];
    if (pkg) return pkg;
  }
  return undefined;
}

function resolveOpaqueFocusOwnership(
  serial: string,
  currentFocus: string[],
  validatedPackage: string,
  deps?: AdbCommandDeps,
): boolean | undefined {
  const tokens = currentFocus
    .map(extractFocusedWindowToken)
    .filter((token): token is string => token !== undefined);
  const windowWindowsDump = runAdb(serial, ["shell", "dumpsys", "window", "windows"], deps);

  for (const token of tokens) {
    const ownerPkg = windowMetadataPackage(windowWindowsDump, token);
    if (ownerPkg !== undefined) {
      return ownerPkg === validatedPackage;
    }
  }
  return legacyInputTargetOwnership(windowWindowsDump, validatedPackage);
}

function focusedWindowOwnership(
  serial: string,
  output: string,
  packageName: string,
  deps?: AdbCommandDeps,
): boolean {
  const validatedPackage = validateAndroidPackage(packageName);
  const owner = packageOwnerPattern(validatedPackage);
  const currentFocus = [...output.matchAll(/^\s*mCurrentFocus=.*$/gm)].map((match) => match[0]);
  if (currentFocus.length > 0) {
    if (currentFocus.some((line) => owner.test(line))) return true;
    if (
      currentFocus.some(
        (line) =>
          isNullFocus(line) ||
          containsPackageComponent(line) ||
          KNOWN_SYSTEM_WINDOW_PATTERN.test(line),
      )
    ) {
      return false;
    }

    // Opaque non-null focus titles (e.g. titled dialogs like Window{12abc u0 Search} or
    // PopupWindow:<hex>) do not encode the owning package; check window/IME metadata first.
    const resolved = resolveOpaqueFocusOwnership(serial, currentFocus, validatedPackage, deps);
    if (resolved !== undefined) return resolved;

    if (currentFocus.some((line) => !isOpaquePopupFocus(line))) {
      throw new Error("adb: dumpsys window did not identify the focused window owner");
    }
  }

  const focusedApp = [...output.matchAll(/^\s*mFocusedApp=.*$/gm)].map((match) => match[0]);
  if (focusedApp.length > 0) {
    return focusedApp.some((line) => owner.test(line));
  }
  throw new Error("adb: dumpsys window did not identify the focused window owner");
}

/** Query Android keyboard visibility, falling back to window focus for target ownership. */
export function adbKeyboardShown(
  serial: string,
  packageName?: string,
  deps?: AdbCommandDeps,
): boolean {
  const inputMethod = runAdb(serial, ["shell", "dumpsys", "input_method"], deps);
  const shown = parseAndroidInputShown(inputMethod);
  if (!shown || packageName === undefined) return shown;

  const exactOwnership = legacyInputTargetOwnership(inputMethod, packageName);
  if (exactOwnership !== undefined) return exactOwnership;

  return focusedWindowOwnership(
    serial,
    runAdb(serial, ["shell", "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'; true"], deps),
    packageName,
    deps,
  );
}

/**
 * App lifecycle state in one `adb shell` call. The script always exits 0, since `pidof` and
 * `grep` exit 1 on no match and adb would turn that into a thrown error.
 */
export function adbAppState(
  serial: string,
  packageName: string,
  deps?: AdbCommandDeps,
): "not_installed" | "not_running" | "background" | "foreground" {
  const pkg = validateAndroidPackage(packageName);
  const script =
    `if pidof ${pkg} >/dev/null; then dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'; echo __running; ` +
    `elif pm list packages ${pkg} | grep -qx 'package:${pkg}'; then echo __not_running; ` +
    `else echo __not_installed; fi`;
  const out = runAdb(serial, ["shell", script], deps);
  if (out.includes("__not_installed")) return "not_installed";
  if (out.includes("__not_running")) return "not_running";
  return focusedPackage(out) === pkg ? "foreground" : "background";
}

// mFocusedApp can still name the last activity while a system dialog or launcher owns input.
function focusedPackage(output: string): string {
  const currentFocus = [...output.matchAll(/^\s*mCurrentFocus=(.*)$/gm)].at(-1)?.[1];
  const focusedApp = [...output.matchAll(/^\s*mFocusedApp=(.*)$/gm)].at(-1)?.[1];
  const focus = currentFocus ?? focusedApp ?? "";
  if (
    /Application (?:Not Responding|Error)|AppErrorDialog|AppNotRespondingDialog|DeprecatedTargetSdkVersionDialog/.test(
      focus,
    )
  ) {
    return "android";
  }
  return /(?:^|\s)([\w.]+)\//.exec(focus)?.[1] ?? "";
}

export function adbForegroundPackage(serial: string, deps?: AdbCommandDeps): string {
  return focusedPackage(
    runAdb(serial, ["shell", "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'; true"], deps),
  );
}

/** Find the emulator binary */
function findEmulator(): string | null {
  const candidates = [
    "emulator",
    process.env.ANDROID_HOME ? `${process.env.ANDROID_HOME}/emulator/emulator` : "",
    process.env.ANDROID_SDK_ROOT ? `${process.env.ANDROID_SDK_ROOT}/emulator/emulator` : "",
    process.env.HOME ? `${process.env.HOME}/Library/Android/sdk/emulator/emulator` : "",
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["-version"], { stdio: "ignore", timeout: ADB_TIMEOUT_MS });
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

/** List available Android Virtual Devices */
function listAVDs(): string[] {
  const emulator = findEmulator();
  if (!emulator) return [];
  try {
    const output = execFileSync(emulator, ["-list-avds"], {
      encoding: "utf-8",
      timeout: ADB_TIMEOUT_MS,
    });
    return output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Start an Android emulator and wait for it to boot.
 * Returns the device serial (e.g. "emulator-5554") once ready.
 */
function startEmulator(avdName: string, timeoutMs = 60_000): string {
  const emulator = findEmulator();
  if (!emulator) throw new Error("Android emulator not found");

  // Launch in background
  const proc = spawn(emulator, ["-avd", avdName, "-no-snapshot-save", "-no-audio", "-no-window"], {
    detached: true,
    stdio: "ignore",
  });
  proc.unref();

  // Wait for device to appear in adb
  const adb = findADB();
  if (!adb) throw new Error("adb not found");

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const device = firstAndroidDevice();
    if (device) {
      // Wait for boot to complete
      try {
        const bootAnim = execFileSync(
          adb,
          ["-s", device.serial, "shell", "getprop", "sys.boot_completed"],
          {
            encoding: "utf-8",
            timeout: 5000,
          },
        ).trim();
        if (bootAnim === "1") return device.serial;
      } catch {
        // not ready yet
      }
    }
    execFileSync("sleep", ["2"]);
  }

  throw new Error(`Emulator "${avdName}" did not boot within ${timeoutMs / 1000}s`);
}

/**
 * Ensure an Android device is available.
 * If none connected, attempts to start the first available AVD.
 * Returns the device or null if no AVDs available.
 */
export function ensureAndroidDevice(timeoutMs = 60_000): AndroidDevice | null {
  const existing = firstAndroidDevice();
  if (existing) return existing;

  const firstAvd = listAVDs()[0];
  if (!firstAvd) return null;

  console.log(`No Android device connected. Starting emulator "${firstAvd}"...`);
  const serial = startEmulator(firstAvd, timeoutMs);
  return { serial, state: "device", type: "emulator" };
}

/** Forward a port from host to device via adb */
export function adbForward(serial: string, hostPort: number, devicePort: number): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "forward", `tcp:${hostPort}`, `tcp:${devicePort}`], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/**
 * Reverse-forward a port from device localhost to host localhost via adb.
 * Allows both physical USB Android phones and emulators to reach Spana's
 * `spana-bridge` WebSocket server at `ws://127.0.0.1:<port>` with zero config.
 */
export function adbReverse(serial: string, devicePort: number, hostPort = devicePort): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "reverse", `tcp:${devicePort}`, `tcp:${hostPort}`], {
    stdio: "ignore",
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Remove an adb reverse port mapping (best-effort). */
export function adbReverseRemove(serial: string, devicePort: number): void {
  const adb = findADB();
  if (!adb) return;
  try {
    execFileSync(adb, ["-s", serial, "reverse", "--remove", `tcp:${devicePort}`], {
      stdio: "ignore",
      timeout: ADB_TIMEOUT_MS,
    });
  } catch {
    // mapping may already be removed
  }
}

/** Run adb shell command on device */
export function adbShell(serial: string, command: string): string {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  return execFileSync(adb, ["-s", serial, "shell", command], {
    encoding: "utf-8",
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Install APK on device */
export function adbInstall(serial: string, apkPath: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "install", "-r", apkPath], {
    stdio: "ignore",
    timeout: ADB_INSTALL_TIMEOUT_MS,
  });
}

const launcherActivityCache = new Map<string, string | null>();

/** Clear cached launcher activity components (primarily for tests). */
export function clearAndroidLauncherActivityCache(): void {
  launcherActivityCache.clear();
}

/**
 * Parse the primary `MAIN` + `LAUNCHER` activity component (`pkg/.Activity`) from
 * `dumpsys package <pkg>` output. Returns `null` when none is declared.
 */
export function parseAndroidLauncherActivity(
  dumpsysOutput: string,
  packageName: string,
): string | null {
  const pkg = validateAndroidPackage(packageName);
  const lines = dumpsysOutput.split(/\r?\n/);
  const escapedPkg = pkg.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const componentRe = new RegExp(`\\b(${escapedPkg}/[A-Za-z0-9_$.]+)\\b`);

  let inMainBlock = false;
  let candidate: string | null = null;
  let sawLauncherCategory = false;

  for (const line of lines) {
    if (/^\s*android\.intent\.action\.MAIN:\s*$/.test(line)) {
      inMainBlock = true;
      candidate = null;
      sawLauncherCategory = false;
      continue;
    }
    if (!inMainBlock) continue;
    // Another top-level action block or section ends the MAIN block.
    if (/^\s*android\.intent\.action\./.test(line) || /^\s*[A-Za-z][^:\s]*:\s*$/.test(line)) {
      if (candidate && sawLauncherCategory) return candidate;
      inMainBlock = false;
      candidate = null;
      sawLauncherCategory = false;
      continue;
    }
    const compMatch = componentRe.exec(line);
    if (compMatch?.[1]) {
      if (candidate && sawLauncherCategory) return candidate;
      candidate = compMatch[1];
      sawLauncherCategory = false;
      continue;
    }
    if (candidate && line.includes('Category: "android.intent.category.LAUNCHER"')) {
      sawLauncherCategory = true;
      return candidate;
    }
  }
  return candidate && sawLauncherCategory ? candidate : null;
}

/**
 * Resolve and cache the launcher activity component for `packageName` on `serial` so launches
 * can use native `am start` directly instead of booting a `monkey` ART process per flow.
 */
function adbResolveLauncherActivity(
  serial: string,
  packageName: string,
  deps?: AdbCommandDeps,
): string | null {
  const pkg = validateAndroidPackage(packageName);
  const key = `${serial}\0${pkg}`;
  if (!deps && launcherActivityCache.has(key)) {
    return launcherActivityCache.get(key) ?? null;
  }
  let resolved: string | null = null;
  try {
    const dump = runAdb(serial, ["shell", "dumpsys", "package", pkg], deps);
    resolved = parseAndroidLauncherActivity(dump, pkg);
  } catch {
    resolved = null;
  }
  if (!deps) {
    launcherActivityCache.set(key, resolved);
  }
  return resolved;
}

function appendAmLaunchArgs(args: string[], launchArguments?: Record<string, unknown>): void {
  if (!launchArguments) return;
  for (const [k, v] of Object.entries(launchArguments)) {
    if (typeof v === "boolean") {
      args.push("--ez", k, v ? "true" : "false");
    } else if (typeof v === "number") {
      args.push(Number.isInteger(v) ? "--ei" : "--ef", k, String(v));
    } else {
      args.push("--es", k, String(v));
    }
  }
}

/**
 * Fast Android activity launch/reset via native `am start`, avoiding `monkey`'s per-launch ART VM.
 * - `coldRestart: true`: `am start -S -n <component>` (single-command force-stop + launch).
 * - `coldRestart: false` (default): `am start -W --activity-clear-task -n <component>` (recreates
 *   a fresh Activity and task stack in-process in ~300 ms without cold-booting ART/Compose).
 */
export function adbRestartActivity(
  serial: string,
  packageName: string,
  opts?: {
    coldRestart?: boolean | undefined;
    launchArguments?: Record<string, unknown> | undefined;
  },
  deps?: AdbCommandDeps,
): void {
  const pkg = validateAndroidPackage(packageName);
  const component = adbResolveLauncherActivity(serial, pkg, deps);
  const cold = opts?.coldRestart ?? true;
  if (!component) {
    if (cold) adbForceStop(serial, pkg, deps);
    adbLaunchApp(serial, pkg, opts?.launchArguments, deps);
    return;
  }
  const amArgs = cold
    ? ["shell", "am", "start", "-S", "-n", component]
    : ["shell", "am", "start", "-W", "--activity-clear-task", "-n", component];
  appendAmLaunchArgs(amArgs, opts?.launchArguments);
  try {
    runAdb(serial, amArgs, { command: quietAdbRun, ...deps });
  } catch {
    if (!cold) {
      // Fallback to a cold restart if an OEM/device rejects `--activity-clear-task`.
      const fallbackArgs = ["shell", "am", "start", "-S", "-n", component];
      appendAmLaunchArgs(fallbackArgs, opts?.launchArguments);
      runAdb(serial, fallbackArgs, { command: quietAdbRun, ...deps });
      return;
    }
    adbForceStop(serial, pkg, deps);
    adbLaunchApp(serial, pkg, opts?.launchArguments, deps);
  }
}

/** Launch an installed app via the launcher intent */
export function adbLaunchApp(
  serial: string,
  packageName: string,
  args?: Record<string, unknown>,
  deps?: AdbCommandDeps,
): void {
  const extras = Object.entries(args ?? {}).flatMap(([key, value]) => [
    "--es",
    shellQuote(key),
    shellQuote(String(value)),
  ]);
  const command = [
    "am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER",
    ...extras,
    validateAndroidPackage(packageName),
  ];
  runAdb(serial, ["shell", command.join(" ")], deps);
}

/** Force-stop an installed app */
export function adbForceStop(serial: string, packageName: string, deps?: AdbCommandDeps): void {
  runAdb(serial, ["shell", "am", "force-stop", validateAndroidPackage(packageName)], deps);
}

/** Clear app data and cache */
export function adbClearApp(serial: string, packageName: string, deps?: AdbCommandDeps): void {
  const result = runAdb(
    serial,
    ["shell", "pm", "clear", validateAndroidPackage(packageName)],
    deps,
  );
  if (result.trim() !== "Success") throw new Error(`pm clear ${packageName}: ${result.trim()}`);
}

// ── Network control helpers ──────────────────────────────────────────

/** Maps friendly profile names to ADB emulator network presets */
const ADB_PROFILE_MAP: Record<string, { speed: string; delay: string }> = {
  "2g": { speed: "gprs", delay: "gprs" },
  edge: { speed: "edge", delay: "edge" },
  "3g": { speed: "umts", delay: "umts" },
  "4g": { speed: "lte", delay: "none" },
  wifi: { speed: "full", delay: "none" },
};

/** Toggle airplane mode on/off */
export function adbSetAirplaneMode(serial: string, enable: boolean): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(
    adb,
    ["-s", serial, "shell", "cmd", "connectivity", "airplane-mode", enable ? "enable" : "disable"],
    { timeout: ADB_TIMEOUT_MS },
  );
}

/** Toggle Wi-Fi on/off */
export function adbSetWifi(serial: string, enable: boolean): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "shell", "svc", "wifi", enable ? "enable" : "disable"], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Toggle mobile data on/off */
export function adbSetData(serial: string, enable: boolean): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "shell", "svc", "data", enable ? "enable" : "disable"], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Apply a named network profile (emulator only) */
export function adbSetNetworkProfile(serial: string, profile: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  const mapping = ADB_PROFILE_MAP[profile];
  if (!mapping) throw new Error(`Unknown network profile "${profile}"`);
  execFileSync(adb, ["-s", serial, "emu", "network", "speed", mapping.speed], {
    timeout: ADB_TIMEOUT_MS,
  });
  execFileSync(adb, ["-s", serial, "emu", "network", "delay", mapping.delay], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Apply custom network throttling (emulator only) */
export function adbSetCustomNetwork(
  serial: string,
  downloadKbps: number,
  uploadKbps: number,
  delayMs: number,
): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "emu", "network", "speed", `${downloadKbps}:${uploadKbps}`], {
    timeout: ADB_TIMEOUT_MS,
  });
  execFileSync(adb, ["-s", serial, "emu", "network", "delay", `${delayMs}:${delayMs}`], {
    timeout: ADB_TIMEOUT_MS,
  });
}

/** Reset network to full speed and disable airplane mode */
export function adbResetNetwork(serial: string): void {
  const adb = findADB();
  if (!adb) throw new Error("adb not found");
  execFileSync(adb, ["-s", serial, "emu", "network", "speed", "full"], { timeout: ADB_TIMEOUT_MS });
  execFileSync(adb, ["-s", serial, "emu", "network", "delay", "none"], { timeout: ADB_TIMEOUT_MS });
  try {
    execFileSync(adb, ["-s", serial, "shell", "cmd", "connectivity", "airplane-mode", "disable"], {
      timeout: ADB_TIMEOUT_MS,
    });
  } catch {
    // best-effort: may fail on physical devices
  }
}

/** Open a deep link or URL on the device */
export function adbOpenLink(
  serial: string,
  url: string,
  packageName?: string,
  deps?: AdbCommandDeps,
): void {
  // FLAG_ACTIVITY_CLEAR_TOP (0x04000000) + FLAG_ACTIVITY_NEW_TASK (0x10000000)
  // ensures the deeplink resets the navigation stack
  const flags = 0x04000000 | 0x10000000;
  const command = [
    "am",
    "start",
    "-W",
    "-a",
    "android.intent.action.VIEW",
    "-f",
    String(flags),
    "-d",
    shellQuote(url),
  ];

  if (packageName) {
    command.push(shellQuote(packageName));
  }

  runAdb(serial, ["shell", command.join(" ")], deps);
}

// ── Mobile OS & hardware simulation helpers ─────────────────────────

function assertRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be a finite number between ${min} and ${max} (got ${value})`);
  }
  return value;
}

function appendIntentExtras(
  args: string[],
  extras: Record<string, string | number | boolean> | undefined,
): void {
  if (!extras) return;
  for (const [key, value] of Object.entries(extras)) {
    validateExtraKey(key);
    if (typeof value === "boolean") {
      args.push("--ez", key, value ? "true" : "false");
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(`Invalid non-finite numeric extra for key "${key}"`);
      }
      args.push(Number.isInteger(value) ? "--ei" : "--ef", key, String(value));
    } else {
      args.push("--es", key, shellQuote(value));
    }
  }
}

/**
 * Post a real Android system notification via `cmd notification post` and optionally
 * broadcast a custom intent (`am broadcast`) when `payload.intentAction` is provided.
 *
 * Uses `execFileSync` array args and POSIX single-quoting on values handed to the remote
 * `adbd` `/system/bin/sh -c` shell so quotes, spaces, and metacharacters are never interpreted.
 */
export function adbSendPushNotification(
  serial: string,
  payload: AndroidPushNotificationPayload,
  deps?: AdbCommandDeps,
): void {
  const tag = payload.tag ?? "spana";
  const postArgs = ["shell", "cmd", "notification", "post"];
  if (payload.title) {
    postArgs.push("-t", shellQuote(payload.title));
  }
  postArgs.push(shellQuote(tag), shellQuote(payload.body));
  runAdb(serial, postArgs, deps);

  if (!payload.intentAction) return;

  const broadcastArgs = [
    "shell",
    "am",
    "broadcast",
    "-a",
    validateIntentAction(payload.intentAction),
  ];
  if (payload.packageName) {
    broadcastArgs.push("-p", validateAndroidPackage(payload.packageName));
  }
  broadcastArgs.push("--es", "title", shellQuote(payload.title));
  broadcastArgs.push("--es", "body", shellQuote(payload.body));
  if (payload.tag) {
    broadcastArgs.push("--es", "tag", shellQuote(payload.tag));
  }
  if (payload.channel) {
    broadcastArgs.push("--es", "channel", shellQuote(payload.channel));
  }
  appendIntentExtras(broadcastArgs, payload.extras);
  runAdb(serial, broadcastArgs, deps);
}

/**
 * Set the simulated GPS location on an Android emulator via `emu geo fix <lon> <lat>`.
 * Note that Android's emulator console expects longitude before latitude.
 */
export function adbSetLocation(
  serial: string,
  lat: number,
  lon: number,
  deps?: AdbCommandDeps,
): void {
  assertRange(lat, -90, 90, "Latitude");
  assertRange(lon, -180, 180, "Longitude");
  runEmulatorCommand(
    serial,
    "Geolocation emulation",
    ["geo", "fix", String(lon), String(lat)],
    deps,
  );
}

/** Override or reset Android battery level and charging state via `dumpsys battery`. */
export function adbSetBattery(serial: string, opts: BatteryOptions, deps?: AdbCommandDeps): void {
  if (opts.reset) {
    runAdb(serial, ["shell", "dumpsys", "battery", "reset"], deps);
    return;
  }
  if (opts.level !== undefined) {
    const level = Math.round(assertRange(opts.level, 0, 100, "Battery level"));
    runAdb(serial, ["shell", "dumpsys", "battery", "set", "level", String(level)], deps);
  }
  if (opts.charging !== undefined) {
    if (opts.charging) {
      runAdb(serial, ["shell", "dumpsys", "battery", "set", "ac", "1"], deps);
      runAdb(serial, ["shell", "dumpsys", "battery", "set", "status", "2"], deps);
    } else {
      runAdb(serial, ["shell", "dumpsys", "battery", "unplug"], deps);
      runAdb(serial, ["shell", "dumpsys", "battery", "set", "status", "3"], deps);
    }
  }
}

function normalizeStatusBarTime(time: string): string {
  const digits = time.replace(":", "");
  if (!/^(?:[01]\d|2[0-3])[0-5]\d$/.test(digits)) {
    throw new Error(`Invalid status bar time "${time}" (expected HH:mm or HHmm)`);
  }
  return digits;
}

/** Override or reset Android SystemUI Demo Mode status bar indicators. */
export function adbSetStatusBar(
  serial: string,
  opts: StatusBarOptions,
  deps?: AdbCommandDeps,
): void {
  if (opts.reset) {
    runAdb(
      serial,
      ["shell", "am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "exit"],
      deps,
    );
    return;
  }
  runAdb(serial, ["shell", "settings", "put", "global", "sysui_demo_allowed", "1"], deps);
  runAdb(
    serial,
    ["shell", "am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "enter"],
    deps,
  );
  if (opts.time !== undefined) {
    const hhmm = normalizeStatusBarTime(opts.time);
    runAdb(
      serial,
      [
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
        hhmm,
      ],
      deps,
    );
  }
  if (opts.wifiLevel !== undefined) {
    const level = Math.round(assertRange(opts.wifiLevel, 0, 4, "Wi-Fi level"));
    runAdb(
      serial,
      [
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
        String(level),
      ],
      deps,
    );
  }
  if (opts.batteryLevel !== undefined) {
    const level = Math.round(assertRange(opts.batteryLevel, 0, 100, "Battery level"));
    runAdb(
      serial,
      [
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
        String(level),
        "-e",
        "plugged",
        "false",
      ],
      deps,
    );
  }
  if (opts.notifications !== undefined) {
    runAdb(
      serial,
      [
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
        opts.notifications ? "true" : "false",
      ],
      deps,
    );
  }
}

/** Write plain text to the Android clipboard via `cmd clipboard`, falling back to `clipper.set`. */
export function adbSetClipboard(serial: string, text: string, deps?: AdbCommandDeps): void {
  const quoted = shellQuote(text);
  try {
    runAdb(serial, ["shell", "cmd", "clipboard", "set", "text", quoted], deps);
  } catch {
    runAdb(serial, ["shell", "am", "broadcast", "-a", "clipper.set", "-e", "text", quoted], deps);
  }
}

/** Read plain text from the Android clipboard via `cmd clipboard`, falling back to `clipper.get`. */
export function adbGetClipboard(serial: string, deps?: AdbCommandDeps): string {
  try {
    const output = runAdb(serial, ["shell", "cmd", "clipboard", "get"], deps);
    return output.replace(/\r?\n$/, "");
  } catch {
    const output = runAdb(serial, ["shell", "am", "broadcast", "-a", "clipper.get"], deps);
    const match = /data="([^"]*)"/.exec(output);
    return match?.[1] ?? "";
  }
}

/**
 * Trigger a shake gesture on Android.
 * On emulators, pulses accelerometer values via `emu sensor set acceleration`.
 * Also sends `KEYCODE_MENU` (82) so React Native / dev-menu listeners open as expected.
 */
export function adbShake(serial: string, deps?: AdbCommandDeps): void {
  if (serial.startsWith("emulator-")) {
    runEmulatorCommand(
      serial,
      "Shake simulation",
      ["sensor", "set", "acceleration", "0:9.81:25"],
      deps,
    );
    runEmulatorCommand(
      serial,
      "Shake simulation",
      ["sensor", "set", "acceleration", "0:9.81:0"],
      deps,
    );
  }
  runAdb(serial, ["shell", "input", "keyevent", "KEYCODE_MENU"], deps);
}

/** Deliver a `RUNNING_CRITICAL` memory trim warning to an Android app process. */
export function adbTriggerMemoryWarning(
  serial: string,
  packageName: string,
  deps?: AdbCommandDeps,
): void {
  const pkg = validateAndroidPackage(packageName);
  runAdb(serial, ["shell", "am", "send-trim-memory", pkg, "RUNNING_CRITICAL"], deps);
}

/** Press a unified cross-platform hardware key on Android via `input keyevent`. */
export function adbPressHardwareKey(serial: string, key: HardwareKey, deps?: AdbCommandDeps): void {
  const keyCode = ANDROID_HARDWARE_KEY_MAP[key];
  if (!keyCode) {
    throw new Error(
      `Unsupported hardware key "${key}" on Android. Supported keys: ${Object.keys(ANDROID_HARDWARE_KEY_MAP).join(", ")}`,
    );
  }
  runAdb(serial, ["shell", "input", "keyevent", keyCode], deps);
}
