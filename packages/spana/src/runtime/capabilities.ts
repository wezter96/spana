import { Schema } from "effect";
import { readFile } from "node:fs/promises";
import type { AppiumExecutionConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import type { LaunchOptions } from "../drivers/raw-driver.js";
import { deviceStateToAppiumCapabilities } from "../drivers/launch-options.js";

type CapabilityValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly CapabilityValue[]
  | { readonly [key: string]: CapabilityValue };

type CapabilityRecord = Record<string, CapabilityValue>;

const CapabilitiesJsonSchema = Schema.fromJsonString(Schema.Json);

function isJsonObject(value: Schema.Json): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonCapabilities(raw: string): CapabilityRecord {
  const parsed = Schema.decodeSync(CapabilitiesJsonSchema)(raw);
  if (!isJsonObject(parsed)) {
    throw new TypeError("capabilities JSON must be an object");
  }
  return parsed;
}

function selectPlatformCapabilities(
  config: AppiumExecutionConfig,
  platform?: Platform,
): CapabilityRecord {
  if (platform === "android") return config.platformCapabilities?.android ?? {};
  if (platform === "ios") return config.platformCapabilities?.ios ?? {};
  return {};
}

async function loadFileCapabilities(
  config: AppiumExecutionConfig,
  capsPath?: string,
): Promise<CapabilityRecord> {
  const capsFilePath = capsPath ?? config.capabilitiesFile;
  if (!capsFilePath) return {};
  const raw = await readFile(capsFilePath, "utf-8");
  return parseJsonCapabilities(raw);
}

export interface ResolveCapabilitiesOptions {
  capsPath?: string | undefined;
  capsJson?: string | undefined;
  platform?: Platform;
  launchOptions?: LaunchOptions | undefined;
}

/**
 * Merge capabilities from five sources (later sources override earlier):
 * 1. Typed launchOptions.deviceState (mapped to Appium capabilities)
 * 2. Config file capabilities (execution.appium.capabilities)
 * 3. Platform-specific capabilities (execution.appium.platformCapabilities.{android|ios})
 * 4. Capabilities JSON file (--caps or execution.appium.capabilitiesFile)
 * 5. Inline CLI JSON (--caps-json)
 */
export async function resolveCapabilities(
  config: AppiumExecutionConfig,
  opts: ResolveCapabilitiesOptions,
): Promise<CapabilityRecord> {
  const configCaps = config.capabilities ?? {};
  const launchDeviceCaps =
    opts.platform === "android" || opts.platform === "ios"
      ? deviceStateToAppiumCapabilities(opts.platform, opts.launchOptions?.deviceState)
      : {};
  const platformCaps = selectPlatformCapabilities(config, opts.platform);
  const fileCaps = await loadFileCapabilities(config, opts.capsPath);
  const cliCaps = opts.capsJson ? parseJsonCapabilities(opts.capsJson) : {};

  return { ...launchDeviceCaps, ...configCaps, ...platformCaps, ...fileCaps, ...cliCaps };
}
