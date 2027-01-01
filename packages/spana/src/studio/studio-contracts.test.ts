import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateFlowCode } from "../core/flow-generator.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { ProvConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { studioRouter } from "./api.js";
import type { StudioContext } from "./context.js";
import { devicesRouter } from "./routers/devices.js";
import {
  executeRecordedAction,
  recordingRouter,
  type RecordedActionExecutionInput,
} from "./routers/recording.js";

type RpcHandler<Input, Output> = (args: {
  input: Input;
  context: StudioContext;
}) => Promise<Output>;

function procedureHandler<Input, Output>(procedure: unknown): RpcHandler<Input, Output> {
  const internals = uncheckedCast<Record<string, { handler: unknown }>>(procedure);
  const handler = internals["~orpc"]?.handler;
  if (!handler) throw new Error("Procedure internals are unavailable");
  return uncheckedCast<RpcHandler<Input, Output>>(handler);
}

function studioContext(config: Partial<ProvConfig> = {}): StudioContext {
  return uncheckedCast<StudioContext>({ config });
}

describe("studio router wiring and device contracts", () => {
  test("exposes the exact public router groups", () => {
    expect(Object.keys(studioRouter)).toEqual(["devices", "inspector", "recording", "tests"]);
    expect(studioRouter.devices).toBe(devicesRouter);
    expect(studioRouter.recording).toBe(recordingRouter);
  });

  test("lists exact static web devices without probing mobile platforms", async () => {
    const list = procedureHandler<{ platforms: Array<"web" | "android" | "ios"> }, unknown>(
      devicesRouter.list,
    );
    expect(await list({ input: { platforms: ["web"] }, context: studioContext() })).toEqual([
      {
        platform: "web",
        id: "playwright-chromium",
        name: "Chromium (Playwright)",
        type: "browser",
        state: "available",
      },
    ]);
  });
});

describe("recorded flow generation", () => {
  test("escapes flow names, selectors, and parameters as JavaScript strings", () => {
    const text = 'quote " newline\nbackslash\\';
    const code = generateFlowCode('bad";\ninjected()', [
      {
        id: "a1",
        type: "tap",
        selector: { text },
        selectorAlternatives: [],
        params: {},
        timestamp: 1,
      },
      {
        id: "a2",
        type: "inputText",
        selector: { testID: text },
        selectorAlternatives: [],
        params: { text },
        timestamp: 2,
      },
      {
        id: "a3",
        type: "expect.toHaveText",
        selector: { accessibilityLabel: text },
        selectorAlternatives: [],
        params: { expected: text },
        timestamp: 3,
      },
    ]);

    expect(code).toContain(`export default flow(${JSON.stringify('bad";\ninjected()')},`);
    expect(code).toContain(`await app.tap({ text: ${JSON.stringify(text)} });`);
    expect(code).toContain(
      `await app.inputText(${JSON.stringify(text)}, { testID: ${JSON.stringify(text)} });`,
    );
    expect(code).toContain(
      `await expect({ accessibilityLabel: ${JSON.stringify(text)} }).toHaveText(${JSON.stringify(text)});`,
    );
    expect(code).not.toContain("injected()\n");
  });

  test("preserves exact generated output for ordinary recordings", () => {
    expect(
      generateFlowCode("Recorded flow", [
        {
          id: "a1",
          type: "tap",
          selector: { testID: "submit" },
          selectorAlternatives: [],
          params: {},
          timestamp: 1,
        },
      ]),
    ).toBe(
      'import { flow } from "spana-test";\n\nexport default flow("Recorded flow", async ({ app, expect }) => {\n  await app.tap({ testID: "submit" });\n});',
    );
  });
});

const ALTERNATIVE_SELECTOR = {
  suggestedSelector: { testID: "alternative" },
  bounds: { x: 1, y: 2, width: 3, height: 4 },
};

function fakeRecordingAgent() {
  const events: string[] = [];
  const agent = uncheckedCast<Record<string, unknown>>({
    tap: async (selector: unknown) => void events.push(`tap:${JSON.stringify(selector)}`),
    doubleTap: async (selector: unknown) =>
      void events.push(`doubleTap:${JSON.stringify(selector)}`),
    longPress: async (selector: unknown) =>
      void events.push(`longPress:${JSON.stringify(selector)}`),
    inputText: async (text: string) => void events.push(`inputText:${text}`),
    tapXY: async (x: number, y: number) => void events.push(`tapXY:${x},${y}`),
    doubleTapXY: async (x: number, y: number) => void events.push(`doubleTapXY:${x},${y}`),
    longPressXY: async (x: number, y: number) => void events.push(`longPressXY:${x},${y}`),
    flowApp: async () => ({
      doubleTapXY: async (x: number, y: number) => void events.push(`doubleTapXY:${x},${y}`),
    }),
    scroll: async (direction: string) => void events.push(`scroll:${direction}`),
    swipe: async (direction: string) => void events.push(`swipe:${direction}`),
    pressKey: async (key: string) => void events.push(`pressKey:${key}`),
    back: async () => void events.push("back"),
    selectors: async () => [ALTERNATIVE_SELECTOR],
  });
  const connectCalls: string[] = [];
  const connect = async (platform: string, _config: unknown, deviceId?: string) => {
    connectCalls.push(`${platform}:${deviceId ?? ""}`);
    return agent;
  };
  return { events, connectCalls, connect: uncheckedCast<never>(connect) };
}

function executeFake(
  fake: ReturnType<typeof fakeRecordingAgent>,
  input: RecordedActionExecutionInput,
) {
  return executeRecordedAction(input, uncheckedCast<never>({}), fake.connect);
}

describe("recording execution contracts", () => {
  test("uses exact default action parameters and returns selector alternatives", async () => {
    const fake = fakeRecordingAgent();
    const result = await executeFake(fake, {
      platform: "web",
      deviceId: "device-1",
      actionType: "inputText",
      params: {},
    });
    expect(result).toEqual({ selectorAlternatives: [ALTERNATIVE_SELECTOR] });
    expect(fake.connectCalls).toEqual(["web:device-1"]);
    expect(fake.events).toEqual(["inputText:"]);
  });

  test("uses point params as the tap selector when no element selector exists", async () => {
    const fake = fakeRecordingAgent();
    await executeFake(fake, { platform: "web", actionType: "tap", params: { x: 25, y: 40 } });
    expect(fake.events).toEqual(["tapXY:25,40"]);
  });

  test("uses a single real double-tap gesture for coordinate doubleTap", async () => {
    const fake = fakeRecordingAgent();
    await executeFake(fake, {
      platform: "web",
      actionType: "doubleTap",
      params: { x: 25, y: 40 },
    });
    expect(fake.events).toEqual(["doubleTapXY:25,40"]);
  });

  test("prefers an explicit selector over point params", async () => {
    const fake = fakeRecordingAgent();
    await executeFake(fake, {
      platform: "web",
      actionType: "doubleTap",
      selector: { testID: "submit" },
      params: { x: 25, y: 40 },
    });
    expect(fake.events).toEqual(['doubleTap:{"testID":"submit"}']);
  });

  test("uses documented scroll, swipe, key, and back defaults", async () => {
    const fake = fakeRecordingAgent();
    for (const actionType of ["scroll", "swipe", "pressKey", "back"] as const) {
      await executeFake(fake, { platform: "web", actionType, params: {} });
    }
    expect(fake.events).toEqual(["scroll:down", "swipe:left", "pressKey:", "back"]);
  });

  test("does not invoke pointer actions without a usable selector", async () => {
    const fake = fakeRecordingAgent();
    await executeFake(fake, { platform: "web", actionType: "longPress", params: {} });
    expect(fake.events).toEqual([]);
  });
});

describe("recording action contracts", () => {
  test("rejects executeAction for a missing recording session before connecting", async () => {
    const context = studioContext();
    const execute = procedureHandler<
      { sessionId: string; platform: "web"; actionType: "back" },
      unknown
    >(recordingRouter.executeAction);

    const message = await rejectionOf(
      execute({
        input: { sessionId: "missing", platform: "web", actionType: "back" },
        context,
      }),
    );
    expect(message).toBe("Session not found: missing");
  });

  test("rejects malformed executeAction params instead of silently replacing them", async () => {
    const context = studioContext();
    const execute = procedureHandler<
      {
        sessionId: string;
        platform: "web";
        actionType: "inputText";
        params: { text: number };
      },
      unknown
    >(recordingRouter.executeAction);

    const start = procedureHandler<{ platform: "web" }, { sessionId: string }>(
      recordingRouter.start,
    );
    const { sessionId } = await start({ input: { platform: "web" }, context });
    const message = await rejectionOf(
      execute({
        input: {
          sessionId,
          platform: "web",
          actionType: "inputText",
          params: { text: 1 },
        },
        context,
      }),
    );
    expect(message).toContain("Invalid executeAction params");
  });

  test("rejects selector updates for missing sessions and actions", async () => {
    const context = studioContext();
    const start = procedureHandler<{ platform: "web" }, { sessionId: string }>(
      recordingRouter.start,
    );
    const update = procedureHandler<
      { sessionId: string; actionId: string; selector: { testID: string } },
      unknown
    >(recordingRouter.updateSelector);
    const { sessionId } = await start({ input: { platform: "web" }, context });

    expect(
      await rejectionOf(
        update({
          input: { sessionId: "missing", actionId: "action", selector: { testID: "x" } },
          context,
        }),
      ),
    ).toBe("Session or action not found: missing/action");
    expect(
      await rejectionOf(
        update({
          input: { sessionId, actionId: "missing-action", selector: { testID: "x" } },
          context,
        }),
      ),
    ).toBe(`Session or action not found: ${sessionId}/missing-action`);
  });

  test("reports missing recording sessions for read, generate, and save operations", async () => {
    const context = studioContext();
    const getSession = procedureHandler<{ sessionId: string }, unknown>(recordingRouter.getSession);
    const generate = procedureHandler<{ sessionId: string; flowName: string }, unknown>(
      recordingRouter.generateCode,
    );
    const save = procedureHandler<{ sessionId: string; flowName: string }, unknown>(
      recordingRouter.save,
    );

    for (const run of [
      () => getSession({ input: { sessionId: "missing" }, context }),
      () => generate({ input: { sessionId: "missing", flowName: "Flow" }, context }),
      () => save({ input: { sessionId: "missing", flowName: "Flow" }, context }),
    ]) {
      expect(await rejectionOf(run())).toBe("Session not found: missing");
    }
  });

  test("uses finite point params as the recorded selector when no element selector exists", async () => {
    const context = studioContext();
    const start = procedureHandler<{ platform: "web" }, { sessionId: string }>(
      recordingRouter.start,
    );
    const addAction = procedureHandler<
      {
        sessionId: string;
        action: {
          type: "tap" | "expect.toBeVisible";
          selectorAlternatives: [];
          params: { x: number; y: number };
          timestamp: number;
        };
      },
      { actionId: string }
    >(recordingRouter.addAction);
    const getSession = procedureHandler<
      { sessionId: string },
      { actions: Array<{ selector?: unknown }> }
    >(recordingRouter.getSession);
    const generate = procedureHandler<{ sessionId: string; flowName: string }, { code: string }>(
      recordingRouter.generateCode,
    );

    const { sessionId } = await start({ input: { platform: "web" }, context });
    await addAction({
      input: {
        sessionId,
        action: {
          type: "tap",
          selectorAlternatives: [],
          params: { x: 25, y: 40 },
          timestamp: 1,
        },
      },
      context,
    });

    const session = await getSession({ input: { sessionId }, context });
    expect(session.actions[0]?.selector).toBeUndefined();
    const generated = await generate({ input: { sessionId, flowName: "Point tap" }, context });
    expect(generated.code).toContain("await app.tapXY(25, 40);");

    const message = await rejectionOf(
      addAction({
        input: {
          sessionId,
          action: {
            type: "expect.toBeVisible",
            selectorAlternatives: [],
            params: { x: 25, y: 40 },
            timestamp: 2,
          },
        },
        context,
      }),
    );
    expect(message).toBe("expectation actions require an element selector");
  });
});

describe("recording save contracts", () => {
  test("saves inside the selected flow directory and rejects path-separator traversal", async () => {
    const root = mkdtempSync(join(tmpdir(), "studio-save-test-"));
    try {
      const context = studioContext();
      const start = procedureHandler<{ platform: "web" }, { sessionId: string }>(
        recordingRouter.start,
      );
      const save = procedureHandler<
        { sessionId: string; flowName: string; flowDir?: string },
        { filePath: string; code: string }
      >(recordingRouter.save);
      const { sessionId } = await start({ input: { platform: "web" }, context });
      const flowDir = join(root, "flows");

      const saved = await save({
        input: { sessionId, flowName: "Recorded flow", flowDir },
        context,
      });
      expect(saved.filePath).toBe(join(flowDir, "Recorded flow.ts"));
      expect(existsSync(saved.filePath)).toBe(true);
      expect(saved.code).toContain('export default flow("Recorded flow",');

      expect(
        await rejectionOf(save({ input: { sessionId, flowName: "../escaped", flowDir }, context })),
      ).toBe("flowName must not contain path separators.");
      expect(existsSync(join(root, "escaped.ts"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
