import { screenshotMime } from "./screenshot-format.js";
import { runEffectPromise } from "../effect/runtime.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { Effect } from "effect";
import type {
  ArtifactConfig as ArtifactConfigInput,
  HarArtifactOptions,
  StepFramesConfig,
} from "../schemas/config.js";
import type { Attachment } from "../report/types.js";
import { captureAndroidLogcat, captureIosSimulatorCrashLogs } from "../diagnostics/native-logs.js";

export interface ResolvedArtifactConfig {
  outputDir: string;
  captureOnFailure: boolean;
  captureOnSuccess: boolean;
  captureSteps: boolean;
  screenshot: boolean;
  uiHierarchy: boolean;
  consoleLogs: boolean;
  jsErrors: boolean;
  har: boolean | HarArtifactOptions;
  jsCoverage: boolean;
  /** Also map each flow's coverage to the app sources it ran (`--record-impact`). */
  recordImpact: boolean;
  impactIgnoreScripts?: string[];
  video: "off" | "on" | "retain-on-failure";
  playback: boolean;
  trace: boolean;
  domSnapshots: boolean;
  nativeLogs: boolean;
  stepFrames?: StepFramesConfig;
}

const DEFAULT_ARTIFACT_CONFIG: ResolvedArtifactConfig = {
  outputDir: "./spana-output",
  captureOnFailure: true,
  captureOnSuccess: false,
  captureSteps: false,
  screenshot: true,
  uiHierarchy: true,
  consoleLogs: true,
  jsErrors: true,
  har: true,
  jsCoverage: false,
  recordImpact: false,
  video: "off",
  playback: false,
  trace: false,
  domSnapshots: true,
  nativeLogs: false,
};

export function safeArtifactName(value: string): string {
  return (
    value
      .replaceAll(/[^a-zA-Z0-9-_]/g, "_")
      .replaceAll(/_+/g, "_")
      .replaceAll(/^_+|_+$/g, "")
      .slice(0, 80) || "artifact"
  );
}

const safeName = safeArtifactName;

export function flowArtifactDir(
  config: ResolvedArtifactConfig,
  flowName: string,
  platform: string,
): string {
  const dir = join(config.outputDir, `${safeName(flowName)}-${safeName(platform)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function createAttachment(name: string, contentType: string, path: string): Attachment {
  return { name, contentType, path };
}

function writeScreenshot(dir: string, stem: string, name: string, bytes: Uint8Array): Attachment {
  const mime = screenshotMime(bytes);
  const path = join(dir, stem + (mime === "image/jpeg" ? ".jpg" : ".png"));
  writeFileSync(path, bytes);
  return createAttachment(name, mime, path);
}

function writeJsonAttachment(
  dir: string,
  fileName: string,
  attachmentName: string,
  value: unknown,
): Attachment {
  const path = join(dir, fileName);
  writeFileSync(path, JSON.stringify(value, null, 2), "utf-8");
  return createAttachment(attachmentName, "application/json", path);
}

function writeTextAttachment(
  dir: string,
  fileName: string,
  attachmentName: string,
  value: string,
): Attachment {
  const path = join(dir, fileName);
  writeFileSync(path, value, "utf-8");
  return createAttachment(attachmentName, "text/plain", path);
}

export function resolveArtifactConfig(
  ...configs: Array<ArtifactConfigInput | undefined>
): ResolvedArtifactConfig {
  const resolved: ResolvedArtifactConfig = { ...DEFAULT_ARTIFACT_CONFIG };
  for (const config of configs) {
    if (!config) continue;
    const definedValues = Object.fromEntries(
      Object.entries(config).filter(([, value]) => value !== undefined),
    );
    Object.assign(resolved, definedValues);
  }
  return resolved;
}

type CaptureStatus = "passed" | "failed";

function shouldCaptureForStatus(config: ResolvedArtifactConfig, status: CaptureStatus): boolean {
  return (
    (status === "failed" && config.captureOnFailure) ||
    (status === "passed" && config.captureOnSuccess)
  );
}

async function captureScreenshotArtifact(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  dir: string,
  status: CaptureStatus,
): Promise<Attachment | undefined> {
  if (!config.screenshot) return undefined;
  try {
    const screenshot = await runEffectPromise(Effect.orDie(driver.takeScreenshot));
    return writeScreenshot(dir, "screenshot", `${status}-screenshot`, screenshot);
  } catch {
    // Screenshot capture failed — don't block test execution
    return undefined;
  }
}

async function captureDomSnapshotArtifact(
  driver: RawDriverService,
  dir: string,
  platform: string,
  status: CaptureStatus,
): Promise<Attachment | undefined> {
  if (status !== "failed") return undefined;
  if (platform !== "web" && !driver.domChannel?.isConnected()) return undefined;
  try {
    const html = await runEffectPromise(
      Effect.orDie(
        driver.evaluate<string>(
          "typeof document !== 'undefined' && document.documentElement ? document.documentElement.outerHTML : ''",
        ),
      ),
    );
    if (typeof html === "string" && html.length > 0) {
      const domPath = join(dir, "dom-snapshot.html");
      writeFileSync(domPath, html, "utf-8");
      return createAttachment(`${status}-dom-snapshot`, "text/html", domPath);
    }
  } catch {
    // Best-effort DOM snapshot on failure
  }
  return undefined;
}

async function captureHierarchyArtifacts(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  dir: string,
  platform: string,
  status: CaptureStatus,
): Promise<Attachment[]> {
  if (!config.uiHierarchy) return [];
  const results: Attachment[] = [];
  try {
    const hierarchy = await runEffectPromise(Effect.orDie(driver.dumpHierarchy));
    const path = join(dir, "hierarchy.json");
    writeFileSync(path, hierarchy, "utf-8");
    results.push(createAttachment(`${status}-hierarchy`, "application/json", path));
  } catch {
    // Hierarchy capture failed — don't block test execution
  }
  const domSnapshot = await captureDomSnapshotArtifact(driver, dir, platform, status);
  if (domSnapshot) results.push(domSnapshot);
  return results;
}

async function captureConsoleLogsArtifact(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  dir: string,
  status: CaptureStatus,
): Promise<Attachment | undefined> {
  if (!config.consoleLogs || !driver.getConsoleLogs) return undefined;
  try {
    const consoleLogs = await runEffectPromise(Effect.orDie(driver.getConsoleLogs()));
    if (consoleLogs.length > 0) {
      return writeJsonAttachment(dir, "console-logs.json", `${status}-console-logs`, consoleLogs);
    }
  } catch {
    // Console log capture failed — don't block test execution
  }
  return undefined;
}

async function captureJsErrorsArtifact(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  dir: string,
  status: CaptureStatus,
): Promise<Attachment | undefined> {
  if (!config.jsErrors || !driver.getJSErrors) return undefined;
  try {
    const jsErrors = await runEffectPromise(Effect.orDie(driver.getJSErrors()));
    if (jsErrors.length > 0) {
      return writeJsonAttachment(dir, "js-errors.json", `${status}-js-errors`, jsErrors);
    }
  } catch {
    // JS error capture failed — don't block test execution
  }
  return undefined;
}

async function captureHarArtifact(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  dir: string,
  status: CaptureStatus,
): Promise<Attachment | undefined> {
  if (!config.har || !driver.getHAR) return undefined;
  try {
    const har = await runEffectPromise(Effect.orDie(driver.getHAR()));
    if (har.log.entries.length > 0) {
      return writeJsonAttachment(dir, "network.har", `${status}-network-har`, har);
    }
  } catch {
    // HAR capture failed — don't block test execution
  }
  return undefined;
}

async function captureDriverLogsArtifact(
  driver: RawDriverService,
  dir: string,
  status: CaptureStatus,
): Promise<Attachment | undefined> {
  if (status !== "failed" || !driver.getDriverLogs) return undefined;
  try {
    const driverLogs = await runEffectPromise(Effect.orDie(driver.getDriverLogs()));
    if (driverLogs.length > 0) {
      return writeTextAttachment(
        dir,
        "driver-logs.txt",
        `${status}-driver-logs`,
        driverLogs.join("\n"),
      );
    }
  } catch {
    // Driver log capture failed — don't block test execution
  }
  return undefined;
}

async function captureAndroidLogcatArtifact(
  driver: RawDriverService,
  dir: string,
): Promise<Attachment | undefined> {
  try {
    const info = await runEffectPromise(Effect.orDie(driver.getDeviceInfo)).catch(() => null);
    const logcat = await captureAndroidLogcat(info?.deviceId);
    if (logcat) {
      return writeTextAttachment(dir, "android-logcat.txt", "android-logcat", logcat);
    }
  } catch {
    // Best-effort logcat collection
  }
  return undefined;
}

function captureIosCrashLogsArtifact(dir: string): Attachment | undefined {
  try {
    const crashes = captureIosSimulatorCrashLogs({ maxFiles: 3 });
    if (crashes.length > 0) {
      return writeJsonAttachment(dir, "ios-crash-logs.json", "ios-crash-logs", crashes);
    }
  } catch {
    // Best-effort crash log collection
  }
  return undefined;
}

async function captureNativeLogsArtifact(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  dir: string,
  platform: string,
  status: CaptureStatus,
): Promise<Attachment | undefined> {
  if (status !== "failed" || !config.nativeLogs) return undefined;
  if (platform === "android") return captureAndroidLogcatArtifact(driver, dir);
  if (platform === "ios") return captureIosCrashLogsArtifact(dir);
  return undefined;
}

function appendIfDefined(attachments: Attachment[], item: Attachment | undefined): void {
  if (item) attachments.push(item);
}

/** Capture artifacts (screenshot + hierarchy) from the current driver state */
export async function captureArtifacts(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  flowName: string,
  platform: string,
  status: CaptureStatus,
): Promise<Attachment[]> {
  if (!shouldCaptureForStatus(config, status)) return [];

  const attachments: Attachment[] = [];
  const dir = flowArtifactDir(config, flowName, platform);

  appendIfDefined(attachments, await captureScreenshotArtifact(driver, config, dir, status));
  attachments.push(...(await captureHierarchyArtifacts(driver, config, dir, platform, status)));
  appendIfDefined(attachments, await captureConsoleLogsArtifact(driver, config, dir, status));
  appendIfDefined(attachments, await captureJsErrorsArtifact(driver, config, dir, status));
  appendIfDefined(attachments, await captureHarArtifact(driver, config, dir, status));
  appendIfDefined(attachments, await captureDriverLogsArtifact(driver, dir, status));
  appendIfDefined(
    attachments,
    await captureNativeLogsArtifact(driver, config, dir, platform, status),
  );

  return attachments;
}

export async function captureStepScreenshot(
  driver: RawDriverService,
  config: ResolvedArtifactConfig,
  flowName: string,
  platform: string,
  stepIndex: number,
  stepName: string,
  screenshot?: Uint8Array,
): Promise<Attachment | undefined> {
  if (!config.screenshot) return undefined;

  try {
    const dir = join(flowArtifactDir(config, flowName, platform), "steps");
    mkdirSync(dir, { recursive: true });
    const stem = `${String(stepIndex).padStart(3, "0")}-${safeName(stepName)}`;
    const bytes = screenshot ?? (await runEffectPromise(Effect.orDie(driver.takeScreenshot)));
    return writeScreenshot(dir, stem, stepName, bytes);
  } catch {
    return undefined;
  }
}
