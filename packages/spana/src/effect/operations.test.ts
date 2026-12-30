import { describe, expect, test } from "bun:test";
import { Effect, Schema, Semaphore } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { ElementNotFoundError } from "../errors.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { InHandler } from "./handler-context.js";
import { AppSession, type AppSessionShape } from "./session.js";
import { runEffectPromise } from "./runtime.js";
import {
  batch,
  currentUrl,
  evaluateSchema,
  fill,
  isVisible,
  locator,
  navigate,
  operation,
} from "./operations.js";

interface RecordedCall {
  method: string;
  args: unknown[];
}

interface FakeSessionState {
  session: AppSessionShape;
  calls: RecordedCall[];
  activeDriverCalls: number;
  effectSteps: Array<{ command: string; opts: unknown }>;
  batchSteps: unknown[][];
  setOpen(open: boolean): void;
}

async function fakeSession(
  overrides: {
    evaluateResult?: unknown;
    visible?: boolean;
    domBatchResult?: unknown;
  } = {},
): Promise<FakeSessionState> {
  const calls: RecordedCall[] = [];
  const effectSteps: Array<{ command: string; opts: unknown }> = [];
  const batchSteps: unknown[][] = [];
  let open = true;
  let activeDriverCalls = 0;
  const recordEffect = <A, E, R>(
    command: string,
    effect: Effect.Effect<A, E, R>,
    opts: unknown,
  ) => {
    effectSteps.push({ command, opts });
    return effect;
  };
  const record = (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
  };
  const coordinatorMethod =
    (method: string) =>
    (...args: unknown[]) =>
      Effect.sync(() => record(method, ...args));

  const driver = uncheckedCast({
    openLink: (url: string) => Effect.sync(() => record("openLink", url)),
    evaluate: (script: unknown, ...args: unknown[]) =>
      Effect.sync(() => {
        record("evaluate", script, ...args);
        return overrides.evaluateResult ?? "evaluated";
      }),
    pressKey: (key: string) => Effect.sync(() => record("pressKey", key)),
    domChannel: overrides.domBatchResult
      ? {
          isConnected: () => true,
          runBatch: async (ops: unknown, timeout: number) => {
            record("domRunBatch", ops, timeout);
            return overrides.domBatchResult;
          },
        }
      : undefined,
  });
  const coordinator = uncheckedCast({
    tap: coordinatorMethod("tap"),
    doubleTap: coordinatorMethod("doubleTap"),
    fill: coordinatorMethod("fill"),
    inputText: coordinatorMethod("inputText"),
    pressKey: coordinatorMethod("pressKey"),
    focus: coordinatorMethod("focus"),
    getText: (selector: unknown, opts: unknown) =>
      Effect.sync(() => {
        record("getText", selector, opts);
        return "text value";
      }),
    assertVisible: (selector: unknown, opts: unknown) =>
      overrides.visible === false
        ? Effect.fail(new ElementNotFoundError({ message: "missing", selector, timeoutMs: 0 }))
        : Effect.sync(() => record("assertVisible", selector, opts)),
    assertHidden: coordinatorMethod("assertHidden"),
    assertText: coordinatorMethod("assertText"),
    assertEnabled: coordinatorMethod("assertEnabled"),
    assertDisabled: coordinatorMethod("assertDisabled"),
    assertValue: coordinatorMethod("assertValue"),
    assertCount: coordinatorMethod("assertCount"),
  });
  const recorder = uncheckedCast<StepRecorder>({
    recordEffect,
    getSteps: () => [],
    recordBatchSteps: (steps: unknown[], startedAt: number) => {
      batchSteps.push([steps, startedAt]);
    },
  });

  return {
    session: uncheckedCast<AppSessionShape>({
      driver,
      coordinator,
      coordinatorConfig: { defaults: { timeout: 1234 } },
      appId: "app-id",
      platform: "web",
      baseUrl: "https://example.test/app/",
      recorder,
      actions: await runEffectPromise(Semaphore.make(1)),
      isOpen: () => open,
      onActiveDriver: () => {
        activeDriverCalls += 1;
      },
    }),
    calls,
    effectSteps,
    batchSteps,
    get activeDriverCalls() {
      return activeDriverCalls;
    },
    setOpen(next) {
      open = next;
    },
  };
}

function provide<A, E>(effect: Effect.Effect<A, E, AppSession>, session: AppSessionShape) {
  return runEffectPromise(effect.pipe(Effect.provideService(AppSession, session)));
}

describe("operation", () => {
  test("records exact step metadata, activates the driver, and returns the operation value", async () => {
    const fake = await fakeSession();
    const result = await provide(
      operation("customCommand", () => Effect.succeed("done"), {
        selector: { testID: "target" },
        captureScreenshot: true,
      }),
      fake.session,
    );

    expect(result).toBe("done");
    expect(fake.activeDriverCalls).toBe(1);
    expect(fake.effectSteps).toHaveLength(1);
    expect(fake.effectSteps[0]?.command).toBe("customCommand");
    expect(uncheckedCast<Record<string, unknown>>(fake.effectSteps[0]?.opts)).toMatchObject({
      selector: { testID: "target" },
      captureScreenshot: true,
    });
    expect(
      uncheckedCast<Record<string, unknown>>(fake.effectSteps[0]?.opts)["callSite"],
    ).toBeInstanceOf(Error);
  });

  test("fails fast inside handlers and after session close without running the body", async () => {
    const fake = await fakeSession();
    let ran = 0;
    const guarded = operation("guarded", () =>
      Effect.sync(() => {
        ran += 1;
      }),
    );
    const inHandlerMessage = await rejectionOf(
      runEffectPromise(
        guarded.pipe(
          Effect.provideService(AppSession, fake.session),
          Effect.provideService(InHandler, true),
        ),
      ),
    );
    expect(inHandlerMessage).toContain(
      "guarded cannot run inside a route or dialog handler: the paused page action holds the session's action permit. Use the RouteRequest/DialogRequest methods instead",
    );
    expect(ran).toBe(0);

    fake.setOpen(false);
    expect(
      await rejectionOf(
        runEffectPromise(guarded.pipe(Effect.provideService(AppSession, fake.session))),
      ),
    ).toContain("Session closed");
    expect(ran).toBe(0);
  });
});

describe("navigation and read operations", () => {
  test("resolves relative navigation, evaluates fallback URLs, fills, and converts missing visibility to false", async () => {
    const fake = await fakeSession({ visible: false });
    await provide(navigate("settings"), fake.session);
    expect(fake.calls[0]).toEqual({
      method: "openLink",
      args: ["https://example.test/app/settings"],
    });

    expect(await provide(currentUrl, fake.session)).toBe("evaluated");
    expect(fake.calls[1]?.method).toBe("evaluate");

    await provide(fill({ testID: "field" }, "value", { timeout: 9 }), fake.session);
    expect(fake.calls[2]).toEqual({
      method: "fill",
      args: [{ testID: "field" }, "value", { timeout: 9 }],
    });

    expect(await provide(isVisible({ testID: "missing" }, { timeout: 0 }), fake.session)).toBe(
      false,
    );
    expect(await provide(evaluateSchema(Schema.String, "window.result"), fake.session)).toBe(
      "evaluated",
    );
  });
});

describe("batch and locator", () => {
  test("uses a connected DOM batch channel and records exact per-step results", async () => {
    const batchResult = {
      ok: true,
      steps: [{ command: "tap", selector: { testID: "save" }, status: "passed", durationMs: 2 }],
    };
    const fake = await fakeSession({ domBatchResult: batchResult });
    await provide(
      batch((b) => b.tap({ testID: "save" }, 17).expectVisible({ testID: "done" })),
      fake.session,
    );

    expect(fake.calls[0]?.method).toBe("domRunBatch");
    expect(fake.calls[0]?.args[0]).toEqual([
      { op: "tap", selector: { testID: "save" }, timeoutMs: 17 },
      { op: "expectVisible", selector: { testID: "done" } },
    ]);
    expect(fake.calls[0]?.args[1]).toBe(5_000);
    expect(fake.batchSteps).toHaveLength(1);
    expect(fake.batchSteps[0]?.[0]).toEqual(batchResult.steps);
    expect(typeof fake.batchSteps[0]?.[1]).toBe("number");
  });

  test("returns exact driver errors for failed compiled batches", async () => {
    const fake = await fakeSession({
      domBatchResult: {
        ok: false,
        failedIndex: 1,
        error: "not there",
        steps: [
          { command: "tap", selector: {}, status: "passed", durationMs: 1 },
          { command: "expectVisible", selector: {}, status: "failed", durationMs: 2 },
        ],
      },
    });
    expect(
      await rejectionOf(
        provide(
          batch((b) => b.tap({ testID: "x" })),
          fake.session,
        ),
      ),
    ).toContain("batch step #1 (expectVisible) failed: not there");
  });

  test("falls back through every builder operation in exact order with per-step timeouts", async () => {
    const fake = await fakeSession();
    await provide(
      batch([
        { op: "evaluate", expr: "window.ready = true" },
        { op: "tap", selector: { testID: "tap" }, timeoutMs: 11 },
        { op: "fill", selector: { testID: "field" }, text: "value", timeoutMs: 12 },
        { op: "pressKey", key: "Enter", selector: { testID: "field" } },
        { op: "expectVisible", selector: { testID: "visible" }, timeoutMs: 13 },
        { op: "expectHidden", selector: { testID: "hidden" }, timeoutMs: 14 },
        {
          op: "expectText",
          selector: { testID: "text" },
          text: "a+b",
          exact: false,
          timeoutMs: 15,
        },
        { op: "expectEnabled", selector: { testID: "enabled" }, timeoutMs: 16 },
        { op: "expectDisabled", selector: { testID: "disabled" }, timeoutMs: 17 },
        { op: "expectValue", selector: { testID: "value" }, value: "42", timeoutMs: 18 },
        { op: "expectCount", selector: { testID: "item" }, count: 3, timeoutMs: 19 },
      ]),
      fake.session,
    );

    expect(fake.calls.map((call) => call.method)).toEqual([
      "evaluate",
      "tap",
      "fill",
      "focus",
      "pressKey",
      "assertVisible",
      "assertHidden",
      "assertText",
      "assertEnabled",
      "assertDisabled",
      "assertValue",
      "assertCount",
    ]);
    expect(fake.calls[1]?.args[1]).toEqual({ timeout: 11 });
    expect(fake.calls[3]?.args[1]).toEqual({ timeout: 5_000 });
    expect(fake.calls[7]?.args[1]).toBeInstanceOf(RegExp);
    expect(uncheckedCast<RegExp>(fake.calls[7]?.args[1]).source).toBe("a\\+b");
    expect(fake.calls[11]?.args).toEqual([{ testID: "item" }, 3, { timeout: 19 }]);
  });

  test("returns an empty batch without running a session operation and binds locator selectors exactly", async () => {
    const fake = await fakeSession();
    fake.setOpen(false);
    expect(await provide(batch([]), fake.session)).toBeUndefined();
    expect(fake.calls).toEqual([]);

    fake.setOpen(true);
    const target = locator({ testID: "bound" });
    expect(target.selector).toEqual({ testID: "bound" });
    await provide(target.fill("bound value", { timeout: 21 }), fake.session);
    expect(fake.calls[0]).toEqual({
      method: "fill",
      args: [{ testID: "bound" }, "bound value", { timeout: 21 }],
    });
  });
});
