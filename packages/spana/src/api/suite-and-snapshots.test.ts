import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowSkippedError } from "./flow.js";
import {
  beginManagedSuiteLifecycle,
  reconcileSuiteAfterAllCounts,
  settleSuiteFlow,
  step,
  suite,
  withActiveStepRecorder,
} from "./suite.js";
import type { SuiteBuilder } from "./suite.js";
import { assertDataSnapshot, matchDataSnapshot } from "./snapshots.js";
import { Effect } from "effect";
import { createPromiseApp } from "./app.js";
import { createPromiseExpect } from "./expect.js";
import type { FlowContext, FlowFn } from "./flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { StepRecorder } from "../core/step-recorder.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";

describe("suite() grouping, nested step() & structured snapshots", () => {
  it("flattens nested suites, merges tags, and runs beforeAll/beforeEach/afterEach/afterAll hooks", async () => {
    const events: string[] = [];
    const flows = suite("Auth", { tags: ["auth"] }, (s) => {
      s.beforeAll(async () => {
        events.push("beforeAll");
      });
      s.beforeEach(async () => {
        events.push("beforeEach");
      });
      s.afterEach(async () => {
        events.push("afterEach");
      });
      s.afterAll(async () => {
        events.push("afterAll");
      });

      s.flow("logs in", { tags: ["smoke"] }, async () => {
        events.push("flow:login");
      });

      s.suite("MFA", { tags: ["mfa"] }, (nested) => {
        nested.flow("verifies totp", async () => {
          events.push("flow:totp");
        });
      });
    });

    expect(flows.map((f) => f.name)).toEqual(["Auth > logs in", "Auth > MFA > verifies totp"]);
    expect(flows[0]?.config.tags).toEqual(["auth", "smoke"]);
    expect(flows[1]?.config.tags).toEqual(["auth", "mfa"]);

    const stubDriver: RawDriverService = {
      dumpHierarchy: Effect.succeed("{}"),
      tapAtCoordinate: () => Effect.void,
      doubleTapAtCoordinate: () => Effect.void,
      longPressAtCoordinate: () => Effect.void,
      swipe: () => Effect.void,
      inputText: () => Effect.void,
      pressKey: () => Effect.void,
      hideKeyboard: Effect.void,
      takeScreenshot: Effect.succeed(new Uint8Array()),
      getDeviceInfo: Effect.succeed({
        platform: "web",
        deviceId: "stub",
        name: "stub",
        isEmulator: false,
        screenWidth: 100,
        screenHeight: 100,
        driverType: "playwright",
      }),
      launchApp: () => Effect.void,
      stopApp: () => Effect.void,
      killApp: () => Effect.void,
      clearAppState: () => Effect.void,
      openLink: () => Effect.void,
      back: Effect.void,
      evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
    };
    const stubCoordConfig = {
      parse: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 }, children: [] }),
    };
    const stubCtx: FlowContext = {
      app: createPromiseApp(stubDriver, "stub", stubCoordConfig, undefined, { platform: "web" }),
      expect: createPromiseExpect(stubDriver, stubCoordConfig),
      platform: "web",
      sessions: { open: () => Promise.reject(new Error("unused")) },
      workerIndex: 0,
      parallelIndex: 0,
      skip: () => {
        throw new Error("skip");
      },
    };
    for (const f of flows) {
      await f.fn(stubCtx);
    }
    expect(events).toEqual([
      "beforeAll",
      "beforeEach",
      "flow:login",
      "afterEach",
      "beforeEach",
      "flow:totp",
      "afterEach",
      "afterAll",
    ]);
  });

  it("merges suite and flow annotations without dropping either layer", () => {
    const flows = suite(
      "Annotated",
      { annotations: [{ type: "area", description: "auth" }] },
      (s) => {
        s.flow("child", { annotations: [{ type: "owner", description: "qa" }] }, async () => {});
      },
    );
    expect(flows[0]?.config.annotations).toEqual([
      { type: "area", description: "auth" },
      { type: "owner", description: "qa" },
    ]);
  });

  it("merges defaults and artifacts while letting flow values win", () => {
    const flows = suite(
      "Merged config",
      {
        defaults: { waitTimeout: 1000, pollInterval: 25 },
        artifacts: { screenshot: true, trace: false },
      },
      (s) => {
        s.flow(
          "child",
          {
            defaults: { waitTimeout: 250 },
            artifacts: { trace: true },
          },
          async () => {},
        );
      },
    );
    expect(flows[0]?.config.defaults).toEqual({ waitTimeout: 250, pollInterval: 25 });
    expect(flows[0]?.config.artifacts).toEqual({ screenshot: true, trace: true });
  });

  it("marks suite modifier flows and requires their callbacks", () => {
    const flows = suite("Modifiers", (s) => {
      s.skip("skipped", async () => {});
      s.only("focused", async () => {});
      s.fixme("broken", async () => {});
      s.fail("expected failure", async () => {});
    });
    expect(flows.map((flow) => flow.name)).toEqual([
      "Modifiers > skipped",
      "Modifiers > focused",
      "Modifiers > broken",
      "Modifiers > expected failure",
    ]);
    expect(
      flows.map((flow) => [
        flow.config.skip,
        flow.config.only,
        flow.config.fixme,
        flow.config.fail,
      ]),
    ).toEqual([
      [true, undefined, undefined, undefined],
      [undefined, true, undefined, undefined],
      [undefined, undefined, true, undefined],
      [undefined, undefined, undefined, true],
    ]);
    expect(() =>
      suite("Invalid", (s) => s.flow("missing", {}, uncheckedCast<FlowFn>(undefined))),
    ).toThrow('suite flow("missing") requires a flow callback.');
  });

  it("counts conditional nested-suite flows for the platform being run", async () => {
    const events: string[] = [];
    const flows = suite("Outer conditional", (s) => {
      s.suite("Nested conditional", (nested) => {
        nested.beforeAll(async () => {
          events.push("nested setup");
        });
        nested.afterAll(async () => {
          events.push("nested teardown");
        });
        nested.flow("ordinary", async () => {
          events.push("ordinary");
        });
        nested.flow("android only", { skip: { platform: "web" } }, async () => {
          events.push("android only");
        });
      });
    });
    const [ordinaryFlow] = flows;
    if (!ordinaryFlow) throw new Error("expected the nested ordinary flow");

    await ordinaryFlow.fn(uncheckedCast<FlowContext>({ platform: "web" }));
    expect(events).toEqual(["nested setup", "ordinary", "nested teardown"]);
  });

  it("does not wait for conditionally skipped fixme flows before suite teardown", async () => {
    const events: string[] = [];
    const flows = suite("Conditional fixme teardown", (s) => {
      s.afterAll(async () => {
        events.push("teardown");
      });
      s.flow("ordinary", async () => {
        events.push("ordinary");
      });
      s.flow("broken", { fixme: { platform: "web" } }, async () => {
        events.push("broken");
      });
    });
    const [ordinaryFlow] = flows;
    if (!ordinaryFlow) throw new Error("expected the ordinary flow");
    reconcileSuiteAfterAllCounts(flows, "web");
    beginManagedSuiteLifecycle(flows, "web");
    const ctx = uncheckedCast<FlowContext>({ platform: "web" });

    await ordinaryFlow.fn(ctx);
    await settleSuiteFlow(ordinaryFlow, "web");
    expect(events).toEqual(["ordinary", "teardown"]);
  });

  it("generates distinct serial groups and preserves explicit suite config", () => {
    const first = suite.serial("First serial", (s) => {
      s.flow("one", async () => {});
    });
    const second = suite.serial("Second serial", { tags: ["serial-suite"] }, (s) => {
      s.flow("two", async () => {});
    });
    const firstGroup = first[0]?.config.serialGroup;
    const secondGroup = second[0]?.config.serialGroup;
    expect(firstGroup).toMatch(/^serial:\d+:First serial$/);
    expect(secondGroup).toMatch(/^serial:\d+:Second serial$/);
    expect(firstGroup).not.toBe(secondGroup);
    expect(second[0]?.config.tags).toEqual(["serial-suite"]);
    expect(() =>
      suite.serial("Invalid serial", {}, uncheckedCast<(s: SuiteBuilder) => void>(undefined)),
    ).toThrow('suite.serial("Invalid serial") requires a definition callback.');
  });

  it("makes concurrent flows await the same suite beforeAll hook", async () => {
    const events: string[] = [];
    let releaseBeforeAll = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseBeforeAll = resolve;
    });
    const flows = suite("Concurrent setup", (s) => {
      s.beforeAll(async () => {
        events.push("beforeAll:start");
        await gate;
        events.push("beforeAll:end");
      });
      s.flow("first", async () => {
        events.push("first");
      });
      s.flow("second", async () => {
        events.push("second");
      });
    });
    const [firstFlow, secondFlow] = flows;
    if (!firstFlow || !secondFlow) throw new Error("expected two generated flows");
    const ctx = uncheckedCast<FlowContext>({});
    const first = firstFlow.fn(ctx);
    const second = secondFlow.fn(ctx);
    await Promise.resolve();
    try {
      expect(events).toEqual(["beforeAll:start"]);
    } finally {
      releaseBeforeAll();
    }
    await Promise.all([first, second]);
    expect(events.indexOf("first")).toBeGreaterThan(events.indexOf("beforeAll:end"));
    expect(events.indexOf("second")).toBeGreaterThan(events.indexOf("beforeAll:end"));
  });

  it("keeps failed suite setup isolated per platform", async () => {
    const events: string[] = [];
    const flows = suite("Platform setup", (s) => {
      s.beforeAll(async (ctx) => {
        events.push(`setup:${ctx.platform}`);
        if (ctx.platform === "web") throw new Error("web setup failed");
      });
      s.flow("first", async () => {
        events.push("first");
      });
      s.flow("second", async () => {
        events.push("second");
      });
    });
    const [firstFlow, secondFlow] = flows;
    if (!firstFlow || !secondFlow) throw new Error("expected two generated flows");
    expect(await rejectionOf(firstFlow.fn(uncheckedCast<FlowContext>({ platform: "web" })))).toBe(
      "web setup failed",
    );
    await secondFlow.fn(uncheckedCast<FlowContext>({ platform: "ios" }));
    expect(events).toEqual(["setup:web", "setup:ios", "second"]);
  });

  it("reruns suite setup when a retry follows a transient failure", async () => {
    let attempts = 0;
    const events: string[] = [];
    const flows = suite("Retry setup", (s) => {
      s.beforeAll(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("setup not ready");
      });
      s.flow("uses setup", async () => {
        events.push("flow");
      });
    });
    const [flowDef] = flows;
    if (!flowDef) throw new Error("expected a generated flow");
    const ctx = uncheckedCast<FlowContext>({ platform: "web" });
    expect(await rejectionOf(flowDef.fn(ctx))).toBe("setup not ready");
    await flowDef.fn(ctx);
    expect(attempts).toBe(2);
    expect(events).toEqual(["flow"]);
  });

  it("does not start flow callbacks after setup is aborted", async () => {
    const events: string[] = [];
    let releaseBeforeAll = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseBeforeAll = resolve;
    });
    const flows = suite("Aborted setup", (s) => {
      s.beforeAll(async () => {
        await gate;
      });
      s.beforeEach(async () => {
        events.push("beforeEach");
      });
      s.flow("body", async () => {
        events.push("body");
      });
    });
    const [flowDef] = flows;
    if (!flowDef) throw new Error("expected a generated flow");
    const controller = new AbortController();
    const pending = flowDef.fn(
      uncheckedCast<FlowContext>({ platform: "web", signal: controller.signal }),
    );
    await Promise.resolve();
    controller.abort(new Error("timed out"));
    releaseBeforeAll();
    expect(await rejectionOf(pending)).toBe("timed out");
    expect(events).toEqual([]);
  });

  it("waits for conditionally runnable flows before suite teardown", async () => {
    const events: string[] = [];
    let releaseFlow = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFlow = resolve;
    });
    const flows = suite("Conditional teardown", (s) => {
      s.beforeAll(async () => {
        events.push("setup");
      });
      s.afterAll(async () => {
        events.push("teardown");
      });
      s.flow("ordinary", async () => {
        events.push("ordinary");
      });
      s.flow("conditional", { skip: { platform: "android" } }, async () => {
        events.push("conditional:start");
        await gate;
        events.push("conditional:end");
      });
    });
    const [ordinaryFlow, conditionalFlow] = flows;
    if (!ordinaryFlow || !conditionalFlow) throw new Error("expected two generated flows");
    reconcileSuiteAfterAllCounts(flows, "web");
    beginManagedSuiteLifecycle(flows, "web");
    const ctx = uncheckedCast<FlowContext>({ platform: "web" });

    const ordinary = ordinaryFlow.fn(ctx);
    const conditional = conditionalFlow.fn(ctx);
    await ordinary;
    await settleSuiteFlow(ordinaryFlow, "web");
    expect(events).toEqual(["setup", "ordinary", "conditional:start"]);

    releaseFlow();
    await conditional;
    await settleSuiteFlow(conditionalFlow, "web");
    expect(events).toEqual([
      "setup",
      "ordinary",
      "conditional:start",
      "conditional:end",
      "teardown",
    ]);
  });

  it("tracks suite teardown independently per platform", async () => {
    const events: string[] = [];
    const flows = suite("Platform teardown", (s) => {
      s.beforeAll(async (ctx) => {
        events.push(`setup:${ctx.platform}`);
      });
      s.afterAll(async (ctx) => {
        events.push(`teardown:${ctx.platform}`);
      });
      s.flow("first", async (ctx) => {
        events.push(`first:${ctx.platform}`);
      });
      s.flow("second", async (ctx) => {
        events.push(`second:${ctx.platform}`);
      });
    });
    const [firstFlow, secondFlow] = flows;
    if (!firstFlow || !secondFlow) throw new Error("expected two generated flows");
    for (const platform of ["web", "ios"]) {
      const ctx = uncheckedCast<FlowContext>({ platform });
      await firstFlow.fn(ctx);
      await secondFlow.fn(ctx);
    }
    expect(events).toEqual([
      "setup:web",
      "first:web",
      "second:web",
      "teardown:web",
      "setup:ios",
      "first:ios",
      "second:ios",
      "teardown:ios",
    ]);
  });

  it("runs afterEach cleanup when a beforeEach hook is aborted", async () => {
    const events: string[] = [];
    let releaseBeforeEach = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseBeforeEach = resolve;
    });
    const flows = suite("Aborted beforeEach", (s) => {
      s.beforeEach(async () => {
        await gate;
      });
      s.afterEach(async () => {
        events.push("afterEach");
      });
      s.flow("body", async () => {
        events.push("body");
      });
    });
    const [flowDef] = flows;
    if (!flowDef) throw new Error("expected a generated flow");
    const controller = new AbortController();
    const pending = flowDef.fn(
      uncheckedCast<FlowContext>({ platform: "web", signal: controller.signal }),
    );
    await Promise.resolve();
    controller.abort(new Error("timed out"));
    releaseBeforeEach();
    expect(await rejectionOf(pending)).toBe("timed out");
    expect(events).toEqual(["afterEach"]);
  });

  it("counts failed setup attempts toward final suite teardown", async () => {
    const events: string[] = [];
    let setups = 0;
    const flows = suite("Recovered teardown", (s) => {
      s.beforeAll(async () => {
        setups += 1;
        if (setups === 1) throw new Error("setup not ready");
      });
      s.afterAll(async () => {
        events.push("teardown");
      });
      s.flow("fails setup", async () => {
        events.push("first");
      });
      s.flow("passes", async () => {
        events.push("second");
      });
    });
    const [firstFlow, secondFlow] = flows;
    if (!firstFlow || !secondFlow) throw new Error("expected two generated flows");
    const ctx = uncheckedCast<FlowContext>({ platform: "web" });
    expect(await rejectionOf(firstFlow.fn(ctx))).toBe("setup not ready");
    await secondFlow.fn(ctx);
    expect(events).toEqual(["second", "teardown"]);
  });

  it("does not run fixture cleanup when setup skips before beforeEach", async () => {
    const events: string[] = [];
    const flows = suite("Skipped setup", (s) => {
      s.beforeAll(async (ctx) => {
        ctx.skip("setup unavailable");
      });
      s.afterEach(async () => {
        events.push("afterEach");
        throw new Error("cleanup failed");
      });
      s.flow("body", async () => {
        events.push("body");
      });
    });
    const [flowDef] = flows;
    if (!flowDef) throw new Error("expected a generated flow");
    const skip = (reason?: string): never => {
      throw new FlowSkippedError(reason);
    };
    const ctx = uncheckedCast<FlowContext>({ platform: "web", skip });
    expect(await rejectionOf(flowDef.fn(ctx))).toBe("Flow skipped: setup unavailable");
    expect(events).toEqual([]);
  });

  it("records named step() calls onto the active StepRecorder", async () => {
    const recorded: string[] = [];
    const mockRecorder: StepRecorder = {
      async runStep(command, action) {
        recorded.push(command);
        return action();
      },
      async runScreenshotStep(_command, action) {
        return action();
      },
      getSteps: () => [],
    };

    const value = await withActiveStepRecorder(mockRecorder, async () => {
      return step("Fill billing form", async () => {
        return step("Enter ZIP", async () => 94107);
      });
    });

    expect(value).toBe(94107);
    expect(recorded).toEqual(["step(Fill billing form)", "step(Enter ZIP)"]);
  });

  it("creates, matches, rejects diffs, and updates structured JSON/text snapshots", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-snaps-"));
    try {
      const created = matchDataSnapshot({ ok: true, count: 3 }, "cart-summary", {
        snapshotsDir: dir,
      });
      expect(created.created).toBe(true);
      expect(created.matched).toBe(true);

      const matched = assertDataSnapshot({ ok: true, count: 3 }, "cart-summary", {
        snapshotsDir: dir,
      });
      expect(matched.matched).toBe(true);
      expect(matched.created).toBe(false);

      expect(() =>
        assertDataSnapshot({ ok: true, count: 4 }, "cart-summary", { snapshotsDir: dir }),
      ).toThrow(/Snapshot "cart-summary" mismatch/);

      const updated = assertDataSnapshot({ ok: true, count: 4 }, "cart-summary", {
        snapshotsDir: dir,
        updateBaselines: true,
      });
      expect(updated.updated).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects snapshot extension overrides that escape the snapshots directory", () => {
    const root = mkdtempSync(join(tmpdir(), "spana-snapshot-path-"));
    try {
      const snapshotsDir = join(root, "snapshots");
      expect(() =>
        matchDataSnapshot("actual", "checkout", {
          snapshotsDir,
          extension: "/../../escape.txt",
        }),
      ).toThrow("outside the snapshots directory");
      expect(existsSync(join(root, "escape.txt"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
