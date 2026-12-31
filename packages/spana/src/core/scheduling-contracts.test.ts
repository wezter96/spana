import { describe, expect, it } from "bun:test";
import { createWorkScheduler, ScheduleLocks, unitClaim } from "./scheduling.js";

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}

describe("work scheduler pure contracts", () => {
  it("treats only a leading at-sign as scheduler tag syntax", () => {
    expect(
      unitClaim([{ config: { tags: ["team@exclusive"] } }], { exclusiveTags: ["exclusive"] }),
    ).toEqual({});
    expect(
      unitClaim([{ config: { tags: ["@exclusive"] } }], { exclusiveTags: ["exclusive"] }),
    ).toEqual({ exclusive: true });
  });

  it("combines exact tag locks once and omits empty lock claims", () => {
    expect(
      unitClaim([{ config: { tags: ["@settings"] } }], { locks: { settings: ["db"] } }),
    ).toEqual({
      locks: ["db"],
    });
    expect(
      unitClaim(
        [{ config: { tags: ["settings"], locks: ["db"] } }, { config: { locks: ["db", "other"] } }],
        { locks: { settings: ["db"] } },
      ),
    ).toEqual({ locks: ["db", "other"] });
    expect(
      unitClaim([{ config: { tags: ["unmatched"] } }], { locks: { settings: ["db"] } }),
    ).toEqual({});
  });

  it("releases exact lock counts and uses exclusive demand as writer preference", () => {
    const locks = new ScheduleLocks();
    const owner = {};
    locks.acquire({ locks: ["db"] });
    expect(locks.canAcquire({ locks: ["db"] })).toBe(false);
    locks.release({ locks: ["db"] });
    expect(locks.canAcquire({ locks: ["db"] })).toBe(true);

    locks.setDemand(owner, true);
    expect(locks.canAcquire({})).toBe(false);
    expect(locks.canAcquire({ exclusive: true })).toBe(true);
    locks.setDemand(owner, false);
    expect(locks.canAcquire({})).toBe(true);
  });

  it("orders end-window exclusive units after ordinary work", () => {
    const scheduler = createWorkScheduler([["free-1"], ["alone"], ["free-2"]], {
      claimOf: ([name]) => (name === "alone" ? { exclusive: true } : {}),
      exclusiveWindow: "end",
    });
    const first = scheduler.tryNext();
    if (first === null || first === "wait") throw new Error("expected free-1");
    expect(first.unit).toEqual(["free-1"]);
    first.release();
    const second = scheduler.tryNext();
    if (second === null || second === "wait") throw new Error("expected free-2");
    expect(second.unit).toEqual(["free-2"]);
    second.release();
    const exclusive = scheduler.tryNext();
    if (exclusive === null || exclusive === "wait") throw new Error("expected alone");
    expect(exclusive.unit).toEqual(["alone"]);
    exclusive.release();
    scheduler.close();
  });

  it("orders inline exclusive units exactly where they appear", () => {
    const scheduler = createWorkScheduler([["free"], ["alone"]], {
      claimOf: ([name]) => (name === "alone" ? { exclusive: true } : {}),
      exclusiveWindow: "inline",
    });
    const first = scheduler.tryNext();
    if (first === null || first === "wait") throw new Error("expected free");
    expect(first.unit).toEqual(["free"]);
    first.release();
    const exclusive = scheduler.tryNext();
    if (exclusive === null || exclusive === "wait") throw new Error("expected alone");
    expect(exclusive.unit).toEqual(["alone"]);
    exclusive.release();
    scheduler.close();
  });

  it("prioritizes the longest constrained chain by normalized slot demand", () => {
    const scheduler = createWorkScheduler([["a1"], ["b1"], ["a2"]], {
      claimOf: ([name]) =>
        name?.startsWith("a") ? { slots: [{ key: "a", max: 2 }] } : { locks: ["b"] },
      weightOf: ([name]) => (name?.startsWith("a") ? 10 : 20),
    });
    const first = scheduler.tryNext();
    if (first === null || first === "wait") throw new Error("expected b1");
    expect(first.unit).toEqual(["b1"]);
    first.release();
    scheduler.close();
  });
});

describe("work scheduler lifecycle contracts", () => {
  it("wakes a waiter when remaining work is taken", async () => {
    const scheduler = createWorkScheduler([["first"], ["second"]], {
      claimOf: () => ({ locks: ["db"] }),
    });
    const held = scheduler.tryNext();
    if (held === null || held === "wait") throw new Error("expected the first lease");
    const waiting = scheduler.next();
    expect(scheduler.takeRemaining()).toEqual([["second"]]);
    expect(await within(waiting, 500)).toBeNull();
    held.release();
    scheduler.close();
  });

  it("wakes a waiter when the scheduler closes", async () => {
    const scheduler = createWorkScheduler([["first"], ["second"]], {
      claimOf: () => ({ locks: ["db"] }),
    });
    const held = scheduler.tryNext();
    if (held === null || held === "wait") throw new Error("expected the first lease");
    const waiting = scheduler.next();
    scheduler.close();
    expect(await within(waiting, 500)).toBeNull();
    held.release();
  });
});
