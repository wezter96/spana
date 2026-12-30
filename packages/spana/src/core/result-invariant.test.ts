import { describe, expect, test } from "bun:test";
import type { FlowDefinition } from "../api/flow.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { EngineConfig, TestResult } from "./engine.js";
import { executeFlowSafely, missingResults, notifySafely } from "./result-invariant.js";

const flow: FlowDefinition = {
  name: "checkout",
  fn: async () => {},
  config: { tags: ["critical"] },
};
const driver = uncheckedCast<RawDriverService>({});
const config = uncheckedCast<EngineConfig>({ platform: "web" });

describe("executeFlowSafely", () => {
  test("passes through an engine result with its original inputs", async () => {
    const engineResult: TestResult = {
      name: "checkout",
      platform: "web",
      status: "passed",
      durationMs: 12,
      attempts: 1,
    };
    const seen: unknown[] = [];
    const result = await executeFlowSafely(flow, driver, config, async (f, d, c) => {
      seen.push(f, d, c);
      return engineResult;
    });

    expect(result).toBe(engineResult);
    expect(seen).toEqual([flow, driver, config]);
  });

  test("converts engine escape failures into failed flow results with stack and tags", async () => {
    const boom = new Error("artifact recorder exploded");
    boom.stack = "synthetic stack";
    const result = await executeFlowSafely(flow, driver, config, async () => {
      throw boom;
    });

    expect(result).toMatchObject({
      name: "checkout",
      platform: "web",
      status: "failed",
      attempts: 0,
      tags: ["critical"],
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.error?.category).toBe("driver-error");
    expect(result.error?.message).toContain("the flow engine threw outside the flow body");
    expect(result.error?.message).toContain("artifact recorder exploded");
    expect(result.error?.stack).toBe("synthetic stack");
  });

  test("stringifies non-Error engine escapes", async () => {
    const result = await executeFlowSafely(flow, driver, config, async () => {
      throw "plain failure";
    });
    expect(result.error?.message).toContain("plain failure");
    expect(result.error?.stack).toBeUndefined();
  });
});

describe("missingResults", () => {
  test("matches expected flows and results as a name/platform multiset", () => {
    const expected = [
      { flow, platform: "web" as const },
      { flow, platform: "web" as const },
      { flow, platform: "android" as const },
      {
        flow: { name: "inventory", config: { tags: ["slow"] } },
        platform: "web" as const,
      },
    ];
    const missing = missingResults(
      expected,
      [{ name: "checkout", platform: "web" }],
      (_flow, platform) => `worker stopped on ${platform}`,
    );

    expect(missing).toHaveLength(3);
    expect(missing[0]).toMatchObject({ name: "checkout", platform: "web" });
    expect(missing[1]).toMatchObject({ name: "checkout", platform: "android" });
    expect(missing[2]).toMatchObject({
      name: "inventory",
      platform: "web",
      tags: ["slow"],
    });
    expect(missing[0]?.error?.message).toContain("worker stopped on web");
    expect(missing[1]?.error?.message).toContain("worker stopped on android");
  });
});

describe("notifySafely", () => {
  test("runs callbacks and isolates their failures", () => {
    let called = false;
    notifySafely("reporter", () => {
      called = true;
    });
    expect(called).toBe(true);
    expect(() =>
      notifySafely("reporter", () => {
        throw new Error("reporter exploded");
      }),
    ).not.toThrow();
  });
});
