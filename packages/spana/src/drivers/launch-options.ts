import { whenObj, ifDefined } from "../core/compact.js";
import type { Platform } from "../schemas/selector.js";
import type { DeviceStateConfig, LaunchOptions } from "./raw-driver.js";

interface SplitLocale {
  language?: string;
  remainder?: string;
}

interface AppiumDeviceStateCapabilities {
  "appium:language"?: string;
  "appium:locale"?: string;
  "appium:appTimeZone"?: string;
  "appium:timeZone"?: string;
}

interface IOSLaunchConfiguration {
  arguments?: string[];
  environment?: Record<string, string>;
}

function splitLocale(locale?: string): SplitLocale {
  if (!locale) return {};
  const [language, ...rest] = locale.split(/[-_]/).filter(Boolean);
  if (!language || rest.length === 0) {
    return {};
  }
  return { language, remainder: rest.join("_") };
}

function resolveAndroidDeviceState(deviceState?: DeviceStateConfig): DeviceStateConfig {
  if (!deviceState) return {};
  const split = splitLocale(deviceState.locale);
  return {
    ...ifDefined(deviceState.language ?? split.language, (value) => ({ language: value })),
    ...ifDefined(split.remainder ?? deviceState.locale, (value) => ({ locale: value })),
    ...ifDefined(deviceState.timeZone, (value) => ({ timeZone: value })),
  };
}

function resolveIOSDeviceState(deviceState?: DeviceStateConfig): DeviceStateConfig {
  if (!deviceState) return {};
  const split = splitLocale(deviceState.locale);
  const language = deviceState.language ?? split.language;
  const locale =
    deviceState.locale && split.remainder && language
      ? `${language}_${split.remainder}`
      : deviceState.locale && !split.remainder && language && deviceState.locale !== language
        ? `${language}_${deviceState.locale}`
        : deviceState.locale?.replaceAll("-", "_");

  return {
    ...ifDefined(language, (value) => ({ language: value })),
    ...ifDefined(locale, (value) => ({ locale: value })),
    ...ifDefined(deviceState.timeZone, (value) => ({ timeZone: value })),
  };
}

function validateAndroidDeviceState(normalizedState: DeviceStateConfig): void {
  const hasLanguage = Boolean(normalizedState.language);
  const hasLocale = Boolean(normalizedState.locale);
  if (hasLanguage !== hasLocale) {
    throw new Error(
      "Appium Android deviceState requires both language and locale when either is provided.",
    );
  }
}

function serializeIOSLaunchArgument(key: string, value: unknown): string {
  const invalid = () =>
    new Error(
      `iOS launch argument "${key}" must be a string, finite number, boolean, null, or JSON-serializable value`,
    );
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalid();
    return String(value);
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw invalid();
  }
  if (typeof serialized === "string") return serialized;
  throw invalid();
}

function appendIOSLaunchArguments(argumentsList: string[], options: LaunchOptions): void {
  if (!options.launchArguments) return;
  for (const [key, value] of Object.entries(options.launchArguments)) {
    argumentsList.push(`-${key}`, serializeIOSLaunchArgument(key, value));
  }
}

export function mergeLaunchOptions<R extends string = string>(
  base?: LaunchOptions<R>,
  override?: LaunchOptions<R>,
): LaunchOptions<R> | undefined {
  if (!base && !override) return undefined;

  return {
    ...base,
    ...override,
    ...whenObj(base?.launchArguments || override?.launchArguments, {
      launchArguments: { ...base?.launchArguments, ...override?.launchArguments },
    }),
    ...whenObj(base?.deviceState || override?.deviceState, {
      deviceState: { ...base?.deviceState, ...override?.deviceState },
    }),
  };
}

export function hasLaunchDeviceState(deviceState?: DeviceStateConfig): boolean {
  return Boolean(deviceState?.language || deviceState?.locale || deviceState?.timeZone);
}

/** True when a launch has nothing to apply: no state clearing, deep link, arguments or device state. */
export function isPlainLaunch(opts?: LaunchOptions): boolean {
  return !(
    opts?.clearState ||
    opts?.clearKeychain ||
    opts?.deepLink ||
    hasLaunchDeviceState(opts?.deviceState) ||
    (opts?.launchArguments && Object.keys(opts.launchArguments).length > 0)
  );
}

export function deviceStateToAppiumCapabilities(
  platform: Extract<Platform, "android" | "ios">,
  deviceState?: DeviceStateConfig,
): AppiumDeviceStateCapabilities {
  const normalizedState =
    platform === "android"
      ? resolveAndroidDeviceState(deviceState)
      : resolveIOSDeviceState(deviceState);
  if (platform === "android") {
    validateAndroidDeviceState(normalizedState);
  }

  const capabilities: AppiumDeviceStateCapabilities = {};
  if (normalizedState.language) {
    capabilities["appium:language"] = normalizedState.language;
  }
  if (normalizedState.locale) {
    capabilities["appium:locale"] = normalizedState.locale;
  }
  if (normalizedState.timeZone) {
    if (platform === "ios") {
      capabilities["appium:appTimeZone"] = normalizedState.timeZone;
    } else {
      capabilities["appium:timeZone"] = normalizedState.timeZone;
    }
  }

  return capabilities;
}

export function buildIOSLaunchConfiguration(
  options?: LaunchOptions,
): IOSLaunchConfiguration | undefined {
  if (!options) return undefined;

  const argumentsList: string[] = [];
  const environment: Record<string, string> = {};
  const normalizedState = resolveIOSDeviceState(options.deviceState);

  if (normalizedState.language) {
    argumentsList.push("-AppleLanguages", `(${normalizedState.language})`);
  }
  if (normalizedState.locale) {
    argumentsList.push("-AppleLocale", normalizedState.locale);
  }
  appendIOSLaunchArguments(argumentsList, options);
  if (normalizedState.timeZone) {
    environment.TZ = normalizedState.timeZone;
  }

  const hasEnvironment = Object.keys(environment).length > 0;
  if (argumentsList.length === 0 && !hasEnvironment) {
    return undefined;
  }

  return {
    ...ifDefined(argumentsList.length > 0 ? argumentsList : undefined, (defined) => ({
      arguments: defined,
    })),
    ...ifDefined(hasEnvironment ? environment : undefined, (defined) => ({ environment: defined })),
  };
}
