import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Effect } from "effect";
import type { DeviceInfo } from "../schemas/device.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import {
  captureArtifacts,
  captureStepScreenshot,
  flowArtifactDir,
  resolveArtifactConfig,
} from "./artifacts.js";

const tempDir = mkdtempSync(join(tmpdir(), "spana-artifacts-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function createDriver(overrides: Partial<RawDriverService> = {}): RawDriverService {
  const deviceInfo: DeviceInfo = {
    platform: "web",
    deviceId: "playwright",
    name: "Chromium",
    isEmulator: false,
    screenWidth: 1280,
    screenHeight: 720,
    driverType: "playwright",
  };

  return {
    dumpHierarchy: Effect.succeed('{"tree":true}'),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1, 2, 3])),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "evaluate not implemented in stub" })),
    ...overrides,
  };
}

describe("artifacts", () => {
  test("flowArtifactDir keeps hostile platform names inside the output directory", () => {
    const outputDir = join(tempDir, "artifact-output");
    const dir = flowArtifactDir(
      resolveArtifactConfig({ outputDir }),
      "checkout",
      "../../../outside",
    );

    expect(relative(outputDir, dir).startsWith("..")).toBe(false);
  });

  test("resolveArtifactConfig merges overrides over defaults", () => {
    expect(
      resolveArtifactConfig({ captureOnSuccess: true, outputDir: "first" }, undefined, {
        screenshot: false,
        outputDir: "final",
      }),
    ).toEqual({
      outputDir: "final",
      captureOnFailure: true,
      captureOnSuccess: true,
      captureSteps: false,
      screenshot: false,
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
    });
  });

  test("captureArtifacts writes screenshot and hierarchy files", async () => {
    const driver = createDriver();
    const config = resolveArtifactConfig({
      outputDir: join(tempDir, "capture"),
      captureOnFailure: true,
      screenshot: true,
      uiHierarchy: true,
    });

    const attachments = await captureArtifacts(driver, config, "Flow / Name", "web", "failed");

    expect(attachments).toHaveLength(2);
    expect(attachments.map((attachment) => attachment.name)).toEqual([
      "failed-screenshot",
      "failed-hierarchy",
    ]);
    const hierarchyAttachment = attachments[1];
    if (!hierarchyAttachment) throw new Error("expected hierarchy attachment");
    expect(readFileSync(hierarchyAttachment.path, "utf8")).toBe('{"tree":true}');
  });

  test("JPEG diagnostics keep their encoding in both flow and step attachments", async () => {
    const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
    const driver = createDriver({ takeScreenshot: Effect.succeed(bytes) });
    const config = resolveArtifactConfig({ outputDir: join(tempDir, "jpeg") });
    const [flow] = await captureArtifacts(driver, config, "JPEG", "ios", "failed");
    const step = await captureStepScreenshot(driver, config, "JPEG", "ios", 1, "tap", bytes);
    for (const attachment of [flow, step]) {
      if (!attachment) throw new Error("Missing screenshot");
      expect(attachment.contentType).toBe("image/jpeg");
      expect(attachment.path.endsWith(".jpg")).toBe(true);
      expect(readFileSync(attachment.path).equals(bytes)).toBe(true);
    }
  });

  test("captureStepScreenshot uses the provided bytes and names files safely", async () => {
    const attachment = await captureStepScreenshot(
      createDriver(),
      resolveArtifactConfig({ outputDir: join(tempDir, "steps") }),
      "Flow / Name",
      "web",
      7,
      "take screenshot / home",
      new Uint8Array([9, 8, 7]),
    );

    expect(attachment?.name).toBe("take screenshot / home");
    expect(attachment?.path).toContain("007-take_screenshot_home.png");
    expect(attachment ? existsSync(attachment.path) : false).toBe(true);
    expect(attachment ? Array.from(readFileSync(attachment.path)) : []).toEqual([9, 8, 7]);
  });

  test("captureArtifacts writes web console log and JS error files when available", async () => {
    const driver = createDriver({
      getConsoleLogs: () => Effect.succeed([{ type: "info", text: "ready" }]),
      getJSErrors: () => Effect.succeed([{ name: "Error", message: "boom" }]),
    });
    const config = resolveArtifactConfig({
      outputDir: join(tempDir, "web-diagnostics"),
      captureOnFailure: true,
      screenshot: false,
      uiHierarchy: false,
      consoleLogs: true,
      jsErrors: true,
    });

    const attachments = await captureArtifacts(driver, config, "Web diagnostics", "web", "failed");

    expect(attachments.map((attachment) => attachment.name)).toEqual([
      "failed-console-logs",
      "failed-js-errors",
    ]);
    const [logsAttachment, errorsAttachment] = attachments;
    if (!logsAttachment || !errorsAttachment) throw new Error("expected log and error attachments");
    expect(JSON.parse(readFileSync(logsAttachment.path, "utf8"))).toEqual([
      { type: "info", text: "ready" },
    ]);
    expect(JSON.parse(readFileSync(errorsAttachment.path, "utf8"))).toEqual([
      { name: "Error", message: "boom" },
    ]);
  });
});
