import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../../core/unchecked-generic.js";
import { PLATFORMS } from "../../schemas/selector.js";
import type { StudioContext } from "../context.js";
import { devicesRouter } from "./devices.js";

type InputSchema = {
  safeParse(input: unknown): { success: boolean };
};

type RpcHandler<Input, Output> = (args: {
  input: Input | undefined;
  context: StudioContext;
}) => Promise<Output>;

function inputSchema(): InputSchema {
  const internals = uncheckedCast<Record<string, { inputSchema?: InputSchema }>>(
    devicesRouter.list,
  );
  const schema = internals["~orpc"]?.inputSchema;
  if (!schema) throw new Error("Input schema is unavailable");
  return schema;
}

function listHandler(): RpcHandler<{ platforms?: string[] }, unknown[]> {
  const internals = uncheckedCast<Record<string, { handler?: unknown }>>(devicesRouter.list);
  const handler = internals["~orpc"]?.handler;
  if (!handler) throw new Error("Procedure handler is unavailable");
  return uncheckedCast<RpcHandler<{ platforms?: string[] }, unknown[]>>(handler);
}

describe("devicesRouter.list", () => {
  test("accepts every supported platform and rejects unknown platforms", () => {
    const schema = inputSchema();

    for (const platform of PLATFORMS) {
      expect(schema.safeParse({ platforms: [platform] }).success).toBe(true);
    }
    expect(schema.safeParse({ platforms: ["plan9"] }).success).toBe(false);
  });

  test("defaults discovery to every supported platform", async () => {
    const devices = await listHandler()({
      input: {},
      context: uncheckedCast<StudioContext>({ config: {} }),
    });
    const ids = new Set(devices.map((device) => uncheckedCast<{ id: string }>(device).id));

    expect(ids.has("playwright-chromium")).toBe(true);
    expect(ids.has("electron-local")).toBe(true);
    expect(ids.has("electrobun-local")).toBe(true);
    expect(ids.has("wasm-local")).toBe(true);

    const withoutInput = await listHandler()({
      input: undefined,
      context: uncheckedCast<StudioContext>({ config: {} }),
    });
    expect(
      withoutInput.some((device) => uncheckedCast<{ id: string }>(device).id === "wasm-local"),
    ).toBe(true);
  });
});
