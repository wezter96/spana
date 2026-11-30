import { describe, expect, test } from "bun:test";
import { resolveDefaultWorkers } from "./default-workers.js";

const base = { platforms: ["web"] as const, executionMode: "local", cores: 32 };

describe("resolveDefaultWorkers", () => {
  test("headless local web run without a worker count uses half the cores", () => {
    expect(resolveDefaultWorkers({ ...base })).toBe(16);
    expect(resolveDefaultWorkers({ ...base, cores: 8 })).toBe(4);
  });

  test("explicit counts win", () => {
    expect(resolveDefaultWorkers({ ...base, cliWorkers: 1 })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, configWorkers: 3 })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, isWorkerProcess: true })).toBeUndefined();
  });

  test("stays serial where parallel workers would surprise", () => {
    expect(resolveDefaultWorkers({ ...base, cores: 3 })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, platforms: ["web", "android"] })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, platforms: ["ios"] })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, executionMode: "appium" })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, headless: false })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, watch: true })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, debugOnFailure: true })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, device: "web" })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, listOnly: true })).toBeUndefined();
  });
});
