import { whenObj } from "./compact.js";
import { Predicate } from "effect";
/**
 * Where a flow's time goes (1.33, 3.38): spana's own setup and artifact work, and every call the
 * flow makes into `app` / `expect`, counted by name with the time it took. Calls that are not
 * steps (evaluate, isVisible, getAttribute, count…) show up here too, and `userCodeMs` is what
 * is left of the flow body: the flow's own code between calls.
 *
 * Only top-level calls are counted (a call made while another one runs, e.g. inside a step, is
 * part of that one), scoped with AsyncLocalStorage so parallel flows do not mix their numbers.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "./type-guards.js";

/** One place a flow lost idle time: a fixed sleep, a wait that ran to its timeout, a slow evaluate. */
export interface IdleSite {
  kind: "sleep" | "timeout" | "evaluate";
  /** `file:line` in the flow (or the helper it called), relative to the working directory. */
  site?: string;
  /** The `app` / `expect` call, for `timeout` and `evaluate`. */
  call?: string;
  /** The timer's delay, for `sleep`. */
  delayMs?: number;
  count: number;
  ms: number;
}

/**
 * Where the flow's time went, by kind (0.29). The buckets add up to setup + hooks + body +
 * artifacts. Idle time is `sleepMs + timedOutMs + slowEvaluateMs`.
 */
export interface FlowTimeSinks {
  /** Node timers the flow's own code awaited (`setTimeout`, `timers/promises`, `Bun.sleep`). */
  sleepMs: number;
  /** `app` / `expect` calls that ran to their timeout (rejected with a timeout, or `isVisible` → false). */
  timedOutMs: number;
  /** `app.evaluate` calls of 1 s or more: usually a wait inside the page (timers, image decode). */
  slowEvaluateMs: number;
  /** launch, openLink, reload, back/forward, waitForLoadState, waitForURL. */
  navigationMs: number;
  /** Other `app` calls: taps, fills, evaluate, queries. */
  actionMs: number;
  /** `expect` matchers and `app.waitFor*` / `isVisible` checks. */
  assertionMs: number;
  /** Setup, hooks, artifacts and the flow's own code that is not a sleep. */
  otherMs: number;
  /** The largest idle sites, largest first (at most 10). */
  sites: IdleSite[];
  /**
   * Waits the flow labeled with `timeSink.scope(label, fn)` or `waitUntil(label, fn)` (0.30.1):
   * the time inside, by label. Not idle, not a fixed sleep: a known, named wait (a lock, a
   * backend job). Sleeps and calls inside a labeled wait count only here.
   */
  waits?: Record<string, { count: number; ms: number }>;
  /** Σ of `waits`. The buckets with this add up to setup + hooks + body + artifacts. */
  labeledWaitMs?: number;
}

export interface FlowTimings {
  /** beginFlow, per-flow emulation, recording start: spana's work before the flow's code. */
  setupMs: number;
  /** The `beforeEach` hook. */
  hooksMs: number;
  /** The flow function (with the auto launch). */
  bodyMs: number;
  /** Artifacts, coverage, recording and trace after the body. */
  artifactsMs: number;
  /** Body time spent outside `app` / `expect` calls: the flow's own code and its waits. */
  userCodeMs: number;
  /** Every `app` / `expect` call by name: how many, and their total time. */
  calls: Record<string, { count: number; ms: number }>;
  /** Where the time went by kind, with the sites of idle time (0.29). */
  sinks?: FlowTimeSinks;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

const SCOPES_KEY = Symbol.for("spana.timeSinks.scopes");

interface TimerScopes {
  inCall: AsyncLocalStorage<true>;
  userScope: AsyncLocalStorage<FlowTimer>;
}

function isTimerScopes(value: unknown): value is TimerScopes {
  return (
    isRecord(value) &&
    value["inCall"] instanceof AsyncLocalStorage &&
    value["userScope"] instanceof AsyncLocalStorage
  );
}

function getOrCreateScopes(): TimerScopes {
  const existing: unknown = Reflect.get(globalThis, SCOPES_KEY);
  if (isTimerScopes(existing)) {
    return existing;
  }
  const created: TimerScopes = {
    inCall: new AsyncLocalStorage<true>(),
    userScope: new AsyncLocalStorage<FlowTimer>(),
  };
  Reflect.set(globalThis, SCOPES_KEY, created);
  return created;
}

// On globalThis: a flow file that loads a second copy of spana (another install path) still sees
// the running flow's scope, so `timeSink.scope` / `waitUntil` from either copy attribute to it.
const scopes = getOrCreateScopes();
const inCall = scopes.inCall;
/** The flow whose own code (body, hooks) is running: its Node timers are fixed sleeps. */
const userScope = scopes.userScope;
const round = (ms: number) => Math.round(ms * 10) / 10;

/** Timers shorter than this are yields (`setTimeout(r, 0)`), not sleeps. */
const MIN_SLEEP_MS = 20;
const DEFAULT_SLOW_EVALUATE_MS = 1000;
/** A call that rejects faster than this did not sit out a timeout worth reporting. */
const MIN_TIMEOUT_MS = 200;

const NAVIGATION_CALLS = new Set([
  "launch",
  "openLink",
  "openURL",
  "openStory",
  "reload",
  "back",
  "forward",
  "waitForLoadState",
  "waitForURL",
  "newTab",
  "resetFast",
]);

function callCategory(name: string): "navigation" | "action" | "assertion" {
  const member = name.split(".").pop() ?? name;
  if (NAVIGATION_CALLS.has(member)) return "navigation";
  if (name === "expect" || name.startsWith("expect.") || name.includes(".expect")) {
    return "assertion";
  }
  if (member.startsWith("waitFor") || member === "isVisible") return "assertion";
  return "action";
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (
    Predicate.isTagged(error, "WaitTimeoutError") ||
    Predicate.isTagged(error, "TimeoutError") ||
    Predicate.isTagged(error, "ElementNotFoundError")
  ) {
    return true;
  }
  const message = "message" in error ? error.message : undefined;
  return typeof message === "string" && /timed? ?out|timeout|within \d+ ?ms/i.test(message);
}
// Call sites

const SPANA_DIR = (() => {
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    return basename(dir) === "core" ? dirname(dir) : dir;
  } catch {
    return undefined;
  }
})();
const USER_FILE_IN_SPANA = /\.(flow|test|spec)\.[cm]?[jt]sx?$/;
const FRAME_RE = /\(?((?:file:\/\/)?[^\s()]+?):(\d+):\d+\)?$/;

/** A stack captured now, formatted only if it is ever needed. */
function captureStack(): { stack?: string } {
  const holder: { stack?: string } = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 30;
  Error.captureStackTrace(holder, captureStack);
  Error.stackTraceLimit = limit;
  return holder;
}

/**
 * The user's `file:line` in a stack: the frame in the flow file when there is one (a `sleep()`
 * helper's caller rather than the helper), else the first frame outside spana, node_modules and
 * the runtime.
 */
function userFrame(stack: string | undefined, preferPath?: string): string | undefined {
  if (!stack) return undefined;
  let first: string | undefined;
  for (const line of stack.split("\n").slice(1)) {
    const m = FRAME_RE.exec(line.trim());
    const rawFile = m?.[1];
    if (!m || !rawFile) continue;
    let file = rawFile;
    if (file.startsWith("file://")) {
      try {
        file = fileURLToPath(file);
      } catch {
        continue;
      }
    }
    if (!file.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(file)) continue; // node:, native, [eval]
    if (file.includes("/node_modules/") || file.includes("\\node_modules\\")) continue;
    if (SPANA_DIR && file.startsWith(SPANA_DIR) && !USER_FILE_IN_SPANA.test(file)) continue;
    const site = `${relative(process.cwd(), file) || file}:${m[2]}`;
    if (preferPath && file === preferPath) return site;
    first ??= site;
  }
  return first;
}

// Node timer tracking: timers created by the flow's own code (not inside an app/expect call)

function trackedTimer(): FlowTimer | undefined {
  const timer = userScope.getStore();
  return timer && !inCall.getStore() ? timer : undefined;
}

function copyProps(from: object, to: object) {
  for (const key of Reflect.ownKeys(from)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    const desc = Object.getOwnPropertyDescriptor(from, key);
    if (desc) {
      try {
        Object.defineProperty(to, key, desc);
      } catch {}
    }
  }
}

const PATCHED = Symbol.for("spana.timeSinks.patched");

function installTimerTracking() {
  if (Reflect.get(globalThis, PATCHED) || process.env.SPANA_TIME_SINKS === "0") return;
  Reflect.set(globalThis, PATCHED, true);

  type TimerCallback = (...cbArgs: unknown[]) => unknown;
  type PromiseSleepFn = (ms?: number, ...rest: unknown[]) => unknown;
  const isTimerCallback = (value: unknown): value is TimerCallback => typeof value === "function";
  const isPromiseSleepFn = (value: unknown): value is PromiseSleepFn => typeof value === "function";

  const origSetTimeout = globalThis.setTimeout;
  const wrappedSetTimeout = function (
    this: unknown,
    fn: unknown,
    ms?: number,
    ...args: unknown[]
  ): unknown {
    const timer = isTimerCallback(fn) ? trackedTimer() : undefined;
    const delay = Number(ms) || 0;
    if (!timer || delay < MIN_SLEEP_MS || !isTimerCallback(fn)) {
      const result: unknown = Reflect.apply(origSetTimeout, this, [fn, ms, ...args]);
      return result;
    }
    const started = performance.now();
    const stack = captureStack();
    const result: unknown = Reflect.apply(origSetTimeout, this, [
      function (this: unknown, ...cbArgs: unknown[]): unknown {
        timer.recordSleep(started, performance.now(), delay, stack);
        return fn.apply(this, cbArgs);
      },
      ms,
      ...args,
    ]);
    return result;
  };
  copyProps(origSetTimeout, wrappedSetTimeout);
  Reflect.set(globalThis, "setTimeout", wrappedSetTimeout);

  const wrapPromiseSleep = (orig: PromiseSleepFn) => {
    const wrapped = function (this: unknown, ms?: number, ...rest: unknown[]): unknown {
      const timer = trackedTimer();
      const delay = Number(ms) || 0;
      // Outside the flow's scope: Bun's timers/promises sleep calls the global setTimeout, which
      // would count the same sleep a second time.
      const result: unknown = timer
        ? inCall.run(true, () => orig.apply(this, [ms, ...rest]))
        : orig.apply(this, [ms, ...rest]);
      if (timer && delay >= MIN_SLEEP_MS && isPromiseLike(result)) {
        const started = performance.now();
        const stack = captureStack();
        // The flow awaits this promise: an aborted sleep still rejects there, and is not counted.
        return result.then((value: unknown) => {
          timer.recordSleep(started, performance.now(), delay, stack);
          return value;
        });
      }
      return result;
    };
    copyProps(orig, wrapped);
    return wrapped;
  };

  try {
    // Patched on the builtin module object, before flow files are imported: an ESM named import of
    // `node:timers/promises` reads this object (Bun) or is synced from it (Node).
    const timersPromises: unknown = process.getBuiltinModule?.("node:timers/promises");
    if (isRecord(timersPromises) && isPromiseSleepFn(timersPromises["setTimeout"])) {
      Reflect.set(timersPromises, "setTimeout", wrapPromiseSleep(timersPromises["setTimeout"]));
    }
    syncBuiltinESMExports();
  } catch {}

  const bun: unknown = Reflect.get(globalThis, "Bun");
  if (isRecord(bun) && isPromiseSleepFn(bun["sleep"])) {
    try {
      Reflect.set(bun, "sleep", wrapPromiseSleep(bun["sleep"]));
    } catch {}
  }
}

installTimerTracking();

export interface FlowTimerOptions {
  /** The flow file: sites prefer its frames over a helper's. */
  sourcePath?: string;
  /** `app.evaluate` calls at least this long count as page-side waits (default 1000 ms). */
  slowEvaluateMs?: number;
}

function addSite(
  sites: Map<string, IdleSite>,
  kind: IdleSite["kind"],
  ms: number,
  fields: Omit<IdleSite, "kind" | "count" | "ms">,
) {
  const key = `${kind}|${fields.call ?? ""}|${fields.site ?? ""}|${fields.delayMs ?? ""}`;
  const entry = sites.get(key) ?? { kind, ...fields, count: 0, ms: 0 };
  entry.count++;
  entry.ms += ms;
  sites.set(key, entry);
}

export class FlowTimer {
  private phases = { setupMs: 0, hooksMs: 0, bodyMs: 0, artifactsMs: 0 };
  private calls: Record<string, { count: number; ms: number }> = {};
  private bodyCallMs = 0;
  private inBody = false;
  private sleepIntervals: Array<[number, number]> = [];
  private sites = new Map<string, IdleSite>();
  private category = { navigation: 0, action: 0, assertion: 0 };
  private timedOutMs = 0;
  private slowEvaluateMs = 0;
  private waits: Record<string, { count: number; ms: number }> = {};
  /** Labeled waits outside the body (hooks): taken out of `otherMs`. */
  private hookWaitMs = 0;
  private readonly sourcePath: string | undefined;
  private readonly slowEvaluateThreshold: number;

  constructor(options: FlowTimerOptions = {}) {
    this.sourcePath = options.sourcePath ? resolve(options.sourcePath) : undefined;
    this.slowEvaluateThreshold = options.slowEvaluateMs ?? DEFAULT_SLOW_EVALUATE_MS;
  }

  /** Run the flow's own code (body, hooks): the Node timers it awaits are its fixed sleeps. */
  async userCode<A>(fn: () => A | Promise<A>): Promise<A> {
    return await userScope.run(this, fn);
  }

  /**
   * Run `fn` as a labeled wait: its whole time counts under `label`, and the sleeps and calls
   * inside it count nowhere else. Nested labels count once, to the outermost.
   */
  async labeled<A>(label: string, fn: () => A | Promise<A>): Promise<A> {
    if (inCall.getStore()) return await fn();
    const started = performance.now();
    try {
      return await inCall.run(true, fn);
    } finally {
      const ms = performance.now() - started;
      const entry = (this.waits[label] ??= { count: 0, ms: 0 });
      entry.count++;
      entry.ms += ms;
      const call = (this.calls[`wait:${label}`] ??= { count: 0, ms: 0 });
      call.count++;
      call.ms += ms;
      if (this.inBody) this.bodyCallMs += ms;
      else this.hookWaitMs += ms;
    }
  }

  /** @internal Called by the timer patch when a sleep the flow scheduled fires. */
  recordSleep(started: number, ended: number, delayMs: number, stack: { stack?: string }) {
    this.sleepIntervals.push([started, ended]);
    addSite(this.sites, "sleep", ended - started, {
      site: userFrame(stack.stack, this.sourcePath),
      delayMs,
    });
  }

  /** Add measured time to a phase. */
  add(name: keyof FlowTimer["phases"], ms: number): void {
    this.phases[name] += ms;
  }

  /** Time `fn` into a phase. */
  async phase<A>(name: keyof FlowTimer["phases"], fn: () => Promise<A>): Promise<A> {
    const started = performance.now();
    const wasBody = this.inBody;
    if (name === "bodyMs") this.inBody = true;
    try {
      return await fn();
    } finally {
      this.inBody = wasBody;
      this.phases[name] += performance.now() - started;
    }
  }

  private record(
    name: string,
    ms: number,
    outcome?: { timedOut?: boolean; stack?: { stack?: string } },
  ) {
    const entry = (this.calls[name] ??= { count: 0, ms: 0 });
    entry.count++;
    entry.ms += ms;
    if (this.inBody) this.bodyCallMs += ms;
    if (outcome?.timedOut && ms >= MIN_TIMEOUT_MS) {
      this.timedOutMs += ms;
      addSite(this.sites, "timeout", ms, {
        call: name,
        site: userFrame(outcome.stack?.stack, this.sourcePath),
      });
    } else if (name.endsWith(".evaluate") && ms >= this.slowEvaluateThreshold) {
      this.slowEvaluateMs += ms;
      addSite(this.sites, "evaluate", ms, {
        call: name,
        site: userFrame(outcome?.stack?.stack, this.sourcePath),
      });
    } else {
      this.category[callCategory(name)] += ms;
    }
  }

  /** Wrap `app` / `expect` (and what they return: frames, matchers) so each call is counted. */
  instrument<T>(target: T, prefix: string): T {
    if (target === null || (typeof target !== "object" && typeof target !== "function")) {
      return target;
    }
    if (isPromiseLike(target)) return target;
    const cache = new WeakMap<object, unknown>();
    const proxy = this.createProxy(target, prefix, cache);
    cache.set(target, proxy);
    return proxy;
  }

  private createProxy<V extends object>(
    value: V,
    prefix: string,
    cache: WeakMap<object, unknown>,
  ): V {
    return new Proxy(value, {
      apply: (fn, thisArg, args) => {
        if (typeof fn !== "function") return undefined;
        return this.call(prefix, () => Reflect.apply(fn, thisArg, args), cache, args);
      },
      get: (obj, prop, receiver) => {
        const member = Reflect.get(obj, prop, receiver);
        if (typeof prop !== "string" || prop === "constructor") return member;
        // A proxy must return a read-only, non-configurable property as it is (0.26.0 threw
        // "'get' on proxy: property 'not' is a read-only and non-configurable data property").
        const own = Object.getOwnPropertyDescriptor(obj, prop);
        if (own && !own.configurable && !own.writable && "value" in own) return member;
        const name = `${prefix}.${prop}`;
        if (typeof member === "function") {
          return (...args: unknown[]) =>
            this.call(name, () => Reflect.apply(member, obj, args), cache, args);
        }
        // Sub-objects like `expect(sel).not` or `app.keyboard`.
        if (member && typeof member === "object" && !Array.isArray(member)) {
          return this.wrap(member, name, cache);
        }
        return member;
      },
    });
  }

  private wrap(value: unknown, prefix: string, cache: WeakMap<object, unknown>): unknown {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
    if (isPromiseLike(value)) return value;
    const cached = cache.get(value);
    if (cached) return cached;
    const proxy = this.createProxy(value, prefix, cache);
    cache.set(value, proxy);
    return proxy;
  }

  private call(
    name: string,
    run: () => unknown,
    cache: WeakMap<object, unknown>,
    args: unknown[] = [],
  ): unknown {
    if (inCall.getStore()) return run();
    const started = performance.now();
    const stack = captureStack();
    let result: unknown;
    try {
      result = inCall.run(true, run);
    } catch (error) {
      this.record(name, performance.now() - started, { timedOut: isTimeoutError(error), stack });
      throw error;
    }
    if (isPromiseLike(result)) {
      return result.then(
        (value) => {
          const ms = performance.now() - started;
          // `isVisible(sel, { timeout })` → false: it waited the whole timeout for nothing.
          const timeout = optionTimeout(args);
          this.record(name, ms, {
            timedOut: value === false && timeout !== undefined && ms >= timeout * 0.9,
            stack,
          });
          return value;
        },
        (error: unknown) => {
          this.record(name, performance.now() - started, {
            timedOut: isTimeoutError(error),
            stack,
          });
          throw error;
        },
      );
    }
    this.record(name, performance.now() - started);
    // `app.frame(sel)`, `expect(sel)`: count the calls made on what they return, by name.
    const shortName = name.split(".").pop() ?? name;
    return this.wrap(
      result,
      name === "expect" ? "expect" : shortName === "frame" ? "frame" : name,
      cache,
    );
  }

  snapshot(): FlowTimings {
    const calls: FlowTimings["calls"] = {};
    for (const [k, v] of Object.entries(this.calls).toSorted((a, b) => b[1].ms - a[1].ms)) {
      calls[k] = { count: v.count, ms: round(v.ms) };
    }
    const userCodeMs = Math.max(0, this.phases.bodyMs - this.bodyCallMs);
    // Overlapping sleeps (Promise.all of timers) count once; a timer left running alongside an
    // app call cannot make the flow's own code longer than it was.
    const sleepMs = Math.min(
      mergedLength(this.sleepIntervals),
      userCodeMs + Math.max(0, this.phases.hooksMs - this.hookWaitMs),
    );
    const hookWaitMs = Math.min(this.hookWaitMs, this.phases.hooksMs);
    const otherMs = Math.max(
      0,
      this.phases.setupMs +
        this.phases.hooksMs +
        this.phases.artifactsMs +
        userCodeMs -
        sleepMs -
        hookWaitMs,
    );
    const waits: Record<string, { count: number; ms: number }> = {};
    let labeledWaitMs = 0;
    for (const [k, v] of Object.entries(this.waits).toSorted((a, b) => b[1].ms - a[1].ms)) {
      waits[k] = { count: v.count, ms: round(v.ms) };
      labeledWaitMs += v.ms;
    }
    const sites = [...this.sites.values()]
      .toSorted((a, b) => b.ms - a.ms)
      .slice(0, 10)
      .map((s) => Object.assign({}, s, { ms: round(s.ms) }));
    return {
      setupMs: round(this.phases.setupMs),
      hooksMs: round(this.phases.hooksMs),
      bodyMs: round(this.phases.bodyMs),
      artifactsMs: round(this.phases.artifactsMs),
      userCodeMs: round(userCodeMs),
      calls,
      sinks: {
        sleepMs: round(sleepMs),
        timedOutMs: round(this.timedOutMs),
        slowEvaluateMs: round(this.slowEvaluateMs),
        navigationMs: round(this.category.navigation),
        actionMs: round(this.category.action),
        assertionMs: round(this.category.assertion),
        otherMs: round(otherMs),
        sites,
        ...whenObj(labeledWaitMs > 0, { waits, labeledWaitMs: round(labeledWaitMs) }),
      },
    };
  }
}

function optionTimeout(args: unknown[]): number | undefined {
  for (const arg of args) {
    if (arg && typeof arg === "object" && !Array.isArray(arg)) {
      const t = (arg as { timeout?: unknown }).timeout;
      if (typeof t === "number" && t >= MIN_TIMEOUT_MS) return t;
    }
  }
  return undefined;
}

function mergedLength(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = intervals.toSorted((a, b) => a[0] - b[0]);
  const firstInterval = sorted[0];
  if (!firstInterval) return 0;
  let total = 0;
  let [start, end] = firstInterval;
  for (const [s, e] of sorted.slice(1)) {
    if (s > end) {
      total += end - start;
      start = s;
      end = e;
    } else if (e > end) {
      end = e;
    }
  }
  return total + (end - start);
}
