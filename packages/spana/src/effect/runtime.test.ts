import { describe, expect, test } from "bun:test";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { rejectionOf } from "../testing/rejection-of.js";
import { HandlerFailures, InHandler, type HandlerError } from "./handler-context.js";
import { runEffectFork, runEffectPromise, runEffectPromiseExit, runEffectSync } from "./runtime.js";

describe("runEffectPromise boundary helpers", () => {
  test("resolves successful values and preserves typed failures as promise rejections", async () => {
    expect(await runEffectPromise(Effect.succeed(42))).toBe(42);
    expect(await rejectionOf(runEffectPromise(Effect.fail("typed boom")))).toContain("typed boom");
  });

  test("resolves exact success and failure exits without throwing", async () => {
    const success = await runEffectPromiseExit(Effect.succeed("ok"));
    expect(Exit.isSuccess(success)).toBe(true);
    expect(Exit.isSuccess(success) ? success.value : undefined).toBe("ok");

    const failure = await runEffectPromiseExit(Effect.fail("bad"));
    expect(Exit.isFailure(failure)).toBe(true);
    expect(Exit.isFailure(failure) ? Cause.hasFails(failure.cause) : false).toBe(true);
  });

  test("forks concurrent work and joins it through the shared runtime", async () => {
    const fiber = runEffectFork(Effect.succeed("forked"));
    expect(await runEffectPromise(Fiber.join(fiber))).toBe("forked");
  });

  test("runs synchronous effects at imperative boundaries", () => {
    expect(runEffectSync(Effect.succeed(7))).toBe(7);
    expect(() => runEffectSync(Effect.fail("sync bad"))).toThrow();
  });
});

describe("handler context references", () => {
  test("uses stable unique context keys", () => {
    expect(InHandler.key).toBe("spana-test/effect/InHandler");
    expect(HandlerFailures.key).toBe("spana-test/effect/HandlerFailures");
    expect(InHandler.key).not.toBe(HandlerFailures.key);
  });

  test("InHandler defaults false and uses exact provided values", async () => {
    expect(await runEffectPromise(InHandler)).toBe(false);
    expect(await runEffectPromise(InHandler.pipe(Effect.provideService(InHandler, true)))).toBe(
      true,
    );
    expect(await runEffectPromise(InHandler.pipe(Effect.provideService(InHandler, false)))).toBe(
      false,
    );
  });

  test("HandlerFailures defaults undefined and preserves the exact deferred identity", async () => {
    expect(await runEffectPromise(HandlerFailures)).toBeUndefined();
    const deferred = await runEffectPromise(Deferred.make<never, HandlerError>());
    const provided = await runEffectPromise(
      HandlerFailures.pipe(Effect.provideService(HandlerFailures, deferred)),
    );
    expect(provided).toBe(deferred);
  });
});
