import { describe, expect, it } from "bun:test";
import { ChildProcess } from "node:child_process";
import fc from "fast-check";
import { acquireSnapshot, stateSnapshots } from "../api/state-snapshot.js";
import {
  partitionFlowsAcrossProcesses,
  runMultiProcessPool,
  startSharedFlowQueueServer,
} from "./worker-pool.js";

function fakeProcess(work: Promise<unknown>, code = 0): ChildProcess {
  const child = new ChildProcess();
  void work.finally(() => child.emit("close", code));
  return child;
}

async function postSnapshot(
  url: string,
  route: string,
  key: string,
  claimant: string,
  body: Record<string, unknown> = {},
): Promise<unknown> {
  const res = await fetch(`${url}/snapshot/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-spana-claimant": claimant },
    body: JSON.stringify({ key, ...body }),
  });
  return res.status === 204 ? undefined : res.json();
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}

describe("worker pool adversarial contracts", () => {
  it("partitioning preserves every generated item exactly once", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ name: fc.string() }), { maxLength: 30 }),
        fc.integer({ min: 1, max: 8 }),
        (items, processCount) => {
          const buckets = partitionFlowsAcrossProcesses(items, processCount);
          const flattened = buckets.flat();
          expect(flattened).toHaveLength(items.length);
          expect(flattened.every((item) => items.includes(item))).toBe(true);
          expect(buckets.every((bucket) => bucket.length > 0)).toBe(true);
          expect(buckets).toHaveLength(
            items.length === 0 ? 0 : Math.min(processCount, items.length),
          );
        },
      ),
    );
  });

  it("ignores non-finite and non-positive duration hints while partitioning", () => {
    const x = { name: "x" };
    const y = { name: "y" };
    const z = { name: "z" };
    expect(
      partitionFlowsAcrossProcesses([x, y, z], 2, {
        durationHintsMs: { x: -1, y: Number.NaN, z: Number.POSITIVE_INFINITY },
        getName: (f) => f.name,
      }),
    ).toEqual([[x, z], [y]]);
  });

  it("uses the mean of valid duration hints for unknown flows", () => {
    const x = { name: "x" };
    const y = { name: "y" };
    const z = { name: "z" };
    expect(
      partitionFlowsAcrossProcesses([x, y, z], 2, {
        durationHintsMs: { x: 100, y: 300 },
        getName: (f) => f.name,
      }),
    ).toEqual([[y], [x, z]]);
  });

  it("treats a zero duration hint as unknown rather than instantaneous", () => {
    const x = { name: "x" };
    const y = { name: "y" };
    const z = { name: "z" };
    expect(
      partitionFlowsAcrossProcesses([x, y, z], 2, {
        durationHintsMs: { x: 0, y: 400 },
        getName: (f) => f.name,
      }),
    ).toEqual([[x, z], [y]]);
  });

  it("records a synthetic failure when a zero-exit shard report cannot be parsed", async () => {
    const outcome = await runMultiProcessPool({
      totalWorkers: 2,
      maxWorkersPerProcess: 1,
      cleanupReportFiles: false,
      buildShardCommand: (shardIndex) => ({
        command: "bun",
        args: ["worker"],
        reportJsonPath: `/tmp/broken-report-${shardIndex}.json`,
      }),
      spawnFn: () => fakeProcess(Promise.resolve(), 0),
      readReportFn: () => {
        throw new SyntaxError("corrupt worker report");
      },
    });

    expect(outcome.failed).toBe(2);
    expect(outcome.results.map((r) => r.name)).toEqual(["worker-process-1", "worker-process-2"]);
    expect(outcome.processResults[0]?.error).toContain("corrupt worker report");
  });

  it("shares snapshots whose keys are empty strings", async () => {
    const queue = await startSharedFlowQueueServer(["f"]);
    try {
      expect(await postSnapshot(queue.url, "acquire", "", "1")).toEqual({ status: "create" });
      await postSnapshot(queue.url, "put", "", "1", { snapshot: { origin: "https://x.test" } });
      expect(await postSnapshot(queue.url, "acquire", "", "2")).toEqual({
        status: "hit",
        snapshot: { origin: "https://x.test" },
      });
    } finally {
      await queue.close();
    }
  });

  it("does not wake snapshot waiters for a different claimant", async () => {
    const queue = await startSharedFlowQueueServer(["f"]);
    try {
      expect(await postSnapshot(queue.url, "acquire", "login", "1")).toEqual({ status: "create" });
      const waiting = postSnapshot(queue.url, "acquire", "login", "2");
      queue.releaseClaimant(99);
      await postSnapshot(queue.url, "put", "login", "1", {
        snapshot: { origin: "https://x.test" },
      });
      expect(await waiting).toEqual({ status: "hit", snapshot: { origin: "https://x.test" } });
    } finally {
      await queue.close();
    }
  });

  it("does not give snapshot creation to a claimant that already exited", async () => {
    const queue = await startSharedFlowQueueServer(["f"]);
    try {
      expect(await postSnapshot(queue.url, "acquire", "login", "1")).toEqual({ status: "create" });
      const zombie = postSnapshot(queue.url, "acquire", "login", "2");
      queue.releaseClaimant(2);
      queue.releaseClaimant(1);
      expect(await within(postSnapshot(queue.url, "acquire", "login", "3"), 500)).toEqual({
        status: "create",
      });
      await postSnapshot(queue.url, "fail", "login", "1");
      await zombie;
    } finally {
      await postSnapshot(queue.url, "fail", "login", "1");
      await queue.close();
    }
  });

  it("identifies snapshot creators by their queue claimant", async () => {
    const queue = await startSharedFlowQueueServer(["f"]);
    const savedClaimant = process.env["SPANA_QUEUE_CLAIMANT"];
    process.env["SPANA_QUEUE_CLAIMANT"] = "1";
    const key = "claimant-identified";
    let resolveStarted = () => {};
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    try {
      void acquireSnapshot(key, () => {
        resolveStarted();
        return new Promise<never>(() => {});
      });
      await started;
      queue.releaseClaimant(1);
      expect(await within(postSnapshot(queue.url, "acquire", key, "2"), 500)).toEqual({
        status: "create",
      });
    } finally {
      stateSnapshots.delete(key);
      if (savedClaimant === undefined) delete process.env["SPANA_QUEUE_CLAIMANT"];
      else process.env["SPANA_QUEUE_CLAIMANT"] = savedClaimant;
      await postSnapshot(queue.url, "fail", key, "1");
      await queue.close();
    }
  });

  it("does not save an empty put body but still wakes a waiter to retry creation", async () => {
    const queue = await startSharedFlowQueueServer(["f"]);
    try {
      expect(await postSnapshot(queue.url, "acquire", "login", "1")).toEqual({ status: "create" });
      const waiting = postSnapshot(queue.url, "acquire", "login", "2");
      await postSnapshot(queue.url, "put", "login", "1");
      expect(await waiting).toEqual({ status: "create" });
    } finally {
      await queue.close();
    }
  });

  it("wakes waiters when the process creating a snapshot exits before publishing it", async () => {
    const queue = await startSharedFlowQueueServer(["f"]);
    try {
      expect(await postSnapshot(queue.url, "acquire", "login", "1")).toEqual({ status: "create" });
      const waiting = postSnapshot(queue.url, "acquire", "login", "2");
      queue.releaseClaimant(1);
      expect(await within(waiting, 500)).toEqual({ status: "create" });
    } finally {
      await queue.close();
    }
  });
});
