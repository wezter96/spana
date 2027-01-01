import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Effect } from "effect";
import { uncheckedCast } from "./unchecked-generic.js";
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

  test("resolveArtifactConfig ignores explicitly undefined override values", () => {
    const resolved = resolveArtifactConfig(
      uncheckedCast<Parameters<typeof resolveArtifactConfig>[0]>({
        captureOnFailure: undefined,
        screenshot: undefined,
        outputDir: undefined,
      }),
    );
    expect(resolved.captureOnFailure).toBe(true);
    expect(resolved.screenshot).toBe(true);
    expect(resolved.outputDir).toBe("./spana-output");
  });

  test("safe artifact names collapse hostile characters with exact boundaries", () => {
    const outputDir = join(tempDir, "safe-names");
    expect(
      flowArtifactDir(resolveArtifactConfig({ outputDir }), 'a/b\\c:d*e?f"g<h>i|j', "web"),
    ).toBe(join(outputDir, "a_b_c_d_e_f_g_h_i_j-web"));
    expect(flowArtifactDir(resolveArtifactConfig({ outputDir }), "___///___", "___")).toBe(
      join(outputDir, "artifact-artifact"),
    );
    const longName = flowArtifactDir(
      resolveArtifactConfig({ outputDir }),
      `${"x".repeat(100)}end`,
      "web",
    );
    expect(longName.length - outputDir.length - 5).toBeLessThanOrEqual(80);
  });

  test("captureArtifacts honors passed and failed capture switches", async () => {
    const driver = createDriver();
    const outputDir = join(tempDir, "capture-switches");
    const config = resolveArtifactConfig({
      outputDir,
      captureOnFailure: false,
      captureOnSuccess: true,
      consoleLogs: false,
      jsErrors: false,
      har: false,
    });
    expect(await captureArtifacts(driver, config, "capture switches", "web", "failed")).toEqual([]);
    expect(
      (await captureArtifacts(driver, config, "capture switches", "web", "passed")).map(
        (attachment) => attachment.name,
      ),
    ).toEqual(["passed-screenshot", "passed-hierarchy"]);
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

  test("captureArtifacts writes DOM snapshots only for failed flows with HTML", async () => {
    const driver = createDriver({
      evaluate: <T>() => Effect.succeed(uncheckedCast<T>("<html><body>failed</body></html>")),
    });
    const config = resolveArtifactConfig({
      outputDir: join(tempDir, "dom-snapshots"),
      screenshot: false,
      captureOnSuccess: true,
    });

    const failed = await captureArtifacts(driver, config, "dom snapshot", "web", "failed");
    const failedNames = failed.map((attachment) => attachment.name);
    expect(failedNames).toContain("failed-dom-snapshot");
    const snapshot = failed.find((attachment) => attachment.name === "failed-dom-snapshot");
    if (!snapshot) throw new Error("expected DOM snapshot");
    expect(readFileSync(snapshot.path, "utf8")).toBe("<html><body>failed</body></html>");

    const passed = await captureArtifacts(driver, config, "dom snapshot", "web", "passed");
    expect(passed.map((attachment) => attachment.name)).not.toContain("passed-dom-snapshot");
  });

  test("captureArtifacts skips native DOM snapshots without a connected DOM channel", async () => {
    const driver = createDriver({
      evaluate: <T>() => Effect.succeed(uncheckedCast<T>("<html><body>failed</body></html>")),
    });
    const config = resolveArtifactConfig({
      outputDir: join(tempDir, "native-dom-snapshots"),
      screenshot: false,
    });
    const attachments = await captureArtifacts(
      driver,
      config,
      "native snapshot",
      "android",
      "failed",
    );
    expect(attachments.map((attachment) => attachment.name)).not.toContain("failed-dom-snapshot");
  });

  test("captureArtifacts writes nonempty HAR and driver logs with exact formats", async () => {
    const driver = createDriver({
      getHAR: () =>
        Effect.succeed(
          uncheckedCast<never>({
            log: { entries: [{ request: { url: "https://example.test" } }] },
          }),
        ),
      getDriverLogs: () => Effect.succeed(["first", "second"]),
    });
    const config = resolveArtifactConfig({
      outputDir: join(tempDir, "har-driver-logs"),
      screenshot: false,
      uiHierarchy: false,
      consoleLogs: false,
      jsErrors: false,
    });

    const attachments = await captureArtifacts(driver, config, "diagnostics", "web", "failed");
    expect(attachments.map((attachment) => attachment.name)).toEqual([
      "failed-network-har",
      "failed-driver-logs",
    ]);
    const [har, logs] = attachments;
    if (!har || !logs) throw new Error("expected diagnostic attachments");
    expect(JSON.parse(readFileSync(har.path, "utf8"))).toEqual({
      log: { entries: [{ request: { url: "https://example.test" } }] },
    });
    expect(readFileSync(logs.path, "utf8")).toBe("first\nsecond");
  });

  test("captureArtifacts omits empty diagnostic collections", async () => {
    const driver = createDriver({
      getConsoleLogs: () => Effect.succeed([]),
      getJSErrors: () => Effect.succeed([]),
      getHAR: () => Effect.succeed(uncheckedCast<never>({ log: { entries: [] } })),
      getDriverLogs: () => Effect.succeed([]),
    });
    const config = resolveArtifactConfig({
      outputDir: join(tempDir, "empty-diagnostics"),
      screenshot: false,
      uiHierarchy: false,
    });
    expect(await captureArtifacts(driver, config, "empty diagnostics", "web", "failed")).toEqual(
      [],
    );
  });

  test("disabled diagnostic flags do not query their driver providers", async () => {
    let queries = 0;
    const observe = <T>(value: T) => {
      queries++;
      return Effect.succeed(value);
    };
    const driver = createDriver({
      getConsoleLogs: () => observe([{ type: "info", text: "ready" }]),
      getJSErrors: () => observe([{ name: "Error", message: "boom" }]),
      getHAR: () => observe(uncheckedCast<never>({ log: { entries: [{}] } })),
    });
    const config = resolveArtifactConfig({
      outputDir: join(tempDir, "disabled-diagnostics"),
      screenshot: false,
      uiHierarchy: false,
      consoleLogs: false,
      jsErrors: false,
      har: false,
    });

    expect(await captureArtifacts(driver, config, "disabled diagnostics", "web", "failed")).toEqual(
      [],
    );
    expect(queries).toBe(0);
  });

  test("best-effort diagnostic provider failures produce no attachments", async () => {
    const driver = createDriver({
      takeScreenshot: Effect.fail(new DriverError({ message: "screenshot failed" })),
      dumpHierarchy: Effect.fail(new DriverError({ message: "hierarchy failed" })),
      getConsoleLogs: () => Effect.fail(new DriverError({ message: "console failed" })),
      getJSErrors: () => Effect.fail(new DriverError({ message: "errors failed" })),
      getHAR: () => Effect.fail(new DriverError({ message: "har failed" })),
      getDriverLogs: () => Effect.fail(new DriverError({ message: "logs failed" })),
    });
    const config = resolveArtifactConfig({ outputDir: join(tempDir, "failing-diagnostics") });

    expect(await captureArtifacts(driver, config, "failing diagnostics", "web", "failed")).toEqual(
      [],
    );
  });

  test("captureStepScreenshot honors disabled screenshots before querying the driver", async () => {
    let screenshots = 0;
    const driver = createDriver({
      takeScreenshot: Effect.suspend(() => {
        screenshots++;
        return Effect.fail(new DriverError({ message: "must not capture" }));
      }),
    });
    const attachment = await captureStepScreenshot(
      driver,
      resolveArtifactConfig({ outputDir: join(tempDir, "disabled-steps"), screenshot: false }),
      "flow",
      "web",
      0,
      "step",
    );
    expect(attachment).toBeUndefined();
    expect(screenshots).toBe(0);
  });

  test("captureStepScreenshot writes explicitly empty provided bytes", async () => {
    const attachment = await captureStepScreenshot(
      createDriver({
        takeScreenshot: Effect.fail(new DriverError({ message: "must not capture" })),
      }),
      resolveArtifactConfig({ outputDir: join(tempDir, "empty-step") }),
      "flow",
      "web",
      0,
      "empty screenshot",
      new Uint8Array(),
    );
    if (!attachment) throw new Error("expected empty screenshot attachment");
    expect(attachment.path).toContain("000-empty_screenshot.png");
    expect(readFileSync(attachment.path)).toHaveLength(0);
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
