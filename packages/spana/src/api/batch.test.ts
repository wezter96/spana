import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { BatchRunResponse, BatchStepOp, DomChannel } from "../channels/dom-channel.js";
import { resolveArtifactConfig } from "../core/artifacts.js";
import { createStepRecorder } from "../core/step-recorder.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { createPromiseApp } from "./app.js";

function makeDriver(domChannel?: DomChannel): RawDriverService {
  return {
    domChannel,
    dumpHierarchy: Effect.succeed(
      JSON.stringify({
        id: "root",
        visible: true,
        enabled: true,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        children: [
          {
            id: "cm-title",
            text: "Context Manager",
            visible: true,
            enabled: true,
            clickable: true,
            bounds: { x: 10, y: 10, width: 120, height: 30 },
          },
        ],
      }),
    ),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    evaluate: () => Effect.succeed(uncheckedCast(undefined)),
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "batch-test",
      name: "BatchTest",
      isEmulator: true,
      screenWidth: 800,
      screenHeight: 600,
      driverType: "cdp",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
  };
}

describe("app.batch()", () => {
  test("executes compiled ops in 1 domChannel.runBatch call and records every step", async () => {
    let batchCalls = 0;
    let receivedOps: readonly BatchStepOp[] = [];
    const domChannel: DomChannel = {
      kind: "cdp",
      connect: async () => {},
      disconnect: async () => {},
      isConnected: () => true,
      evaluate: async () => uncheckedCast(undefined),
      evaluateInFrame: async () => uncheckedCast(undefined),
      query: async () => [],
      tapDom: async () => true,
      runBatch: async (ops): Promise<BatchRunResponse> => {
        batchCalls++;
        receivedOps = ops;
        return {
          ok: true,
          steps: [
            { command: "tap", selector: { testID: "btn" }, status: "passed", durationMs: 0.4 },
            {
              command: "expect.toHaveText",
              selector: { testID: "cm-title" },
              status: "passed",
              durationMs: 0.2,
            },
          ],
        };
      },
    };
    const driver = makeDriver(domChannel);
    const recorder = createStepRecorder(
      driver,
      resolveArtifactConfig({ outputDir: "/tmp/spana-batch-test", screenshot: false }),
      "batch-fast",
      "web",
    );
    const app = createPromiseApp(driver, "batch-app", { parse: (r) => JSON.parse(r) }, recorder, {
      platform: "web",
    });

    await app.batch([
      { op: "tap", selector: { testID: "btn" } },
      { op: "expectText", selector: { testID: "cm-title" }, text: "Context Manager", exact: true },
    ]);

    expect(batchCalls).toBe(1);
    expect(receivedOps).toHaveLength(2);
    expect(recorder.getSteps()).toHaveLength(2);
    expect(recorder.getSteps()[0]?.command).toBe("tap");
    expect(recorder.getSteps()[1]?.command).toBe("expect.toHaveText");
  });

  test("records failing batch step and throws with index and message", async () => {
    const domChannel: DomChannel = {
      kind: "cdp",
      connect: async () => {},
      disconnect: async () => {},
      isConnected: () => true,
      evaluate: async () => uncheckedCast(undefined),
      evaluateInFrame: async () => uncheckedCast(undefined),
      query: async () => [],
      tapDom: async () => true,
      runBatch: async (): Promise<BatchRunResponse> => ({
        ok: false,
        failedIndex: 1,
        error: 'expected "Admin" got "Viewer"',
        steps: [
          { command: "tap", selector: { testID: "tab" }, status: "passed", durationMs: 0.3 },
          {
            command: "expect.toHaveText",
            selector: { testID: "role-badge" },
            status: "failed",
            durationMs: 500,
            error: 'expected "Admin" got "Viewer"',
          },
        ],
      }),
    };
    const driver = makeDriver(domChannel);
    const recorder = createStepRecorder(
      driver,
      resolveArtifactConfig({ outputDir: "/tmp/spana-batch-test", screenshot: false }),
      "batch-fail",
      "web",
    );
    const app = createPromiseApp(driver, "batch-app", { parse: (r) => JSON.parse(r) }, recorder, {
      platform: "web",
    });

    let caught = "";
    try {
      await app.batch([
        { op: "tap", selector: { testID: "tab" } },
        { op: "expectText", selector: { testID: "role-badge" }, text: "Admin", exact: true },
      ]);
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain("#1");
    expect(caught).toContain("expect.toHaveText");
    expect(caught).toContain("Viewer");
    expect(recorder.getSteps()).toHaveLength(2);
    expect(recorder.getSteps()[1]?.status).toBe("failed");
  });

  test("falls back to cross-platform app/expect calls when domChannel.runBatch is absent", async () => {
    const driver = makeDriver(undefined);
    const recorder = createStepRecorder(
      driver,
      resolveArtifactConfig({ outputDir: "/tmp/spana-batch-test", screenshot: false }),
      "batch-fallback",
      "web",
    );
    const app = createPromiseApp(driver, "batch-app", { parse: (r) => JSON.parse(r) }, recorder, {
      platform: "web",
    });

    await app.batch([
      { op: "expectVisible", selector: { testID: "cm-title" } },
      { op: "expectText", selector: { testID: "cm-title" }, text: "Context Manager", exact: true },
    ]);

    expect(recorder.getSteps()).toHaveLength(2);
    expect(recorder.getSteps()[0]?.status).toBe("passed");
    expect(recorder.getSteps()[1]?.status).toBe("passed");
  });

  test("dispatches driver.runBatch and supports fluent BatchBuilder callback", async () => {
    let calls = 0;
    let opsSeen: readonly BatchStepOp[] = [];
    const driver: RawDriverService = {
      ...makeDriver(undefined),
      runBatch: (ops) => {
        calls++;
        opsSeen = ops;
        return Effect.succeed({
          ok: true,
          steps: ops.map((op) => ({
            command: op.op,
            status: "passed" as const,
            durationMs: 0.1,
          })),
        });
      },
    };
    const app = createPromiseApp(
      driver,
      "native-batch",
      { parse: (r) => JSON.parse(r) },
      undefined,
      {
        platform: "linux",
      },
    );

    await app.batch((b) =>
      b
        .tap({ testID: "dark" })
        .fill({ testID: "search" }, "blood")
        .expectVisible({ testID: "result" })
        .expectText({ testID: "result" }, "ok", { exact: true }),
    );

    expect(calls).toBe(1);
    expect(opsSeen).toHaveLength(4);
    expect(opsSeen[0]?.op).toBe("tap");
    expect(opsSeen[3]?.op).toBe("expectText");
  });
});
