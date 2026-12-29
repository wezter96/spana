import { DEFAULT_MAX_WORKERS_PER_PROCESS, planProcessPool } from "./process-plan.js";
import { describe, expect, it } from "bun:test";
import { ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { isRecord } from "./type-guards.js";

function createFakeSpawn(
  handler: (cmd: string, args: readonly string[], options?: SpawnOptions) => ChildProcess,
): typeof spawn {
  return new Proxy(spawn, {
    apply(_target, _thisArg, argArray) {
      const command = typeof argArray[0] === "string" ? argArray[0] : "";
      const rawArgs = argArray[1];
      const args = Array.isArray(rawArgs)
        ? rawArgs.filter((a): a is string => typeof a === "string")
        : [];
      const rawOpts = Array.isArray(rawArgs) ? argArray[2] : rawArgs;
      const opts: SpawnOptions | undefined = isRecord(rawOpts)
        ? { cwd: typeof rawOpts["cwd"] === "string" ? rawOpts["cwd"] : undefined }
        : undefined;
      return handler(command, args, opts);
    },
  });
}
import { partitionFlowsAcrossProcesses, runMultiProcessPool } from "./worker-pool.js";
import type { TestResult } from "./engine.js";

describe("worker-pool (hybrid multi-process × in-process)", () => {
  it("keeps <= maxWorkersPerProcess in 1 single Bun process and shards > maxWorkersPerProcess evenly", () => {
    expect(DEFAULT_MAX_WORKERS_PER_PROCESS).toBe(8);

    expect(planProcessPool(1)).toEqual({
      totalWorkers: 1,
      maxWorkersPerProcess: 8,
      processCount: 1,
      workersPerProcess: [1],
    });
    expect(planProcessPool(4)).toEqual({
      totalWorkers: 4,
      maxWorkersPerProcess: 8,
      processCount: 1,
      workersPerProcess: [4],
    });
    expect(planProcessPool(8)).toEqual({
      totalWorkers: 8,
      maxWorkersPerProcess: 8,
      processCount: 1,
      workersPerProcess: [8],
    });
    expect(planProcessPool(16)).toEqual({
      totalWorkers: 16,
      maxWorkersPerProcess: 8,
      processCount: 2,
      workersPerProcess: [8, 8],
    });
    expect(planProcessPool(18)).toEqual({
      totalWorkers: 18,
      maxWorkersPerProcess: 8,
      processCount: 3,
      workersPerProcess: [6, 6, 6],
    });
    expect(planProcessPool(32)).toEqual({
      totalWorkers: 32,
      maxWorkersPerProcess: 8,
      processCount: 4,
      workersPerProcess: [8, 8, 8, 8],
    });
    expect(planProcessPool(10, 4)).toEqual({
      totalWorkers: 10,
      maxWorkersPerProcess: 4,
      processCount: 3,
      workersPerProcess: [4, 3, 3],
    });
  });

  it("partitions flows across processes with LPT duration balancing", () => {
    const flows = [
      { name: "slow-1" }, // 10s
      { name: "slow-2" }, // 9s
      { name: "med-1" }, // 5s
      { name: "med-2" }, // 4s
      { name: "fast-1" }, // 2s
      { name: "fast-2" }, // 1s
    ];
    const hints: Record<string, number> = {
      "slow-1": 10_000,
      "slow-2": 9_000,
      "med-1": 5_000,
      "med-2": 4_000,
      "fast-1": 2_000,
      "fast-2": 1_000,
    };

    const buckets = partitionFlowsAcrossProcesses(flows, 2, {
      durationHintsMs: hints,
      getName: (f) => f.name,
    });
    expect(buckets).toHaveLength(2);

    const loads = buckets.map((b) => b.reduce((sum, f) => sum + (hints[f.name] ?? 0), 0));
    // Optimal 2-way LPT split: [10+4+2 = 16s] vs [9+5+1 = 15s]
    const [load0, load1] = loads;
    if (load0 === undefined || load1 === undefined) throw new Error("expected two loads");
    expect(Math.abs(load0 - load1)).toBeLessThanOrEqual(2000);
    expect(buckets.flat()).toHaveLength(flows.length);
  });

  it("spawns child worker processes, merges JSON reports, and records synthetic failure on crash", async () => {
    const reportsByPath = new Map<string, TestResult[]>([
      [
        "/tmp/shard-1.json",
        [
          { name: "flow-a", platform: "web", status: "passed", durationMs: 120 },
          { name: "flow-b", platform: "web", status: "passed", durationMs: 150 },
        ],
      ],
      [
        "/tmp/shard-2.json",
        [
          {
            name: "flow-c",
            platform: "web",
            status: "failed",
            durationMs: 200,
            error: { category: "driver-error", message: "boom" },
          },
        ],
      ],
      [
        "/tmp/shard-3.json",
        [{ name: "flow-d", platform: "web", status: "passed", durationMs: 90, flaky: true }],
      ],
      // shard-4 crashes with non-zero exit code and no report
    ]);

    const spawned: Array<{ cmd: string; args: string[] }> = [];

    const outcome = await runMultiProcessPool({
      totalWorkers: 32,
      maxWorkersPerProcess: 8,
      cleanupReportFiles: false,
      buildShardCommand: (shardIndex, shardTotal, workerCount) => ({
        command: "bun",
        args: [
          "spana",
          "test",
          "--shard",
          `${shardIndex}/${shardTotal}`,
          "--workers",
          String(workerCount),
        ],
        reportJsonPath: `/tmp/shard-${shardIndex}.json`,
      }),
      spawnFn: createFakeSpawn((cmd, args) => {
        spawned.push({ cmd, args: [...args] });
        const ee = new ChildProcess();
        const isShard4 = args.includes("4/4");
        setImmediate(() => ee.emit("close", isShard4 ? 1 : 0));
        return ee;
      }),
      readReportFn: (path) => reportsByPath.get(path) ?? [],
    });

    expect(outcome.processCount).toBe(4);
    expect(spawned).toHaveLength(4);
    expect(outcome.passed).toBe(3);
    expect(outcome.failed).toBe(2); // flow-c + synthetic crash failure for shard-4
    expect(outcome.flaky).toBe(1);
    expect(
      outcome.results.some((r) => r.name === "worker-process-4" && r.status === "failed"),
    ).toBe(true);
  });

  it("runMultiProcessPool starts each child in the shard command's cwd", async () => {
    const cwds: Array<string | undefined> = [];
    await runMultiProcessPool({
      totalWorkers: 16,
      maxWorkersPerProcess: 8,
      cleanupReportFiles: false,
      buildShardCommand: (shardIndex) => ({
        command: "bun",
        args: ["spana", "test"],
        cwd: "/tmp/project-under-test",
        reportJsonPath: `/tmp/cwd-shard-${shardIndex}.json`,
      }),
      spawnFn: createFakeSpawn((_cmd, _args, options) => {
        cwds.push(typeof options?.cwd === "string" ? options.cwd : undefined);
        const ee = new ChildProcess();
        setImmediate(() => ee.emit("close", 0));
        return ee;
      }),
      readReportFn: () => [],
    });
    expect(cwds).toEqual(["/tmp/project-under-test", "/tmp/project-under-test"]);
  });
});
