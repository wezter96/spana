import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { uncheckedCast } from "./unchecked-generic.js";
import { DriverError } from "../errors.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  addStepTiming,
  addStepTimingEffect,
  StepTimings,
  timedPhase,
  withStepTimings,
} from "./step-timing.js";

describe("withStepTimings", () => {
  test("keeps concurrent step timing records isolated", async () => {
    const firstTimings: Record<string, number> = {};
    const secondTimings: Record<string, number> = {};
    let release = () => {};
    let entered = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const first = withStepTimings(async () => {
      addStepTiming("dispatch", 1);
      entered();
      await gate;
      addStepTiming("dispatch", 2);
    }, firstTimings);
    await enteredPromise;
    const second = withStepTimings(async () => {
      addStepTiming("dispatch", 10);
    }, secondTimings);
    release();
    await Promise.all([first, second]);

    expect(firstTimings).toEqual({ dispatch: 3 });
    expect(secondTimings).toEqual({ dispatch: 10 });
  });

  test("restores the outer record after a nested step and keeps timings when action throws", async () => {
    const outer: Record<string, number> = {};
    const inner: Record<string, number> = {};
    await withStepTimings(async () => {
      addStepTiming("phase", 1);
      await withStepTimings(async () => {
        addStepTiming("phase", 10);
      }, inner);
      addStepTiming("phase", 2);
    }, outer);
    expect(outer).toEqual({ phase: 3 });
    expect(inner).toEqual({ phase: 10 });

    const throwing: Record<string, number> = {};
    expect(
      await rejectionOf(
        withStepTimings(async () => {
          addStepTiming("phase", 4.44);
          throw new Error("step exploded");
        }, throwing),
      ),
    ).toContain("step exploded");
    expect(throwing).toEqual({ phase: 4.4 });
  });

  test("returns the caller-owned timing record and records exact zero-duration phases", async () => {
    const timings: Record<string, number> = {};
    const outcome = await withStepTimings(async () => {
      addStepTiming("zero", 0);
      return "step-result";
    }, timings);

    expect(outcome.result).toBe("step-result");
    expect(outcome.timings).toBe(timings);
    expect(Object.getOwnPropertyDescriptor(timings, "zero")?.value).toBe(0);
  });

  test("resets corrupt caller-seeded baseline values before accumulating", async () => {
    const timings = uncheckedCast<Record<string, number>>({
      negative: -5,
      nan: Number.NaN,
      infinite: Infinity,
      string: "not-a-duration",
    });
    await withStepTimings(async () => {
      for (const phase of ["negative", "nan", "infinite", "string"]) {
        addStepTiming(phase, 2);
      }
    }, timings);

    expect(timings).toEqual({
      negative: 2,
      nan: 2,
      infinite: 2,
      string: 2,
    });
  });

  test("ignores samples outside an active step", () => {
    expect(() => addStepTiming("outside", 1)).not.toThrow();
  });

  test("stores hostile phase names as data and ignores non-finite or negative samples", async () => {
    const timings: Record<string, number> = {};
    await withStepTimings(async () => {
      addStepTiming("__proto__", 1);
      addStepTiming("constructor", 2);
      addStepTiming("negative", -1);
      addStepTiming("nan", Number.NaN);
      addStepTiming("infinite", Number.POSITIVE_INFINITY);
    }, timings);

    expect(Object.getPrototypeOf(timings)).toBe(Object.prototype);
    expect(Object.hasOwn(timings, "__proto__")).toBe(true);
    expect(JSON.parse(JSON.stringify(timings))).toMatchObject({
      __proto__: 1,
      constructor: 2,
    });
    expect(timings["negative"]).toBeUndefined();
    expect(timings["nan"]).toBeUndefined();
    expect(timings["infinite"]).toBeUndefined();
  });
});

describe("Effect step timings", () => {
  test("uses the fiber-native timing record", async () => {
    const timings: Record<string, number> = {};
    await Effect.runPromise(
      addStepTimingEffect("dispatch", 12.34).pipe(Effect.provideService(StepTimings, timings)),
    );
    expect(timings).toEqual({ dispatch: 12.3 });
  });

  test("timedPhase records timing even when the effect fails", async () => {
    const timings: Record<string, number> = {};
    expect(
      await rejectionOf(
        Effect.runPromise(
          timedPhase("dispatch", Effect.fail(new DriverError({ message: "effect exploded" }))).pipe(
            Effect.provideService(StepTimings, timings),
          ),
        ),
      ),
    ).toContain("effect exploded");
    expect(Object.keys(timings)).toEqual(["dispatch"]);
    expect(Number.isFinite(timings["dispatch"])).toBe(true);
    expect(timings["dispatch"]).toBeGreaterThanOrEqual(0);
  });
});
