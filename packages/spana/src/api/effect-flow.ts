import { Effect } from "effect";
import { DriverError } from "../errors.js";
import type { PromiseApp } from "./app.js";
import { flow, type FlowConfig, type FlowContext, type FlowDefinition } from "./flow.js";

type AnyFn = (...args: never[]) => unknown;

/**
 * The promise-returning methods of `T` as Effect-returning methods.
 * Nested namespaces are transformed recursively; synchronous members are kept.
 */
export type Effectified<T> =
  T extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Effect.Effect<R, DriverError>
    : T extends AnyFn
      ? T
      : T extends object
        ? { readonly [K in keyof T]: Effectified<T[K]> }
        : T;

const proxies = new WeakMap<object, object>();

/**
 * Wrap an object so every promise-returning method returns an `Effect`
 * that fails with `DriverError` instead of rejecting.
 */
export function effectify<T extends object>(target: T): Effectified<T> {
  const cached = proxies.get(target);
  if (cached) return cached as Effectified<T>;
  const proxy = new Proxy(target, {
    get(obj, property, receiver) {
      const value = Reflect.get(obj, property, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) =>
          Effect.tryPromise({
            try: () => Promise.resolve(value.apply(obj, args)),
            catch: (error) =>
              error instanceof DriverError
                ? error
                : new DriverError({
                    message: error instanceof Error ? error.message : String(error),
                  }),
          });
      }
      if (value !== null && typeof value === "object") return effectify(value);
      return value;
    },
  });
  proxies.set(target, proxy);
  return proxy as Effectified<T>;
}

export interface EffectFlowContext<T extends string = string, R extends string = string>
  extends Omit<FlowContext<T, R>, "app"> {
  /** The flow app with every async method exposed as an `Effect`. */
  app: Effectified<PromiseApp<T, R>>;
}

export type EffectFlowFn<
  T extends string = string,
  R extends string = string,
  E = never,
> = (ctx: EffectFlowContext<T, R>) => Effect.Effect<unknown, E>;

/**
 * Define a flow whose body is an Effect program.
 *
 * Every async `app` method becomes `yield*`-able with a typed `DriverError`,
 * so `Effect.gen`, `Effect.all`, `Effect.timeout` and friends compose directly
 * with the flow API. The rest of the context, including `expect`, is unchanged.
 */
export function effectFlow<T extends string = string, R extends string = string, E = never>(
  name: string,
  fn: EffectFlowFn<T, R, E>,
): FlowDefinition<T, R>;
export function effectFlow<T extends string = string, R extends string = string, E = never>(
  name: string,
  config: FlowConfig<R>,
  fn: EffectFlowFn<T, R, E>,
): FlowDefinition<T, R>;
export function effectFlow<T extends string = string, R extends string = string, E = never>(
  name: string,
  configOrFn: FlowConfig<R> | EffectFlowFn<T, R, E>,
  maybeFn?: EffectFlowFn<T, R, E>,
): FlowDefinition<T, R> {
  const config = typeof configOrFn === "function" ? {} : configOrFn;
  const body = typeof configOrFn === "function" ? configOrFn : maybeFn!;
  return flow(name, config, async (ctx) => {
    await Effect.runPromise(body({ ...ctx, app: effectify(ctx.app) }));
  });
}
