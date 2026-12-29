import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { Clock, Duration, Effect, Fiber, Tracer } from "effect";
import { TestClock } from "effect/testing";
import { runEffectPromise } from "../effect/runtime.js";
import { DriverError } from "../errors.js";
import { waitForTruthy, type FunctionWaitOptions } from "./wait-for-function.js";

function runWithTestClock<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return runEffectPromise(
    Effect.scoped(Effect.provideServiceEffect(effect, Clock.Clock, TestClock.make())),
  );
}

async function probeTimes(delays: readonly number[], timeout = 250): Promise<number[]> {
  const seen: number[] = [];
  await runWithTestClock(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        waitForTruthy(
          () =>
            Effect.gen(function* () {
              const index = seen.length;
              seen.push(yield* Clock.currentTimeMillis);
              const delay = delays[index] ?? 0;
              if (delay > 0) yield* Effect.sleep(Duration.millis(delay));
              return index === delays.length - 1 ? "ready" : "";
            }),
          { timeout },
        ),
      );
      yield* TestClock.adjust(timeout + 100);
      return yield* Fiber.join(fiber);
    }),
  );
  return seen;
}

async function validationError(options: FunctionWaitOptions): Promise<DriverError> {
  return runEffectPromise(Effect.flip(waitForTruthy(() => Effect.succeed(true), options)));
}

describe("waitForTruthy adaptive probe laws", () => {
  test("a probe ending exactly on its scheduled slot advances to the next slot", async () => {
    expect(await probeTimes([25, 0, 0])).toEqual([0, 50, 75]);
  });

  test("slow evaluations realign to future cadence boundaries without duplicate probes", async () => {
    expect(await probeTimes([30, 30, 0])).toEqual([0, 50, 100]);
  });

  test("the 100ms cadence boundary is inclusive of the long cadence", async () => {
    expect(await probeTimes([100, 0])).toEqual([0, 200]);
  });

  test("adaptive probing remains aligned for arbitrary small first evaluation delays", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 99 }), async (delay) => {
        const [first, second] = await probeTimes([delay, 0]);
        expect(first).toBe(0);
        expect(second).toBeGreaterThan(delay);
        expect(Number(second) % 25).toBe(0);
      }),
    );
  });
});

describe("waitForTruthy validation and error contracts", () => {
  test("negative and non-finite timeouts fail lazily with the exact contract", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({ min: 1, max: 10_000 }).map((n) => -n),
          fc.constant(Number.NaN),
          fc.constant(Infinity),
          fc.constant(-Infinity),
        ),
        async (timeout) => {
          const error = await validationError({ timeout });
          expect(error.message).toBe(
            "waitForFunction() needs a finite nonnegative timeout and a positive finite pollInterval",
          );
          expect(error.command).toBe("waitForFunction");
        },
      ),
    );
  });

  test("zero, negative, and non-finite fixed poll intervals fail lazily", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant(0),
          fc.integer({ min: 1, max: 10_000 }).map((n) => -n),
          fc.constant(Number.NaN),
          fc.constant(Infinity),
          fc.constant(-Infinity),
        ),
        async (pollInterval) => {
          const error = await validationError({ timeout: 10, pollInterval });
          expect(error.message).toBe(
            "waitForFunction() needs a finite nonnegative timeout and a positive finite pollInterval",
          );
          expect(error.command).toBe("waitForFunction");
        },
      ),
    );
  });

  test("zero timeout uses the timeout contract rather than the validation contract", async () => {
    const error = await runEffectPromise(
      Effect.flip(waitForTruthy(() => Effect.succeed(true), { timeout: 0 })),
    );
    expect(error.message).toBe("waitForFunction() timed out after 0ms");
    expect(error.command).toBe("waitForFunction");
  });

  test("timeout errors include exact elapsed timeout, transient cause text, and command", async () => {
    const navigation = new DriverError({ message: "Execution context was destroyed" });
    const error = await runWithTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.flip(waitForTruthy(() => Effect.fail(navigation), { timeout: 60 })),
        );
        yield* TestClock.adjust(60);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(error.message).toBe(
      "waitForFunction() timed out after 60ms (Execution context was destroyed)",
    );
    expect(error.command).toBe("waitForFunction");
    expect(error.cause).toBe(navigation);
  });

  test("an evaluation finishing exactly at timeout is the final evaluation", async () => {
    let calls = 0;
    const error = await runWithTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.flip(
            waitForTruthy(
              () =>
                Effect.gen(function* () {
                  calls += 1;
                  yield* Effect.sleep(Duration.millis(50));
                  return calls > 1;
                }),
              { timeout: 50 },
            ),
          ),
        );
        yield* TestClock.adjust(50);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(calls).toBe(1);
    expect(error.message).toBe("waitForFunction() timed out after 50ms");
  });

  test("traces polling under the stable Spana.waitForTruthy span name", async () => {
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    await runEffectPromise(
      waitForTruthy(() => Effect.succeed("ready"), { timeout: 10 }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
      ),
    );
    expect(spans.map((span) => span.name)).toContain("Spana.waitForTruthy");
  });
});
