import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import { resetRetryScopeWarnings, runInRetryScope, warnIfInRetryScope } from "./retry-scope.js";

afterEach(() => resetRetryScopeWarnings());

describe("retry scope warning laws", () => {
  test("warning identity is the exact retry-kind/action pair for arbitrary strings", () => {
    const warn = spyOn(console, "warn");
    try {
      fc.assert(
        fc.property(
          fc.string(),
          fc.string(),
          fc.string(),
          fc.string(),
          (firstKind, firstAction, secondKind, secondAction) => {
            resetRetryScopeWarnings();
            warn.mockClear();
            runInRetryScope(firstKind, () => warnIfInRetryScope(firstAction));
            runInRetryScope(secondKind, () => warnIfInRetryScope(secondAction));
            const samePair = firstKind === secondKind && firstAction === secondAction;
            expect(warn).toHaveBeenCalledTimes(samePair ? 1 : 2);
          },
        ),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
