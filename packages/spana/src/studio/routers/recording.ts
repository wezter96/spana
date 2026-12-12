import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { publicProcedure } from "../procedures.js";
import { RecordingSessionStore, type RecordingSession } from "../recording-session.js";
import type { Direction } from "../../smart/coordinator.js";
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

function parseDirection(value: unknown, fallback: Direction): Direction {
  return value === "up" || value === "down" || value === "left" || value === "right"
    ? value
    : fallback;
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
          selector: selectorSchema.optional(),
          selectorAlternatives: z.array(selectorSchema).default([]),
          params: z.record(z.string(), z.unknown()).default({}),
          timestamp: z.number(),
          screenshotPath: z.string().optional(),
        }),
      }),
    )
    .handler(async ({ input }) => {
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
      store.reorderActions(input.sessionId, input.actionIds);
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
      store.updateSelector(input.sessionId, input.actionId, input.selector);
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
      const agentSession = await getOrCreateSession(input.platform, context.config, input.deviceId);

      const sel = input.selector;
      const params = input.params ?? {};

      switch (input.actionType) {
        case "tap":
          if (sel) await agentSession.tap(sel);
          break;
        case "doubleTap":
          if (sel) await agentSession.doubleTap(sel);
          break;
        case "longPress":
          if (sel) await agentSession.longPress(sel);
          break;
        case "inputText":
          await agentSession.inputText(typeof params.text === "string" ? params.text : "");
          break;
        case "scroll":
          await agentSession.scroll(parseDirection(params.direction, "down"));
          break;
        case "swipe":
          await agentSession.swipe(parseDirection(params.direction, "left"));
          break;
        case "pressKey":
          await agentSession.pressKey(typeof params.key === "string" ? params.key : "");
          break;
        case "back":
          await agentSession.back();
          break;
        default:
          break;
      }

      const selectorAlternatives = await agentSession.selectors();
      return { selectorAlternatives };
    }),
};
