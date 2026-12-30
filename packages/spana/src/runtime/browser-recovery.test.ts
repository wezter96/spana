import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { runEffectPromise } from "../effect/runtime.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { withBrowserRecovery } from "./browser-recovery.js";

interface FakeDriver {
  name: string;
  driver: RawDriverService;
  beginCalls: string[];
  setLost: (lost: boolean) => void;
}

function fakeDriver(name: string, initiallyLost: boolean): FakeDriver {
  let lost = initiallyLost;
  const beginCalls: string[] = [];
  const driver = uncheckedCast<RawDriverService>({
    marker: name,
    domChannel: {
      isConnectionLost: () => lost,
    },
    beginFlow: (flowName: string) =>
      Effect.sync(() => {
        beginCalls.push(flowName);
      }),
  });
  return {
    name,
    driver,
    beginCalls,
    setLost: (nextLost) => {
      lost = nextLost;
    },
  };
}

async function beginFlow(driver: RawDriverService, flowName: string): Promise<void> {
  await runEffectPromise(driver.beginFlow?.(flowName) ?? Effect.void);
}

function captureWarnings(run: () => Promise<void> | void): Promise<string[]> {
  const originalWarn: typeof console.warn = Reflect.get(console, "warn");
  const warnings: string[] = [];
  Reflect.set(console, "warn", (message: unknown) => {
    warnings.push(String(message));
  });
  return Promise.resolve()
    .then(run)
    .then(() => warnings)
    .finally(() => {
      Reflect.set(console, "warn", originalWarn);
    });
}

describe("withBrowserRecovery", () => {
  test("delegates properties and beginFlow to the live driver without relaunching", async () => {
    const initial = fakeDriver("initial", false);
    let relaunchCalls = 0;
    const wrapped = withBrowserRecovery(initial.driver, async () => {
      relaunchCalls += 1;
      return { driver: fakeDriver("relaunched", false).driver };
    });

    expect(Reflect.get(wrapped.driver, "marker")).toBe("initial");
    await beginFlow(wrapped.driver, "flow-1");
    expect(initial.beginCalls).toEqual(["flow-1"]);
    expect(relaunchCalls).toBe(0);
    expect(wrapped.relaunches()).toBe(0);
    expect("beginFlow" in wrapped.driver).toBe(true);
    expect(Object.keys(wrapped.driver)).toContain("beginFlow");
  });

  test("relaunches between flows, swaps delegation, closes replaced browsers, and hides close failures", async () => {
    const initial = fakeDriver("initial", true);
    const second = fakeDriver("second", false);
    const third = fakeDriver("third", false);
    const closes: string[] = [];
    const replacements = [second, third];
    const wrapped = withBrowserRecovery(initial.driver, async () => {
      const replacement = replacements.shift();
      if (!replacement) throw new Error("unexpected extra relaunch");
      return {
        driver: replacement.driver,
        close: async () => {
          closes.push(replacement.name);
          if (replacement === third) throw new Error("close failed");
        },
      };
    });

    const warnings = await captureWarnings(async () => {
      await beginFlow(wrapped.driver, "flow-1");
      expect(wrapped.relaunches()).toBe(1);
      expect(Reflect.get(wrapped.driver, "marker")).toBe("second");
      expect(second.beginCalls).toEqual(["flow-1"]);
      expect(initial.beginCalls).toEqual([]);

      second.setLost(true);
      await beginFlow(wrapped.driver, "flow-2");
      expect(wrapped.relaunches()).toBe(2);
      expect(Reflect.get(wrapped.driver, "marker")).toBe("third");
      expect(third.beginCalls).toEqual(["flow-2"]);
      expect(closes).toEqual(["second"]);

      await wrapped.close();
      expect(closes).toEqual(["second", "third"]);
    });

    expect(warnings).toEqual([
      "spana: the browser connection was lost; starting a new browser for the next flow.",
      "spana: the browser connection was lost; starting a new browser for the next flow.",
    ]);
  });

  test("fails beginFlow with the exact DriverError and retries the relaunch on the next flow", async () => {
    const initial = fakeDriver("initial", true);
    const replacement = fakeDriver("replacement", false);
    let attempts = 0;
    const wrapped = withBrowserRecovery(initial.driver, async () => {
      attempts += 1;
      if (attempts < 3) throw new Error(`spawn failed ${attempts}`);
      return { driver: replacement.driver };
    });

    const warnings = await captureWarnings(async () => {
      expect(await rejectionOf(beginFlow(wrapped.driver, "flow-1"))).toBe(
        "Browser connection lost and a new browser could not be started: spawn failed 1",
      );
      expect(await rejectionOf(beginFlow(wrapped.driver, "flow-2"))).toBe(
        "Browser connection lost and a new browser could not be started: spawn failed 2",
      );
      expect(wrapped.relaunches()).toBe(0);
      expect(initial.beginCalls).toEqual([]);

      await beginFlow(wrapped.driver, "flow-3");
      expect(attempts).toBe(3);
      expect(wrapped.relaunches()).toBe(1);
      expect(replacement.beginCalls).toEqual(["flow-3"]);
    });
    expect(warnings).toEqual([
      "spana: the browser connection was lost; starting a new browser for the next flow.",
      "spana: the browser connection was lost; starting a new browser for the next flow.",
      "spana: the browser connection was lost; starting a new browser for the next flow.",
    ]);
  });
});
