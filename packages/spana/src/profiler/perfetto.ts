import { ifDefined } from "../core/compact.js";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADB_TIMEOUT_MS, findADB } from "../device/android.js";
import type { FrameMetrics, MemoryMetrics, Profiler, ProfileReport } from "./types.js";

const FRAME_BUDGET_MS = 1000 / 60;
const round2 = (n: number) => {
  const scaled = n * 100;
  // At huge magnitudes scaling can overflow even though the input is finite; there
  // the input already has no hundredths precision worth rounding.
  return Number.isFinite(scaled) ? Math.round(scaled) / 100 : n;
};

/**
 * Frame metrics from frame durations; `spanMs` is the wall time they covered (0 = unknown).
 * A frame slower than `jankMs` (default 16.67 ms) is janky.
 */
export function summarizeFrames(
  durationsMs: readonly number[],
  spanMs: number,
  jankMs = FRAME_BUDGET_MS,
): FrameMetrics {
  const sorted = durationsMs.filter((d) => Number.isFinite(d) && d >= 0).toSorted((a, b) => a - b);
  const total = sorted.length;
  const pct = (p: number) =>
    round2(total === 0 ? 0 : (sorted[Math.ceil((p / 100) * total) - 1] ?? 0));
  const janky = sorted.filter((d) => d > jankMs).length;
  return {
    total,
    janky,
    jankPercent: total === 0 ? 0 : round2((janky / total) * 100),
    fps: spanMs > 0 ? round2((total * 1000) / spanMs) : 0,
    p50Ms: pct(50),
    p90Ms: pct(90),
    p95Ms: pct(95),
    p99Ms: pct(99),
  };
}

const INVALID_VSYNC_NANOS = 9e18;

function parseFramestatsRows(output: string): FrameMetrics | undefined {
  const durations: number[] = [];
  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  for (const section of output.split("---PROFILEDATA---").filter((_, i) => i % 2 === 1)) {
    const lines = section
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const header = (lines[0]?.split(",") ?? []).map((c) => c.trim());
    // Columns move between Android versions (e.g. Android 12+ inserts FrameTimelineVsyncId): find them by name.
    const flagsCol = header.indexOf("Flags");
    const startCol = header.indexOf("IntendedVsync");
    const endCol = header.indexOf("FrameCompleted");
    if (flagsCol < 0 || startCol < 0 || endCol < 0) continue;
    for (const line of lines.slice(1)) {
      const cols = line.split(",");
      const rawFlags = cols[flagsCol]?.trim();
      // Non-zero flags mark outliers (first draw, window resize) the framework says to ignore.
      if (!rawFlags || Number(rawFlags) !== 0) continue;
      const start = Number(cols[startCol]);
      const end = Number(cols[endCol]);
      if (!(start > 0 && end > start && start < INVALID_VSYNC_NANOS && end < INVALID_VSYNC_NANOS)) {
        continue;
      }
      durations.push((end - start) / 1e6);
      first = Math.min(first, start);
      last = Math.max(last, end);
    }
  }
  if (durations.length === 0) return undefined;
  return summarizeFrames(durations, (last - first) / 1e6);
}

function parseGfxSummary(output: string): FrameMetrics | undefined {
  const num = (re: RegExp) => {
    const m = re.exec(output);
    if (!m) return undefined;
    const value = Number(m[1]);
    return Number.isFinite(value) ? value : undefined;
  };
  const total = num(/Total frames rendered:\s*(\d+)/);
  if (total === undefined) return undefined;
  const janky = num(/Janky frames:\s*(\d+)/) ?? 0;
  return {
    total,
    janky,
    jankPercent: total === 0 ? 0 : round2((janky / total) * 100),
    // The summary has no timestamps, so there is no honest frame rate.
    fps: 0,
    p50Ms: num(/50th percentile:\s*([\d.]+)ms/) ?? 0,
    p90Ms: num(/90th percentile:\s*([\d.]+)ms/) ?? 0,
    p95Ms: num(/95th percentile:\s*([\d.]+)ms/) ?? 0,
    p99Ms: num(/99th percentile:\s*([\d.]+)ms/) ?? 0,
  };
}

/** Parse `dumpsys gfxinfo <pkg> framestats` (falls back to its summary lines, which carry no fps). */
export function parseAndroidGfxInfoFramestats(output: string): FrameMetrics | undefined {
  return parseFramestatsRows(output) ?? parseGfxSummary(output);
}

/** Parse `dumpsys meminfo <pkg>`: `TOTAL RSS`, else `TOTAL PSS` (both KB), into `rssMb`. */
export function parseAndroidMemInfo(output: string): MemoryMetrics | undefined {
  const kb =
    /TOTAL RSS:\s*(\d+)/.exec(output)?.[1] ??
    /TOTAL PSS:\s*(\d+)/.exec(output)?.[1] ??
    /^\s*TOTAL:?\s+(\d+)/m.exec(output)?.[1];
  if (kb === undefined) return undefined;
  const rssMb = round2(Number(kb) / 1024);
  return Number.isFinite(rssMb) ? { rssMb } : undefined;
}

export interface AndroidProfilerOptions {
  serial: string;
  packageName: string;
  /** Also record a Perfetto system trace and pull it to `outputPath`. */
  perfetto?: boolean;
  outputPath?: string;
  /** Run `adb` with these args and return stdout (rejects on a non-zero exit). */
  exec?: (args: readonly string[]) => Promise<string>;
}

const defaultAdbExec = (args: readonly string[]) =>
  new Promise<string>((resolve, reject) => {
    const adb = findADB();
    if (!adb) {
      reject(new Error("adb not found"));
      return;
    }
    execFile(adb, args, { encoding: "utf8", timeout: ADB_TIMEOUT_MS }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** gfxinfo + meminfo (and optionally Perfetto) profiler for one Android app. */
export function createAndroidProfiler(options: AndroidProfilerOptions): Profiler {
  const { serial, packageName } = options;
  // `adb shell` joins its args into a device shell command line.
  if (!/^[A-Za-z][\w.]*$/.test(packageName)) {
    throw new Error(`Invalid Android package name: ${JSON.stringify(packageName)}`);
  }
  const exec = options.exec ?? defaultAdbExec;
  const shell = (...args: string[]) => exec(["-s", serial, "shell", ...args]);
  let startedAtMs = 0;
  let started = false;
  let starting = false;
  let perfettoPid: string | undefined;
  let devicePath = "";
  const warnings: string[] = [];

  return {
    async start() {
      if (started || starting) throw new Error("Android profiler is already running");
      starting = true;
      try {
        startedAtMs = Date.now();
        warnings.length = 0;
        await shell("dumpsys", "gfxinfo", packageName, "reset");
        if (options.perfetto) {
          devicePath = `/data/misc/perfetto-traces/spana-${startedAtMs}.perfetto-trace`;
          const out = await shell(
            "perfetto",
            "--background",
            "-o",
            devicePath,
            "-t",
            "600s",
            "-a",
            packageName,
            "sched",
            "freq",
            "gfx",
            "view",
            "am",
            "wm",
            "dalvik",
          );
          perfettoPid = /(\d+)\s*$/.exec(out.trim())?.[1];
          if (!perfettoPid) warnings.push(`perfetto did not report a pid: ${out.trim()}`);
        }
        started = true;
      } finally {
        starting = false;
      }
    },
    async stop(): Promise<ProfileReport> {
      if (!started) throw new Error("Android profiler was not started");
      const [framestats, meminfo] = await Promise.all([
        shell("dumpsys", "gfxinfo", packageName, "framestats"),
        shell("dumpsys", "meminfo", packageName),
      ]);
      let rawTracePath: string | undefined;
      if (perfettoPid) {
        try {
          await shell("kill", "-TERM", perfettoPid);
        } catch (error) {
          const alive = await shell("kill", "-0", perfettoPid).then(
            () => true,
            () => false,
          );
          if (alive) throw error;
        }
        // Perfetto writes the trace on exit; wait (up to 5 s) until the process is gone.
        let exited = false;
        for (let i = 0; i < 50; i++) {
          const alive = await shell("kill", "-0", perfettoPid).then(
            () => true,
            () => false,
          );
          if (!alive) {
            exited = true;
            break;
          }
          await sleep(100);
        }
        if (!exited) {
          exited = await shell("kill", "-0", perfettoPid).then(
            () => false,
            () => true,
          );
        }
        perfettoPid = undefined;
        if (!exited) {
          warnings.push(
            "perfetto did not exit within 5s; leaving the incomplete trace on the device",
          );
        } else {
          const localPath =
            options.outputPath ??
            join(tmpdir(), `spana-${packageName}-${startedAtMs}.perfetto-trace`);
          // A lost trace must not throw away the frames and memory already read.
          try {
            await exec(["-s", serial, "pull", devicePath, localPath]);
            rawTracePath = localPath;
          } catch (error) {
            warnings.push(`could not pull the Perfetto trace: ${String(error)}`);
          }
          if (rawTracePath) {
            try {
              await shell("rm", "-f", devicePath);
            } catch (error) {
              warnings.push(`could not remove the device Perfetto trace: ${String(error)}`);
            }
          }
        }
      }
      const frames = parseAndroidGfxInfoFramestats(framestats);
      if (!frames) warnings.push("gfxinfo reported no frames (is the app in the foreground?)");
      else if (frames.fps === 0 && frames.total > 0) {
        warnings.push("gfxinfo framestats were unavailable; fps comes from the summary and is 0");
      }
      const report: ProfileReport = {
        source: options.perfetto ? "perfetto" : "gfxinfo",
        platform: "android",
        startedAtMs,
        durationMs: Date.now() - startedAtMs,
        ...ifDefined(frames, (defined) => ({ frames: defined })),
        ...ifDefined(parseAndroidMemInfo(meminfo), (defined) => ({ memory: defined })),
        ...ifDefined(rawTracePath, (defined) => ({ rawTracePath: defined })),
        ...ifDefined(warnings.length > 0 ? [...warnings] : undefined, (defined) => ({
          warnings: defined,
        })),
      };
      started = false;
      return report;
    },
  };
}
