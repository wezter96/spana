import type { ProvConfig, WorkerHookContext } from "../schemas/config.js";

export type { WorkerHookContext };

/** Total workers of the run: the parent passes it to worker processes in `SPANA_WORKER_COUNT`. */
export function runWorkerCount(localWorkers: number): number {
  const raw = process.env.SPANA_WORKER_COUNT?.trim() ?? "";
  if (!/^\+?\d+$/.test(raw)) return localWorkers;
  const fromEnv = Number(raw);
  return Number.isSafeInteger(fromEnv) && fromEnv > 0 ? fromEnv : localWorkers;
}

/**
 * `hooks.beforeWorker` / `hooks.afterWorker` for one worker: `start()` runs `beforeWorker` once,
 * before the worker's first flow; `finish()` runs `afterWorker` if the worker started.
 * A failing `beforeWorker` throws `beforeWorker hook failed: …` (the worker then stops taking
 * flows); a failing `afterWorker` is a warning.
 */
export function createWorkerHooks(hooks: ProvConfig["hooks"] | undefined, ctx: WorkerHookContext) {
  let state: "idle" | "started" | "failed" = "idle";
  let startPromise: Promise<void> | undefined;
  let finishPromise: Promise<void> | undefined;
  return {
    get started() {
      return state === "started";
    },
    async start(): Promise<void> {
      if (state === "started") return;
      if (state === "failed") {
        const failure = new Error("beforeWorker hook failed earlier for this worker");
        failure.name = "WorkerHookError";
        throw failure;
      }
      startPromise ??= (async () => {
        try {
          await hooks?.beforeWorker?.(ctx);
          state = "started";
        } catch (error) {
          state = "failed";
          const failure = new Error(
            `beforeWorker hook failed (worker ${ctx.workerIndex}${ctx.project ? `, project ${ctx.project}` : ""}): ${error instanceof Error ? error.message : String(error)}`,
          );
          failure.name = "WorkerHookError";
          throw failure;
        }
      })();
      await startPromise;
    },
    async finish(): Promise<void> {
      if (state === "idle" && startPromise) await startPromise.catch(() => {});
      if (state !== "started" || !hooks?.afterWorker) return;
      const hookOwner = hooks;
      finishPromise ??= (async () => {
        try {
          if (hookOwner.afterWorker) await hookOwner.afterWorker(ctx);
        } catch (error) {
          console.warn(
            `afterWorker hook failed (worker ${ctx.workerIndex}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })();
      await finishPromise;
    },
  };
}
