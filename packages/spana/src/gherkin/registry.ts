import { Predicate } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { ScenarioStepKeyword } from "../report/types.js";
import type { FlowContext } from "../api/flow.js";

export interface StepHandler<W = unknown> {
  keyword: ScenarioStepKeyword;
  pattern: string | RegExp;
  fn: StepFn<W>;
}

export type StepContext<W = unknown> = FlowContext & {
  state: Map<string, unknown>;
} & (W extends Record<string, unknown> ? W : {});

export type StepFn<W = unknown> = (ctx: StepContext<W>, ...args: unknown[]) => Promise<void>;

interface HookHandler<W = unknown> {
  keyword: "Before" | "After";
  tagExpression?: string;
  fn: StepFn<W>;
}

class StepRegistry {
  private steps: StepHandler[] = [];
  private hooks: HookHandler[] = [];

  registerStep(keyword: ScenarioStepKeyword, pattern: string | RegExp, fn: StepFn): void {
    const patternStr = Predicate.isRegExp(pattern) ? pattern.source : pattern;
    const existing = this.steps.find(
      (s) => (Predicate.isRegExp(s.pattern) ? s.pattern.source : s.pattern) === patternStr,
    );
    if (existing) {
      throw new Error(
        `Duplicate step definition: "${patternStr}" is already registered as a ${existing.keyword} step`,
      );
    }
    this.steps.push({ keyword, pattern, fn });
  }

  registerHook(keyword: "Before" | "After", fnOrTag: StepFn | string, maybeFn?: StepFn): void {
    if (typeof fnOrTag === "string") {
      if (!maybeFn) {
        throw new Error(`${keyword}("${fnOrTag}") requires a hook function`);
      }
      this.hooks.push({ keyword, tagExpression: fnOrTag, fn: maybeFn });
    } else {
      this.hooks.push({ keyword, fn: fnOrTag });
    }
  }

  getSteps(): readonly StepHandler[] {
    return this.steps;
  }

  getHooks(keyword: "Before" | "After"): readonly HookHandler[] {
    return this.hooks.filter((h) => h.keyword === keyword);
  }

  clear(): void {
    this.steps = [];
    this.hooks = [];
  }
}

const globalRegistryKey = Symbol.for("spana.gherkin.globalRegistry");
const existingRegistry: unknown = Reflect.get(globalThis, globalRegistryKey);
const registry = existingRegistry ?? new StepRegistry();
if (existingRegistry === undefined) Reflect.set(globalThis, globalRegistryKey, registry);

// Watch reloads evaluate step files in a fresh module graph. Keep the registry itself shared
// across those module instances so their registrations reach the host runner.
export const globalRegistry = uncheckedCast<StepRegistry>(registry);
