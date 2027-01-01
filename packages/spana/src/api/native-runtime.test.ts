import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import {
  getNativeFlowRuntime,
  isInterruptibleFlow,
  markInterruptibleFlow,
  registerNativeFlowRuntime,
  type NativeFlowRuntime,
} from "./native-runtime.js";

function makeRuntime(): NativeFlowRuntime {
  return {
    driver: uncheckedCast<RawDriverService>({ kind: "fake" }),
    appId: "com.example.app",
    platform: "android",
    coordinatorConfig: uncheckedCast<NativeFlowRuntime["coordinatorConfig"]>({}),
  };
}

describe("native flow runtime registry", () => {
  test("returns undefined for contexts that were never registered", () => {
    expect(getNativeFlowRuntime({})).toBeUndefined();
  });

  test("returns the exact runtime registered for a context", () => {
    const ctx = {};
    const runtime = makeRuntime();
    registerNativeFlowRuntime(ctx, runtime);
    expect(getNativeFlowRuntime(ctx)).toBe(runtime);
  });

  test("distinguishes structurally identical but distinct contexts", () => {
    const first = { shared: true };
    const second = { shared: true };
    const runtime = makeRuntime();
    registerNativeFlowRuntime(first, runtime);
    expect(getNativeFlowRuntime(first)).toBe(runtime);
    expect(getNativeFlowRuntime(second)).toBeUndefined();
  });

  test("re-registration replaces the earlier runtime", () => {
    const ctx = {};
    const first = makeRuntime();
    const second = { ...makeRuntime(), appId: "com.example.other" };
    registerNativeFlowRuntime(ctx, first);
    registerNativeFlowRuntime(ctx, second);
    expect(getNativeFlowRuntime(ctx)).toBe(second);
    expect(getNativeFlowRuntime(ctx)?.appId).toBe("com.example.other");
  });

  test("optional fields survive registration untouched", () => {
    const ctx = {};
    const recorder = uncheckedCast<NonNullable<NativeFlowRuntime["recorder"]>>({ rec: true });
    const active: Array<unknown> = [];
    const runtime: NativeFlowRuntime = {
      ...makeRuntime(),
      recorder,
      flowBaseUrl: "https://example.test",
      onActiveDriver: (driver) => active.push(driver),
    };
    registerNativeFlowRuntime(ctx, runtime);
    const stored = getNativeFlowRuntime(ctx);
    expect(stored?.recorder).toBe(recorder);
    expect(stored?.flowBaseUrl).toBe("https://example.test");
    stored?.onActiveDriver?.(stored.driver);
    expect(active).toHaveLength(1);
  });
});

describe("interruptible flow registry", () => {
  test("unmarked functions are not interruptible", () => {
    expect(isInterruptibleFlow(() => undefined)).toBe(false);
  });

  test("marked functions are interruptible by identity", () => {
    const fn = () => undefined;
    markInterruptibleFlow(fn);
    expect(isInterruptibleFlow(fn)).toBe(true);
  });

  test("marking one function does not affect another", () => {
    const marked = () => "a";
    const other = () => "a";
    markInterruptibleFlow(marked);
    expect(isInterruptibleFlow(marked)).toBe(true);
    expect(isInterruptibleFlow(other)).toBe(false);
  });
});
