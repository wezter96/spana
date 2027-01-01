import { Option, Predicate, Schema } from "effect";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { Platform } from "../schemas/selector.js";
import { ifDefined, ifTruthy, optionalItems } from "./compact.js";
import type { TestResult } from "./engine.js";
import { planProcessPool, type ProcessPartitionPlan } from "./process-plan.js";
import { trackLiveProcess, untrackLiveProcess } from "./live-processes.js";
import { missingResults, warnMissing } from "./result-invariant.js";
import { createWorkScheduler, ScheduleLocks, type UnitClaim } from "./scheduling.js";
import { asOptString, isRecord } from "./type-guards.js";

export interface SharedFlowQueueServer {
  /** Loopback URL with the run's secret in its path, passed to child processes via `SPANA_QUEUE_URL`. */
  url: string;
  /** Number of unclaimed flows left in the queue. */
  remaining(): number;
  /** Flow names claimed by the worker process that sent `x-spana-claimant: <id>`. */
  claims(claimant: string | number): string[];
  /** Give back every unit a worker process still holds: it crashed, so each counts as a failure. */
  releaseClaimant(claimant: string | number): void;
  /** Whether the run's failures reached `bail`: no process gets another flow. */
  bailed(): boolean;
  /** What the worker process that sent `x-spana-claimant: <id>` did with its time so far. */
  stats(claimant: string | number): QueueClaimantStats;
  /** Shut down the loopback queue server cleanly. */
  close(): Promise<void>;
}

interface QueueClaimantStats {
  /** Time its workers waited for the queue to answer, e.g. on a lock another process held. */
  waitMs: number;
  /** Time its workers held a unit, i.e. ran flows. Workers add up. */
  busyMs: number;
}

export interface SharedFlowQueueOptions {
  /** Stop handing out flows once this many failed across all processes (`--bail`). */
  bail?: number | undefined;
  /** Scheduling claim of a unit (exclusive / locks / slots). Without it nothing is constrained. */
  claimOf?: (flowNames: string[]) => UnitClaim;
  /** The run's shared locks, when other pools run at the same time. */
  locks?: ScheduleLocks;
  /** How long one `/claim` waits for a conflicting unit to become free before answering `wait`. */
  longPollMs?: number;
  /** Optional map of flow name -> affinity hint for cross-process worker affinity. */
  affinityByFlow?: ReadonlyMap<string, string>;
}

interface ClaimResponseBody {
  flowName: string | null;
  flowNames: string[] | null;
  wait?: true;
  /** The run reached its `--bail` limit; the rest of the queue is not run. */
  bailed?: true;
  leaseId?: string;
}

const ClaimPayloadFromJson = Schema.fromJsonString(
  Schema.Struct({
    wait: Schema.optional(Schema.Boolean),
    flowNames: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    flowName: Schema.optional(Schema.NullOr(Schema.String)),
    leaseId: Schema.optional(Schema.String),
  }),
);

const JsonFromString = Schema.fromJsonString(Schema.Json);

function normalizeQueueUnits(orderedItems: ReadonlyArray<string | string[]>): string[][] {
  const queue: string[][] = [];
  for (const item of orderedItems) {
    const unit = Array.isArray(item) ? [...item] : [item];
    if (unit.length > 0) queue.push(unit);
  }
  return queue;
}

function readRequestHeader(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(isRecord(parsed) ? parsed : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

type SnapshotAcquireReply = { status: "create" } | { status: "hit"; snapshot: unknown };

/**
 * Cross-process `app.snapshot()` store for `--processes M`: the first worker to ask for a key
 * creates the snapshot, the others wait for it and restore it instead of running setup again.
 * A creator that exits without `put`/`fail` is failed when its claimant is released.
 */
function createSharedSnapshotStore() {
  const saved = new Map<string, unknown>();
  const inFlight = new Map<
    string,
    { promise: Promise<void>; resolve: () => void; claimant?: string }
  >();
  const releasedClaimants = new Set<string>();
  let closed = false;
  const settle = (key: string) => {
    const wait = inFlight.get(key);
    inFlight.delete(key);
    wait?.resolve();
  };
  const acquire = async (key: string, claimant?: string): Promise<SnapshotAcquireReply> => {
    for (;;) {
      if (closed) return { status: "create" };
      if (saved.has(key)) return { status: "hit", snapshot: saved.get(key) };
      const wait = inFlight.get(key);
      if (!wait) {
        if (claimant !== undefined && releasedClaimants.has(claimant)) return { status: "create" };
        let resolve = () => {};
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        inFlight.set(key, {
          promise,
          resolve,
          ...ifTruthy(claimant, (value) => ({ claimant: value })),
        });
        return { status: "create" };
      }
      await wait.promise;
    }
  };
  const handle = async (route: string, req: IncomingMessage, res: ServerResponse) => {
    const body = await readJsonBody(req);
    const key = asOptString(body["key"]);
    if (key === undefined) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "create" }));
      return;
    }
    if (route === "acquire") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(await acquire(key, readRequestHeader(req, "x-spana-claimant"))));
      return;
    }
    if (route === "put" && body["snapshot"] !== undefined) saved.set(key, body["snapshot"]);
    if (route === "delete") saved.delete(key);
    settle(key);
    res.writeHead(204);
    res.end();
  };
  const releaseClaimant = (claimant: string) => {
    releasedClaimants.add(claimant);
    for (const [key, wait] of inFlight) {
      if (wait.claimant === claimant) settle(key);
    }
  };
  const close = () => {
    closed = true;
    for (const key of inFlight.keys()) settle(key);
    saved.clear();
  };
  return { handle, close, releaseClaimant };
}

const SNAPSHOT_ROUTE = /^\/snapshot\/(acquire|put|fail|delete)$/;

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
  const queue = normalizeQueueUnits(orderedItems);
  const locks = options.locks ?? new ScheduleLocks();
  const scheduler = createWorkScheduler(queue, {
    claimOf: options.claimOf ?? (() => ({})),
    locks,
    weightOf: (unit) => unit.length,
  });
  const longPollMs = options.longPollMs ?? 2000;
  const claimsByClaimant = new Map<string, string[]>();
  const leases = new Map<string, { release: () => void; claimant?: string; since: number }>();
  const snapshots = createSharedSnapshotStore();
  const statsByClaimant = new Map<string, QueueClaimantStats>();
  let nextLease = 1;
  let closed = false;
  let failures = 0;
  let wakeWaiting = () => {};
  const bailReached = new Promise<void>((resolve) => {
    wakeWaiting = resolve;
  });
  const bailed = () => options.bail !== undefined && failures >= options.bail;
  const noteFailure = () => {
    failures++;
    if (bailed()) wakeWaiting();
  };

  const addStats = (claimant: string | undefined, key: keyof QueueClaimantStats, ms: number) => {
    if (!claimant) return;
    const stats = statsByClaimant.get(claimant) ?? { waitMs: 0, busyMs: 0 };
    stats[key] += ms;
    statsByClaimant.set(claimant, stats);
  };

  const releaseLease = (id: string | undefined) => {
    if (!id) return;
    const lease = leases.get(id);
    if (!lease) return;
    leases.delete(id);
    addStats(lease.claimant, "busyMs", performance.now() - lease.since);
    lease.release();
  };

  const claimWithin = async (
    deadline: number,
    preferredAffinity?: string,
  ): Promise<ReturnType<typeof scheduler.tryNext>> => {
    if (closed || bailed()) return null;
    const preference =
      preferredAffinity && options.affinityByFlow
        ? {
            lookahead: 16,
            matches: (unit: string[]) => {
              const first = unit[0];
              return (
                first !== undefined && options.affinityByFlow?.get(first) === preferredAffinity
              );
            },
          }
        : undefined;
    const r = scheduler.tryNext(preference);
    if (r !== "wait") return r;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "wait";
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      locks.changed(),
      bailReached,
      new Promise((wake) => {
        timer = setTimeout(wake, remaining);
      }),
    ]);
    if (timer) clearTimeout(timer);
    return claimWithin(deadline, preferredAffinity);
  };

  const handleClaim = async (
    claimant: string | undefined,
    preferredAffinity: string | undefined,
    res: ServerResponse,
  ): Promise<void> => {
    const askedAt = performance.now();
    const r = await claimWithin(Date.now() + longPollMs, preferredAffinity);
    addStats(claimant, "waitMs", performance.now() - askedAt);
    let body: ClaimResponseBody;
    if (r === "wait") {
      body = { flowName: null, flowNames: null, wait: true };
    } else if (r === null) {
      body = { flowName: null, flowNames: null, ...(bailed() ? { bailed: true } : {}) };
    } else {
      const leaseId = String(nextLease++);
      leases.set(leaseId, {
        release: () => r.release(),
        since: performance.now(),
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
  };

  const { createServer } = await import("node:http");
  // A page in a browser on this machine can reach the port, but not guess this path.
  const secretPath = `/${randomUUID()}`;
  const server = createServer((req, res) => {
    const route = req.url?.startsWith(`${secretPath}/`) ? req.url.slice(secretPath.length) : "";
    if (route === "/release" && req.method === "POST") {
      releaseLease(readRequestHeader(req, "x-spana-done"));
      res.writeHead(204);
      res.end();
      return;
    }
    if (route === "/bail" && req.method === "POST") {
      noteFailure();
      res.writeHead(204);
      res.end();
      return;
    }
    const snapshotRoute = req.method === "POST" ? SNAPSHOT_ROUTE.exec(route)?.[1] : undefined;
    if (snapshotRoute) {
      void snapshots.handle(snapshotRoute, req, res);
      return;
    }
    if (route === "/claim" && (req.method === "POST" || req.method === "GET")) {
      releaseLease(readRequestHeader(req, "x-spana-done"));
      const claimant = readRequestHeader(req, "x-spana-claimant");
      const preferredAffinity = readRequestHeader(req, "x-spana-affinity");
      void handleClaim(claimant, preferredAffinity, res);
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
  const url = `http://127.0.0.1:${addr.port}${secretPath}`;

  return {
    url,
    remaining: () => scheduler.remaining(),
    claims: (claimant) => [...optionalItems(claimsByClaimant.get(String(claimant)))],
    releaseClaimant: (claimant) => {
      snapshots.releaseClaimant(String(claimant));
      for (const [id, lease] of leases) {
        if (lease.claimant !== String(claimant)) continue;
        noteFailure();
        releaseLease(id);
      }
    },
    bailed,
    stats: (claimant) => ({ waitMs: 0, busyMs: 0, ...statsByClaimant.get(String(claimant)) }),
    close: () =>
      new Promise<void>((resolve) => {
        closed = true;
        scheduler.close();
        for (const id of leases.keys()) releaseLease(id);
        snapshots.close();
        server.close(() => resolve());
      }),
  };
}

/** Client helper for a worker process to claim the next flow name from `SPANA_QUEUE_URL`. */
function claimHeaders(): Record<string, string> {
  const claimant = process.env["SPANA_QUEUE_CLAIMANT"];
  return claimant ? { "x-spana-claimant": claimant } : {};
}

export function createRemoteFlowClaimer(
  queueUrl: string,
): (affinity?: string) => Promise<string | null> {
  const claim = createRemoteWorkUnitClaimer(queueUrl);
  let previous: string[] | undefined;
  return async (affinity?: string) => {
    const names = await claim(previous, affinity);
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
  (finished?: string[], affinity?: string): Promise<string[] | null>;
  /** Give back a claimed unit without claiming another (the worker stops). */
  release(unit: string[]): Promise<void>;
  /** Count a flow that failed for good toward the run's `--bail` limit. */
  reportFailure(): void;
}

interface DecodedClaimUnit {
  readonly wait: boolean;
  readonly unit: string[] | null;
  readonly leaseId?: string;
}

function decodeClaimResponse(text: string): DecodedClaimUnit {
  const decoded = Schema.decodeOption(ClaimPayloadFromJson)(text);
  if (Option.isNone(decoded)) return { wait: false, unit: null };
  const data = decoded.value;
  if (data.wait === true) return { wait: true, unit: null };
  let unit: string[] | null = null;
  if (data.flowNames && data.flowNames.length > 0) unit = [...data.flowNames];
  else if (typeof data.flowName === "string") unit = [data.flowName];
  return { wait: false, unit, ...ifDefined(data.leaseId, (value) => ({ leaseId: value })) };
}

/** Client helper for a worker process to claim the next indivisible work unit (single flow or serial group) from `SPANA_QUEUE_URL`. */
export function createRemoteWorkUnitClaimer(queueUrl: string): RemoteWorkUnitClaimer {
  const base = queueUrl.replace(/\/+$/, "");
  const leaseOf = new WeakMap<string[], string>();
  const doneHeader = (unit?: string[]): Record<string, string> => {
    const id = unit ? leaseOf.get(unit) : undefined;
    return id ? { "x-spana-done": id } : {};
  };

  const pollClaim = async (
    done: Record<string, string>,
    affinity?: string,
  ): Promise<string[] | null> => {
    const res = await fetch(`${base}/claim`, {
      method: "POST",
      headers: {
        ...claimHeaders(),
        ...done,
        ...(affinity ? { "x-spana-affinity": affinity } : {}),
      },
    });
    if (!res.ok) return null;
    const payload = decodeClaimResponse(await res.text());
    if (payload.wait) return pollClaim({}, affinity);
    if (payload.unit && payload.leaseId) leaseOf.set(payload.unit, payload.leaseId);
    return payload.unit;
  };

  // Failures on their way to the queue: the next claim or release waits for them, so the queue
  // knows of a failure before it answers the worker that had it, and before the process ends.
  let reported: Promise<unknown> = Promise.resolve();
  const reportFailure = () => {
    const sent = fetch(`${base}/bail`, { method: "POST" }).catch(() => {});
    reported = Promise.all([reported, sent]);
  };

  const claim = async (finished?: string[], affinity?: string): Promise<string[] | null> => {
    await reported;
    return pollClaim(doneHeader(finished), affinity);
  };

  return Object.assign(claim, {
    reportFailure,
    release: async (unit: string[]) => {
      await reported;
      const headers = doneHeader(unit);
      if (!headers["x-spana-done"]) return;
      leaseOf.delete(unit);
      await fetch(`${base}/release`, { method: "POST", headers }).catch(() => {});
    },
  });
}

interface WeightedPartitionItem<T> {
  readonly item: T;
  readonly idx: number;
  readonly weight: number;
}

function isValidDurationHint(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

function computeDefaultPartitionWeight(hints: Record<string, number> | undefined): number {
  if (!hints) return 1000;
  const known = Object.values(hints).filter(isValidDurationHint);
  if (known.length === 0) return 1000;
  return known.reduce((a, b) => a + b, 0) / known.length;
}

function orderPartitionItems<T>(
  items: readonly T[],
  hints: Record<string, number> | undefined,
  getName: ((item: T) => string) | undefined,
): WeightedPartitionItem<T>[] {
  const defaultWeight = computeDefaultPartitionWeight(hints);
  const indexed = items.map((item, idx) => {
    const hint = hints && getName ? hints[getName(item)] : undefined;
    return {
      item,
      idx,
      weight: isValidDurationHint(hint) ? hint : hints && getName ? defaultWeight : 1000,
    };
  });
  const hasHints = hints !== undefined && getName !== undefined && Object.keys(hints).length > 0;
  return hasHints ? indexed.toSorted((a, b) => b.weight - a.weight || a.idx - b.idx) : indexed;
}

function findLightestBucket(loads: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < loads.length; i++) {
    if ((loads[i] ?? 0) < (loads[best] ?? 0)) best = i;
  }
  return best;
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

  const ordered = orderPartitionItems(items, options?.durationHintsMs, options?.getName);
  const loads = Array.from({ length: count }, () => 0);
  const buckets: Array<Array<{ item: T; idx: number }>> = Array.from({ length: count }, () => []);

  for (const entry of ordered) {
    const best = findLightestBucket(loads);
    loads[best] = (loads[best] ?? 0) + entry.weight;
    buckets[best]?.push({ item: entry.item, idx: entry.idx });
  }

  const result: T[][] = [];
  for (const bucket of buckets) {
    if (bucket.length === 0) continue;
    result.push(bucket.toSorted((a, b) => a.idx - b.idx).map((e) => e.item));
  }
  return result;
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
  /** Time its workers waited for the shared queue, added up. */
  queueWaitMs: number;
  /** Share (0 to 1) of its workers' time spent running flows; the rest is start-up and waiting. */
  utilization: number;
}

export interface MultiProcessPoolOptions {
  totalWorkers: number;
  maxWorkersPerProcess?: number | undefined;
  /** Explicit OS process count (`--processes M`). */
  processes?: number;
  /** `workerOffset`: the run-wide index of this process's first worker; no two processes overlap. */
  buildShardCommand: (
    shardIndex: number,
    shardTotal: number,
    workerCount: number,
    workerOffset: number,
  ) => ProcessShardCommand;
  spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  readReportFn?: (reportJsonPath: string) => TestResult[] | Promise<TestResult[]>;
  cleanupReportFiles?: boolean;
  /** The shared queue the processes claim from; lets the pool name which process lost a flow. */
  queue?: SharedFlowQueueServer;
  /** Every flow name queued for this pool; each must come back with a result. */
  expectedFlowNames?: string[];
  /** Platform for results synthesized for flows that came back with none. Default: web. */
  platform?: Platform | undefined;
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
  /** The run stopped early at its `--bail` limit; the flows left are in `results` as skipped. */
  bailedOut: boolean;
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
  await writeFile(reportPath, JSON.stringify({ results }), "utf8");
  return reportPath;
}

const REPORT_PLATFORMS = new Set([
  "android",
  "ios",
  "harmonyos",
  "web",
  "electron",
  "electrobun",
  "macos",
  "windows",
  "linux",
  "wasm",
  "tvos",
  "android-tv",
]);
const REPORT_STATUSES = new Set(["passed", "failed", "skipped"]);

export async function defaultReadJsonReport(reportJsonPath: string): Promise<TestResult[]> {
  let content: string | undefined;
  try {
    content = await readFile(reportJsonPath, "utf8");
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(
        `[spana] Failed to read worker report ${reportJsonPath}: ${String(err)}\n`,
      );
    }
  }
  if (content === undefined) return [];
  const decoded = Schema.decodeOption(JsonFromString)(content);
  if (Option.isNone(decoded)) {
    throw new SyntaxError(`Invalid JSON in worker report ${reportJsonPath}`);
  }
  const raw = decoded.value;
  if (!isRecord(raw) || !Array.isArray(raw["results"])) return [];
  const results = raw["results"].filter(
    (entry): entry is TestResult =>
      isRecord(entry) &&
      typeof entry["name"] === "string" &&
      typeof entry["platform"] === "string" &&
      REPORT_PLATFORMS.has(entry["platform"]) &&
      typeof entry["status"] === "string" &&
      REPORT_STATUSES.has(entry["status"]) &&
      typeof entry["durationMs"] === "number" &&
      Number.isFinite(entry["durationMs"]),
  );
  for (const entry of results) {
    if (entry.durationMs < 0) entry.durationMs = 0;
  }
  return results;
}

interface ShardSpawnResult {
  readonly exitCode: number | null;
  readonly spawnError?: string;
}

async function spawnShardProcess(
  spawnFn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
  spec: ProcessShardCommand,
  shardNumber: number,
  queue: SharedFlowQueueServer | undefined,
): Promise<ShardSpawnResult> {
  let child: ChildProcess | undefined;
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child = spawnFn(spec.command, spec.args, {
        env: { ...process.env, ...spec.env, SPANA_QUEUE_CLAIMANT: String(shardNumber) },
        stdio: "inherit",
        ...ifTruthy(spec.cwd, (v) => ({ cwd: v })),
      });
      trackLiveProcess(child);
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    }).finally(() => {
      if (child) untrackLiveProcess(child);
      // The process is gone: give back any unit (and its locks) it still held.
      queue?.releaseClaimant(shardNumber);
    });
    return { exitCode };
  } catch (err) {
    return { exitCode: null, spawnError: Predicate.isError(err) ? err.message : String(err) };
  }
}

interface ShardReportReadResult {
  readonly results: TestResult[];
  readonly error?: string;
}

async function readShardReportSafe(
  readReport: (reportJsonPath: string) => TestResult[] | Promise<TestResult[]>,
  reportJsonPath: string,
  shardNumber: number,
): Promise<ShardReportReadResult> {
  try {
    return { results: await readReport(reportJsonPath) };
  } catch (err) {
    const msg = Predicate.isError(err) ? err.message : String(err);
    return { results: [], error: `Failed to parse shard ${shardNumber} report: ${msg}` };
  }
}

async function cleanupShardReport(reportJsonPath: string): Promise<void> {
  try {
    await unlink(reportJsonPath);
  } catch {
    // ignore cleanup failure
  }
}

async function executeShardOutcome(
  options: MultiProcessPoolOptions,
  plan: ProcessPartitionPlan,
  shardIdx: number,
  spawnFn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
  readReport: (reportJsonPath: string) => TestResult[] | Promise<TestResult[]>,
  shouldCleanup: boolean,
): Promise<ProcessShardOutcome> {
  const shardNumber = shardIdx + 1;
  const shardStart = Date.now();
  const workerCount = plan.workersPerProcess[shardIdx] ?? 1;
  const workerOffset = plan.workersPerProcess.slice(0, shardIdx).reduce((a, b) => a + b, 0);
  const spec = options.buildShardCommand(shardNumber, plan.processCount, workerCount, workerOffset);

  const { exitCode, spawnError: initialSpawnError } = await spawnShardProcess(
    spawnFn,
    spec,
    shardNumber,
    options.queue,
  );
  const reportOutcome = await readShardReportSafe(readReport, spec.reportJsonPath, shardNumber);
  const shardResults = reportOutcome.results;
  const spawnError = initialSpawnError ?? reportOutcome.error;

  if (shouldCleanup) {
    await cleanupShardReport(spec.reportJsonPath);
  }

  if ((exitCode !== 0 || spawnError) && shardResults.length === 0 && !options.expectedFlowNames) {
    shardResults.push({
      name: `worker-process-${shardNumber}`,
      platform: "web",
      status: "failed",
      durationMs: Date.now() - shardStart,
      error: {
        category: "driver-error",
        message:
          spawnError ?? `Worker process ${shardNumber} exited with code ${exitCode ?? "unknown"}`,
      },
    });
  }

  const durationMs = Date.now() - shardStart;
  const { waitMs = 0, busyMs = 0 } = options.queue?.stats(shardNumber) ?? {};
  return {
    shardIndex: shardNumber,
    workerCount,
    exitCode,
    durationMs,
    queueWaitMs: Math.round(waitMs),
    utilization: Math.min(1, busyMs / Math.max(1, durationMs * workerCount)),
    results: shardResults,
    ...ifTruthy(spawnError, (val) => ({ error: val })),
  };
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
    plan.workersPerProcess.map((_workerCount, shardIdx) =>
      executeShardOutcome(options, plan, shardIdx, spawnFn, readReport, shouldCleanup),
    ),
  );

  const results = processResults.flatMap((p) => p.results);
  const bailedOut = options.queue?.bailed() ?? false;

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
    const unreported = options.expectedFlowNames.filter((name) => !reported.has(name));
    const notRun = (name: string) => bailedOut && !claimantOf.has(name);
    for (const name of unreported.filter(notRun)) {
      results.push({
        name,
        platform,
        status: "skipped",
        skipReason: "Skipped due to bail limit",
        durationMs: 0,
        attempts: 0,
      });
    }
    const missing = missingResults(
      unreported
        .filter((name) => !notRun(name))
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
    bailedOut,
  };
}

/** One line on how well the worker processes were used, e.g. to judge a higher `--workers`. */
export function formatPoolUtilization(
  pool: Pick<MultiProcessPoolResult, "processResults">,
): string {
  const percent = (share: number) => `${Math.round(share * 100)}%`;
  const perProcess = pool.processResults.map((p) => `p${p.shardIndex} ${percent(p.utilization)}`);
  const waitMs = pool.processResults.reduce((sum, p) => sum + p.queueWaitMs, 0);
  return `Workers running flows: ${perProcess.join(", ")} of the time; ${(waitMs / 1000).toFixed(1)}s spent waiting for the queue.`;
}
