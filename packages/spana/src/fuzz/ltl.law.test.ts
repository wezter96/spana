import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { always, createPropertyEvaluator, eventually, not, now, type Formula } from "./ltl.js";

interface TraceFrame {
  readonly a: boolean;
  readonly b: boolean;
  readonly ms: number;
}

function runFinal(formula: Formula, trace: readonly TraceFrame[], cell: TraceFrame): boolean {
  const evaluator = createPropertyEvaluator("law", formula);
  for (const frame of trace) {
    Object.assign(cell, frame);
    const res = evaluator.step(frame.ms);
    if (res.status !== "pending") break;
  }
  return evaluator.finalize().status === "true";
}

function runStatuses(formula: Formula, trace: readonly TraceFrame[], cell: TraceFrame): string[] {
  const evaluator = createPropertyEvaluator("mono", formula);
  const statuses: string[] = [];
  for (const frame of trace) {
    Object.assign(cell, frame);
    statuses.push(evaluator.step(frame.ms).status);
  }
  return statuses;
}

const traceArb = fc
  .array(
    fc.record({
      a: fc.boolean(),
      b: fc.boolean(),
      dt: fc.integer({ min: 0, max: 300 }),
    }),
    { minLength: 1, maxLength: 24 },
  )
  .map((rows) => {
    let ms = 0;
    return rows.map((row) => {
      ms += row.dt;
      return { a: row.a, b: row.b, ms };
    });
  });

const formulaArb = (cell: TraceFrame): fc.Arbitrary<Formula> => {
  const leafArb: fc.Arbitrary<Formula> = fc.oneof(
    fc.constant(now(() => cell.a)),
    fc.constant(now(() => cell.b)),
    fc.constant(always(() => cell.a)),
    fc.constant(eventually(() => cell.b)),
  );
  return fc.oneof(
    leafArb,
    leafArb.map((f) => not(f)),
    fc.tuple(leafArb, leafArb).map(([l, r]) => l.and(r)),
    fc.tuple(leafArb, leafArb).map(([l, r]) => l.or(r)),
  );
};

describe("LTL property laws", () => {
  test("double negation preserves finite-trace truth value", () => {
    const cell: TraceFrame = { a: false, b: false, ms: 0 };
    fc.assert(
      fc.property(formulaArb(cell), traceArb, (f, trace) => {
        expect(runFinal(not(not(f)), trace, cell)).toBe(runFinal(f, trace, cell));
      }),
      { numRuns: 200 },
    );
  });

  test("De Morgan law holds on finite traces", () => {
    const cell: TraceFrame = { a: false, b: false, ms: 0 };
    fc.assert(
      fc.property(formulaArb(cell), formulaArb(cell), traceArb, (l, r, trace) => {
        expect(runFinal(not(l.and(r)), trace, cell)).toBe(runFinal(not(l).or(not(r)), trace, cell));
      }),
      { numRuns: 200 },
    );
  });

  test("duality: always(p) === not(eventually(not(p))) on finite traces", () => {
    const cell: TraceFrame = { a: false, b: false, ms: 0 };
    fc.assert(
      fc.property(traceArb, (trace) => {
        const p = now(() => cell.a);
        expect(runFinal(always(p), trace, cell)).toBe(
          runFinal(not(eventually(not(p))), trace, cell),
        );
      }),
      { numRuns: 200 },
    );
  });

  test("verdicts are monotone: once always() is false or eventually() is true, it never flips", () => {
    const cell: TraceFrame = { a: false, b: false, ms: 0 };
    fc.assert(
      fc.property(traceArb, (trace) => {
        const alwaysStatuses = runStatuses(
          always(() => cell.a),
          trace,
          cell,
        );
        const firstFalse = alwaysStatuses.indexOf("false");
        expect(
          firstFalse === -1 || alwaysStatuses.slice(firstFalse).every((s) => s === "false"),
        ).toBe(true);
        const evStatuses = runStatuses(
          eventually(() => cell.b),
          trace,
          cell,
        );
        const firstTrue = evStatuses.indexOf("true");
        expect(firstTrue === -1 || evStatuses.slice(firstTrue).every((s) => s === "true")).toBe(
          true,
        );
      }),
      { numRuns: 200 },
    );
  });
});
