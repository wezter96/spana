import * as z from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { publicProcedure } from "../procedures.js";
import { RecordingSessionStore, type RecordingSession } from "../recording-session.js";
import type { Direction } from "../../smart/coordinator.js";
import type { ProvConfig } from "../../schemas/config.js";
import { generateFlowCode } from "../../core/flow-generator.js";
import { getOrCreateSession } from "./inspector.js";

const store = new RecordingSessionStore();

const selectorSchema = z.union([
  z.string(),
  z.object({ testID: z.string() }),
  z.object({ text: z.string() }),
  z.object({ accessibilityLabel: z.string() }),
  z.object({ point: z.object({ x: z.number(), y: z.number() }) }),
]);

const platformEnum = z.enum(["web", "android", "ios"]);

const actionTypeEnum = z.enum([
  "tap",
  "doubleTap",
  "longPress",
  "inputText",
  "scroll",
  "swipe",
  "pressKey",
  "back",
  "expect.toBeVisible",
  "expect.toHaveText",
]);

const directionSchema = z.enum(["up", "down", "left", "right"]);

function assertSafeFlowFileName(flowName: string): void {
  if (flowName.includes("/") || flowName.includes("\\")) {
    throw new Error("flowName must not contain path separators.");
  }
}

const executeParamsSchema = z.object({
  text: z.string().optional(),
  key: z.string().optional(),
  direction: directionSchema.optional(),
  x: z.number().optional(),
  y: z.number().optional(),
});

type RecordedActionType = z.infer<typeof actionTypeEnum>;
type RecordedSelector = z.infer<typeof selectorSchema>;
type ExecuteParams = z.infer<typeof executeParamsSchema>;
type InspectorAgentSession = Awaited<ReturnType<typeof getOrCreateSession>>;

interface ActionExecutionInput {
  agentSession: InspectorAgentSession;
  selector: RecordedSelector | undefined;
  params: ExecuteParams;
}

function pointFromParams(params: Record<string, unknown>): { x: number; y: number } | undefined {
  const x = params["x"];
  const y = params["y"];
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
    return { x, y };
  }
  return undefined;
}

type ActionExecutor = (ctx: ActionExecutionInput) => Promise<void>;

const noopAction: ActionExecutor = async () => undefined;

const ACTION_EXECUTORS: Record<RecordedActionType, ActionExecutor> = {
  tap: async ({ agentSession, selector, params }) => {
    if (selector) {
      await agentSession.tap(selector);
      return;
    }
    const point = pointFromParams(params);
    if (point) await agentSession.tapXY(point.x, point.y);
  },
  doubleTap: async ({ agentSession, selector, params }) => {
    if (selector) {
      await agentSession.doubleTap(selector);
      return;
    }
    const point = pointFromParams(params);
    if (point) {
      await agentSession.tapXY(point.x, point.y);
      await agentSession.tapXY(point.x, point.y);
    }
  },
  longPress: async ({ agentSession, selector, params }) => {
    if (selector) {
      await agentSession.longPress(selector);
      return;
    }
    const point = pointFromParams(params);
    if (point) await agentSession.longPressXY(point.x, point.y);
  },
  inputText: async ({ agentSession, params }) => {
    await agentSession.inputText(params.text ?? "");
  },
  scroll: async ({ agentSession, params }) => {
    const dir: Direction = params.direction ?? "down";
    await agentSession.scroll(dir);
  },
  swipe: async ({ agentSession, params }) => {
    const dir: Direction = params.direction ?? "left";
    await agentSession.swipe(dir);
  },
  pressKey: async ({ agentSession, params }) => {
    await agentSession.pressKey(params.key ?? "");
  },
  back: async ({ agentSession }) => {
    await agentSession.back();
  },
  "expect.toBeVisible": noopAction,
  "expect.toHaveText": noopAction,
};

export interface RecordedActionExecutionInput {
  readonly platform: z.infer<typeof platformEnum>;
  readonly deviceId?: string | undefined;
  readonly actionType: RecordedActionType;
  readonly selector?: RecordedSelector | undefined;
  readonly params?: Record<string, unknown> | undefined;
}

type ConnectSession = typeof getOrCreateSession;

export async function executeRecordedAction(
  input: RecordedActionExecutionInput,
  config: ProvConfig,
  connectSession: ConnectSession = getOrCreateSession,
): Promise<{ selectorAlternatives: Awaited<ReturnType<InspectorAgentSession["selectors"]>> }> {
  const parsedParams = executeParamsSchema.safeParse(input.params ?? {});
  if (!parsedParams.success) {
    throw new Error(`Invalid executeAction params: ${parsedParams.error.issues[0]?.message}`);
  }
  const params: ExecuteParams = parsedParams.data;
  const agentSession = await connectSession(input.platform, config, input.deviceId);

  await ACTION_EXECUTORS[input.actionType]({
    agentSession,
    selector: input.selector,
    params,
  });

  const selectorAlternatives = await agentSession.selectors();
  return { selectorAlternatives };
}

export const recordingRouter = {
  start: publicProcedure
    .input(
      z.object({
        platform: platformEnum,
        deviceId: z.string().optional(),
      }),
    )
    .handler(async ({ input }) => {
      const session = store.start(input.platform);
      return { sessionId: session.id };
    }),

  stop: publicProcedure.input(z.object({ sessionId: z.string() })).handler(async ({ input }) => {
    store.stop(input.sessionId);
  }),

  addAction: publicProcedure
    .input(
      z.object({
        sessionId: z.string(),
        action: z.object({
          type: actionTypeEnum,
          selector: selectorSchema.exactOptional(),
          selectorAlternatives: z.array(selectorSchema).default([]),
          params: z.record(z.string(), z.unknown()).default({}),
          timestamp: z.number(),
          screenshotPath: z.string().exactOptional(),
        }),
      }),
    )
    .handler(async ({ input }) => {
      if (input.action.type.startsWith("expect.") && input.action.selector === undefined) {
        throw new Error("expectation actions require an element selector");
      }
      const action = store.addAction(input.sessionId, input.action);
      if (!action) throw new Error(`Session not found: ${input.sessionId}`);
      return { actionId: action.id };
    }),

  deleteAction: publicProcedure
    .input(z.object({ sessionId: z.string(), actionId: z.string() }))
    .handler(async ({ input }) => {
      store.deleteAction(input.sessionId, input.actionId);
    }),

  reorderActions: publicProcedure
    .input(z.object({ sessionId: z.string(), actionIds: z.array(z.string()) }))
    .handler(async ({ input }) => {
      if (!store.get(input.sessionId)) throw new Error(`Session not found: ${input.sessionId}`);
      if (!store.reorderActions(input.sessionId, input.actionIds)) {
        throw new Error("actionIds must contain every recorded action exactly once");
      }
    }),

  updateSelector: publicProcedure
    .input(
      z.object({
        sessionId: z.string(),
        actionId: z.string(),
        selector: selectorSchema,
      }),
    )
    .handler(async ({ input }) => {
      if (!store.updateSelector(input.sessionId, input.actionId, input.selector)) {
        throw new Error(`Session or action not found: ${input.sessionId}/${input.actionId}`);
      }
    }),

  getSession: publicProcedure
    .input(z.object({ sessionId: z.string() }))
    .handler(async ({ input }): Promise<RecordingSession> => {
      const session = store.get(input.sessionId);
      if (!session) throw new Error(`Session not found: ${input.sessionId}`);
      return session;
    }),

  generateCode: publicProcedure
    .input(z.object({ sessionId: z.string(), flowName: z.string() }))
    .handler(async ({ input }) => {
      const session = store.get(input.sessionId);
      if (!session) throw new Error(`Session not found: ${input.sessionId}`);
      const code = generateFlowCode(input.flowName, session.actions);
      return { code };
    }),

  save: publicProcedure
    .input(
      z.object({
        sessionId: z.string(),
        flowName: z.string(),
        flowDir: z.string().optional(),
      }),
    )
    .handler(async ({ input, context }) => {
      const session = store.get(input.sessionId);
      if (!session) throw new Error(`Session not found: ${input.sessionId}`);
      assertSafeFlowFileName(input.flowName);
      const code = generateFlowCode(input.flowName, session.actions);
      const dir = input.flowDir ?? context.config.flowDir ?? "flows";
      const fileName = `${input.flowName}.ts`;
      const filePath = path.resolve(dir, fileName);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(filePath, code, "utf8");
      return { filePath, code };
    }),

  executeAction: publicProcedure
    .input(
      z.object({
        sessionId: z.string(),
        platform: platformEnum,
        deviceId: z.string().optional(),
        actionType: actionTypeEnum,
        selector: selectorSchema.optional(),
        params: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .handler(async ({ input, context }) => {
      if (!store.get(input.sessionId)) throw new Error(`Session not found: ${input.sessionId}`);
      return executeRecordedAction(input, context.config);
    }),
};
