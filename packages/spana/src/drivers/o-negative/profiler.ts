import { ifDefined } from "../../core/compact.js";
import type { CpuHotspot, FrameMetrics, ProfileReport } from "../../profiler/types.js";
import type { ONegativeEyeSeen, ONegativeEyeShot } from "./client.js";

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface ONegativePhaseAverages {
  messageMs: number;
  drawMs: number;
  layoutMs: number;
  paintMs: number;
  handMs: number;
  restMs: number;
  totalMs: number;
}

export interface ONegativeProfileReport extends ProfileReport {
  source: "o-negative";
  phaseAverages?: ONegativePhaseAverages;
  slowestFrames?: Array<{
    frame: number;
    kind: string;
    totalMs: number;
    drawMs: number;
    layoutMs: number;
    paintMs: number;
    handMs: number;
    what: readonly string[];
    why: readonly string[];
  }>;
  modelTrace?: string;
}

function avgNsToMs(
  shots: readonly ONegativeEyeShot[],
  read: (s: ONegativeEyeShot) => number,
): number {
  if (shots.length === 0) return 0;
  let sum = 0;
  for (const shot of shots) sum += read(shot);
  return round2(sum / shots.length / 1_000_000);
}

/** Convert O-negative protocol v1 `pictures` (`EyeSeen`) telemetry into Spana's `ProfileReport`. */
export function buildONegativeProfileReport(
  seen: ONegativeEyeSeen,
  platform: string,
  startedAtMs: number,
  durationMs: number,
): ONegativeProfileReport {
  const shots = seen.shots;
  const totalsMs = shots.map((s) => round2(s.all / 1_000_000)).toSorted((a, b) => a - b);
  const janky = totalsMs.filter((ms) => ms > 16.67).length;
  const avgFrameMs =
    totalsMs.length > 0 ? totalsMs.reduce((acc, v) => acc + v, 0) / totalsMs.length : 0;

  const frames: FrameMetrics | undefined =
    shots.length > 0
      ? {
          total: shots.length,
          janky,
          jankPercent: round2((janky / shots.length) * 100),
          fps: avgFrameMs > 0 ? round2(Math.min(120, 1000 / avgFrameMs)) : 0,
          p50Ms: round2(percentile(totalsMs, 50)),
          p90Ms: round2(percentile(totalsMs, 90)),
          p95Ms: round2(percentile(totalsMs, 95)),
          p99Ms: round2(percentile(totalsMs, 99)),
        }
      : undefined;

  const phaseAverages: ONegativePhaseAverages | undefined =
    shots.length > 0
      ? {
          messageMs: avgNsToMs(shots, (s) => s.message),
          drawMs: avgNsToMs(shots, (s) => s.draw),
          layoutMs: avgNsToMs(shots, (s) => s.layout),
          paintMs: avgNsToMs(shots, (s) => s.paint),
          handMs: avgNsToMs(shots, (s) => s.hand),
          restMs: avgNsToMs(shots, (s) => s.rest),
          totalMs: avgNsToMs(shots, (s) => s.all),
        }
      : undefined;

  const topHotspots: CpuHotspot[] = phaseAverages
    ? [
        { functionName: "draw", selfTimeMs: phaseAverages.drawMs, hitCount: shots.length },
        { functionName: "layout", selfTimeMs: phaseAverages.layoutMs, hitCount: shots.length },
        { functionName: "paint", selfTimeMs: phaseAverages.paintMs, hitCount: shots.length },
        { functionName: "hand", selfTimeMs: phaseAverages.handMs, hitCount: shots.length },
        { functionName: "message", selfTimeMs: phaseAverages.messageMs, hitCount: shots.length },
      ].toSorted((a, b) => b.selfTimeMs - a.selfTimeMs)
    : [];

  const slowestFrames = shots
    .toSorted((a, b) => b.all - a.all)
    .slice(0, 5)
    .map((s) => ({
      frame: s.frame,
      kind: s.kind,
      totalMs: round2(s.all / 1_000_000),
      drawMs: round2(s.draw / 1_000_000),
      layoutMs: round2(s.layout / 1_000_000),
      paintMs: round2(s.paint / 1_000_000),
      handMs: round2(s.hand / 1_000_000),
      what: s.what,
      why: s.why,
    }));

  const warnings: string[] = [];
  if (seen.more) {
    warnings.push("O-negative picture buffer truncated; narrow the capture window.");
  }

  return {
    source: "o-negative",
    platform,
    startedAtMs,
    durationMs,
    ...ifDefined(frames, (value) => ({ frames: value })),
    memory: {
      rssMb: round2(seen.held.bytes / (1024 * 1024)),
      peakMb: round2(seen.held.limit / (1024 * 1024)),
    },
    cpu: {
      totalCpuMs: round2(shots.reduce((sum, s) => sum + s.all / 1_000_000, 0)),
      longTasks: janky,
      maxLongTaskMs: totalsMs.at(-1) ?? 0,
      topFunctions: topHotspots,
    },
    ...ifDefined(phaseAverages, (value) => ({ phaseAverages: value })),
    slowestFrames,
    ...ifDefined(seen.model || undefined, (value) => ({ modelTrace: value })),
    ...ifDefined(warnings.length > 0 ? warnings : undefined, (value) => ({ warnings: value })),
  };
}
