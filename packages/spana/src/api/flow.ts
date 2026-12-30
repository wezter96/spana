import { ifDefined } from "../core/compact.js";
import { Data, Predicate } from "effect";
import type { BatchStepOp } from "../channels/dom-channel.js";
import type { Platform } from "../schemas/selector.js";
import type { ArtifactConfig, WebViewportConfig } from "../schemas/config.js";
import type { LaunchOptions } from "../drivers/raw-driver.js";
import type { PromiseApp } from "./app.js";
import { resolveBatchOps, type BatchInput } from "./batch.js";
import type { PromiseExpectFn } from "./expect.js";
import type { FlowAgent } from "./agent-fixture.js";
import type { Sessions } from "../core/session-manager.js";

/**
 * Thrown by runtime `ctx.skip(reason?)` / `flow.skip(reason?)` inside a flow body.
 * Caught by the runner and reported cleanly as `status: "skipped"` (not failed or passed).
 */
export class FlowSkippedError extends Data.TaggedError("FlowSkippedError")<{
  readonly reason?: string;
  readonly message: string;
}> {
  constructor(reason?: string) {
    super({
      ...ifDefined(reason, (value) => ({ reason: value })),
      message: reason ? `Flow skipped: ${reason}` : "Flow skipped",
    });
    this.name = "FlowSkippedError";
  }
}

export function isFlowSkippedError(error: unknown): error is FlowSkippedError {
  return error instanceof FlowSkippedError || Predicate.isTagged(error, "FlowSkippedError");
}

interface WhenCondition {
  /** Only run on these platforms */
  platform?: Platform | Platform[];
  /** Only run when this environment variable is set */
  env?: string;
}

export type FlowSkipCondition = boolean | (WhenCondition & { reason?: string });

interface FlowDefaults {
  waitTimeout?: number;
  pollInterval?: number;
  settleTimeout?: number;
  waitForIdleTimeout?: number;
  typingDelay?: number;
  /** Starting poll interval for adaptive backoff. Default: 50ms. */
  initialPollInterval?: number;
  /** Hierarchy cache TTL in ms. Default: 100. Set to 0 to disable. */
  hierarchyCacheTtl?: number;
}

interface FlowAnnotation {
  type: string;
  description?: string;
}

export interface FlowConfig<R extends string = string> {
  tags?: string[];
  /** Optional structured annotations included in JSON and JUnit reports. */
  annotations?: FlowAnnotation[];
  platforms?: Platform[];
  timeout?: number;
  autoLaunch?: boolean; // default true
  /**
   * Web/Electron: the page the flow starts on. Relative paths resolve against `baseUrl` /
   * `apps.web.url`; the flow launches straight there (one navigation, even with `autoLaunch: false`).
   * Ignored on native platforms.
   */
  url?: string;
  /** Per-flow launch defaults. Merged with project launchOptions and manual app.launch() calls. */
  launchOptions?: LaunchOptions<R>;
  /** Per-flow base URL overriding `apps.web.url` for relative paths in this flow. */
  baseUrl?: string;
  /** Per-flow viewport (with optional mobile/DPR/touch fields) applied before the first navigation on web. */
  viewport?: WebViewportConfig;
  /** Per-flow device pixel ratio override on web. */
  deviceScaleFactor?: number;
  /** Per-flow mobile emulation flag on web (`mobile` alias also supported in `viewport`). */
  isMobile?: boolean;
  /** Per-flow touch emulation flag on web. */
  hasTouch?: boolean;
  /** Per-flow locale applied before the first navigation on web (e.g. `"sv-SE"`). */
  locale?: string;
  /** Per-flow User-Agent override applied before the first navigation on web. */
  userAgent?: string;
  artifacts?: ArtifactConfig;
  when?: WhenCondition;
  skip?: FlowSkipCondition;
  fixme?: FlowSkipCondition;
  /** Mark this flow as expected to fail (Playwright `test.fail()`). Fails the run if the flow passes unexpectedly. */
  fail?: FlowSkipCondition;
  only?: boolean;
  retries?: number;
  /** Per-flow overrides for timing defaults. Merged with global defaults. */
  defaults?: FlowDefaults;
  /**
   * Run this flow with no other flow at the same time in this run (it changes something every
   * flow sees, such as instance-wide settings). Exclusive flows run together in one window at
   * the start of the run. Also settable by tag: `scheduling.exclusiveTags` in the config.
   */
  exclusive?: boolean;
  /**
   * Named resource locks: flows sharing a lock never run at the same time; other flows run
   * beside them. E.g. `["instance:acme"]`. Also settable by tag: `scheduling.locks`.
   */
  locks?: string[];
  /**
   * Optional worker affinity hint (e.g. `"role=admin"`). Parallel workers prefer taking queued
   * units matching their most recently completed affinity so auth/DB/persona states stay warm.
   */
  affinity?: string;
  /** Internal serial suite identifier (set by `suite.serial()` / `suite(name, { mode: "serial" })`). */
  serialGroup?: string;
}

export interface FlowContext<T extends string = string, R extends string = string> {
  app: PromiseApp<T, R>;
  expect: PromiseExpectFn<T>;
  platform: Platform;
  sessions: Sessions;
  /** Zero-based unique worker index across all workers/processes in the run (like Playwright `testInfo.workerIndex`). */
  workerIndex: number;
  /** Zero-based slot index within active parallel workers (`0..workers-1`, like Playwright `testInfo.parallelIndex`). */
  parallelIndex: number;
  /** Aborted when the runner gives up on the flow (flow timeout). Effect-native flows interrupt on it. */
  signal?: AbortSignal;
  /** First-class verified replay-cache AI agent fixture (`agent.act()`, `agent.verify()`, `agent.extract()`). */
  agent?: FlowAgent;
  /** Group related actions into a named nested step in reports and Trace Viewer. */
  step?: <A>(name: string, fn: () => Promise<A>) => Promise<A>;
  /**
   * Dynamically skip the current flow at runtime (reported cleanly as `skipped`, not failed or passed).
   * - `ctx.skip("reason")` — skip immediately with an optional reason.
   * - `ctx.skip(condition, "reason")` — skip only when `condition` is true (Playwright `test.skip` ergonomics).
   */
  skip: {
    (reason?: string): never;
    (condition: boolean, reason?: string): void;
  };
}

export type FlowFn<T extends string = string, R extends string = string> = (
  ctx: FlowContext<T, R>,
) => Promise<void>;

/** Static compiled plan executed natively by `spana-ftlc` (or via `app.batch()` fallback). */
export interface CompiledBatchPlan {
  readonly ops: readonly BatchStepOp[];
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly readyExpression?: string;
}

export interface FlowDefinition<T extends string = string, R extends string = string> {
  name: string;
  fn: FlowFn<T, R>;
  config: FlowConfig<R>;
  sourcePath?: string;
  compiledPlan?: CompiledBatchPlan;
}

// Overloads: flow(name, fn) and flow(name, config, fn)
export function flow<T extends string = string, R extends string = string>(
  name: string,
  fn: FlowFn<T, R>,
): FlowDefinition<T, R>;
export function flow<T extends string = string, R extends string = string>(
  name: string,
  config: FlowConfig<R>,
  fn: FlowFn<T, R>,
): FlowDefinition<T, R>;
export function flow<T extends string = string, R extends string = string>(
  name: string,
  configOrFn: FlowConfig<R> | FlowFn<T, R>,
  maybeFn?: FlowFn<T, R>,
): FlowDefinition<T, R> {
  if (typeof configOrFn === "function") {
    return { name, fn: configOrFn, config: {} };
  }
  if (!maybeFn) {
    throw new Error(`flow("${name}") requires a flow function`);
  }
  return { name, fn: maybeFn, config: configOrFn };
}

function modifyFlow(modifier: "skip" | "fixme" | "only" | "fail") {
  function modified<T extends string = string, R extends string = string>(
    name: string,
    fn: FlowFn<T, R>,
  ): FlowDefinition<T, R>;
  function modified<T extends string = string, R extends string = string>(
    name: string,
    config: FlowConfig<R>,
    fn: FlowFn<T, R>,
  ): FlowDefinition<T, R>;
  function modified<T extends string = string, R extends string = string>(
    name: string,
    configOrFn: FlowConfig<R> | FlowFn<T, R>,
    maybeFn?: FlowFn<T, R>,
  ) {
    if (typeof configOrFn === "function") {
      return flow(name, { [modifier]: true }, configOrFn);
    }
    if (!maybeFn) {
      throw new Error(`flow.${modifier}("${name}") requires a flow function`);
    }
    return flow(name, { ...configOrFn, [modifier]: configOrFn[modifier] ?? true }, maybeFn);
  }
  return modified;
}

function skipModifierOrRuntime<T extends string = string, R extends string = string>(
  name: string,
  fn: FlowFn<T, R>,
): FlowDefinition<T, R>;
function skipModifierOrRuntime<T extends string = string, R extends string = string>(
  name: string,
  config: FlowConfig<R>,
  fn: FlowFn<T, R>,
): FlowDefinition<T, R>;
function skipModifierOrRuntime(reason?: string): never;
function skipModifierOrRuntime(condition: boolean, reason?: string): void;
function skipModifierOrRuntime<T extends string = string, R extends string = string>(
  nameOrCondition?: string | boolean,
  configOrFnOrReason?: FlowConfig<R> | FlowFn<T, R> | string,
  maybeFn?: FlowFn<T, R>,
): FlowDefinition<T, R> | void {
  // Runtime call inside a flow body:
  //   flow.skip()
  //   flow.skip("reason")
  //   flow.skip(condition, "reason")
  if (typeof nameOrCondition === "boolean") {
    if (nameOrCondition) {
      throw new FlowSkippedError(
        typeof configOrFnOrReason === "string" ? configOrFnOrReason : undefined,
      );
    }
    return;
  }
  if (nameOrCondition === undefined || configOrFnOrReason === undefined) {
    throw new FlowSkippedError(nameOrCondition);
  }
  if (typeof configOrFnOrReason === "string") {
    throw new FlowSkippedError(configOrFnOrReason);
  }
  // Static flow definition modifier: flow.skip(name, fn) or flow.skip(name, config, fn)
  if (typeof configOrFnOrReason === "function") {
    return flow(nameOrCondition, { skip: true }, configOrFnOrReason);
  }
  if (!maybeFn) {
    throw new Error(`flow.skip("${nameOrCondition}") requires a flow function`);
  }
  return flow(
    nameOrCondition,
    { ...configOrFnOrReason, skip: configOrFnOrReason.skip ?? true },
    maybeFn,
  );
}

export namespace flow {
  export const skip = skipModifierOrRuntime;
  export const fixme = modifyFlow("fixme");
  export const only = modifyFlow("only");
  export const fail = modifyFlow("fail");

  function isBatchInput<T extends string, R extends string>(
    value: FlowConfig<R> | BatchInput<T>,
  ): value is BatchInput<T> {
    return typeof value === "function" || Array.isArray(value);
  }

  export function batch<T extends string = string, R extends string = string>(
    name: string,
    ops: BatchInput<T>,
  ): FlowDefinition<T, R>;
  export function batch<T extends string = string, R extends string = string>(
    name: string,
    config: FlowConfig<R>,
    ops: BatchInput<T>,
  ): FlowDefinition<T, R>;
  export function batch<T extends string = string, R extends string = string>(
    name: string,
    configOrOps: FlowConfig<R> | BatchInput<T>,
    maybeOps?: BatchInput<T>,
  ): FlowDefinition<T, R> {
    const config: FlowConfig<R> = isBatchInput(configOrOps) ? {} : configOrOps;
    const input: BatchInput<T> | undefined = isBatchInput(configOrOps) ? configOrOps : maybeOps;
    if (!input) {
      throw new Error(`flow.batch("${name}") requires batch steps`);
    }
    const ops = resolveBatchOps(input);
    const timeoutMs = config.defaults?.waitTimeout;
    const compiledPlan: CompiledBatchPlan = {
      ops,
      ...ifDefined(config.url, (value) => ({ url: value })),
      ...ifDefined(timeoutMs, (value) => ({ timeoutMs: value })),
    };
    return {
      name,
      config,
      compiledPlan,
      fn: async ({ app }) => {
        if (config.autoLaunch === false) await app.launch();
        await app.batch(ops, timeoutMs !== undefined ? { timeout: timeoutMs } : undefined);
      },
    };
  }
}
