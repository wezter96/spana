import { describe, expect, test } from "bun:test";
import { capWorkersAtFlows, resolveDefaultWorkers } from "./default-workers.js";

const base = { platforms: ["web"] as const, executionMode: "local", cores: 32 };

describe("resolveDefaultWorkers", () => {
  test("headless local web run without a worker count uses half the cores", () => {
    expect(resolveDefaultWorkers({ ...base })).toBe(16);
    expect(resolveDefaultWorkers({ ...base, cores: 8 })).toBe(4);
    expect(resolveDefaultWorkers({ ...base, platforms: ["wasm"] })).toBe(16);
    expect(resolveDefaultWorkers({ ...base, platforms: [] })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, devices: [] })).toBe(16);
    expect(resolveDefaultWorkers({ ...base, devices: ["web"] })).toBeUndefined();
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

describe("capWorkersAtFlows", () => {
  test("never more workers than flows, never fewer than 1, other options kept", () => {
    expect(capWorkersAtFlows({ workers: 16, quiet: true }, 1)).toEqual({ workers: 1, quiet: true });
    expect(capWorkersAtFlows({ workers: 16 }, 5).workers).toBe(5);
    expect(capWorkersAtFlows({ workers: 4 }, 8).workers).toBe(4);
    expect(capWorkersAtFlows({ workers: 4 }, 4).workers).toBe(4);
    expect(capWorkersAtFlows({ workers: 4 }, 0).workers).toBe(1);
    const empty: { workers?: number } = {};
    expect(capWorkersAtFlows(empty, 3).workers).toBeUndefined();
  });
});

describe("resolveDefaultWorkers adversarial boundaries", () => {
  test("empty platforms and device lists never auto-parallelize", () => {
    expect(resolveDefaultWorkers({ ...base, platforms: [] })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, devices: ["iphone"] })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, devices: [] })).toBe(16);
  });

  test("wasm-only and mixed web+wasm targets auto-parallelize like web", () => {
    expect(resolveDefaultWorkers({ ...base, platforms: ["wasm"] })).toBe(16);
    expect(resolveDefaultWorkers({ ...base, platforms: ["web", "wasm"] })).toBe(16);
  });

  test("worker count halves exactly and drops out below two", () => {
    expect(resolveDefaultWorkers({ ...base, cores: 4 })).toBe(2);
    expect(resolveDefaultWorkers({ ...base, cores: 5 })).toBe(2);
    expect(resolveDefaultWorkers({ ...base, cores: 2 })).toBeUndefined();
  });
});
