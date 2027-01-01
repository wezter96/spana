import { afterEach, describe, expect, test } from "bun:test";
import vm from "node:vm";
import {
  BROWSER_CONNECTION_LOST,
  EVAL_START_BINDING,
  TAP_LANDED_BINDING,
  browserConnectionLostMessage,
  buildEvalStartProbe,
  EvalInterruptedError,
  FRAME_GONE_ERROR,
  livenessProbeConfig,
  MAIN_FRAME_FIRST_MS,
  MAIN_FRAME_NAV_EVENTS,
  needsCompositorSync,
  PageCrashedError,
  setLivenessProbeTimeoutsForTesting,
} from "./cdp-client-errors.js";

describe("cdp client error contracts", () => {
  afterEach(() => {
    setLivenessProbeTimeoutsForTesting(undefined);
  });

  test("eval-start probes preserve hostile tokens exactly and delete scoped bindings", () => {
    const token = 'token"\\\n\u0000end';
    const calls: unknown[] = [];
    const sandbox: Record<string, unknown> = { frames: [] };
    const context = vm.createContext(sandbox);
    context["probe"] = (value: unknown) => calls.push(value);

    vm.runInContext(buildEvalStartProbe("probe", token, true), context);

    expect(calls).toEqual([token]);
    expect(context["probe"]).toBeUndefined();
  });

  test("unscoped eval-start probes sweep same-origin child frames before invoking", () => {
    const calls: unknown[] = [];
    const child: Record<string, unknown> = { frames: [] };
    const sandbox: Record<string, unknown> = { frames: [child] };
    const context = vm.createContext(sandbox);
    context["probe"] = (value: unknown) => calls.push(value);
    child["probe"] = () => {
      throw new Error("child binding must not run");
    };

    vm.runInContext(buildEvalStartProbe("probe", "root"), context);

    expect(calls).toEqual(["root"]);
    expect(context["probe"]).toBeUndefined();
    expect(child["probe"]).toBeUndefined();
  });

  test("scoped eval-start probes leave child-frame bindings alone", () => {
    const child: Record<string, unknown> = { frames: [] };
    const sandbox: Record<string, unknown> = { frames: [child] };
    const context = vm.createContext(sandbox);
    context["probe"] = () => {};
    child["probe"] = () => {};

    vm.runInContext(buildEvalStartProbe("probe", "root", true), context);

    expect(context["probe"]).toBeUndefined();
    expect(child["probe"]).toBeTypeOf("function");
  });

  test("instrumentation binding names are exact and distinct", () => {
    expect(EVAL_START_BINDING).toBe("__spanaEvalStarted");
    expect(TAP_LANDED_BINDING).toBe("__spanaTapLanded");
    expect(EVAL_START_BINDING).not.toBe(TAP_LANDED_BINDING);
  });

  test("compositor sync is needed only for actions with disabled stability or force", () => {
    expect(needsCompositorSync()).toBe(false);
    expect(needsCompositorSync({})).toBe(false);
    expect(needsCompositorSync({ stableFrames: 0 })).toBe(false);
    expect(needsCompositorSync({ force: true })).toBe(false);
    expect(needsCompositorSync({ forAction: true, stableFrames: 1 })).toBe(false);
    expect(needsCompositorSync({ forAction: true, stableFrames: 0 })).toBe(true);
    expect(needsCompositorSync({ forAction: true, force: true })).toBe(true);
    expect(needsCompositorSync({ forAction: true, stableFrames: 2, force: true })).toBe(true);
  });

  test("frame-gone errors match browser navigation and target-loss messages only", () => {
    for (const message of [
      "Execution context was destroyed",
      "Cannot find context with specified id",
      "No frame for given id",
      "Session with given id not found",
      "No target with given id",
      "Target closed",
      "Inspected target navigated or closed",
    ]) {
      expect(FRAME_GONE_ERROR.test(message)).toBe(true);
    }
    expect(FRAME_GONE_ERROR.test("The target practice closed captioning")).toBe(false);
    expect(FRAME_GONE_ERROR.test("No frame for this interaction")).toBe(false);
  });

  test("main-frame navigation events and first-wait budget are exact", () => {
    expect([...MAIN_FRAME_NAV_EVENTS].toSorted()).toEqual([
      "Page.frameNavigated",
      "Page.frameRequestedNavigation",
      "Page.frameStartedLoading",
      "Page.frameStartedNavigating",
    ]);
    expect(MAIN_FRAME_FIRST_MS).toBe(1000);
  });

  test("interrupted evaluations and crashed pages carry operation details", () => {
    const interrupted = new EvalInterruptedError("Runtime.evaluate timed out");
    expect(interrupted.name).toBe("EvalInterruptedError");
    expect(interrupted.detail).toBe("Runtime.evaluate timed out");
    expect(interrupted.message).toContain("Runtime.evaluate timed out");
    expect(interrupted.message).toContain("was not re-run");

    const crashed = new PageCrashedError("Runtime.evaluate");
    expect(crashed.name).toBe("PageCrashedError");
    expect(crashed.command).toBe("Runtime.evaluate");
    expect(crashed.message).toContain("Target crashed");
    expect(crashed.message).toContain("Runtime.evaluate");
    expect(crashed.message).toContain("instead of waiting out its timeout");
  });

  test("liveness probe test overrides restore the default timeout ladder", () => {
    const custom = [1, 2];
    setLivenessProbeTimeoutsForTesting(custom);
    expect(livenessProbeConfig.timeoutsMs).toBe(custom);

    setLivenessProbeTimeoutsForTesting(undefined);
    expect(livenessProbeConfig.timeoutsMs).toEqual([5_000, 10_000, 15_000]);
  });

  test("browser connection loss diagnostics preserve detail and remediation", () => {
    const message = browserConnectionLostMessage("socket closed with code 1006");
    expect(message.startsWith(`${BROWSER_CONNECTION_LOST}: `)).toBe(true);
    expect(message).toContain("socket closed with code 1006");
    expect(message).toContain("instead of waiting out its timeouts");
    expect(message).toContain("next flow gets a new browser");
  });
});
