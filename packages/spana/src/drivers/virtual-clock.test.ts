import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  DEFAULT_IDLE_ADVANCE_MS,
  FLUSH_ADVANCE_MS,
  advanceFrames,
  advanceIdleCall,
  advanceRunningClock,
  callClock,
  idleAdvanceMs,
  PAGE_NATIVE,
  UNINSTALL_CLOCK_SNIPPET,
  parseClockTime,
  prepareFlowClock,
  resumeClock,
  setClock,
} from "./virtual-clock.js";

describe("parseClockTime", () => {
  test("accepts finite dates, epoch numbers, and date strings", () => {
    expect(parseClockTime(undefined)).toBeUndefined();
    expect(parseClockTime(new Date(0))).toBe(0);
    expect(parseClockTime(1234.5)).toBe(1234.5);
    expect(parseClockTime("2026-01-02T03:04:05.000Z")).toBe(Date.parse("2026-01-02T03:04:05.000Z"));
  });

  test("rejects invalid dates, non-finite numbers, and malformed strings", () => {
    expect(parseClockTime(new Date(Number.NaN))).toBeUndefined();
    expect(parseClockTime(Number.NaN)).toBeUndefined();
    expect(parseClockTime(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(parseClockTime("not a date")).toBeUndefined();
  });
});

describe("advanceIdleCall", () => {
  test("emits exact bounded clock-advance calls", () => {
    expect(advanceIdleCall(undefined, DEFAULT_IDLE_ADVANCE_MS)).toBe(
      "advanceIdle(5000, 1000, false)",
    );
    expect(advanceIdleCall(undefined, FLUSH_ADVANCE_MS)).toBe("advanceIdle(3600000, 1000, false)");
    expect(advanceIdleCall({ maxAdvanceMs: 25, maxSteps: 3, includeIntervals: true }, 5000)).toBe(
      "advanceIdle(25, 3, true)",
    );
    expect(advanceIdleCall({ includeIntervals: false }, 5000)).toBe(
      "advanceIdle(5000, 1000, false)",
    );
    expect(advanceIdleCall({ maxAdvanceMs: 0 }, 5000)).toBe("advanceIdle(0, 1000, false)");
  });

  test("rejects non-finite, negative, fractional, and zero-step bounds before generating page code", () => {
    for (const maxAdvanceMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => advanceIdleCall({ maxAdvanceMs }, 5000)).toThrow("maxAdvanceMs");
    }
    for (const maxSteps of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5]) {
      expect(() => advanceIdleCall({ maxSteps }, 5000)).toThrow("maxSteps");
    }
  });
});

type TestClockDriver = Parameters<typeof setClock>[0];
type EvaluateStep = { value: unknown } | { error: Error };

function clockDriver(
  evaluateSteps: EvaluateStep[] = [],
  options: { setClockInitScript?: boolean; addInitScript?: boolean } = {},
) {
  const calls: Array<{ kind: string; script: unknown }> = [];
  const includeSet = options.setClockInitScript !== false;
  const includeAdd = options.addInitScript === true;
  const driver = uncheckedCast<TestClockDriver>({
    evaluate: (script: string) => {
      calls.push({ kind: "evaluate", script });
      const step = evaluateSteps.shift() ?? { value: null };
      return "error" in step ? Effect.fail(step.error) : Effect.succeed(step.value);
    },
    ...(includeSet
      ? {
          setClockInitScript: (script: string | null) => {
            calls.push({ kind: "setClockInitScript", script });
            return Effect.undefined;
          },
        }
      : {}),
    ...(includeAdd
      ? {
          addInitScript: (script: string) => {
            calls.push({ kind: "addInitScript", script });
            return Effect.undefined;
          },
        }
      : {}),
  });
  return { driver, calls };
}

const state = (overrides: Record<string, unknown> = {}) => ({
  now: 1_500,
  mode: "paused",
  offsetMs: -100,
  ...overrides,
});

describe("virtual clock driver contracts", () => {
  test("setClock and advanceFrames reject non-finite counts before touching the driver", async () => {
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const { driver, calls } = clockDriver();
      expect(await rejectionOf(setClock(driver, ms, "paused"))).toBe(
        `clock time must be finite, got ${ms}`,
      );
      expect(calls).toEqual([]);
    }
    for (const count of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      const { driver, calls } = clockDriver();
      expect(await rejectionOf(advanceFrames(driver, count))).toBe(
        `frame count must be a non-negative safe integer, got ${count}`,
      );
      expect(calls).toEqual([]);
    }
  });

  test("setClock persists a valid page state instead of the pre-install script", async () => {
    const { driver, calls } = clockDriver([{ value: state() }]);
    await setClock(driver, 1_234, "paused");
    expect(calls.map((call) => call.kind)).toEqual(["evaluate", "setClockInitScript"]);
    const persisted = calls[1]?.script;
    if (typeof persisted !== "string") throw new Error("expected a persisted clock script");
    expect(persisted).toContain("let stoppedAt = 1500;");
    expect(persisted).not.toContain("let stoppedAt = 1234;");
    expect(persisted).toContain('"paused"');
  });

  test("setClock falls back to the original script after evaluation failure or malformed state", async () => {
    for (const step of [
      { error: new Error("no page") },
      { value: state({ now: Number.NaN }) },
      { value: state({ mode: "bogus" }) },
    ]) {
      const { driver, calls } = clockDriver([step]);
      await setClock(driver, 1_234, "paused");
      const persisted = calls[1]?.script;
      if (typeof persisted !== "string") throw new Error("expected a persisted clock script");
      expect(persisted).toContain("let stoppedAt = 1234;");
    }
  });

  test("setClock uses addInitScript only when atomic clock persistence is unavailable", async () => {
    const { driver, calls } = clockDriver([{ error: new Error("no page") }], {
      setClockInitScript: false,
      addInitScript: true,
    });
    await setClock(driver, 1_234, "paused");
    expect(calls.map((call) => call.kind)).toEqual(["evaluate", "addInitScript"]);

    const resume = clockDriver([{ value: null }], {
      setClockInitScript: false,
      addInitScript: true,
    });
    await resumeClock(resume.driver);
    expect(resume.calls.map((call) => call.kind)).toEqual(["evaluate"]);
  });

  test("callClock persists only valid before/after states that actually moved", async () => {
    const run = async (before: unknown, after: unknown) => {
      const value = { result: "done", before, after };
      const { driver, calls } = clockDriver([{ value }]);
      expect(await callClock<string>(driver, "fastForward", "fastForward(10)")).toBe("done");
      expect(calls[0]?.script).toContain("clock.fastForward(10)");
      expect(calls[0]?.script).toContain("app.clock.fastForward()");
      return calls.map((call) => call.kind);
    };
    expect(await run(state({ now: 1 }), state({ now: 2 }))).toEqual([
      "evaluate",
      "setClockInitScript",
    ]);
    expect(
      await run(state({ mode: "running", offsetMs: 1 }), state({ mode: "running", offsetMs: 2 })),
    ).toEqual(["evaluate", "setClockInitScript"]);
    expect(await run(state({ now: 1 }), state({ now: 1 }))).toEqual(["evaluate"]);
    expect(
      await run(state({ mode: "running", offsetMs: 1 }), state({ mode: "running", offsetMs: 1 })),
    ).toEqual(["evaluate"]);
    expect(await run(state(), state({ now: Number.NaN }))).toEqual(["evaluate"]);
  });

  test("frame advance and running-clock advancement persist only valid moved states", async () => {
    const frames = clockDriver([{ value: state() }]);
    await advanceFrames(frames.driver, 2);
    expect(frames.calls.map((call) => call.kind)).toEqual(["evaluate", "setClockInitScript"]);
    expect(frames.calls[0]?.script).toContain("clock.nextFrame(2)");

    const noClock = clockDriver([{ value: null }]);
    await advanceFrames(noClock.driver, 0);
    expect(noClock.calls.map((call) => call.kind)).toEqual(["evaluate"]);

    const running = clockDriver([{ value: state({ mode: "running" }) }]);
    expect(await advanceRunningClock(running.driver, 25)).toBe(true);
    expect(running.calls.map((call) => call.kind)).toEqual(["evaluate", "setClockInitScript"]);
    expect(running.calls[0]?.script).toContain("advanceIdle(25, 1000, false)");

    const malformed = clockDriver([{ value: state({ offsetMs: Number.POSITIVE_INFINITY }) }]);
    expect(await advanceRunningClock(malformed.driver, 25)).toBe(false);
    expect(malformed.calls.map((call) => call.kind)).toEqual(["evaluate"]);
  });

  test("resumeClock clears persistence without a valid remaining clock state", async () => {
    for (const step of [
      { value: null },
      { error: new Error("page closed") },
      { value: state({ now: Number.NEGATIVE_INFINITY }) },
    ]) {
      const { driver, calls } = clockDriver([step]);
      await resumeClock(driver);
      expect(calls.map((call) => call.kind)).toEqual(["evaluate", "setClockInitScript"]);
      expect(calls[1]?.script).toBeNull();
    }
    const valid = clockDriver([{ value: state() }]);
    await resumeClock(valid.driver);
    expect(valid.calls.map((call) => call.kind)).toEqual(["evaluate", "setClockInitScript"]);
    expect(valid.calls[1]?.script).not.toBeNull();
  });

  test("prepareFlowClock validates configured time and returns a first-page installation step", async () => {
    const unset = clockDriver();
    expect(await prepareFlowClock(unset.driver, undefined, "web")).toBeUndefined();
    expect(unset.calls).toEqual([]);

    const invalid = clockDriver();
    expect(await rejectionOf(prepareFlowClock(invalid.driver, { time: "not a date" }, "web"))).toBe(
      'defaults.virtualClock.time is not a date: "not a date"',
    );
    expect(invalid.calls).toEqual([]);

    const ready = clockDriver();
    const installFirstPage = await prepareFlowClock(ready.driver, true, "web");
    if (!installFirstPage) throw new Error("expected a first-page installation step");
    expect(ready.calls.map((call) => call.kind)).toEqual(["setClockInitScript"]);
    await installFirstPage();
    expect(ready.calls.map((call) => call.kind)).toEqual(["setClockInitScript", "evaluate"]);
    expect(ready.calls[0]?.script).toBe(ready.calls[1]?.script);
  });

  test("clock script versions increase across reinstallations", async () => {
    const { driver, calls } = clockDriver([
      { error: new Error("no page") },
      { error: new Error("no page") },
    ]);
    await setClock(driver, 1, "paused");
    await setClock(driver, 2, "paused");
    const versions = calls
      .filter((call) => call.kind === "setClockInitScript")
      .map((call) => Number(/__spanaClockInitVersion = (-?\d+)/.exec(String(call.script))?.[1]));
    expect(versions).toHaveLength(2);
    expect(versions[1]).toBeGreaterThan(versions[0] ?? 0);
  });

  test("running states persist as offsets while fixed and paused states persist as fixed times", async () => {
    const persistFor = async (mode: "running" | "fixed" | "paused") => {
      const pageState = state({ mode, now: 1_500, offsetMs: -100 });
      const { driver, calls } = clockDriver([{ value: pageState }]);
      await setClock(driver, 1_234, mode);
      const persisted = calls[1]?.script;
      if (typeof persisted !== "string") throw new Error("expected a persisted clock script");
      return persisted;
    };
    const running = await persistFor("running");
    expect(running).toContain("origDateNow() + -100");
    expect(running).not.toContain("let stoppedAt = 1500;");
    for (const mode of ["fixed", "paused"] as const) {
      expect(await persistFor(mode)).toContain("let stoppedAt = 1500;");
    }
  });

  test("undefined clock starts use zero offset when running and realtime when stopped", async () => {
    const running = clockDriver([{ error: new Error("no page") }]);
    await setClock(running.driver, undefined, "running");
    const runningScript = running.calls[1]?.script;
    if (typeof runningScript !== "string") throw new Error("expected a persisted clock script");
    expect(runningScript).toContain("origDateNow() + 0");

    const paused = clockDriver([{ error: new Error("no page") }]);
    await setClock(paused.driver, undefined, "paused");
    const pausedScript = paused.calls[1]?.script;
    if (typeof pausedScript !== "string") throw new Error("expected a persisted clock script");
    expect(pausedScript).not.toContain("origDateNow() + 0");
    expect(pausedScript).toMatch(/let stoppedAt = \d+;/);
  });

  test("prepareFlowClock supports addInitScript fallback and encodes configured time as an offset", async () => {
    const addOnly = clockDriver([], { setClockInitScript: false, addInitScript: true });
    expect(await prepareFlowClock(addOnly.driver, true, "web")).toBeDefined();
    expect(addOnly.calls.map((call) => call.kind)).toEqual(["addInitScript"]);

    const unsupported = uncheckedCast<TestClockDriver>({});
    expect(await prepareFlowClock(unsupported, true, "android")).toBeUndefined();

    const timed = clockDriver();
    expect(await prepareFlowClock(timed.driver, { time: 0 }, "web")).toBeDefined();
    const script = timed.calls[0]?.script;
    if (typeof script !== "string") throw new Error("expected a persisted clock script");
    expect(script).toMatch(/origDateNow\(\) \+ -\d+/);
    expect(script).toContain('let clockMode = "running";');

    const current = clockDriver();
    expect(await prepareFlowClock(current.driver, true, "web")).toBeDefined();
    expect(current.calls[0]?.script).toContain("origDateNow() + 0");
    const objectWithoutTime = clockDriver();
    expect(await prepareFlowClock(objectWithoutTime.driver, {}, "web")).toBeDefined();
    expect(objectWithoutTime.calls[0]?.script).toContain("origDateNow() + 0");
  });

  test("clock page snippets and driver evaluation contracts are non-empty and method-specific", async () => {
    expect(PAGE_NATIVE).toContain("window.__spanaNative");
    expect(UNINSTALL_CLOCK_SNIPPET).toContain("uninstallClock");
    const { driver, calls } = clockDriver([{ value: null }]);
    await resumeClock(driver);
    expect(calls[0]?.script).toContain("clock.resume()");
    const frames = clockDriver([{ value: null }]);
    await advanceFrames(frames.driver, 3);
    expect(frames.calls[0]?.script).toContain("clock.nextFrame(3)");
  });

  test("idleAdvanceMs follows exact opt-in, opt-out, and override boundaries", () => {
    expect(idleAdvanceMs(undefined)).toBeUndefined();
    expect(idleAdvanceMs(true)).toBe(DEFAULT_IDLE_ADVANCE_MS);
    expect(idleAdvanceMs({ autoAdvanceOnWaitForIdle: false })).toBeUndefined();
    expect(idleAdvanceMs({ autoAdvanceDebouncesMs: 0 })).toBe(0);
    expect(idleAdvanceMs({ autoAdvanceDebouncesMs: 25 })).toBe(25);
    expect(idleAdvanceMs({})).toBe(DEFAULT_IDLE_ADVANCE_MS);
  });
});
