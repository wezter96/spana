import { describe, expect, test } from "bun:test";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { BatchInput } from "./batch.js";
import type { BatchStepOp } from "../channels/dom-channel.js";
import {
  flow,
  FlowSkippedError,
  isFlowSkippedError,
  type FlowConfig,
  type FlowFn,
} from "./flow.js";

const noop: FlowFn = async () => {};

function catchSkip(fn: () => void): FlowSkippedError {
  try {
    fn();
  } catch (error) {
    if (error instanceof FlowSkippedError) return error;
    throw error;
  }
  throw new Error("expected flow.skip to throw");
}

describe("flow definition boundaries", () => {
  test("two-argument form produces an empty config", () => {
    const def = flow("a", noop);
    expect(def.name).toBe("a");
    expect(def.fn).toBe(noop);
    expect(def.config).toEqual({});
  });

  test("three-argument form preserves the exact config object", () => {
    const config = { tags: ["smoke"], timeout: 500 };
    const def = flow("a", config, noop);
    expect(def.config).toBe(config);
  });

  test("config without a function throws the exact error", () => {
    expect(() =>
      uncheckedCast<(name: string, config: object) => unknown>(flow)("a", { tags: [] }),
    ).toThrow('flow("a") requires a flow function');
  });
});

describe("flow modifier boundaries", () => {
  for (const modifier of ["fixme", "only", "fail"] as const) {
    test(`flow.${modifier} two-arg sets the flag true`, () => {
      const def = flow[modifier]("a", noop);
      expect(def.config[modifier]).toBe(true);
    });

    test(`flow.${modifier} preserves an explicit condition object`, () => {
      const condition = { platform: "web" as const, reason: "r" };
      const def = flow[modifier]("a", uncheckedCast<FlowConfig>({ [modifier]: condition }), noop);
      expect(def.config[modifier]).toBe(condition);
    });

    test(`flow.${modifier} preserves explicit false`, () => {
      const def = flow[modifier]("a", uncheckedCast<FlowConfig>({ [modifier]: false }), noop);
      expect(def.config[modifier]).toBe(false);
    });

    test(`flow.${modifier} merges other config keys untouched`, () => {
      const def = flow[modifier]("a", { tags: ["x"], timeout: 1 }, noop);
      expect(def.config.tags).toEqual(["x"]);
      expect(def.config.timeout).toBe(1);
      expect(def.config[modifier]).toBe(true);
    });

    test(`flow.${modifier} without a function throws with the modifier name`, () => {
      expect(() => flow[modifier]("a", uncheckedCast<FlowFn>({}))).toThrow(
        `flow.${modifier}("a") requires a flow function`,
      );
    });
  }

  test("flow.skip two-arg static form sets skip true", () => {
    expect(flow.skip("a", noop).config.skip).toBe(true);
  });

  test("flow.skip static form preserves explicit skip condition", () => {
    const condition = { env: "CI" };
    const def = flow.skip("a", { skip: condition }, noop);
    expect(def.config.skip).toBe(condition);
  });

  test("flow.skip static config-only form throws", () => {
    expect(() => flow.skip("a", uncheckedCast<FlowFn>({ tags: [] }))).toThrow(
      'flow.skip("a") requires a flow function',
    );
  });
});

describe("runtime skip boundaries", () => {
  test("bare skip throws with the bare message", () => {
    const error = catchSkip(() => flow.skip());
    expect(error.message).toBe("Flow skipped");
    expect("reason" in error).toBe(false);
  });

  test("string reason produces the reasoned message", () => {
    const error = catchSkip(() => flow.skip("not on linux"));
    expect(error.message).toBe("Flow skipped: not on linux");
    expect(error.reason).toBe("not on linux");
  });

  test("truthy condition skips and falsy condition returns", () => {
    const error = catchSkip(() => flow.skip(true, "cond reason"));
    expect(error.message).toBe("Flow skipped: cond reason");
    expect(flow.skip(false, "cond reason")).toBeUndefined();
  });

  test("isFlowSkippedError recognizes instances and tagged shapes", () => {
    expect(isFlowSkippedError(new FlowSkippedError("x"))).toBe(true);
    expect(isFlowSkippedError(JSON.parse('{"_tag":"FlowSkippedError"}'))).toBe(true);
    expect(isFlowSkippedError(new Error("Flow skipped"))).toBe(false);
    expect(isFlowSkippedError(undefined)).toBe(false);
  });
});

describe("flow batch boundaries", () => {
  const ops: BatchInput = [uncheckedCast<BatchStepOp>({ op: "tap", selector: { testID: "x" } })];

  test("array input compiles into the plan", () => {
    const def = flow.batch("a", ops);
    expect(def.compiledPlan?.ops).toHaveLength(1);
    expect(def.config).toEqual({});
  });

  test("missing batch input throws the exact error", () => {
    expect(() => flow.batch("a", uncheckedCast<BatchInput>({ tags: [] }))).toThrow(
      'flow.batch("a") requires batch steps',
    );
  });

  test("url and waitTimeout land in the compiled plan", () => {
    const def = flow.batch("a", { url: "/home", defaults: { waitTimeout: 75 } }, ops);
    expect(def.compiledPlan?.url).toBe("/home");
    expect(def.compiledPlan?.timeoutMs).toBe(75);
  });

  test("plan omits url and timeoutMs keys when unconfigured", () => {
    const plan = flow.batch("a", ops).compiledPlan;
    expect(plan && "url" in plan).toBe(false);
    expect(plan && "timeoutMs" in plan).toBe(false);
  });

  test("the body launches first only when autoLaunch is false", async () => {
    const calls: string[] = [];
    const app = {
      launch: async () => {
        calls.push("launch");
      },
      batch: async () => {
        calls.push("batch");
      },
    };
    const ctx = uncheckedCast<Parameters<FlowFn>[0]>({ app });
    await flow.batch("a", { autoLaunch: false }, ops).fn(ctx);
    expect(calls).toEqual(["launch", "batch"]);
    calls.length = 0;
    await flow.batch("a", ops).fn(ctx);
    expect(calls).toEqual(["batch"]);
  });

  test("the body passes the timeout only when configured", async () => {
    const seen: unknown[] = [];
    const app = uncheckedCast<Parameters<FlowFn>[0]["app"]>({
      batch: async (_ops: unknown, opts: unknown) => {
        seen.push(opts);
      },
    });
    const ctx = uncheckedCast<Parameters<FlowFn>[0]>({ app });
    await flow.batch("a", { defaults: { waitTimeout: 30 } }, ops).fn(ctx);
    await flow.batch("a", ops).fn(ctx);
    expect(seen).toEqual([{ timeout: 30 }, undefined]);
  });
});
