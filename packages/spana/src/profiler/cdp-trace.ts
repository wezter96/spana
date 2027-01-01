import { asOptNumber, isRecord } from "../core/type-guards.js";
import type { CdpSessionHandle } from "../drivers/raw-driver.js";
import { PAGE_NATIVE } from "../drivers/virtual-clock.js";
import { summarizeFrames } from "./perfetto.js";
import type { Profiler, ProfileReport } from "./types.js";

export interface CdpProfilerOptions {
  /** Evaluate an expression in the page and return its (JSON-able) value. */
  evaluate: (expression: string) => Promise<unknown>;
  /** Chromium CDP session, for `Performance.getMetrics`. Without it only in-page numbers are used. */
  cdp?: Pick<CdpSessionHandle, "send">;
  platform?: string;
}

// In-page rAF frame-delta sampler and long-task observer. Uses the idle monitor's raw rAF when
// present, so profiling never makes `waitForIdle` see a pending frame.
const START_SCRIPT = `(() => {
  const g = globalThis;
  if (g.__spanaProfiler) g.__spanaProfiler.stop();
  const rawRaf = (g.__spanaIdleMonitor && g.__spanaIdleMonitor.rawRaf) || ${PAGE_NATIVE}.requestAnimationFrame;
  const s = { deltas: [], longTasks: [], running: true, first: 0, last: 0, observer: null };
  const tick = (t) => {
    if (!s.running) return;
    if (s.last) s.deltas.push(t - s.last); else s.first = t;
    s.last = t;
    rawRaf.call(g, tick);
  };
  rawRaf.call(g, tick);
  try {
    s.observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) s.longTasks.push(e.duration); });
    s.observer.observe({ type: "longtask" });
  } catch {}
  s.stop = () => {
    s.running = false;
    if (!s.observer) return;
    for (const e of s.observer.takeRecords()) s.longTasks.push(e.duration);
    s.observer.disconnect();
  };
  g.__spanaProfiler = s;
  return true;
})()`;

const STOP_SCRIPT = `(() => {
  const s = globalThis.__spanaProfiler;
  const heap = performance.memory ? performance.memory.usedJSHeapSize : null;
  if (!s) return JSON.stringify({ heap });
  s.stop();
  delete globalThis.__spanaProfiler;
  return JSON.stringify({ deltas: s.deltas, span: s.last - s.first, longTasks: s.longTasks, heap });
})()`;

const CPU_METRICS = ["ScriptDuration", "LayoutDuration", "RecalcStyleDuration"];
const round2 = (n: number) => Math.round(n * 100) / 100;
const numbers = (value: unknown) => {
  const out: number[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    const n = asOptNumber(item);
    if (n !== undefined && Number.isFinite(n) && n >= 0) out.push(n);
  }
  return out;
};

function finiteNonNegative(value: unknown): number | undefined {
  const n = asOptNumber(value);
  return n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined;
}

async function readMetrics(cdp: CdpProfilerOptions["cdp"]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!cdp) return out;
  const res = await cdp.send<unknown>("Performance.getMetrics");
  for (const m of isRecord(res) && Array.isArray(res["metrics"]) ? res["metrics"] : []) {
    if (isRecord(m) && typeof m["name"] === "string") {
      const value = finiteNonNegative(m["value"]);
      if (value !== undefined) out.set(m["name"], value);
    }
  }
  return out;
}

/** Chromium profiler: CDP `Performance` metrics plus in-page frame and long-task sampling. */
export function createCdpProfiler(options: CdpProfilerOptions): Profiler {
  let before = new Map<string, number>();
  let startedAtMs = 0;
  let running = false;
  return {
    async start() {
      if (options.cdp) await options.cdp.send("Performance.enable");
      before = await readMetrics(options.cdp);
      await options.evaluate(START_SCRIPT);
      startedAtMs = Date.now();
      running = true;
    },
    async stop(): Promise<ProfileReport> {
      if (!running) throw new Error("CDP profiler was not started");
      running = false;
      const raw = await options.evaluate(STOP_SCRIPT);
      const durationMs = Math.max(0, Date.now() - startedAtMs);
      const after = await readMetrics(options.cdp);
      const warnings: string[] = [];
      let page: unknown = raw;
      let malformedPagePayload = false;
      if (typeof raw === "string") {
        try {
          page = JSON.parse(raw);
        } catch {
          page = {};
          malformedPagePayload = true;
          warnings.push("the page returned malformed profiler data");
        }
      }
      const sample = isRecord(page) ? page : {};
      const report: ProfileReport = {
        source: "cdp",
        platform: options.platform ?? "web",
        startedAtMs,
        durationMs,
      };

      if (Array.isArray(sample["deltas"])) {
        // rAF gaps jitter around 16.7 ms at 60 Hz; a gap is janky once it misses a vsync.
        report.frames = summarizeFrames(
          numbers(sample["deltas"]),
          finiteNonNegative(sample["span"]) ?? 0,
          (1000 / 60) * 1.5,
        );
      } else if (!malformedPagePayload) {
        warnings.push(
          "the page navigated while profiling, so frame and long-task samples were lost",
        );
      }
      const longTasks = numbers(sample["longTasks"]);
      const cpu: NonNullable<ProfileReport["cpu"]> = {};
      if (Array.isArray(sample["longTasks"])) {
        let maxLongTask = 0;
        for (const duration of longTasks) maxLongTask = Math.max(maxLongTask, duration);
        cpu.longTasks = longTasks.length;
        cpu.maxLongTaskMs = round2(maxLongTask);
      }
      let cpuSeconds = 0;
      let hasCpuMetrics = false;
      for (const key of CPU_METRICS) {
        if (!after.has(key) || !before.has(key)) continue;
        hasCpuMetrics = true;
        cpuSeconds += Math.max(0, (after.get(key) ?? 0) - (before.get(key) ?? 0));
      }
      if (hasCpuMetrics) cpu.totalCpuMs = round2(cpuSeconds * 1000);
      if (Object.keys(cpu).length > 0) report.cpu = cpu;
      const heapBytes = finiteNonNegative(after.get("JSHeapUsedSize") ?? sample["heap"]);
      if (heapBytes === undefined)
        warnings.push("JS heap size is unavailable without a CDP session");
      else report.memory = { jsHeapMb: round2(heapBytes / 1024 / 1024) };
      if (warnings.length > 0) report.warnings = warnings;
      return report;
    },
  };
}
