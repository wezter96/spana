import { ifTruthy } from "./compact.js";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { FlowConfig, FlowDefinition } from "../api/flow.js";
import { isRecord } from "./type-guards.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { ProvConfig } from "../schemas/config.js";
import { runParallel, type DeviceWorkerConfig } from "./parallel.js";
import { createRemoteWorkUnitClaimer, startSharedFlowQueueServer } from "./worker-pool.js";
import { resolveProjectExecutionPlan } from "./projects.js";
import { createWorkScheduler, type ExclusiveWindow } from "./scheduling.js";

// uts-one (424 flows, 8 shards x 4 workers) asked after 0.30.0 for: exclusive flows and resource
// locks scheduled by spana, ordered phases that do not depend on success, and a per-worker hook.

function createDriver(label: string): RawDriverService {
  const deviceInfo: DeviceInfo = {
    platform: "android",
    deviceId: label,
    name: label,
    isEmulator: true,
    screenWidth: 100,
    screenHeight: 200,
    driverType: "uiautomator2",
  };
  return {
    dumpHierarchy: Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "evaluate not implemented in stub" })),
  };
}

function workers(count: number, hooks?: ProvConfig["hooks"], offset = 0): DeviceWorkerConfig[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `w${offset + i}`,
    name: `worker-${offset + i}`,
    driver: createDriver(`w${offset + i}`),
    engineConfig: {
      appId: "com.example.app",
      platform: "android" as const,
      autoLaunch: false,
      coordinatorConfig: {
        parse: () => ({ bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [] }),
      },
      ...ifTruthy(hooks, (v) => ({ hooks: v })),
    },
  }));
}

interface Span {
  name: string;
  start: number;
  end: number;
  workerIndex: number;
}

function timedFlow(
  name: string,
  ms: number,
  spans: Span[],
  config: FlowConfig = {},
  fail = false,
): FlowDefinition {
  return {
    name,
    config,
    fn: async ({ workerIndex }) => {
      const start = performance.now();
      await new Promise((r) => setTimeout(r, ms));
      spans.push({ name, start, end: performance.now(), workerIndex });
      if (fail) throw new Error(`${name} failed`);
    },
  };
}

const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

/** Pairs from `group` × `all` that ran at the same time (should be none). */
const overlapping = (group: Span[], all: Span[] = group) =>
  group.flatMap((a) =>
    all.filter((b) => a !== b && overlaps(a, b)).map((b) => `${a.name}|${b.name}`),
  );

test("project caps preserve queue ties and reprioritize after each lease", () => {
  const scheduler = createWorkScheduler([["a1"], ["b1"], ["a2"], ["a3"], ["b2"], ["a4"]], {
    claimOf: ([name = ""]) => ({ slots: [{ key: name.slice(0, 1), max: 2 }] }),
  });
  const take = () => {
    const lease = scheduler.tryNext();
    if (!lease || lease === "wait") throw new Error("expected a runnable unit");
    return lease;
  };
  const first = take();
  const second = take();
  const third = take();
  const fourth = take();
  expect([first.unit, second.unit, third.unit, fourth.unit]).toEqual([
    ["a1"],
    ["a2"],
    ["b1"],
    ["b2"],
  ]);
  expect(scheduler.tryNext()).toBe("wait");
  first.release();
  expect(take().unit).toEqual(["a3"]);
  expect(scheduler.takeRemaining()).toEqual([["a4"]]);
});

describe("locks: flows sharing a lock never overlap", () => {
  test("locked flows run one at a time while the other workers run other flows", async () => {
    const spans: Span[] = [];
    const flows = [
      ...Array.from({ length: 4 }, (_, i) =>
        timedFlow(`locked-${i}`, 40, spans, { locks: ["instance:acme"] }),
      ),
      ...Array.from({ length: 8 }, (_, i) => timedFlow(`free-${i}`, 40, spans)),
    ];
    const result = await runParallel({ workers: workers(4), flows });

    expect(result.passed).toBe(12);
    const locked = spans.filter((s) => s.name.startsWith("locked-"));
    expect(overlapping(locked)).toEqual([]);
    // No worker idled behind the lock: free flows ran while a locked flow held it.
    const free = spans.filter((s) => s.name.startsWith("free-"));
    expect(free.some((f) => locked.some((l) => overlaps(f, l)))).toBe(true);
  });

  test("different locks do not block each other", async () => {
    const spans: Span[] = [];
    const flows = [
      timedFlow("a1", 60, spans, { locks: ["a"] }),
      timedFlow("b1", 60, spans, { locks: ["b"] }),
    ];
    await runParallel({ workers: workers(2), flows });
    const a1 = spans.find((s) => s.name === "a1");
    const b1 = spans.find((s) => s.name === "b1");
    if (!a1 || !b1) throw new Error("expected a1 and b1 spans");
    expect(overlaps(a1, b1)).toBe(true);
  });
});

describe("exclusive flows", () => {
  test("an exclusive flow runs with no other flow, and all of them run in one window first", async () => {
    const spans: Span[] = [];
    const flows = [
      ...Array.from({ length: 6 }, (_, i) => timedFlow(`free-${i}`, 25, spans)),
      timedFlow("excl-a", 25, spans, { exclusive: true }),
      ...Array.from({ length: 6 }, (_, i) => timedFlow(`free-late-${i}`, 25, spans)),
      timedFlow("excl-b", 25, spans, { exclusive: true }),
      timedFlow("excl-c", 25, spans, { exclusive: true }),
    ];
    const result = await runParallel({ workers: workers(4), flows });
    expect(result.passed).toBe(15);
    const exclusive = spans.filter((s) => s.name.startsWith("excl-"));
    expect(overlapping(exclusive, spans)).toEqual([]);
    // One window: the three exclusive flows are the first three to start.
    const order = spans.toSorted((a, b) => a.start - b.start).map((s) => s.name);
    expect(order.slice(0, 3).toSorted()).toEqual(["excl-a", "excl-b", "excl-c"]);
  });

  test("by tag in config: scheduling.exclusiveTags and scheduling.locks", async () => {
    const spans: Span[] = [];
    const flows = [
      timedFlow("excl", 25, spans, { tags: ["@exclusive"] }),
      timedFlow("excl-no-at", 25, spans, { tags: ["exclusive"] }),
      ...Array.from({ length: 3 }, (_, i) =>
        timedFlow(`settings-${i}`, 30, spans, { tags: ["settings"] }),
      ),
      ...Array.from({ length: 6 }, (_, i) => timedFlow(`free-${i}`, 30, spans)),
    ];
    const result = await runParallel({
      workers: workers(4),
      flows,
      scheduling: { exclusiveTags: ["@exclusive"], locks: { "@settings": ["instance"] } },
    });
    expect(result.passed).toBe(11);
    expect(
      overlapping(
        spans.filter((s) => s.name.startsWith("excl")),
        spans,
      ),
    ).toEqual([]);
    expect(overlapping(spans.filter((s) => s.name.startsWith("settings-")))).toEqual([]);
  });

  test("a failing exclusive or locked flow releases its lock and the run goes on", async () => {
    const spans: Span[] = [];
    const flows = [
      timedFlow("excl-fails", 10, spans, { exclusive: true }, true),
      timedFlow("lock-fails", 10, spans, { locks: ["x"] }, true),
      timedFlow("lock-ok", 10, spans, { locks: ["x"] }),
      timedFlow("free", 10, spans),
    ];
    const result = await runParallel({ workers: workers(2), flows });
    expect(result.results).toHaveLength(4);
    expect(result.failed).toBe(2);
    expect(result.passed).toBe(2);
  });
});

describe("locks across worker processes (shared queue)", () => {
  test("two processes claiming from one queue never overlap locked or exclusive flows", async () => {
    const spans: Span[] = [];
    const flows = [
      timedFlow("excl", 20, spans, { exclusive: true }),
      ...Array.from({ length: 4 }, (_, i) =>
        timedFlow(`locked-${i}`, 30, spans, { locks: ["db"] }),
      ),
      ...Array.from({ length: 8 }, (_, i) => timedFlow(`free-${i}`, 30, spans)),
    ];
    const byName = new Map(flows.map((f) => [f.name, f]));
    const queue = await startSharedFlowQueueServer(
      flows.map((f) => [f.name]),
      {
        claimOf: (names) => {
          const first = names[0];
          const flow = first !== undefined ? byName.get(first) : undefined;
          return { ...flow?.config };
        },
      },
    );
    try {
      const process = (offset: number) => {
        const claim = createRemoteWorkUnitClaimer(queue.url);
        const unitOf = new WeakMap<FlowDefinition[], string[]>();
        return runParallel({
          workers: workers(2, undefined, offset),
          flows: [],
          claimNextWorkUnit: async (finished) => {
            const names = await claim(finished ? unitOf.get(finished) : undefined);
            if (!names) return null;
            const unit = names.map((n) => {
              const flow = byName.get(n);
              if (!flow) throw new Error(`missing flow ${n}`);
              return flow;
            });
            unitOf.set(unit, names);
            return unit;
          },
          releaseWorkUnit: async (unit) => {
            const names = unitOf.get(unit);
            if (names) await claim.release(names);
          },
        });
      };
      const [p1, p2] = await Promise.all([process(0), process(2)]);
      expect(p1.passed + p2.passed).toBe(13);
    } finally {
      await queue.close();
    }
    expect(
      overlapping(
        spans.filter((s) => s.name === "excl"),
        spans,
      ),
    ).toEqual([]);
    const locked = spans.filter((s) => s.name.startsWith("locked-"));
    expect(overlapping(locked)).toEqual([]);
  });

  test("a process that dies holding a lock releases it", async () => {
    const queue = await startSharedFlowQueueServer([["a"], ["b"]], {
      claimOf: () => ({ locks: ["db"] }),
    });
    try {
      const res1 = await fetch(`${queue.url}/claim`, {
        method: "POST",
        headers: { "x-spana-claimant": "1" },
      });
      const body1: unknown = await res1.json();
      expect(isRecord(body1) ? body1["flowNames"] : undefined).toEqual(["a"]);
      // Claimant 1 crashed: the pool releases what it held.
      queue.releaseClaimant(1);
      const claim = createRemoteWorkUnitClaimer(queue.url);
      expect(await claim()).toEqual(["b"]);
    } finally {
      await queue.close();
    }
  });
});

describe("hooks.beforeWorker / afterWorker", () => {
  test("run once per worker before its first flow and after its last, with the worker index", async () => {
    const events: string[] = [];
    const seen: Array<{ name: string; workerIndex: number; hookRanFirst: boolean }> = [];
    const hooks: ProvConfig["hooks"] = {
      beforeWorker: async ({ workerIndex, workerCount }) => {
        events.push(`before:${workerIndex}/${workerCount}`);
      },
      afterWorker: async ({ workerIndex }) => {
        events.push(`after:${workerIndex}`);
      },
    };
    const flows = Array.from({ length: 6 }, (_, i) => ({
      name: `f${i}`,
      config: {},
      fn: async ({ workerIndex }: { workerIndex: number }) => {
        seen.push({
          name: `f${i}`,
          workerIndex,
          hookRanFirst: events.includes(`before:${workerIndex}/3`),
        });
        await new Promise((r) => setTimeout(r, 10));
      },
    })) as FlowDefinition[];
    const result = await runParallel({ workers: workers(3, hooks), flows });
    expect(result.passed).toBe(6);
    expect(seen.every((x) => x.hookRanFirst)).toBe(true);
    const used = [...new Set(seen.map((s) => s.workerIndex))].toSorted((a, b) => a - b);
    expect(events.filter((e) => e.startsWith("before:")).toSorted()).toEqual(
      used.map((i) => `before:${i}/3`),
    );
    expect(events.filter((e) => e.startsWith("after:")).toSorted()).toEqual(
      used.map((i) => `after:${i}`),
    );
  });

  test("a failing beforeWorker fails that worker's flow with the reason; other workers go on", async () => {
    const hooks: ProvConfig["hooks"] = {
      beforeWorker: async ({ workerIndex }) => {
        if (workerIndex === 0) throw new Error("no tenant for worker 0");
      },
    };
    const spans: Span[] = [];
    const flows = Array.from({ length: 4 }, (_, i) => timedFlow(`f${i}`, 10, spans));
    const result = await runParallel({ workers: workers(2, hooks), flows });
    expect(result.results).toHaveLength(4);
    const failed = result.results.filter((r) => r.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error?.message).toContain("beforeWorker");
    expect(failed[0]?.error?.message).toContain("no tenant for worker 0");
    expect(spans.every((s) => s.workerIndex === 1)).toBe(true);
  });
});

describe("projects: runAfter orders without requiring success", () => {
  test("runAfter puts a project in a later wave, as an ordering only", () => {
    const plan = resolveProjectExecutionPlan([
      { name: "main" },
      { name: "exclusive", runAfter: ["main"], workers: 1 },
    ]);
    expect(plan.waves.map((w) => w.map((p) => p.name))).toEqual([["main"], ["exclusive"]]);
  });

  test("--project exclusive does not pull in the project it runs after", () => {
    const plan = resolveProjectExecutionPlan(
      [{ name: "main" }, { name: "exclusive", runAfter: ["main"] }],
      ["exclusive"],
    );
    expect(plan.ordered.map((p) => p.name)).toEqual(["exclusive"]);
  });

  test("unknown runAfter project is an error", () => {
    expect(() => resolveProjectExecutionPlan([{ name: "a", runAfter: ["nope"] }])).toThrow(
      /runs after unknown project "nope"/,
    );
  });
});

describe("exclusive window: measured", () => {
  // Virtual-time simulation driving the real scheduler: W workers take units as soon as
  // `tryNext` gives one. Shape of one uts-one shard: 53 flows, 3 of them exclusive, 4 workers,
  // durations 5-60 s (longest-first queue, as spana orders with timings).
  function simulate(
    durations: number[],
    exclusive: Set<number>,
    workerCount: number,
    window: ExclusiveWindow,
  ) {
    const units = durations.map((_, i) => [i]);
    const sched = createWorkScheduler(units, {
      claimOf: ([i]) => (i !== undefined && exclusive.has(i) ? { exclusive: true } : {}),
      weightOf: ([i]) => (i !== undefined ? (durations[i] ?? 0) : 0),
      exclusiveWindow: window,
    });
    let t = 0;
    let idle = workerCount;
    const running: Array<{ end: number; release: () => void }> = [];
    while (true) {
      while (idle > 0) {
        const r = sched.tryNext();
        if (r === null || r === "wait") break;
        const unitIdx = r.unit[0];
        const dur = unitIdx !== undefined ? (durations[unitIdx] ?? 0) : 0;
        running.push({ end: t + dur, release: () => r.release() });
        idle--;
      }
      if (running.length === 0) break;
      running.sort((a, b) => a.end - b.end);
      const done = running.shift();
      if (!done) break;
      t = done.end;
      done.release();
      idle++;
    }
    expect(sched.remaining()).toBe(0);
    return t;
  }

  test("one window at the start costs the least drain", () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const totals: Record<ExclusiveWindow, number> = { start: 0, end: 0, inline: 0 };
    let ideal = 0;
    const trials = 200;
    for (let trial = 0; trial < trials; trial++) {
      const durations = Array.from({ length: 53 }, () => 5 + Math.floor(rand() * 55)).toSorted(
        (a, b) => b - a,
      );
      const exclusive = new Set<number>();
      while (exclusive.size < 3) exclusive.add(Math.floor(rand() * durations.length));
      for (const w of ["start", "end", "inline"] as const) {
        totals[w] += simulate(durations, exclusive, 4, w);
      }
      const exclSum = [...exclusive].reduce((s, i) => s + (durations[i] ?? 0), 0);
      const freeSum = durations.reduce((s, d) => s + d, 0) - exclSum;
      ideal += exclSum + freeSum / 4;
    }
    const mean = (n: number) => Math.round((n / trials) * 10) / 10;
    console.log(
      `exclusive window, mean makespan of a 53-flow / 3-exclusive / 4-worker shard (s): ` +
        `start ${mean(totals.start)}, end ${mean(totals.end)}, inline ${mean(totals.inline)}, ` +
        `no-drain bound ${mean(ideal)}`,
    );
    // In one pool "start" and "end" tie (both pay the exclusive flows once, with no drain);
    // "start" also costs no drain when other projects share the run, so spana uses it.
    expect(totals.start).toBeLessThanOrEqual(totals.end);
    expect(totals.start).toBeLessThan(totals.inline * 0.97);
  });
});

test("warm workers take nearby compatible units whole without skipping the rest of the queue", async () => {
  const scheduler = createWorkScheduler([["mobile"], ["desktop", "checkout"], ["map"]], {
    claimOf: () => ({}),
  });
  const first = await scheduler.next({ lookahead: 2, matches: ([name]) => name === "desktop" });
  expect(first?.unit).toEqual(["desktop", "checkout"]);
  first?.release();
  const second = await scheduler.next({ lookahead: 1, matches: ([name]) => name === "map" });
  expect(second?.unit).toEqual(["mobile"]);
  second?.release();
  expect(scheduler.takeRemaining()).toEqual([["map"]]);
});

test("driver affinity cannot bypass a resource lock or exclusive window", async () => {
  const scheduler = createWorkScheduler([["warm"], ["alone"], ["warm"]], {
    claimOf: ([name]) => (name === "alone" ? { exclusive: true } : { locks: ["db"] }),
  });
  const preference = { lookahead: 3, matches: ([name]: string[]) => name === "warm" };
  const first = await scheduler.next(preference);
  expect(first?.unit).toEqual(["alone"]);
  first?.release();
  const second = await scheduler.next(preference);
  expect(scheduler.tryNext()).toBe("wait");
  const waiting = scheduler.next(preference);
  second?.release();
  const last = await waiting;
  expect(last?.unit).toEqual(["warm"]);
  last?.release();
});

test("one popular driver cannot indefinitely displace the longest waiting job", async () => {
  const scheduler = createWorkScheduler([["cold"], ["warm"], ["warm"], ["warm"]], {
    claimOf: () => ({}),
  });
  const preference = { lookahead: 2, matches: ([name]: string[]) => name === "warm" };
  const first = await scheduler.next(preference);
  expect(first?.unit).toEqual(["warm"]);
  first?.release();
  const second = await scheduler.next(preference);
  expect(second?.unit).toEqual(["cold"]);
  second?.release();
});

test("non-finite weights fall back instead of deadlocking locked work", () => {
  for (const weight of [Number.NaN, Infinity, -Infinity]) {
    const scheduler = createWorkScheduler([["work"]], {
      claimOf: () => ({ locks: ["resource"] }),
      weightOf: () => weight,
    });
    const lease = scheduler.tryNext();
    if (lease === "wait" || lease === null) throw new Error("expected a work lease");
    expect(lease.unit).toEqual(["work"]);
    lease.release();
    scheduler.close();
  }
});
