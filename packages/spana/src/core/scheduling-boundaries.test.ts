import { describe, expect, test } from "bun:test";
import {
  createWorkScheduler,
  ScheduleLocks,
  unitClaim,
  type UnitClaim,
  type WorkScheduler,
} from "./scheduling.js";

const flow = (config: { exclusive?: boolean; locks?: string[]; tags?: string[] }) => ({ config });

describe("unitClaim", () => {
  test("empty flow claims nothing", () => {
    expect(unitClaim([flow({})])).toEqual({});
  });

  test("exclusive flows merge to one exclusive claim with unioned locks", () => {
    const claim = unitClaim([flow({ locks: ["a"] }), flow({ locks: ["b"], exclusive: true })]);
    expect(claim.exclusive).toBe(true);
    expect(claim.locks?.toSorted()).toEqual(["a", "b"]);
  });

  test("duplicate locks are claimed once", () => {
    expect(unitClaim([flow({ locks: ["a", "a"] }), flow({ locks: ["a"] })]).locks).toEqual(["a"]);
  });

  test("exclusiveTags match with or without @", () => {
    const scheduling = { exclusiveTags: ["@slow"] };
    const tagged = unitClaim([flow({ tags: ["slow"] })], scheduling);
    expect(tagged.exclusive).toBe(true);
    expect(unitClaim([flow({ tags: ["other"] })], scheduling).exclusive).toBeUndefined();
  });

  test("exclusiveTags do not match substrings or suffixes", () => {
    const scheduling = { exclusiveTags: ["slow"] };
    expect(unitClaim([flow({ tags: ["slowish"] })], scheduling).exclusive).toBeUndefined();
    expect(unitClaim([flow({ tags: [] })], scheduling).exclusive).toBeUndefined();
  });

  test("a leading @ on the flow tag is normalized away too", () => {
    const scheduling = { exclusiveTags: ["slow"] };
    expect(unitClaim([flow({ tags: ["@slow"] })], scheduling).exclusive).toBe(true);
  });

  test("lock tags contribute their locks only when the tag matches", () => {
    const scheduling = { locks: { db: ["instance:acme", "shared"] } };
    const claim = unitClaim([flow({ tags: ["db"] })], scheduling);
    expect(claim.locks).toEqual(["instance:acme", "shared"]);
    expect(unitClaim([flow({ tags: ["other"] })], scheduling).locks).toBeUndefined();
    expect(unitClaim([flow({})], scheduling).locks).toBeUndefined();
  });

  test("lock tags merge with the flow's own locks without duplicates", () => {
    const scheduling = { locks: { db: ["a", "b"] } };
    const claim = unitClaim([flow({ tags: ["db"], locks: ["b", "c"] })], scheduling);
    expect(claim.locks?.toSorted()).toEqual(["a", "b", "c"]);
  });

  test("empty slots are omitted while present slots pass through by identity", () => {
    expect("slots" in unitClaim([], undefined, [])).toBe(false);
    const slots = [{ key: "p", max: 2 }];
    expect(unitClaim([], undefined, slots).slots).toBe(slots);
  });

  test("one of several exclusiveTags is enough", () => {
    const scheduling = { exclusiveTags: ["a", "b"] };
    expect(unitClaim([flow({ tags: ["a"] })], scheduling).exclusive).toBe(true);
    expect(unitClaim([flow({ tags: ["c"] })], scheduling).exclusive).toBeUndefined();
  });

  test("scheduling without exclusiveTags never marks flows exclusive", () => {
    expect(unitClaim([flow({ tags: ["x"] })], {}).exclusive).toBeUndefined();
    expect(unitClaim([flow({ tags: ["x"] })], { locks: {} }).exclusive).toBeUndefined();
  });

  test("tagged flows without scheduling config claim nothing", () => {
    expect(unitClaim([flow({ tags: ["x"] })])).toEqual({});
  });

  test("untagged flows ignore scheduling entirely", () => {
    const scheduling = { exclusiveTags: ["x"], locks: { x: ["l"] } };
    expect(unitClaim([flow({})], scheduling)).toEqual({});
  });
});

describe("ScheduleLocks", () => {
  test("a shared lock blocks a second claim until released", () => {
    const locks = new ScheduleLocks();
    const claim: UnitClaim = { locks: ["l"] };
    expect(locks.canAcquire(claim)).toBe(true);
    locks.acquire(claim);
    expect(locks.canAcquire(claim)).toBe(false);
    locks.release(claim);
    expect(locks.canAcquire(claim)).toBe(true);
  });

  test("slot max zero and negative clamp to one holder", () => {
    const locks = new ScheduleLocks();
    const zero: UnitClaim = { slots: [{ key: "s", max: 0 }] };
    locks.acquire(zero);
    expect(locks.canAcquire(zero)).toBe(false);
    const negative: UnitClaim = { slots: [{ key: "t", max: -3 }] };
    locks.acquire(negative);
    expect(locks.canAcquire(negative)).toBe(false);
  });

  test("slot max two admits exactly two holders", () => {
    const locks = new ScheduleLocks();
    const claim: UnitClaim = { slots: [{ key: "s", max: 2 }] };
    locks.acquire(claim);
    expect(locks.canAcquire(claim)).toBe(true);
    locks.acquire(claim);
    expect(locks.canAcquire(claim)).toBe(false);
    locks.release(claim);
    expect(locks.canAcquire(claim)).toBe(true);
  });

  test("an exclusive claim needs an empty pool and blocks everything", () => {
    const locks = new ScheduleLocks();
    locks.acquire({});
    expect(locks.canAcquire({ exclusive: true })).toBe(false);
    locks.release({});
    locks.acquire({ exclusive: true });
    expect(locks.canAcquire({})).toBe(false);
    expect(locks.canAcquire({ locks: ["l"] })).toBe(false);
    locks.release({ exclusive: true });
    expect(locks.canAcquire({ exclusive: true })).toBe(true);
  });

  test("releasing more than acquired never drives the pool negative", () => {
    const locks = new ScheduleLocks();
    locks.release({});
    locks.release({ exclusive: true });
    locks.acquire({});
    expect(locks.canAcquire({ exclusive: true })).toBe(false);
    expect(locks.canAcquire({})).toBe(true);
  });

  test("demand blocks new non-exclusive claims but not the draining ones", () => {
    const locks = new ScheduleLocks();
    const owner = {};
    locks.setDemand(owner, true);
    expect(locks.canAcquire({})).toBe(false);
    expect(locks.canAcquire({ locks: ["l"] })).toBe(false);
    locks.setDemand(owner, false);
    expect(locks.canAcquire({})).toBe(true);
  });

  test("a spurious exclusive release does not unblock later exclusive work", () => {
    const locks = new ScheduleLocks();
    locks.release({ exclusive: true });
    locks.acquire({ exclusive: true });
    expect(locks.canAcquire({})).toBe(false);
    expect(locks.canAcquire({ exclusive: true })).toBe(false);
  });

  test("an unknown owner's demand release is a no-op", () => {
    const locks = new ScheduleLocks();
    locks.setDemand({}, false);
    expect(locks.canAcquire({})).toBe(true);
  });

  test("changed resolves on the next release", async () => {
    const locks = new ScheduleLocks();
    let resolved = false;
    void locks.changed().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    locks.release({});
    await Promise.resolve();
    expect(resolved).toBe(true);
  });
});

interface Named {
  id: string;
}

type Lease<T> = Exclude<ReturnType<WorkScheduler<T>["tryNext"]>, null | "wait">;

function leaseOf<T>(r: ReturnType<WorkScheduler<T>["tryNext"]>): Lease<T> {
  if (r === null || r === "wait") throw new Error(`expected a lease, got ${String(r)}`);
  return r;
}

function scheduler(
  ids: string[],
  options: {
    claimOf?: (unit: Named[]) => UnitClaim;
    weightOf?: (unit: Named[]) => number;
    exclusiveWindow?: "start" | "end" | "inline";
    locks?: ScheduleLocks;
  } = {},
) {
  return createWorkScheduler<Named>(
    ids.map((id) => [{ id }]),
    {
      claimOf: options.claimOf ?? (() => ({})),
      ...(options.weightOf ? { weightOf: options.weightOf } : {}),
      ...(options.exclusiveWindow ? { exclusiveWindow: options.exclusiveWindow } : {}),
      ...(options.locks ? { locks: options.locks } : {}),
    },
  );
}

describe("createWorkScheduler", () => {
  test("units lease in queue order and drain to null", () => {
    const s = scheduler(["a", "b"]);
    expect(s.remaining()).toBe(2);
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("a");
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("b");
    expect(s.tryNext()).toBeNull();
    expect(s.remaining()).toBe(0);
  });

  test("empty units never become work", () => {
    const s = createWorkScheduler<Named>([[], [{ id: "a" }]], { claimOf: () => ({}) });
    expect(s.remaining()).toBe(1);
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("a");
    expect(s.tryNext()).toBeNull();
  });

  test("closed schedulers hand out nothing even with work pending", () => {
    const s = scheduler(["a"]);
    s.close();
    expect(s.tryNext()).toBeNull();
    expect(s.remaining()).toBe(1);
  });

  test("takeRemaining drains everything in queue order exactly once", () => {
    const s = scheduler(["a", "b", "c"]);
    s.tryNext();
    expect(s.takeRemaining().map((u) => u[0]?.id)).toEqual(["b", "c"]);
    expect(s.takeRemaining()).toEqual([]);
    expect(s.tryNext()).toBeNull();
  });

  test("the end window runs exclusive units after normal ones", () => {
    const s = scheduler(["n1", "e1"], {
      exclusiveWindow: "end",
      claimOf: (unit) => (unit[0]?.id.startsWith("e") ? { exclusive: true } : {}),
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("n1");
  });

  test("the start window runs exclusive units before normal ones", () => {
    const s = scheduler(["n1", "e1"], {
      exclusiveWindow: "start",
      claimOf: (unit) => (unit[0]?.id.startsWith("e") ? { exclusive: true } : {}),
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("e1");
  });

  test("the inline window follows queue order for leading normal units", () => {
    const s = scheduler(["n1", "e1"], {
      exclusiveWindow: "inline",
      claimOf: (unit) => (unit[0]?.id.startsWith("e") ? { exclusive: true } : {}),
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("n1");
  });

  test("the inline window claims a leading exclusive unit first", () => {
    const s = scheduler(["e1", "n1"], {
      exclusiveWindow: "inline",
      claimOf: (unit) => (unit[0]?.id.startsWith("e") ? { exclusive: true } : {}),
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("e1");
  });

  test("unconstrained units lease in queue order even with weights", () => {
    // Duration ordering happens upstream in buildOrderedWorkUnits: the scheduler's
    // weights only reprioritize constrained chains. Re-sorting here would trample
    // the upstream duration-hint order (v016 regression 2.5).
    const weights: Record<string, number> = { light: 1, heavy: 10 };
    const s = scheduler(["light", "heavy"], {
      weightOf: (unit) => weights[unit[0]?.id ?? ""] ?? 1,
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("light");
  });

  test("constrained heavier units lease first regardless of queue order", () => {
    const weights: Record<string, number> = { light: 1, heavy: 10 };
    const s = scheduler(["light", "heavy"], {
      claimOf: (unit) => ({ locks: [unit[0]?.id ?? ""] }),
      weightOf: (unit) => weights[unit[0]?.id ?? ""] ?? 1,
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("heavy");
  });

  test("NaN and negative constrained weights lease after positive ones", () => {
    const weights: Record<string, number> = { bad: Number.NaN, neg: -4, good: 1 };
    const s = scheduler(["bad", "neg", "good"], {
      claimOf: (unit) => ({ locks: [unit[0]?.id ?? ""] }),
      weightOf: (unit) => weights[unit[0]?.id ?? ""] ?? 1,
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("good");
  });

  test("a slot chain divides its weight by max when prioritizing", () => {
    // Both chains weigh 4 in total. The lock chain contributes 4/1 = 4, the slot
    // chain contributes (4/2)+(4/2) = 4 — a tie, so queue order wins and the lock
    // unit goes first. A weight*max mutation would total 16 for the slot chain
    // and lease the slot units first.
    const claims: Record<string, UnitClaim> = {
      lock: { locks: ["l"] },
      s1: { slots: [{ key: "s", max: 2 }] },
      s2: { slots: [{ key: "s", max: 2 }] },
    };
    const s = scheduler(["lock", "s1", "s2"], {
      claimOf: (unit) => claims[unit[0]?.id ?? ""] ?? {},
      weightOf: () => 4,
    });
    expect(leaseOf(s.tryNext()).unit[0]?.id).toBe("lock");
  });

  test("affinity lookahead never reaches past its window", () => {
    const s = scheduler(["a", "b", "c"]);
    // lookahead 2 covers indexes 0 and 1 only: c stays queued and a leases.
    const lease = s.tryNext({ lookahead: 2, matches: (unit) => unit[0]?.id === "c" });
    expect(leaseOf(lease).unit[0]?.id).toBe("a");
  });

  test("affinity leases a match inside its window", () => {
    const s = scheduler(["a", "b", "c"]);
    const lease = s.tryNext({ lookahead: 2, matches: (unit) => unit[0]?.id === "b" });
    expect(leaseOf(lease).unit[0]?.id).toBe("b");
  });

  test("affinity stops bypassing after lookahead-1 skips", () => {
    const s = scheduler(["a", "b", "c", "d"]);
    const pref = { lookahead: 2, matches: (unit: Named[]) => unit[0]?.id !== "a" };
    const first = leaseOf(s.tryNext(pref));
    expect(first.unit[0]?.id).toBe("b");
    first.release();
    // One bypass used: lookahead 2 allows no more, so the head leases next.
    expect(leaseOf(s.tryNext(pref)).unit[0]?.id).toBe("a");
  });

  test("next waits for a release instead of returning null early", async () => {
    const locks = new ScheduleLocks();
    const s = scheduler(["a", "b"], {
      locks,
      claimOf: () => ({ locks: ["shared"] }),
    });
    const first = leaseOf(s.tryNext());
    let done = false;
    const pending = s.next().then((lease) => {
      done = true;
      return lease;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    first.release();
    const lease = await pending;
    expect(done).toBe(true);
    expect(lease?.unit[0]?.id).toBe("b");
  });
});
