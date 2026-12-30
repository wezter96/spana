export interface ShrinkOptions {
  /** Maximum candidate replay attempts before stopping (default: 40). */
  readonly maxAttempts?: number;
  /** Wall-clock budget in ms for shrinking (default: 30_000). */
  readonly timeoutMs?: number;
  /** Consecutive reproductions required to accept a smaller trace (default: 1). */
  readonly confirmations?: number;
}

export type ShrinkReason = "minimal" | "budget" | "timeout" | "unreproducible";

export interface ShrinkResult<A> {
  readonly originalLength: number;
  readonly shrunk: readonly A[];
  readonly attempts: number;
  readonly reason: ShrinkReason;
}

function nonnegativeIntegerOption(
  name: string,
  value: number | undefined,
  fallback: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
  return resolved;
}

function positiveIntegerOption(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
  return resolved;
}

function nonnegativeFiniteOption(
  name: string,
  value: number | undefined,
  fallback: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new RangeError(`${name} must be a non-negative finite number, got ${String(value)}`);
  }
  return resolved;
}

/**
 * Zeller's delta-debugging (`ddmin`) shrinker for failing UI action traces.
 * Guarantees that every accepted candidate reproduces the failure and returns
 * a 1-minimal subsequence unless the attempt budget or timeout is reached first.
 */
export async function shrinkFailingTrace<A>(
  trace: readonly A[],
  reproduces: (candidate: readonly A[]) => Promise<boolean> | boolean,
  options: ShrinkOptions = {},
): Promise<ShrinkResult<A>> {
  const maxAttempts = nonnegativeIntegerOption("maxAttempts", options.maxAttempts, 40);
  const timeoutMs = nonnegativeFiniteOption("timeoutMs", options.timeoutMs, 30_000);
  const confirmations = positiveIntegerOption("confirmations", options.confirmations, 1);
  const deadline = Date.now() + timeoutMs;
  let attempts = 0;

  const check = async (candidate: readonly A[]): Promise<boolean | "budget" | "timeout"> => {
    for (let c = 0; c < confirmations; c++) {
      if (Date.now() >= deadline) return "timeout";
      if (attempts >= maxAttempts) return "budget";
      attempts++;
      const hit = await reproduces(candidate);
      if (!hit) return false;
    }
    return true;
  };

  if (trace.length === 0) {
    const emptyHit = await check([]);
    if (emptyHit === true) {
      return { originalLength: 0, shrunk: [], attempts, reason: "minimal" };
    }
    return {
      originalLength: 0,
      shrunk: [],
      attempts,
      reason: emptyHit === false ? "unreproducible" : emptyHit,
    };
  }

  // Confirm the original trace reproduces before attempting any removals.
  const initialHit = await check(trace);
  if (initialHit !== true) {
    return {
      originalLength: trace.length,
      shrunk: [...trace],
      attempts,
      reason: initialHit === false ? "unreproducible" : initialHit,
    };
  }

  // Fast check: does the empty trace already fail (e.g. broken on initial load)?
  const emptyHit = await check([]);
  if (emptyHit === true) {
    return { originalLength: trace.length, shrunk: [], attempts, reason: "minimal" };
  }
  if (emptyHit === "budget" || emptyHit === "timeout") {
    return { originalLength: trace.length, shrunk: [...trace], attempts, reason: emptyHit };
  }

  let current: readonly A[] = [...trace];
  let n = 2;

  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;

    // 1. Try complements (removing one 1/n chunk at a time) — shrinks fastest on long traces.
    for (let start = 0; start < current.length; start += chunkSize) {
      const end = Math.min(current.length, start + chunkSize);
      const complement = [...current.slice(0, start), ...current.slice(end)];
      if (complement.length === 0 || complement.length === current.length) continue;

      const hit = await check(complement);
      if (hit === "budget" || hit === "timeout") {
        return { originalLength: trace.length, shrunk: current, attempts, reason: hit };
      }
      if (hit) {
        current = complement;
        n = Math.max(2, n - 1);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    // 2. Try single chunks when complements failed to isolate a small failing subset.
    if (n > 2 && chunkSize < current.length) {
      for (let start = 0; start < current.length; start += chunkSize) {
        const end = Math.min(current.length, start + chunkSize);
        const subset = current.slice(start, end);
        if (subset.length === 0 || subset.length === current.length) continue;

        const hit = await check(subset);
        if (hit === "budget" || hit === "timeout") {
          return { originalLength: trace.length, shrunk: current, attempts, reason: hit };
        }
        if (hit) {
          current = subset;
          n = 2;
          reduced = true;
          break;
        }
      }
      if (reduced) continue;
    }

    if (n >= current.length) break;
    n = Math.min(current.length, n * 2);
  }

  return { originalLength: trace.length, shrunk: current, attempts, reason: "minimal" };
}
