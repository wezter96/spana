import { Predicate } from "effect";
import {
  CucumberExpression,
  RegularExpression,
  ParameterTypeRegistry,
} from "@cucumber/cucumber-expressions";
import type { StepHandler } from "./registry.js";

export interface MatchResult {
  handler: StepHandler;
  args: unknown[];
}

export function createStepMatcher(steps: readonly StepHandler[]) {
  const parameterTypeRegistry = new ParameterTypeRegistry();

  const compiled = steps.map((handler) => {
    if (Predicate.isRegExp(handler.pattern)) {
      const regex = new RegExp(handler.pattern.source, handler.pattern.flags);
      return {
        handler,
        regex,
        expression: new RegularExpression(regex, parameterTypeRegistry),
      };
    }
    return {
      handler,
      regex: undefined,
      expression: new CucumberExpression(handler.pattern, parameterTypeRegistry),
    };
  });

  return {
    match(text: string): MatchResult | undefined {
      const matches: { handler: StepHandler; args: unknown[] }[] = [];

      for (const { handler, regex, expression } of compiled) {
        if (regex) regex.lastIndex = 0;
        const result = expression.match(text);
        if (result) {
          matches.push({
            handler,
            args: result.map((arg) => arg.getValue(null)),
          });
        }
      }

      if (matches.length > 1) {
        const patterns = matches.map((m) => `  "${m.handler.pattern}"`).join("\n");
        throw new Error(`Ambiguous step definition for "${text}". Matches:\n${patterns}`);
      }

      return matches[0];
    },
  };
}
