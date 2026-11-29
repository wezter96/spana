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
}

const inCall = new AsyncLocalStorage<true>();
const round = (ms: number) => Math.round(ms * 10) / 10;

export class FlowTimer {
  private phases = { setupMs: 0, hooksMs: 0, bodyMs: 0, artifactsMs: 0 };
  private calls: Record<string, { count: number; ms: number }> = {};
  private bodyCallMs = 0;
  private inBody = false;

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

  private record(name: string, ms: number) {
    const entry = (this.calls[name] ??= { count: 0, ms: 0 });
    entry.count++;
    entry.ms += ms;
    if (this.inBody) this.bodyCallMs += ms;
  }

  /** Wrap `app` / `expect` (and what they return: frames, matchers) so each call is counted. */
  instrument<T>(target: T, prefix: string): T {
    return this.wrap(target, prefix, new WeakMap()) as T;
  }

  private wrap(value: unknown, prefix: string, cache: WeakMap<object, unknown>): unknown {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
    if (typeof (value as { then?: unknown }).then === "function") return value;
    const cached = cache.get(value as object);
    if (cached) return cached;
    const proxy = new Proxy(value as object, {
      apply: (fn, thisArg, args) => {
        return this.call(
          prefix,
          () => Reflect.apply(fn as (...a: unknown[]) => unknown, thisArg, args),
          cache,
        );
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
            this.call(name, () => Reflect.apply(member, obj, args), cache);
        }
        // Sub-objects like `expect(sel).not` or `app.keyboard`.
        if (member && typeof member === "object" && !Array.isArray(member)) {
          return this.wrap(member, name, cache);
        }
        return member;
      },
    });
    cache.set(value as object, proxy);
    return proxy;
  }

  private call(name: string, run: () => unknown, cache: WeakMap<object, unknown>): unknown {
    if (inCall.getStore()) return run();
    const started = performance.now();
    let result: unknown;
    try {
      result = inCall.run(true, run);
    } catch (error) {
      this.record(name, performance.now() - started);
      throw error;
    }
    if (result && typeof (result as { then?: unknown }).then === "function") {
      return (result as Promise<unknown>).finally(() =>
        this.record(name, performance.now() - started),
      );
    }
    this.record(name, performance.now() - started);
    // `app.frame(sel)`, `expect(sel)`: count the calls made on what they return, by name.
    const shortName = name.split(".").pop()!;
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
    return {
      setupMs: round(this.phases.setupMs),
      hooksMs: round(this.phases.hooksMs),
      bodyMs: round(this.phases.bodyMs),
      artifactsMs: round(this.phases.artifactsMs),
      userCodeMs: round(Math.max(0, this.phases.bodyMs - this.bodyCallMs)),
      calls,
    };
  }
}
