import { describe, expect, test } from "bun:test";
import {
  always,
  createPropertyEvaluator,
  isFormula,
  PureFormula,
  ThunkFormula,
  Formula,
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

  test("formula constructors stringify combinators and validate time bounds", () => {
    const p = new PureFormula("p", true);
    const q = new PureFormula("q", false);
    expect(new PureFormula("pure", false).toString()).toBe("pure");
    expect(not(p).toString()).toBe(`!(${p.toString()})`);
    expect(p.and(q).toString()).toBe(`(${p.toString()}) && (${q.toString()})`);
    expect(p.or(q).toString()).toBe(`(${p.toString()}) || (${q.toString()})`);
    expect(p.implies(q).toString()).toBe(`(${p.toString()}).implies(${q.toString()})`);
    expect(next(p).toString()).toBe(`next(${p.toString()})`);
    expect(until(p, q).toString()).toBe(`until(${p.toString()}, ${q.toString()})`);
    expect(always(p).toString()).toBe(`always(${p.toString()})`);
    expect(eventually(p).toString()).toBe(`eventually(${p.toString()})`);
    expect(always(p).within(2, "seconds").toString()).toBe(
      `always(${p.toString()}).within(2000, "milliseconds")`,
    );
    expect(eventually(p).within(25, "milliseconds").toString()).toBe(
      `eventually(${p.toString()}).within(25, "milliseconds")`,
    );
    expect(always(p).within(0, "milliseconds").boundMs).toBe(0);
    expect(() => always(p).within(1, "milliseconds").within(1, "milliseconds")).toThrow(
      "time bound is already set for always()",
    );
    expect(() => eventually(p).within(1, "milliseconds").within(1, "milliseconds")).toThrow(
      "time bound is already set for eventually()",
    );
    for (const invalid of [-1, Number.NaN, Infinity, -Infinity]) {
      expect(() => always(p).within(invalid, "milliseconds")).toThrow(
        `Expected a non-negative finite duration, received ${invalid}`,
      );
      expect(() => eventually(p).within(invalid, "seconds")).toThrow(
        `Expected a non-negative finite duration, received ${invalid}`,
      );
    }
    expect(isFormula(always(p))).toBe(true);
    expect(isFormula({})).toBe(false);
  });

  test("boolean combinators resolve immediate truth tables and keep useful reasons", () => {
    for (const [left, right, expected] of [
      [false, false, false],
      [false, true, false],
      [true, false, false],
      [true, true, true],
    ] as const) {
      const res = evalTrace(
        () => now(() => left).and(() => right),
        [{ val: false, loading: false, error: false }],
      );
      expect(res.steps[0]?.status).toBe(expected ? "true" : "false");
      expect(res.final.status).toBe(expected ? "true" : "false");
    }

    for (const [left, right, expected] of [
      [false, false, false],
      [false, true, true],
      [true, false, true],
      [true, true, true],
    ] as const) {
      const res = evalTrace(
        () => now(() => left).or(() => right),
        [{ val: false, loading: false, error: false }],
      );
      expect(res.steps[0]?.status).toBe(expected ? "true" : "false");
      expect(res.final.status).toBe(expected ? "true" : "false");
    }

    const negated = evalTrace(
      () => not(() => true),
      [{ val: false, loading: false, error: false }],
    );
    expect(negated.steps[0]?.status).toBe("false");
    expect(negated.steps[0]?.reason).toContain("negated condition held");
  });

  test("time bounds are inclusive at the deadline and stop spawning new always obligations", () => {
    const atDeadline = evalTrace(
      (s) => always(() => s.val).within(500, "milliseconds"),
      [
        { val: true, loading: false, error: false, ms: 0 },
        { val: false, loading: false, error: false, ms: 500 },
      ],
    );
    expect(atDeadline.steps[1]?.status).toBe("false");

    const afterDeadline = evalTrace(
      (s) => always(() => s.val).within(500, "milliseconds"),
      [
        { val: true, loading: false, error: false, ms: 0 },
        { val: false, loading: false, error: false, ms: 501 },
      ],
    );
    expect(afterDeadline.steps[1]?.status).toBe("true");
    expect(afterDeadline.final.status).toBe("true");

    const eventuallyAtDeadline = evalTrace(
      (s) => eventually(() => s.val).within(500, "milliseconds"),
      [
        { val: false, loading: false, error: false, ms: 0 },
        { val: false, loading: false, error: false, ms: 500 },
        { val: false, loading: false, error: false, ms: 501 },
      ],
    );
    expect(eventuallyAtDeadline.steps[1]?.status).toBe("pending");
    expect(eventuallyAtDeadline.steps[2]?.status).toBe("false");
  });

  test("finalize reports unevaluated, pending eventual, next, and until formulas", () => {
    const unevaluated = createPropertyEvaluator(
      "never-ran",
      always(() => true),
    );
    expect(unevaluated.finalize()).toEqual({
      status: "false",
      reason: "property was never evaluated on any state",
    });

    const pendingEventually = evalTrace(
      (s) => eventually(() => s.val),
      [{ val: false, loading: false, error: false }],
    );
    expect(pendingEventually.final.status).toBe("false");
    expect(pendingEventually.final.reason).toContain("never held before the trace ended");

    const pendingUntil = evalTrace(
      (s) =>
        until(
          () => s.loading,
          () => s.val,
        ),
      [{ val: false, loading: true, error: false }],
    );
    expect(pendingUntil.final.status).toBe("false");
    expect(pendingUntil.final.reason).toContain("never held before the trace ended");

    const missingNext = evalTrace(
      (s) => next(() => s.val),
      [{ val: true, loading: false, error: false }],
    );
    expect(missingNext.final.reason).toContain("had no subsequent state");
  });

  test("method chaining, unknown formula nodes, and nested finalization fail closed correctly", () => {
    const p = new PureFormula("p", true);
    expect(p.not().toString()).toBe("!(p)");

    class CustomFormula extends Formula {
      override toString(): string {
        return "custom";
      }
    }
    const unknown = createPropertyEvaluator("unknown", new CustomFormula());
    expect(unknown.step(0).status).toBe("false");
    expect(unknown.step(0).reason).toBe("unknown formula node");

    const nestedPendingFailure = evalTrace(
      (s) => always(always(eventually(() => s.val))),
      [{ val: false, loading: false, error: false }],
    );
    expect(nestedPendingFailure.steps[0]?.status).toBe("pending");
    expect(nestedPendingFailure.final.status).toBe("false");

    const rightAlways = evalTrace(
      () =>
        until(
          () => true,
          always(() => true),
        ),
      [{ val: false, loading: false, error: false }],
    );
    expect(rightAlways.steps[0]?.status).toBe("pending");
    expect(rightAlways.final.status).toBe("true");

    const pendingOr = evalTrace(
      () => always(() => true).or(now(() => false)),
      [{ val: false, loading: false, error: false }],
    );
    expect(pendingOr.steps[0]?.status).toBe("pending");
    expect(pendingOr.final.status).toBe("true");
  });

  test("expired always windows continue resolving obligations spawned inside the window", () => {
    const violatedAfterWindow = evalTrace(
      (s) =>
        always(eventually(() => s.val).within(600, "milliseconds")).within(500, "milliseconds"),
      [
        { val: false, loading: false, error: false, ms: 0 },
        { val: false, loading: false, error: false, ms: 501 },
        { val: false, loading: false, error: false, ms: 601 },
      ],
    );
    expect(violatedAfterWindow.steps[1]?.status).toBe("pending");
    expect(violatedAfterWindow.steps[2]?.status).toBe("false");

    const satisfiedAfterWindow = evalTrace(
      (s) =>
        always(eventually(() => s.val).within(600, "milliseconds")).within(500, "milliseconds"),
      [
        { val: false, loading: false, error: false, ms: 0 },
        { val: false, loading: false, error: false, ms: 501 },
        { val: true, loading: false, error: false, ms: 550 },
      ],
    );
    expect(satisfiedAfterWindow.steps[1]?.status).toBe("pending");
    expect(satisfiedAfterWindow.steps[2]?.status).toBe("true");
  });

  test("long traces do not drop middle temporal obligations", () => {
    const depth = 257;
    const trace = Array.from({ length: 260 }, (_, ms) => ({
      val: ms !== 258,
      loading: false,
      error: false,
      ms,
    }));
    const result = evalTrace((s) => {
      let nested = now(() => s.val);
      for (let i = 0; i < depth; i++) nested = next(nested);
      return always(nested);
    }, trace);
    expect(result.steps[258]?.status).toBe("false");
  });

  test("nested next() waits for the following state inside temporal formulas", () => {
    const result = evalTrace(
      (s) => always(next(() => s.val)),
      [
        { val: false, loading: false, error: false },
        { val: true, loading: false, error: false },
      ],
    );
    expect(result.steps[0]?.status).toBe("pending");
    expect(result.steps[1]?.status).not.toBe("false");
    expect(result.final.status).toBe("false");
    expect(result.final.reason).toContain("had no subsequent state");
  });

  test("step() rejects malformed elapsed timestamps before evaluating temporal bounds", () => {
    for (const elapsedMs of [Number.NaN, Infinity, -Infinity, -1]) {
      const evaluator = createPropertyEvaluator(
        "time",
        eventually(() => true).within(1, "seconds"),
      );
      expect(() => evaluator.step(elapsedMs)).toThrow(
        `elapsedMs must be a non-negative finite number, got ${elapsedMs}`,
      );
    }
  });

  test("pending steps omit reasons and bounded windows start at first activation time", () => {
    const thunk = new ThunkFormula("thunk-label", () => new PureFormula("inner", true));
    expect(thunk.toString()).toBe("thunk-label");

    const pending = evalTrace(
      (s) => always(() => !s.error),
      [{ val: false, loading: false, error: false }],
    );
    expect(pending.steps[0]).toEqual({ status: "pending" });

    const activatedLate = evalTrace(
      (s) => eventually(() => s.val).within(500, "milliseconds"),
      [
        { val: false, loading: false, error: false, ms: 100 },
        { val: false, loading: false, error: false, ms: 600 },
        { val: false, loading: false, error: false, ms: 601 },
      ],
    );
    expect(activatedLate.steps[1]?.status).toBe("pending");
    expect(activatedLate.steps[2]?.status).toBe("false");
  });
});
