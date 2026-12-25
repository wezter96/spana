/** Where a profile came from. */
export type ProfileSource =
  | "cdp"
  | "hermes"
  | "perfetto"
  | "gfxinfo"
  | "instruments"
  | "o-negative";

export interface FrameMetrics {
  total: number;
  /** Frames slower than 16.67 ms (CDP rAF gaps: 25 ms, i.e. a missed vsync). */
  janky: number;
  jankPercent: number;
  fps: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  /** iOS Animation Hitches: hitched milliseconds per second. */
  hitchTimeRatio?: number;
}

export interface MemoryMetrics {
  jsHeapMb?: number;
  rssMb?: number;
  peakMb?: number;
}

export interface CpuHotspot {
  functionName: string;
  url?: string;
  selfTimeMs: number;
  hitCount: number;
}

export interface CpuMetrics {
  totalCpuMs?: number;
  longTasks?: number;
  maxLongTaskMs?: number;
  topFunctions?: CpuHotspot[];
}

export interface ProfileReport {
  source: ProfileSource;
  platform: string;
  startedAtMs: number;
  durationMs: number;
  frames?: FrameMetrics;
  memory?: MemoryMetrics;
  cpu?: CpuMetrics;
  rawTracePath?: string;
  warnings?: string[];
}

export interface ProfileBudget {
  maxJankPercent?: number;
  maxP95FrameMs?: number;
  minFps?: number;
  maxJsHeapMb?: number;
  maxRssMb?: number;
  maxLongTasks?: number;
  maxLongTaskMs?: number;
}

/** A started-and-stopped profiling session. */
export interface Profiler {
  start(): Promise<void>;
  stop(): Promise<ProfileReport>;
}

export interface ReactNativeIdleOptions {
  /** Metro / Hermes inspector base URL. Default `http://127.0.0.1:8081`. */
  metroUrl?: string;
  /** Give up after this many ms. Default 10000. */
  timeoutMs?: number;
  /** The JS thread must stay idle this long. Default 50. */
  stableMs?: number;
  /** Timers shorter than this count as pending work. Default 1500. */
  timerThresholdMs?: number;
  /** Run JS in the app yourself (web pages use `driver.evaluate`); skips Metro discovery. */
  evaluate?: (expression: string) => Promise<unknown>;
}

export interface ProfilerStartOptions {
  /** Default: `cdp` on web, `gfxinfo` on Android, `instruments` on iOS. */
  source?: ProfileSource;
  /** Hermes: Metro base URL. */
  metroUrl?: string;
  /** Android: package (default: the app id). */
  packageName?: string;
  /** iOS: Instruments template. Default `Time Profiler`. */
  template?: "Time Profiler" | "Animation Hitches" | "Allocations";
  /** iOS: process name or pid to attach to (default: the app id). */
  attach?: string;
  /** Where to save the raw trace (Perfetto / Instruments). */
  outputPath?: string;
}

/** `app.profiler`. */
export interface AppProfiler {
  start(options?: ProfilerStartOptions): Promise<void>;
  stop(): Promise<ProfileReport>;
  /** Wait until the app's JS thread has no pending timers, frames, requests or interactions. */
  waitForIdle(options?: ReactNativeIdleOptions): Promise<void>;
}
