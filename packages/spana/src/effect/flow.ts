import { Context, Deferred, Effect, Layer, ManagedRuntime, type Scope } from "effect";
import { getNativeFlowRuntime, markInterruptibleFlow } from "../api/native-runtime.js";
import {
  flow as defineFlow,
  FlowSkippedError,
  type FlowConfig,
  type FlowDefinition,
} from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";
import { HandlerFailures, type HandlerError } from "./handler-context.js";
import { driverSessionLayer, validateMaxConcurrentActions, type AppSession } from "./session.js";

/** Metadata of the running flow. */
export interface FlowInfoShape {
  readonly name: string;
  readonly platform: Platform;
  readonly workerIndex: number;
  readonly parallelIndex: number;
}

export class FlowInfo extends Context.Service<FlowInfo, FlowInfoShape>()(
  "spana-test/effect/FlowInfo",
) {}

/** Services every native flow body may require. */
export type FlowServices = AppSession | FlowInfo | Scope.Scope;

/** Skip the running flow (reported as skipped, not failed). */
export const skipFlow = (reason?: string): Effect.Effect<never> =>
  Effect.die(new FlowSkippedError(reason)).pipe(Effect.withSpan("Spana.skipFlow"));

/**
 * Run a flow body in its own scope, failing it with the first failure of a scoped route or dialog
 * handler registered inside it (the body is then interrupted and its finalizers run).
 */
function withHandlerFailures<E, R>(
  body: Effect.Effect<unknown, E, R>,
): Effect.Effect<void, E | HandlerError, Exclude<R, Scope.Scope>> {
  return Effect.gen(function* () {
    const failures = yield* Deferred.make<never, HandlerError>();
    return yield* Effect.scoped(
      Effect.raceFirst(Effect.asVoid(body), Deferred.await(failures)).pipe(
        Effect.provideService(HandlerFailures, failures),
      ),
    );
  });
}

/**
 * Flow configuration. Custom services are injected the Effect way, inside the body:
 * `body.pipe(Effect.provide(MyServiceLayer))`; such layers may themselves require `AppSession`.
 */
export interface NativeFlowConfig<R extends string = string> extends FlowConfig<R> {
  /** Operations allowed at once against the flow's session. Default 1 (serialized). */
  readonly maxConcurrentActions?: number;
}

/**
 * Define a flow whose body is an Effect program over native operations. The runner provides
 * `AppSession` (the flow's driver, coordinator and report recorder), `FlowInfo` and a `Scope`
 * that closes when the body ends; a runner timeout interrupts the body, running its finalizers.
 * A failing scoped `route`/`onDialog` handler fails the flow with its `RouteHandlerError` /
 * `DialogHandlerError`.
 */
export function flow<E>(
  name: string,
  body: Effect.Effect<unknown, E, FlowServices>,
): FlowDefinition;
export function flow<E, R extends string = string>(
  name: string,
  config: NativeFlowConfig<R>,
  body: Effect.Effect<unknown, E, FlowServices>,
): FlowDefinition<string, R>;
export function flow<E>(
  name: string,
  configOrBody: NativeFlowConfig | Effect.Effect<unknown, E, FlowServices>,
  maybeBody?: Effect.Effect<unknown, E, FlowServices>,
): FlowDefinition {
  const isBody = Effect.isEffect(configOrBody);
  const { maxConcurrentActions, ...config }: NativeFlowConfig = isBody ? {} : configOrBody;
  const body = isBody ? configOrBody : maybeBody;
  if (!body) throw new TypeError(`flow("${name}") needs an Effect body`);
  validateMaxConcurrentActions(maxConcurrentActions);
  const definition = defineFlow(name, config, async (ctx) => {
    const runtime = getNativeFlowRuntime(ctx);
    if (!runtime) {
      throw new TypeError(
        `spana-test/effect flow("${name}") must be run by the spana flow runner (no native runtime on its context)`,
      );
    }
    const services = Layer.merge(
      driverSessionLayer(runtime.driver, {
        appId: runtime.appId,
        platform: runtime.platform,
        coordinator: runtime.coordinatorConfig,
        recorder: runtime.recorder,
        baseUrl: runtime.flowBaseUrl,
        maxConcurrentActions,
        onActiveDriver: runtime.onActiveDriver,
      }),
      Layer.succeed(
        FlowInfo,
        FlowInfo.of({
          name,
          platform: ctx.platform,
          workerIndex: ctx.workerIndex,
          parallelIndex: ctx.parallelIndex,
        }),
      ),
    );
    // The flow is the composition root: one runtime per flow, disposed when the body ends.
    const flowRuntime = ManagedRuntime.make(services);
    try {
      await flowRuntime.runPromise(withHandlerFailures(body), { signal: ctx.signal });
    } finally {
      await flowRuntime.dispose();
    }
  });
  markInterruptibleFlow(definition.fn);
  return definition;
}
