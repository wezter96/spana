import { AsyncLocalStorage } from "node:async_hooks";

// Tracks "we are inside expect(fn).toPass()": its callback runs again on each failed attempt,
// so a tap inside it can be applied twice (the first tap worked, the check was early).

const scope = new AsyncLocalStorage<string>();
const warned = new Set<string>();

/** Run `fn` marked as the body of a retry block (`expect(fn).toPass()`). */
export function runInRetryScope<T>(kind: string, fn: () => T): T {
  return scope.run(kind, fn);
}

/** Warn (once per action and retry kind per process) when an action runs in a retry block. */
export function warnIfInRetryScope(action: string): void {
  const kind = scope.getStore();
  if (kind === undefined) return;
  const key = JSON.stringify([kind, action]);
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(
    `spana: app.${action}() runs inside ${kind}. ${kind} runs its callback again after each failed check, ` +
      `so if the first ${action} worked but the check ran too early, the retry runs it again ` +
      `(a wizard skips a step, an item is added twice). Run app.${action}() once before ${kind} and ` +
      `keep only the check inside it; the check already waits.`,
  );
}

/** Test hook: forget which warnings were printed. */
export function resetRetryScopeWarnings(): void {
  warned.clear();
}
