import type { FlowContext } from "../api/flow.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

export interface WorldDefinition<S extends object, M extends object> {
  create: () => S;
  methods?: (ctx: FlowContext & { state: Map<string, unknown> } & S) => M;
}

export interface WorldFactory<S extends object = object, M extends object = object> {
  /** Create a fresh world instance for a scenario run. */
  instantiate(flowCtx: FlowContext, state: Map<string, unknown>): S & M;
}

const worldFactoryKey = Symbol.for("spana.gherkin.worldFactory");

export function defineWorld<S extends object, M extends object = object>(
  definition: WorldDefinition<S, M>,
): WorldFactory<S, M>;
export function defineWorld(definition: WorldDefinition<object, object>): WorldFactory {
  const factory: WorldFactory = {
    instantiate(flowCtx, state) {
      const worldState = definition.create();
      // Build a single shared object so methods can mutate state properties directly
      const combined = Object.assign({}, flowCtx, { state }, worldState);
      if (definition.methods) {
        Object.assign(combined, definition.methods(combined));
      }
      return combined;
    },
  };
  Reflect.set(globalThis, worldFactoryKey, factory);
  return factory;
}

export function getWorldFactory(): WorldFactory | undefined {
  return uncheckedCast<WorldFactory | undefined>(Reflect.get(globalThis, worldFactoryKey));
}

export function clearWorldFactory(): void {
  Reflect.deleteProperty(globalThis, worldFactoryKey);
}
