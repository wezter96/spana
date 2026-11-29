import { describe, expect, test } from "bun:test";
import { FlowTimer } from "./flow-timing.js";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    expect(t.calls["app.fail"]!.count).toBe(1);
    expect(t.calls["app.slow"]!.ms).toBeGreaterThanOrEqual(20);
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
    const wrapped = timer.instrument(fn, "expect") as unknown as { not: unknown };
    expect(wrapped.not).toBe(not);
  });
});
