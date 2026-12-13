/**
 * Parity tests: same user journey written as native flow and as Gherkin feature,
 * asserting matching names, tags, platform filtering, step-level results, and behavior.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { Effect } from "effect";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import { flow, type FlowContext } from "../api/flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { compileFeature } from "./compiler.js";
import { globalRegistry, type StepContext } from "./registry.js";
import { Given, When, Then, Before, After, defineWorld } from "./steps.js";
import { clearWorldFactory } from "./world.js";
import type { ScenarioStepResult } from "../report/types.js";
import { DriverError, formatError } from "../errors.js";
import { rejectionOf } from "../testing/rejection-of.js";

type TestFlowContext = FlowContext & { __scenarioSteps?: ScenarioStepResult[] };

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
    deviceId: "test",
    name: "Test",
    isEmulator: false,
    screenWidth: 1280,
    screenHeight: 720,
    driverType: "playwright",
  }),
  launchApp: () => Effect.void,
  stopApp: () => Effect.void,
  killApp: () => Effect.void,
  clearAppState: () => Effect.void,
  openLink: () => Effect.void,
  back: Effect.void,
  evaluate: () => Effect.fail(new DriverError({ message: "not implemented" })),
};

const stubParse = () => ({
  id: "root",
  bounds: { x: 0, y: 0, width: 1280, height: 720 },
  visible: true,
  enabled: true,
  children: [],
});

function skipImpl(reason?: string): never;
function skipImpl(condition: boolean, reason?: string): void;
function skipImpl(conditionOrReason?: boolean | string): void {
  if (typeof conditionOrReason === "boolean") return;
  throw new Error(conditionOrReason ?? "skip");
}

// Shared test state
let actions: string[] = [];

function mockCtx(): TestFlowContext {
  return {
    app: createPromiseApp(stubDriver, "http://localhost", { parse: stubParse }),
    expect: createPromiseExpect(stubDriver, { parse: stubParse }),
    platform: "web",
    workerIndex: 0,
    parallelIndex: 0,
    sessions: {
      open: async () => {
        throw new Error("not implemented");
      },
    },
    skip: skipImpl,
  };
}

function expectDefined<T>(value: T | undefined, label = "value"): T {
  expect(value).toBeDefined();
  if (value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function isCountWorld(ctx: StepContext): ctx is StepContext & { count: number } {
  return "count" in ctx && typeof ctx.count === "number";
}

beforeEach(() => {
  globalRegistry.clear();
  clearWorldFactory();
  actions = [];
});

describe("parity: native flow vs Gherkin feature", () => {
  test("same journey produces same actions", async () => {
    // --- Native flow ---
    const nativeFlow = flow("Auth — User can log in", { tags: ["@smoke"] }, async () => {
      actions.push("launch");
      actions.push("tap-login");
      actions.push("verify-home");
    });

    await nativeFlow.fn(mockCtx());
    const nativeActions = [...actions];
    actions = [];

    // --- Gherkin equivalent ---
    Given("the app is launched", async () => {
      actions.push("launch");
    });
    When("I tap login", async () => {
      actions.push("tap-login");
    });
    Then("I see the home screen", async () => {
      actions.push("verify-home");
    });

    const feature = `
@smoke
Feature: Auth
  Scenario: User can log in
    Given the app is launched
    When I tap login
    Then I see the home screen
`;
    const flows = compileFeature(feature);
    expect(flows).toHaveLength(1);

    await expectDefined(flows[0], "flow").fn(mockCtx());
    const gherkinActions = [...actions];

    // Same actions in same order
    expect(gherkinActions).toEqual(nativeActions);
  });

  test("matching names", () => {
    const feature = `
Feature: Auth
  Scenario: User can log in
    Given something
`;
    const flows = compileFeature(feature);
    expect(flows[0]?.name).toBe("Auth — User can log in");
  });

  test("matching tags", () => {
    const feature = `
@e2e
Feature: Auth
  @smoke
  Scenario: Login
    Given something
`;
    const flows = compileFeature(feature);
    expect(flows[0]?.config.tags).toEqual(["@e2e", "@smoke"]);
  });

  test("platform filtering via tags", () => {
    const feature = `
Feature: Auth
  @web
  Scenario: Web only
    Given something

  @ios @android
  Scenario: Mobile only
    Given something
`;
    const flows = compileFeature(feature);
    expect(flows[0]?.config.platforms).toEqual(["web"]);
    expect(flows[1]?.config.platforms).toEqual(["ios", "android"]);
  });

  test("scenario outline produces same results as multiple native flows", async () => {
    Given("a user with role {string}", async (_ctx, role) => {
      actions.push(`role-${formatError(role)}`);
    });
    Then("I see {string}", async (_ctx, page) => {
      actions.push(`page-${formatError(page)}`);
    });

    const feature = `
Feature: Auth
  Scenario Outline: Login as <role>
    Given a user with role "<role>"
    Then I see "<page>"

    Examples:
      | role  | page      |
      | admin | dashboard |
      | user  | home      |
`;
    const flows = compileFeature(feature);
    expect(flows).toHaveLength(2);
    expect(flows[0]?.name).toBe("Auth — Login as admin");
    expect(flows[1]?.name).toBe("Auth — Login as user");

    await expectDefined(flows[0], "flow 0").fn(mockCtx());
    expect(actions).toEqual(["role-admin", "page-dashboard"]);

    actions = [];
    await expectDefined(flows[1], "flow 1").fn(mockCtx());
    expect(actions).toEqual(["role-user", "page-home"]);
  });

  test("step-level results are recorded for Gherkin flows", async () => {
    Given("step one", async () => {});
    When("step two", async () => {});
    Then("step three", async () => {});

    const feature = `
Feature: Steps
  Scenario: All pass
    Given step one
    When step two
    Then step three
`;
    const flows = compileFeature(feature);
    const ctx = mockCtx();
    await expectDefined(flows[0], "flow").fn(ctx);

    const scenarioSteps = expectDefined(ctx.__scenarioSteps, "scenarioSteps");
    expect(scenarioSteps).toHaveLength(3);
    expect(scenarioSteps[0]).toMatchObject({
      keyword: "Given",
      text: "step one",
      status: "passed",
    });
    expect(scenarioSteps[1]).toMatchObject({
      keyword: "When",
      text: "step two",
      status: "passed",
    });
    expect(scenarioSteps[2]).toMatchObject({
      keyword: "Then",
      text: "step three",
      status: "passed",
    });

    // All should have positive durations
    for (const step of scenarioSteps) {
      expect(step.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  test("fail fast with skipped steps matches expected behavior", async () => {
    Given("passes", async () => {});
    When("fails", async () => {
      throw new Error("boom");
    });
    Then("never runs", async () => {
      actions.push("should-not-run");
    });

    const feature = `
Feature: Failure
  Scenario: Mid-failure
    Given passes
    When fails
    Then never runs
`;
    const flows = compileFeature(feature);
    const ctx = mockCtx();

    expect(await rejectionOf(expectDefined(flows[0], "flow").fn(ctx))).toContain("boom");

    const scenarioSteps = expectDefined(ctx.__scenarioSteps, "scenarioSteps");
    expect(scenarioSteps[0]?.status).toBe("passed");
    expect(scenarioSteps[1]?.status).toBe("failed");
    expect(scenarioSteps[1]?.error).toBe("boom");
    expect(scenarioSteps[2]?.status).toBe("skipped");

    // The skipped step should not have run
    expect(actions).toEqual([]);
  });

  test("Before/After hooks execute in correct order", async () => {
    Before(async () => {
      actions.push("before");
    });
    After(async () => {
      actions.push("after");
    });
    Given("a step", async () => {
      actions.push("step");
    });

    const feature = `
Feature: Hooks
  Scenario: With hooks
    Given a step
`;
    const flows = compileFeature(feature);
    const firstFlow = expectDefined(flows[0], "flow");
    await firstFlow.fn(mockCtx());

    expect(actions).toEqual(["before", "step", "after"]);

    // Verify hook results in scenarioSteps
    const ctx = mockCtx();
    actions = [];
    await firstFlow.fn(ctx);
    const scenarioSteps = expectDefined(ctx.__scenarioSteps, "scenarioSteps");
    expect(scenarioSteps[0]).toMatchObject({ keyword: "Before", status: "passed" });
    expect(scenarioSteps[1]).toMatchObject({ keyword: "Given", text: "a step", status: "passed" });
    expect(scenarioSteps[2]).toMatchObject({ keyword: "After", status: "passed" });
  });

  test("After hooks run even when steps fail", async () => {
    After(async () => {
      actions.push("after");
    });
    Given("a failing step", async () => {
      throw new Error("fail");
    });

    const feature = `
Feature: Hooks
  Scenario: After on failure
    Given a failing step
`;
    const flows = compileFeature(feature);
    expect(await rejectionOf(expectDefined(flows[0], "flow").fn(mockCtx()))).toContain("fail");
    expect(actions).toContain("after");
  });

  test("defineWorld state is available in steps", async () => {
    defineWorld({
      create: () => ({ count: 0 }),
    });

    Given("I increment", async (ctx) => {
      if (!isCountWorld(ctx)) throw new Error("Expected count on world context");
      ctx.count += 1;
      actions.push(`count-${ctx.count}`);
    });
    Then("count is {int}", async (ctx, expected) => {
      if (!isCountWorld(ctx)) throw new Error("Expected count on world context");
      actions.push(`verify-${ctx.count}-eq-${formatError(expected)}`);
    });

    const feature = `
Feature: World
  Scenario: Shared state
    Given I increment
    Given I increment
    Then count is 2
`;
    const flows = compileFeature(feature);
    await expectDefined(flows[0], "flow").fn(mockCtx());

    expect(actions).toEqual(["count-1", "count-2", "verify-2-eq-2"]);
  });

  test("Background steps prepend to all scenarios", async () => {
    Given("app launched", async () => {
      actions.push("bg");
    });
    When("action A", async () => {
      actions.push("A");
    });
    When("action B", async () => {
      actions.push("B");
    });

    const feature = `
Feature: Background
  Background:
    Given app launched

  Scenario: First
    When action A

  Scenario: Second
    When action B
`;
    const flows = compileFeature(feature);
    expect(flows).toHaveLength(2);

    await expectDefined(flows[0], "flow 0").fn(mockCtx());
    expect(actions).toEqual(["bg", "A"]);

    actions = [];
    await expectDefined(flows[1], "flow 1").fn(mockCtx());
    expect(actions).toEqual(["bg", "B"]);
  });
});
