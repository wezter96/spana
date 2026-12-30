import { describe, expect, test } from "bun:test";
import {
  always,
  createPropertyEvaluator,
  eventually,
  never,
  next,
  not,
  now,
  until,
} from "./ltl.js";

function evalTrace(
  formulaFactory: (state: {
    val: boolean;
    loading: boolean;
    error: boolean;
  }) => ReturnType<typeof now>,
  trace: readonly { val: boolean; loading: boolean; error: boolean; ms?: number }[],
) {
  const state = { val: false, loading: false, error: false };
  const evaluator = createPropertyEvaluator("prop", formulaFactory(state));
  const steps: { status: string; reason?: string }[] = [];
  for (let i = 0; i < trace.length; i++) {
    const item = trace[i];
    if (!item) continue;
    state.val = item.val;
    state.loading = item.loading;
    state.error = item.error;
    steps.push(evaluator.step(item.ms ?? i * 100));
  }
  return { steps, final: evaluator.finalize() };
}

describe("3-valued finite-trace LTL evaluator", () => {
  test("always() holds when invariant stays true and fails permanently on first violation", () => {
    const pass = evalTrace(
      (s) => always(() => !s.error),
      [
        { val: true, loading: false, error: false },
        { val: false, loading: true, error: false },
      ],
    );
    expect(pass.steps.every((s) => s.status === "pending")).toBe(true);
    expect(pass.final.status).toBe("true");

    const fail = evalTrace(
      (s) => always(() => !s.error),
      [
        { val: true, loading: false, error: false },
        { val: true, loading: false, error: true },
        { val: true, loading: false, error: false },
      ],
    );
    expect(fail.steps[0]?.status).toBe("pending");
    expect(fail.steps[1]?.status).toBe("false");
    expect(fail.steps[2]?.status).toBe("false");
    expect(fail.final.status).toBe("false");
  });

  test("never() is equivalent to always(not(p))", () => {
    const res = evalTrace(
      (s) => never(() => s.error),
      [
        { val: false, loading: false, error: false },
        { val: false, loading: false, error: true },
      ],
    );
    expect(res.steps[0]?.status).toBe("pending");
    expect(res.steps[1]?.status).toBe("false");
    expect(res.final.status).toBe("false");
  });

  test("eventually().within() resolves true on success and false past deadline", () => {
    const ok = evalTrace(
      (s) => eventually(() => s.val).within(500, "milliseconds"),
      [
        { val: false, loading: true, error: false, ms: 0 },
        { val: false, loading: true, error: false, ms: 400 },
        { val: true, loading: false, error: false, ms: 500 },
      ],
    );
    expect(ok.steps[0]?.status).toBe("pending");
    expect(ok.steps[1]?.status).toBe("pending");
    expect(ok.steps[2]?.status).toBe("true");
    expect(ok.final.status).toBe("true");

    const late = evalTrace(
      (s) => eventually(() => s.val).within(500, "milliseconds"),
      [
        { val: false, loading: true, error: false, ms: 0 },
        { val: false, loading: true, error: false, ms: 600 },
        { val: true, loading: false, error: false, ms: 700 },
      ],
    );
    expect(late.steps[0]?.status).toBe("pending");
    expect(late.steps[1]?.status).toBe("false");
    expect(late.steps[1]?.reason).toContain("500 ms");
    expect(late.final.status).toBe("false");
  });

  test("always(loading.implies(eventually(!loading).within(1, 'seconds'))) checks response liveness", () => {
    const ok = evalTrace(
      (s) =>
        always(() =>
          now(() => s.loading).implies(eventually(() => !s.loading).within(1, "seconds")),
        ),
      [
        { val: false, loading: true, error: false, ms: 0 },
        { val: false, loading: true, error: false, ms: 500 },
        { val: true, loading: false, error: false, ms: 800 },
      ],
    );
    expect(ok.final.status).toBe("true");

    const stuck = evalTrace(
      (s) =>
        always(() =>
          now(() => s.loading).implies(eventually(() => !s.loading).within(1, "seconds")),
        ),
      [
        { val: false, loading: true, error: false, ms: 0 },
        { val: false, loading: true, error: false, ms: 500 },
        { val: false, loading: true, error: false, ms: 1200 },
      ],
    );
    expect(stuck.steps[2]?.status).toBe("false");
    expect(stuck.final.status).toBe("false");
  });

  test("next() checks the immediately following state and fails at trace end", () => {
    const ok = evalTrace(
      (s) => next(() => s.val),
      [
        { val: false, loading: false, error: false },
        { val: true, loading: false, error: false },
      ],
    );
    expect(ok.steps[0]?.status).toBe("pending");
    expect(ok.steps[1]?.status).toBe("true");
    expect(ok.final.status).toBe("true");

    const ended = evalTrace(
      (s) => next(() => s.val),
      [{ val: true, loading: false, error: false }],
    );
    expect(ended.steps[0]?.status).toBe("pending");
    expect(ended.final.status).toBe("false");
  });

  test("until() requires left to hold until right becomes true", () => {
    const ok = evalTrace(
      (s) =>
        until(
          () => s.loading,
          () => s.val,
        ),
      [
        { val: false, loading: true, error: false },
        { val: false, loading: true, error: false },
        { val: true, loading: false, error: false },
      ],
    );
    expect(ok.steps[0]?.status).toBe("pending");
    expect(ok.steps[2]?.status).toBe("true");
    expect(ok.final.status).toBe("true");

    const broken = evalTrace(
      (s) =>
        until(
          () => s.loading,
          () => s.val,
        ),
      [
        { val: false, loading: true, error: false },
        { val: false, loading: false, error: false },
        { val: true, loading: false, error: false },
      ],
    );
    expect(broken.steps[1]?.status).toBe("false");
    expect(broken.final.status).toBe("false");
  });

  test("not(), and(), or(), and throwing predicates fail closed with reasons", () => {
    const e = createPropertyEvaluator(
      "throws",
      always(() => {
        throw new Error("boom");
      }),
    );
    const step = e.step(0);
    expect(step.status).toBe("false");
    expect(step.reason).toContain("boom");

    const combo = evalTrace(
      () =>
        not(() => false)
          .and(now(() => true))
          .or(() => false),
      [{ val: false, loading: false, error: false }],
    );
    expect(combo.final.status).toBe("true");
  });
});
