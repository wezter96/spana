/**
 * Audited runtime JS-string evaluation boundary for the headless WASM driver
 * (`evaluate(scriptString)`), where no browser `Runtime.evaluate` engine exists.
 * Scoped in `.oxlintrc.json` so `no-implied-eval` stays strictly enforced everywhere else.
 */
export async function evaluateWasmExpression(
  script: string,
  ctx: { readonly exports: unknown; readonly memory: unknown },
): Promise<unknown> {
  return await new Function("wasm", "exports", "memory", `return (${script})`)(
    ctx,
    ctx.exports,
    ctx.memory,
  );
}
