import { describe, test, expect, beforeEach } from "bun:test";
import { Effect } from "effect";
import { compileFeature } from "./compiler.js";
import { globalRegistry } from "./registry.js";
import { Given, When, Then, Before, After } from "./steps.js";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import type { FlowContext } from "../api/flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { ScenarioStepResult } from "../report/types.js";
import { DriverError } from "../errors.js";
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

function createMockCtx(): TestFlowContext {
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

beforeEach(() => {
  globalRegistry.clear();
});

describe("compileFeature", () => {
  test("compiles a simple scenario into a FlowDefinition", () => {
    const feature = `
Feature: Login
  Scenario: Valid login
    Given a user exists
    When I log in
    Then I see the home screen
`;
    const flows = compileFeature(feature);
    expect(flows).toHaveLength(1);
    expect(flows[0]?.name).toBe("Login — Valid login");
    expect(flows[0]?.config.tags).toBeUndefined();
    expect(flows[0]?.config.platforms).toBeUndefined();
  });

  test("compiles multiple scenarios", () => {
    const feature = `
Feature: Auth
  Scenario: Login
    Given a user exists
    When I log in
    Then I see home

  Scenario: Logout
    Given I am logged in
    When I log out
    Then I see login screen
`;
    const flows = compileFeature(feature);
    expect(flows).toHaveLength(2);
    expect(flows[0]?.name).toBe("Auth — Login");
    expect(flows[1]?.name).toBe("Auth — Logout");
  });

  test("extracts tags from scenarios", () => {
    const feature = `
Feature: Auth
  @smoke @regression
  Scenario: Login
    Given a user exists
`;
    const flows = compileFeature(feature);
    expect(flows[0]?.config.tags).toEqual(["@smoke", "@regression"]);
  });

  test("inherits feature-level tags", () => {
    const feature = `
@e2e
Feature: Auth
  @smoke
  Scenario: Login
    Given a user exists
`;
    const flows = compileFeature(feature);
    expect(flows[0]?.config.tags).toEqual(["@e2e", "@smoke"]);
  });

  test("extracts platform tags into config.platforms", () => {
    const feature = `
Feature: Auth
  @ios @android
  Scenario: Biometric login
    Given biometrics are enabled
`;
    const flows = compileFeature(feature);
    expect(flows[0]?.config.platforms).toEqual(["ios", "android"]);
    expect(flows[0]?.config.tags).toBeUndefined();
  });

  test("separates platform tags from regular tags", () => {
    const feature = `
Feature: Auth
  @smoke @web
  Scenario: Web login
    Given a user exists
`;
    const flows = compileFeature(feature);
    expect(flows[0]?.config.platforms).toEqual(["web"]);
    expect(flows[0]?.config.tags).toEqual(["@smoke"]);
  });

  test("expands Scenario Outline with Examples", () => {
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
  });

  test("prepends Background steps to each scenario", async () => {
    const executedSteps: string[] = [];

    Given("the app is launched", async () => {
      executedSteps.push("background");
    });
    Given("a user exists", async () => {
      executedSteps.push("user-exists");
    });
    When("I log in", async () => {
      executedSteps.push("login");
    });

    const feature = `
Feature: Auth
  Background:
    Given the app is launched

  Scenario: Login
    Given a user exists
    When I log in
`;
    const flows = compileFeature(feature);
    expect(flows).toHaveLength(1);

    // Execute the flow to verify Background runs first
    const mockCtx = createMockCtx();
    await expectDefined(flows[0], "flow").fn(mockCtx);

    expect(executedSteps).toEqual(["background", "user-exists", "login"]);
  });

  test("executes steps with extracted parameters", async () => {
    let capturedName = "";

    Given("a user named {string}", async (_ctx, name) => {
      if (typeof name === "string") capturedName = name;
    });

    const feature = `
Feature: Users
  Scenario: Create user
    Given a user named "Alice"
`;
    const flows = compileFeature(feature);
    const mockCtx = createMockCtx();
    await expectDefined(flows[0], "flow").fn(mockCtx);

    expect(capturedName).toBe("Alice");
  });

  test("fails fast and skips remaining steps on failure", async () => {
    const executed: string[] = [];

    Given("step one", async () => {
      executed.push("one");
    });
    When("step two fails", async () => {
      executed.push("two");
      throw new Error("step two failed");
    });
    Then("step three", async () => {
      executed.push("three");
    });

    const feature = `
Feature: Fail fast
  Scenario: Failure
    Given step one
    When step two fails
    Then step three
`;
    const flows = compileFeature(feature);
    const mockCtx = createMockCtx();

    expect(await rejectionOf(expectDefined(flows[0], "flow").fn(mockCtx))).toContain(
      "step two failed",
    );
    expect(executed).toEqual(["one", "two"]);

    // Check scenarioSteps were attached
    const scenarioSteps = expectDefined(mockCtx.__scenarioSteps, "scenarioSteps");
    expect(scenarioSteps).toHaveLength(3);
    expect(scenarioSteps[0]?.status).toBe("passed");
    expect(scenarioSteps[1]?.status).toBe("failed");
    expect(scenarioSteps[2]?.status).toBe("skipped");
  });

  test("always runs After hooks even on failure", async () => {
    const executed: string[] = [];

    Given("a step that fails", async () => {
      throw new Error("boom");
    });
    After(async () => {
      executed.push("after");
    });

    const feature = `
Feature: Hooks
  Scenario: After runs
    Given a step that fails
`;
    const flows = compileFeature(feature);
    const mockCtx = createMockCtx();

    expect(await rejectionOf(expectDefined(flows[0], "flow").fn(mockCtx))).toContain("boom");
    expect(executed).toContain("after");
  });

  test("runs Before hooks before steps", async () => {
    const order: string[] = [];

    Before(async () => {
      order.push("before");
    });
    Given("a step", async () => {
      order.push("step");
    });

    const feature = `
Feature: Hooks
  Scenario: Before runs
    Given a step
`;
    const flows = compileFeature(feature);
    const mockCtx = createMockCtx();
    await expectDefined(flows[0], "flow").fn(mockCtx);

    expect(order).toEqual(["before", "step"]);
  });

  test("throws on undefined step", async () => {
    const feature = `
Feature: Missing
  Scenario: No step def
    Given a step that does not exist
`;
    const flows = compileFeature(feature);
    const mockCtx = createMockCtx();

    expect(await rejectionOf(expectDefined(flows[0], "flow").fn(mockCtx))).toContain(
      "Undefined step",
    );
  });

  test("passes DataTable as last argument", async () => {
    let capturedTable: unknown;

    Given("the following users:", async (_ctx, table) => {
      capturedTable = table;
    });

    const feature = `
Feature: Tables
  Scenario: With data table
    Given the following users:
      | name  | role  |
      | Alice | admin |
      | Bob   | user  |
`;
    const flows = compileFeature(feature);
    const mockCtx = createMockCtx();
    await expectDefined(flows[0], "flow").fn(mockCtx);

    expect(capturedTable).toEqual([
      ["name", "role"],
      ["Alice", "admin"],
      ["Bob", "user"],
    ]);
  });

  test("passes DocString as last argument", async () => {
    let capturedDoc: unknown;

    Given("the following JSON:", async (_ctx, doc) => {
      capturedDoc = doc;
    });

    const feature = `
Feature: DocStrings
  Scenario: With doc string
    Given the following JSON:
      """
      {"key": "value"}
      """
`;
    const flows = compileFeature(feature);
    const mockCtx = createMockCtx();
    await expectDefined(flows[0], "flow").fn(mockCtx);

    expect(capturedDoc).toBe('{"key": "value"}');
  });

  test("returns empty array for featureless document", () => {
    const flows = compileFeature("");
    expect(flows).toEqual([]);
  });

  test("expands outline placeholders inside data tables and doc strings", async () => {
    const seen: unknown[][] = [];
    When("I record table", async (_ctx, ...args) => {
      seen.push(args);
    });
    When("I record document", async (_ctx, ...args) => {
      seen.push(args);
    });
    const feature = `
Feature: Outline payloads
  Scenario Outline: Payload <name>
    When I record table
      | key  | value  |
      | name | <name> |
    When I record document
      """
      <a href="<name>">{"name":"<name>"}</a>
      """

  Examples:
    | name |
    | alpha |
`;
    const flow = expectDefined(compileFeature(feature)[0], "flow");
    await flow.fn(createMockCtx());
    expect(seen).toEqual([
      [
        [
          ["key", "value"],
          ["name", "alpha"],
        ],
      ],
      ['<a href="alpha">{"name":"alpha"}</a>'],
    ]);
  });

  test("matches hook tag expressions with boolean precedence", async () => {
    for (const [expression, tags, expectedRuns] of [
      ["@smoke or @slow", [], 0],
      ["@smoke or @slow", ["@slow"], 1],
      ["@e2e and not @slow", ["@e2e", "@slow"], 0],
      ["not (@smoke or @slow)", [], 1],
      ["not (@smoke or @slow)", ["@smoke"], 0],
      ["@smoke or", ["@smoke"], 0],
      ["@smoke or @slow and @e2e", ["@slow"], 0],
      ["@smoke or @slow and @e2e", ["@slow", "@e2e"], 1],
      ["@browser(chrome)", ["@browser(chrome)"], 1],
      ["@browser\\(chrome\\) and not @slow", ["@browser(chrome)"], 1],
      ["@browser\\(chrome\\) and not @slow", ["@browser(chrome)", "@slow"], 0],
      [String.raw`not @browser\\\(chrome\)`, [String.raw`@browser\(chrome)`], 0],
    ] as const) {
      globalRegistry.clear();
      let runs = 0;
      Before(expression, async () => {
        runs++;
      });
      Given("a user exists", async () => {});
      const tagLine = tags.join(" ");
      const flows = compileFeature(`
Feature: Hooks
  ${tagLine}
  Scenario: Tagged
    Given a user exists
`);
      await expectDefined(flows[0], "flow").fn(createMockCtx());
      expect(runs).toBe(expectedRuns);
    }
  });

  test("rejects timeout tags outside the supported timer range", () => {
    for (const tag of ["@timeout:0", "@timeout:2147483648", "@timeout:999999999999999999999999"]) {
      expect(() =>
        compileFeature(`
Feature: Timeout
  ${tag}
  Scenario: Invalid timeout
    Given a user exists
`),
      ).toThrow("@timeout must be between 1 and 2147483647 milliseconds");
    }
  });
});
