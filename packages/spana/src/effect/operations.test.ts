import { describe, expect, test } from "bun:test";
import { Effect, Schema, Semaphore } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { ElementNotFoundError, WaitTimeoutError } from "../errors.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { InHandler } from "./handler-context.js";
import { AppSession, type AppSessionShape } from "./session.js";
import { runEffectPromise } from "./runtime.js";
import {
  batch,
  clear,
  currentUrl,
  doubleTap,
  evaluate,
  evaluateSchema,
  expectHidden,
  expectText,
  expectVisible,
  fill,
  getText,
  inputText,
  isVisible,
  locator,
  navigate,
  operation,
  pressKey,
  takeScreenshot,
  tap,
  waitForFunction,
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
    visibleFailure?: "missing" | "timeout";
    domBatchResult?: unknown;
    domBatchError?: string;
    directBatchResult?: unknown;
    directUrl?: string;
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
    takeScreenshot: Effect.sync(() => {
      record("takeScreenshot");
      return new Uint8Array([1, 2, 3]);
    }),
    ...(overrides.directUrl === undefined
      ? {}
      : {
          getUrl: () =>
            Effect.sync(() => {
              record("getUrl");
              return overrides.directUrl;
            }),
        }),
    ...(overrides.directBatchResult === undefined
      ? {}
      : {
          runBatch: (ops: unknown, timeout: number) => {
            record("driverRunBatch", ops, timeout);
            return Effect.succeed(overrides.directBatchResult);
          },
        }),
    domChannel: overrides.domBatchResult
      ? {
          isConnected: () => true,
          runBatch: async (ops: unknown, timeout: number) => {
            record("domRunBatch", ops, timeout);
            if (overrides.domBatchError !== undefined) throw new Error(overrides.domBatchError);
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
        ? Effect.fail(
            overrides.visibleFailure === "timeout"
              ? new WaitTimeoutError({ message: "timed out", selector, timeoutMs: 0 })
              : new ElementNotFoundError({ message: "missing", selector, timeoutMs: 0 }),
          )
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
    expect(fake.effectSteps.map((step) => step.command)).toEqual([
      "openLink",
      "url",
      "fill",
      "isVisible",
      "evaluate(window.result)",
    ]);
    expect(uncheckedCast<Record<string, unknown>>(fake.effectSteps[0]?.opts)).toMatchObject({
      selector: { url: "settings" },
      captureScreenshot: true,
    });
    expect(uncheckedCast<Record<string, unknown>>(fake.effectSteps[2]?.opts)).toMatchObject({
      selector: { testID: "field" },
      captureScreenshot: true,
    });
    expect(fake.calls[1]?.args[0]).toBe("String(globalThis.location?.href ?? '')");
  });
});

describe("native operation delegation", () => {
  test("delegates action, read, assertion, evaluation, and screenshot operations exactly", async () => {
    const fake = await fakeSession();
    const selector = { testID: "target" };
    const opts = { timeout: 31 };

    await provide(tap(selector, opts), fake.session);
    await provide(doubleTap(selector, opts), fake.session);
    await provide(clear(selector, opts), fake.session);
    await provide(inputText("abc"), fake.session);
    await provide(pressKey("Enter"), fake.session);
    expect(await provide(getText(selector, opts), fake.session)).toBe("text value");
    expect(await provide(evaluate("window.x", 1, "a"), fake.session)).toBe("evaluated");
    expect(
      await provide(waitForFunction("window.ready", "arg", { timeout: 32 }), fake.session),
    ).toBe("evaluated");
    expect(await provide(takeScreenshot, fake.session)).toEqual(new Uint8Array([1, 2, 3]));
    await provide(expectVisible(selector, opts), fake.session);
    await provide(expectHidden(selector, opts), fake.session);
    await provide(expectText(selector, /expected/, opts), fake.session);

    expect(fake.calls).toEqual([
      { method: "tap", args: [selector, opts] },
      { method: "doubleTap", args: [selector, opts] },
      { method: "fill", args: [selector, "", opts] },
      { method: "inputText", args: ["abc"] },
      { method: "pressKey", args: ["Enter"] },
      { method: "getText", args: [selector, opts] },
      { method: "evaluate", args: ["window.x", 1, "a"] },
      { method: "evaluate", args: ["window.ready", "arg"] },
      { method: "takeScreenshot", args: [] },
      { method: "assertVisible", args: [selector, opts] },
      { method: "assertHidden", args: [selector, opts] },
      { method: "assertText", args: [selector, /expected/, opts] },
    ]);
    expect(fake.effectSteps.map((step) => step.command)).toEqual([
      "tap",
      "doubleTap",
      "clear",
      "inputText",
      "pressKey",
      "getText",
      "evaluate(window.x)",
      "waitForFunction",
      "takeScreenshot",
      "expect.toBeVisible",
      "expect.not.toBeVisible",
      "expect.toHaveText",
    ]);
    expect(
      fake.effectSteps.map(
        (step) => uncheckedCast<Record<string, unknown>>(step.opts)["captureScreenshot"],
      ),
    ).toEqual([
      true,
      true,
      true,
      true,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(
      fake.effectSteps.map((step) => uncheckedCast<Record<string, unknown>>(step.opts)["selector"]),
    ).toEqual([
      selector,
      selector,
      selector,
      undefined,
      undefined,
      selector,
      undefined,
      undefined,
      undefined,
      selector,
      selector,
      selector,
    ]);
  });

  test("uses direct getUrl when available and fails schema mismatches inside the recorded step", async () => {
    const fake = await fakeSession({
      directUrl: "https://direct.test/current",
      evaluateResult: 42,
    });
    expect(await provide(currentUrl, fake.session)).toBe("https://direct.test/current");
    expect(fake.calls[0]).toEqual({ method: "getUrl", args: [] });

    const message = await rejectionOf(
      provide(evaluateSchema(Schema.String, "window.number"), fake.session),
    );
    expect(message).toContain("Expected string");
    expect(fake.effectSteps.at(-1)?.command).toBe("evaluate(window.number)");
  });
});

describe("wait and visibility edge semantics", () => {
  test("defaults isVisible to one check and converts wait timeouts to false", async () => {
    const visible = await fakeSession();
    expect(await provide(isVisible({ testID: "target" }), visible.session)).toBe(true);
    expect(visible.calls[0]?.args[1]).toEqual({ timeout: 0 });

    const timedOut = await fakeSession({ visible: false, visibleFailure: "timeout" });
    expect(await provide(isVisible({ testID: "missing" }), timedOut.session)).toBe(false);
  });

  test("waitForFunction omits undefined arguments and propagates exact timeout failures", async () => {
    const fake = await fakeSession();
    await provide(waitForFunction("window.ready"), fake.session);
    expect(fake.calls[0]).toEqual({ method: "evaluate", args: ["window.ready"] });

    const blocked = await fakeSession({ evaluateResult: false });
    const message = await rejectionOf(
      provide(waitForFunction("window.ready", undefined, { timeout: 3 }), blocked.session),
    );
    expect(message).toContain("timed out");
  });

  test("operations work without optional recorder or active-driver hooks", async () => {
    const fake = await fakeSession();
    const mutable = uncheckedCast<Record<string, unknown>>(fake.session);
    delete mutable["recorder"];
    delete mutable["onActiveDriver"];
    expect(
      await provide(
        operation("unadorned", () => Effect.succeed("done")),
        fake.session,
      ),
    ).toBe("done");
    expect(fake.activeDriverCalls).toBe(0);
    expect(fake.effectSteps).toEqual([]);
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
        { op: "pressKey", key: "Escape" },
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
    expect(fake.calls[2]?.args[2]).toEqual({ timeout: 12 });
    expect(fake.calls[3]?.args[1]).toEqual({ timeout: 5_000 });
    expect(fake.calls[8]?.args[1]).toBeInstanceOf(RegExp);
    expect(uncheckedCast<RegExp>(fake.calls[8]?.args[1]).source).toBe("a\\+b");
    expect(fake.calls[12]?.args).toEqual([{ testID: "item" }, 3, { timeout: 19 }]);
    expect(fake.calls[6]?.args[1]).toEqual({ timeout: 13 });
    expect(fake.calls[7]?.args[1]).toEqual({ timeout: 14 });
    expect(fake.calls[8]?.args[2]).toEqual({ timeout: 15 });
    expect(fake.calls[9]?.args[1]).toEqual({ timeout: 16 });
    expect(fake.calls[10]?.args[1]).toEqual({ timeout: 17 });
    expect(fake.calls[11]?.args[2]).toEqual({ timeout: 18 });
  });

  test("surfaces exact DOM batch transport failures", async () => {
    const fake = await fakeSession({
      domBatchResult: { ok: true, steps: [] },
      domBatchError: "socket closed",
    });
    const message = await rejectionOf(
      provide(
        batch((b) => b.tap({ testID: "x" })),
        fake.session,
      ),
    );
    expect(message).toContain("batch failed: Error: socket closed");
  });

  test("uses a direct driver batch channel and reports malformed failure metadata exactly", async () => {
    const batchResult = {
      ok: false,
      steps: [{ command: "tap", selector: {}, status: "failed", durationMs: 1, error: "boom" }],
    };
    const fake = await fakeSession({ directBatchResult: batchResult });
    const message = await rejectionOf(
      provide(
        batch((b) => b.tap({ testID: "x" }), { timeout: 123 }),
        fake.session,
      ),
    );
    expect(fake.calls[0]).toEqual({
      method: "driverRunBatch",
      args: [[{ op: "tap", selector: { testID: "x" } }], 123],
    });
    expect(message).toContain("batch step (tap) failed: boom");
    expect(fake.batchSteps).toHaveLength(1);
    expect(fake.batchSteps[0]?.[0]).toEqual(batchResult.steps);
  });

  test("ignores an incorrect failure index instead of blaming a successful command", async () => {
    const fake = await fakeSession({
      directBatchResult: {
        ok: false,
        failedIndex: 0,
        steps: [
          { command: "tap", selector: {}, status: "passed", durationMs: 1 },
          {
            command: "expectVisible",
            selector: {},
            status: "failed",
            durationMs: 2,
            error: "hidden",
          },
        ],
      },
    });
    const message = await rejectionOf(
      provide(
        batch((b) => b.tap({ testID: "x" })),
        fake.session,
      ),
    );
    expect(message).toContain("batch step (expectVisible) failed: hidden");
  });

  test("uses the batch default for explicit undefined step timeouts and suppresses batch screenshots", async () => {
    const fake = await fakeSession();
    await provide(
      batch(uncheckedCast([{ op: "tap", selector: { testID: "tap" }, timeoutMs: undefined }]), {
        timeout: 77,
      }),
      fake.session,
    );
    expect(fake.calls[0]?.args[1]).toEqual({ timeout: 77 });
    expect(
      uncheckedCast<Record<string, unknown>>(fake.effectSteps[0]?.opts)["captureScreenshot"],
    ).toBe(false);
  });

  test("rejects unsupported fallback batch operations instead of silently passing", async () => {
    const fake = await fakeSession();
    const message = await rejectionOf(
      provide(batch(uncheckedCast([{ op: "unknownOp" }])), fake.session),
    );
    expect(message).toContain("Unsupported fallback batch op in effect API: unknownOp");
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

    fake.calls.length = 0;
    await provide(target.tap({ timeout: 22 }), fake.session);
    await provide(target.doubleTap({ timeout: 23 }), fake.session);
    await provide(target.clear({ timeout: 24 }), fake.session);
    expect(await provide(target.text({ timeout: 25 }), fake.session)).toBe("text value");
    expect(await provide(target.isVisible({ timeout: 26 }), fake.session)).toBe(true);
    await provide(target.expectVisible({ timeout: 27 }), fake.session);
    await provide(target.expectHidden({ timeout: 28 }), fake.session);
    await provide(target.expectText("expected", { timeout: 29 }), fake.session);
    expect(fake.calls.map((call) => call.method)).toEqual([
      "tap",
      "doubleTap",
      "fill",
      "getText",
      "assertVisible",
      "assertVisible",
      "assertHidden",
      "assertText",
    ]);
    expect(fake.calls.map((call) => call.args)).toEqual([
      [{ testID: "bound" }, { timeout: 22 }],
      [{ testID: "bound" }, { timeout: 23 }],
      [{ testID: "bound" }, "", { timeout: 24 }],
      [{ testID: "bound" }, { timeout: 25 }],
      [{ testID: "bound" }, { timeout: 26 }],
      [{ testID: "bound" }, { timeout: 27 }],
      [{ testID: "bound" }, { timeout: 28 }],
      [{ testID: "bound" }, "expected", { timeout: 29 }],
    ]);
  });
});
