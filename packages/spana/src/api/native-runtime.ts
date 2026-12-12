import type { StepRecorder } from "../core/step-recorder.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import type { Platform } from "../schemas/selector.js";

/**
 * What the flow runner hands to Effect-native flows (`spana-test/effect`): the raw driver and
 * shared coordinator configuration of this flow, so native operations do not go through the
 * Promise app. Kept in a registry keyed by the flow context, so it is not part of the public `FlowContext` shape.
 */
export interface NativeFlowRuntime {
  readonly driver: RawDriverService;
  readonly appId: string;
  readonly platform: Platform;
  readonly coordinatorConfig: CoordinatorConfig;
  readonly recorder?: StepRecorder;
  readonly flowBaseUrl?: string;
  /** Tell the runner which driver acted last, so failure artifacts capture it. */
  readonly onActiveDriver?: (driver: RawDriverService) => void;
}

const runtimes = new WeakMap<object, NativeFlowRuntime>();

/** Called by the flow runner for each flow context it creates. */
export function registerNativeFlowRuntime(ctx: object, runtime: NativeFlowRuntime): void {
  runtimes.set(ctx, runtime);
}

export function getNativeFlowRuntime(ctx: object): NativeFlowRuntime | undefined {
  return runtimes.get(ctx);
}

const interruptibleFlows = new WeakSet<object>();

/**
 * Mark a flow body as interruptible through `ctx.signal` (Effect bodies). On a flow timeout the
 * runner aborts the signal and waits, bounded, for such a body to finish its finalizers before it
 * captures failure artifacts or reuses the driver. Other bodies are abandoned immediately.
 */
export function markInterruptibleFlow(fn: object): void {
  interruptibleFlows.add(fn);
}

export function isInterruptibleFlow(fn: object): boolean {
  return interruptibleFlows.has(fn);
}
