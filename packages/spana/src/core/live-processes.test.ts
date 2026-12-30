import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { killProcessTree, trackLiveProcess, untrackLiveProcess } from "./live-processes.js";
import { uncheckedCast } from "./unchecked-generic.js";

function fakeChild(pid: number | undefined): {
  child: ChildProcess;
  killCalls: Array<NodeJS.Signals | undefined>;
} {
  const killCalls: Array<NodeJS.Signals | undefined> = [];
  const child = uncheckedCast<ChildProcess>({
    pid,
    kill: (signal?: NodeJS.Signals) => {
      killCalls.push(signal);
      return true;
    },
  });
  return { child, killCalls };
}

function withProcessKill<T>(
  implementation: (pid: number, signal: NodeJS.Signals) => boolean,
  run: (calls: Array<[number, NodeJS.Signals]>) => T,
): T {
  const originalKill: typeof process.kill = Reflect.get(process, "kill");
  const calls: Array<[number, NodeJS.Signals]> = [];
  process.kill = uncheckedCast<typeof process.kill>((pid: number, signal: NodeJS.Signals) => {
    calls.push([pid, signal]);
    return implementation(pid, signal);
  });
  try {
    return run(calls);
  } finally {
    Reflect.set(process, "kill", originalKill);
  }
}

describe("killProcessTree", () => {
  test("ignores missing and current-process pids without signaling anything", () => {
    const missing = fakeChild(undefined);
    const current = fakeChild(process.pid);
    killProcessTree(missing.child, "SIGTERM");
    killProcessTree(current.child, "SIGTERM");
    expect(missing.killCalls).toEqual([]);
    expect(current.killCalls).toEqual([]);
  });

  test("targets the detached process group on posix", () => {
    const { child, killCalls } = fakeChild(12345);
    withProcessKill(
      () => true,
      (calls) => {
        killProcessTree(child, "SIGTERM");
        expect(calls).toEqual([[-12345, "SIGTERM"]]);
        expect(killCalls).toEqual([]);
      },
    );
  });

  test("falls back to the direct child when process-group signaling fails", () => {
    const { child, killCalls } = fakeChild(12345);
    withProcessKill(
      () => {
        throw new Error("ESRCH");
      },
      (calls) => {
        killProcessTree(child, "SIGKILL");
        expect(calls).toEqual([[-12345, "SIGKILL"]]);
        expect(killCalls).toEqual(["SIGKILL"]);
      },
    );
  });
});

describe("trackLiveProcess", () => {
  test("installs cleanup listeners once and removes them after the last untrack", () => {
    const first = fakeChild(12345).child;
    const second = fakeChild(12346).child;
    const before = {
      exit: process.listenerCount("exit"),
      sigint: process.listenerCount("SIGINT"),
      sigterm: process.listenerCount("SIGTERM"),
    };
    try {
      trackLiveProcess(first);
      expect(process.listenerCount("exit")).toBe(before.exit + 1);
      expect(process.listenerCount("SIGINT")).toBe(before.sigint + 1);
      expect(process.listenerCount("SIGTERM")).toBe(before.sigterm + 1);

      trackLiveProcess(second, "/tmp/spana-live-test");
      expect(process.listenerCount("exit")).toBe(before.exit + 1);
      expect(process.listenerCount("SIGINT")).toBe(before.sigint + 1);
      expect(process.listenerCount("SIGTERM")).toBe(before.sigterm + 1);

      untrackLiveProcess(first);
      expect(process.listenerCount("exit")).toBe(before.exit + 1);
      untrackLiveProcess(second);
      expect(process.listenerCount("exit")).toBe(before.exit);
      expect(process.listenerCount("SIGINT")).toBe(before.sigint);
      expect(process.listenerCount("SIGTERM")).toBe(before.sigterm);
    } finally {
      untrackLiveProcess(first);
      untrackLiveProcess(second);
    }
  });
});
