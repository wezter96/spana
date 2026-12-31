import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { flow } from "../../api/flow.js";
import {
  buildDeviceSelectionArgs,
  countFlowsByPlatform,
  killActiveChildren,
  launchBackgroundTestRun,
  createStdoutEventHandler,
  mapAttachments as mapAttachmentsForTest,
  processStreamedLine as processStreamedLineForTest,
} from "./tests.js";

describe("buildDeviceSelectionArgs", () => {
  test("returns no flags when there are no explicit device IDs", () => {
    expect(buildDeviceSelectionArgs([{ platform: "web" }, { platform: "android" }])).toEqual([]);
  });

  test("uses --device for a single explicitly targeted platform/device", () => {
    expect(buildDeviceSelectionArgs([{ platform: "android", deviceId: "emulator-5554" }])).toEqual([
      "--device",
      "emulator-5554",
    ]);
  });

  test("uses --devices when multiple explicit devices are selected", () => {
    expect(
      buildDeviceSelectionArgs([
        { platform: "android", deviceId: "emulator-5554" },
        { platform: "ios", deviceId: "SIM-1" },
      ]),
    ).toEqual(["--devices", "emulator-5554,SIM-1"]);
  });

  test("uses --devices when a single explicit device is mixed with another platform", () => {
    expect(
      buildDeviceSelectionArgs([
        { platform: "web" },
        { platform: "android", deviceId: "emulator-5554" },
      ]),
    ).toEqual(["--devices", "emulator-5554"]);
  });

  test("rejects empty or comma-containing device IDs instead of corrupting CLI selection", () => {
    expect(() => buildDeviceSelectionArgs([{ platform: "android", deviceId: "" }])).toThrow(
      "deviceId must not be empty or contain commas",
    );
    expect(() =>
      buildDeviceSelectionArgs([{ platform: "android", deviceId: "emulator-5554,unexpected" }]),
    ).toThrow("deviceId must not be empty or contain commas");
  });

  test("deduplicates repeated device IDs", () => {
    expect(
      buildDeviceSelectionArgs([
        { platform: "android", deviceId: "emulator-5554" },
        { platform: "android", deviceId: "emulator-5554" },
      ]),
    ).toEqual(["--device", "emulator-5554"]);
  });
});

describe("streamed Studio run contracts", () => {
  function activeRun(root = "/artifacts"): import("./tests.js").ActiveRun {
    return { root, id: "run-test", status: "running", results: [] };
  }

  test("a flowSkip event without an explicit status stays skipped", () => {
    const run = activeRun();
    processStreamedLineForTest(run, JSON.stringify({ event: "flowSkip", name: "skip me" }), [
      "web",
    ]);
    expect(run.results[0]?.status).toBe("skipped");
  });

  test("a corrupt runComplete derives missing counts from accumulated results", () => {
    const run = activeRun();
    for (const [event, name] of [
      ["flowPass", "one"],
      ["flowPass", "two"],
      ["flowFail", "three"],
      ["flowSkip", "four"],
    ] as const) {
      processStreamedLineForTest(run, JSON.stringify({ event, name }), ["web"]);
    }
    processStreamedLineForTest(run, JSON.stringify({ event: "runComplete", total: 4 }), ["web"]);
    expect(run.summary).toMatchObject({ total: 4, passed: 2, failed: 1, skipped: 1 });
  });

  test("keeps valid root filenames beginning with two dots and rejects traversal", () => {
    const root = resolve("/tmp/artifacts");
    const valid = mapAttachmentsForTest(root, [
      { name: "shot", contentType: "image/png", path: resolve(root, "..foo.png") },
    ]);
    expect(valid).toHaveLength(1);
    expect(valid[0]?.url).toBe("/artifacts/..foo.png");
    expect(
      mapAttachmentsForTest(root, [
        { name: "outside", contentType: "image/png", path: resolve(root, "../outside.png") },
      ]),
    ).toEqual([]);
  });
  test("counts progress totals for each requested platform separately", () => {
    const flows = [
      flow("web only", { platforms: ["web"] }, async () => {}),
      flow("android only", { platforms: ["android"] }, async () => {}),
      flow("conditional mobile", { when: { platform: "android" } }, async () => {}),
      flow("everywhere", async () => {}),
    ];
    expect(countFlowsByPlatform(flows, {}, ["web", "android"])).toEqual({
      web: 3,
      android: 3,
    });
  });
  test("does not launch a worker after Studio shutdown begins", () => {
    killActiveChildren();
    const run = activeRun();
    launchBackgroundTestRun(run, ["web"], { platforms: ["web"] }, {});
    expect(run.status).toBe("completed");
    expect(run.failure).toBe("Studio is shutting down; test run was not started");
  });

  test("processes a final JSON event even when stdout has no trailing newline", () => {
    const run = activeRun();
    const handler = createStdoutEventHandler(run, ["web"]);
    const line = JSON.stringify({ event: "flowPass", name: "final" });
    handler.data(Buffer.from(line.slice(0, 12)));
    handler.data(Buffer.from(line.slice(12)));
    expect(run.results).toHaveLength(0);
    handler.end();
    expect(run.results).toHaveLength(1);
    expect(run.results[0]?.name).toBe("final");
    handler.end();
    expect(run.results).toHaveLength(1);
  });
  test("sanitizes corrupt negative durations, timings, and summary counts", () => {
    const run = activeRun();
    processStreamedLineForTest(
      run,
      JSON.stringify({
        event: "flowPass",
        name: "corrupt",
        durationMs: -5,
        steps: [
          {
            command: "tap",
            status: "passed",
            durationMs: -2,
            timings: { planner: 12.5, corrupt: -1 },
          },
        ],
      }),
      ["web"],
    );
    expect(run.results[0]?.durationMs).toBe(0);
    expect(run.results[0]?.steps?.[0]).toMatchObject({
      durationMs: 0,
      timings: { planner: 12.5 },
    });

    processStreamedLineForTest(
      run,
      JSON.stringify({ event: "runComplete", total: 1.5, passed: -1, failed: 0.5 }),
      ["web"],
    );
    expect(run.summary).toMatchObject({ total: 1, passed: 1, failed: 0 });
  });
});
