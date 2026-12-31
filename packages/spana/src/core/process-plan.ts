export const DEFAULT_MAX_WORKERS_PER_PROCESS = 8;

export interface ProcessPartitionPlan {
  totalWorkers: number;
  maxWorkersPerProcess: number;
  processCount: number;
  workersPerProcess: number[];
}

/**
 * Plan how to split `totalWorkers` across OS processes.
 * - When `explicitProcesses` is set (`--processes M`), splits `totalWorkers` evenly across
 *   `min(explicitProcesses, totalWorkers)` isolated OS processes.
 * - Otherwise, up to `maxWorkersPerProcess` (default 8) runs in 1 in-process event loop,
 *   and above that splits evenly across `Math.ceil(totalWorkers / maxWorkersPerProcess)` OS processes.
 */
export function planProcessPool(
  totalWorkers: number,
  maxWorkersPerProcess: number = DEFAULT_MAX_WORKERS_PER_PROCESS,
  explicitProcesses?: number,
): ProcessPartitionPlan {
  const normalizedTotal = Math.max(1, Math.floor(totalWorkers));
  const normalizedMax = Math.max(1, Math.floor(maxWorkersPerProcess));
  const safeTotal = Number.isFinite(normalizedTotal) ? normalizedTotal : 1;
  const safeMax = Number.isFinite(normalizedMax) ? normalizedMax : DEFAULT_MAX_WORKERS_PER_PROCESS;
  const processCount =
    explicitProcesses !== undefined && explicitProcesses >= 1
      ? Math.min(Math.floor(explicitProcesses), safeTotal)
      : safeTotal <= safeMax
        ? 1
        : Math.ceil(safeTotal / safeMax);

  if (processCount <= 1) {
    return {
      totalWorkers: safeTotal,
      maxWorkersPerProcess: safeMax,
      processCount: 1,
      workersPerProcess: [safeTotal],
    };
  }

  const base = Math.floor(safeTotal / processCount);
  const remainder = safeTotal % processCount;
  const workersPerProcess = Array.from(
    { length: processCount },
    (_v, i) => base + (i < remainder ? 1 : 0),
  );

  return {
    totalWorkers: safeTotal,
    maxWorkersPerProcess: safeMax,
    processCount,
    workersPerProcess,
  };
}
