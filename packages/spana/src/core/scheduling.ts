import { ifTruthy, optionalItems, whenObj } from "./compact.js";
/**
 * Flow scheduling constraints: exclusive flows, named resource locks and per-project worker caps.
 *
 * - `exclusive: true` — the flow runs with no other flow at the same time in this run.
 * - `locks: ["instance:acme"]` — flows sharing a lock never overlap; other flows run freely.
 * - Both can be set by tag in config: `scheduling: { exclusiveTags, locks: { tag: [lock] } }`.
 *
 * A worker never idles behind a lock while another flow could run: it takes the next flow
 * that conflicts with nothing running. Exclusive flows run in one window at the start of the
 * pool (back to back, while nothing else has started), so the pool is drained once, not once
 * per exclusive flow.
 *
 * Locks hold within one `spana test` run, across its in-process workers and its worker
 * processes (`--processes`, or `--workers` above `maxWorkersPerProcess`): those claim from the
 * parent's queue, which owns the locks. Separate `--shard` jobs do not share locks.
 */

export interface SchedulingConfig {
  /** Flows carrying any of these tags run as `exclusive: true` (alone in the run). `@` is optional. */
  exclusiveTags?: string[];
  /** Tag → lock names. A flow carrying the tag takes these locks, as if listed in its `locks`. */
  locks?: Record<string, string[]>;
}

export interface UnitClaim {
  /** Runs with nothing else running. */
  exclusive?: boolean;
  /** Named mutexes: at most one running unit holds each. */
  locks?: string[];
  /** Counting slots (e.g. a project's `workers`): at most `max` running units hold `key`. */
  slots?: Array<{ key: string; max: number }>;
}

interface SchedulableFlow {
  name?: string;
  config: { exclusive?: boolean; locks?: string[]; tags?: string[] };
}

const normalizeTag = (tag: string) => tag.replace(/^@/, "");

function applySchedulingTags(
  tags: readonly string[],
  scheduling: SchedulingConfig,
  locks: Set<string>,
): boolean {
  const tagExclusive =
    scheduling.exclusiveTags?.some((t) => tags.includes(normalizeTag(t))) ?? false;
  for (const [tag, names] of Object.entries(scheduling.locks ?? {})) {
    if (!tags.includes(normalizeTag(tag))) continue;
    for (const n of names) locks.add(n);
  }
  return tagExclusive;
}

/** The claim of one flow: its own `exclusive` / `locks`, plus what `scheduling` maps its tags to. */
function flowClaim(flow: SchedulableFlow, scheduling?: SchedulingConfig): UnitClaim {
  const tags = (flow.config.tags ?? []).map(normalizeTag);
  const locks = new Set(flow.config.locks ?? []);
  const tagExclusive =
    scheduling && tags.length > 0 ? applySchedulingTags(tags, scheduling, locks) : false;
  const exclusive = flow.config.exclusive === true || tagExclusive;
  return {
    ...whenObj(exclusive, { exclusive: true }),
    ...whenObj(locks.size > 0, { locks: [...locks] }),
  };
}

/** The claim of an indivisible work unit (a serial suite takes what any of its flows takes). */
export function unitClaim(
  unit: readonly SchedulableFlow[],
  scheduling?: SchedulingConfig,
  slots?: UnitClaim["slots"],
): UnitClaim {
  let exclusive = false;
  const locks = new Set<string>();
  for (const flow of unit) {
    const c = flowClaim(flow, scheduling);
    if (c.exclusive) exclusive = true;
    for (const l of c.locks ?? []) locks.add(l);
  }
  return {
    ...whenObj(exclusive, { exclusive: true }),
    ...whenObj(locks.size > 0, { locks: [...locks] }),
    ...ifTruthy(slots?.length ? slots : undefined, (entries) => ({ slots: entries })),
  };
}

const isEmptyClaim = (c: UnitClaim) =>
  !c.exclusive && (c.locks?.length ?? 0) === 0 && (c.slots?.length ?? 0) === 0;

function keysOf(c: UnitClaim): Array<[key: string, max: number]> {
  return [
    ...optionalItems(c.locks).map((l): [string, number] => [`lock:${l}`, 1]),
    ...optionalItems(c.slots).map((s): [string, number] => [`slot:${s.key}`, Math.max(1, s.max)]),
  ];
}

/**
 * What is running right now, for one run. Shared by every scheduler of the run (projects that
 * run at the same time, and the queue the worker processes claim from) so locks hold across them.
 */
export class ScheduleLocks {
  private running = 0;
  private exclusiveRunning = 0;
  private readonly held = new Map<string, number>();
  private readonly demand = new Set<object>();
  private listeners: Array<() => void> = [];

  canAcquire(c: UnitClaim): boolean {
    if (this.exclusiveRunning > 0) return false;
    if (c.exclusive) return this.running === 0;
    // An exclusive flow is waiting for the pool to drain: start nothing new meanwhile.
    if (this.demand.size > 0) return false;
    for (const [key, max] of keysOf(c)) {
      if ((this.held.get(key) ?? 0) >= max) return false;
    }
    return true;
  }

  acquire(c: UnitClaim): void {
    this.running++;
    if (c.exclusive) this.exclusiveRunning++;
    for (const [key] of keysOf(c)) this.held.set(key, (this.held.get(key) ?? 0) + 1);
  }

  release(c: UnitClaim): void {
    this.running = Math.max(0, this.running - 1);
    if (c.exclusive) this.exclusiveRunning = Math.max(0, this.exclusiveRunning - 1);
    for (const [key] of keysOf(c)) {
      const n = (this.held.get(key) ?? 1) - 1;
      if (n > 0) this.held.set(key, n);
      else this.held.delete(key);
    }
    this.notify();
  }

  /** `owner` has an exclusive unit waiting for the pool to drain (writer preference). */
  setDemand(owner: object, waiting: boolean): void {
    if (waiting) {
      this.demand.add(owner);
    } else if (this.demand.delete(owner)) {
      this.notify();
    }
  }

  /** Resolves on the next release or demand change. */
  changed(): Promise<void> {
    return new Promise((resolve) => this.listeners.push(resolve));
  }

  /** Wake waiters whose scheduler was closed or drained. */
  wake(): void {
    this.notify();
  }

  private notify(): void {
    const listeners = this.listeners;
    this.listeners = [];
    for (const l of listeners) l();
  }
}

interface WorkLease<T> {
  unit: T[];
  /** Give the unit's locks back. Idempotent. */
  release(): void;
}

interface WorkerPreference<T> {
  lookahead: number;
  matches: (unit: T[]) => boolean;
}

export interface WorkScheduler<T> {
  /** The next unit that conflicts with nothing running; waits while every remaining unit conflicts. `null` when none remain. */
  next(preference?: WorkerPreference<T>): Promise<WorkLease<T> | null>;
  /** Like `next`, without waiting: `"wait"` when units remain but none can start now. */
  tryNext(preference?: WorkerPreference<T>): WorkLease<T> | null | "wait";
  /** Remove and return every unit not started yet (bail). */
  takeRemaining(): T[][];
  remaining(): number;
  /** Stop: drops this scheduler's exclusive demand. */
  close(): void;
}

/**
 * Where exclusive units run. `"start"` (default): in one window before anything else, when the
 * pool is still empty, so it costs no drain. `"end"`: after every other unit. `"inline"`: in
 * queue order, draining the pool for each one (what a hand-rolled lock does). Measured in
 * `scheduling.test.ts` (53 flows, 3 exclusive, 4 workers, 200 runs): start 493 s, end 493 s,
 * inline 529 s, no-drain bound 490 s. "start" and "end" tie in one pool; "start" also costs no
 * drain when other projects run in the same wave, so spana uses it.
 */
export type ExclusiveWindow = "start" | "end" | "inline";

interface Chain {
  total: number;
}

interface PendingEntry<T> {
  unit: T[];
  resources: Array<{ chain: Chain; contribution: number }>;
  claim: UnitClaim;
  weight: number;
}

function buildPendingEntries<T>(
  units: T[][],
  chains: Map<string, Chain>,
  claimOf: (unit: T[]) => UnitClaim,
  weightOf?: (unit: T[]) => number,
): PendingEntry<T>[] {
  const pending: PendingEntry<T>[] = [];
  for (const unit of units) {
    if (unit.length === 0) continue;
    const claim = claimOf(unit);
    const rawWeight = weightOf?.(unit) ?? 1;
    const weight = Number.isFinite(rawWeight) ? Math.max(0, rawWeight) : 0;
    // Resolve each resource name once. All claims on it share a pending total.
    const resources = isEmptyClaim(claim)
      ? []
      : keysOf(claim).map(([key, max]) => {
          let chain = chains.get(key);
          if (!chain) {
            chain = { total: 0 };
            chains.set(key, chain);
          }
          return { chain, contribution: weight / max };
        });
    pending.push({ unit, claim, weight, resources });
  }
  return pending;
}

function isExclusiveTurn<T>(
  window: ExclusiveWindow,
  exclusiveCount: number,
  pending: readonly PendingEntry<T>[],
): boolean {
  if (exclusiveCount === 0) return false;
  if (window === "start") return true;
  if (window === "end") return exclusiveCount === pending.length;
  return pending[0]?.claim.exclusive === true;
}

export function createWorkScheduler<T>(
  units: T[][],
  options: {
    claimOf: (unit: T[]) => UnitClaim;
    locks?: ScheduleLocks | undefined;
    /** Relative duration of a unit (default 1); locked chains and long units start first. */
    weightOf?: (unit: T[]) => number;
    exclusiveWindow?: ExclusiveWindow;
  },
): WorkScheduler<T> {
  const locks = options.locks ?? new ScheduleLocks();
  const window = options.exclusiveWindow ?? "start";
  const chains = new Map<string, Chain>();
  const unordered = buildPendingEntries(units, chains, options.claimOf, options.weightOf);
  let exclusiveCount = unordered.filter((p) => p.claim.exclusive).length;
  const constrained = exclusiveCount > 0 || chains.size > 0;
  // Without chains or exclusive units nothing reprioritizes after a lease, so one
  // stable sort by weight gives the same order pickByPriority would: long units
  // first, queue ties preserved. Skipping it would waste duration hints in the
  // common lock-free run.
  const pending = constrained ? unordered : unordered.toSorted((a, b) => b.weight - a.weight);
  const owner = {};
  let closed = false;
  let bypasses = 0;

  const lease = (pos: number): WorkLease<T> => {
    const [entry] = pending.splice(pos, 1);
    if (!entry) {
      throw new Error(`No pending work unit at index ${pos}`);
    }
    bypasses = pos === 0 ? 0 : bypasses + 1;
    locks.acquire(entry.claim);
    if (entry.claim.exclusive) {
      exclusiveCount--;
      if (exclusiveCount === 0) locks.setDemand(owner, false);
    }
    let released = false;
    return {
      unit: entry.unit,
      release: () => {
        if (released) return;
        released = true;
        locks.release(entry.claim);
      },
    };
  };

  const pickByPriority = (): number | undefined => {
    // Recompute in queue order to preserve floating-point ties after each lease.
    for (const chain of chains.values()) chain.total = 0;
    for (const p of pending) {
      for (const r of p.resources) r.chain.total += r.contribution;
    }
    let best: number | undefined;
    let bestPriority = -Infinity;
    for (let pos = 0; pos < pending.length; pos++) {
      const p = pending[pos];
      if (!p || p.claim.exclusive) continue;
      // Start long lock chains early so they don't become a serial tail.
      let priority = p.weight;
      for (const r of p.resources) priority = Math.max(priority, r.chain.total);
      if (priority > bestPriority && locks.canAcquire(p.claim)) {
        best = pos;
        bestPriority = priority;
      }
    }
    return best;
  };

  const tryClaimExclusive = (): WorkLease<T> | "wait" | undefined => {
    const pos = pending.findIndex((p) => p.claim.exclusive);
    const entry = pending[pos];
    if (!entry) return undefined;
    if (locks.canAcquire(entry.claim)) return lease(pos);
    locks.setDemand(owner, true);
    return "wait";
  };

  const tryNext = (preference?: WorkerPreference<T>): WorkLease<T> | null | "wait" => {
    if (closed || pending.length === 0) return null;
    if (!constrained) {
      if (!locks.canAcquire({})) return "wait";
      // Affinity is a tie-breaker within one batch. Never move a unit past
      // an exclusive window, lock chain or per-project concurrency limit.
      if (preference && bypasses < preference.lookahead - 1) {
        const limit = Math.min(pending.length, preference.lookahead);
        for (let i = 0; i < limit; i++) {
          const entry = pending[i];
          if (entry && preference.matches(entry.unit)) return lease(i);
        }
      }
      return lease(0);
    }
    if (isExclusiveTurn(window, exclusiveCount, pending)) {
      const claimed = tryClaimExclusive();
      if (claimed !== undefined) return claimed;
    }
    // Not an exclusive unit's turn: this scheduler is not waiting for the pool to drain.
    locks.setDemand(owner, false);
    const pos = pickByPriority();
    return pos === undefined ? "wait" : lease(pos);
  };

  const waitNext = (preference?: WorkerPreference<T>): Promise<WorkLease<T> | null> => {
    const r = tryNext(preference);
    if (r !== "wait") return Promise.resolve(r);
    return locks.changed().then(() => waitNext(preference));
  };

  return {
    tryNext,
    next: waitNext,
    takeRemaining() {
      const taken = pending.splice(0).map((p) => p.unit);
      locks.setDemand(owner, false);
      locks.wake();
      return taken;
    },
    remaining: () => pending.length,
    close() {
      closed = true;
      locks.setDemand(owner, false);
      locks.wake();
    },
  };
}
