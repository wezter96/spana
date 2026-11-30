import { createHash } from "node:crypto";
import type { ShardOptions } from "../core/runner.js";
import { applyShard } from "../core/runner.js";
import { readDurationHintsFile } from "./iteration.js";

export interface ShardSelection<T> {
  selected: T[];
  /** Short hash of the full shard plan: every shard of one run must print the same value. */
  planId: string;
  hintsSource: "timings-file" | "none";
}

/**
 * Pick this shard's flows. Every shard must compute the same partition, or flows land on no
 * shard (or on two). So the partition only uses inputs that are the same on every shard:
 * the flow list and an explicit, shared timings file. The local `.spana/last-run.json` is
 * NOT used: each shard rewrites it with only its own flows, so shard 2 run after shard 1 on
 * the same machine (or a CI cache restored per shard) would see different hints.
 */
export async function selectShardFlows<T>(
  items: T[],
  shard: ShardOptions,
  options: { getName: (item: T) => string; timingsFile?: string },
): Promise<ShardSelection<T>> {
  const hints = options.timingsFile ? await readDurationHintsFile(options.timingsFile) : {};
  const hasHints = Object.keys(hints).length > 0;
  const shardHints = hasHints ? { durationHintsMs: hints, getName: options.getName } : undefined;
  const selected = applyShard(items, shard, shardHints);
  const plan: string[][] = [];
  for (let current = 1; current <= shard.total; current++) {
    plan.push(applyShard(items, { current, total: shard.total }, shardHints).map(options.getName));
  }
  const planId = createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 8);
  return { selected, planId, hintsSource: hasHints ? "timings-file" : "none" };
}
