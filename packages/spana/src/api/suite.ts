import { ifTruthy, optionalItems, whenObj } from "../core/compact.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { FlowConfig, FlowContext, FlowDefinition, FlowFn, FlowSkipCondition } from "./flow.js";
import {
  flowMatrix,
  type FlowMatrixOptions,
  type MatrixAxes,
  type MatrixFlowContext,
} from "./matrix.js";
import type { StepRecorder } from "../core/step-recorder.js";

const activeStepRecorderStorage = new AsyncLocalStorage<StepRecorder>();

/** Run a flow body with an active `StepRecorder` bound so standalone `step(name, fn)` calls record cleanly. */
export function withActiveStepRecorder<A>(
  recorder: StepRecorder,
  fn: () => Promise<A>,
): Promise<A> {
  return activeStepRecorderStorage.run(recorder, fn);
}

/**
 * Group related actions & assertions inside a flow into a named step in reports and Trace Viewer.
 * Can be used standalone (`import { step } from "spana-test"`) or via `ctx.step(...)`.
 */
export async function step<A>(name: string, fn: () => Promise<A>): Promise<A> {
  const recorder = activeStepRecorderStorage.getStore();
  if (!recorder) {
    return fn();
  }
  return recorder.runStep(`step(${name})`, fn, { captureScreenshot: false });
}

export interface SuiteConfig<
  R extends string = string,
  T extends string = string,
> extends FlowConfig<R> {
  /** Execution mode: `"serial"` runs flows in order on one worker and skips remaining flows after a failure. */
  mode?: "default" | "serial";
  /** Hook executed once before the first flow in this suite runs. */
  beforeAll?: (ctx: FlowContext<T, R>) => Promise<void>;
  /** Hook executed before every flow in this suite. */
  beforeEach?: (ctx: FlowContext<T, R>) => Promise<void>;
  /** Hook executed after every flow in this suite (even on failure). */
  afterEach?: (ctx: FlowContext<T, R>) => Promise<void>;
  /** Hook executed once after the last flow in this suite finishes. */
  afterAll?: (ctx: FlowContext<T, R>) => Promise<void>;
}

export interface SuiteBuilder<T extends string = string, R extends string = string> {
  flow(name: string, fn: FlowFn<T, R>): void;
  flow(name: string, config: FlowConfig<R>, fn: FlowFn<T, R>): void;
  skip(name: string, fn: FlowFn<T, R>): void;
  skip(name: string, config: FlowConfig<R>, fn: FlowFn<T, R>): void;
  only(name: string, fn: FlowFn<T, R>): void;
  only(name: string, config: FlowConfig<R>, fn: FlowFn<T, R>): void;
  fixme(name: string, fn: FlowFn<T, R>): void;
  fixme(name: string, config: FlowConfig<R>, fn: FlowFn<T, R>): void;
  fail(name: string, fn: FlowFn<T, R>): void;
  fail(name: string, config: FlowConfig<R>, fn: FlowFn<T, R>): void;
  beforeAll(fn: (ctx: FlowContext<T, R>) => Promise<void>): void;
  beforeEach(fn: (ctx: FlowContext<T, R>) => Promise<void>): void;
  afterEach(fn: (ctx: FlowContext<T, R>) => Promise<void>): void;
  afterAll(fn: (ctx: FlowContext<T, R>) => Promise<void>): void;
  suite(name: string, define: (nested: SuiteBuilder<T, R>) => void): void;
  suite(
    name: string,
    config: SuiteConfig<R, T>,
    define: (nested: SuiteBuilder<T, R>) => void,
  ): void;
  matrix<A extends MatrixAxes>(
    name: string,
    options: FlowMatrixOptions<A, R>,
    fn: (ctx: MatrixFlowContext<A, T, R>) => Promise<void>,
  ): void;
}

function mergeFlowConfigs<R extends string>(
  parent: FlowConfig<R>,
  child: FlowConfig<R>,
): FlowConfig<R> {
  const mergedTags =
    parent.tags || child.tags
      ? Array.from(new Set([...optionalItems(parent.tags), ...optionalItems(child.tags)]))
      : undefined;
  const mergedAnnotations =
    parent.annotations || child.annotations
      ? [...optionalItems(parent.annotations), ...optionalItems(child.annotations)].filter(
          (annotation, index, all) =>
            all.findIndex(
              (candidate) =>
                candidate.type === annotation.type &&
                candidate.description === annotation.description,
            ) === index,
        )
      : undefined;
  return {
    ...parent,
    ...child,
    ...ifTruthy(mergedTags, (val) => ({ tags: val })),
    ...ifTruthy(mergedAnnotations, (val) => ({ annotations: val })),
    ...whenObj(parent.defaults || child.defaults, {
      defaults: { ...parent.defaults, ...child.defaults },
    }),
    ...whenObj(parent.artifacts || child.artifacts, {
      artifacts: { ...parent.artifacts, ...child.artifacts },
    }),
  };
}

async function runHooksSequentially<T extends string, R extends string>(
  hooks: readonly ((ctx: FlowContext<T, R>) => Promise<void>)[],
  ctx: FlowContext<T, R>,
): Promise<void> {
  let chain = Promise.resolve();
  for (const hook of hooks) {
    chain = chain.then(() => hook(ctx));
  }
  await chain;
}

function throwIfFlowAborted<T extends string, R extends string>(ctx: FlowContext<T, R>): void {
  if (!ctx.signal?.aborted) return;
  const reason: unknown = ctx.signal.reason;
  throw reason instanceof Error ? reason : new Error("Flow aborted");
}

/**
 * Group multiple related flows into a named suite with shared config, tags, nested suites,
 * and `beforeAll` / `beforeEach` / `afterEach` / `afterAll` lifecycle hooks.
 *
 * Export the returned `FlowDefinition[]` as the default export of a `.flow.ts` file:
 * ```ts
 * export default suite("Checkout", { tags: ["smoke"] }, (s) => {
 *   s.beforeEach(async ({ app }) => { await app.openLink("/cart"); });
 *   s.flow("applies promo code", async ({ app, expect }) => { ... });
 * });
 * ```
 */
interface SuiteAfterAllController {
  setExpectedRunCount(count: number, platform?: string): void;
  beginManagedRun(platform: string): void;
  settleFlow(flow: object, platform: string): Promise<void>;
}

const suiteAfterAllControllers = new WeakMap<object, SuiteAfterAllController>();

/**
 * Reconcile each suite's expected runnable-flow count with the actual list of
 * flows selected to run (after `--grep`, `--tag`, `--shard`, `.only`, or
 * platform filtering) so `suite.afterAll` fires on the last selected flow.
 */
interface ReconcilableSuiteFlow {
  readonly config: {
    readonly skip?: FlowSkipCondition;
    readonly fixme?: FlowSkipCondition;
  };
}

function skipConditionMatches(
  condition: FlowSkipCondition | undefined,
  platform: string | undefined,
): boolean {
  if (typeof condition !== "object") return condition === true;
  const platforms = [condition.platform ?? []].flat();
  return (
    (!platforms.length ||
      (platform !== undefined && platforms.some((candidate) => candidate === platform))) &&
    (!condition.env || Boolean(process.env[condition.env]))
  );
}

function countsAsRunnable(flow: ReconcilableSuiteFlow, platform: string | undefined): boolean {
  return (
    !skipConditionMatches(flow.config.skip, platform) &&
    !skipConditionMatches(flow.config.fixme, platform)
  );
}

export function reconcileSuiteAfterAllCounts(
  flows: readonly ReconcilableSuiteFlow[],
  platform?: string,
): void {
  const counts = new Map<SuiteAfterAllController, number>();
  for (const flow of flows) {
    const ctrl = suiteAfterAllControllers.get(flow);
    if (!ctrl) continue;
    if (!counts.has(ctrl)) counts.set(ctrl, 0);
    if (countsAsRunnable(flow, platform)) {
      counts.set(ctrl, (counts.get(ctrl) ?? 0) + 1);
    }
  }
  for (const [ctrl, count] of counts) {
    ctrl.setExpectedRunCount(count, platform);
  }
}

/**
 * Switch selected suites into runner-managed teardown mode for `platform` so
 * `afterAll` runs only after final flow outcomes settle (post-retries), while
 * `afterEach` continues running per attempt.
 */
export function beginManagedSuiteLifecycle(
  flows: readonly ReconcilableSuiteFlow[],
  platform: string,
): void {
  const seen = new Set<SuiteAfterAllController>();
  for (const flow of flows) {
    const ctrl = suiteAfterAllControllers.get(flow);
    if (!ctrl || seen.has(ctrl)) continue;
    seen.add(ctrl);
    ctrl.beginManagedRun(platform);
  }
}

/**
 * Mark a flow's final outcome (after all retries or skips) for `platform`.
 * Fires the suite's `afterAll` hooks once when every selected runnable flow
 * in that suite has settled.
 */
export async function settleSuiteFlow(flow: object, platform: string): Promise<void> {
  const ctrl = suiteAfterAllControllers.get(flow);
  if (!ctrl) return;
  await ctrl.settleFlow(flow, platform);
}

interface SerialGroupCounter {
  value: number;
}

const serialGroupCounter: SerialGroupCounter = { value: 0 };

export function suite<T extends string = string, R extends string = string>(
  name: string,
  define: (s: SuiteBuilder<T, R>) => void,
): FlowDefinition<T, R>[];
export function suite<T extends string = string, R extends string = string>(
  name: string,
  config: SuiteConfig<R, T>,
  define: (s: SuiteBuilder<T, R>) => void,
): FlowDefinition<T, R>[];
export function suite<T extends string = string, R extends string = string>(
  name: string,
  configOrDefine: SuiteConfig<R, T> | ((s: SuiteBuilder<T, R>) => void),
  maybeDefine?: (s: SuiteBuilder<T, R>) => void,
): FlowDefinition<T, R>[] {
  const suiteConfig: SuiteConfig<R, T> = typeof configOrDefine === "function" ? {} : configOrDefine;
  const define = typeof configOrDefine === "function" ? configOrDefine : maybeDefine;
  if (!define) {
    throw new TypeError(`suite("${name}") requires a definition callback.`);
  }

  const {
    mode,
    beforeAll: cfgBeforeAll,
    beforeEach: cfgBeforeEach,
    afterEach: cfgAfterEach,
    afterAll: cfgAfterAll,
    ...restFlowConfig
  } = suiteConfig;
  const serialGroup =
    mode === "serial"
      ? (restFlowConfig.serialGroup ?? `serial:${++serialGroupCounter.value}:${name}`)
      : restFlowConfig.serialGroup;
  const baseFlowConfig: FlowConfig<R> = {
    ...restFlowConfig,
    ...ifTruthy(serialGroup, (v) => ({ serialGroup: v })),
  };

  const beforeAllHooks: Array<(ctx: FlowContext<T, R>) => Promise<void>> = cfgBeforeAll
    ? [cfgBeforeAll]
    : [];
  const beforeEachHooks: Array<(ctx: FlowContext<T, R>) => Promise<void>> = cfgBeforeEach
    ? [cfgBeforeEach]
    : [];
  const afterEachHooks: Array<(ctx: FlowContext<T, R>) => Promise<void>> = cfgAfterEach
    ? [cfgAfterEach]
    : [];
  const afterAllHooks: Array<(ctx: FlowContext<T, R>) => Promise<void>> = cfgAfterAll
    ? [cfgAfterAll]
    : [];

  const rawFlows: FlowDefinition<T, R>[] = [];

  const registerFlow = (
    flowName: string,
    configOrFn: FlowConfig<R> | FlowFn<T, R>,
    maybeFn?: FlowFn<T, R>,
    modifier?: "skip" | "only" | "fixme" | "fail",
  ) => {
    const childCfg: FlowConfig<R> = typeof configOrFn === "function" ? {} : configOrFn;
    const fn = typeof configOrFn === "function" ? configOrFn : maybeFn;
    if (!fn) {
      throw new TypeError(`suite flow("${flowName}") requires a flow callback.`);
    }
    const mergedCfg = mergeFlowConfigs(baseFlowConfig, {
      ...childCfg,
      ...ifTruthy(modifier, (val) => ({ [val]: childCfg[val] ?? true })),
    });
    rawFlows.push({
      name: `${name} > ${flowName}`,
      config: mergedCfg,
      fn,
    });
  };

  const builder: SuiteBuilder<T, R> = {
    flow(flowName: string, a: FlowConfig<R> | FlowFn<T, R>, b?: FlowFn<T, R>) {
      registerFlow(flowName, a, b);
    },
    skip(flowName: string, a: FlowConfig<R> | FlowFn<T, R>, b?: FlowFn<T, R>) {
      registerFlow(flowName, a, b, "skip");
    },
    only(flowName: string, a: FlowConfig<R> | FlowFn<T, R>, b?: FlowFn<T, R>) {
      registerFlow(flowName, a, b, "only");
    },
    fixme(flowName: string, a: FlowConfig<R> | FlowFn<T, R>, b?: FlowFn<T, R>) {
      registerFlow(flowName, a, b, "fixme");
    },
    fail(flowName: string, a: FlowConfig<R> | FlowFn<T, R>, b?: FlowFn<T, R>) {
      registerFlow(flowName, a, b, "fail");
    },
    beforeAll(fn) {
      beforeAllHooks.push(fn);
    },
    beforeEach(fn) {
      beforeEachHooks.push(fn);
    },
    afterEach(fn) {
      afterEachHooks.push(fn);
    },
    afterAll(fn) {
      afterAllHooks.push(fn);
    },
    suite(
      nestedName: string,
      a: SuiteConfig<R, T> | ((s: SuiteBuilder<T, R>) => void),
      b?: (s: SuiteBuilder<T, R>) => void,
    ) {
      let nestedFlows: FlowDefinition<T, R>[];
      if (typeof a === "function") {
        nestedFlows = suite<T, R>(nestedName, a);
      } else {
        if (!b) {
          throw new TypeError(`suite("${nestedName}") requires a definition callback.`);
        }
        nestedFlows = suite<T, R>(nestedName, a, b);
      }
      for (const nf of nestedFlows) {
        rawFlows.push({
          ...nf,
          name: `${name} > ${nf.name}`,
          config: mergeFlowConfigs(baseFlowConfig, nf.config),
        });
      }
    },
    matrix<A extends MatrixAxes>(
      matrixName: string,
      options: FlowMatrixOptions<A, R>,
      fn: (ctx: MatrixFlowContext<A, T, R>) => Promise<void>,
    ) {
      const generated = flowMatrix<A, T, R>(matrixName, options, fn);
      for (const gf of generated) {
        rawFlows.push({
          ...gf,
          name: `${name} > ${gf.name}`,
          config: mergeFlowConfigs(baseFlowConfig, gf.config),
        });
      }
    },
  };

  define(builder);

  interface SuiteLifecycle {
    beforeAllPromise?: Promise<void> | undefined;
    afterAllPromise?: Promise<void> | undefined;
    completedFlows: Set<object>;
    settledFlows: Set<object>;
    managed: boolean;
    lastCtx?: FlowContext<T, R> | undefined;
  }
  const lifecycles = new Map<string, SuiteLifecycle>();
  const lifecycleFor = (platform: string): SuiteLifecycle => {
    const existing = lifecycles.get(platform);
    if (existing) return existing;
    const created: SuiteLifecycle = {
      completedFlows: new Set<object>(),
      settledFlows: new Set<object>(),
      managed: false,
    };
    lifecycles.set(platform, created);
    return created;
  };
  let defaultExpectedRunCount: number | undefined;
  const expectedRunCounts = new Map<string, number>();
  const expectedRunCountFor = (platform: string): number =>
    expectedRunCounts.get(platform) ??
    defaultExpectedRunCount ??
    rawFlows.filter((f) => countsAsRunnable(f, platform)).length;
  const entryByFlowDef = new WeakMap<object, object>();
  const controller: SuiteAfterAllController = {
    setExpectedRunCount(count: number, platform?: string) {
      if (platform === undefined) {
        defaultExpectedRunCount = count;
        for (const lifecycle of lifecycles.values()) {
          lifecycle.completedFlows.clear();
          lifecycle.settledFlows.clear();
          lifecycle.afterAllPromise = undefined;
          lifecycle.lastCtx = undefined;
        }
        return;
      }
      expectedRunCounts.set(platform, count);
      const lifecycle = lifecycles.get(platform);
      if (lifecycle) {
        lifecycle.completedFlows.clear();
        lifecycle.settledFlows.clear();
        lifecycle.afterAllPromise = undefined;
        lifecycle.lastCtx = undefined;
      }
    },
    beginManagedRun(platform: string) {
      const lifecycle = lifecycleFor(platform);
      lifecycle.managed = true;
      lifecycle.beforeAllPromise = undefined;
      lifecycle.afterAllPromise = undefined;
      lifecycle.completedFlows.clear();
      lifecycle.settledFlows.clear();
      lifecycle.lastCtx = undefined;
    },
    async settleFlow(flow: object, platform: string) {
      const lifecycle = lifecycles.get(platform);
      if (!lifecycle || !lifecycle.managed) return;
      const entry = entryByFlowDef.get(flow) ?? flow;
      lifecycle.settledFlows.add(entry);
      const expectedRunCount = expectedRunCountFor(platform);
      if (
        lifecycle.settledFlows.size >= Math.max(1, expectedRunCount) &&
        afterAllHooks.length > 0 &&
        lifecycle.lastCtx !== undefined
      ) {
        if (!lifecycle.afterAllPromise) {
          lifecycle.afterAllPromise = runHooksSequentially(afterAllHooks, lifecycle.lastCtx);
        }
        await lifecycle.afterAllPromise;
      }
    },
  };

  return rawFlows.map((entry) => {
    const innerFn = entry.fn;
    const wrappedFn: FlowFn<T, R> = async (ctx) => {
      const lifecycle = lifecycleFor(ctx.platform);
      lifecycle.lastCtx = ctx;
      let flowError: unknown;
      let threw = false;
      let beforeEachStarted = false;
      try {
        throwIfFlowAborted(ctx);
        if (beforeAllHooks.length > 0) {
          let setupPromise = lifecycle.beforeAllPromise;
          if (!setupPromise) {
            const created = runHooksSequentially(beforeAllHooks, ctx);
            lifecycle.beforeAllPromise = created;
            created.catch(() => {
              if (lifecycle.beforeAllPromise === created) {
                lifecycle.beforeAllPromise = undefined;
              }
            });
            setupPromise = created;
          }
          await setupPromise;
        }
        throwIfFlowAborted(ctx);
        beforeEachStarted = true;
        await runHooksSequentially(beforeEachHooks, ctx);
        throwIfFlowAborted(ctx);
        await innerFn(ctx);
      } catch (err) {
        threw = true;
        flowError = err;
      } finally {
        try {
          if (beforeEachStarted) await runHooksSequentially(afterEachHooks, ctx);
        } finally {
          if (!lifecycle.managed) {
            lifecycle.completedFlows.add(entry);
            const expectedRunCount = expectedRunCountFor(ctx.platform);
            if (
              lifecycle.completedFlows.size >= Math.max(1, expectedRunCount) &&
              afterAllHooks.length > 0
            ) {
              if (!lifecycle.afterAllPromise) {
                lifecycle.afterAllPromise = runHooksSequentially(afterAllHooks, ctx);
              }
              await lifecycle.afterAllPromise;
            }
          }
        }
      }
      if (threw) throw flowError;
    };

    const flowDef: FlowDefinition<T, R> = Object.assign({}, entry, {
      fn: wrappedFn,
    });
    entryByFlowDef.set(flowDef, entry);
    suiteAfterAllControllers.set(flowDef, controller);
    return flowDef;
  });
}

export namespace suite {
  export function serial<T extends string = string, R extends string = string>(
    name: string,
    define: (s: SuiteBuilder<T, R>) => void,
  ): FlowDefinition<T, R>[];
  export function serial<T extends string = string, R extends string = string>(
    name: string,
    config: Omit<SuiteConfig<R, T>, "mode">,
    define: (s: SuiteBuilder<T, R>) => void,
  ): FlowDefinition<T, R>[];
  export function serial<T extends string = string, R extends string = string>(
    name: string,
    configOrDefine: Omit<SuiteConfig<R, T>, "mode"> | ((s: SuiteBuilder<T, R>) => void),
    maybeDefine?: (s: SuiteBuilder<T, R>) => void,
  ): FlowDefinition<T, R>[] {
    if (typeof configOrDefine === "function") {
      return suite<T, R>(name, { mode: "serial" }, configOrDefine);
    }
    if (!maybeDefine) {
      throw new TypeError(`suite.serial("${name}") requires a definition callback.`);
    }
    return suite<T, R>(name, { ...configOrDefine, mode: "serial" }, maybeDefine);
  }
}
