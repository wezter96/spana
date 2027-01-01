import { describe, expect, test } from "bun:test";
import { capWorkersAtFlows, resolveDefaultWorkers } from "./default-workers.js";

const base = { platforms: ["web"] as const, executionMode: "local", cores: 32 };

describe("resolveDefaultWorkers boundaries", () => {
  test("an empty platform list cannot prove web-only and stays serial", () => {
    expect(resolveDefaultWorkers({ ...base, platforms: [] })).toBeUndefined();
  });

  test("wasm-only targets parallelize like web", () => {
    expect(resolveDefaultWorkers({ ...base, platforms: ["wasm"] })).toBe(16);
    expect(resolveDefaultWorkers({ ...base, platforms: ["web", "wasm"] })).toBe(16);
  });

  test("any non-web platform in the mix keeps the run serial", () => {
    expect(resolveDefaultWorkers({ ...base, platforms: ["wasm", "android"] })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, platforms: ["electron"] })).toBeUndefined();
  });

  test("a devices list keeps the run serial even without a single device", () => {
    expect(resolveDefaultWorkers({ ...base, devices: ["one"] })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, devices: [] })).toBe(16);
  });

  test("exactly two cores floor to one worker, which means serial", () => {
    expect(resolveDefaultWorkers({ ...base, cores: 2 })).toBeUndefined();
    expect(resolveDefaultWorkers({ ...base, cores: 4 })).toBe(2);
  });

  test("odd core counts floor the half", () => {
    expect(resolveDefaultWorkers({ ...base, cores: 9 })).toBe(4);
  });
});

describe("capWorkersAtFlows boundaries", () => {
  test("workers equal to the flow count are not capped", () => {
    expect(capWorkersAtFlows({ workers: 4 }, 4).workers).toBe(4);
  });

  test("one worker above the flow count caps exactly to the count", () => {
    expect(capWorkersAtFlows({ workers: 5 }, 4).workers).toBe(4);
  });

  test("a zero worker count passes through untouched", () => {
    expect(capWorkersAtFlows({ workers: 0 }, 2).workers).toBe(0);
  });

  test("uncapped options return the identical object", () => {
    const opts = { workers: 2, quiet: true };
    expect(capWorkersAtFlows(opts, 5)).toBe(opts);
  });
});
