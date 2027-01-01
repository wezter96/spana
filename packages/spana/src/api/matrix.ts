import { ifDefined, ifTruthy } from "../core/compact.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { BatchStepOp } from "../channels/dom-channel.js";
import { createBatchBuilder, type BatchBuilder } from "./batch.js";
import type { CompiledBatchPlan, FlowConfig, FlowContext, FlowDefinition } from "./flow.js";

export type MatrixAxes = Record<string, readonly unknown[]>;
export type MatrixCase<A extends MatrixAxes> = { [K in keyof A]: A[K][number] };

export interface FlowMatrixOptions<A extends MatrixAxes, R extends string = string> {
  /** Named axes whose values are combined (e.g. `{ role: ["admin", "member"], plan: ["free", "pro"] }`). */
  axes: A;
  /** `"cartesian"` (default) emits every combination; `"pairwise"` computes a deterministic 2-wise covering array. */
  strategy?: "cartesian" | "pairwise";
  /** Include only combinations returning `true`. */
  where?: (c: MatrixCase<A>) => boolean;
  /** Exclude combinations returning `true`. */
  exclude?: (c: MatrixCase<A>) => boolean;
  /** Group adjacent cases on the same worker by axis key(s) or a custom affinity key function. */
  affinityBy?: keyof A | ReadonlyArray<keyof A> | ((c: MatrixCase<A>) => string);
  /** Customize generated flow names (default: `${name} #000 [k=v, ...]`). */
  caseName?: (c: MatrixCase<A>, index: number) => string;
  /** Static `FlowConfig` or dynamic per-case config factory. */
  config?: FlowConfig<R> | ((c: MatrixCase<A>, index: number) => FlowConfig<R>);
  /** Extra tags attached to every generated flow. */
  tags?: string[];
}

export interface MatrixFlowContext<
  A extends MatrixAxes,
  T extends string = string,
  R extends string = string,
> extends FlowContext<T, R> {
  readonly case: MatrixCase<A>;
  readonly caseIndex: number;
  readonly caseId: string;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "") || "matrix"
  );
}

function formatAxisValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  return JSON.stringify(value) ?? typeof value;
}

function isCaseAllowed<A extends MatrixAxes>(
  c: MatrixCase<A>,
  where?: (c: MatrixCase<A>) => boolean,
  exclude?: (c: MatrixCase<A>) => boolean,
): boolean {
  if (where && !where(c)) return false;
  if (exclude && exclude(c)) return false;
  return true;
}

function buildCartesian<A extends MatrixAxes>(
  axisKeys: Array<keyof A>,
  axes: A,
): Array<MatrixCase<A>> {
  if (axisKeys.length === 0) return [];
  let rows: Array<Record<string, unknown>> = [{}];
  for (const key of axisKeys) {
    // Duplicate axis values would emit identical flows with colliding names; keep the first.
    // Array.from normalizes holes into explicit undefined entries: filter skips holes,
    // so without this copy a sparse array like [, undefined] would read its hole as the
    // first undefined and drop the real one.
    const dense = Array.from(axes[key] ?? []);
    const vals = dense.filter((value, index) => indexOfValue(dense, value) === index);
    if (vals.length === 0) return [];
    const next: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      for (const val of vals) {
        next.push({ ...row, [String(key)]: val });
      }
    }
    rows = next;
  }
  return uncheckedCast<Array<MatrixCase<A>>>(rows);
}

function pairKey(axisA: number, valA: number, axisB: number, valB: number): string {
  return `${axisA}:${valA}|${axisB}:${valB}`;
}

function indexOfValue(values: readonly unknown[], target: unknown): number {
  for (let i = 0; i < values.length; i++) {
    if (Object.is(values[i], target)) return i;
  }
  return -1;
}

function buildPairwise<A extends MatrixAxes>(
  axisKeys: Array<keyof A>,
  axes: A,
  candidates: Array<MatrixCase<A>>,
): Array<MatrixCase<A>> {
  if (axisKeys.length <= 2 || candidates.length <= 1) return candidates;
  const valueIndices = candidates.map((c) =>
    axisKeys.map((k) => indexOfValue(axes[k] ?? [], c[k])),
  );

  // Collect every valid (axisA=valA, axisB=valB) pair present among allowed candidates.
  const uncovered = new Set<string>();
  for (let r = 0; r < candidates.length; r++) {
    const row = valueIndices[r] ?? [];
    for (let i = 0; i < axisKeys.length; i++) {
      const vi = row[i] ?? -1;
      for (let j = i + 1; j < axisKeys.length; j++) {
        const vj = row[j] ?? -1;
        uncovered.add(pairKey(i, vi, j, vj));
      }
    }
  }

  const chosen: Array<MatrixCase<A>> = [];
  const usedRows = new Set<number>();

  while (uncovered.size > 0) {
    let bestRow = -1;
    let bestGain = -1;
    for (let r = 0; r < candidates.length; r++) {
      if (usedRows.has(r)) continue;
      const row = valueIndices[r] ?? [];
      let gain = 0;
      for (let i = 0; i < axisKeys.length; i++) {
        const vi = row[i] ?? -1;
        for (let j = i + 1; j < axisKeys.length; j++) {
          const vj = row[j] ?? -1;
          if (uncovered.has(pairKey(i, vi, j, vj))) gain++;
        }
      }
      if (gain > bestGain) {
        bestGain = gain;
        bestRow = r;
      }
    }
    if (bestRow < 0 || bestGain <= 0) break;
    usedRows.add(bestRow);
    const candidate = candidates[bestRow];
    if (candidate) chosen.push(candidate);
    const row = valueIndices[bestRow] ?? [];
    for (let i = 0; i < axisKeys.length; i++) {
      const vi = row[i] ?? -1;
      for (let j = i + 1; j < axisKeys.length; j++) {
        const vj = row[j] ?? -1;
        uncovered.delete(pairKey(i, vi, j, vj));
      }
    }
  }
  return chosen;
}

/**
 * Expand combinatorial axes into filtered test cases using either full `"cartesian"` product
 * or a deterministic greedy 2-wise `"pairwise"` covering array.
 */
export function expandMatrixCases<A extends MatrixAxes>(
  axes: A,
  opts?: Pick<FlowMatrixOptions<A>, "strategy" | "where" | "exclude">,
): Array<MatrixCase<A>> {
  const axisKeys = uncheckedCast<Array<keyof A>>(Object.keys(axes));
  const cartesian = buildCartesian(axisKeys, axes).filter((c) =>
    isCaseAllowed(c, opts?.where, opts?.exclude),
  );
  if (opts?.strategy === "pairwise") {
    return buildPairwise(axisKeys, axes, cartesian);
  }
  return cartesian;
}

function resolveAffinity<A extends MatrixAxes>(
  c: MatrixCase<A>,
  axisKeys: Array<keyof A>,
  affinityBy: FlowMatrixOptions<A>["affinityBy"],
  totalCases: number,
): string | undefined {
  if (typeof affinityBy === "function") return affinityBy(c);
  if (Array.isArray(affinityBy)) {
    return affinityBy.map((k) => `${String(k)}=${formatAxisValue(c[k])}`).join(",");
  }
  if (affinityBy !== undefined && !Array.isArray(affinityBy)) {
    const key = uncheckedCast<keyof A>(affinityBy);
    return `${String(key)}=${formatAxisValue(c[key])}`;
  }
  // Automatically group multi-role matrices (>= 8 cases) by the first axis.
  if (totalCases >= 8 && axisKeys[0] !== undefined) {
    const first = axisKeys[0];
    return `${String(first)}=${formatAxisValue(c[first])}`;
  }
  return undefined;
}

/**
 * Generate a matrix of `FlowDefinition`s across user roles, plans, permissions, workspaces, or
 * data states — with automatic tags, structured case annotations, and worker affinity hints.
 */
export function flowMatrix<
  A extends MatrixAxes,
  T extends string = string,
  R extends string = string,
>(
  name: string,
  options: FlowMatrixOptions<A, R>,
  fn: (ctx: MatrixFlowContext<A, T, R>) => Promise<void>,
): FlowDefinition<T, R>[] {
  const axisKeys = uncheckedCast<Array<keyof A>>(Object.keys(options.axes));
  const cases = expandMatrixCases(options.axes, options);
  const matrixTag = `matrix:${slugify(name)}`;
  const padWidth = Math.max(3, String(Math.max(0, cases.length - 1)).length);

  return cases.map((c, index) => {
    const caseId = String(index).padStart(padWidth, "0");
    const pairs = axisKeys.map((k) => `${String(k)}=${formatAxisValue(c[k])}`);
    const defaultName = `${name} #${caseId} [${pairs.join(", ")}]`;
    const flowName = options.caseName ? options.caseName(c, index) : defaultName;
    const dynamicCfg =
      typeof options.config === "function" ? options.config(c, index) : (options.config ?? {});
    const mergedTags = Array.from(
      new Set([
        ...(options.tags ?? []),
        ...(dynamicCfg.tags ?? []),
        matrixTag,
        ...pairs.map((p) => slugify(p)),
      ]),
    );
    const affinity =
      dynamicCfg.affinity ?? resolveAffinity(c, axisKeys, options.affinityBy, cases.length);
    const annotations = [
      ...(dynamicCfg.annotations ?? []),
      { type: "matrix", description: name },
      { type: "case", description: JSON.stringify(c) },
    ];
    return {
      name: flowName,
      config: {
        ...dynamicCfg,
        tags: mergedTags,
        annotations,
        ...ifTruthy(affinity, (v) => ({ affinity: v })),
      },
      fn: async (ctx) => {
        await fn({ ...ctx, case: c, caseIndex: index, caseId });
      },
    };
  });
}

export namespace flowMatrix {
  /**
   * Generate a matrix of statically compiled `FlowDefinition`s executable natively by
   * `spana-ftlc` (with automatic `app.batch()` fallback when FTLC is unavailable).
   */
  export function batch<A extends MatrixAxes, T extends string = string, R extends string = string>(
    name: string,
    options: FlowMatrixOptions<A, R>,
    build: (
      ctx: { readonly case: MatrixCase<A>; readonly caseIndex: number; readonly caseId: string },
      b: BatchBuilder<T>,
    ) => BatchBuilder<T> | readonly BatchStepOp[] | void,
  ): FlowDefinition<T, R>[] {
    const axisKeys = uncheckedCast<Array<keyof A>>(Object.keys(options.axes));
    const cases = expandMatrixCases(options.axes, options);
    const matrixTag = `matrix:${slugify(name)}`;
    const padWidth = Math.max(3, String(Math.max(0, cases.length - 1)).length);

    return cases.map((c, index) => {
      const caseId = String(index).padStart(padWidth, "0");
      const pairs = axisKeys.map((k) => `${String(k)}=${formatAxisValue(c[k])}`);
      const defaultName = `${name} #${caseId} [${pairs.join(", ")}]`;
      const flowName = options.caseName ? options.caseName(c, index) : defaultName;
      const dynamicCfg =
        typeof options.config === "function" ? options.config(c, index) : (options.config ?? {});
      const mergedTags = Array.from(
        new Set([
          ...(options.tags ?? []),
          ...(dynamicCfg.tags ?? []),
          matrixTag,
          ...pairs.map((p) => slugify(p)),
        ]),
      );
      const affinity =
        dynamicCfg.affinity ?? resolveAffinity(c, axisKeys, options.affinityBy, cases.length);
      const annotations = [
        ...(dynamicCfg.annotations ?? []),
        { type: "matrix", description: name },
        { type: "case", description: JSON.stringify(c) },
      ];
      const builder = createBatchBuilder<T>();
      const returned = build({ case: c, caseIndex: index, caseId }, builder);
      const ops: BatchStepOp[] = Array.isArray(returned) ? Array.from(returned) : builder.build();
      const timeoutMs = dynamicCfg.defaults?.waitTimeout;
      const compiledPlan: CompiledBatchPlan = {
        ops,
        ...ifDefined(dynamicCfg.url, (value) => ({ url: value })),
        ...ifDefined(timeoutMs, (value) => ({ timeoutMs: value })),
      };
      return {
        name: flowName,
        config: {
          ...dynamicCfg,
          tags: mergedTags,
          annotations,
          ...ifTruthy(affinity, (v) => ({ affinity: v })),
        },
        compiledPlan,
        fn: async ({ app }) => {
          if (dynamicCfg.autoLaunch === false) await app.launch();
          await app.batch(ops, timeoutMs !== undefined ? { timeout: timeoutMs } : undefined);
        },
      };
    });
  }
}
