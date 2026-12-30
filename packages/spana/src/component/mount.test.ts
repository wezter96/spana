import { describe, expect, it } from "bun:test";
import {
  getNativeFlowRuntime,
  registerNativeFlowRuntime,
  type NativeFlowRuntime,
} from "../api/native-runtime.js";
import type { FlowContext } from "../api/flow.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { componentFlow, type ComponentFlowContext } from "./mount.js";

describe("componentFlow", () => {
  it("adds mount to the runner-owned flow context instead of copying it", async () => {
    let seen: ComponentFlowContext | undefined;
    const definition = componentFlow("component context", async (ctx) => {
      seen = ctx;
    });
    const ctx = uncheckedCast<FlowContext>({ platform: "web" });
    const runtime = uncheckedCast<NativeFlowRuntime>({ platform: "web" });
    registerNativeFlowRuntime(ctx, runtime);

    await definition.fn(ctx);

    if (!seen) throw new Error("expected component flow body to run");
    expect(seen === ctx).toBe(true);
    expect(getNativeFlowRuntime(seen)).toBe(runtime);
    expect(typeof seen.mount).toBe("function");
  });
});
