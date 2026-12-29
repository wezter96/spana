import { Predicate } from "effect";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "../core/type-guards.js";
import {
  formatConfigValidationError,
  validateConfig,
  type ConfigValidationError,
  type ProvConfig,
} from "../schemas/config.js";

const DEFAULT_CONFIG_CANDIDATES = ["spana.config.ts", "packages/spana/spana.config.ts"];

export interface LoadConfigOptions {
  configPath?: string | undefined;
  cwd?: string;
  allowMissing?: boolean;
}

export interface LoadedConfig {
  config: ProvConfig;
  configPath?: string;
}

function resolveIfRelative(baseDir: string, value: string): string {
  if (!value) {
    return value;
  }

  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function resolveAppPaths(config: ProvConfig, configDir: string): void {
  const apps = config.apps;
  if (!apps) return;

  if (apps.web?.appPath) {
    apps.web.appPath = resolveIfRelative(configDir, apps.web.appPath);
  }
  if (apps.android?.appPath) {
    apps.android.appPath = resolveIfRelative(configDir, apps.android.appPath);
  }
  if (apps.ios?.appPath) {
    apps.ios.appPath = resolveIfRelative(configDir, apps.ios.appPath);
  }
}

function resolveAppiumPaths(
  appium: NonNullable<NonNullable<ProvConfig["execution"]>["appium"]>,
  configDir: string,
): void {
  if (appium.capabilitiesFile) {
    appium.capabilitiesFile = resolveIfRelative(configDir, appium.capabilitiesFile);
  }
  if (appium.cloudProvider) {
    appium.cloudProvider = resolveIfRelative(configDir, appium.cloudProvider);
  }
  if (appium.browserstack?.app?.path) {
    appium.browserstack.app.path = resolveIfRelative(configDir, appium.browserstack.app.path);
  }
  if (appium.browserstack?.local?.binary) {
    appium.browserstack.local.binary = resolveIfRelative(
      configDir,
      appium.browserstack.local.binary,
    );
  }
  if (appium.saucelabs?.app?.path) {
    appium.saucelabs.app.path = resolveIfRelative(configDir, appium.saucelabs.app.path);
  }
  if (appium.saucelabs?.connect?.binary) {
    appium.saucelabs.connect.binary = resolveIfRelative(configDir, appium.saucelabs.connect.binary);
  }
}

function resolveConfigPaths(config: ProvConfig, configPath: string): ProvConfig {
  const configDir = dirname(configPath);

  if (config.flowDir) {
    config.flowDir = resolveIfRelative(configDir, config.flowDir);
  }
  if (config.artifacts?.outputDir) {
    config.artifacts.outputDir = resolveIfRelative(configDir, config.artifacts.outputDir);
  }
  resolveAppPaths(config, configDir);
  if (config.execution?.web?.storageState) {
    config.execution.web.storageState = resolveIfRelative(
      configDir,
      config.execution.web.storageState,
    );
  }
  if (config.execution?.appium) {
    resolveAppiumPaths(config.execution.appium, configDir);
  }
  if (config.visualRegression?.baselinesDir) {
    config.visualRegression.baselinesDir = resolveIfRelative(
      configDir,
      config.visualRegression.baselinesDir,
    );
  }
  if (config.defaults?.timingsFile) {
    config.defaults.timingsFile = resolveIfRelative(configDir, config.defaults.timingsFile);
  }

  return config;
}

function findConfigCandidate(options: LoadConfigOptions): string | null {
  const baseDir = options.cwd ? resolve(options.cwd) : process.cwd();
  const candidates = options.configPath
    ? [isAbsolute(options.configPath) ? options.configPath : resolve(baseDir, options.configPath)]
    : DEFAULT_CONFIG_CANDIDATES.map((candidate) => resolve(baseDir, candidate));
  const foundPath = candidates.find((candidate) => existsSync(candidate));

  if (foundPath) {
    return foundPath;
  }

  if (options.allowMissing && !options.configPath) {
    return null;
  }

  if (options.configPath) {
    throw new Error(`Config file not found: ${candidates[0]}`);
  }

  throw new Error(`No config file found. Looked in: ${candidates.join(", ")}`);
}

function isValidationIssue(
  value: unknown,
): value is { path: ReadonlyArray<PropertyKey>; message: string } {
  return isRecord(value) && Array.isArray(value["path"]) && typeof value["message"] === "string";
}

function isConfigValidationError(error: unknown): error is ConfigValidationError {
  return (
    Predicate.isError(error) &&
    error.name === "ConfigCheckError" &&
    "issues" in error &&
    Array.isArray(error.issues) &&
    error.issues.every(isValidationIssue)
  );
}

async function importRawConfig(foundPath: string): Promise<ProvConfig> {
  let imported: unknown;
  try {
    const mod: unknown = await import(pathToFileURL(foundPath).href);
    imported = mod;
  } catch (error) {
    const message = Predicate.isError(error) ? error.message : String(error);
    throw new Error(`Failed to load config at ${foundPath}: ${message}`, { cause: error });
  }

  const rawConfig = isRecord(imported) && "default" in imported ? imported["default"] : imported;

  try {
    return validateConfig(rawConfig);
  } catch (error) {
    if (isConfigValidationError(error)) {
      throw new Error(
        `Config validation failed for ${foundPath}:\n${formatConfigValidationError(error)}`,
        { cause: error },
      );
    }
    throw error;
  }
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const foundPath = findConfigCandidate(options);
  if (!foundPath) {
    return { config: {} };
  }

  const config = await importRawConfig(foundPath);
  return {
    config: resolveConfigPaths(config, foundPath),
    configPath: foundPath,
  };
}
