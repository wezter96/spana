import { Predicate } from "effect";
import { ifTruthy, optionalItems } from "./compact.js";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import type { TestResult } from "./engine.js";
import { asOptBoolean, asOptString, isRecord } from "./type-guards.js";
import type { Platform } from "../schemas/selector.js";
import { missingResults, warnMissing } from "./result-invariant.js";
import { createWorkScheduler, ScheduleLocks, type UnitClaim } from "./scheduling.js";

export const DEFAULT_MAX_WORKERS_PER_PROCESS = 8;

export interface ProcessPartitionPlan {
  totalWorkers: number;
  maxWorkersPerProcess: number;
  processCount: number;
  workersPerProcess: number[];
}

export interface SharedFlowQueueServer {
  /** Local loopback HTTP URL (e.g. `http://127.0.0.1:54321`) passed to child processes via `SPANA_QUEUE_URL`. */
  url: string;
  /** Number of unclaimed flows left in the queue. */
  remaining(): number;
  /** Flow names claimed by the worker process that sent `x-spana-claimant: <id>`. */
  claims(claimant: string | number): string[];
  /** Give back every unit a worker process still holds (it exited or crashed). */
  releaseClaimant(claimant: string | number): void;
  /** Shut down the loopback queue server cleanly. */
  close(): Promise<void>;
}

export interface SharedFlowQueueOptions {
  /** Scheduling claim of a unit (exclusive / locks / slots). Without it nothing is constrained. */
  claimOf?: (flowNames: string[]) => UnitClaim;
  /** The run's shared locks, when other pools run at the same time. */
  locks?: ScheduleLocks;
  /** How long one `/claim` waits for a conflicting unit to become free before answering `wait`. */
  longPollMs?: number;
}

/**
 * Start a lightweight local HTTP work-stealing queue serving an already-ordered
 * (longest-first) list of flow names or indivisible serial-group work units to
 * `M` isolated OS worker processes.
 * Eliminates static `--shard` tail stragglers when running `spana test --workers N --processes M`.
 *
 * The queue owns the run's locks: a claim answers with a unit that conflicts with nothing any
 * process runs (or `wait`), and a lease id the worker returns (`x-spana-done` on its next claim,
 * or `/release`) when the unit is finished. A process that exits gives back what it held.
 */
export async function startSharedFlowQueueServer(
  orderedItems: Array<string | string[]>,
  options: SharedFlowQueueOptions = {},
): Promise<SharedFlowQueueServer> {
  const queue: string[][] = orderedItems
    .map((item) => (Array.isArray(item) ? [...item] : [item]))
    .filter((unit) => unit.length > 0);
  const locks = options.locks ?? new ScheduleLocks();
  const scheduler = createWorkScheduler(queue, {
    claimOf: options.claimOf ?? (() => ({})),
    locks,
    weightOf: (unit) => unit.length,
  });
  const longPollMs = options.longPollMs ?? 2000;
  const claimsByClaimant = new Map<string, string[]>();
  const leases = new Map<string, { release: () => void; claimant?: string }>();
  let nextLease = 1;
  let closed = false;

  const releaseLease = (id: string | undefined) => {
    if (!id) return;
    const lease = leases.get(id);
    if (!lease) return;
    leases.delete(id);
    lease.release();
  };

  const claimWithin = async (deadline: number) => {
    while (true) {
      if (closed) return null;
      const r = scheduler.tryNext();
      if (r !== "wait") return r;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return "wait" as const;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        locks.changed(),
        new Promise((wake) => (timer = setTimeout(wake, remaining))),
      ]);
      if (timer) clearTimeout(timer);
    }
  };

  const server = createServer((req, res) => {
    const header = (name: string) => {
      const v = req.headers[name];
      return typeof v === "string" ? v : undefined;
    };
    if (req.url === "/release" && req.method === "POST") {
      releaseLease(header("x-spana-done"));
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/claim" && (req.method === "POST" || req.method === "GET")) {
      releaseLease(header("x-spana-done"));
      const claimant = header("x-spana-claimant");
      void claimWithin(Date.now() + longPollMs).then((r) => {
        let body: Record<string, unknown>;
        if (r === "wait") {
          body = { flowName: null, flowNames: null, wait: true };
        } else if (r === null) {
          body = { flowName: null, flowNames: null };
        } else {
          const leaseId = String(nextLease++);
          leases.set(leaseId, {
            release: () => r.release(),
            ...ifTruthy(claimant, (v) => ({ claimant: v })),
          });
          if (claimant) {
            const list = claimsByClaimant.get(claimant) ?? [];
            list.push(...r.unit);
            claimsByClaimant.set(claimant, list);
          }
          body = { flowName: r.unit[0] ?? null, flowNames: r.unit, leaseId };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Shared flow queue server failed to bind a TCP port");
  }
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    remaining: () => scheduler.remaining(),
    claims: (claimant) => [...optionalItems(claimsByClaimant.get(String(claimant)))],
    releaseClaimant: (claimant) => {
      for (const [id, lease] of leases) {
        if (lease.claimant === String(claimant)) releaseLease(id);
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        closed = true;
        scheduler.close();
        for (const id of leases.keys()) releaseLease(id);
        server.close(() => resolve());
      }),
  };
}

/** Client helper for a worker process to claim the next flow name from `SPANA_QUEUE_URL`. */
function claimHeaders(): Record<string, string> {
  const claimant = process.env["SPANA_QUEUE_CLAIMANT"];
  return claimant ? { "x-spana-claimant": claimant } : {};
}

export function createRemoteFlowClaimer(queueUrl: string): () => Promise<string | null> {
  const claim = createRemoteWorkUnitClaimer(queueUrl);
  let previous: string[] | undefined;
  return async () => {
    const names = await claim(previous);
    previous = names ?? undefined;
    return names?.[0] ?? null;
  };
}

export interface RemoteWorkUnitClaimer {
  /**
   * Claim the next indivisible work unit (single flow or serial group). Pass the unit this
   * worker just finished so the queue releases its locks in the same request. Waits while every
   * remaining unit conflicts with one running elsewhere; `null` when the queue is empty.
   */
  (finished?: string[]): Promise<string[] | null>;
  /** Give back a claimed unit without claiming another (the worker stops). */
  release(unit: string[]): Promise<void>;
}

/** Client helper for a worker process to claim the next indivisible work unit (single flow or serial group) from `SPANA_QUEUE_URL`. */
export function createRemoteWorkUnitClaimer(queueUrl: string): RemoteWorkUnitClaimer {
  const base = queueUrl.replace(/\/+$/, "");
  const leaseOf = new WeakMap<string[], string>();
  const doneHeader = (unit?: string[]): Record<string, string> => {
    const id = unit ? leaseOf.get(unit) : undefined;
    return id ? { "x-spana-done": id } : {};
  };
  const claim = async (finished?: string[]): Promise<string[] | null> => {
    let done = doneHeader(finished);
    while (true) {
      const res = await fetch(`${base}/claim`, {
        method: "POST",
        headers: { ...claimHeaders(), ...done },
      });
      done = {};
      if (!res.ok) return null;
      const rawData: unknown = await res.json();
      const data = isRecord(rawData) ? rawData : {};
      if (asOptBoolean(data["wait"])) continue;
      const rawFlowNames = Array.isArray(data["flowNames"])
        ? data["flowNames"].filter((n): n is string => typeof n === "string")
        : undefined;
      const flowName = asOptString(data["flowName"]);
      let unit: string[] | null = null;
      if (rawFlowNames && rawFlowNames.length > 0) unit = rawFlowNames;
      else if (flowName !== undefined) unit = [flowName];
      const leaseId = asOptString(data["leaseId"]);
      if (unit && leaseId) leaseOf.set(unit, leaseId);
      return unit;
    }
  };
  return Object.assign(claim, {
    release: async (unit: string[]) => {
      const headers = doneHeader(unit);
      if (!headers["x-spana-done"]) return;
      leaseOf.delete(unit);
      await fetch(`${base}/release`, { method: "POST", headers }).catch(() => {});
    },
  });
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
  const safeTotal = Math.max(1, Math.floor(totalWorkers));
  const safeMax = Math.max(1, Math.floor(maxWorkersPerProcess));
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

/**
 * Partition flows across `processCount` buckets using Longest-Processing-Time-First (LPT)
 * bin packing when `durationHintsMs` are available so every child process finishes together.
 */
export function partitionFlowsAcrossProcesses<T>(
  items: T[],
  processCount: number,
  options?: {
    durationHintsMs?: Record<string, number>;
    getName?: (item: T) => string;
  },
): T[][] {
  const count = Math.max(1, Math.min(Math.floor(processCount), Math.max(1, items.length)));
  if (count === 1 || items.length === 0) {
    return items.length === 0 ? [] : [items];
  }

  const hints = options?.durationHintsMs;
  const getName = options?.getName;
  const known = hints ? Object.values(hints).filter((v) => typeof v === "number" && v > 0) : [];
  const defaultWeight = known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : 1000;

  const indexed = items.map((item, idx) => ({
    item,
    idx,
    weight: hints && getName ? (hints[getName(item)] ?? defaultWeight) : 1000,
  }));

  const ordered =
    hints && getName && Object.keys(hints).length > 0
      ? indexed.toSorted((a, b) => b.weight - a.weight || a.idx - b.idx)
      : indexed;

  const loads = Array.from({ length: count }, () => 0);
  const buckets: Array<Array<{ item: T; idx: number }>> = Array.from({ length: count }, () => []);

  for (const entry of ordered) {
    let best = 0;
    for (let i = 1; i < count; i++) {
      if ((loads[i] ?? 0) < (loads[best] ?? 0)) best = i;
    }
    loads[best] = (loads[best] ?? 0) + entry.weight;
    buckets[best]?.push({ item: entry.item, idx: entry.idx });
  }

  return buckets
    .map((bucket) => bucket.toSorted((a, b) => a.idx - b.idx).map((e) => e.item))
    .filter((b) => b.length > 0);
}

export interface ProcessShardCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Working directory of the child (the parent run's `cwd`, so it finds the same config and flows). */
  cwd?: string;
  reportJsonPath: string;
}

export interface ProcessShardOutcome {
  shardIndex: number;
  workerCount: number;
  exitCode: number | null;
  durationMs: number;
  results: TestResult[];
  error?: string;
}

export interface MultiProcessPoolOptions {
  totalWorkers: number;
  maxWorkersPerProcess?: number;
  /** Explicit OS process count (`--processes M`). */
  processes?: number;
  buildShardCommand: (
    shardIndex: number,
    shardTotal: number,
    workerCount: number,
  ) => ProcessShardCommand;
  spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  readReportFn?: (reportJsonPath: string) => TestResult[] | Promise<TestResult[]>;
  cleanupReportFiles?: boolean;
  /** The shared queue the processes claim from; lets the pool name which process lost a flow. */
  queue?: SharedFlowQueueServer;
  /** Every flow name queued for this pool; each must come back with a result. */
  expectedFlowNames?: string[];
  /** Platform for results synthesized for flows that came back with none. Default: web. */
  platform?: Platform;
}

export interface MultiProcessPoolResult {
  results: TestResult[];
  totalDurationMs: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  processCount: number;
  processResults: ProcessShardOutcome[];
}

/**
 * Persist a worker child's `TestResult[]` to `SPANA_WORKER_REPORT_PATH` so the
 * parent multi-process pool can aggregate results across `--processes M` children.
 */
export async function writeWorkerProcessReport(
  results: TestResult[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const reportPath = env["SPANA_WORKER_REPORT_PATH"];
  if (!reportPath) return null;
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify({ results }, null, 2), "utf8");
  return reportPath;
}

export async function defaultReadJsonReport(reportJsonPath: string): Promise<TestResult[]> {
  let content: string;
  try {
    content = await readFile(reportJsonPath, "utf8");
  } catch {
    return [];
  }
  const raw: unknown = JSON.parse(content);
  if (!isRecord(raw) || !Array.isArray(raw["results"])) return [];
  return raw["results"].filter(
    (entry): entry is TestResult =>
      isRecord(entry) &&
      typeof entry["name"] === "string" &&
      typeof entry["platform"] === "string" &&
      typeof entry["status"] === "string" &&
      typeof entry["durationMs"] === "number",
  );
}

/**
 * Execute a high-concurrency suite (16–32+ workers) across multiple OS worker processes,
 * each running up to `maxWorkersPerProcess` in-process workers with its own JS heap & event loop.
 */
export async function runMultiProcessPool(
  options: MultiProcessPoolOptions,
): Promise<MultiProcessPoolResult> {
  const plan = planProcessPool(
    options.totalWorkers,
    options.maxWorkersPerProcess,
    options.processes,
  );
  const spawnFn = options.spawnFn ?? spawn;
  const readReport = options.readReportFn ?? defaultReadJsonReport;
  const shouldCleanup = options.cleanupReportFiles !== false;
  const startedAt = Date.now();

  const processResults = await Promise.all(
    plan.workersPerProcess.map(async (workerCount, shardIdx): Promise<ProcessShardOutcome> => {
      const shardStart = Date.now();
      const spec = options.buildShardCommand(shardIdx + 1, plan.processCount, workerCount);

      let exitCode: number | null = null;
      let spawnError: string | undefined;

      try {
        exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawnFn(spec.command, spec.args, {
            env: { ...process.env, ...spec.env, SPANA_QUEUE_CLAIMANT: String(shardIdx + 1) },
            stdio: "inherit",
            ...ifTruthy(spec.cwd, (v) => ({ cwd: v })),
          });
          child.on("error", reject);
          child.on("close", (code) => resolve(code));
        }).finally(() => {
          // The process is gone: give back any unit (and its locks) it still held.
          options.queue?.releaseClaimant(shardIdx + 1);
        });
      } catch (err) {
        spawnError = Predicate.isError(err) ? err.message : String(err);
      }

      let shardResults: TestResult[] = [];
      try {
        shardResults = await readReport(spec.reportJsonPath);
      } catch (err) {
        if (!spawnError) {
          spawnError = `Failed to parse shard ${shardIdx + 1} report: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      if (shouldCleanup) {
        try {
          await unlink(spec.reportJsonPath);
        } catch {
          // ignore cleanup failure
        }
      }

      if (exitCode !== 0 && shardResults.length === 0 && !options.expectedFlowNames) {
        shardResults.push({
          name: `worker-process-${shardIdx + 1}`,
          platform: "web",
          status: "failed",
          durationMs: Date.now() - shardStart,
          error: {
            category: "driver-error",
            message:
              spawnError ??
              `Worker process ${shardIdx + 1} exited with code ${exitCode ?? "unknown"}`,
          },
        });
      }

      return {
        shardIndex: shardIdx + 1,
        workerCount,
        exitCode,
        durationMs: Date.now() - shardStart,
        results: shardResults,
        ...ifTruthy(spawnError, (val) => ({ error: val })),
      };
    }),
  );

  const results = processResults.flatMap((p) => p.results);

  // Invariant: every queued flow has a result. A flow a process claimed and never reported
  // (it crashed, was killed, or its report was lost) fails with that process's exit reason.
  if (options.expectedFlowNames) {
    const platform = options.platform ?? "web";
    const claimantOf = new Map<string, ProcessShardOutcome>();
    for (const outcome of processResults) {
      for (const name of options.queue?.claims(outcome.shardIndex) ?? []) {
        claimantOf.set(name, outcome);
      }
    }
    // Match by name: a child may report a flow on another platform than the parent assumes.
    const reported = new Set(results.map((r) => r.name));
    const missing = missingResults(
      options.expectedFlowNames
        .filter((name) => !reported.has(name))
        .map((name) => ({ flow: { name, config: {} }, platform })),
      [],
      (flow) => {
        const owner = claimantOf.get(flow.name);
        if (!owner) {
          return options.queue && options.queue.remaining() > 0
            ? "no worker process claimed it before they all stopped"
            : "no worker process reported it";
        }
        const how = owner.error
          ? `failed: ${owner.error}`
          : `exited with code ${owner.exitCode ?? "unknown"}`;
        return `worker process ${owner.shardIndex} ${how} before reporting a result for it`;
      },
    );
    warnMissing("multi-process run", missing);
    results.push(...missing);
  }

  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const flaky = results.filter((r) => r.flaky).length;

  return {
    results,
    totalDurationMs: Date.now() - startedAt,
    passed,
    failed,
    skipped,
    flaky,
    processCount: plan.processCount,
    processResults,
  };
}
