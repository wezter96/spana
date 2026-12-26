import { ifDefined } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { Effect, Predicate, Schema } from "effect";
import { DriverError } from "../errors.js";
import type { BrowserMouse, PromiseApp } from "./app.js";
import type { ApiRequestContext, ApiRequestOptions, ApiResponse } from "./request-context.js";
import { markInterruptibleFlow } from "./native-runtime.js";
import { flow, type FlowConfig, type FlowContext, type FlowDefinition } from "./flow.js";

/**
 * The promise-returning methods of `T` as Effect-returning methods.
 * Nested namespaces are transformed recursively; synchronous members are kept.
 */
export type Effectified<T> = T extends (...args: infer A) => infer R
  ? [R] extends [never]
    ? T
    : R extends Promise<infer U>
      ? (...args: A) => Effect.Effect<U, DriverError>
      : T
  : T extends object
    ? { readonly [K in keyof T]: Effectified<T[K]> }
    : T;

/**
 * Runtime return types are erased. Explicitly classify every member of an arbitrary
 * object: never call it speculatively to find out whether it returns a Promise.
 * Synchronous factories (and their return values) are deliberately left unchanged.
 */
export type EffectifyContract<T> = {
  readonly [K in keyof T]: T[K] extends (...args: never[]) => infer R
    ? [R] extends [never]
      ? "sync"
      : R extends Promise<infer _U>
        ? "async"
        : "sync"
    : T[K] extends object
      ? EffectifyContract<T[K]>
      : "value";
};

type SyncMethods<T> = {
  [K in keyof T]: T[K] extends (...args: never[]) => infer R
    ? [R] extends [never]
      ? K
      : R extends Promise<infer _U>
        ? never
        : K
    : never;
}[keyof T];

// Exhaustive: adding/removing a synchronous PromiseApp method is a type error here.
const appSyncMethods = {
  watch: true,
  lastNavigationStatus: true,
  onRequest: true,
  frame: true,
  getPage: true,
  cdp: true,
} satisfies Record<SyncMethods<PromiseApp>, true>;

const appNamespaces = {
  keyboard: true,
  mouse: true,
  clock: true,
  profiler: true,
  request: true,
} satisfies Record<
  {
    [K in keyof PromiseApp]: PromiseApp[K] extends (...args: never[]) => infer _R
      ? never
      : PromiseApp[K] extends object
        ? K
        : never;
  }[keyof PromiseApp],
  true
>;

export interface EffectMouse extends Omit<Effectified<BrowserMouse>, "down" | "up"> {
  down(opts?: { button?: "left" | "right" | "middle" }): Effect.Effect<void, DriverError>;
  down(
    x: number,
    y: number,
    opts?: { button?: "left" | "right" | "middle" },
  ): Effect.Effect<void, DriverError>;
  up(opts?: { button?: "left" | "right" | "middle" }): Effect.Effect<void, DriverError>;
  up(
    x: number,
    y: number,
    opts?: { button?: "left" | "right" | "middle" },
  ): Effect.Effect<void, DriverError>;
}

/** Generic method signatures cannot be reconstructed by a conditional mapped type. */
export interface EffectRequestClient extends Effectified<
  Pick<ApiRequestContext, "storageState" | "dispose">
> {
  fetch<T = unknown>(
    url: string,
    opts?: Parameters<ApiRequestContext["fetch"]>[1],
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  get<T = unknown>(
    url: string,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  head<T = unknown>(
    url: string,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  delete<T = unknown>(
    url: string,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  post<T = unknown>(
    url: string,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  post<T = unknown>(
    url: string,
    body: unknown,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  put<T = unknown>(
    url: string,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  put<T = unknown>(
    url: string,
    body: unknown,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  patch<T = unknown>(
    url: string,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
  patch<T = unknown>(
    url: string,
    body: unknown,
    opts?: ApiRequestOptions,
  ): Effect.Effect<ApiResponse<T>, DriverError>;
}

/** Compatibility view; use spana-test/effect for native operations and lifecycles. */
export interface EffectPromiseApp<
  T extends string = string,
  R extends string = string,
> extends Omit<
  Effectified<PromiseApp<T, R>>,
  "evaluate" | "waitForFunction" | "$eval" | "$$eval" | "request" | "mouse"
> {
  evaluate<Result = unknown>(
    fn: () => Result | Promise<Result>,
  ): Effect.Effect<Awaited<Result>, DriverError>;
  evaluate<Arg, Result = unknown>(
    fn: (arg: Arg) => Result | Promise<Result>,
    arg: Arg,
  ): Effect.Effect<Awaited<Result>, DriverError>;
  evaluate<Result = unknown>(
    fn: ((...args: never[]) => Result | Promise<Result>) | string,
    ...args: unknown[]
  ): Effect.Effect<Awaited<Result>, DriverError>;
  waitForFunction<Result = unknown>(
    fn: ((...args: never[]) => Result | Promise<Result>) | string,
    arg?: Parameters<PromiseApp<T, R>["waitForFunction"]>[1],
    opts?: { timeout?: number; pollInterval?: number },
  ): Effect.Effect<Awaited<Result>, DriverError>;
  $eval<Result = unknown, Arg = unknown>(
    selector: Parameters<PromiseApp<T, R>["$eval"]>[0],
    fn: (element: never, arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
    opts?: { timeout?: number },
  ): Effect.Effect<Awaited<Result>, DriverError>;
  $$eval<Result = unknown, Arg = unknown>(
    selector: Parameters<PromiseApp<T, R>["$$eval"]>[0],
    fn: (elements: never[], arg: Arg) => Result | Promise<Result>,
    arg?: Arg,
  ): Effect.Effect<Awaited<Result>, DriverError>;
  readonly request: EffectRequestClient;
  readonly mouse: EffectMouse;
}

type RuntimeContract = {
  readonly [key: PropertyKey]: "async" | "sync" | "value" | RuntimeContract;
};
type ContractMode = "async" | "sync" | "value" | RuntimeContract | undefined;
interface EffectifiedFacade {
  readonly [Symbol.toStringTag]?: string;
}
type MemberCache = Map<PropertyKey, { original: unknown; wrapped: unknown }>;

const appContract: RuntimeContract = Object.freeze({});
type Contract = RuntimeContract;
const proxies = new WeakMap<object, WeakMap<Contract, EffectifiedFacade>>();

/** Adapt a PromiseApp using its known contract, or an arbitrary object with an explicit contract. */
export function effectify<T extends string, R extends string>(
  target: PromiseApp<T, R>,
): EffectPromiseApp<T, R>;
export function effectify<T extends object>(
  target: T,
  contract: EffectifyContract<T>,
): Effectified<T>;
export function effectify(target: object, contract: Contract = appContract): object {
  return wrap(target, contract);
}

function resolveContractMode(contract: Contract, property: PropertyKey): ContractMode {
  if (contract !== appContract) {
    return contract[property];
  }
  if (Object.hasOwn(appSyncMethods, property)) {
    return "sync";
  }
  if (Object.hasOwn(appNamespaces, property)) {
    return appContract;
  }
  return "async";
}

function wrapSyncMember(
  members: MemberCache,
  target: object,
  property: PropertyKey,
  value: Function,
) {
  const previous = members.get(property);
  if (previous?.original === value) return previous.wrapped;
  const wrapped: unknown = value.bind(target);
  members.set(property, { original: value, wrapped });
  return wrapped;
}

function wrapAsyncMember(
  members: MemberCache,
  target: object,
  property: PropertyKey,
  value: Function,
) {
  const previous = members.get(property);
  if (previous?.original === value) return previous.wrapped;
  const wrapped = (...args: unknown[]) =>
    Effect.tryPromise({
      try: () => Promise.resolve(Reflect.apply(value, target, args)),
      catch: (error) =>
        Schema.is(DriverError)(error)
          ? error
          : new DriverError({
              message: Predicate.isError(error) ? error.message : String(error),
              cause: error,
            }),
    });
  members.set(property, { original: value, wrapped });
  return wrapped;
}

function isNestedNamespace(mode: ContractMode): mode is RuntimeContract {
  return mode === appContract || typeof mode === "object";
}

function resolveProxyMember(
  target: object,
  contract: Contract,
  members: MemberCache,
  property: PropertyKey,
) {
  if (property === "then") return undefined;
  const value: unknown = Reflect.get(target, property, target);
  const mode = resolveContractMode(contract, property);
  if (mode === "sync" || mode === "value" || mode === undefined) {
    return typeof value === "function" ? wrapSyncMember(members, target, property, value) : value;
  }
  if (typeof value === "function") {
    return wrapAsyncMember(members, target, property, value);
  }
  if (value !== null && typeof value === "object" && isNestedNamespace(mode)) {
    return wrap(value, mode);
  }
  return value;
}

function wrap(target: object, contract: Contract): EffectifiedFacade {
  const cached = proxies.get(target)?.get(contract);
  if (cached) return cached;
  const members: MemberCache = new Map();
  // Use a facade, so wrapping a frozen namespace does not violate Proxy invariants.
  const proxy = new Proxy<EffectifiedFacade>(
    {},
    {
      ownKeys: () => Reflect.ownKeys(target),
      has: (_facade, property) => Reflect.has(target, property),
      getOwnPropertyDescriptor(_facade, property) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
        return descriptor ? { ...descriptor, configurable: true } : undefined;
      },
      get: (_facade, property) => resolveProxyMember(target, contract, members, property),
    },
  );
  const byContract = proxies.get(target) ?? new WeakMap<Contract, EffectifiedFacade>();
  byContract.set(contract, proxy);
  proxies.set(target, byContract);
  return proxy;
}

export interface EffectFlowContext<
  T extends string = string,
  R extends string = string,
> extends Omit<FlowContext<T, R>, "app"> {
  /** The flow app with every async method exposed as an `Effect`. */
  app: EffectPromiseApp<T, R>;
}

export type EffectFlowFn<T extends string = string, R extends string = string, E = never> = (
  ctx: EffectFlowContext<T, R>,
) => Effect.Effect<unknown, E>;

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
  const body = typeof configOrFn === "function" ? configOrFn : maybeFn;
  if (!body) {
    throw new TypeError(`effectFlow("${name}") requires a flow body.`);
  }
  const definition = flow<T, R>(name, config, async (ctx) => {
    // A runner timeout aborts the signal, interrupting the body (its finalizers run).
    await runEffectPromise(body({ ...ctx, app: effectify(ctx.app) }), {
      ...ifDefined(ctx.signal, (defined) => ({ signal: defined })),
    });
  });
  markInterruptibleFlow(definition.fn);
  return definition;
}
