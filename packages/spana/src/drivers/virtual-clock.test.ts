import { describe, expect, test } from "bun:test";
import {
  DEFAULT_IDLE_ADVANCE_MS,
  FLUSH_ADVANCE_MS,
  advanceIdleCall,
  parseClockTime,
} from "./virtual-clock.js";

describe("parseClockTime", () => {
  test("accepts finite dates, epoch numbers, and date strings", () => {
    expect(parseClockTime(undefined)).toBeUndefined();
    expect(parseClockTime(new Date(0))).toBe(0);
    expect(parseClockTime(1234.5)).toBe(1234.5);
    expect(parseClockTime("2026-01-02T03:04:05.000Z")).toBe(Date.parse("2026-01-02T03:04:05.000Z"));
  });

  test("rejects invalid dates, non-finite numbers, and malformed strings", () => {
    expect(parseClockTime(new Date(Number.NaN))).toBeUndefined();
    expect(parseClockTime(Number.NaN)).toBeUndefined();
    expect(parseClockTime(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(parseClockTime("not a date")).toBeUndefined();
  });
});

describe("advanceIdleCall", () => {
  test("emits exact bounded clock-advance calls", () => {
    expect(advanceIdleCall(undefined, DEFAULT_IDLE_ADVANCE_MS)).toBe(
      "advanceIdle(5000, 1000, false)",
    );
    expect(advanceIdleCall(undefined, FLUSH_ADVANCE_MS)).toBe("advanceIdle(3600000, 1000, false)");
    expect(advanceIdleCall({ maxAdvanceMs: 25, maxSteps: 3, includeIntervals: true }, 5000)).toBe(
      "advanceIdle(25, 3, true)",
    );
    expect(advanceIdleCall({ includeIntervals: false }, 5000)).toBe(
      "advanceIdle(5000, 1000, false)",
    );
  });

  test("rejects non-finite, negative, fractional, and zero-step bounds before generating page code", () => {
    for (const maxAdvanceMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => advanceIdleCall({ maxAdvanceMs }, 5000)).toThrow("maxAdvanceMs");
    }
    for (const maxSteps of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5]) {
      expect(() => advanceIdleCall({ maxSteps }, 5000)).toThrow("maxSteps");
    }
  });
});
