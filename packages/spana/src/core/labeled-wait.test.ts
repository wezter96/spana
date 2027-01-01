import { describe, expect, jest, test } from "bun:test";
import { rejectionOf } from "../testing/rejection-of.js";
import { timeSink, waitUntil } from "./labeled-wait.js";

async function flushMicrotasks(ticks = 20): Promise<void> {
  if (ticks <= 0) return;
  await Promise.resolve();
  await flushMicrotasks(ticks - 1);
}

const scopesKey = Symbol.for("spana.timeSinks.scopes");

function restoreScopes(original: unknown): void {
  if (original === undefined) Reflect.deleteProperty(globalThis, scopesKey);
  else Reflect.set(globalThis, scopesKey, original);
}

describe("timeSink.scope", () => {
  test("runs directly outside a flow timing scope", async () => {
    const original = Reflect.get(globalThis, scopesKey);
    Reflect.deleteProperty(globalThis, scopesKey);
    try {
      expect(await timeSink.scope("lock", () => "acquired")).toBe("acquired");
    } finally {
      restoreScopes(original);
    }
  });

  test.each([
    ["primitive", "not-a-scope"],
    ["missing userScope", {}],
    ["primitive userScope", { userScope: "not-a-scope" }],
    ["non-function getStore", { userScope: { getStore: "not-a-function" } }],
    ["missing labeled timer", { userScope: { getStore: () => ({}) } }],
    ["non-function labeled", { userScope: { getStore: () => ({ labeled: "not-a-function" }) } }],
  ])("runs directly when the timing scope is malformed: %s", async (_name, scopes) => {
    const original = Reflect.get(globalThis, scopesKey);
    Reflect.set(globalThis, scopesKey, scopes);
    try {
      expect(await timeSink.scope("lock", () => "acquired")).toBe("acquired");
    } finally {
      restoreScopes(original);
    }
  });

  test("delegates to the current labeled timer with the exact label", async () => {
    const original = Reflect.get(globalThis, scopesKey);
    const labels: string[] = [];
    const timer = {
      labeled: async <A>(label: string, fn: () => A | Promise<A>): Promise<A> => {
        labels.push(label);
        return await fn();
      },
    };
    Reflect.set(globalThis, scopesKey, {
      userScope: {
        getStore: () => timer,
      },
    });
    try {
      expect(await timeSink.scope("backend job", () => "done")).toBe("done");
      expect(labels).toEqual(["backend job"]);
    } finally {
      restoreScopes(original);
    }
  });
});

describe("waitUntil", () => {
  test("returns the first truthy value without polling again", async () => {
    const value = { ready: true };
    let calls = 0;
    const result = await waitUntil(
      "ready",
      () => {
        calls += 1;
        return value;
      },
      { timeout: 0 },
    );
    expect(result).toBe(value);
    expect(calls).toBe(1);
  });

  test("clears the pending timeout when the first value succeeds", async () => {
    jest.useFakeTimers();
    try {
      expect(await waitUntil("ready", () => true, { timeout: 100 })).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("clears the interrupted poll sleep when the timeout wins", async () => {
    jest.useFakeTimers();
    try {
      const outcome = rejectionOf(
        waitUntil("backend job", () => false, { timeout: 5, interval: 100 }),
      );
      await flushMicrotasks();
      expect(jest.getTimerCount()).toBe(2);
      jest.advanceTimersByTime(5);
      await flushMicrotasks();
      expect(await outcome).toBe('waitUntil("backend job") timed out after 5ms');
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("splits very large finite timeouts without extending them", async () => {
    jest.useFakeTimers();
    try {
      const timeout = 2_147_483_657;
      const outcome = rejectionOf(
        waitUntil("backend job", () => new Promise<boolean>(() => {}), { timeout }),
      );
      let settled = false;
      void outcome.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await flushMicrotasks();
      jest.advanceTimersByTime(2_147_483_647);
      await flushMicrotasks();
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(9);
      await flushMicrotasks();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(await outcome).toBe('waitUntil("backend job") timed out after 2147483657ms');
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("retries falsy results and thrown errors until a truthy result arrives", async () => {
    const values: Array<boolean | object> = [false, false, { state: "done" }];
    let calls = 0;
    const result = await waitUntil(
      "backend job",
      () => {
        const value = values[calls];
        calls += 1;
        if (calls === 2) throw new Error("not yet");
        return value;
      },
      { timeout: 500, interval: 1 },
    );
    expect(result).toEqual({ state: "done" });
    expect(calls).toBe(3);
  });

  test("does not clamp very large finite timeouts to one millisecond", async () => {
    const result = await waitUntil(
      "backend job",
      () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve("done"), 5);
        }),
      { timeout: 2_147_483_648, interval: 1 },
    );
    expect(result).toBe("done");
  });

  test("does not start another poll after the timeout fires between attempts", async () => {
    let calls = 0;
    expect(
      await rejectionOf(
        waitUntil(
          "backend job",
          () => {
            calls += 1;
            return false;
          },
          { timeout: 5, interval: 100 },
        ),
      ),
    ).toBe('waitUntil("backend job") timed out after 5ms');
    expect(calls).toBe(1);
  });

  test("times out with a rejected poll attempt as its cause", async () => {
    const cause = new Error("asynchronous backend failure");
    let caught: unknown;
    try {
      await waitUntil("backend job", () => Promise.reject(cause), { timeout: 0 });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    if (!(caught instanceof Error)) throw new Error("expected waitUntil to throw an Error");
    expect(caught.cause).toBe(cause);
  });

  test("times out when one poll attempt never settles", async () => {
    const outcome = await Promise.race([
      waitUntil("hung backend job", () => new Promise(() => {}), { timeout: 1 }).then(
        () => "resolved",
        () => "timed out",
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve("hung"), 50);
      }),
    ]);
    expect(outcome).toBe("timed out");
  });

  test("times out with the exact label and preserves the last thrown cause", async () => {
    const cause = new Error("backend still running");
    let caught: unknown;
    try {
      await waitUntil(
        "backend job",
        () => {
          throw cause;
        },
        { timeout: 0 },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    if (!(caught instanceof Error)) throw new Error("expected waitUntil to throw an Error");
    expect(caught.message).toBe('waitUntil("backend job") timed out after 0ms');
    expect(caught.cause).toBe(cause);
  });

  test("does not time out before the exact timeout boundary", async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      let rejection: unknown;
      const pending = waitUntil(
        "backend job",
        () => {
          calls += 1;
          return false;
        },
        { timeout: 5, interval: 100 },
      );
      void pending.catch((error: unknown) => {
        rejection = error;
      });
      await flushMicrotasks();

      jest.advanceTimersByTime(4);
      await flushMicrotasks();
      expect(rejection).toBeUndefined();
      expect(calls).toBe(1);

      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(rejection).toBeInstanceOf(Error);
      if (!(rejection instanceof Error)) throw new Error("expected waitUntil to reject");
      expect(rejection.message).toBe('waitUntil("backend job") timed out after 5ms');
      expect(calls).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("chunks host timeouts and sleeps beyond the 32-bit timer limit", async () => {
    jest.useFakeTimers();
    try {
      const maxHostTimeout = 2_147_483_647;
      let calls = 0;
      let rejection: unknown;
      const pending = waitUntil(
        "backend job",
        () => {
          calls += 1;
          return false;
        },
        { timeout: maxHostTimeout + 1, interval: maxHostTimeout + 10 },
      );
      void pending.catch((error: unknown) => {
        rejection = error;
      });
      await flushMicrotasks();

      jest.advanceTimersByTime(maxHostTimeout);
      await flushMicrotasks();
      expect(rejection).toBeUndefined();
      expect(calls).toBe(1);

      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(rejection).toBeInstanceOf(Error);
      if (!(rejection instanceof Error)) throw new Error("expected waitUntil to reject");
      expect(rejection.message).toBe('waitUntil("backend job") timed out after 2147483648ms');
      expect(calls).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("cancels timeout and sleep timers after the wait settles", async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      let timerCountAtSecondAttempt = -1;
      const pending = waitUntil(
        "backend job",
        () => {
          calls += 1;
          if (calls === 2) {
            timerCountAtSecondAttempt = jest.getTimerCount();
            return true;
          }
          return false;
        },
        { timeout: 10_000, interval: 5 },
      );
      await flushMicrotasks();
      expect(jest.getTimerCount()).toBe(2);

      jest.advanceTimersByTime(5);
      await flushMicrotasks();
      expect(await pending).toBe(true);
      expect(timerCountAtSecondAttempt).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test.each([
    [
      { timeout: Number.NaN },
      "waitUntil timeout must be a finite non-negative number of milliseconds",
    ],
    [
      { timeout: Number.POSITIVE_INFINITY },
      "waitUntil timeout must be a finite non-negative number of milliseconds",
    ],
    [{ timeout: -1 }, "waitUntil timeout must be a finite non-negative number of milliseconds"],
    [
      { interval: Number.NaN },
      "waitUntil interval must be a finite positive number of milliseconds",
    ],
    [
      { interval: Number.POSITIVE_INFINITY },
      "waitUntil interval must be a finite positive number of milliseconds",
    ],
    [{ interval: 0 }, "waitUntil interval must be a finite positive number of milliseconds"],
    [{ interval: -1 }, "waitUntil interval must be a finite positive number of milliseconds"],
  ])("rejects non-finite or invalid timing options %j", async (options, message) => {
    expect(await rejectionOf(waitUntil("job", () => true, options))).toBe(message);
  });
});
