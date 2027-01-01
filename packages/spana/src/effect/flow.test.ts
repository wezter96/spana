import { describe, expect, test } from "bun:test";
import { Deferred, Effect } from "effect";
import type { FlowContext } from "../api/flow.js";
import { isInterruptibleFlow, registerNativeFlowRuntime } from "../api/native-runtime.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { runEffectPromise } from "./runtime.js";
import { flow, FlowInfo, skipFlow } from "./flow.js";
import { HandlerFailures } from "./handler-context.js";
import { RouteHandlerError } from "./handlers.js";

const parseFakeHierarchy = () => ({
  id: "root",
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  children: [],
});

function flowContext(driver: RawDriverService) {
  const ctx = uncheckedCast<FlowContext>({
    platform: "web",
    workerIndex: 3,
    parallelIndex: 2,
  });
  registerNativeFlowRuntime(ctx, {
    driver,
    appId: "app-id",
    platform: "web",
    coordinatorConfig: { parse: parseFakeHierarchy },
    flowBaseUrl: "https://base.test/app/",
  });
  return ctx;
}

describe("effect flow definition", () => {
  test("rejects a missing body and invalid concurrency before creating a definition", () => {
    const missingBody = uncheckedCast<Effect.Effect<never>>(undefined);
    expect(() => flow("missing", {}, missingBody)).toThrow(TypeError);
    expect(() => flow("missing", {}, missingBody)).toThrow('flow("missing") needs an Effect body');
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => flow("bad", { maxConcurrentActions: bad }, Effect.void)).toThrow(RangeError);
    }
  });

  test("keeps runner metadata out of the public config and provides exact FlowInfo", async () => {
    let seen: unknown;
    const definition = flow(
      "metadata",
      { maxConcurrentActions: 2, tags: ["smoke"] },
      Effect.gen(function* () {
        seen = yield* FlowInfo;
      }),
    );
    expect(definition.config).toEqual({ tags: ["smoke"] });
    expect(isInterruptibleFlow(definition.fn)).toBe(true);
    expect(FlowInfo.key).toBe("spana-test/effect/FlowInfo");

    await definition.fn(flowContext(uncheckedCast<RawDriverService>({})));
    expect(seen).toEqual({ name: "metadata", platform: "web", workerIndex: 3, parallelIndex: 2 });
  });

  test("runner aborts interrupt the body and run scoped finalizers", async () => {
    const controller = new AbortController();
    let finalized = false;
    let bodyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    const definition = flow(
      "abortable",
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            finalized = true;
          }),
        );
        bodyStarted();
        return yield* Effect.never;
      }),
    );
    const ctx = flowContext(uncheckedCast<RawDriverService>({}));
    Object.assign(ctx, { signal: controller.signal });

    const running = definition.fn(ctx);
    await started;
    controller.abort();
    await rejectionOf(running);
    expect(finalized).toBe(true);
  });

  test("fails explicitly without native runner registration", async () => {
    const definition = flow("bare", Effect.void);
    expect(await rejectionOf(definition.fn(uncheckedCast({ platform: "web" })))).toContain(
      'spana-test/effect flow("bare") must be run by the spana flow runner (no native runtime on its context)',
    );
  });

  test("marks the generated runner function interruptible", () => {
    const definition = flow("interruptible", Effect.void);
    expect(isInterruptibleFlow(definition.fn)).toBe(true);
  });

  test("passes the runner abort signal into the Effect runtime", async () => {
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    const definition = flow(
      "aborted",
      Effect.gen(function* () {
        yield* Effect.yieldNow;
        ran = true;
      }),
    );
    const ctx = flowContext(uncheckedCast<RawDriverService>({}));
    Object.assign(ctx, { signal: controller.signal });

    await rejectionOf(definition.fn(ctx));
    expect(ran).toBe(false);
  });

  test("skipFlow dies with the exact skip reason", async () => {
    const message = await rejectionOf(runEffectPromise(skipFlow("not applicable")));
    expect(message).toContain("not applicable");
  });
});

describe("effect flow handler failure racing", () => {
  test("fails the flow with the first scoped handler failure and interrupts the body", async () => {
    const handlerError = new RouteHandlerError({
      message: "route exploded",
      matcher: "**/api",
      method: "GET",
    });
    let bodyEnded = false;
    const definition = flow(
      "handler failure",
      Effect.gen(function* () {
        const failures = yield* HandlerFailures;
        if (!failures) return yield* Effect.die(new Error("missing handler failure deferred"));
        yield* Deferred.fail(failures, handlerError);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            bodyEnded = true;
          }),
        );
        return yield* Effect.never;
      }),
    );

    expect(
      await rejectionOf(definition.fn(flowContext(uncheckedCast<RawDriverService>({})))),
    ).toContain("route exploded");
    expect(bodyEnded).toBe(true);
  });
});
