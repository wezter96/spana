import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Effect } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { FlowResult } from "../report/types.js";
import type { StepFramesConfig } from "../schemas/config.js";
import { safeArtifactName } from "./artifacts.js";
import { ifTruthy } from "./compact.js";
import { annotateFrameNative, comparePngNative, fingerprintPngNative } from "./native-accel.js";
import { isRecord } from "./type-guards.js";

export interface StepVisualDiffSummary {
  matched: boolean;
  diffPixelCount: number;
  diffPixelRatio: number;
  baselinePath: string;
  diffPath?: string;
}

export interface StepFrameEntry {
  stepIndex: number;
  label: string;
  command: string;
  status: "passed" | "failed";
  durationMs: number;
  timestampMs: number;
  /** Path to captured frame image (relative to artifact root in manifest, or absolute while recording). */
  framePath: string;
  hash: string;
  deduped: boolean;
  tapPoint?: { x: number; y: number };
  visualDiff?: StepVisualDiffSummary;
}

export interface FilmstripFlowManifest {
  flowName: string;
  platform: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  frames: StepFrameEntry[];
  perfSummary?: string;
}

export interface SuiteFilmstripManifest {
  version: 1;
  appLabel: string;
  generatedAt: string;
  totalFlows: number;
  totalFrames: number;
  dedupedFrames: number;
  diffFailures: number;
  flows: FilmstripFlowManifest[];
}

interface StepFilmstripStep {
  stepIndex: number;
  command: string;
  selector?: unknown;
  status: "passed" | "failed";
  durationMs: number;
  isAction: boolean;
}

export interface StepFilmstripRecorder {
  /** Request this step's frame. Drivers with `takeFastFrame` return before the frame arrives. */
  capture(step: StepFilmstripStep): Promise<void>;
  /** Wait for every requested frame. Call before anything that can change the page. */
  settle(): Promise<void>;
  flush(): Promise<StepFrameEntry[]>;
}

function summarizeSelector(selector: unknown): string {
  if (typeof selector === "string") return selector.slice(0, 48);
  if (!isRecord(selector)) return "";
  if (typeof selector["testID"] === "string") return selector["testID"];
  if (typeof selector["text"] === "string") return selector["text"].slice(0, 40);
  if (typeof selector["role"] === "string") {
    const name = typeof selector["name"] === "string" ? ` "${selector["name"].slice(0, 24)}"` : "";
    return `${selector["role"]}${name}`;
  }
  if (typeof selector["accessibilityLabel"] === "string") return selector["accessibilityLabel"];
  if (typeof selector["css"] === "string") return selector["css"].slice(0, 40);
  if (typeof selector["label"] === "string") return selector["label"].slice(0, 32);
  if (typeof selector["placeholder"] === "string") return selector["placeholder"].slice(0, 32);
  return "";
}

/** Format a crisp Profound-style HUD label for a step command and selector. */
export function formatStepHudLabel(command: string, selector?: unknown): string {
  const target = summarizeSelector(selector);
  const cmdLower = command.toLowerCase();
  let verb = command;
  if (cmdLower.startsWith("tap") || cmdLower.startsWith("click")) verb = "Click";
  else if (cmdLower.startsWith("doubletap")) verb = "DoubleClick";
  else if (cmdLower.startsWith("longpress")) verb = "LongPress";
  else if (
    cmdLower.startsWith("fill") ||
    cmdLower.startsWith("inputtext") ||
    cmdLower.startsWith("type")
  ) {
    verb = "Fill";
  } else if (cmdLower.startsWith("focus")) verb = "Focus";
  else if (
    cmdLower.startsWith("openlink") ||
    cmdLower.startsWith("launchapp") ||
    cmdLower.startsWith("navigate")
  ) {
    verb = "Navigate";
  } else if (cmdLower.includes("tobevisible")) verb = "Visible";
  else if (cmdLower.includes("tobehidden")) verb = "Hidden";
  else if (cmdLower.includes("tohavetext") || cmdLower.includes("tocontaintext")) verb = "Text";
  else if (cmdLower.includes("tohavevalue")) verb = "Value";
  else if (cmdLower.includes("tobeenabled")) verb = "Enabled";
  else if (cmdLower.includes("tobedisabled")) verb = "Disabled";
  else if (cmdLower.includes("tohavecount")) verb = "Count";
  else if (cmdLower.includes("tobefocused")) verb = "FocusCheck";
  else if (cmdLower.includes("scroll")) verb = "Scroll";
  else if (cmdLower.includes("presskey")) verb = "Key";
  return target ? `${verb}: ${target}` : verb;
}

function extractTapPoint(selector: unknown): { x: number; y: number } | undefined {
  if (!isRecord(selector)) return undefined;
  const pt = selector["point"];
  if (!isRecord(pt)) return undefined;
  if (typeof pt["x"] === "number" && typeof pt["y"] === "number") {
    return { x: pt["x"], y: pt["y"] };
  }
  return undefined;
}

function hashBytesFast(bytes: Uint8Array): string {
  const native = fingerprintPngNative(bytes);
  if (native) return native.fnv64.toString(16).padStart(16, "0");
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

/**
 * Create a non-blocking every-step frame recorder for Profound-style filmstrips.
 * Deduplicates consecutive identical frames by FNV-1a hash and flushes disk writes /
 * optional Rust HUD annotation & visual diffs asynchronously at flow end.
 */
export function createStepFilmstripRecorder(
  driver: RawDriverService,
  outputDir: string,
  config: StepFramesConfig,
  flowName: string,
  platform: string,
): StepFilmstripRecorder {
  const mode = config.mode ?? "all";
  const wantDiff = Boolean(config.visualDiff);
  const wantAnnotate = Boolean(config.annotate);
  const captureMode = config.captureMode ?? "screenshot";
  const format: "jpeg" | "png" = wantDiff || wantAnnotate ? "png" : (config.format ?? "jpeg");
  const quality = config.quality ?? 72;
  const deduplicate = config.deduplicate !== false;
  const ext = format === "png" ? "png" : "jpg";
  const appLabel = config.appLabel ?? "Spana";
  const flowSlug = `${safeArtifactName(flowName)}-${safeArtifactName(platform)}`;
  const framesDir = join(outputDir, "filmstrip", flowSlug);
  const baselinesDir = resolve(config.baselinesDir ?? ".spana/step-baselines", flowSlug);
  const startedAt = Date.now();
  const entries: StepFrameEntry[] = [];
  const pendingWrites: Array<Promise<void>> = [];
  let dirReady = false;
  let lastHash = "";
  let lastFramePath = "";
  let screencastStarted = false;
  let lastScreencastSeq = -1;

  const ensureDir = () => {
    if (dirReady) return;
    mkdirSync(framesDir, { recursive: true });
    dirReady = true;
  };

  const ensureScreencast = async () => {
    if (captureMode !== "screencast" || screencastStarted || !driver.startFastScreencast) return;
    screencastStarted = true;
    await Effect.runPromise(driver.startFastScreencast({ format, quality })).catch(() => {
      screencastStarted = false;
    });
  };

  const captureRawFrame = async (): Promise<Uint8Array | null> => {
    if (captureMode === "screencast" && driver.getLatestFastFrame) {
      await ensureScreencast();
      const latest = driver.getLatestFastFrame();
      if (latest && latest.bytes.byteLength > 0) {
        if (latest.seq === lastScreencastSeq && entries.length > 0) {
          // Return identical buffer so dedup marks it instantly without a CDP RTT.
          return latest.bytes;
        }
        lastScreencastSeq = latest.seq;
        return latest.bytes;
      }
    }
    try {
      const effect = driver.takeFastFrame
        ? driver.takeFastFrame({ format, quality })
        : driver.takeScreenshot;
      const bytes = await Effect.runPromise(effect);
      return bytes.byteLength > 0 ? bytes : null;
    } catch {
      return null;
    }
  };

  // Frames are requested as each step ends and processed in step order. `tail` settles once every
  // requested frame has been handled; the first failure is kept for `settle` to report.
  let tail: Promise<void> = Promise.resolve();
  let firstFailure: { error: unknown } | undefined;
  const canOverlap = driver.takeFastFrame !== undefined;

  const processFrame = async (
    step: StepFilmstripStep,
    frame: Promise<Uint8Array | null>,
  ): Promise<void> => {
    const bytes = await frame;
    if (!bytes) return;

    const label = formatStepHudLabel(step.command, step.selector);
    const tapPoint = extractTapPoint(step.selector);
    const hash = hashBytesFast(bytes);
    const timestampMs = Math.max(0, Date.now() - startedAt);
    const isDuplicate = deduplicate && hash === lastHash && lastFramePath.length > 0;

    if (isDuplicate) {
      entries.push({
        stepIndex: step.stepIndex,
        label,
        command: step.command,
        status: step.status,
        durationMs: step.durationMs,
        timestampMs,
        framePath: lastFramePath,
        hash,
        deduped: true,
        ...ifTruthy(tapPoint, (v) => ({ tapPoint: v })),
      });
      return;
    }

    ensureDir();
    const fileName = `step-${String(step.stepIndex).padStart(4, "0")}.${ext}`;
    const framePath = join(framesDir, fileName);
    lastHash = hash;
    lastFramePath = framePath;

    const entry: StepFrameEntry = {
      stepIndex: step.stepIndex,
      label,
      command: step.command,
      status: step.status,
      durationMs: step.durationMs,
      timestampMs,
      framePath,
      hash,
      deduped: false,
      ...ifTruthy(tapPoint, (v) => ({ tapPoint: v })),
    };
    entries.push(entry);

    const work = (async () => {
      let toWrite: Uint8Array = bytes;
      if (wantAnnotate && format === "png") {
        const hudText = `${appLabel} / ${flowName} / Step ${String(step.stepIndex).padStart(3, "0")}  ${label}`;
        const annotated = annotateFrameNative(
          bytes,
          hudText,
          step.status === "passed",
          tapPoint?.x ?? -1,
          tapPoint?.y ?? -1,
        );
        if (annotated) toWrite = annotated;
      }
      await writeFile(framePath, toWrite);

      if (wantDiff && format === "png") {
        const baselinePath = join(baselinesDir, fileName);
        if (!existsSync(baselinePath)) {
          mkdirSync(baselinesDir, { recursive: true });
          await writeFile(baselinePath, bytes);
          entry.visualDiff = {
            matched: true,
            diffPixelCount: 0,
            diffPixelRatio: 0,
            baselinePath,
          };
        } else {
          const baseline = readFileSync(baselinePath);
          const diff = comparePngNative(baseline, bytes, 0.2, 0.01, false);
          if (diff) {
            let diffPath: string | undefined;
            if (!diff.match && diff.diffImage) {
              diffPath = join(
                framesDir,
                `step-${String(step.stepIndex).padStart(4, "0")}.diff.png`,
              );
              await writeFile(diffPath, diff.diffImage);
            }
            entry.visualDiff = {
              matched: diff.match,
              diffPixelCount: diff.diffPixelCount,
              diffPixelRatio: diff.diffPixelRatio,
              baselinePath,
              ...ifTruthy(diffPath, (v) => ({ diffPath: v })),
            };
          }
        }
      }
    })();
    pendingWrites.push(work);
    if (pendingWrites.length >= 16) {
      await Promise.all(pendingWrites.splice(0));
    }
  };

  const settle = async () => {
    await tail;
    const failure = firstFailure;
    firstFailure = undefined;
    if (failure) throw failure.error;
  };

  return {
    async capture(step) {
      if (mode === "actions" && !step.isAction) return;
      const frame = captureRawFrame();
      tail = tail
        .then(() => processFrame(step, frame))
        .catch((error: unknown) => {
          firstFailure ??= { error };
        });
      if (!canOverlap) await settle();
    },

    settle,

    async flush() {
      await settle();
      if (screencastStarted && driver.stopFastScreencast) {
        screencastStarted = false;
        await Effect.runPromise(driver.stopFastScreencast()).catch(() => {});
      }
      if (pendingWrites.length > 0) {
        await Promise.all(pendingWrites.splice(0));
      }
      return entries;
    },
  };
}

function escapeJsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function toRelative(baseDir: string, targetPath: string): string {
  const rel = relative(baseDir, targetPath).replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : rel;
}

export interface WriteSuiteFilmstripOptions {
  appLabel?: string;
  exportMp4?: boolean;
}

export interface WrittenSuiteFilmstrip {
  manifestPath: string;
  htmlPath: string;
  mp4Path?: string;
  manifest: SuiteFilmstripManifest;
}

/**
 * Assemble a suite-wide virtualized `filmstrip.html` + `filmstrip-manifest.json` viewer
 * supporting 10,000+ lazy-loaded step frames with a Profound-style dark HUD footer bar.
 */
export function buildSuiteFilmstripManifest(
  results: readonly FlowResult[],
  outputDir: string,
  options: WriteSuiteFilmstripOptions = {},
): SuiteFilmstripManifest {
  const absOut = resolve(outputDir);
  let totalFrames = 0;
  let dedupedFrames = 0;
  let diffFailures = 0;

  const flows: FilmstripFlowManifest[] = [];
  for (const res of results) {
    const rawFrames = res.stepFrames ?? [];
    if (rawFrames.length === 0) continue;
    const relFrames: StepFrameEntry[] = [];
    for (const f of rawFrames) {
      totalFrames++;
      if (f.deduped) dedupedFrames++;
      if (f.visualDiff && !f.visualDiff.matched) diffFailures++;
      const relDiff = f.visualDiff
        ? {
            matched: f.visualDiff.matched,
            diffPixelCount: f.visualDiff.diffPixelCount,
            diffPixelRatio: f.visualDiff.diffPixelRatio,
            baselinePath: f.visualDiff.baselinePath,
            ...ifTruthy(f.visualDiff.diffPath, (dp) => ({ diffPath: toRelative(absOut, dp) })),
          }
        : undefined;
      relFrames.push({
        stepIndex: f.stepIndex,
        label: f.label,
        command: f.command,
        status: f.status,
        durationMs: f.durationMs,
        timestampMs: f.timestampMs,
        framePath: toRelative(absOut, f.framePath),
        hash: f.hash,
        deduped: f.deduped,
        ...ifTruthy(f.tapPoint, (v) => ({ tapPoint: v })),
        ...ifTruthy(relDiff, (visualDiff) => ({ visualDiff })),
      });
    }
    const perfSummary = res.webPerf
      ? `LCP ${res.webPerf.vitals.lcpMs ?? "-"}ms · CLS ${res.webPerf.vitals.cls.toFixed(3)} · DOM ${res.webPerf.domNodeCount}`
      : undefined;
    flows.push({
      flowName: res.name,
      platform: res.platform,
      status: res.status,
      durationMs: res.durationMs,
      frames: relFrames,
      ...ifTruthy(perfSummary, (v) => ({ perfSummary: v })),
    });
  }

  return {
    version: 1,
    appLabel: options.appLabel ?? "Spana",
    generatedAt: new Date().toISOString(),
    totalFlows: flows.length,
    totalFrames,
    dedupedFrames,
    diffFailures,
    flows,
  };
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderFilmstripHtml(manifest: SuiteFilmstripManifest): string {
  const payload = escapeJsonScript(manifest);
  const safeTitle = escapeHtml(manifest.appLabel);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle} — Spana Filmstrip (${manifest.totalFlows} flows · ${manifest.totalFrames} frames)</title>
<style>
  :root { color-scheme: dark; --bg: #0b0d11; --panel: #12151c; --border: #232833; --fg: #e6edf3; --muted: #8b949e; --pass: #3fb950; --fail: #f85149; --accent: #58a6ff; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); height: 100vh; display: grid; grid-template-rows: 1fr 44px; overflow: hidden; }
  .workspace { display: grid; grid-template-columns: 280px 1fr; min-height: 0; }
  .sidebar { border-right: 1px solid var(--border); background: var(--panel); display: flex; flex-direction: column; min-height: 0; }
  .sidebar header { padding: 10px 12px; border-bottom: 1px solid var(--border); display: flex; gap: 6px; align-items: center; }
  .sidebar input { flex: 1; background: #0d1016; border: 1px solid var(--border); color: var(--fg); border-radius: 6px; padding: 5px 8px; font-size: 12px; }
  .sidebar button { background: #1c212b; border: 1px solid var(--border); color: var(--fg); border-radius: 6px; padding: 5px 8px; font-size: 11px; cursor: pointer; }
  .sidebar button.active { border-color: var(--fail); color: var(--fail); }
  .flow-list { overflow: auto; flex: 1; }
  .flow-row { padding: 8px 12px; border-bottom: 1px solid var(--border); cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 8px; }
  .flow-row:hover { background: rgba(88,166,255,0.08); }
  .flow-row.active { background: rgba(88,166,255,0.16); border-left: 3px solid var(--accent); padding-left: 9px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .dot.passed { background: var(--pass); }
  .dot.failed { background: var(--fail); }
  .stage { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 16px; position: relative; min-height: 0; gap: 10px; }
  .frame-wrap { position: relative; max-width: 100%; max-height: calc(100vh - 110px); display: flex; align-items: center; justify-content: center; }
  .frame-wrap img { max-width: 100%; max-height: calc(100vh - 120px); border-radius: 8px; border: 1px solid var(--border); background: #000; }
  .ring { position: absolute; width: 28px; height: 28px; border: 2px solid #38bdf8; border-radius: 50%; transform: translate(-50%, -50%); pointer-events: none; box-shadow: 0 0 12px rgba(56,189,248,0.5); }
  .scrubber { width: min(92%, 900px); }
  .hud { background: #111318; border-top: 1px solid #2b303b; padding: 0 16px; display: flex; align-items: center; gap: 12px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, monospace; }
  .hud .crumb { color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .hud .sep { color: var(--muted); }
  .hud .label { color: #9ecbff; font-weight: 600; }
  .hud .perf { margin-left: auto; color: var(--muted); font-size: 11px; white-space: nowrap; }
  .hud button { background: #1c212b; border: 1px solid var(--border); color: var(--fg); border-radius: 4px; padding: 3px 8px; font-size: 11px; cursor: pointer; }
</style>
</head>
<body>
<div class="workspace">
  <aside class="sidebar">
    <header>
      <input id="search" placeholder="Filter flows..." />
      <button id="filterFail" title="Show failed or diffed (F)">Fail</button>
    </header>
    <div id="flowList" class="flow-list"></div>
  </aside>
  <main class="stage">
    <div class="frame-wrap">
      <img id="frameImg" alt="step frame" />
      <div id="ring" class="ring" style="display:none"></div>
    </div>
    <input id="scrubber" class="scrubber" type="range" min="0" max="0" value="0" />
  </main>
</div>
<footer class="hud">
  <span id="hudDot" class="dot passed"></span>
  <span id="hudCrumb" class="crumb"></span>
  <span id="hudLabel" class="label"></span>
  <span id="hudPerf" class="perf"></span>
  <button id="btnDiff" title="Toggle visual diff (D)">Diff</button>
  <button id="btnSpeed">1x</button>
  <button id="btnPlay" title="Play/Pause (Space)">Play</button>
</footer>
<script>
const M = ${payload};
let flowIdx = 0, stepIdx = 0, onlyFail = false, showDiff = false, playing = false, timer = null;
const speeds = [1, 4, 10]; let speedIdx = 0;
const $ = (id) => document.getElementById(id);

function visibleFlows() {
  const q = $("search").value.trim().toLowerCase();
  return M.flows.map((f, idx) => ({ f, idx })).filter(({ f }) => {
    if (onlyFail && f.status !== "failed" && !f.frames.some((x) => x.visualDiff && !x.visualDiff.matched)) return false;
    return !q || f.flowName.toLowerCase().includes(q);
  });
}
function renderSidebar() {
  const list = $("flowList");
  list.innerHTML = "";
  for (const { f, idx } of visibleFlows().slice(0, 400)) {
    const row = document.createElement("div");
    row.className = "flow-row" + (idx === flowIdx ? " active" : "");
    const dot = document.createElement("span");
    dot.className = "dot " + f.status;
    const nameEl = document.createElement("span");
    nameEl.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
    nameEl.textContent = f.flowName;
    const countEl = document.createElement("span");
    countEl.style.cssText = "margin-left:auto;color:#8b949e";
    countEl.textContent = String(f.frames.length);
    row.appendChild(dot);
    row.appendChild(nameEl);
    row.appendChild(countEl);
    row.onclick = () => { flowIdx = idx; stepIdx = 0; renderSidebar(); renderFrame(); };
    list.appendChild(row);
  }
}
function renderFrame() {
  const f = M.flows[flowIdx];
  if (!f || !f.frames.length) return;
  stepIdx = Math.max(0, Math.min(f.frames.length - 1, stepIdx));
  const s = f.frames[stepIdx];
  const imgSrc = showDiff && s.visualDiff && s.visualDiff.diffPath ? s.visualDiff.diffPath : s.framePath;
  $("frameImg").src = imgSrc;
  const sc = $("scrubber"); sc.max = String(f.frames.length - 1); sc.value = String(stepIdx);
  $("hudDot").className = "dot " + (s.visualDiff && !s.visualDiff.matched ? "failed" : s.status);
  $("hudCrumb").textContent = M.appLabel + " / " + f.flowName + " / Step " + String(s.stepIndex).padStart(3, "0") + (s.deduped ? " (dedup)" : "");
  $("hudLabel").textContent = s.label + " (" + s.durationMs + "ms)";
  $("hudPerf").textContent = f.perfSummary || (f.platform + " · " + f.durationMs + "ms");
  $("ring").style.display = "none";
}
function stepBy(delta) {
  const f = M.flows[flowIdx];
  if (!f) return;
  const next = stepIdx + delta;
  if (next >= 0 && next < f.frames.length) { stepIdx = next; renderFrame(); return; }
  if (delta > 0 && flowIdx + 1 < M.flows.length) { flowIdx++; stepIdx = 0; renderSidebar(); renderFrame(); }
  else if (delta < 0 && flowIdx > 0) { flowIdx--; stepIdx = Math.max(0, M.flows[flowIdx].frames.length - 1); renderSidebar(); renderFrame(); }
}
function togglePlay() {
  playing = !playing;
  $("btnPlay").textContent = playing ? "Pause" : "Play";
  if (timer) { clearInterval(timer); timer = null; }
  if (playing) timer = setInterval(() => stepBy(1), Math.max(30, Math.round(320 / speeds[speedIdx])));
}
$("search").oninput = renderSidebar;
$("scrubber").oninput = (e) => { stepIdx = Number(e.target.value); renderFrame(); };
$("filterFail").onclick = () => { onlyFail = !onlyFail; $("filterFail").classList.toggle("active", onlyFail); renderSidebar(); };
$("btnDiff").onclick = () => { showDiff = !showDiff; renderFrame(); };
$("btnPlay").onclick = togglePlay;
$("btnSpeed").onclick = () => { speedIdx = (speedIdx + 1) % speeds.length; $("btnSpeed").textContent = speeds[speedIdx] + "x"; if (playing) { togglePlay(); togglePlay(); } };
document.addEventListener("keydown", (e) => {
  if (e.target && e.target.tagName === "INPUT") return;
  if (e.key === "ArrowRight") stepBy(1);
  else if (e.key === "ArrowLeft") stepBy(-1);
  else if (e.key === "ArrowDown" && flowIdx + 1 < M.flows.length) { flowIdx++; stepIdx = 0; renderSidebar(); renderFrame(); }
  else if (e.key === "ArrowUp" && flowIdx > 0) { flowIdx--; stepIdx = 0; renderSidebar(); renderFrame(); }
  else if (e.key === " ") { e.preventDefault(); togglePlay(); }
  else if (e.key.toLowerCase() === "d") { showDiff = !showDiff; renderFrame(); }
  else if (e.key.toLowerCase() === "f") { onlyFail = !onlyFail; $("filterFail").classList.toggle("active", onlyFail); renderSidebar(); }
});
renderSidebar();
renderFrame();
</script>
</body>
</html>`;
}

async function runFfmpegEncode(
  inputArgs: readonly string[],
  outputPath: string,
  useNvenc: boolean,
  writeFrames?: (stdin: NodeJS.WritableStream) => Promise<void>,
): Promise<boolean> {
  const codecArgs = useNvenc
    ? ["-c:v", "h264_nvenc", "-preset", "p1", "-cq", "20", "-pix_fmt", "yuv420p"]
    : ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p"];
  return new Promise<boolean>((done) => {
    const child = spawn(
      "ffmpeg",
      [
        "-y",
        ...inputArgs,
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        ...codecArgs,
        "-movflags",
        "+faststart",
        outputPath,
      ],
      { stdio: [writeFrames ? "pipe" : "ignore", "ignore", "ignore"] },
    );
    child.on("error", () => done(false));
    child.on("close", (code) => done(code === 0));
    if (writeFrames && child.stdin) {
      void writeFrames(child.stdin)
        .then(() => {
          child.stdin?.end();
        })
        .catch(() => {
          child.stdin?.end();
        });
    }
  });
}

/**
 * Stream raw RGBA8888 frames directly into `ffmpeg`'s stdin (zero PNG/JPEG temp files).
 * Attempts `h264_nvenc` first when `useNvenc !== false` and falls back to `libx264`.
 */
export async function exportRawRgbaVideo(
  frames: readonly Uint8Array[],
  width: number,
  height: number,
  outputPath: string,
  opts: { fps?: number; useNvenc?: boolean } = {},
): Promise<string | undefined> {
  if (frames.length === 0 || width <= 0 || height <= 0) return undefined;
  const fps = Math.max(1, opts.fps ?? 30);
  const inputArgs = [
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-s",
    `${width}x${height}`,
    "-r",
    String(fps),
    "-i",
    "pipe:0",
  ];
  const streamFrames = async (stdin: NodeJS.WritableStream) => {
    for (const frame of frames) {
      const ok = stdin.write(frame);
      if (!ok) {
        await new Promise<void>((onDrain) => stdin.once("drain", onDrain));
      }
    }
  };
  let encoded = false;
  if (opts.useNvenc !== false) {
    encoded = await runFfmpegEncode(inputArgs, outputPath, true, streamFrames);
  }
  if (!encoded) {
    encoded = await runFfmpegEncode(inputArgs, outputPath, false, streamFrames);
  }
  return encoded && existsSync(outputPath) ? outputPath : undefined;
}

/** Optional `ffmpeg` MP4 reel export across captured filmstrip frames (`h264_nvenc` with `libx264` fallback). */
export async function exportFilmstripMp4(
  manifest: SuiteFilmstripManifest,
  outputDir: string,
  outputPath: string,
  fps = 6,
): Promise<string | undefined> {
  const flatFrames = manifest.flows.flatMap((f) => f.frames).slice(0, 600);
  if (flatFrames.length === 0) return undefined;
  const tempDir = mkdtempSync(join(tmpdir(), "spana-filmstrip-mp4-"));
  try {
    const absOut = resolve(outputDir);
    const listLines: string[] = [];
    const durSec = (1 / Math.max(1, fps)).toFixed(3);
    for (let i = 0; i < flatFrames.length; i++) {
      const f = flatFrames[i];
      if (!f) continue;
      const src = resolve(absOut, f.framePath);
      if (!existsSync(src)) continue;
      listLines.push(`file '${src.replaceAll("'", "'\\''")}'`);
      listLines.push(`duration ${durSec}`);
    }
    if (listLines.length === 0) return undefined;
    const lastLine = listLines.at(-2);
    if (lastLine) listLines.push(lastLine);
    const listFile = join(tempDir, "list.txt");
    writeFileSync(listFile, listLines.join("\n"), "utf8");

    const inputArgs = ["-f", "concat", "-safe", "0", "-i", listFile];
    let ok = await runFfmpegEncode(inputArgs, outputPath, true);
    if (!ok) {
      ok = await runFfmpegEncode(inputArgs, outputPath, false);
    }
    return ok && existsSync(outputPath) ? outputPath : undefined;
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export async function writeSuiteFilmstrip(
  results: readonly FlowResult[],
  outputDir: string,
  options: WriteSuiteFilmstripOptions = {},
): Promise<WrittenSuiteFilmstrip | null> {
  const manifest = buildSuiteFilmstripManifest(results, outputDir, options);
  if (manifest.totalFrames === 0) return null;
  mkdirSync(outputDir, { recursive: true });
  const manifestPath = join(outputDir, "filmstrip-manifest.json");
  const htmlPath = join(outputDir, "filmstrip.html");
  writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
  writeFileSync(htmlPath, renderFilmstripHtml(manifest), "utf8");
  const mp4Path = options.exportMp4
    ? await exportFilmstripMp4(manifest, outputDir, join(outputDir, "filmstrip-reel.mp4"))
    : undefined;
  return {
    manifestPath,
    htmlPath,
    ...ifTruthy(mp4Path, (v) => ({ mp4Path: v })),
    manifest,
  };
}
