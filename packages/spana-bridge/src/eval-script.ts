/**
 * Audited runtime JS-string evaluation boundary for `spana-bridge` inside
 * Capacitor/WebView/Electron renderers where no CDP `Runtime.evaluate` channel
 * exists. Scoped in `.oxlintrc.json` so `no-implied-eval` and
 * `no-unsafe-type-assertion` stay strictly enforced across the rest of the repo.
 */
export async function evaluateScript<T = unknown>(
  script: string,
  isFunction = false,
  args: unknown[] = [],
): Promise<T> {
  let result: unknown;
  if (isFunction) {
    const fn = new Function(`return (${script})`)();
    result = await fn(...args);
  } else {
    // Try the script as a single expression first (IIFEs and object/function
    // literals keep their value). Only fall back to treating it as a statement
    // body when the whole script does not parse as one expression, e.g.
    // `const x = 1; return x`. Matching on `/\breturn\b/` alone silently dropped
    // the result of every IIFE that returns internally.
    let runner: () => unknown;
    try {
      runner = new Function(`return (${script})`) as () => unknown;
    } catch {
      runner = new Function(`return (async () => { ${script} })()`) as () => unknown;
    }
    result = await runner();
  }
  return result as T;
}
