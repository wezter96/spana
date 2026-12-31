import { Effect } from "effect";
import { runEffectPromise } from "../effect/runtime.js";
import { ConfigError } from "../errors.js";
import type { VirtualClockConfig } from "../schemas/config.js";
import type { RawDriverService } from "./raw-driver.js";

export type ClockMode = "running" | "fixed" | "paused";

export interface PendingTimers {
  count: number;
  nextDelayMs: number | null;
  maxDelayMs: number | null;
  timers: Array<{ delayMs: number; recurring: boolean }>;
}

export interface FastForwardIdleOptions {
  maxAdvanceMs?: number;
  maxSteps?: number;
  includeIntervals?: boolean;
}

export interface ClockAdvance {
  advancedMs: number;
  firedCount: number;
  remainingTimers: number;
}

/** Longest jump `fastForwardIdle()` makes by default; also the default of `autoAdvanceDebouncesMs`. */
export const DEFAULT_IDLE_ADVANCE_MS = 5_000;
/** Jumps one call makes at most, so a page that always sets its next timer cannot hang it. */
const DEFAULT_MAX_CLOCK_STEPS = 1_000;
/** Longest jump `flushTimers()` makes by default. */
export const FLUSH_ADVANCE_MS = 3_600_000;

interface ClockState {
  now: number;
  mode: ClockMode;
  /** Page time minus the browser's real time. */
  offsetMs: number;
}

/** A fixed time, or a distance from the browser's real time (a clock that runs across page loads). */
type ClockStart = { readonly ms: number } | { readonly offsetMs: number };

/**
 * In-page expression: the page's timers and clocks as the browser made them. Spana's own waits use
 * it, so `app.clock` can neither freeze them nor end them early.
 */
export const PAGE_NATIVE = "(window.__spanaNative || window)";

/** In-page statement: give a page that stays open (hydrated resets) its real clock back, iframes too. */
export const UNINSTALL_CLOCK_SNIPPET = `(function uninstallClock(w) {
  try {
    if (w.__spanaClock) w.__spanaClock.uninstall();
    delete w.__spanaClockInitVersion;
    for (let i = 0; i < w.length; i++) uninstallClock(w[i]);
  } catch {}
})(window);`;

// Counts for the whole process: a hydrated page outlives the app object that installed its clock,
// and a later flow's install() must still win over the version that page has seen.
let clockVersion = 0;

function buildClockScript(start: ClockStart, mode: ClockMode, version: number): string {
  // Quoted if it is not a number: it may come from a page, and the script runs in other origins too.
  const literal = JSON.stringify("ms" in start ? start.ms : start.offsetMs);
  const startExpr = "ms" in start ? literal : `origDateNow() + ${literal}`;
  return `(() => {
    const known = window.__spanaClock || window.__spanaClockParked;
    if (window.__spanaClockInitVersion >= ${version}) return known ? known.state() : null;
    window.__spanaClockInitVersion = ${version};
    if (known) {
      const origDateNow = window.__spanaNative.Date.now;
      known.configure(${startExpr}, ${JSON.stringify(mode)});
      return known.state();
    }
    const OrigDate = window.Date;
    const origDateNow = OrigDate.now.bind(OrigDate);
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    const origSetInterval = window.setInterval.bind(window);
    const origClearInterval = window.clearInterval.bind(window);
    const hasRaf = typeof window.requestAnimationFrame === "function" && typeof window.cancelAnimationFrame === "function";
    const origRAF = hasRaf ? window.requestAnimationFrame.bind(window) : null;
    const origCancelRAF = hasRaf ? window.cancelAnimationFrame.bind(window) : null;
    const origPerfNow = window.performance && typeof window.performance.now === "function"
      ? window.performance.now.bind(window.performance)
      : null;
    window.__spanaNative = {
      setTimeout: origSetTimeout,
      clearTimeout: origClearTimeout,
      setInterval: origSetInterval,
      clearInterval: origClearInterval,
      requestAnimationFrame: origRAF,
      cancelAnimationFrame: origCancelRAF,
      Date: { now: origDateNow },
      performance: { now: origPerfNow || origDateNow },
    };
    if (origRAF && !window.__spanaOrigRaf) window.__spanaOrigRaf = origRAF;

    // The replacements below stay in place after an uninstall and pass through to the browser
    // (installed = false): the page may have wrapped or kept them, and its pending ids must still clear.
    let installed = true;
    let clockMode = ${JSON.stringify(mode)};
    // The page's time: where a stopped clock stands, or how far a running one is from real time.
    let stoppedAt = ${startExpr};
    let offset = stoppedAt - origDateNow();
    // Far above the ids the browser hands out, so the two never mix.
    let nextTimerId = 1000000000;
    const timers = new Map();
    let basePerf = origPerfNow ? origPerfNow() : 0;
    let baseEpoch = stoppedAt;

    const currentNow = () => {
      if (!installed) return origDateNow();
      return clockMode === "running" ? origDateNow() + offset : stoppedAt;
    };

    const currentPerfNow = () => {
      if (!installed) return origPerfNow ? origPerfNow() : 0;
      return basePerf + (currentNow() - baseEpoch);
    };

    const clearNativeHandle = (entry) => {
      if (entry.nativeHandle === null) return;
      if (entry.isRaf) origCancelRAF(entry.nativeHandle);
      else origClearTimeout(entry.nativeHandle);
      entry.nativeHandle = null;
    };

    const runCallback = (entry) => {
      try {
        if (typeof entry.fn !== "function") origSetTimeout(entry.fn, 0);
        else if (entry.isRaf) entry.fn.call(window, currentPerfNow());
        else entry.fn.apply(window, entry.args);
      } catch (e) {
        // An uncaught error, as from a real timer: the page's handlers and app.getJSErrors() see it.
        origSetTimeout(() => { throw e; }, 0);
      }
    };

    const isStopped = () => installed && clockMode !== "running";

    const scheduleNative = (entry) => {
      clearNativeHandle(entry);
      if (isStopped()) return;
      const onDue = () => {
        entry.nativeHandle = null;
        if (!timers.has(entry.id) || isStopped()) return;
        if (entry.interval !== null) {
          entry.due = currentNow() + entry.interval;
          scheduleNative(entry);
        } else {
          timers.delete(entry.id);
        }
        runCallback(entry);
      };
      entry.nativeHandle = entry.isRaf
        ? origRAF(onDue)
        : origSetTimeout(onDue, Math.max(0, entry.due - currentNow()));
    };

    const addTimer = (fn, args, delay, interval, isRaf) => {
      const entry = { id: nextTimerId++, fn, args, due: currentNow() + delay, interval, isRaf, nativeHandle: null };
      timers.set(entry.id, entry);
      scheduleNative(entry);
      return entry.id;
    };

    const removeTimer = (id) => {
      const entry = timers.get(id);
      if (!entry) return false;
      clearNativeHandle(entry);
      timers.delete(id);
      return true;
    };

    function FakeDate(...args) {
      if (!new.target) return new OrigDate(currentNow()).toString();
      return Reflect.construct(OrigDate, args.length === 0 ? [currentNow()] : args, new.target);
    }
    FakeDate.prototype = OrigDate.prototype;
    FakeDate.now = () => currentNow();
    FakeDate.parse = OrigDate.parse;
    FakeDate.UTC = OrigDate.UTC;
    Object.setPrototypeOf(FakeDate, OrigDate);
    window.Date = FakeDate;

    if (window.performance) {
      try {
        window.performance.now = () => currentPerfNow();
      } catch {}
    }

    // "| 0" is what the browser does with a delay: NaN, Infinity and overflow all mean "now".
    window.setTimeout = (fn, delay = 0, ...args) => {
      if (!installed) return origSetTimeout(fn, delay, ...args);
      return addTimer(fn, args, Math.max(0, Number(delay) | 0), null, false);
    };
    window.setInterval = (fn, delay = 0, ...args) => {
      if (!installed) return origSetInterval(fn, delay, ...args);
      const d = Math.max(1, Number(delay) | 0);
      return addTimer(fn, args, d, d, false);
    };
    window.clearTimeout = (id) => {
      if (!removeTimer(id)) origClearTimeout(id);
    };
    window.clearInterval = (id) => {
      if (!removeTimer(id)) origClearInterval(id);
    };
    if (origRAF) {
      window.requestAnimationFrame = (cb) => {
        if (!installed) return origRAF(cb);
        return addTimer(cb, [], 16, null, true);
      };
      window.cancelAnimationFrame = (id) => {
        if (!removeTimer(id)) origCancelRAF(id);
      };
    }

    const earliest = (matches) => {
      let next = null;
      for (const t of timers.values()) {
        if (matches(t) && (!next || t.due < next.due)) next = t;
      }
      return next;
    };

    const startFrom = (ms) => {
      stoppedAt = ms;
      offset = ms - origDateNow();
      for (const t of timers.values()) scheduleNative(t);
    };

    // Stop the clock where it is; the returned function lets it go on from the time reached.
    const holdClock = () => {
      stoppedAt = currentNow();
      const prevMode = clockMode;
      if (prevMode === "running") clockMode = "paused";
      for (const t of timers.values()) clearNativeHandle(t);
      return () => {
        clockMode = prevMode;
        startFrom(stoppedAt);
      };
    };

    const advance = (deltaMs, oncePerTimer) => {
      const release = holdClock();
      const targetTime = stoppedAt + Math.max(0, Number(deltaMs) || 0);
      const firedOnce = new Set();

      while (true) {
        const next = earliest((t) => t.due <= targetTime && !firedOnce.has(t.id));
        if (!next) break;
        stoppedAt = Math.max(stoppedAt, next.due);
        if (next.interval === null) {
          timers.delete(next.id);
        } else if (oncePerTimer) {
          firedOnce.add(next.id);
          next.due += (Math.floor((targetTime - next.due) / next.interval) + 1) * next.interval;
        } else {
          next.due += next.interval;
        }
        runCallback(next);
      }

      stoppedAt = targetTime;
      release();
    };

    const isTimer = (t) => !t.isRaf;
    const pageTimers = () => Array.from(timers.values()).filter(isTimer);
    // React renders in a MessageChannel task, and its effects may need a second one.
    const nextTask = () => new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
      channel.port2.postMessage(0);
    });

    // Jump from one-shot timer to one-shot timer. Intervals due on the way fire too, but the clock
    // never moves just for an interval (unless includeIntervals) or an animation frame.
    const advanceIdle = async (maxAdvanceMs, maxSteps, includeIntervals) => {
      const isTarget = (t) => isTimer(t) && (includeIntervals || t.interval === null);
      const startNow = currentNow();
      const nextTarget = () => {
        const target = earliest(isTarget);
        return target && target.due <= startNow + maxAdvanceMs ? target : null;
      };
      let firedCount = 0;
      if (!nextTarget()) return { advancedMs: 0, firedCount, remainingTimers: pageTimers().length };
      const release = holdClock();
      try {
        for (let step = 0; step < maxSteps; step++) {
          const target = nextTarget();
          if (!target) break;
          for (let next = earliest(isTimer); next && next.due <= target.due; next = earliest(isTimer)) {
            stoppedAt = Math.max(stoppedAt, next.due);
            if (next.interval === null) timers.delete(next.id);
            else next.due += next.interval;
            firedCount++;
            runCallback(next);
            if (isTarget(next)) break;
          }
          // One frame per jump, like a browser that was busy: not one per 16 ms jumped over.
          for (const t of Array.from(timers.values())) {
            if (!t.isRaf || t.due > stoppedAt || !timers.delete(t.id)) continue;
            runCallback(t);
          }
          await nextTask();
          await nextTask();
        }
      } finally {
        release();
      }
      return { advancedMs: stoppedAt - startNow, firedCount, remainingTimers: pageTimers().length };
    };

    const uninstall = () => {
      const now = currentNow();
      installed = false;
      for (const t of timers.values()) {
        t.due = origDateNow() + Math.max(0, t.due - now);
        scheduleNative(t);
      }
      delete window.__spanaClock;
    };

    const clock = window.__spanaClock = window.__spanaClockParked = {
      // Set the time without running anything: pending timers keep the delay they had left.
      configure(ms, nextMode) {
        const shift = ms - currentNow();
        basePerf = currentPerfNow();
        baseEpoch = ms;
        installed = true;
        clockMode = nextMode;
        for (const t of timers.values()) t.due += shift;
        startFrom(ms);
        window.__spanaClock = clock;
      },
      state() {
        return { now: currentNow(), mode: clockMode, offsetMs: offset };
      },
      mode() {
        return clockMode;
      },
      fastForward(ms) {
        return advance(ms, true);
      },
      runFor(ms) {
        return advance(ms, false);
      },
      nextFrame(count) {
        for (let i = 0; i < count; i++) advance(16, false);
      },
      pendingTimers() {
        const now = currentNow();
        const list = pageTimers()
          .map((t) => ({ delayMs: Math.max(0, t.due - now), recurring: t.interval !== null }))
          .sort((a, b) => a.delayMs - b.delayMs);
        return {
          count: list.length,
          nextDelayMs: list.length > 0 ? list[0].delayMs : null,
          maxDelayMs: list.length > 0 ? list[list.length - 1].delayMs : null,
          timers: list,
        };
      },
      advanceIdle,
      uninstall,
      // True when this gave the page its real clock back; a stopped clock first runs on instead.
      resume() {
        if (clockMode === "running") {
          uninstall();
          return true;
        }
        clockMode = "running";
        startFrom(stoppedAt);
        return false;
      },
    };
    for (const name of ["__spanaClockParked", "__spanaNative"]) {
      Object.defineProperty(window, name, { enumerable: false });
    }
    return clock.state();
  })();`;
}

export function parseClockTime(time?: Date | number | string): number | undefined {
  if (time === undefined) return undefined;
  const ms = typeof time === "string" ? Date.parse(time) : Number(time);
  return Number.isFinite(ms) ? ms : undefined;
}

type ClockDriver = Pick<RawDriverService, "evaluate" | "setClockInitScript" | "addInitScript">;

/** Give every document the flow opens from now on this clock (`null`: none). */
async function persistClockScript(driver: ClockDriver, script: string | null): Promise<void> {
  if (driver.setClockInitScript) {
    await runEffectPromise(driver.setClockInitScript(script));
  } else if (script && driver.addInitScript) {
    await runEffectPromise(driver.addInitScript(script));
  }
}

function persistClockState(driver: ClockDriver, state: ClockState): Promise<void> {
  // A running clock keeps its distance to real time, so a page load does not turn it back.
  const start = state.mode === "running" ? { offsetMs: state.offsetMs } : { ms: state.now };
  return persistClockScript(driver, buildClockScript(start, state.mode, ++clockVersion));
}

/** Install or reconfigure the clock in the open page and in every page the flow opens later. */
function isClockState(value: ClockState | null | undefined): value is ClockState {
  return Boolean(
    value &&
    Number.isFinite(value.now) &&
    Number.isFinite(value.offsetMs) &&
    (value.mode === "running" || value.mode === "fixed" || value.mode === "paused"),
  );
}

export async function setClock(
  driver: ClockDriver,
  ms: number | undefined,
  mode: ClockMode,
): Promise<void> {
  if (ms !== undefined && !Number.isFinite(ms)) {
    throw new TypeError(`clock time must be finite, got ${ms}`);
  }
  const start: ClockStart =
    ms !== undefined ? { ms } : mode === "running" ? { offsetMs: 0 } : { ms: Date.now() };
  const script = buildClockScript(start, mode, ++clockVersion);
  const state = await runEffectPromise(
    driver.evaluate<ClockState | null | undefined>(script),
  ).catch(() => null);
  if (isClockState(state)) await persistClockState(driver, state);
  else await persistClockScript(driver, script);
}

/** Run `window.__spanaClock.<call>` and carry the time it reached over to later page loads. */
export async function callClock<T>(driver: ClockDriver, method: string, call: string): Promise<T> {
  const { result, before, after } = await runEffectPromise(
    driver.evaluate<{ result: T; before: ClockState; after: ClockState }>(
      `(async () => {
        const clock = window.__spanaClock;
        if (!clock) throw new Error("Call app.clock.install() before app.clock.${method}()");
        const before = clock.state();
        const result = await clock.${call};
        return { result, before, after: clock.state() };
      })()`,
    ),
  );
  const moved =
    isClockState(before) &&
    isClockState(after) &&
    (after.mode === "running" ? after.offsetMs !== before.offsetMs : after.now !== before.now);
  if (moved) await persistClockState(driver, after);
  return result;
}

/** Advance `count` frames of 16 ms, or that many real ones on a page without the clock. */
export async function advanceFrames(driver: ClockDriver, count: number): Promise<void> {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TypeError(`frame count must be a non-negative safe integer, got ${count}`);
  }
  const state = await runEffectPromise(
    driver.evaluate<ClockState | null | undefined>(
      `(async () => {
        const clock = window.__spanaClock;
        if (clock) { clock.nextFrame(${count}); return clock.state(); }
        for (let i = 0; i < ${count} && typeof requestAnimationFrame === "function"; i++) {
          await new Promise((r) => requestAnimationFrame(() => r()));
        }
        return null;
      })()`,
    ),
  );
  if (isClockState(state)) await persistClockState(driver, state);
}

/** The `callClock` call behind `fastForwardIdle()` and `flushTimers()`. */
export function advanceIdleCall(
  opts: FastForwardIdleOptions | undefined,
  defaultAdvanceMs: number,
): string {
  const maxAdvanceMs = opts?.maxAdvanceMs ?? defaultAdvanceMs;
  const maxSteps = opts?.maxSteps ?? DEFAULT_MAX_CLOCK_STEPS;
  if (!Number.isFinite(maxAdvanceMs) || maxAdvanceMs < 0) {
    throw new TypeError(`maxAdvanceMs must be a finite non-negative number, got ${maxAdvanceMs}`);
  }
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) {
    throw new TypeError(`maxSteps must be a positive safe integer, got ${maxSteps}`);
  }
  return `advanceIdle(${maxAdvanceMs}, ${maxSteps}, ${opts?.includeIntervals === true})`;
}

export async function resumeClock(driver: ClockDriver): Promise<void> {
  const state = await runEffectPromise(
    driver.evaluate<ClockState | null | undefined>(
      `(() => { const clock = window.__spanaClock; return !clock || clock.resume() ? null : clock.state(); })()`,
    ),
  ).catch(() => null);
  if (isClockState(state)) await persistClockState(driver, state);
  else await persistClockScript(driver, null);
}

let warnedUnsupported = false;

/**
 * `defaults.virtualClock`: give every page the flow opens a running clock, before any of its
 * scripts. Returns the step to run once the flow's first page is there: it installs the clock in a
 * page the flow took over without loading it (hydrated). That step comes after the launch because
 * evaluating in such a page before it makes the driver load it again.
 */
export async function prepareFlowClock(
  driver: ClockDriver,
  setting: VirtualClockConfig | undefined,
  platform: string,
): Promise<(() => Promise<void>) | undefined> {
  if (!setting) return undefined;
  if (!driver.setClockInitScript && !driver.addInitScript) {
    if (platform === "web" && !warnedUnsupported) {
      warnedUnsupported = true;
      console.warn(
        "defaults.virtualClock is ignored: this web engine cannot install a clock before the page loads. Use Direct CDP or Playwright.",
      );
    }
    return undefined;
  }
  const time = setting === true ? undefined : setting.time;
  const ms = parseClockTime(time);
  if (time !== undefined && ms === undefined) {
    throw new ConfigError({ message: `defaults.virtualClock.time is not a date: "${time}"` });
  }
  const offsetMs = ms === undefined ? 0 : ms - Date.now();
  const script = buildClockScript({ offsetMs }, "running", ++clockVersion);
  await persistClockScript(driver, script);
  return () => runEffectPromise(Effect.ignore(driver.evaluate(script)));
}

/** How far `app.waitForIdle()` may move the clock, or undefined when it must not. */
export function idleAdvanceMs(setting: VirtualClockConfig | undefined): number | undefined {
  if (!setting) return undefined;
  if (setting === true) return DEFAULT_IDLE_ADVANCE_MS;
  if (setting.autoAdvanceOnWaitForIdle === false) return undefined;
  return setting.autoAdvanceDebouncesMs ?? DEFAULT_IDLE_ADVANCE_MS;
}

/**
 * Skip the page's pending one-shot timers; whether there were any. A clock the flow stopped itself
 * is left alone.
 */
export async function advanceRunningClock(
  driver: ClockDriver,
  maxAdvanceMs: number,
): Promise<boolean> {
  const state = await runEffectPromise(
    driver.evaluate<ClockState | null | undefined>(
      `(async () => {
        const clock = window.__spanaClock;
        if (!clock || clock.mode() !== "running") return null;
        const { advancedMs } = await clock.${advanceIdleCall({ maxAdvanceMs }, 0)};
        return advancedMs > 0 ? clock.state() : null;
      })()`,
    ),
  ).catch(() => null); // A timer opened another page: there is nothing left to skip here.
  if (isClockState(state)) await persistClockState(driver, state);
  return isClockState(state);
}
