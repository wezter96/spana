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
    const runner = /\breturn\b/.test(script)
      ? new Function(`return (async () => { ${script} })()`)
      : new Function(`return (${script})`);
    result = await runner();
  }
  return result as T;
}
