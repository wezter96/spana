import { DEFAULT_MAX_WORKERS_PER_PROCESS, planProcessPool } from "./process-plan.js";
import { describe, expect, it } from "bun:test";
import { ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
import { buildWorkerCliArgs, workerWarmScope } from "../cli/test-command-multiprocess.js";
import { validateOptions } from "../cli/test-command-types.js";
import {
  createRemoteWorkUnitClaimer,
  defaultReadJsonReport,
  formatPoolUtilization,
  partitionFlowsAcrossProcesses,
  runMultiProcessPool,
  startSharedFlowQueueServer,
} from "./worker-pool.js";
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

/** A child process that ends (exit code `code`) once `work` is done. */
function fakeProcess(work: Promise<unknown>, code = 0): ChildProcess {
  const child = new ChildProcess();
  void work.finally(() => child.emit("close", code));
  return child;
}

async function claimRaw(url: string, claimant: string, done?: string): Promise<unknown> {
  const res = await fetch(`${url}/claim`, {
    method: "POST",
    headers: { "x-spana-claimant": claimant, ...(done ? { "x-spana-done": done } : {}) },
  });
  return res.json();
}

const passed = (name: string): TestResult => ({
  name,
  platform: "web",
  status: "passed",
  durationMs: 1,
});

describe("--bail across worker processes", () => {
  it("stops every process once the failures of all of them reach the limit", async () => {
    const queue = await startSharedFlowQueueServer(["a", "b", "c", "d", "e"], { bail: 2 });
    try {
      const one = createRemoteWorkUnitClaimer(queue.url);
      const two = createRemoteWorkUnitClaimer(queue.url);
      const idle = createRemoteWorkUnitClaimer(queue.url);
      const a = await one();
      const b = await two();
      one.reportFailure();
      expect(await one(a ?? undefined)).toEqual(["c"]);
      expect(queue.bailed()).toBe(false);

      two.reportFailure();
      expect(await two(b ?? undefined)).toBeNull();
      expect(queue.bailed()).toBe(true);
      expect(await idle()).toBeNull();
      expect(await claimRaw(queue.url, "9")).toEqual({
        flowName: null,
        flowNames: null,
        bailed: true,
      });
      expect(queue.remaining()).toBe(2);
    } finally {
      await queue.close();
    }
  });

  it("ignores a caller that does not know the run's URL, such as a page in the browser", async () => {
    const queue = await startSharedFlowQueueServer(["a"], { bail: 1 });
    try {
      const { origin } = new URL(queue.url);
      for (const path of ["/bail", "/claim", "/x/bail"]) {
        expect((await fetch(`${origin}${path}`, { method: "POST" })).status).toBe(404);
      }
      expect(queue.bailed()).toBe(false);
      expect(queue.remaining()).toBe(1);
    } finally {
      await queue.close();
    }
  });

  it("answers a worker that is waiting for a lock at once", async () => {
    const queue = await startSharedFlowQueueServer(["holder", "waiter"], {
      bail: 1,
      longPollMs: 20_000,
      claimOf: () => ({ exclusive: true }),
    });
    try {
      const holder = createRemoteWorkUnitClaimer(queue.url);
      await holder();
      const waiting = createRemoteWorkUnitClaimer(queue.url)();
      expect(await Promise.race([waiting, Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
      // Not after the 20 s long poll: that would run into the test's own time limit.
      holder.reportFailure();
      expect(await waiting).toBeNull();
    } finally {
      await queue.close();
    }
  });

  it("reports the flows left as skipped, and a crashed process counts as a failure", async () => {
    const names = ["lost", "ok", "left-1", "left-2"];
    const queue = await startSharedFlowQueueServer(names, { bail: 1 });
    const reports: Record<string, TestResult[]> = { "2": [passed("ok")] };
    const bothClaimed = Promise.withResolvers<void>();
    const crash = Promise.withResolvers<void>();
    let next = 0;
    try {
      const pool = await runMultiProcessPool({
        totalWorkers: 2,
        processes: 2,
        queue,
        expectedFlowNames: names,
        buildShardCommand: (i) => ({
          command: "bun",
          args: [String(i)],
          reportJsonPath: String(i),
        }),
        cleanupReportFiles: false,
        readReportFn: (path) => reports[path] ?? [],
        spawnFn: createFakeSpawn(() => {
          const id = String(++next);
          if (id === "1") {
            const work = claimRaw(queue.url, id).then(() => bothClaimed.promise);
            const child = fakeProcess(work, 1);
            child.on("close", () => setImmediate(crash.resolve));
            return child;
          }
          return fakeProcess(
            (async () => {
              await Bun.sleep(20);
              expect(await claimRaw(queue.url, id)).toMatchObject({ flowName: "ok" });
              bothClaimed.resolve();
              await crash.promise;
              expect(await claimRaw(queue.url, id, "2")).toMatchObject({ bailed: true });
            })(),
          );
        }),
      });
      expect(pool.bailedOut).toBe(true);
      const byName = new Map(pool.results.map((r) => [r.name, r]));
      expect(byName.get("lost")?.status).toBe("failed");
      expect(byName.get("ok")?.status).toBe("passed");
      for (const name of ["left-1", "left-2"]) {
        expect(byName.get(name)).toMatchObject({
          status: "skipped",
          skipReason: "Skipped due to bail limit",
        });
      }
      expect(pool).toMatchObject({ passed: 1, failed: 1, skipped: 2 });
    } finally {
      await queue.close();
    }
  });
});

describe("many workers", () => {
  it.each([
    [16, 2],
    [32, 4],
  ])(
    "%i workers in %i processes claim every flow exactly once and never share an index",
    async (totalWorkers, processes) => {
      const names = Array.from({ length: 600 }, (_v, i) => `flow-${i}`);
      const queue = await startSharedFlowQueueServer(names);
      const claimed: string[] = [];
      const indexes: number[] = [];
      const work = async (claimant: string) => {
        let done: string | undefined;
        for (;;) {
          const reply = await claimRaw(queue.url, claimant, done);
          if (!isRecord(reply) || typeof reply["flowName"] !== "string") return;
          claimed.push(reply["flowName"]);
          done = String(reply["leaseId"]);
          await Bun.sleep(1);
        }
      };
      try {
        const pool = await runMultiProcessPool({
          totalWorkers,
          queue,
          cleanupReportFiles: false,
          readReportFn: () => [],
          buildShardCommand: (i, _total, workers, offset) => {
            for (let w = 0; w < workers; w++) indexes.push(offset + w);
            return { command: String(i), args: [String(workers)], reportJsonPath: String(i) };
          },
          spawnFn: createFakeSpawn((claimant, [workers]) =>
            fakeProcess(Promise.all(Array.from({ length: Number(workers) }, () => work(claimant)))),
          ),
        });
        expect(pool.processCount).toBe(processes);
        expect(claimed.toSorted()).toEqual(names.toSorted());
        expect(indexes).toEqual(Array.from({ length: totalWorkers }, (_v, i) => i));
        for (const p of pool.processResults) {
          expect(p.utilization).toBeGreaterThan(0);
          expect(p.utilization).toBeLessThanOrEqual(1);
        }
        expect(formatPoolUtilization(pool)).toMatch(/^Workers running flows: p1 \d+%, p2 \d+%/);
      } finally {
        await queue.close();
      }
    },
  );
});

describe("worker process command line", () => {
  const input = {
    cliEntrypoint: "cli.js",
    flowPaths: [],
    platforms: ["web" as const],
    workerCount: 8,
  };

  it("forwards multiple tags as one comma-separated filter a worker can parse", () => {
    const args = buildWorkerCliArgs({ ...input, tags: ["smoke", "regression"] });
    expect(args.filter((arg) => arg === "--tag")).toHaveLength(1);
    expect(args[args.indexOf("--tag") + 1]).toBe("smoke,regression");
  });

  it("forwards the complete worker command line exactly", () => {
    expect(
      buildWorkerCliArgs({
        cliEntrypoint: "cli.js",
        flowPaths: ["flows/a.flow.ts", "flows/b.flow.ts"],
        projectName: "shop",
        platforms: ["web", "android"],
        workerCount: 3,
        browser: "chromium",
        configPath: "spana.config.ts",
        tags: ["smoke", "regression"],
        grep: "checkout",
        grepInvert: "flaky",
        changedSince: "main",
        retries: 2,
        jsCoverage: true,
        recordImpact: true,
        trace: true,
        filmstrip: true,
        profile: true,
        headed: true,
        bail: 4,
        maxContextsPerBrowser: 5,
        virtualClock: true,
        strictCache: true,
        cacheDir: "cache",
      }),
    ).toEqual([
      "cli.js",
      "test",
      "flows/a.flow.ts",
      "flows/b.flow.ts",
      "--project",
      "shop",
      "--platform",
      "web,android",
      "--workers",
      "3",
      "--reporter",
      "json",
      "--pass-with-no-tests",
      "--browser",
      "chromium",
      "--config",
      "spana.config.ts",
      "--tag",
      "smoke,regression",
      "--grep",
      "checkout",
      "--grep-invert",
      "flaky",
      "--changed-since",
      "main",
      "--retries",
      "2",
      "--js-coverage",
      "--record-impact",
      "--trace",
      "--filmstrip",
      "--profile",
      "--headed",
      "--bail",
      "4",
      "--max-contexts-per-browser",
      "5",
      "--virtual-clock",
      "--strict-cache",
      "--cache-dir",
      resolve("cache"),
    ]);
  });

  it("forwards --max-contexts-per-browser and --virtual-clock only when set", () => {
    const args = buildWorkerCliArgs({ ...input, maxContextsPerBrowser: 4, virtualClock: true });
    expect(args.join(" ")).toContain("--max-contexts-per-browser 4 --virtual-clock");
    const plain = buildWorkerCliArgs(input).join(" ");
    expect(plain).not.toContain("--max-contexts-per-browser");
    expect(plain).not.toContain("--virtual-clock");
  });

  it("rejects a --max-contexts-per-browser that is not a positive integer", () => {
    for (const maxContextsPerBrowser of [0, -1, 1.5, Number.NaN]) {
      expect(validateOptions({ platforms: [], maxContextsPerBrowser })).toContain(
        "--max-contexts-per-browser",
      );
    }
    expect(validateOptions({ platforms: [], maxContextsPerBrowser: 8 })).toBeNull();
  });

  it("names warm browsers only when the config keeps them for the next run", () => {
    expect(workerWarmScope({}, 1)).toEqual({});
    expect(workerWarmScope({ execution: { web: { warmBrowser: true } } }, 2)).toEqual({
      SPANA_WARM_SCOPE: "mp-p2",
    });
    expect(workerWarmScope({ execution: { web: { warmBrowserScope: "shop" } } }, 1)).toEqual({
      SPANA_WARM_SCOPE: "shop-p1",
    });
  });

  it("sanitizes corrupt worker report entries instead of trusting them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-worker-report-"));
    try {
      const reportPath = join(dir, "report.json");
      writeFileSync(
        reportPath,
        JSON.stringify({
          results: [
            { name: "valid", platform: "web", status: "passed", durationMs: 12.5 },
            { name: "negative", platform: "web", status: "passed", durationMs: -1 },
            { name: "status", platform: "web", status: "passed-ish", durationMs: 1 },
            { name: "platform", platform: "spaceship", status: "passed", durationMs: 1 },
          ],
        }),
      );

      expect(await defaultReadJsonReport(reportPath)).toEqual([
        { name: "valid", platform: "web", status: "passed", durationMs: 12.5 },
        { name: "negative", platform: "web", status: "passed", durationMs: 0 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
