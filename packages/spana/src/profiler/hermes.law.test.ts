import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { rejectionOf } from "../testing/rejection-of.js";
import { waitForReactNativeIdle } from "./hermes.js";

const counterKeys = ["timers", "frames", "fetches", "xhrs", "interactions"] as const;
type CounterKey = (typeof counterKeys)[number];

const idleSnapshot = (key: CounterKey, value: unknown) => ({
  timers: 0,
  frames: 0,
  fetches: 0,
  xhrs: 0,
  interactions: 0,
  interactionManager: true,
  idleForMs: 0,
  [key]: value,
});

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const phrases: Record<CounterKey, (count: number, threshold: number) => string> = {
  timers: (count, threshold) => `${plural(count, "pending timer")} (< ${threshold} ms)`,
  frames: (count) => plural(count, "requestAnimationFrame callback"),
  fetches: (count) => plural(count, "in-flight fetch request"),
  xhrs: (count) => plural(count, "in-flight XMLHttpRequest"),
  interactions: (count) => plural(count, "InteractionManager handle"),
};

describe("Hermes idle monitor laws", () => {
  test("every counter kind is reported with exact plurality and units", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...counterKeys),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 100 }),
        async (key, count, timerThresholdMs) => {
          const evaluate = async () => idleSnapshot(key, count);
          const error = await rejectionOf(
            waitForReactNativeIdle({ evaluate, timeoutMs: 0, timerThresholdMs }),
          );
          expect(error).toBe(
            `JS thread was not idle after 0 ms: ${phrases[key](count, timerThresholdMs)}`,
          );
        },
      ),
    );
  });

  test("missing or non-count counter values fail closed for every counter key", async () => {
    const invalidCount = fc.oneof(
      fc.integer({ min: -100, max: -1 }),
      fc.constant(0.5),
      fc.constant(Number.POSITIVE_INFINITY),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...counterKeys),
        invalidCount,
        fc.boolean(),
        async (key, invalid, missing) => {
          const snapshot = idleSnapshot(key, invalid);
          if (missing) Reflect.deleteProperty(snapshot, key);
          const evaluate = async () => snapshot;
          const error = await rejectionOf(waitForReactNativeIdle({ evaluate, timeoutMs: 0 }));
          expect(error).toContain(`Unexpected idle monitor ${key}`);
        },
      ),
    );
  });
});
