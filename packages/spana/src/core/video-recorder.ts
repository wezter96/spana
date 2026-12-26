import { Option, Schema } from "effect";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepResult } from "../report/types.js";
import { ifDefined, ifTruthy } from "./compact.js";
import { isRecord } from "./type-guards.js";
import { ignoreBestEffortFailure } from "./rejections.js";

export interface PlaybackFrame {
  /** Milliseconds elapsed since flow start. */
  timestampMs: number;
  /** Base64-encoded image bytes (no `data:` prefix). */
  dataBase64: string;
  mimeType: "image/jpeg" | "image/png";
}

export interface PlaybackStepMarker {
  index: number;
  command: string;
  selector?: StepResult["selector"];
  /** Relative ms since flow start when this step started. */
  startedAtMs: number;
  durationMs: number;
  status: "passed" | "failed";
  error?: string;
  /** Optional viewport pixel coordinate tapped during this step (for click-ripple overlay). */
  tapPoint?: { x: number; y: number };
}

export interface FlowPlaybackTrace {
  version: 1;
  flowName: string;
  platform: string;
  startedAtIso: string;
  durationMs: number;
  viewport?: { width: number; height: number };
  frames: PlaybackFrame[];
  steps: PlaybackStepMarker[];
  videoPath?: string;
  /** Timestamp of the first video frame relative to the flow start. */
  videoOffsetMs?: number;
}

export interface StopRecordingOptions {
  keep: boolean;
  outputDir: string;
  fileStem: string;
  steps?: PlaybackStepMarker[];
  viewport?: { width: number; height: number } | undefined;
}

export interface StopRecordingResult {
  playbackJsonPath?: string;
  videoPath?: string;
  frameCount: number;
}

export interface VideoRecorderHandle {
  stop(opts: StopRecordingOptions): Promise<StopRecordingResult>;
}

type CdpCommandParams = Record<string, Schema.Json>;

export interface CdpScreencastLike {
  sendCommand<T = Schema.Json>(
    method: string,
    params?: CdpCommandParams,
    sessionId?: string | null,
  ): Promise<T>;
  onEvent(method: string, listener: (params: unknown, sessionId?: string) => void): () => void;
}

export interface CdpScreencastRecorderOptions {
  flowStart?: number;
  flowName: string;
  platform: string;
  /** Max captured JPEG frames per flow (ring-bounded). Default: 180. */
  maxFrames?: number;
  /** JPEG quality 1–100. Default: 65 (fast & compact). */
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
  /** Attempt to mux captured JPEG frames into an `.mp4` via `ffmpeg` if available on PATH. Default: true. */
  exportMp4?: boolean;
  spawnFn?: typeof spawn;
}

const ScreencastFrameEventSchema = Schema.Struct({
  sessionId: Schema.optional(Schema.Json),
  data: Schema.optional(Schema.String),
});

function hasFfmpegOnPath(): boolean {
  let available = false;
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["ffmpeg"], {
      stdio: "ignore",
    });
    available = true;
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] ffmpeg lookup failed: ${String(err)}\n`);
    }
  }
  return available;
}

function writeConcatFramesFile(
  frames: readonly PlaybackFrame[],
  tempDir: string,
  ext: string,
  durationMs?: number,
): string {
  const listLines: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!f) continue;
    const framePath = join(tempDir, `frame-${String(i).padStart(5, "0")}.${ext}`);
    writeFileSync(framePath, Buffer.from(f.dataBase64, "base64"));
    const nextTs = frames[i + 1]?.timestampMs ?? durationMs ?? f.timestampMs + 250;
    const durSec = Math.max(0.001, (nextTs - f.timestampMs) / 1000);
    listLines.push(`file '${framePath.replaceAll("'", "'\\''")}'`);
    listLines.push(`duration ${durSec.toFixed(3)}`);
  }
  // ffmpeg concat demuxer requires repeating the final file entry
  const lastPath = join(tempDir, `frame-${String(frames.length - 1).padStart(5, "0")}.${ext}`);
  listLines.push(`file '${lastPath.replaceAll("'", "'\\''")}'`);

  const listFile = join(tempDir, "frames.txt");
  writeFileSync(listFile, listLines.join("\n"), "utf8");
  return listFile;
}

function runFfmpegConcat(
  spawnFn: typeof spawn,
  listFile: string,
  outputPath: string,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const child = spawnFn(
      "ffmpeg",
      [
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listFile,
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        outputPath,
      ],
      { stdio: "ignore" },
    );
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

/**
 * Best-effort mux of captured JPEG frames into an H.264 `.mp4` via `ffmpeg`.
 * Returns the written `outputPath` on success, or `undefined` if `ffmpeg` isn't available.
 */
export async function exportFramesToMp4(
  frames: PlaybackFrame[],
  outputPath: string,
  spawnFn: typeof spawn = spawn,
  durationMs?: number,
): Promise<string | undefined> {
  const firstFrame = frames[0];
  if (!firstFrame || !hasFfmpegOnPath()) return undefined;

  const tempDir = mkdtempSync(join(tmpdir(), "spana-vid-"));
  let resultPath: string | undefined;
  try {
    const ext = firstFrame.mimeType === "image/png" ? "png" : "jpg";
    const listFile = writeConcatFramesFile(frames, tempDir, ext, durationMs);
    const ok = await runFfmpegConcat(spawnFn, listFile, outputPath);
    if (ok && existsSync(outputPath)) resultPath = outputPath;
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Failed to export mp4 ${outputPath}: ${String(err)}\n`);
    }
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
  return resultPath;
}

async function captureFallbackScreencastFrame(
  cdp: CdpScreencastLike,
  quality: number,
  startedAt: number,
): Promise<PlaybackFrame | undefined> {
  try {
    const snap = await cdp.sendCommand<{ data?: string } | undefined>("Page.captureScreenshot", {
      format: "jpeg",
      quality,
    });
    if (typeof snap?.data === "string" && snap.data.length > 0) {
      return {
        timestampMs: Math.max(0, Date.now() - startedAt),
        dataBase64: snap.data,
        mimeType: "image/jpeg",
      };
    }
  } catch {
    // best-effort fallback
  }
  return undefined;
}

async function persistScreencastTrace(
  frames: PlaybackFrame[],
  startedAt: number,
  startedAtIso: string,
  options: CdpScreencastRecorderOptions,
  stopOpts: StopRecordingOptions,
): Promise<StopRecordingResult> {
  mkdirSync(stopOpts.outputDir, { recursive: true });
  let videoPath: string | undefined;
  // Static pages can stop producing frames well before the final assertion.
  const durationMs = Math.max(1, Date.now() - startedAt);
  if (options.exportMp4 !== false) {
    const mp4Target = join(stopOpts.outputDir, `${stopOpts.fileStem}.mp4`);
    videoPath = await exportFramesToMp4(frames, mp4Target, options.spawnFn, durationMs);
  }

  const trace: FlowPlaybackTrace = {
    version: 1,
    flowName: options.flowName,
    platform: options.platform,
    startedAtIso,
    durationMs,
    ...ifDefined(stopOpts.viewport, (value) => ({ viewport: value })),
    frames,
    steps: stopOpts.steps ?? [],
    ...ifTruthy(videoPath, (v) => ({ videoPath: v, videoOffsetMs: frames[0]?.timestampMs ?? 0 })),
  };

  const playbackJsonPath = join(stopOpts.outputDir, `${stopOpts.fileStem}-playback.json`);
  writeFileSync(playbackJsonPath, JSON.stringify(trace), "utf8");
  return {
    playbackJsonPath,
    ...ifDefined(videoPath, (defined) => ({ videoPath: defined })),
    frameCount: frames.length,
  };
}

/**
 * Start asynchronous Chromium CDP screencast recording (`Page.startScreencast`).
 * Captures lightweight JPEG frames directly from Chromium's compositor with minimal
 * test overhead, writes a self-contained `*-playback.json` trace for `report.html`,
 * and optionally exports an `.mp4` video if `ffmpeg` is available.
 */
export async function startCdpScreencastRecorder(
  cdp: CdpScreencastLike,
  options: CdpScreencastRecorderOptions,
): Promise<VideoRecorderHandle> {
  const startedAt = options.flowStart ?? Date.now();
  const startedAtIso = new Date(startedAt).toISOString();
  const maxFrames = options.maxFrames ?? 180;
  const frames: PlaybackFrame[] = [];
  let stopped = false;

  const unsubscribe = cdp.onEvent("Page.screencastFrame", (rawParams) => {
    if (stopped) return;
    const decoded = Schema.decodeUnknownOption(ScreencastFrameEventSchema)(rawParams);
    if (Option.isNone(decoded)) return;
    const { sessionId, data } = decoded.value;
    if (sessionId !== undefined) {
      void cdp.sendCommand("Page.screencastFrameAck", { sessionId }).catch(ignoreBestEffortFailure);
    }
    if (data && data.length > 0) {
      if (frames.length >= maxFrames) {
        // Keep evenly spaced timeline by dropping oldest non-initial frame
        frames.splice(1, 1);
      }
      frames.push({
        timestampMs: Math.max(0, Date.now() - startedAt),
        dataBase64: data,
        mimeType: "image/jpeg",
      });
    }
  });

  await cdp
    .sendCommand("Page.startScreencast", {
      format: "jpeg",
      quality: options.quality ?? 65,
      maxWidth: options.maxWidth ?? 1280,
      maxHeight: options.maxHeight ?? 720,
      everyNthFrame: options.everyNthFrame ?? 2,
    })
    .catch(() => {});

  return {
    stop: async (stopOpts: StopRecordingOptions): Promise<StopRecordingResult> => {
      if (stopped) return { frameCount: frames.length };
      stopped = true;
      unsubscribe();
      await cdp.sendCommand("Page.stopScreencast").catch(() => {});

      if (!stopOpts.keep) {
        return { frameCount: 0 };
      }

      // Ultra-fast flows can finish before Chromium's compositor flushes the first screencast frame.
      // Capture a single final JPEG frame so playback traces are never dropped on fast runs.
      if (frames.length === 0) {
        const fallback = await captureFallbackScreencastFrame(
          cdp,
          options.quality ?? 65,
          startedAt,
        );
        if (fallback) frames.push(fallback);
      }

      if (frames.length === 0) {
        return { frameCount: 0 };
      }

      return persistScreencastTrace(frames, startedAt, startedAtIso, options, stopOpts);
    },
  };
}

async function stopChildProcess(child: ChildProcess, timeoutMs: number): Promise<void> {
  try {
    child.kill("SIGINT");
  } catch {
    // already exited
  }

  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

type SyncExecFn = (
  file: string,
  args?: ReadonlyArray<string>,
  options?: { stdio?: "ignore" | "pipe" },
) => void;

function pullAndroidRecording(
  execSyncFn: SyncExecFn,
  serial: string,
  remotePath: string,
  outputPath: string,
): string | undefined {
  let savedPath: string | undefined;
  try {
    execSyncFn("adb", ["-s", serial, "pull", remotePath, outputPath], { stdio: "ignore" });
    if (existsSync(outputPath)) savedPath = outputPath;
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(
        `[spana] Failed to pull Android recording ${remotePath}: ${String(err)}\n`,
      );
    }
  }
  return savedPath;
}

function cleanupAndroidRecording(execSyncFn: SyncExecFn, serial: string, remotePath: string): void {
  try {
    execSyncFn("adb", ["-s", serial, "shell", "rm", "-f", remotePath], { stdio: "ignore" });
  } catch {
    // cleanup best-effort
  }
}

/**
 * Start native Android screen recording via `adb shell screenrecord`.
 * Automatically pulls the `.mp4` on stop when `keep: true` and cleans up the device file.
 */
export function startAndroidVideoRecorder(
  serial: string,
  options: {
    outputPath: string;
    spawnFn?: (
      command: string,
      args: ReadonlyArray<string>,
      options?: { stdio?: "ignore" | "pipe" },
    ) => ChildProcess;
    execFileSyncFn?: SyncExecFn;
  },
): VideoRecorderHandle {
  const spawnFn = options.spawnFn ?? spawn;
  const execSyncFn = options.execFileSyncFn ?? execFileSync;
  const remotePath = `/sdcard/spana-rec-${Date.now()}-${Math.floor(Math.random() * 10000)}.mp4`;

  const child: ChildProcess = spawnFn(
    "adb",
    ["-s", serial, "shell", "screenrecord", "--time-limit", "180", remotePath],
    { stdio: "ignore" },
  );

  let stopped = false;
  return {
    stop: async ({ keep }: StopRecordingOptions): Promise<StopRecordingResult> => {
      if (stopped) return { frameCount: 0 };
      stopped = true;

      await stopChildProcess(child, 1200);
      const savedPath = keep
        ? pullAndroidRecording(execSyncFn, serial, remotePath, options.outputPath)
        : undefined;
      cleanupAndroidRecording(execSyncFn, serial, remotePath);

      return {
        ...ifDefined(savedPath, (defined) => ({ videoPath: defined })),
        frameCount: savedPath ? 1 : 0,
      };
    },
  };
}

/**
 * Start native iOS Simulator H.264 video recording via `xcrun simctl io <udid> recordVideo`.
 */
export function startIosSimulatorVideoRecorder(
  udid: string,
  options: {
    outputPath: string;
    spawnFn?: (
      command: string,
      args: ReadonlyArray<string>,
      options?: { stdio?: "ignore" | "pipe" },
    ) => ChildProcess;
  },
): VideoRecorderHandle {
  const spawnFn = options.spawnFn ?? spawn;
  const child: ChildProcess = spawnFn(
    "xcrun",
    ["simctl", "io", udid, "recordVideo", "--codec=h264", "--force", options.outputPath],
    { stdio: "ignore" },
  );

  let stopped = false;
  return {
    stop: async ({ keep }: StopRecordingOptions): Promise<StopRecordingResult> => {
      if (stopped) return { frameCount: 0 };
      stopped = true;

      await stopChildProcess(child, 1500);

      if (!keep) {
        try {
          rmSync(options.outputPath, { force: true });
        } catch {
          // ignore
        }
        return { frameCount: 0 };
      }

      const exists = existsSync(options.outputPath);
      return {
        ...ifDefined(exists ? options.outputPath : undefined, (defined) => ({
          videoPath: defined,
        })),
        frameCount: exists ? 1 : 0,
      };
    },
  };
}

/**
 * Fallback playback trace builder from step screenshots (`artifacts.captureSteps: true`).
 * Guarantees interactive step-by-step playback works on EVERY target (Web, Playwright,
 * Android, iOS, Electron, Electrobun) even without CDP screencast or ffmpeg.
 */
export function buildPlaybackTraceFromSteps(input: {
  flowName: string;
  platform: string;
  durationMs: number;
  steps: StepResult[];
  viewport?: { width: number; height: number };
  videoPath?: string;
  videoOffsetMs?: number;
  flowStart?: number;
}): FlowPlaybackTrace | null {
  const frames: PlaybackFrame[] = [];
  const markers: PlaybackStepMarker[] = [];
  let cursorMs = 0;

  for (let i = 0; i < input.steps.length; i++) {
    const step = input.steps[i];
    if (!step) continue;
    cursorMs = step.startedAtMs ?? cursorMs;
    const tapPoint = extractTapPointFromStep(step);
    markers.push({
      index: i,
      command: step.command,
      selector: step.selector,
      startedAtMs: cursorMs,
      durationMs: step.durationMs,
      status: step.status,
      ...ifDefined(step.error, (value) => ({ error: value })),
      ...ifTruthy(tapPoint, (v) => ({ tapPoint: v })),
    });

    const img = step.attachments?.find(
      (a) => a.contentType === "image/png" || a.contentType === "image/jpeg",
    );
    if (img && existsSync(img.path)) {
      try {
        const dataBase64 = readFileSync(img.path).toString("base64");
        frames.push({
          timestampMs: cursorMs + step.durationMs,
          dataBase64,
          mimeType: img.contentType === "image/jpeg" ? "image/jpeg" : "image/png",
        });
      } catch {
        // unreadable attachment
      }
    }
    cursorMs += Math.max(1, step.durationMs);
  }

  if (frames.length === 0 && !input.videoPath) return null;

  return {
    version: 1,
    flowName: input.flowName,
    platform: input.platform,
    startedAtIso: new Date(input.flowStart ?? Date.now()).toISOString(),
    durationMs: Math.max(1, input.durationMs),
    ...ifDefined(input.viewport, (defined) => ({ viewport: defined })),
    frames,
    steps: markers,
    ...ifTruthy(input.videoPath, (v) => ({
      videoPath: v,
      videoOffsetMs: input.videoOffsetMs ?? 0,
    })),
  };
}

function extractTapPointFromStep(step: StepResult): { x: number; y: number } | undefined {
  if (!isRecord(step.selector)) return undefined;
  const pt = step.selector["point"];
  if (isRecord(pt) && typeof pt["x"] === "number" && typeof pt["y"] === "number") {
    return { x: pt["x"], y: pt["y"] };
  }
  return undefined;
}
