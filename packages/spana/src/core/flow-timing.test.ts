import { Predicate } from "effect";
import { WaitTimeoutError } from "../errors.js";
import { describe, expect, test } from "bun:test";
import { FlowTimer } from "./flow-timing.js";
import { timeSink, waitUntil } from "./labeled-wait.js";

// Imported after flow-timing has run, as spana imports flow files: Bun binds a builtin's named
// export when the importing module is linked, so a static import here would see the unpatched one.
const { setTimeout: sleepP } = await import("node:timers/promises");

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function expectDefined<T>(value: T | undefined, label = "value"): T {
  expect(value).toBeDefined();
  if (value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

describe("FlowTimer", () => {
  test("counts top-level calls by name, through returned frames and matchers", async () => {
    const timer = new FlowTimer();
    const frame = { tap: async () => {} };
    const raw = {
      evaluate: async () => {
        await raw.isVisible(); // nested: part of evaluate, not counted on its own
        return 1;
      },
      isVisible: async () => true,
      frame: () => frame,
    };
    const matcher = { toHaveText: async () => {}, not: { toBeVisible: async () => {} } };
    const app = timer.instrument(raw, "app");
    const expectFn = timer.instrument((_sel: unknown) => matcher, "expect");
    await timer.phase("bodyMs", async () => {
      expect(await app.evaluate()).toBe(1);
      await app.evaluate();
      await app.isVisible();
      await app.frame().tap();
      await expectFn("x").toHaveText();
      await expectFn("x").not.toBeVisible();
    });
    const t = timer.snapshot();
    expect(Object.fromEntries(Object.entries(t.calls).map(([k, v]) => [k, v.count]))).toEqual({
      "app.evaluate": 2,
      "app.isVisible": 1,
      "app.frame": 1,
      "frame.tap": 1,
      expect: 2,
      "expect.toHaveText": 1,
      "expect.not.toBeVisible": 1,
    });
  });

  test("userCodeMs is the body time outside calls; a failing call is still counted", async () => {
    const timer = new FlowTimer();
    const app = timer.instrument(
      {
        slow: () => tick(30),
        fail: async () => {
          throw new Error("boom");
        },
      },
      "app",
    );
    await timer.phase("bodyMs", async () => {
      await app.slow();
      await tick(40); // the flow's own code
      await app.fail().catch(() => {});
    });
    const t = timer.snapshot();
    expect(t.calls["app.fail"]?.count).toBe(1);
    expect(t.calls["app.slow"]?.ms).toBeGreaterThanOrEqual(20);
    expect(t.userCodeMs).toBeGreaterThanOrEqual(25);
    expect(t.userCodeMs).toBeLessThan(t.bodyMs);
  });

  test("a read-only, non-configurable property is returned as it is (Proxy invariant)", () => {
    const timer = new FlowTimer();
    const not = { toHaveURL: async () => {} };
    const fn = Object.defineProperty((_s: unknown) => ({}), "not", {
      value: not,
      enumerable: true,
    });
    const wrapped = timer.instrument(fn, "expect");
    expect(Reflect.get(wrapped, "not")).toBe(not);
  });
});

describe("FlowTimer time sinks (0.29)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("Node timers the flow awaits count as fixed sleeps, with the flow's call site", async () => {
    const timer = new FlowTimer({ sourcePath: import.meta.path });
    const app = timer.instrument({ tap: () => tick(5) }, "app");
    await timer.phase("bodyMs", () =>
      timer.userCode(async () => {
        await app.tap();
        await sleep(60);
        await sleep(60); // a second sleep: a second site
        await new Promise((r) => setTimeout(r, 5)); // under the threshold: a yield, not a sleep
      }),
    );
    const sinks = expectDefined(timer.snapshot().sinks, "sinks");
    expect(sinks.sleepMs).toBeGreaterThanOrEqual(110);
    expect(sinks.sleepMs).toBeLessThan(200);
    const site = expectDefined(
      sinks.sites.find((s) => s.kind === "sleep"),
      "sleep site",
    );
    expect(site.site).toMatch(/flow-timing\.test\.ts:\d+$/);
    expect(site.delayMs).toBe(60);
    expect(sinks.sites.filter((s) => s.kind === "sleep").reduce((n, s) => n + s.count, 0)).toBe(2);
  });

  test("node:timers/promises sleeps count too; timers inside app calls and cleared timers do not", async () => {
    const timer = new FlowTimer({ sourcePath: import.meta.path });
    const app = timer.instrument({ slow: () => sleep(80) }, "app");
    await timer.phase("bodyMs", () =>
      timer.userCode(async () => {
        await app.slow(); // spana's own wait: not a fixed sleep of the flow
        clearTimeout(setTimeout(() => {}, 500)); // never fires
        await sleepP(50);
      }),
    );
    const sinks = expectDefined(timer.snapshot().sinks, "sinks");
    expect(sinks.sleepMs).toBeGreaterThanOrEqual(45);
    expect(sinks.sleepMs).toBeLessThan(75);
    // Counted once, although Bun's timers/promises sleep calls the global setTimeout inside.
    const sleeps = sinks.sites.filter((x) => x.kind === "sleep");
    expect(sleeps.map((x) => [x.delayMs, x.count])).toEqual([[50, 1]]);
  });

  test("calls that run to their timeout are counted apart from their category", async () => {
    const timer = new FlowTimer({ sourcePath: import.meta.path });
    const timeoutError = new WaitTimeoutError({
      message: "Element not found within 300ms",
      selector: { text: "never" },
      timeoutMs: 300,
    });
    const app = timer.instrument(
      {
        openLink: () => tick(20),
        tap: () => tick(10),
        isVisible: async (_s: unknown, o?: { timeout?: number }) => {
          await tick(o?.timeout ?? 0);
          return false;
        },
        waitForFunction: async () => {
          await tick(250);
          throw timeoutError;
        },
        evaluate: () => tick(5),
      },
      "app",
    );
    const expectFn = timer.instrument((_s: unknown) => ({ toBeVisible: () => tick(15) }), "expect");
    await timer.phase("bodyMs", () =>
      timer.userCode(async () => {
        await app.openLink();
        await app.tap();
        await expectFn("x").toBeVisible();
        await app.isVisible("y", { timeout: 200 });
        await app.waitForFunction().catch(() => {});
      }),
    );
    const s = expectDefined(timer.snapshot().sinks, "sinks");
    expect(s.navigationMs).toBeGreaterThanOrEqual(15);
    expect(s.actionMs).toBeGreaterThanOrEqual(5);
    expect(s.actionMs).toBeLessThan(100);
    expect(s.assertionMs).toBeGreaterThanOrEqual(10);
    expect(s.assertionMs).toBeLessThan(100);
    expect(s.timedOutMs).toBeGreaterThanOrEqual(420);
    const timeouts = s.sites.filter((x) => x.kind === "timeout").map((x) => x.call);
    expect(
      timeouts.toSorted((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0)),
    ).toEqual(["app.isVisible", "app.waitForFunction"]);
    expect(s.sites.find((x) => x.call === "app.isVisible")?.site).toMatch(
      /flow-timing\.test\.ts:\d+$/,
    );
  });

  test("a slow app.evaluate is reported as a page-side wait", async () => {
    const timer = new FlowTimer({ sourcePath: import.meta.path, slowEvaluateMs: 50 });
    const app = timer.instrument({ evaluate: () => tick(80) }, "app");
    await timer.phase("bodyMs", () => timer.userCode(() => app.evaluate()));
    const s = expectDefined(timer.snapshot().sinks, "sinks");
    expect(s.slowEvaluateMs).toBeGreaterThanOrEqual(70);
    expect(s.actionMs).toBeLessThan(20);
    expect(s.sites[0]?.kind).toBe("evaluate");
  });

  test("buckets add up to the flow's measured phases", async () => {
    const timer = new FlowTimer();
    const app = timer.instrument({ tap: () => tick(20) }, "app");
    timer.add("setupMs", 10);
    await timer.phase("bodyMs", () =>
      timer.userCode(async () => {
        await app.tap();
        await sleep(40);
      }),
    );
    const t = timer.snapshot();
    const s = expectDefined(t.sinks, "sinks");
    const sum =
      s.sleepMs +
      s.timedOutMs +
      s.slowEvaluateMs +
      s.navigationMs +
      s.actionMs +
      s.assertionMs +
      s.otherMs;
    expect(Math.abs(sum - (t.setupMs + t.hooksMs + t.bodyMs + t.artifactsMs))).toBeLessThan(1);
  });
});

describe("labeled waits (0.30.1)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("sleeps and calls inside timeSink.scope(label) count to that label, not fixed sleeps", async () => {
    const timer = new FlowTimer({ sourcePath: import.meta.path });
    const app = timer.instrument({ evaluate: () => tick(10) }, "app");
    await timer.phase("bodyMs", () =>
      timer.userCode(async () => {
        await timeSink.scope("lock", async () => {
          for (let i = 0; i < 3; i++) {
            await app.evaluate();
            await sleep(40);
          }
        });
        await sleep(30); // a plain sleep still counts as one
      }),
    );
    const t = timer.snapshot();
    const s = expectDefined(t.sinks, "sinks");
    expect(s.sleepMs).toBeGreaterThanOrEqual(25);
    expect(s.sleepMs).toBeLessThan(70);
    expect(s.waits?.lock?.count).toBe(1);
    expect(s.waits?.lock?.ms).toBeGreaterThanOrEqual(140);
    expect(s.actionMs).toBeLessThan(10);
    expect(t.calls["wait:lock"]?.count).toBe(1);
    const labeledWaitMs = expectDefined(s.labeledWaitMs, "labeledWaitMs");
    const sum =
      s.sleepMs +
      s.timedOutMs +
      s.slowEvaluateMs +
      s.navigationMs +
      s.actionMs +
      s.assertionMs +
      s.otherMs +
      labeledWaitMs;
    expect(Math.abs(sum - (t.setupMs + t.hooksMs + t.bodyMs + t.artifactsMs))).toBeLessThan(1);
  });

  test("a labeled scope in beforeEach (hooks) is taken out of other", async () => {
    const timer = new FlowTimer();
    await timer.phase("hooksMs", () =>
      timer.userCode(() => timeSink.scope("seed", () => sleep(60))),
    );
    const s = expectDefined(timer.snapshot().sinks, "sinks");
    expect(s.sleepMs).toBe(0);
    expect(s.waits?.seed?.ms).toBeGreaterThanOrEqual(55);
    expect(s.otherMs).toBeLessThan(15);
  });

  test("waitUntil polls until the condition holds and counts under its label", async () => {
    const timer = new FlowTimer();
    let n = 0;
    const value = await timer.phase("bodyMs", () =>
      timer.userCode(() =>
        waitUntil("backend job", async () => (++n >= 3 ? "done" : undefined), { interval: 30 }),
      ),
    );
    expect(value).toBe("done");
    expect(n).toBe(3);
    const s = expectDefined(timer.snapshot().sinks, "sinks");
    expect(s.sleepMs).toBe(0);
    expect(s.waits?.["backend job"]?.ms).toBeGreaterThanOrEqual(55);
  });

  test("waitUntil throws a timeout naming its label; nested scopes count once, to the outer label", async () => {
    const timer = new FlowTimer();
    const error = await timer
      .phase("bodyMs", () =>
        timer.userCode(() =>
          timeSink.scope("outer", () =>
            waitUntil("inner", () => false, { timeout: 120, interval: 20 }),
          ),
        ),
      )
      .then(
        () => undefined,
        (e: unknown) => (Predicate.isError(e) ? e : undefined),
      );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toMatch(/waitUntil\("inner"\) timed out after 120ms/);
    const s = expectDefined(timer.snapshot().sinks, "sinks");
    const waits = expectDefined(s.waits, "waits");
    expect(Object.keys(waits)).toEqual(["outer"]);
  });

  test("outside a flow, scope and waitUntil just run", async () => {
    expect(await timeSink.scope("x", async () => 7)).toBe(7);
    expect(await waitUntil("y", () => 1)).toBe(1);
  });
});
