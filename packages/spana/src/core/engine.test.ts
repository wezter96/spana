import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import type { FlowDefinition } from "../api/flow.js";
import { executeFlow, type EngineConfig } from "./engine.js";
import { safeArtifactName } from "./artifacts.js";
import { uncheckedCast } from "./unchecked-generic.js";

const tempDir = mkdtempSync(join(tmpdir(), "spana-engine-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function createElement(overrides: Partial<Element> = {}): Element {
  return {
    bounds: { x: 0, y: 0, width: 100, height: 40 },
    children: [],
    visible: true,
    clickable: true,
    ...overrides,
  };
}

function createDriver(hierarchy: Element, overrides: Partial<RawDriverService> = {}) {
  const events: Array<[string, ...unknown[]]> = [];
  const deviceInfo: DeviceInfo = {
    platform: "web",
    deviceId: "playwright",
    name: "Chromium",
    isEmulator: false,
    screenWidth: 1280,
    screenHeight: 720,
    driverType: "playwright",
  };

  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(JSON.stringify(hierarchy)),
    tapAtCoordinate: (x, y) => {
      events.push(["tapAtCoordinate", x, y]);
      return Effect.void;
    },
    doubleTapAtCoordinate: (x, y) => {
      events.push(["doubleTapAtCoordinate", x, y]);
      return Effect.void;
    },
    longPressAtCoordinate: (x, y, duration) => {
      events.push(["longPressAtCoordinate", x, y, duration]);
      return Effect.void;
    },
    swipe: (sx, sy, ex, ey, duration) => {
      events.push(["swipe", sx, sy, ex, ey, duration]);
      return Effect.void;
    },
    inputText: (text) => {
      events.push(["inputText", text]);
      return Effect.void;
    },
    pressKey: (key) => {
      events.push(["pressKey", key]);
      return Effect.void;
    },
    hideKeyboard: Effect.suspend(() => {
      events.push(["hideKeyboard"]);
      return Effect.void;
    }),
    takeScreenshot: Effect.succeed(new Uint8Array([1, 2, 3])),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: (appId, opts) => {
      events.push(["launchApp", appId, opts]);
      return Effect.void;
    },
    stopApp: (appId) => {
      events.push(["stopApp", appId]);
      return Effect.void;
    },
    killApp: (appId) => {
      events.push(["killApp", appId]);
      return Effect.void;
    },
    clearAppState: (appId) => {
      events.push(["clearAppState", appId]);
      return Effect.void;
    },
    openLink: (url) => {
      events.push(["openLink", url]);
      return Effect.void;
    },
    back: Effect.suspend(() => {
      events.push(["back"]);
      return Effect.void;
    }),
    evaluate: () => Effect.fail(new DriverError({ message: "stub evaluate" })),
    ...overrides,
  };

  return { driver, events };
}

const parse = (raw: string): Element => {
  const el: Element = JSON.parse(raw);
  return el;
};

function createConfig(outputDir: string): EngineConfig {
  return {
    appId: "com.example.app",
    platform: "web",
    coordinatorConfig: { parse },
    artifactConfig: {
      outputDir,
      captureOnFailure: false,
      captureOnSuccess: false,
      captureSteps: false,
    },
  };
}

describe("engine", () => {
  test("collects opted-in JavaScript coverage on a failed flow before teardown", async () => {
    const calls: string[] = [];
    const { driver } = createDriver(createElement(), {
      startJSCoverage: () =>
        Effect.sync(() => {
          calls.push("start");
        }),
      stopJSCoverage: () =>
        Effect.sync(() => {
          calls.push("stop");
          return [{ url: "https://example.test/main.js" }];
        }),
    });
    const definition: FlowDefinition = {
      name: "coverage failure",
      config: { artifacts: { jsCoverage: true } },
      fn: async () => {
        calls.push("flow");
        throw new Error("intentional failure");
      },
    };
    const result = await executeFlow(definition, driver, createConfig(join(tempDir, "coverage")));
    expect(result.status).toBe("failed");
    expect(calls).toEqual(["start", "flow", "stop"]);
    const coverage = result.attachments?.find(({ name }) => name === "js-coverage");
    if (!coverage) throw new Error("expected js-coverage attachment");
    expect(JSON.parse(readFileSync(coverage.path, "utf8"))).toEqual([
      { url: "https://example.test/main.js" },
    ]);
  });
  test("aggregates soft assertions without stopping the flow", async () => {
    const { driver, events } = createDriver(
      createElement({ children: [createElement({ text: "Ready" })] }),
    );
    const flow: FlowDefinition = {
      name: "Soft assertions",
      config: {},
      fn: async ({ app, expect: flowExpect }) => {
        await flowExpect.soft({ text: "Ready" }).toHaveText("First mismatch", { timeout: 1 });
        await flowExpect.soft({ text: "Ready" }).toHaveText("Second mismatch", { timeout: 1 });
        await app.inputText("continued");
      },
    };
    const result = await executeFlow(flow, driver, createConfig(join(tempDir, "soft")));
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("2 soft assertion(s) failed:");
    expect(result.error?.message).toContain("First mismatch");
    expect(result.error?.message).toContain("Second mismatch");
    expect(events).toContainEqual(["inputText", "continued"]);
  });

  test("aggregates soft assertions alongside a hard failure", async () => {
    const { driver, events } = createDriver(
      createElement({ children: [createElement({ text: "Ready" })] }),
    );
    const flow: FlowDefinition = {
      name: "Soft assertions with hard failure",
      config: {},
      fn: async ({ app, expect: flowExpect }) => {
        await flowExpect.soft({ text: "Ready" }).toHaveText("First mismatch", { timeout: 1 });
        await flowExpect.soft({ text: "Ready" }).toHaveText("Second mismatch", { timeout: 1 });
        await app.inputText("continued");
        throw new Error("hard failure");
      },
    };
    const result = await executeFlow(flow, driver, createConfig(join(tempDir, "soft-hard")));
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain("2 soft assertion(s) failed:");
    expect(result.error?.message).toContain("First mismatch");
    expect(result.error?.message).toContain("Second mismatch");
    expect(result.error?.message).toContain("hard failure");
    expect(events).toContainEqual(["inputText", "continued"]);
  });
  test("executeFlow auto-launches by default and records app/expect steps", async () => {
    const { driver, events } = createDriver(
      createElement({
        children: [createElement({ text: "Ready" })],
      }),
    );

    const flow: FlowDefinition = {
      name: "Happy path",
      config: {},
      fn: async ({ app, expect: flowExpect }) => {
        await app.inputText("hello");
        await flowExpect({ text: "Ready" }).toHaveText("Ready");
      },
    };

    const result = await executeFlow(flow, driver, createConfig(join(tempDir, "happy")));

    expect(result.status).toBe("passed");
    expect(events).toEqual([
      ["launchApp", "com.example.app", undefined],
      ["inputText", "hello"],
    ]);
    expect(result.steps?.map((step) => step.command)).toEqual([
      "launch",
      "inputText",
      'expect.toHaveText("Ready")',
    ]);
  });

  test("executeFlow respects flow-level autoLaunch overrides", async () => {
    const { driver, events } = createDriver(createElement());

    const flow: FlowDefinition = {
      name: "Manual launch",
      config: { autoLaunch: false },
      fn: async () => {},
    };

    const result = await executeFlow(flow, driver, {
      ...createConfig(join(tempDir, "manual")),
      autoLaunch: true,
    });

    expect(result.status).toBe("passed");
    expect(events).toEqual([]);
    expect(result.steps).toEqual([]);
  });

  test("executeFlow merges global and flow launchOptions before auto-launch", async () => {
    const { driver, events } = createDriver(createElement());

    const flow: FlowDefinition = {
      name: "Localized boot",
      config: {
        launchOptions: {
          deepLink: "app://checkout",
          launchArguments: { entry: "promo" },
          deviceState: { locale: "en_US", timeZone: "UTC" },
        },
      },
      fn: async () => {},
    };

    const result = await executeFlow(flow, driver, {
      ...createConfig(join(tempDir, "launch-options")),
      launchOptions: {
        clearState: true,
        launchArguments: { featureFlag: "on" },
        deviceState: { language: "fr", locale: "fr_CA" },
      },
    });

    expect(result.status).toBe("passed");
    expect(events).toEqual([
      [
        "launchApp",
        "com.example.app",
        {
          clearState: true,
          deepLink: "app://checkout",
          launchArguments: { featureFlag: "on", entry: "promo" },
          deviceState: { language: "fr", locale: "en_US", timeZone: "UTC" },
        },
      ],
    ]);
  });

  test("executeFlow prepares flow-scoped driver state before hooks and launch", async () => {
    const events: Array<[string, ...unknown[]]> = [];
    const { driver } = createDriver(createElement(), {
      beginFlow: (flowName: string) => {
        events.push(["beginFlow", flowName]);
        return Effect.void;
      },
      launchApp: (appId, opts) => {
        events.push(["launchApp", appId, opts]);
        return Effect.void;
      },
    });
    const calls: string[] = [];

    const flow: FlowDefinition = {
      name: "Scoped web flow",
      config: {},
      fn: async () => {
        calls.push("flow");
      },
    };

    const result = await executeFlow(flow, driver, {
      ...createConfig(join(tempDir, "begin-flow")),
      hooks: {
        beforeEach: async () => {
          calls.push("beforeEach");
        },
      },
    });

    expect(result.status).toBe("passed");
    expect(events).toEqual([
      ["beginFlow", "Scoped web flow"],
      ["launchApp", "com.example.app", undefined],
    ]);
    expect(calls).toEqual(["beforeEach", "flow"]);
  });

  test("executeFlow captures diagnostics when beginFlow fails before launch", async () => {
    const { driver } = createDriver(createElement({ id: "checkout-screen" }), {
      beginFlow: () => Effect.fail(new DriverError({ message: "session bootstrap failed" })),
      getDriverLogs: () =>
        Effect.succeed([
          "[2026-04-07T00:00:00.000Z] beginFlow Broken setup",
          "[2026-04-07T00:00:00.050Z] beginFlow failed (50ms): session bootstrap failed",
        ]),
    });

    const result = await executeFlow(
      {
        name: "Broken setup",
        config: { autoLaunch: false },
        fn: async () => {},
      },
      driver,
      {
        ...createConfig(join(tempDir, "begin-flow-failure")),
        artifactConfig: {
          ...createConfig(join(tempDir, "begin-flow-failure")).artifactConfig,
          captureOnFailure: true,
        },
      },
    );

    expect(result.status).toBe("failed");
    expect(result.attachments?.map((attachment) => attachment.name)).toEqual([
      "failed-screenshot",
      "failed-hierarchy",
      "failed-driver-logs",
    ]);
    expect(readFileSync(result.attachments?.[2]?.path ?? "", "utf8")).toContain(
      "session bootstrap failed",
    );
  });

  test("executeFlow reports flow timeouts as failures", async () => {
    const { driver } = createDriver(createElement());

    const flow: FlowDefinition = {
      name: "Slow flow",
      config: { autoLaunch: false, timeout: 5 },
      fn: async () => await new Promise<void>(() => {}),
    };

    const result = await executeFlow(flow, driver, createConfig(join(tempDir, "timeout")));

    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain('Flow "Slow flow" timed out after 5ms');
  });

  test("executeFlow wraps non-Error failures into an Error object", async () => {
    const { driver } = createDriver(createElement());

    const flow: FlowDefinition = {
      name: "Throw string",
      config: { autoLaunch: false },
      fn: async () => {
        throw "boom";
      },
    };

    const result = await executeFlow(flow, driver, createConfig(join(tempDir, "string-error")));

    expect(result.status).toBe("failed");
    expect(result.error?.message).toBe("boom");
  });

  test("calls beforeEach and afterEach hooks", async () => {
    const { driver } = createDriver(createElement());
    const calls: string[] = [];

    const flow: FlowDefinition = {
      name: "Hooks order",
      config: { autoLaunch: false },
      fn: async () => {
        calls.push("flow");
      },
    };

    const config: EngineConfig = {
      ...createConfig(join(tempDir, "hooks-order")),
      hooks: {
        beforeEach: async () => {
          calls.push("beforeEach");
        },
        afterEach: async () => {
          calls.push("afterEach");
        },
      },
    };

    const result = await executeFlow(flow, driver, config);

    expect(result.status).toBe("passed");
    expect(calls).toEqual(["beforeEach", "flow", "afterEach"]);
  });

  test("afterEach runs even when flow fails", async () => {
    const { driver } = createDriver(createElement());
    const calls: string[] = [];

    const flow: FlowDefinition = {
      name: "Failing flow",
      config: { autoLaunch: false },
      fn: async () => {
        calls.push("flow");
        throw new Error("flow error");
      },
    };

    const config: EngineConfig = {
      ...createConfig(join(tempDir, "hooks-after-fail")),
      hooks: {
        afterEach: async () => {
          calls.push("afterEach");
        },
      },
    };

    const result = await executeFlow(flow, driver, config);

    expect(result.status).toBe("failed");
    expect(calls).toEqual(["flow", "afterEach"]);
  });

  test("beforeEach failure skips flow and marks as failed", async () => {
    const { driver } = createDriver(createElement());
    const calls: string[] = [];

    const flow: FlowDefinition = {
      name: "Skipped flow",
      config: { autoLaunch: false },
      fn: async () => {
        calls.push("flow");
      },
    };

    const config: EngineConfig = {
      ...createConfig(join(tempDir, "hooks-before-fail")),
      hooks: {
        beforeEach: async () => {
          calls.push("beforeEach");
          throw new Error("setup failed");
        },
        afterEach: async () => {
          calls.push("afterEach");
        },
      },
    };

    const result = await executeFlow(flow, driver, config);

    expect(result.status).toBe("failed");
    expect(result.error?.message).toBe("setup failed");
    expect(calls).toEqual(["beforeEach"]);
  });

  test("contains failure bundle artifacts when a custom platform has traversal segments", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-bundle-path-"));
    try {
      const outputDir = join(root, "nested", "output");
      const platform = uncheckedCast<EngineConfig["platform"]>("../../escape");
      const { driver } = createDriver(createElement());
      const result = await executeFlow(
        {
          name: "bundle",
          config: { autoLaunch: false },
          fn: async () => {
            throw new Error("intentional failure");
          },
        },
        driver,
        {
          ...createConfig(outputDir),
          platform,
          artifactConfig: {
            ...createConfig(outputDir).artifactConfig,
            captureOnFailure: true,
          },
        },
      );

      expect(result.status).toBe("failed");
      const expectedDir = join(outputDir, `bundle-${safeArtifactName("../../escape")}`);
      expect(existsSync(join(expectedDir, "failure-bundle.json"))).toBe(true);
      expect(existsSync(join(root, "nested", "escape", "failure-bundle.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("writes failure bundles beside captured artifacts for matrix-style flow names", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-bundle-matrix-"));
    try {
      const outputDir = join(root, "output");
      const { driver } = createDriver(createElement());
      const result = await executeFlow(
        {
          name: "checkout [webkit]",
          config: { autoLaunch: false },
          fn: async () => {
            throw new Error("intentional failure");
          },
        },
        driver,
        {
          ...createConfig(outputDir),
          artifactConfig: {
            ...createConfig(outputDir).artifactConfig,
            captureOnFailure: true,
          },
        },
      );

      expect(result.status).toBe("failed");
      const screenshot = result.attachments?.find(({ name }) => name === "failed-screenshot");
      if (!screenshot) throw new Error("expected failed-screenshot attachment");
      expect(existsSync(join(dirname(screenshot.path), "failure-bundle.json"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
