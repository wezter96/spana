import { describe, expect, test } from "bun:test";
import { expandMatrixCases, flowMatrix } from "./matrix.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

const noop = async () => {};

describe("matrix naming and formatting boundaries", () => {
  test("formats every axis value type exactly in generated names and tags", () => {
    const flows = flowMatrix(
      "Types",
      {
        axes: {
          str: ["a b"],
          num: [1.5],
          bool: [true],
          nil: [null],
          obj: [{ x: 1 }],
          undef: [undefined],
        },
      },
      noop,
    );
    expect(flows).toHaveLength(1);
    const name = flows[0]?.name ?? "";
    expect(name).toContain("str=a b");
    expect(name).toContain("num=1.5");
    expect(name).toContain("bool=true");
    expect(name).toContain("nil=null");
    expect(name).toContain('obj={"x":1}');
    expect(name).toContain("undef=undefined");
  });

  test("slugifies matrix tag and falls back for non-alphanumeric names", () => {
    const flows = flowMatrix("!!!", { axes: { x: [1] } }, noop);
    expect(flows[0]?.config.tags).toContain("matrix:matrix");
    const named = flowMatrix("Checkout Flow!", { axes: { x: [1] } }, noop);
    expect(named[0]?.config.tags).toContain("matrix:checkout-flow");
  });

  test("pads case ids to at least three digits and widens past one thousand cases", () => {
    const small = flowMatrix("Pad", { axes: { x: [1, 2] } }, noop);
    expect(small[0]?.name).toContain("#000");
    expect(small[1]?.name).toContain("#001");

    const tens = Array.from({ length: 10 }, (_, i) => i);
    const large = flowMatrix("Wide", { axes: { a: [...tens, 10], b: tens, c: tens } }, noop);
    expect(large).toHaveLength(1100);
    expect(large[0]?.name).toContain("#0000");
    expect(large[1099]?.name).toContain("#1099");
    const exact = flowMatrix("Exact", { axes: { a: tens, b: tens, c: tens } }, noop);
    expect(exact).toHaveLength(1000);
    expect(exact[0]?.name).toContain("#000");
    expect(exact[0]?.name).not.toContain("#0000");
    expect(exact[999]?.name).toContain("#999");
  });
});

describe("matrix expansion boundaries", () => {
  test("empty axes and empty axis values produce no cases", () => {
    expect(expandMatrixCases({}, {})).toEqual([]);
    expect(expandMatrixCases({ x: [], y: [1] }, {})).toEqual([]);
    expect(flowMatrix("Empty", { axes: { x: [] } }, noop)).toEqual([]);
  });

  test("pairwise passes through cases unchanged for two or fewer axes", () => {
    const axes = { x: [1, 2], y: ["a", "b"] };
    const cartesian = expandMatrixCases(axes, {});
    const pairwise = expandMatrixCases(axes, { strategy: "pairwise" });
    expect(pairwise).toEqual(cartesian);
    expect(pairwise).toHaveLength(4);
  });

  test("pairwise greedy selection is deterministic for a fixed three-axis matrix", () => {
    const axes = { x: [1, 2], y: ["a", "b"], z: [true, false] };
    const pairwise = expandMatrixCases(axes, { strategy: "pairwise" });
    expect(pairwise.length).toBeLessThan(8);
    expect(pairwise.length).toBeGreaterThanOrEqual(4);
    const again = expandMatrixCases(axes, { strategy: "pairwise" });
    expect(pairwise).toEqual(again);
  });

  test("deduplicates repeated axis values instead of emitting colliding flows", () => {
    expect(expandMatrixCases({ x: [1, 1, 2] }, {})).toEqual([{ x: 1 }, { x: 2 }]);
    const object = { id: 1 };
    expect(expandMatrixCases({ x: [object, object] }, {})).toEqual([{ x: object }]);
    expect(expandMatrixCases({ x: [Number.NaN, Number.NaN, 0, -0] }, {})).toHaveLength(3);
  });

  test("sparse axes keep the explicit undefined case", () => {
    const sparse: Array<unknown> = [];
    sparse.length = 1;
    sparse.push(undefined);
    expect(sparse).toHaveLength(2);
    expect(expandMatrixCases({ x: sparse }, {})).toEqual([{ x: undefined }]);
  });
});

describe("matrix affinity boundaries", () => {
  test("auto-groups by first axis only at eight or more cases", () => {
    const seven = flowMatrix("Seven", { axes: { x: [1, 2, 3, 4, 5, 6, 7] } }, noop);
    expect(seven[0]?.config.affinity).toBeUndefined();
    const eight = flowMatrix("Eight", { axes: { x: [1, 2], y: [1, 2, 3, 4] } }, noop);
    expect(eight[0]?.config.affinity).toBe("x=1");
    expect(eight[1]?.config.affinity).toBe("x=1");
    expect(eight[4]?.config.affinity).toBe("x=2");
  });

  test("supports single-key and multi-key affinity arrays exactly", () => {
    const axes = { role: ["admin", "member"], plan: ["free", "pro"] };
    const single = flowMatrix("Single", { axes, affinityBy: "role" }, noop);
    expect(single[0]?.config.affinity).toBe("role=admin");
    const multi = flowMatrix("Multi", { axes, affinityBy: ["role", "plan"] }, noop);
    expect(multi[0]?.config.affinity).toBe("role=admin,plan=free");
    expect(multi[3]?.config.affinity).toBe("role=member,plan=pro");
  });

  test("explicit per-case affinity wins over every automatic form", () => {
    const flows = flowMatrix(
      "Override",
      {
        axes: { x: [1, 2], y: [1, 2, 3, 4] },
        config: (c) => ({ affinity: `custom-${String(c.x)}` }),
      },
      noop,
    );
    expect(flows[0]?.config.affinity).toBe("custom-1");
  });
});

describe("matrix batch boundaries", () => {
  test("generates compiled plans with url and timeout from dynamic config", () => {
    const flows = flowMatrix.batch(
      "Batch",
      {
        axes: { x: [1] },
        config: { url: "https://example.test", defaults: { waitTimeout: 250 } },
      },
      (_ctx, b) => b,
    );
    const plan = flows[0]?.compiledPlan;
    expect(plan?.url).toBe("https://example.test");
    expect(plan?.timeoutMs).toBe(250);
    expect(plan?.ops).toEqual([]);
  });

  test("builder mutations compile into the plan when the build callback returns nothing", () => {
    const flows = flowMatrix.batch("Mutated", { axes: { x: [1] } }, (_ctx, b) => {
      b.tap({ testID: "x" });
    });
    expect(flows[0]?.compiledPlan?.ops).toEqual([{ op: "tap", selector: { testID: "x" } }]);
  });
});

describe("matrix exact-value boundaries", () => {
  test("non-finite numbers format as NaN/Infinity rather than JSON null", () => {
    const flows = flowMatrix("NonFinite", { axes: { x: [Number.NaN], y: [Infinity] } }, noop);
    expect(flows[0]?.name).toContain("x=NaN");
    expect(flows[0]?.name).toContain("y=Infinity");
  });

  test("pairwise passes through when filtering leaves a single candidate", () => {
    const axes = { x: [1, 2], y: [1, 2], z: [1, 2] };
    const filtered = expandMatrixCases(axes, {
      strategy: "pairwise",
      where: (c) => c.x === 1 && c.y === 1 && c.z === 1,
    });
    expect(filtered).toEqual([{ x: 1, y: 1, z: 1 }]);
    const none = expandMatrixCases(axes, { strategy: "pairwise", where: () => false });
    expect(none).toEqual([]);
  });

  test("expansion without options defaults to unfiltered cartesian", () => {
    expect(expandMatrixCases({ x: [1, 2] })).toEqual([{ x: 1 }, { x: 2 }]);
  });

  test("leading and trailing dashes are stripped during slugification", () => {
    const flows = flowMatrix("--weird--name--", { axes: { x: [1] } }, noop);
    expect(flows[0]?.config.tags).toContain("matrix:weird-name");
  });

  test("matrix annotations carry the matrix name and exact case JSON", () => {
    const flows = flowMatrix("Annotated", { axes: { x: [1] } }, noop);
    expect(flows[0]?.config.annotations).toEqual([
      { type: "matrix", description: "Annotated" },
      { type: "case", description: '{"x":1}' },
    ]);
  });

  test("batch flows pad case ids and name cases exactly like standard matrices", () => {
    const flows = flowMatrix.batch("BatchPad", { axes: { x: [1, 2] } }, (_ctx, b) => b);
    expect(flows[0]?.name).toBe("BatchPad #000 [x=1]");
    expect(flows[1]?.name).toBe("BatchPad #001 [x=2]");
    expect(flows[0]?.config.annotations).toEqual([
      { type: "matrix", description: "BatchPad" },
      { type: "case", description: '{"x":1}' },
    ]);
  });

  test("batch flow bodies batch compiled ops with the configured timeout", async () => {
    const calls: unknown[] = [];
    const app = {
      batch: (ops: unknown, options: unknown) => {
        calls.push({ ops, options });
        return Promise.resolve();
      },
    };
    const flows = flowMatrix.batch(
      "BatchRun",
      { axes: { x: [1] }, config: { defaults: { waitTimeout: 75 } } },
      (_ctx, b) => {
        b.tap({ testID: "x" });
      },
    );
    const flow = flows[0];
    if (!flow) throw new Error("expected flow");
    await flow.fn(uncheckedCast<never>({ app }));
    expect(calls).toEqual([
      { ops: [{ op: "tap", selector: { testID: "x" } }], options: { timeout: 75 } },
    ]);
  });

  test("batch flow bodies launch first only when autoLaunch is explicitly false", async () => {
    const events: string[] = [];
    const app = {
      launch: () => {
        events.push("launch");
        return Promise.resolve();
      },
      batch: () => {
        events.push("batch");
        return Promise.resolve();
      },
    };
    const explicit = flowMatrix.batch(
      "Launch",
      { axes: { x: [1] }, config: { autoLaunch: false } },
      (_ctx, b) => b,
    );
    const flow = explicit[0];
    if (!flow) throw new Error("expected flow");
    await flow.fn(uncheckedCast<never>({ app }));
    expect(events).toEqual(["launch", "batch"]);

    events.length = 0;
    const implicit = flowMatrix.batch("NoLaunch", { axes: { x: [1] } }, (_ctx, b) => b);
    const plain = implicit[0];
    if (!plain) throw new Error("expected flow");
    await plain.fn(uncheckedCast<never>({ app }));
    expect(events).toEqual(["batch"]);
  });
});
