import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import { createStepRecorder } from "./step-recorder.js";
import { resolveArtifactConfig } from "./artifacts.js";

const tempDir = mkdtempSync(join(tmpdir(), "spana-step-recorder-boundary-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function createDriver(evaluate?: RawDriverService["evaluate"]): RawDriverService {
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
    dumpHierarchy: Effect.succeed("{}"),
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
    evaluate: evaluate ?? (() => Effect.fail(new DriverError({ message: "stub" }))),
  };
}

function recorder(dir: string, extra: Parameters<typeof resolveArtifactConfig>[0] = {}) {
  return createStepRecorder(
    createDriver(),
    resolveArtifactConfig({ outputDir: join(tempDir, dir), ...extra }),
    "Flow",
    "web",
  );
}

describe("step result shape boundaries", () => {
  test("passing steps omit timings, attachments and error keys entirely", async () => {
    const rec = recorder("shape-pass");
    await rec.runStep("tap", async () => undefined);
    const [step] = rec.getSteps();
    expect(step?.status).toBe("passed");
    expect("timings" in (step ?? {})).toBe(false);
    expect("attachments" in (step ?? {})).toBe(false);
    expect("error" in (step ?? {})).toBe(false);
  });

  test("startedAtMs appears only when flowStart was provided", async () => {
    const withStart = createStepRecorder(
      createDriver(),
      resolveArtifactConfig({ outputDir: join(tempDir, "shape-start") }),
      "Flow",
      "web",
      1000,
    );
    await withStart.runStep("tap", async () => undefined);
    expect(typeof withStart.getSteps()[0]?.startedAtMs).toBe("number");

    const without = recorder("shape-nostart");
    await without.runStep("tap", async () => undefined);
    expect("startedAtMs" in (without.getSteps()[0] ?? {})).toBe(false);
  });

  test("non-error thrown values are stringified exactly", async () => {
    const rec = recorder("shape-thrown");
    await rec
      .runStep("explode", async () => {
        await Promise.reject(42);
      })
      .catch(() => undefined);
    expect(rec.getSteps()[0]?.error).toBe("42");
  });

  test("failure stack is empty before any failure and set after one", async () => {
    const rec = recorder("shape-stack");
    expect(rec.getLastFailureStack?.()).toBeUndefined();
    await rec.runStep("ok", async () => undefined);
    expect(rec.getLastFailureStack?.()).toBeUndefined();
    await rec
      .runStep("bad", async () => {
        throw new Error("nope");
      })
      .catch(() => undefined);
    expect(typeof rec.getLastFailureStack?.()).toBe("string");
  });

  test("captureScreenshot without captureSteps produces no attachments", async () => {
    const rec = recorder("shape-nocap");
    await rec.runStep("tap", async () => undefined, { captureScreenshot: true });
    expect("attachments" in (rec.getSteps()[0] ?? {})).toBe(false);
  });
});

describe("screenshot step boundaries", () => {
  test("falls back to the command as attachment name", async () => {
    const rec = recorder("shot-default");
    await rec.runScreenshotStep("visual.check", async () => new Uint8Array([1]));
    expect(rec.getSteps()[0]?.attachments?.[0]?.name).toBe("visual.check");
  });

  test("failed actions record the failure and rethrow", async () => {
    const rec = recorder("shot-fail");
    let thrown: unknown;
    try {
      await rec.runScreenshotStep("visual.check", async () => {
        throw new Error("camera broke");
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(rec.getSteps()[0]).toMatchObject({ status: "failed", error: "camera broke" });
  });
});

describe("batch step boundaries", () => {
  test("without flowStart no startedAtMs is synthesized", () => {
    const rec = recorder("batch-nostart");
    rec.recordBatchSteps?.([{ command: "tap", status: "passed", durationMs: 5 }], 500);
    expect("startedAtMs" in (rec.getSteps()[0] ?? {})).toBe(false);
  });

  test("original step fields survive the copy", () => {
    const rec = recorder("batch-fields");
    rec.recordBatchSteps?.(
      [{ command: "tap", status: "failed", durationMs: 5, error: "boom", selector: { text: "x" } }],
      500,
    );
    expect(rec.getSteps()[0]).toMatchObject({ error: "boom", selector: { text: "x" } });
  });
});

describe("effect step boundaries", () => {
  test("successful effects record a passing step and return the value", async () => {
    const rec = recorder("fx-pass");
    const value = await Effect.runPromise(rec.recordEffect!("fx.step", Effect.succeed(42)));
    expect(value).toBe(42);
    expect(rec.getSteps()[0]).toMatchObject({ command: "fx.step", status: "passed" });
  });

  test("failed effects record the error message and propagate the failure", async () => {
    const rec = recorder("fx-fail");
    const exit = await Effect.runPromiseExit(
      rec.recordEffect!("fx.step", Effect.fail(new DriverError({ message: "fx boom" }))),
    );
    expect(exit._tag).toBe("Failure");
    expect(rec.getSteps()[0]).toMatchObject({ status: "failed", error: "fx boom" });
  });

  test("interrupted effects record an interrupted failure", async () => {
    const rec = recorder("fx-interrupt");
    const fiber = Effect.runFork(rec.recordEffect!("fx.step", Effect.never));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(rec.getSteps()[0]).toMatchObject({ status: "failed", error: "interrupted" });
  });

  test("the call site stack is reported for failed effect steps", async () => {
    const rec = recorder("fx-callsite");
    await Effect.runPromiseExit(
      rec.recordEffect!("fx.step", Effect.fail(new DriverError({ message: "x" })), {
        callSite: { stack: "custom-stack-trace" },
      }),
    );
    expect(rec.getLastFailureStack?.()).toBe("custom-stack-trace");
  });
});

describe("effect step screenshot capture boundaries", () => {
  test("captureScreenshot effect steps attach the driver screenshot bytes", async () => {
    const rec = createStepRecorder(
      createDriver(),
      resolveArtifactConfig({
        outputDir: join(tempDir, "fx-shot"),
        captureSteps: true,
        screenshot: true,
      }),
      "Flow",
      "web",
    );
    await Effect.runPromise(
      rec.recordEffect!("fx.visual", Effect.succeed("done"), { captureScreenshot: true }),
    );
    const [step] = rec.getSteps();
    expect(step?.status).toBe("passed");
    expect(step?.attachments).toHaveLength(1);
    expect(step?.attachments?.[0]?.name).toBe("fx.visual");
  });

  test("captureScreenshot has no effect when captureSteps is off", async () => {
    const rec = recorder("fx-shot-off");
    await Effect.runPromise(
      rec.recordEffect!("fx.visual", Effect.succeed("done"), { captureScreenshot: true }),
    );
    expect("attachments" in (rec.getSteps()[0] ?? {})).toBe(false);
  });
});

describe("dom snapshot gating boundaries", () => {
  test("disabled without trace even when domSnapshots is on", () => {
    const rec = recorder("dom-notrace", { domSnapshots: true });
    expect(rec.getDomSnapshots?.()).toBeUndefined();
  });

  test("disabled on non-web platforms even fully configured", () => {
    const rec = createStepRecorder(
      createDriver(),
      resolveArtifactConfig({
        outputDir: join(tempDir, "dom-platform"),
        trace: true,
        domSnapshots: true,
      }),
      "Flow",
      "android",
    );
    expect(rec.getDomSnapshots?.()).toBeUndefined();
  });

  test("enabled trace captures wall-clock refs even when evaluation fails", async () => {
    const rec = recorder("dom-on", { trace: true, domSnapshots: true });
    await rec.runStep("tap", async () => undefined, { captureScreenshot: true });
    const trace = rec.getDomSnapshots?.();
    expect(trace).toBeDefined();
    const [step] = rec.getSteps();
    const ref = step ? trace?.steps.get(step) : undefined;
    expect(ref?.wallTimeMs.end).toBeGreaterThanOrEqual(ref?.wallTimeMs.start ?? 0);
  });

  test("steps without captureScreenshot get no snapshot refs", async () => {
    const rec = recorder("dom-readonly", { trace: true, domSnapshots: true });
    await rec.runStep("tap", async () => undefined);
    const [step] = rec.getSteps();
    const trace = rec.getDomSnapshots?.();
    expect(step && trace?.steps.get(step)).toBeUndefined();
  });
});

describe("flush boundaries", () => {
  test("flushStepFrames is empty when filmstrip is disabled", async () => {
    const rec = recorder("flush-off");
    expect(await rec.flushStepFrames?.()).toEqual([]);
  });
});
